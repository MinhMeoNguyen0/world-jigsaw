package com.worldjigsaw.game;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.networknt.schema.InputFormat;
import java.nio.file.Path;
import java.util.UUID;
import org.junit.jupiter.api.Test;

class GameWireValidatorTest {
  private final ObjectMapper mapper = new ObjectMapper();
  private final GameWireValidator wire = new GameWireValidator();

  GameWireValidatorTest() throws Exception {}

  @Test
  void streamDispatchValidatesTheSameDocumentAndRejectsAmbiguousFrames() throws Exception {
    String id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    ObjectNode subscribe =
        mapper
            .createObjectNode()
            .put("schemaVersion", 1)
            .put("type", "subscribe.v2")
            .put("puzzleId", id)
            .put("includeDraftUpdates", true)
            .putNull("afterBoardVersion");
    assertThat(wire.parseStream(subscribe.toString())).isEqualTo(subscribe);
    ObjectNode cursor =
        mapper
            .createObjectNode()
            .put("schemaVersion", 1)
            .put("type", "cursor.update")
            .put("puzzleId", id);
    cursor.putNull("position");
    assertThat(wire.parseStream(cursor.toString())).isEqualTo(cursor);
    for (String raw :
        new String[] {
          subscribe + " {}",
          subscribe.deepCopy().without("afterBoardVersion").toString(),
          subscribe + " null",
          "{\"type\":\"heartbeat\"," + subscribe.toString().substring(1),
          subscribe.deepCopy().put("includeDraftUpdates", "yes").toString(),
          subscribe.deepCopy().put("unexpected", true).toString(),
          subscribe.deepCopy().put("type", "unknown").toString(),
          "null",
          "[]",
          ""
        }) {
      assertThatThrownBy(() -> wire.parseStream(raw)).isInstanceOf(IllegalArgumentException.class);
    }
    ObjectNode begin =
        mapper.createObjectNode().put("schemaVersion", 1).put("puzzleId", id).put("requestId", id);
    assertThatThrownBy(() -> wire.parse("BeginTurn", begin + " {}"))
        .isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void rejectsDuplicateKeysInAnOtherwiseValidCommand() throws Exception {
    String id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    ObjectNode begin =
        mapper.createObjectNode().put("schemaVersion", 1).put("puzzleId", id).put("requestId", id);
    assertThat(wire.parse("BeginTurn", begin.toString())).isEqualTo(begin);

    String duplicate = "{\"schemaVersion\":1," + begin.toString().substring(1);
    assertThat(mapper.readTree(duplicate)).isEqualTo(begin);
    assertThatThrownBy(() -> wire.parse("BeginTurn", duplicate))
        .isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void selectedDefinitionsEnforceShapeFormatsAndIntegerBounds() throws Exception {
    String id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    ObjectNode begin =
        mapper.createObjectNode().put("schemaVersion", 1).put("puzzleId", id).put("requestId", id);
    assertThat(wire.parse("BeginTurn", begin.toString())).isEqualTo(begin);
    assertThatThrownBy(() -> wire.parse("Subscribe", begin.toString()))
        .isInstanceOf(IllegalArgumentException.class);
    ObjectNode extra = begin.deepCopy().put("unexpected", true);
    assertThatThrownBy(() -> wire.parse("BeginTurn", extra.toString()))
        .isInstanceOf(IllegalArgumentException.class);
    ObjectNode missing = begin.deepCopy();
    missing.remove("requestId");
    assertThatThrownBy(() -> wire.parse("BeginTurn", missing.toString()))
        .isInstanceOf(IllegalArgumentException.class);
    ObjectNode badId = begin.deepCopy().put("puzzleId", "not-a-uuid");
    assertThatThrownBy(() -> wire.parse("BeginTurn", badId.toString()))
        .isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> wire.parse("BeginTurn", "{"))
        .isInstanceOf(IllegalArgumentException.class);

    ObjectNode subscribe =
        mapper
            .createObjectNode()
            .put("schemaVersion", 1)
            .put("type", "subscribe")
            .put("puzzleId", id)
            .put("afterBoardVersion", 9007199254740991L);
    assertThat(wire.parse("Subscribe", subscribe.toString())).isEqualTo(subscribe);
    subscribe.put("afterBoardVersion", 1.0);
    assertThat(wire.parse("Subscribe", subscribe.toString())).isEqualTo(subscribe);
    subscribe.put("afterBoardVersion", 1.5);
    assertThatThrownBy(() -> wire.parse("Subscribe", subscribe.toString()))
        .isInstanceOf(IllegalArgumentException.class);
    subscribe.put("afterBoardVersion", 9007199254740992L);
    assertThatThrownBy(() -> wire.parse("Subscribe", subscribe.toString()))
        .isInstanceOf(IllegalArgumentException.class);
    subscribe.put("afterBoardVersion", 1);
    subscribe.put("type", "heartbeat");
    assertThatThrownBy(() -> wire.parse("Subscribe", subscribe.toString()))
        .isInstanceOf(IllegalArgumentException.class);

    String padded = begin + " ".repeat(65536 - begin.toString().length());
    assertThat(wire.parse("BeginTurn", padded)).isEqualTo(begin);
    assertThatThrownBy(() -> wire.parse("BeginTurn", padded + " "))
        .isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void cachedDefinitionsResolveReferencesAndValidateDateTime() throws Exception {
    JsonNode fixture =
        mapper.readTree(
            Path.of("../../packages/contracts/v1/fixtures/board-and-batch.json").toFile());
    ContractSchemas contracts = new ContractSchemas();
    var definition = contracts.definition("Definition");
    var snapshot = contracts.definition("Snapshot");
    var preview = contracts.definition("Preview");
    assertThat(definition.validate(fixture.path("definition").toString(), InputFormat.JSON))
        .isEmpty();
    assertThat(snapshot.validate(fixture.path("snapshot").toString(), InputFormat.JSON)).isEmpty();
    assertThat(definition.validate(fixture.path("snapshot").toString(), InputFormat.JSON))
        .isNotEmpty();
    assertThat(snapshot.validate(fixture.path("definition").toString(), InputFormat.JSON))
        .isNotEmpty();
    ObjectNode invalid = fixture.path("preview").deepCopy();
    assertThat(preview.validate(invalid.toString(), InputFormat.JSON)).isEmpty();
    invalid.put("expiresAt", "not-a-dateZ");
    assertThat(preview.validate(invalid.toString(), InputFormat.JSON)).isNotEmpty();
  }

  @Test
  void undoReceiptAcceptsUpToEightySurvivors() throws Exception {
    var validator = new ContractSchemas().definition("UndoResult");
    JsonNode fixture =
        mapper.readTree(
            Path.of("../../packages/contracts/v1/fixtures/board-and-batch.json").toFile());
    ObjectNode result =
        mapper
            .createObjectNode()
            .put("schemaVersion", 1)
            .put("puzzleId", fixture.path("confirm").path("puzzleId").textValue())
            .put("turnId", fixture.path("confirm").path("turnId").textValue())
            .put("requestId", UUID.randomUUID().toString())
            .put("turnRevision", 1)
            .put("generation", 1)
            .put("actionId", UUID.randomUUID().toString());
    ArrayNode actions = result.putArray("actions");
    for (int i = 0; i < 81; i++) {
      ObjectNode action = fixture.path("confirm").path("actions").get(0).deepCopy();
      action.put("actionId", UUID.randomUUID().toString());
      actions.add(action);
      if (i == 5 || i == 79)
        assertThat(validator.validate(result.toString(), InputFormat.JSON)).isEmpty();
    }
    assertThat(validator.validate(result.toString(), InputFormat.JSON)).isNotEmpty();
  }

  @Test
  void sharedCommandAndPreviewShapesValidateAndDuplicatesFailClosed() throws Exception {
    JsonNode fixture =
        mapper.readTree(
            Path.of("../../packages/contracts/v1/fixtures/board-and-batch.json").toFile());
    ObjectNode confirm = fixture.path("confirm").deepCopy();
    assertThat(wire.parse("Confirm", confirm.toString())).isEqualTo(confirm);
    ObjectNode submit = fixture.path("preview").deepCopy();
    submit.put("type", "preview.submit");
    submit.remove("expiresAt");
    assertThat(wire.parse("PreviewSubmit", submit.toString())).isEqualTo(submit);
    ((ObjectNode) confirm.path("actions").get(1))
        .put("actionId", confirm.path("actions").get(0).path("actionId").textValue().toUpperCase());
    ObjectNode duplicateActions = confirm;
    assertThatThrownBy(() -> wire.parse("Confirm", duplicateActions.toString()))
        .isInstanceOf(IllegalArgumentException.class);
    confirm = fixture.path("confirm").deepCopy();
    ArrayNode revisions = (ArrayNode) confirm.path("actions").get(0).path("baseRevisions");
    ((ObjectNode) revisions.get(0)).put("groupId", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    revisions.addObject().put("groupId", "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA").put("revision", 3);
    ObjectNode invalid = confirm;
    assertThatThrownBy(() -> wire.parse("Confirm", invalid.toString()))
        .isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> wire.parse("BeginTurn", " ".repeat(65537)))
        .isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void generatedPiecePreviewMatchesWireSchema() throws Exception {
    JsonNode board =
        mapper.readTree(Path.of("../../packages/generator/fixtures/sample-80.json").toFile());
    JsonNode group = board.path("snapshot").path("groups").get(0);
    ObjectNode p =
        mapper
            .createObjectNode()
            .put("schemaVersion", 1)
            .put("type", "preview.submit")
            .put("puzzleId", board.path("snapshot").path("puzzleId").textValue())
            .put("turnId", java.util.UUID.randomUUID().toString())
            .put("generation", 0)
            .put("sequence", 1);
    ObjectNode action =
        p.putObject("action")
            .put("actionId", java.util.UUID.randomUUID().toString())
            .put("kind", "piece")
            .put("targetId", group.path("pieceIds").get(0).textValue());
    action.putArray("affectedPieceIds").add(group.path("pieceIds").get(0).textValue());
    action
        .putArray("baseRevisions")
        .addObject()
        .put("groupId", group.path("groupId").textValue())
        .put("revision", group.path("revision").longValue());
    ObjectNode transform = action.putObject("intendedTransform");
    transform.putObject("translation").put("x", 0).put("y", 0);
    transform.put("rotation", 0);
    assertThat(wire.parse("PreviewSubmit", p.toString())).isNotNull();
  }
}
