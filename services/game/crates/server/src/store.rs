//! Durable storage. The process holds a Postgres advisory lock for its whole life, so it is
//! the only writer and can keep the live board in memory; the database is the restart
//! source and the idempotency ledger.

use chrono::NaiveDate;
use serde_json::Value;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{Connection, PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::error::{Failure, Result};
use crate::util::Instant;

/// Advisory lock key of the single writer, so two server processes can never write
/// concurrently.
const WRITER_LOCK: i64 = 0x574a_4947_5341_5645;

fn id(text: &str) -> Result<Uuid> {
    Uuid::parse_str(text).map_err(|_| Failure::BadRequest("Invalid UUID".into()))
}

pub struct StoredBoard {
    pub puzzle_id: String,
    pub day: NaiveDate,
    pub definition: Value,
    pub closes_at: Instant,
    pub snapshot: Value,
}

pub struct Session {
    pub subject: String,
    pub display_name: String,
    pub expires_at: Instant,
}

pub enum Receipt {
    Conflict,
    Found(Value),
}

#[derive(Clone)]
pub struct Store {
    pool: PgPool,
}

/// Holds the writer lock; dropping it releases the lock.
pub struct WriterLock {
    _connection: PgConnection,
}

impl Store {
    pub async fn connect(options: PgConnectOptions) -> anyhow::Result<(Self, WriterLock)> {
        let mut lock = PgConnection::connect_with(&options).await?;
        let acquired: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock($1)")
            .bind(WRITER_LOCK)
            .fetch_one(&mut lock)
            .await?;
        if !acquired {
            anyhow::bail!("another game writer holds this database");
        }
        let pool = PgPoolOptions::new()
            .max_connections(8)
            .connect_with(options)
            .await?;
        sqlx::migrate!("./migrations").run(&pool).await?;
        Ok((Self { pool }, WriterLock { _connection: lock }))
    }

    pub async fn healthy(&self) -> bool {
        sqlx::query("SELECT 1").execute(&self.pool).await.is_ok()
    }

    // ---- boards ------------------------------------------------------------------

    /// Trusted administrative import; each puzzle and each day can be assigned once.
    pub async fn import_board(
        &self,
        day: NaiveDate,
        closes_at: Instant,
        definition: &Value,
        snapshot: &Value,
    ) -> Result<()> {
        let puzzle = id(definition["puzzleId"].as_str().unwrap_or_default())?;
        let version = snapshot["boardVersion"].as_i64().unwrap_or_default();
        let inserted = sqlx::query(
            "INSERT INTO puzzles(puzzle_id, puzzle_day, definition, closes_at, board_version, snapshot)
             VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
        )
        .bind(puzzle)
        .bind(day)
        .bind(definition)
        .bind(closes_at)
        .bind(version)
        .bind(snapshot)
        .execute(&self.pool)
        .await?
        .rows_affected();
        if inserted != 1 {
            return Err(Failure::BadRequest(
                "puzzle identity or day already assigned".into(),
            ));
        }
        Ok(())
    }

    fn board_row(row: sqlx::postgres::PgRow) -> Result<StoredBoard> {
        Ok(StoredBoard {
            puzzle_id: row.try_get::<Uuid, _>("puzzle_id")?.to_string(),
            day: row.try_get("puzzle_day")?,
            definition: row.try_get("definition")?,
            closes_at: row.try_get("closes_at")?,
            snapshot: row.try_get("snapshot")?,
        })
    }

    pub async fn board_for_day(&self, day: NaiveDate) -> Result<Option<StoredBoard>> {
        let row = sqlx::query(
            "SELECT puzzle_id, puzzle_day, definition, closes_at, snapshot FROM puzzles WHERE puzzle_day = $1",
        )
        .bind(day)
        .fetch_optional(&self.pool)
        .await?;
        row.map(Self::board_row).transpose()
    }

    pub async fn board(&self, puzzle: &str) -> Result<Option<StoredBoard>> {
        let row = sqlx::query(
            "SELECT puzzle_id, puzzle_day, definition, closes_at, snapshot FROM puzzles WHERE puzzle_id = $1",
        )
        .bind(id(puzzle)?)
        .fetch_optional(&self.pool)
        .await?;
        row.map(Self::board_row).transpose()
    }

    pub async fn imported_days(&self, from: NaiveDate, to: NaiveDate) -> Result<Vec<NaiveDate>> {
        Ok(
            sqlx::query_scalar("SELECT puzzle_day FROM puzzles WHERE puzzle_day BETWEEN $1 AND $2")
                .bind(from)
                .bind(to)
                .fetch_all(&self.pool)
                .await?,
        )
    }

    pub async fn board_event(&self, puzzle: &str, version: i64) -> Result<Option<Value>> {
        Ok(sqlx::query_scalar(
            "SELECT event FROM board_events WHERE puzzle_id = $1 AND board_version = $2",
        )
        .bind(id(puzzle)?)
        .bind(version)
        .fetch_optional(&self.pool)
        .await?)
    }

    // ---- sessions ----------------------------------------------------------------

    pub async fn session(&self, token_hash: &str, now: Instant) -> Result<Option<Session>> {
        let row = sqlx::query(
            "SELECT subject_id, display_name, expires_at FROM sessions WHERE token_hash = $1 AND expires_at > $2",
        )
        .bind(token_hash)
        .bind(now)
        .fetch_optional(&self.pool)
        .await?;
        row.map(|r| {
            Ok(Session {
                subject: r.try_get::<Uuid, _>("subject_id")?.to_string(),
                display_name: r.try_get("display_name")?,
                expires_at: r.try_get("expires_at")?,
            })
        })
        .transpose()
    }

    pub async fn create_session(&self, token_hash: &str, session: &Session) -> Result<()> {
        sqlx::query("INSERT INTO sessions(token_hash, subject_id, display_name, expires_at) VALUES ($1, $2, $3, $4)")
            .bind(token_hash)
            .bind(id(&session.subject)?)
            .bind(&session.display_name)
            .bind(session.expires_at)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    // ---- allowances and turns ----------------------------------------------------

    pub async fn allowance_used(&self, puzzle: &str, subject: &str) -> Result<i64> {
        let used: Option<i32> = sqlx::query_scalar(
            "SELECT used FROM allowances WHERE puzzle_id = $1 AND subject_id = $2",
        )
        .bind(id(puzzle)?)
        .bind(id(subject)?)
        .fetch_optional(&self.pool)
        .await?;
        Ok(i64::from(used.unwrap_or(0)))
    }

    pub async fn reserve_turn(&self, puzzle: &str, subject: &str) -> Result<String> {
        for _ in 0..10 {
            let turn = Uuid::new_v4();
            let inserted = sqlx::query("INSERT INTO turns(turn_id, puzzle_id, subject_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING")
                .bind(turn)
                .bind(id(puzzle)?)
                .bind(id(subject)?)
                .execute(&self.pool)
                .await?
                .rows_affected();
            if inserted == 1 {
                return Ok(turn.to_string());
            }
        }
        Err(Failure::Internal("Unable to allocate turn ID".into()))
    }

    pub async fn owns_turn(&self, subject: &str, puzzle: &str, turn: &str) -> Result<bool> {
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM turns WHERE subject_id = $1 AND puzzle_id = $2 AND turn_id = $3",
        )
        .bind(id(subject)?)
        .bind(id(puzzle)?)
        .bind(id(turn)?)
        .fetch_one(&self.pool)
        .await?;
        Ok(count == 1)
    }

    // ---- receipts ----------------------------------------------------------------

    /// A stored confirm result for this command, or `Conflict` when the content differs.
    pub async fn command(
        &self,
        subject: &str,
        command: &str,
        canonical: &str,
    ) -> Result<Option<Receipt>> {
        let row = sqlx::query("SELECT canonical_payload, result FROM commands WHERE subject_id = $1 AND command_id = $2")
            .bind(id(subject)?)
            .bind(id(command)?)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|r| {
            let stored: String = r.get("canonical_payload");
            if stored == canonical {
                Receipt::Found(r.get("result"))
            } else {
                Receipt::Conflict
            }
        }))
    }

    pub async fn command_result(&self, subject: &str, command: &str) -> Result<Option<Value>> {
        Ok(sqlx::query_scalar(
            "SELECT result FROM commands WHERE subject_id = $1 AND command_id = $2",
        )
        .bind(id(subject)?)
        .bind(id(command)?)
        .fetch_optional(&self.pool)
        .await?)
    }

    pub async fn confirmed_for_turn(&self, subject: &str, turn: &str) -> Result<Option<Value>> {
        Ok(sqlx::query_scalar(
            "SELECT result FROM commands WHERE subject_id = $1 AND turn_id = $2 AND result ->> 'outcome' = 'confirmed' LIMIT 1",
        )
        .bind(id(subject)?)
        .bind(id(turn)?)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Saves a confirm result that leaves the board unchanged (rejection or no-op).
    pub async fn save_command(&self, record: &CommandRecord<'_>) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        insert_command(&mut tx, record).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Atomically commits a board change, its event, the allowance charge and the receipt.
    /// Commits one command's board change, allowance, receipt and undo-ledger entry atomically.
    pub async fn commit_board(
        &self,
        record: &CommandRecord<'_>,
        change: Option<&BoardChange<'_>>,
        used: i64,
        ledger: Ledger<'_>,
    ) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        let puzzle = id(record.puzzle)?;
        if let Some(change) = change {
            sqlx::query(
                "UPDATE puzzles SET board_version = $1, snapshot = $2 WHERE puzzle_id = $3",
            )
            .bind(change.board_version)
            .bind(change.snapshot)
            .bind(puzzle)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "INSERT INTO board_events(puzzle_id, board_version, event) VALUES ($1, $2, $3)",
            )
            .bind(puzzle)
            .bind(change.board_version)
            .bind(change.event)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query(
            "INSERT INTO allowances(puzzle_id, subject_id, used) VALUES ($1, $2, $3)
             ON CONFLICT (puzzle_id, subject_id) DO UPDATE SET used = EXCLUDED.used",
        )
        .bind(puzzle)
        .bind(id(record.subject)?)
        .bind(used as i32)
        .execute(&mut *tx)
        .await?;
        insert_command(&mut tx, record).await?;
        match ledger {
            Ledger::None => {}
            Ledger::Move(entry) => {
                sqlx::query(
                    "INSERT INTO move_undos(subject_id, command_id, puzzle_id, definition_version,
                     board_version, before_groups, after_groups, charged)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
                )
                .bind(id(entry.subject)?)
                .bind(id(entry.command)?)
                .bind(puzzle)
                .bind(entry.definition_version)
                .bind(entry.board_version)
                .bind(entry.before)
                .bind(entry.after)
                .bind(entry.charged as i32)
                .execute(&mut *tx)
                .await?;
            }
            Ledger::Undo(target) => {
                sqlx::query(
                    "UPDATE move_undos SET undone = true WHERE subject_id = $1 AND command_id = $2",
                )
                .bind(id(record.subject)?)
                .bind(id(target)?)
                .execute(&mut *tx)
                .await?;
            }
        }
        tx.commit().await?;
        Ok(())
    }

    /// The subject's newest move ledger row on a puzzle, undone or not.
    pub async fn latest_undo(&self, subject: &str, puzzle: &str) -> Result<Option<UndoRow>> {
        let row = sqlx::query(
            "SELECT command_id, undone, definition_version, before_groups, after_groups, charged
             FROM move_undos WHERE subject_id = $1 AND puzzle_id = $2
             ORDER BY board_version DESC LIMIT 1",
        )
        .bind(id(subject)?)
        .bind(id(puzzle)?)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|r| UndoRow {
            command: r.get::<Uuid, _>("command_id").to_string(),
            undone: r.get("undone"),
            definition_version: r.get("definition_version"),
            before: r.get("before_groups"),
            after: r.get("after_groups"),
            charged: i64::from(r.get::<i32, _>("charged")),
        }))
    }

    /// The subject's stable public name, if one was assigned.
    pub async fn public_name(&self, subject: &str) -> Result<Option<String>> {
        Ok(
            sqlx::query_scalar("SELECT display_name FROM public_names WHERE subject_id = $1")
                .bind(id(subject)?)
                .fetch_optional(&self.pool)
                .await?,
        )
    }

    /// Claims a display name for a subject; false when another subject already holds it.
    pub async fn claim_public_name(&self, subject: &str, name: &str) -> Result<bool> {
        let done = sqlx::query(
            "INSERT INTO public_names(subject_id, display_name) VALUES ($1, $2)
             ON CONFLICT (display_name) DO NOTHING",
        )
        .bind(id(subject)?)
        .bind(name)
        .execute(&self.pool)
        .await?;
        Ok(done.rows_affected() == 1)
    }

    pub async fn request(
        &self,
        subject: &str,
        request: &str,
        kind: &str,
        canonical: &str,
    ) -> Result<Option<Receipt>> {
        let row = sqlx::query(
            "SELECT request_kind, canonical_payload, result FROM requests WHERE subject_id = $1 AND request_id = $2",
        )
        .bind(id(subject)?)
        .bind(id(request)?)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|r| {
            let (stored_kind, stored): (String, String) =
                (r.get("request_kind"), r.get("canonical_payload"));
            if stored_kind == kind && stored == canonical {
                Receipt::Found(r.get("result"))
            } else {
                Receipt::Conflict
            }
        }))
    }

    /// Records a begin/cancel/undo receipt; returns the stored one if the ID was used.
    pub async fn record_request(
        &self,
        subject: &str,
        puzzle: &str,
        request: &str,
        kind: &str,
        canonical: &str,
        result: &Value,
    ) -> Result<Receipt> {
        let inserted = sqlx::query(
            "INSERT INTO requests(subject_id, request_id, puzzle_id, request_kind, canonical_payload, result)
             VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
        )
        .bind(id(subject)?)
        .bind(id(request)?)
        .bind(id(puzzle)?)
        .bind(kind)
        .bind(canonical)
        .bind(result)
        .execute(&self.pool)
        .await?
        .rows_affected();
        if inserted == 1 {
            return Ok(Receipt::Found(result.clone()));
        }
        self.request(subject, request, kind, canonical)
            .await?
            .ok_or_else(|| Failure::Internal("request receipt vanished".into()))
    }
}

pub struct CommandRecord<'a> {
    pub subject: &'a str,
    pub puzzle: &'a str,
    pub command: &'a str,
    pub turn: Option<&'a str>,
    pub canonical: &'a str,
    pub result: &'a Value,
}

pub struct BoardChange<'a> {
    pub board_version: i64,
    pub snapshot: &'a Value,
    pub event: &'a Value,
}

/// What a board commit does to the move undo ledger.
pub enum Ledger<'a> {
    None,
    /// A confirmed move that changed the board becomes undoable.
    Move(MoveUndo<'a>),
    /// An undo marks this command's ledger row as undone.
    Undo(&'a str),
}

pub struct MoveUndo<'a> {
    pub subject: &'a str,
    pub command: &'a str,
    pub definition_version: i64,
    pub board_version: i64,
    pub before: &'a Value,
    pub after: &'a Value,
    pub charged: i64,
}

pub struct UndoRow {
    pub command: String,
    pub undone: bool,
    pub definition_version: i64,
    pub before: Value,
    pub after: Value,
    pub charged: i64,
}

async fn insert_command(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    record: &CommandRecord<'_>,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO commands(subject_id, command_id, puzzle_id, turn_id, canonical_payload, result)
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(id(record.subject)?)
    .bind(id(record.command)?)
    .bind(id(record.puzzle)?)
    .bind(record.turn.map(id).transpose()?)
    .bind(record.canonical)
    .bind(record.result)
    .execute(&mut **tx)
    .await?;
    Ok(())
}
