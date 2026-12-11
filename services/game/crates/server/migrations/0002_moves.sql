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
