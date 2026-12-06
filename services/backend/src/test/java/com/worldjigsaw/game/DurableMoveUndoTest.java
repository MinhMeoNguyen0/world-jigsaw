package com.worldjigsaw.game;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Primary;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;

@SpringBootTest
@Testcontainers
@Import(DurableMoveUndoTest.ClockConfig.class)
class DurableMoveUndoTest {
  @Container static PostgreSQLContainer postgres = new PostgreSQLContainer("postgres:18-alpine");
  @Autowired GameBoards boards;
  @Autowired ConfirmationJournal journal;
  @Autowired DraftRules rules;
  private final ObjectMapper mapper = new ObjectMapper();

  @TestConfiguration
  static class ClockConfig {
    @Bean
    @Primary
    Clock testClock() {
      return Clock.fixed(Instant.parse("2026-11-07T12:00:00Z"), ZoneOffset.UTC);
    }
  }

  @DynamicPropertySource
  static void properties(DynamicPropertyRegistry registry) {
    registry.add("spring.datasource.url", postgres::getJdbcUrl);
    registry.add("spring.datasource.username", postgres::getUsername);
    registry.add("spring.datasource.password", postgres::getPassword);
  }

  @Test
  void savesFiveMovesAndUndoRefundsExactlyOnceWithoutOverwritingAnotherPlayer() throws Exception {
    JsonNode fixture =
        mapper.readTree(
            Path.of("../../packages/contracts/v1/fixtures/board-and-batch.json").toFile());
    ObjectNode initial = fixture.path("snapshot").deepCopy();
    for (JsonNode group : initial.path("groups"))
      ((ObjectNode) group.path("transform")).put("rotation", 0);
    boards.importBoard(LocalDate.parse("2026-11-07"), fixture.path("definition"), initial);
    UUID puzzle = BoardValidator.id(initial, "puzzleId"),
        subject = UUID.randomUUID(),
        other = UUID.randomUUID();
    String group = initial.path("groups").get(0).path("groupId").asText();
    assertThat(journal.latestMove(subject, puzzle).path("commandId").isNull()).isTrue();
    assertThatThrownBy(() -> journal.latestMove(subject, UUID.randomUUID()))
        .isInstanceOf(PuzzleUnavailable.class);
    UUID saved = null;
    for (int i = 1; i <= 5; i++) {
      saved = UUID.randomUUID();
      JsonNode result = move(subject, puzzle, saved, group, -500 * i);
      assertThat(result.path("outcome").asText()).isEqualTo("confirmed");
      assertThat(result.path("allowance").path("remaining").asInt()).isEqualTo(5 - i);
      assertThat(move(subject, puzzle, saved, group, -500 * i)).isEqualTo(result);
    }
    assertThat(
            move(subject, puzzle, UUID.randomUUID(), group, -3000)
                .path("error")
                .path("code")
                .asText())
        .isEqualTo("QUOTA_EXCEEDED");
    assertThat(journal.latestMove(subject, puzzle).path("commandId").asText())
        .isEqualTo(saved.toString());
    ObjectNode undo = undo(puzzle, saved);
    JsonNode denied = journal.undoMove(other, undo, ignored -> {});
    assertThat(denied.path("outcome").asText()).isEqualTo("rejected");
    assertThatThrownBy(() ->
            journal.undoMove(
                subject,
                undo,
                groups -> {
                  throw new IllegalStateException("leased");
                }))
        .hasMessage("leased");
    JsonNode result = journal.undoMove(subject, undo, ignored -> {});
    assertThat(result.path("allowance").path("remaining").asInt()).isEqualTo(1);
    assertThat(journal.undoMove(subject, undo, ignored -> {})).isEqualTo(result);
    assertThat(journal.latestMove(subject, puzzle).path("commandId").isNull()).isTrue();
    JsonNode now = mapper.valueToTree(boards.currentFor(subject).get("snapshot"));
    assertThat(find(now, group).path("transform").path("translation").path("x").asInt())
        .isEqualTo(-2000);
    assertThat(find(now, group).path("revision").asLong())
        .isEqualTo(initial.path("groups").get(0).path("revision").asLong() + 6);
    assertThat(
            journal.undoMove(subject, undo(puzzle, saved), ignored -> {}).path("outcome").asText())
        .isEqualTo("rejected");
    UUID next = UUID.randomUUID();
    assertThat(move(subject, puzzle, next, group, -2500).path("outcome").asText())
        .isEqualTo("confirmed");
    assertThat(move(other, puzzle, UUID.randomUUID(), group, -3000).path("outcome").asText())
        .isEqualTo("confirmed");
    assertThat(
            journal
                .undoMove(subject, undo(puzzle, next), ignored -> {})
                .path("error")
                .path("code")
                .asText())
        .isEqualTo("STALE_REVISION");
    assertThat(
            mapper
                .valueToTree(boards.currentFor(subject).get("allowance"))
                .path("remaining")
                .asInt())
        .isZero();
  }

  private JsonNode move(UUID subject, UUID puzzle, UUID command, String group, int x) {
    ObjectNode payload =
        mapper
            .createObjectNode()
            .put("puzzleId", puzzle.toString())
            .put("commandId", command.toString())
            .put("x", x);
    return journal.confirm(
        subject,
        puzzle,
        command,
        payload,
        (definition, latest, remaining) -> {
          ObjectNode transform = find(latest, group).path("transform").deepCopy();
          ((ObjectNode) transform.path("translation")).put("x", x);
          try {
            var draft =
                rules.move(
                    rules.begin(definition, latest, remaining),
                    group,
                    UUID.randomUUID().toString(),
                    transform);
            var plan = rules.confirm(draft, latest, remaining);
            return new ConfirmationJournal.Plan(plan.snapshot(), plan.charged());
          } catch (DraftRules.RuleError rejected) {
            throw new ConfirmationJournal.Rejected(rejected.code, rejected.getMessage());
          }
        });
  }

  private ObjectNode undo(UUID puzzle, UUID saved) {
    return mapper
        .createObjectNode()
        .put("schemaVersion", 1)
        .put("puzzleId", puzzle.toString())
        .put("commandId", UUID.randomUUID().toString())
        .put("targetCommandId", saved.toString());
  }

  private JsonNode find(JsonNode snapshot, String id) {
    for (JsonNode group : snapshot.path("groups"))
      if (group.path("groupId").asText().equals(id)) return group;
    throw new IllegalArgumentException("Missing test group");
  }
}
