//! Port of `UnicodeConformanceTest`, plus NFC conformance for the pinned normalization data.

use std::io::Read;

use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use super::support::fixture;
use crate::grapheme::GraphemeCounter;
use crate::text::normalize;

/// (code points, break-before flags) for each GraphemeBreakTest line.
fn break_cases() -> Vec<(String, Vec<u32>, Vec<bool>)> {
    let mut cases = Vec::new();
    for line in fixture("GraphemeBreakTest-15.1.0.txt").lines() {
        let spec = line.split('#').next().unwrap().trim();
        if spec.is_empty() {
            continue;
        }
        let mut points = Vec::new();
        let mut breaks = Vec::new();
        let mut boundary = false;
        for token in spec.split_whitespace() {
            match token {
                "÷" => boundary = true,
                "×" => boundary = false,
                hex => {
                    points.push(u32::from_str_radix(hex, 16).unwrap());
                    breaks.push(boundary);
                }
            }
        }
        cases.push((spec.to_owned(), points, breaks));
    }
    cases
}

#[test]
fn unicode151_grapheme_break_conformance() {
    // Unicode Consortium GraphemeBreakTest-15.1.0, UAX #29 default cluster boundaries, applied
    // to whole strings as `normalize` counts them.
    let cases = break_cases();
    for (spec, points, breaks) in &cases {
        let text: String = points
            .iter()
            .map(|&cp| char::from_u32(cp).unwrap())
            .collect();
        let expected = breaks.iter().filter(|&&b| b).count();
        assert_eq!(crate::grapheme::count(&text), expected, "{spec}");
    }
    assert!(cases.len() > 1000);
}

#[test]
fn streaming_boundaries_match_unicode151() {
    let cases = break_cases();
    for (spec, points, breaks) in &cases {
        let mut counter = GraphemeCounter::new();
        let mut expected = 0;
        for (&cp, &boundary) in points.iter().zip(breaks) {
            if boundary {
                expected += 1;
            }
            assert_eq!(counter.add(cp), expected, "{spec}");
        }
    }
    assert!(cases.len() > 1000);
}

#[test]
fn s3_proposed_unicode_vectors() {
    let fixture: Value = serde_json::from_str(&fixture("chat-wire-proposal.json")).unwrap();
    for vector in fixture["unicodeFixtures"].as_array().unwrap() {
        let result = normalize(vector["input"].as_str().unwrap());
        let name = vector["name"].as_str().unwrap();
        if vector["valid"].as_bool().unwrap() {
            assert_eq!(result.as_deref(), vector["normalized"].as_str(), "{name}");
        } else {
            assert_eq!(result, None, "{name}");
        }
    }
}

#[test]
fn unicode151_nfc_conformance() {
    let path = format!(
        "{}/tests/fixtures/NormalizationTest-15.1.0.txt.gz",
        env!("CARGO_MANIFEST_DIR")
    );
    let mut text = String::new();
    flate2::read::GzDecoder::new(std::fs::File::open(path).unwrap())
        .read_to_string(&mut text)
        .unwrap();
    assert!(text.starts_with("# NormalizationTest-15.1.0.txt"));
    let mut cases = 0;
    for line in text.lines() {
        if line.starts_with('#') || line.starts_with('@') || line.trim().is_empty() {
            continue;
        }
        let columns: Vec<String> = line
            .split(';')
            .take(5)
            .map(|column| {
                column
                    .split_whitespace()
                    .map(|hex| char::from_u32(u32::from_str_radix(hex, 16).unwrap()).unwrap())
                    .collect()
            })
            .collect();
        let nfc = |s: &str| s.nfc().collect::<String>();
        for source in &columns[..3] {
            assert_eq!(nfc(source), columns[1], "{line}");
        }
        for source in &columns[3..5] {
            assert_eq!(nfc(source), columns[3], "{line}");
        }
        cases += 1;
    }
    assert!(cases > 10000);
}
