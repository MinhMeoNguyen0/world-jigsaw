//! JSON node behavior the identity checks rely on.
//!
//! `serde_json` runs with `arbitrary_precision`, so each number keeps its literal text and can be
//! classified as a typed node: an integer literal is an int, long or big-integer node
//! by range, anything with a fraction or exponent is a double node.

use std::fmt;

use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};

/// Parses with `STRICT_DUPLICATE_DETECTION` and `FAIL_ON_TRAILING_TOKENS`.
pub fn parse_strict(text: &str) -> Option<Value> {
    serde_json::from_str::<Strict>(text)
        .ok()
        .map(|strict| strict.0)
}

/// Lenient parsing: the first value, later duplicates win, and trailing content is ignored.
pub fn parse_lenient(text: &str) -> Option<Value> {
    serde_json::Deserializer::from_str(text)
        .into_iter::<Value>()
        .next()
        .and_then(Result::ok)
}

struct Strict(Value);

impl<'de> Deserialize<'de> for Strict {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(StrictVisitor).map(Strict)
    }
}

struct StrictVisitor;

impl<'de> Visitor<'de> for StrictVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_bool<E>(self, value: bool) -> Result<Value, E> {
        Ok(Value::Bool(value))
    }

    fn visit_i64<E>(self, value: i64) -> Result<Value, E> {
        Ok(Value::Number(value.into()))
    }

    fn visit_u64<E>(self, value: u64) -> Result<Value, E> {
        Ok(Value::Number(value.into()))
    }

    fn visit_f64<E: de::Error>(self, value: f64) -> Result<Value, E> {
        Number::from_f64(value)
            .map(Value::Number)
            .ok_or_else(|| E::custom("invalid number"))
    }

    fn visit_str<E>(self, value: &str) -> Result<Value, E> {
        Ok(Value::String(value.to_owned()))
    }

    fn visit_string<E>(self, value: String) -> Result<Value, E> {
        Ok(Value::String(value))
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut values = Vec::new();
        while let Some(Strict(value)) = seq.next_element()? {
            values.push(value);
        }
        Ok(Value::Array(values))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        // With arbitrary_precision a number arrives as a one-entry map with a private key;
        // serde_json's own Value deserializer turns it back into a Number.
        let mut object = Map::new();
        let mut first = true;
        while let Some(key) = map.next_key::<String>()? {
            if first && key == "$serde_json::private::Number" {
                let literal: String = map.next_value()?;
                return literal
                    .parse::<Number>()
                    .map(Value::Number)
                    .map_err(de::Error::custom);
            }
            first = false;
            let Strict(value) = map.next_value()?;
            if object.insert(key, value).is_some() {
                return Err(de::Error::custom("duplicate field"));
            }
        }
        Ok(Value::Object(object))
    }
}

/// How a number literal is held.
enum NumberNode {
    Int(i64),
    Long(i64),
    BigInteger(String),
    Double(f64),
}

fn classify(number: &Number) -> NumberNode {
    let text = number.to_string();
    if text.contains(['.', 'e', 'E']) {
        return NumberNode::Double(text.parse().unwrap_or(f64::NAN));
    }
    match text.parse::<i64>() {
        Ok(value) if i32::try_from(value).is_ok() => NumberNode::Int(value),
        Ok(value) => NumberNode::Long(value),
        Err(_) => NumberNode::BigInteger(text),
    }
}

/// An integer literal within `i32` range.
pub fn is_int(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Number(n)) if matches!(classify(n), NumberNode::Int(_)))
}

/// An integer literal within `i64` range.
pub fn long_integer(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(n)) => match classify(n) {
            NumberNode::Int(v) | NumberNode::Long(v) => Some(v),
            _ => None,
        },
        _ => None,
    }
}

/// The text of a string node; `None` for any other node.
pub fn text_value(value: Option<&Value>) -> Option<&str> {
    match value {
        Some(Value::String(text)) => Some(text),
        _ => None,
    }
}

/// A node as text: empty for a missing node, object or array, `null` for null, and the literal
/// or shortest form for scalars.
pub fn as_text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Object(_)) | Some(Value::Array(_)) => String::new(),
        Some(Value::Null) => "null".to_owned(),
        Some(Value::Bool(value)) => value.to_string(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(n)) => match classify(n) {
            NumberNode::Int(v) | NumberNode::Long(v) => v.to_string(),
            NumberNode::BigInteger(text) => {
                let negative = text.starts_with('-');
                let digits = text.trim_start_matches('-');
                format!("{}{}", if negative { "-" } else { "" }, digits)
            }
            NumberNode::Double(v) => shortest_double(v),
        },
    }
}

/// A node as `i64`: integers as-is or truncated to the low 64 bits, doubles truncated, strings
/// read leniently, booleans as 0 or 1, and 0 for anything else.
pub fn as_long(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(n)) => match classify(n) {
            NumberNode::Int(v) | NumberNode::Long(v) => v,
            NumberNode::BigInteger(text) => big_integer_long_value(&text),
            NumberNode::Double(v) => v as i64,
        },
        Some(Value::String(text)) => parse_as_long(text),
        Some(Value::Bool(value)) => i64::from(*value),
        _ => 0,
    }
}

/// The low 64 bits of an integer literal in two's complement.
fn big_integer_long_value(text: &str) -> i64 {
    let negative = text.starts_with('-');
    let mut value = 0u64;
    for digit in text.trim_start_matches('-').bytes() {
        value = value.wrapping_mul(10).wrapping_add(u64::from(digit - b'0'));
    }
    let value = value as i64;
    if negative {
        value.wrapping_neg()
    } else {
        value
    }
}

/// Strips characters up to U+0020 at both ends.
fn trim_control(text: &str) -> &str {
    text.trim_matches(|ch: char| ch <= ' ')
}

/// Lenient integer reading with a default of 0: trimmed decimal digits with an optional sign
/// parse as `i64` (0 on overflow), other text parses as a decimal and truncates, and anything
/// unparseable is 0.
fn parse_as_long(text: &str) -> i64 {
    let text = trim_control(text);
    if text.is_empty() {
        return 0;
    }
    let unsigned = text.strip_prefix('+').unwrap_or(text);
    let digits = unsigned.strip_prefix('-').unwrap_or(unsigned);
    if !digits.bytes().all(|b| b.is_ascii_digit()) {
        return parse_decimal(unsigned).map_or(0, |value| value as i64);
    }
    unsigned.parse::<i64>().unwrap_or(0)
}

/// Decimal floating-point input after trimming: optional sign, `NaN`, `Infinity`, or digits with
/// `.`, exponent and an optional `f`/`d` suffix; `None` when malformed. Hexadecimal
/// floating-point literals are not accepted.
fn parse_decimal(text: &str) -> Option<f64> {
    let text = trim_control(text);
    let (negative, body) = match text.as_bytes().first() {
        Some(b'-') => (true, &text[1..]),
        Some(b'+') => (false, &text[1..]),
        _ => (false, text),
    };
    let value = match body {
        "NaN" => f64::NAN,
        "Infinity" => f64::INFINITY,
        _ => {
            let body = body.strip_suffix(['f', 'F', 'd', 'D']).unwrap_or(body);
            let valid = !body.is_empty()
                && body
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-'))
                && body.bytes().any(|b| b.is_ascii_digit());
            if !valid {
                return None;
            }
            body.parse::<f64>().ok()?
        }
    };
    Some(if negative { -value } else { value })
}

/// Shortest digits that round-trip, plain between 10^-3 and 10^7 (always with a fraction) and
/// in `d.dddE<n>` notation otherwise.
pub fn shortest_double(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_owned();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.to_owned();
    }
    if value == 0.0 {
        return if value.is_sign_negative() {
            "-0.0"
        } else {
            "0.0"
        }
        .to_owned();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let scientific = format!("{:e}", value.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let exponent: i32 = exponent.parse().unwrap_or(0);
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let magnitude = value.abs();
    if (1e-3..1e7).contains(&magnitude) {
        if exponent >= 0 {
            let point = exponent as usize + 1;
            let mut whole = digits.clone();
            while whole.len() < point {
                whole.push('0');
            }
            let (integer, fraction) = whole.split_at(point);
            let fraction = if fraction.is_empty() { "0" } else { fraction };
            format!("{sign}{integer}.{fraction}")
        } else {
            let zeros = "0".repeat((-exponent - 1) as usize);
            format!("{sign}0.{zeros}{digits}")
        }
    } else {
        let (first, rest) = digits.split_at(1);
        let rest = if rest.is_empty() { "0" } else { rest };
        format!("{sign}{first}.{rest}E{exponent}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_parsing_rejects_duplicates_and_trailing_tokens() {
        assert!(parse_strict(r#"{"a":1,"b":{"c":[1,2]}}"#).is_some());
        assert!(parse_strict(r#"{"a":1,"a":2}"#).is_none());
        assert!(parse_strict(r#"{"a":{"b":1,"b":2}}"#).is_none());
        assert!(parse_strict(r#"{"a":1} {}"#).is_none());
        assert!(parse_strict(r#"{"a":1}  "#).is_some());
        assert!(parse_strict("").is_none());
        let big = parse_strict(r#"{"n":123456789012345678901234567890,"f":1e400}"#).unwrap();
        assert!(big["n"].is_number());
    }

    #[test]
    fn lenient_parsing_keeps_last_duplicate_and_ignores_trailing_content() {
        let value = parse_lenient(r#"{"a":1,"a":2} trailing"#).unwrap();
        assert_eq!(as_long(value.get("a")), 2);
        assert!(parse_lenient("").is_none());
    }

    #[test]
    fn node_accessors_classify_numbers() {
        let value = parse_strict(
            r#"{"i":1,"l":4294967296,"d":1.0,"b":9223372036854775809,"s":"12","t":true,"z":null}"#,
        )
        .unwrap();
        assert!(is_int(value.get("i")));
        assert!(!is_int(value.get("l")));
        assert!(!is_int(value.get("d")));
        assert_eq!(long_integer(value.get("l")), Some(4_294_967_296));
        assert_eq!(long_integer(value.get("d")), None);
        assert_eq!(long_integer(value.get("b")), None);
        assert_eq!(as_long(value.get("b")), -9_223_372_036_854_775_807);
        assert_eq!(as_long(value.get("s")), 12);
        assert_eq!(as_long(value.get("t")), 1);
        assert_eq!(as_long(value.get("missing")), 0);
        assert_eq!(as_text(value.get("i")), "1");
        assert_eq!(as_text(value.get("d")), "1.0");
        assert_eq!(as_text(value.get("t")), "true");
        assert_eq!(as_text(value.get("z")), "null");
        assert_eq!(as_text(value.get("missing")), "");
        assert_eq!(text_value(value.get("s")), Some("12"));
        assert_eq!(text_value(value.get("i")), None);
    }

    #[test]
    fn text_to_long_follows_number_input() {
        for (text, expected) in [
            (" 42 ", 42),
            ("+7", 7),
            ("-7", -7),
            ("1.9", 1),
            ("1e3", 1000),
            ("2.5d", 2),
            ("abc", 0),
            ("", 0),
            ("99999999999999999999", 0),
            ("Infinity", i64::MAX),
        ] {
            assert_eq!(parse_as_long(text), expected, "{text}");
        }
    }

    #[test]
    fn doubles_print_shortest_round_trip() {
        for (value, expected) in [
            (1.0, "1.0"),
            (100.0, "100.0"),
            (0.001, "0.001"),
            (1234567.0, "1234567.0"),
            (1e7, "1.0E7"),
            (1.5e-4, "1.5E-4"),
            (-2.25, "-2.25"),
            (0.1, "0.1"),
            (1e23, "1.0E23"),
            (-0.0, "-0.0"),
        ] {
            assert_eq!(shortest_double(value), expected);
        }
    }
}
