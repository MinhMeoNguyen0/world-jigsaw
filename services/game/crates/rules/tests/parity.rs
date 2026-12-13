//! Parity with the shared vectors used by the TypeScript rules.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;
use wj_rules::draft::rotate_around;
use wj_rules::model::{Definition, Point, Snapshot, Transform};
use wj_rules::{Board, Draft};

fn repo(path: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .join(path)
}

fn read(path: &str) -> Value {
    serde_json::from_slice(&std::fs::read(repo(path)).unwrap_or_else(|e| panic!("{path}: {e}")))
        .unwrap()
}

fn fixture(name: &str) -> (Arc<Board>, Snapshot) {
    let board = read(&format!("packages/generator/fixtures/{name}"));
    let definition: Definition = serde_json::from_value(board["definition"].clone()).unwrap();
    let snapshot: Snapshot = serde_json::from_value(board["snapshot"].clone()).unwrap();
    (Arc::new(Board::new(definition)), snapshot)
}

fn group_ref(snapshot: &Snapshot, value: &str) -> String {
    match value.parse::<usize>() {
        Ok(i) => snapshot.groups[i].group_id.clone(),
        Err(_) => value.to_owned(),
    }
}

#[test]
fn every_generator_fixture_validates() {
    for name in [
        "hoi-an-balanced-60.json",
        "hoi-an-compact-60.json",
        "hoi-an-expanded-60.json",
        "hoi-an-surround-60.json",
        "mosaic-60.json",
        "offset-fit-4.json",
        "review-60.json",
        "sample-80.json",
        "surround-60.json",
    ] {
        let (board, snapshot) = fixture(name);
        board
            .validate(&snapshot)
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        board
            .validate_contours()
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        Draft::begin(board, &snapshot, 5).unwrap_or_else(|e| panic!("{name}: {e}"));
    }
}

#[test]
fn object_piece_neighbor_preview_and_snap_support_four_to_nine_edges() {
    let (board, snapshot) = fixture("mosaic-60.json");
    board.validate(&snapshot).unwrap();
    board.validate_contours().unwrap();
    assert!(
        board
            .definition
            .pieces
            .iter()
            .all(|piece| (4..=9).contains(&piece.edges.len()))
    );

    let draft = Draft::begin(board.clone(), &snapshot, 5).unwrap();
    for object_piece in board
        .definition
        .pieces
        .iter()
        .filter(|piece| piece.edges.len() >= 8)
    {
        let Some(moving_group) = snapshot.groups.iter().find(|group| {
            !group.final_position
                && group
                    .piece_ids
                    .iter()
                    .any(|id| id == &object_piece.piece_id)
        }) else {
            continue;
        };
        for edge in &object_piece.edges {
            let Some(neighbor_id) = edge.neighbor_piece_id.as_ref() else {
                continue;
            };
            let Some(target_group) = snapshot.groups.iter().find(|group| {
                !group.final_position && group.piece_ids.iter().any(|id| id == neighbor_id)
            }) else {
                continue;
            };
            let moving = draft
                .move_group(
                    &moving_group.group_id,
                    "44444444-4444-4444-8444-444444444444",
                    &target_group.transform,
                )
                .unwrap();
            if !moving
                .can_attach(&moving_group.group_id, &target_group.group_id)
                .unwrap()
            {
                continue;
            }
            let joined = moving
                .attach(
                    &moving_group.group_id,
                    &target_group.group_id,
                    "33333333-3333-4333-8333-333333333333",
                )
                .unwrap();
            let previews = joined.preview();
            assert_eq!(previews.len(), 1);
            assert_eq!(previews[0].piece_ids.len(), 2);
            let confirmed = joined.confirm(&snapshot, 5).unwrap();
            assert_eq!(confirmed.snapshot.groups.len(), snapshot.groups.len() - 1);
            return;
        }
    }
    panic!("no loose 8+ edged object piece could snap to a loose neighbour");
}

#[test]
fn draft_vectors_match() {
    let vectors = read("packages/rules/vectors/draft-v1.json");
    for scenario in vectors["scenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let (board, snapshot) = fixture(scenario["fixture"].as_str().unwrap());
        let mut draft = Draft::begin(board, &snapshot, 5).unwrap();
        for op in scenario["operations"].as_array().unwrap() {
            let s = |k: &str| op[k].as_str().unwrap().to_owned();
            let n = |k: &str| op[k].as_i64().unwrap();
            draft = match op["kind"].as_str().unwrap() {
                "move" => draft
                    .move_group(
                        &group_ref(&snapshot, &s("group")),
                        &s("action"),
                        &Transform::new(n("x"), n("y"), n("rotation")),
                    )
                    .unwrap_or_else(|e| panic!("{name}: {e}")),
                "attach" => draft
                    .attach(
                        &group_ref(&snapshot, &s("group")),
                        &group_ref(&snapshot, &s("target")),
                        &s("merged"),
                    )
                    .unwrap_or_else(|e| panic!("{name}: {e}")),
                "undo" => draft
                    .undo(&s("action"))
                    .unwrap_or_else(|e| panic!("{name}: {e}")),
                other => panic!("unknown operation {other}"),
            };
            assert_eq!(draft.pending_count().unwrap(), n("pending"), "{name}");
        }
        let result = draft.confirm(&snapshot, 5).unwrap();
        assert_eq!(
            result.charged,
            scenario["charged"].as_i64().unwrap(),
            "{name}"
        );
        assert_eq!(
            result.snapshot.groups.len() as i64,
            snapshot.groups.len() as i64 + scenario["groupDelta"].as_i64().unwrap(),
            "{name}"
        );
        assert_eq!(
            draft.generation(),
            scenario["generation"].as_i64().unwrap(),
            "{name}"
        );
    }
}

#[test]
fn rotation_vectors_match() {
    let vectors = read("packages/rules/vectors/behavior.json");
    for case in vectors["rotation"].as_array().unwrap() {
        let t: Transform = serde_json::from_value(serde_json::json!({
            "translation": case["translation"], "rotation": case["rotation"]
        }))
        .unwrap();
        let pivot: Point = serde_json::from_value(case["pivot"].clone()).unwrap();
        let expected: Transform = serde_json::from_value(case["expected"].clone()).unwrap();
        assert_eq!(
            rotate_around(&t, pivot, case["delta"].as_i64().unwrap()).unwrap(),
            expected
        );
    }
}

#[test]
fn checksum_matches_fixture() {
    let (board, _) = fixture("review-60.json");
    assert_eq!(
        wj_rules::board::definition_checksum(&board.definition).unwrap(),
        board.definition.checksum
    );
}

#[test]
fn local_geometry_snap_cases_match() {
    let squares = read("packages/contracts/v1/fixtures/local-geometry-v1.json");
    let (board, _) = fixture("sample-80.json");
    let mut definition = board.definition.clone();
    definition.pieces = serde_json::from_value(squares["pieces"].clone()).unwrap();
    let board = Board::new(definition);
    for case in squares["snapCases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let index = |field: &str| case[field].as_u64().unwrap() as usize;
        let transform =
            |field: &str| serde_json::from_value::<Transform>(case[field].clone()).unwrap();
        let actual = board
            .can_snap(
                index("moving"),
                &transform("movingTransform"),
                index("target"),
                &transform("targetTransform"),
            )
            .unwrap();
        assert_eq!(actual, case["allowed"].as_bool().unwrap(), "{name}");
    }
}
