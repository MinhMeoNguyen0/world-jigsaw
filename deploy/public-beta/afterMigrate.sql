-- Flyway runs this as wj_migrate after schema migration, before the game starts.
-- Each game_* journal and the board import need SELECT and INSERT. Only mutable
-- state needs UPDATE or DELETE. The runtime role cannot write Flyway's history.
GRANT SELECT, INSERT ON puzzles, game_boards, game_pieces, game_groups,
  game_group_pieces, game_subjects, game_public_names, game_allowances, game_sessions, game_commands, game_move_undos,
  game_events, game_turn_ids, game_group_ids, game_requests, game_writer_ownership,
  game_definition_history, game_shape_requests TO wj_game;
GRANT UPDATE ON game_allowances, game_boards, game_groups, game_writer_ownership, game_move_undos TO wj_game;
-- SELECT ... FOR UPDATE requires UPDATE privilege on at least one column.
GRANT UPDATE (subject_id) ON game_subjects TO wj_game;
GRANT DELETE ON game_groups, game_group_pieces TO wj_game;
