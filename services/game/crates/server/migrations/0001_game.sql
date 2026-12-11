-- World Jigsaw game state (Rust server). One writer process owns this database and keeps
-- the live board in memory; these tables are its durable log and restart source.

CREATE TABLE puzzles (
    puzzle_id     uuid PRIMARY KEY,
    puzzle_day    date NOT NULL UNIQUE,
    definition    jsonb NOT NULL,
    closes_at     timestamptz NOT NULL,
    board_version bigint NOT NULL CHECK (board_version >= 0),
    snapshot      jsonb NOT NULL,
    imported_at   timestamptz NOT NULL DEFAULT now()
);

-- One boardChanged event per committed board version.
CREATE TABLE board_events (
    puzzle_id     uuid NOT NULL REFERENCES puzzles,
    board_version bigint NOT NULL,
    event         jsonb NOT NULL,
    PRIMARY KEY (puzzle_id, board_version)
);

-- Anonymous identities. Only a SHA-256 of the cookie secret is stored.
CREATE TABLE sessions (
    token_hash   text PRIMARY KEY,
    subject_id   uuid NOT NULL,
    display_name text NOT NULL,
    expires_at   timestamptz NOT NULL
);
CREATE INDEX sessions_expiry ON sessions (expires_at);

CREATE TABLE allowances (
    puzzle_id  uuid NOT NULL REFERENCES puzzles,
    subject_id uuid NOT NULL,
    used       integer NOT NULL CHECK (used BETWEEN 0 AND 5),
    PRIMARY KEY (puzzle_id, subject_id)
);

-- Turn identifiers are never reused and prove ownership after restart or expiry.
CREATE TABLE turns (
    turn_id    uuid PRIMARY KEY,
    puzzle_id  uuid NOT NULL,
    subject_id uuid NOT NULL
);

-- Idempotent confirm receipts: the same command ID replays, different content conflicts.
CREATE TABLE commands (
    subject_id        uuid NOT NULL,
    command_id        uuid NOT NULL,
    puzzle_id         uuid NOT NULL,
    turn_id           uuid,
    canonical_payload text NOT NULL,
    result            jsonb NOT NULL,
    PRIMARY KEY (subject_id, command_id)
);
CREATE INDEX commands_confirmed_turn ON commands (subject_id, turn_id)
    WHERE result ->> 'outcome' = 'confirmed';

-- Idempotent begin/cancel/undo receipts.
CREATE TABLE requests (
    subject_id        uuid NOT NULL,
    request_id        uuid NOT NULL,
    puzzle_id         uuid NOT NULL,
    request_kind      text NOT NULL CHECK (request_kind IN ('begin', 'cancel', 'undo')),
    canonical_payload text NOT NULL,
    result            jsonb NOT NULL,
    PRIMARY KEY (subject_id, request_id)
);

-- Durable move undo: one ledger row per confirmed move that changed the board. A later undo
-- restores `before_groups` and marks the row undone; only the subject's newest row is undoable.
CREATE TABLE move_undos (
    subject_id         uuid NOT NULL,
    command_id         uuid NOT NULL,
    puzzle_id          uuid NOT NULL REFERENCES puzzles,
    definition_version bigint NOT NULL,
    board_version      bigint NOT NULL,
    before_groups      jsonb NOT NULL,
    after_groups       jsonb NOT NULL,
    charged            integer NOT NULL CHECK (charged BETWEEN 0 AND 5),
    undone             boolean NOT NULL DEFAULT false,
    PRIMARY KEY (subject_id, command_id),
    FOREIGN KEY (subject_id, command_id) REFERENCES commands (subject_id, command_id)
);
CREATE INDEX move_undos_latest ON move_undos (subject_id, puzzle_id, board_version DESC);

-- Stable public animal names, one per anonymous subject; display names are unique.
CREATE TABLE public_names (
    subject_id   uuid PRIMARY KEY,
    display_name text NOT NULL UNIQUE
);
