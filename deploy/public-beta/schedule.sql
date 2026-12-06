-- Read-only preflight. Return the first missing slot, or reject foreign/partial data.
WITH expected(slot, day, id, checksum) AS (
  VALUES
    ('first', :'day'::date, '21f8f50a-7189-5176-988e-b4420c5a3da4'::uuid,
      'sha256:5a40345ae9f39c4c92d5e095966798e3f0eead90b2a546f722609e93f6cf70be'),
    ('next', :'day'::date + 1, '10353f5b-1554-5cd5-ba21-ff01f23c9d40'::uuid,
      'sha256:71fe3d1a17f975fb19ba528e17a7d612a96d3f2874c443970ff416c1397707ac')
), verified AS (
  SELECT e.slot FROM expected e
  JOIN puzzles p ON p.puzzle_day = e.day AND p.id = e.id
  JOIN game_boards b ON b.puzzle_id = p.id
  JOIN game_definition_history h ON h.puzzle_id = p.id AND h.board_version = 0
  WHERE b.closes_at = ((e.day + 1)::timestamp AT TIME ZONE 'UTC')
    AND h.definition->>'checksum' = e.checksum
    AND h.definition->>'image' = 'fixture://original-landscape'
    AND b.definition->>'image' = 'fixture://original-landscape'
    AND jsonb_array_length(b.definition->'pieces') = 60
)
SELECT CASE
  WHEN (SELECT count(*) FROM puzzles) <> (SELECT count(*) FROM verified)
    OR (NOT EXISTS (SELECT FROM puzzles) AND EXISTS (SELECT FROM game_subjects))
    THEN 'unexpected'
  WHEN NOT EXISTS (SELECT FROM verified WHERE slot = 'first') THEN 'first'
  WHEN NOT EXISTS (SELECT FROM verified WHERE slot = 'next') THEN 'next'
  ELSE 'ready'
END;
