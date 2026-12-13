//! Closed v1 shape validation: strict JSON (no duplicate keys, no
//! trailing tokens), the shared draft-7 contract schema, and unique-identifier checks.

use std::collections::{HashMap, HashSet};
use std::fmt;

use serde::de::{self, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};

use crate::error::{Failure, Result};

const SCHEMA: &str = include_str!("../../../../../packages/contracts/v1/schema.json");

const TYPES: &[&str] = &[
    "BeginTurn",
    "ConfirmV2",
    "Cancel",
    "UndoV2",
    "UndoMove",
    "Subscribe",
    "SubscribeV2",
    "CursorUpdate",
    "PreviewSubmit",
    "Heartbeat",
    // Output shapes, used by tests and debug assertions.
    "Definition",
    "Snapshot",
    "CurrentGame",
    "LatestMove",
];

/// Compiled validators for the request shapes this server accepts.
pub struct Wire {
    validators: HashMap<&'static str, jsonschema::Validator>,
}

impl Wire {
    pub fn new() -> anyhow::Result<Self> {
        let root: Value = serde_json::from_str(SCHEMA)?;
        let mut validators = HashMap::new();
        for ty in TYPES {
            let mut schema = root.clone();
            let object = schema.as_object_mut().expect("schema object");
            object.remove("oneOf");
            object.insert("$ref".into(), Value::String(format!("#/$defs/{ty}")));
            let validator = jsonschema::options()
                .with_draft(jsonschema::Draft::Draft7)
                .should_validate_formats(true)
                .with_format("uuid", wj_rules::ids::is_uuid)
                .build(&schema)
                .map_err(|e| anyhow::anyhow!("schema {ty}: {e}"))?;
            validators.insert(*ty, validator);
        }
        Ok(Self { validators })
    }

    /// Whether `value` matches a contract definition.
    pub fn matches(&self, ty: &str, value: &Value) -> bool {
        self.validators.get(ty).is_some_and(|v| v.is_valid(value))
    }

    pub fn parse(&self, ty: &str, raw: &str) -> Result<Value> {
        let value = read(raw)?;
        self.validate(ty, value)
    }

    /// Selects the schema from the message `type`.
    pub fn parse_stream(&self, raw: &str) -> Result<Value> {
        let value = read(raw)?;
        let ty = match value.get("type").and_then(Value::as_str) {
            Some("subscribe") => "Subscribe",
            Some("subscribe.v2") => "SubscribeV2",
            Some("cursor.update") => "CursorUpdate",
            Some("preview.submit") => "PreviewSubmit",
            Some("heartbeat") => "Heartbeat",
            _ => return Err(invalid()),
        };
        self.validate(ty, value)
    }

    fn validate(&self, ty: &str, value: Value) -> Result<Value> {
        if !self.matches(ty, &value) || !unique_identifiers(&value) {
            return Err(invalid());
        }
        Ok(value)
    }
}

fn invalid() -> Failure {
    Failure::BadRequest("Invalid request".into())
}

/// Strict JSON text: duplicate member names and trailing tokens are rejected.
pub fn read(raw: &str) -> Result<Value> {
    if raw.chars().count() > 65_536 {
        return Err(invalid());
    }
    read_unbounded(raw)
}

/// Strict JSON text without the wire-message size cap, for trusted administrative files.
pub fn read_unbounded(raw: &str) -> Result<Value> {
    let mut deserializer = serde_json::Deserializer::from_str(raw);
    let value = StrictValue::deserialize_from(&mut deserializer).map_err(|_| invalid())?;
    deserializer.end().map_err(|_| invalid())?;
    Ok(value)
}

struct StrictValue;

impl StrictValue {
    fn deserialize_from<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Value, D::Error> {
        deserializer.deserialize_any(StrictVisitor)
    }
}

struct Strict(Value);

impl<'de> de::Deserialize<'de> for Strict {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        deserializer.deserialize_any(StrictVisitor).map(Strict)
    }
}

struct StrictVisitor;

impl<'de> Visitor<'de> for StrictVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("JSON")
    }
    fn visit_bool<E>(self, v: bool) -> std::result::Result<Value, E> {
        Ok(Value::Bool(v))
    }
    fn visit_i64<E>(self, v: i64) -> std::result::Result<Value, E> {
        Ok(Value::Number(v.into()))
    }
    fn visit_u64<E>(self, v: u64) -> std::result::Result<Value, E> {
        Ok(Value::Number(v.into()))
    }
    fn visit_f64<E: de::Error>(self, v: f64) -> std::result::Result<Value, E> {
        Number::from_f64(v)
            .map(Value::Number)
            .ok_or_else(|| E::custom("non-finite number"))
    }
    fn visit_str<E>(self, v: &str) -> std::result::Result<Value, E> {
        Ok(Value::String(v.to_owned()))
    }
    fn visit_string<E>(self, v: String) -> std::result::Result<Value, E> {
        Ok(Value::String(v))
    }
    fn visit_unit<E>(self) -> std::result::Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_none<E>(self) -> std::result::Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> std::result::Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(Strict(item)) = seq.next_element()? {
            items.push(item);
        }
        Ok(Value::Array(items))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<Value, A::Error> {
        let mut object = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if object.contains_key(&key) {
                return Err(de::Error::custom("duplicate member"));
            }
            let Strict(value) = map.next_value()?;
            object.insert(key, value);
        }
        Ok(Value::Object(object))
    }
}

fn lower(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_ascii_lowercase()
}

/// No repeated identifiers in identifier lists, base revisions or action batches.
fn unique_identifiers(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().all(unique_identifiers),
        Value::Object(fields) => fields.iter().all(|(name, item)| {
            let empty = Vec::new();
            let list = item.as_array().unwrap_or(&empty);
            let distinct = |ids: Vec<String>| {
                let mut seen = HashSet::new();
                ids.into_iter().all(|id| seen.insert(id))
            };
            let ok = match name.as_str() {
                "pieceIds" | "affectedPieceIds" | "removedGroupIds" => {
                    distinct(list.iter().map(lower).collect())
                }
                "baseRevisions" => distinct(list.iter().map(|r| lower(&r["groupId"])).collect()),
                "actions" => {
                    list.len() <= 80
                        && distinct(list.iter().map(|a| lower(&a["actionId"])).collect())
                }
                _ => true,
            };
            ok && unique_identifiers(item)
        }),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_duplicates_and_trailing_tokens() {
        assert!(read(r#"{"a":1}"#).is_ok());
        assert!(read(r#"{"a":1,"a":2}"#).is_err());
        assert!(read(r#"{"a":1} {}"#).is_err());
        assert!(read("").is_err());
    }

    #[test]
    fn validates_begin_turn() {
        let wire = Wire::new().unwrap();
        let ok = r#"{"schemaVersion":1,"puzzleId":"00000000-0000-4000-8000-000000000001","requestId":"00000000-0000-4000-8000-000000000002"}"#;
        assert!(wire.parse("BeginTurn", ok).is_ok());
        assert!(wire.parse("BeginTurn", r#"{"schemaVersion":1}"#).is_err());
        assert!(
            wire.parse("BeginTurn", &ok.replace("000000000002", "zz"))
                .is_err()
        );
    }

    #[test]
    fn contract_fixture_board_matches() {
        let wire = Wire::new().unwrap();
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../../packages/generator/fixtures/hoi-an-expanded-60.json"
        ))
        .unwrap();
        assert!(wire.matches("Definition", &fixture["definition"]));
        assert!(wire.matches("Snapshot", &fixture["snapshot"]));

        let mosaic: Value = serde_json::from_str(include_str!(
            "../../../../../packages/generator/fixtures/mosaic-60.json"
        ))
        .unwrap();
        assert!(wire.matches("Definition", &mosaic["definition"]));
        assert!(wire.matches("Snapshot", &mosaic["snapshot"]));
    }
}
