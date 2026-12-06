package com.worldjigsaw.game;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertThrows;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Clock;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;
import org.erdtman.jcs.JsonCanonicalizer;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Primary;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;

@SpringBootTest
@Testcontainers
@Import(GamePreviewStateTest.Config.class)
class GamePreviewStateTest {
  @Container static PostgreSQLContainer postgres = new PostgreSQLContainer("postgres:18-alpine");
  static final AtomicReference<Instant> NOW =
      new AtomicReference<>(Instant.parse("2026-11-07T12:00:00Z"));
  @Autowired GameBoards boards;
  @Autowired DraftRules rules;
  @Autowired JdbcTemplate jdbc;
  @Autowired PlatformTransactionManager transactions;
  private final ObjectMapper mapper = new ObjectMapper();

  @TestConfiguration
  static class Config {
    @Bean
    @Primary
    Clock testClock() {
      return new Clock() {
        public ZoneId getZone() {
          return ZoneOffset.UTC;
        }

        public Clock withZone(ZoneId zone) {
          return Clock.fixed(instant(), zone);
        }

        public Instant instant() {
          return NOW.get();
        }
      };
    }
  }

  @DynamicPropertySource
  static void database(DynamicPropertyRegistry r) {
    r.add("spring.datasource.url", postgres::getJdbcUrl);
    r.add("spring.datasource.username", postgres::getUsername);
    r.add("spring.datasource.password", postgres::getPassword);
  }

  @Test
  void previewReadsRemainFreshAtomicAndFencedAcrossReplacementAndMidnight() throws Exception {
    JsonNode fixture =
        mapper.readTree(
            Path.of("../../packages/contracts/v1/fixtures/board-and-batch.json").toFile());
    boards.importBoard(
        LocalDate.parse("2026-11-07"), fixture.path("definition"), fixture.path("snapshot"));
    UUID subject = UUID.randomUUID();
    UUID puzzle = BoardValidator.id(fixture.path("definition"), "puzzleId");
    jdbc.update("INSERT INTO game_subjects(subject_id) VALUES (?)", subject);
    var full = new LinkedHashMap<>(boards.currentFor(subject));
    full.remove("definition");
    assertThat(boards.currentStateFor(subject)).isEqualTo(full).doesNotContainKey("definition");
    DraftRules.Draft draft = rules.begin(fixture.path("definition"), fixture.path("snapshot"), 5);

    jdbc.update(
        "INSERT INTO game_allowances(subject_id, puzzle_id, used) VALUES (?, ?, 2)",
        subject,
        puzzle);
    JsonNode state = mapper.valueToTree(boards.currentStateFor(subject));
    assertThat(state.path("allowance").path("remaining").asInt()).isEqualTo(3);
    assertThat(
            mapper
                .valueToTree(boards.currentStateFor(UUID.randomUUID()))
                .path("allowance")
                .path("remaining")
                .asInt())
        .isEqualTo(5);

    // Independent transactions change version and pose together. No read may mix the two.
    var tx = new TransactionTemplate(transactions);
    try (var executor = Executors.newSingleThreadExecutor()) {
      var writing =
          executor.submit(() -> {
            for (int version = 8; version < 28; version++) {
              int next = version;
              tx.executeWithoutResult(ignored -> {
                jdbc.update(
                    "UPDATE game_boards SET board_version = ? WHERE puzzle_id = ?", next, puzzle);
                jdbc.update(
                    "UPDATE game_groups SET translation_x = ? WHERE puzzle_id = ? AND group_id ="
                        + " ?::uuid",
                    next,
                    puzzle,
                    "00000000-0000-4000-8000-000000000201");
              });
            }
          });
      for (int i = 0; i < 50; i++) {
        JsonNode snapshot = mapper.valueToTree(boards.currentStateFor(subject)).path("snapshot");
        int version = snapshot.path("boardVersion").asInt();
        assertThat(
                snapshot
                    .path("groups")
                    .get(0)
                    .path("transform")
                    .path("translation")
                    .path("x")
                    .asInt())
            .isEqualTo(version == 7 ? -1000 : version);
      }
      writing.get();
    }

    ObjectNode replacement = fixture.path("definition").deepCopy();
    replacement.put("definitionVersion", 2);
    replacement.remove("checksum");
    replacement.put(
        "checksum",
        "sha256:"
            + HexFormat.of()
                .formatHex(
                    MessageDigest.getInstance("SHA-256")
                        .digest(new JsonCanonicalizer(replacement.toString()).getEncodedUTF8())));
    tx.executeWithoutResult(ignored -> {
      jdbc.update(
          "INSERT INTO game_definition_history(puzzle_id, definition_version, board_version,"
              + " definition) VALUES (?, 2, 28, ?::jsonb)",
          puzzle,
          replacement.toString());
      jdbc.update(
          "UPDATE game_boards SET definition_version = 2, board_version = 28, definition = ?::jsonb"
              + " WHERE puzzle_id = ?",
          replacement.toString(),
          puzzle);
    });
    JsonNode changed = mapper.valueToTree(boards.currentStateFor(subject));
    assertThat(changed.path("snapshot").path("definitionVersion").asInt()).isEqualTo(2);
    assertThat(
            assertThrows(
                IllegalArgumentException.class,
                () -> rules.confirm(draft, changed.path("snapshot"), 3)))
        .hasMessage("version mismatch");
    assertThat(
            mapper
                .valueToTree(boards.currentFor(subject))
                .path("definition")
                .path("definitionVersion")
                .asInt())
        .isEqualTo(2);

    NOW.set(Instant.parse("2026-11-08T00:00:00Z"));
    assertThrows(PuzzleUnavailable.class, () -> boards.currentStateFor(subject));
    ObjectNode tomorrow = fixture.path("definition").deepCopy();
    ObjectNode tomorrowSnapshot = fixture.path("snapshot").deepCopy();
    tomorrow.put("puzzleId", UUID.randomUUID().toString());
    tomorrowSnapshot.set("puzzleId", tomorrow.path("puzzleId"));
    tomorrow.remove("checksum");
    tomorrow.put(
        "checksum",
        "sha256:"
            + HexFormat.of()
                .formatHex(
                    MessageDigest.getInstance("SHA-256")
                        .digest(new JsonCanonicalizer(tomorrow.toString()).getEncodedUTF8())));
    boards.importBoard(LocalDate.parse("2026-11-08"), tomorrow, tomorrowSnapshot);
    JsonNode nextDay = mapper.valueToTree(boards.currentStateFor(subject));
    assertThat(nextDay.path("snapshot").path("puzzleId")).isEqualTo(tomorrow.path("puzzleId"));
    assertThat(nextDay.path("allowance").path("remaining").asInt()).isEqualTo(5);
  }
}
