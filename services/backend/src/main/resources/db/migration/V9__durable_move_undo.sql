CREATE TABLE game_move_undos (
    subject_id UUID NOT NULL,
    command_id UUID NOT NULL,
    puzzle_id UUID NOT NULL REFERENCES game_boards(puzzle_id),
    definition_version BIGINT NOT NULL,
    board_version BIGINT NOT NULL,
    before_groups JSONB NOT NULL,
    after_groups JSONB NOT NULL,
    charged INTEGER NOT NULL CHECK (charged BETWEEN 0 AND 5),
    undone BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (subject_id, command_id),
    FOREIGN KEY (subject_id, command_id) REFERENCES game_commands(subject_id, command_id)
);
CREATE INDEX game_move_undos_latest ON game_move_undos(subject_id, puzzle_id, board_version DESC);
