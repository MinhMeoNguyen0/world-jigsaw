//! Database-backed checks for move undo, save and public names.
//!
//! Each test resets a throwaway Postgres database and drives the game in-process with a fixed
//! clock. The database name must end with `_test`, so a real database cannot be reset by mistake.
//! Run with `TEST_DATABASE_URL=postgres://… cargo test -- --ignored --test-threads=1`.

use chrono::{TimeZone, Utc};
use serde_json::json;
use sqlx::postgres::PgConnectOptions;
use sqlx::{Connection, PgConnection};
use uuid::Uuid;
use wj_rules::Draft;
use wj_rules::model::{Point, Transform};

use super::*;
use crate::names;
use crate::sessions;
use crate::store::WriterLock;
use crate::util::Clock;

const FIXTURE: &str = "packages/generator/fixtures/hoi-an-expanded-60.json";
const ALICE: &str = "11111111-1111-4111-8111-111111111111";
const BOB: &str = "22222222-2222-4222-8222-222222222222";

fn uuid() -> String {
    Uuid::new_v4().to_string()
}

/// A fresh, empty database with today's fixture board imported.
async fn fresh() -> (Game, Store, WriterLock) {
    fresh_with_fixture(FIXTURE).await
}

async fn fresh_with_fixture(fixture_path: &str) -> (Game, Store, WriterLock) {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL is required");
    let options: PgConnectOptions = url.parse().expect("TEST_DATABASE_URL");
    assert!(
        options
            .get_database()
            .unwrap_or_default()
            .ends_with("_test"),
        "refusing to reset a database whose name does not end with `_test`"
    );
    let mut admin = PgConnection::connect_with(&options).await.unwrap();
    sqlx::query("DROP SCHEMA public CASCADE")
        .execute(&mut admin)
        .await
        .unwrap();
    sqlx::query("CREATE SCHEMA public")
        .execute(&mut admin)
        .await
        .unwrap();
    drop(admin);
    let (store, lock) = Store::connect(options).await.unwrap();
    let clock = Clock::fixed(Utc.with_ymd_and_hms(2026, 12, 10, 12, 0, 0).unwrap());
    let mut game = Game::new(clock, store.clone());
    let path = format!("{}/../../../../{fixture_path}", env!("CARGO_MANIFEST_DIR"));
    let fixture: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let day = chrono::NaiveDate::from_ymd_opt(2026, 12, 10).unwrap();
    game.import(day, &fixture["definition"], &fixture["snapshot"])
        .await
        .unwrap();
    (game, store, lock)
}

async fn puzzle(game: &mut Game) -> String {
    game.live().await.unwrap().puzzle_id.clone()
}

async fn group_ids(game: &mut Game) -> Vec<String> {
    game.live()
        .await
        .unwrap()
        .snapshot
        .groups
        .iter()
        .map(|g| g.group_id.clone())
        .collect()
}

async fn group_transform(game: &mut Game, group: &str) -> Transform {
    game.live()
        .await
        .unwrap()
        .snapshot
        .groups
        .iter()
        .find(|g| g.group_id == group)
        .unwrap()
        .transform
}

/// Opens a turn and drafts (and previews) a move of `group` by `offset` on the x axis.
/// Returns the turn ID, generation and the action the server holds for it.
async fn draft_move(game: &mut Game, subject: &str, group: &str, offset: i64) -> (String, i64) {
    let base = group_transform(game, group).await;
    let target = Transform {
        translation: Point {
            x: base.translation.x + offset,
            y: base.translation.y,
        },
        rotation: base.rotation,
    };
    draft_move_to(game, subject, group, target).await
}

async fn draft_move_to(
    game: &mut Game,
    subject: &str,
    group: &str,
    target: Transform,
) -> (String, i64) {
    let puzzle_id = puzzle(game).await;
    let started = game
        .begin(
            subject,
            &json!({"schemaVersion": 1, "puzzleId": puzzle_id, "requestId": uuid()}),
        )
        .await
        .unwrap();
    let turn = started["turnId"].as_str().unwrap().to_owned();
    let generation = started["generation"].as_i64().unwrap();
    let action = uuid();
    let drafted = game.turns[&turn]
        .draft
        .move_group(group, &action, &target)
        .unwrap();
    let frame = server_actions(&drafted)
        .unwrap()
        .into_iter()
        .find(|a| a.action_id == action)
        .unwrap();
    game.preview(
        subject,
        &json!({
            "schemaVersion": 1,
            "type": "preview.submit",
            "puzzleId": puzzle_id,
            "turnId": turn,
            "generation": generation,
            "sequence": 1,
            "submissionId": uuid(),
            "action": frame.to_json(),
        }),
        "parity-stream",
    )
    .await
    .unwrap();
    (turn, generation)
}

/// Previews one loose group toward an adjacent target, like the client's `suggestJoin` action.
async fn draft_join_to(
    game: &mut Game,
    subject: &str,
    moving_group: &str,
    target_group: &str,
    target_piece_ids: &[String],
    target_revision: i64,
    target: Transform,
) -> (String, i64) {
    let puzzle_id = puzzle(game).await;
    let started = game
        .begin(
            subject,
            &json!({"schemaVersion": 1, "puzzleId": puzzle_id, "requestId": uuid()}),
        )
        .await
        .unwrap();
    let turn = started["turnId"].as_str().unwrap().to_owned();
    let generation = started["generation"].as_i64().unwrap();
    let action_id = uuid();
    let drafted = game.turns[&turn]
        .draft
        .move_group(moving_group, &action_id, &target)
        .unwrap();
    let mut frames = server_actions(&drafted).unwrap();
    let mut action = frames.remove(0).to_json();
    for piece_id in target_piece_ids {
        action["affectedPieceIds"]
            .as_array_mut()
            .unwrap()
            .push(json!(piece_id));
    }
    action["baseRevisions"]
        .as_array_mut()
        .unwrap()
        .push(json!({"groupId": target_group, "revision": target_revision}));
    game.preview(
        subject,
        &json!({
            "schemaVersion": 1,
            "type": "preview.submit",
            "puzzleId": puzzle_id,
            "turnId": turn,
            "generation": generation,
            "sequence": 1,
            "submissionId": uuid(),
            "action": action,
        }),
        "parity-stream",
    )
    .await
    .unwrap();
    (turn, generation)
}

/// Finds a move of one group onto another that joins them, so the save is charged. Searches
/// translations of a neighbour with the rules engine; `confirm` reports the join's charge.
async fn find_joining_move(game: &mut Game) -> (String, Transform) {
    let live = game.live().await.unwrap();
    let draft = Draft::begin(live.board.clone(), &live.snapshot, 5).unwrap();
    let groups = &live.snapshot.groups;
    for moving in groups.iter().take(4) {
        for target in groups
            .iter()
            .filter(|g| g.group_id != moving.group_id)
            .take(12)
        {
            for dy in (-120..=120).step_by(4) {
                for dx in (-120..=120).step_by(4) {
                    let candidate = Transform {
                        translation: Point {
                            x: target.transform.translation.x + dx,
                            y: target.transform.translation.y + dy,
                        },
                        rotation: moving.transform.rotation,
                    };
                    let Ok(moved) = draft.move_group(&moving.group_id, &uuid(), &candidate) else {
                        continue;
                    };
                    if let Ok(plan) = moved.confirm(&live.snapshot, 5)
                        && plan.charged > 0
                    {
                        return (moving.group_id.clone(), candidate);
                    }
                }
            }
        }
    }
    panic!("no joining move found on the fixture board");
}

/// Drafts, previews and saves one move, returning the save result.
async fn save_move(game: &mut Game, subject: &str, group: &str, offset: i64) -> Value {
    let base = group_transform(game, group).await;
    let target = Transform {
        translation: Point {
            x: base.translation.x + offset,
            y: base.translation.y,
        },
        rotation: base.rotation,
    };
    save_move_to(game, subject, group, target).await
}

/// Drafts, previews and saves one move to an explicit transform.
async fn save_move_to(game: &mut Game, subject: &str, group: &str, target: Transform) -> Value {
    let (turn, generation) = draft_move_to(game, subject, group, target).await;
    let puzzle_id = puzzle(game).await;
    let state = &game.turns[&turn];
    let actions: Vec<Value> = server_actions(&state.draft)
        .unwrap()
        .iter()
        .map(|a| a.to_json())
        .collect();
    let payload = json!({
        "schemaVersion": 1,
        "puzzleId": puzzle_id,
        "turnId": turn,
        "commandId": uuid(),
        "turnRevision": state.revision,
        "generation": generation,
        "actions": actions,
        "draftRevision": state.draft_revision,
    });
    game.save(subject, &payload).await.unwrap()
}

fn undo_payload(puzzle_id: &str, target: &str) -> Value {
    json!({
        "schemaVersion": 1,
        "puzzleId": puzzle_id,
        "commandId": uuid(),
        "targetCommandId": target,
    })
}

#[tokio::test]
#[ignore = "needs TEST_DATABASE_URL"]
async fn undo_restores_the_board() {
    let (mut game, _store, _lock) = fresh().await;
    let puzzle_id = puzzle(&mut game).await;
    let group = group_ids(&mut game).await[0].clone();
    let original = group_transform(&mut game, &group).await;
    assert_eq!(
        game.latest_move(ALICE, &puzzle_id).await.unwrap()["commandId"],
        Value::Null
    );

    let saved = save_move(&mut game, ALICE, &group, 40).await;
    assert_eq!(saved["outcome"], "confirmed", "{saved}");
    let command = saved["commandId"].as_str().unwrap().to_owned();
    assert_eq!(
        game.latest_move(ALICE, &puzzle_id).await.unwrap()["commandId"],
        command
    );
    assert_ne!(group_transform(&mut game, &group).await, original);

    let undone = game
        .undo_move(ALICE, &undo_payload(&puzzle_id, &command))
        .await
        .unwrap();
    assert_eq!(undone["outcome"], "confirmed", "{undone}");
    assert_eq!(
        undone["boardVersion"].as_i64().unwrap(),
        saved["boardVersion"].as_i64().unwrap() + 1
    );
    assert_eq!(group_transform(&mut game, &group).await, original);
    assert_eq!(
        game.latest_move(ALICE, &puzzle_id).await.unwrap()["commandId"],
        Value::Null
    );
    // A single-group move is free, so the allowance is untouched. The refund for a move that
    // joins neighbors is checked by undo_refunds_the_allowance_of_a_joining_move.
    assert_eq!(undone["allowance"]["used"], 0, "{undone}");

    // The undone move is no longer the latest, so a second undo of it is stale.
    let again = game
        .undo_move(ALICE, &undo_payload(&puzzle_id, &command))
        .await
        .unwrap();
    assert_eq!(again["outcome"], "rejected", "{again}");
    assert_eq!(again["error"]["code"], "STALE_REVISION", "{again}");
}

#[tokio::test]
#[ignore = "needs TEST_DATABASE_URL"]
async fn undo_is_allowed_once_the_pieces_are_back_at_their_original_position() {
    let (mut game, _store, _lock) = fresh().await;
    let puzzle_id = puzzle(&mut game).await;
    let group = group_ids(&mut game).await[0].clone();
    let original = group_transform(&mut game, &group).await;
    let saved = save_move(&mut game, ALICE, &group, 40).await;
    let command = saved["commandId"].as_str().unwrap().to_owned();
    // Bob moves the same piece back by the same distance, so it sits at its original position.
    let back = save_move(&mut game, BOB, &group, -40).await;
    assert_eq!(back["outcome"], "confirmed", "{back}");
    assert_eq!(group_transform(&mut game, &group).await, original);
    let undone = game
        .undo_move(ALICE, &undo_payload(&puzzle_id, &command))
        .await
        .unwrap();
    assert_eq!(undone["outcome"], "confirmed", "{undone}");
    assert_eq!(group_transform(&mut game, &group).await, original);
}

#[tokio::test]
#[ignore = "needs TEST_DATABASE_URL"]
async fn undo_refunds_the_allowance_of_a_joining_move() {
    let (mut game, _store, _lock) = fresh().await;
    let puzzle_id = puzzle(&mut game).await;
    let (group, target) = find_joining_move(&mut game).await;
    let saved = save_move_to(&mut game, ALICE, &group, target).await;
    assert_eq!(saved["outcome"], "confirmed", "{saved}");
    let spent = saved["allowance"]["used"].as_i64().unwrap();
    assert!(spent >= 1, "a joining move must spend allowance: {saved}");
    let command = saved["commandId"].as_str().unwrap().to_owned();
    let undone = game
        .undo_move(ALICE, &undo_payload(&puzzle_id, &command))
        .await
        .unwrap();
    assert_eq!(undone["outcome"], "confirmed", "{undone}");
    assert_eq!(
        undone["allowance"]["used"], 0,
        "undo must refund the {spent} spent: {undone}"
    );
}

#[tokio::test]
#[ignore = "needs TEST_DATABASE_URL"]
async fn only_the_latest_move_can_be_undone() {
    let (mut game, _store, _lock) = fresh().await;
    let puzzle_id = puzzle(&mut game).await;
    let groups = group_ids(&mut game).await;
    let first = save_move(&mut game, ALICE, &groups[0], 40).await;
    let second = save_move(&mut game, ALICE, &groups[1], 40).await;
    assert_eq!(second["outcome"], "confirmed", "{second}");
    let target = first["commandId"].as_str().unwrap();
    let rejected = game
        .undo_move(ALICE, &undo_payload(&puzzle_id, target))
        .await
        .unwrap();
    assert_eq!(rejected["outcome"], "rejected", "{rejected}");
    assert_eq!(rejected["error"]["code"], "STALE_REVISION", "{rejected}");
    assert_eq!(
        rejected["error"]["message"],
        "Only your latest saved move can be undone"
    );
}

#[tokio::test]
#[ignore = "needs TEST_DATABASE_URL"]
async fn mosaic_object_piece_preview_move_snap_and_undo_work() {
    let (mut game, _store, _lock) =
        fresh_with_fixture("packages/generator/fixtures/mosaic-60.json").await;
    let live = game.live().await.unwrap();
    assert!(
        live.board
            .definition
            .pieces
            .iter()
            .all(|piece| (4..=9).contains(&piece.edges.len()))
    );

    let mut selected = None;
    'pieces: for moving_piece in live
        .board
        .definition
        .pieces
        .iter()
        .filter(|piece| piece.edges.len() >= 8)
    {
        let Some(moving_group) = live.snapshot.groups.iter().find(|group| {
            !group.final_position && group.piece_ids.contains(&moving_piece.piece_id)
        }) else {
            continue;
        };
        for edge in &moving_piece.edges {
            let Some(neighbor_id) = edge.neighbor_piece_id.as_ref() else {
                continue;
            };
            let Some(target_group) = live
                .snapshot
                .groups
                .iter()
                .find(|group| !group.final_position && group.piece_ids.contains(neighbor_id))
            else {
                continue;
            };
            selected = Some((
                moving_piece.piece_id.clone(),
                neighbor_id.clone(),
                moving_group.group_id.clone(),
                target_group.group_id.clone(),
                target_group.piece_ids.clone(),
                target_group.revision,
                target_group.transform,
            ));
            break 'pieces;
        }
    }
    let Some((
        moving_piece,
        target_piece,
        moving_group,
        target_group,
        target_piece_ids,
        target_revision,
        transform,
    )) = selected
    else {
        panic!("mosaic object piece has no loose neighbour");
    };
    let (turn, generation) = draft_join_to(
        &mut game,
        ALICE,
        &moving_group,
        &target_group,
        &target_piece_ids,
        target_revision,
        transform,
    )
    .await;
    let preview_groups = game.turns[&turn].draft.groups();
    assert!(preview_groups.iter().any(|group| {
        group.group.piece_ids.contains(&moving_piece)
            && group.group.piece_ids.contains(&target_piece)
    }));

    let puzzle_id = puzzle(&mut game).await;
    let state = &game.turns[&turn];
    let actions: Vec<Value> = server_actions(&state.draft)
        .unwrap()
        .iter()
        .map(|action| action.to_json())
        .collect();
    let payload = json!({
        "schemaVersion": 1,
        "puzzleId": puzzle_id,
        "turnId": turn,
        "commandId": uuid(),
        "turnRevision": state.revision,
        "generation": generation,
        "actions": actions,
        "draftRevision": state.draft_revision,
    });
    let saved = game.save(ALICE, &payload).await.unwrap();
    assert_eq!(saved["outcome"], "confirmed", "{saved}");
    let command = saved["commandId"].as_str().unwrap().to_owned();
    assert_eq!(
        game.live().await.unwrap().snapshot.groups.len(),
        live.snapshot.groups.len() - 1
    );

    let undone = game
        .undo_move(ALICE, &undo_payload(&puzzle_id, &command))
        .await
        .unwrap();
    assert_eq!(undone["outcome"], "confirmed", "{undone}");
    assert_eq!(
        game.live().await.unwrap().snapshot.groups.len(),
        live.snapshot.groups.len()
    );
}

#[tokio::test]
#[ignore = "needs TEST_DATABASE_URL"]
async fn undo_is_refused_once_another_player_changes_the_pieces() {
    let (mut game, _store, _lock) = fresh().await;
    let puzzle_id = puzzle(&mut game).await;
    let group = group_ids(&mut game).await[0].clone();
    let saved = save_move(&mut game, ALICE, &group, 40).await;
    let command = saved["commandId"].as_str().unwrap().to_owned();
    let later = save_move(&mut game, BOB, &group, 40).await;
    assert_eq!(later["outcome"], "confirmed", "{later}");
    let refused = game
        .undo_move(ALICE, &undo_payload(&puzzle_id, &command))
        .await
        .unwrap();
    assert_eq!(refused["outcome"], "rejected", "{refused}");
    assert_eq!(refused["error"]["code"], "STALE_REVISION", "{refused}");
    assert_eq!(
        refused["error"]["message"],
        "These pieces changed after your move"
    );
}

#[tokio::test]
#[ignore = "needs TEST_DATABASE_URL"]
async fn undo_is_busy_while_another_turn_holds_the_pieces() {
    let (mut game, _store, _lock) = fresh().await;
    let puzzle_id = puzzle(&mut game).await;
    let group = group_ids(&mut game).await[0].clone();
    let saved = save_move(&mut game, ALICE, &group, 40).await;
    let command = saved["commandId"].as_str().unwrap().to_owned();
    // Bob previews a move of the same group but does not save, so the group stays reserved.
    draft_move(&mut game, BOB, &group, 60).await;
    let busy = game
        .undo_move(ALICE, &undo_payload(&puzzle_id, &command))
        .await
        .expect_err("undo must be refused while the group is reserved");
    match busy {
        Failure::Coded { code, .. } => assert_eq!(code, "PIECE_BUSY"),
        other => panic!("expected PIECE_BUSY, got {other:?}"),
    }
}

#[tokio::test]
#[ignore = "needs TEST_DATABASE_URL"]
async fn public_names_are_stable_and_suffixed_on_collision() {
    let (_game, store, _lock) = fresh().await;
    // Find a second subject whose base name collides with the first one's.
    let subject = |i: u64| format!("00000000-0000-4000-8000-{i:012x}");
    let base = names::for_subject(&subject(0));
    let twin = (1..)
        .map(subject)
        .find(|s| names::for_subject(s) == base)
        .unwrap();

    let first = sessions::public_name(&store, &subject(0)).await.unwrap();
    assert_eq!(first, base);
    let second = sessions::public_name(&store, &twin).await.unwrap();
    assert_eq!(second, format!("{base} 2"));
    // Assigned once: repeating either lookup returns the same name.
    assert_eq!(
        sessions::public_name(&store, &subject(0)).await.unwrap(),
        base
    );
    assert_eq!(
        sessions::public_name(&store, &twin).await.unwrap(),
        format!("{base} 2")
    );
}
