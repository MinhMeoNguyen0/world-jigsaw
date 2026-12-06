-- Run using psql -XqAt -v ON_ERROR_STOP=1 on wj_game. Output is a canonical line stream.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL DateStyle TO 'ISO, YMD';
SET LOCAL search_path TO pg_catalog, public;

-- A history backfilled by V7 can start above board version zero.
DO $check$
BEGIN
  IF EXISTS (
    SELECT FROM public.puzzles p
    LEFT JOIN public.game_boards b ON b.puzzle_id = p.id
    LEFT JOIN public.game_definition_history h
      ON h.puzzle_id = b.puzzle_id AND h.definition_version = b.definition_version
    WHERE b.puzzle_id IS NULL OR h.puzzle_id IS NULL OR h.definition IS DISTINCT FROM b.definition
       OR h.board_version > b.board_version
       OR b.definition->>'puzzleId' IS DISTINCT FROM p.id::text
       OR b.closes_at IS DISTINCT FROM ((p.puzzle_day + 1)::timestamp AT TIME ZONE 'UTC')
  ) THEN
    RAISE EXCEPTION 'Incomplete persisted board or definition history';
  END IF;
END
$check$;

SELECT 'world-jigsaw-game-inventory-v1';
SELECT jsonb_build_array(
    'board', p.puzzle_day, p.id, b.closes_at, b.board_version, b.definition_version,
    first_version.definition->>'checksum', b.definition->>'checksum',
    jsonb_array_length(b.definition->'pieces'), b.definition->>'image'
  )::text
FROM public.puzzles p JOIN public.game_boards b ON b.puzzle_id = p.id
CROSS JOIN LATERAL (
  SELECT h.definition FROM public.game_definition_history h
  WHERE h.puzzle_id = p.id ORDER BY h.board_version LIMIT 1
) first_version
ORDER BY p.puzzle_day;

-- Hash every player/board row, including empty table markers. Sorting the per-row
-- hashes avoids dependence on physical tuple order. The writer ownership token
-- changes at startup. Flyway's own metadata is verified by migration validation.
SELECT format(
  'SELECT %L; SELECT encode(sha256(convert_to(to_jsonb(r)::text, %L)), %L) COLLATE "C" AS fingerprint FROM public.%I r ORDER BY 1',
  'table ' || c.relname, 'UTF8', 'hex', c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
  AND (c.relname = 'puzzles' OR left(c.relname, 5) = 'game_')
  AND c.relname <> 'game_writer_ownership'
ORDER BY c.relname COLLATE "C"
\gexec
COMMIT;

\connect wj_chat
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT 'world-jigsaw-chat-settings-v1';
SELECT jsonb_build_array(id, max_graphemes, unicode_version)::text
FROM public.chat_settings ORDER BY id;
COMMIT;
