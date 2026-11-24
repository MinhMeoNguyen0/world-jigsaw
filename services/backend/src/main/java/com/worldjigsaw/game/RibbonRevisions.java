package com.worldjigsaw.game;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.nio.file.Path;
import java.time.Clock;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.autoconfigure.condition.ConditionalOnNotWebApplication;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

/** Optional startup operation for a drained writer. Input comes from ribbon-revisions.ts. */
@Component
@ConditionalOnNotWebApplication
@ConditionalOnProperty("worldjigsaw.ribbon-revisions")
class RibbonRevisions implements ApplicationRunner {
  private static final Logger log = LoggerFactory.getLogger(RibbonRevisions.class);
  private final JdbcTemplate jdbc;
  private final GameWriterGuard writer;
  private final ConfirmationJournal journal;
  private final DraftRules rules;
  private final Clock clock;
  private final Path file;
  private final ObjectMapper mapper = new ObjectMapper();

  RibbonRevisions(
      JdbcTemplate jdbc,
      GameWriterGuard writer,
      ConfirmationJournal journal,
      DraftRules rules,
      Clock clock,
      @Value("${worldjigsaw.ribbon-revisions}") Path file) {
    this.jdbc = jdbc;
    this.writer = writer;
    this.journal = journal;
    this.rules = rules;
    this.clock = clock;
    this.file = file;
  }

  @Override
  @Transactional(rollbackFor = Exception.class)
  public void run(ApplicationArguments args) throws Exception {
    JsonNode revisions = mapper.readTree(file.toFile());
    if (revisions == null || !revisions.isArray())
      throw new IllegalArgumentException("Expected cut revisions");
    writer.transactionBarrier(jdbc);
    for (JsonNode revision : revisions) {
      JsonNode next = revision.required("definition");
      UUID puzzle = BoardValidator.id(next, "puzzleId");
      var row =
          jdbc.queryForMap(
              "SELECT definition::text, board_version, closes_at FROM game_boards WHERE puzzle_id ="
                  + " ? FOR UPDATE",
              puzzle);
      if (!clock.instant().isBefore(((java.sql.Timestamp) row.get("closes_at")).toInstant()))
        continue;
      JsonNode old = mapper.readTree((String) row.get("definition"));
      if (old.equals(next)) continue;
      long version = old.required("definitionVersion").longValue() + 1;
      long boardVersion = ((Number) row.get("board_version")).longValue() + 1;
      String from = old.at("/shape/generatorVersion").asText();
      String to = next.at("/shape/generatorVersion").asText();
      if (!((from.equals("world-jigsaw-grid-9") && to.equals("world-jigsaw-grid-10"))
              || (from.equals("world-jigsaw-grid-10") && to.equals("world-jigsaw-grid-9")))
          || !revision.required("from").equals(old.required("checksum"))
          || next.required("definitionVersion").longValue() != version
          || !fixedFields(old).equals(fixedFields(next)))
        throw new IllegalArgumentException("Cut revision does not match issued board " + puzzle);

      JsonNode saved = journal.snapshot(puzzle, version, boardVersion);
      rules.begin(next, saved, 5);
      if (LocalGeometry.hasForbiddenOverlap(next, saved))
        throw new IllegalArgumentException("Cut overlaps saved pieces on " + puzzle);

      jdbc.update(
          "INSERT INTO game_definition_history(puzzle_id, definition_version, board_version,"
              + " definition) VALUES (?, ?, ?, ?::jsonb)",
          puzzle,
          version,
          boardVersion,
          next.toString());
      jdbc.update(
          "UPDATE game_boards SET definition_version = ?, board_version = ?, definition = ?::jsonb"
              + " WHERE puzzle_id = ?",
          version,
          boardVersion,
          next.toString(),
          puzzle);
      log.info("Staged cut revision {} on {} at board version {}", version, puzzle, boardVersion);
    }
  }

  // A cut may change its profile, parameters and coordinates, including the
  // shared junctions. All other fields (including edge and neighbor IDs) are fixed.
  private static JsonNode fixedFields(JsonNode definition) {
    ObjectNode fixed = definition.deepCopy();
    fixed.remove(java.util.List.of("checksum", "definitionVersion", "shape"));
    fixed.set("seed", definition.at("/shape/seed"));
    for (JsonNode piece : fixed.required("pieces"))
      for (JsonNode edge : piece.required("edges"))
        ((ObjectNode) edge).remove(java.util.List.of("start", "segments"));
    return fixed;
  }
}
