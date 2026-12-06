package com.worldjigsaw.game;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.math.BigInteger;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;

class LocalGeometryTest {
  private final ObjectMapper mapper = new ObjectMapper();

  @Test
  void storedContoursRemainValidAndRejectSelfIntersections() throws Exception {
    for (String filename : new String[] {"review-60.json", "offset-fit-4.json"}) {
      JsonNode board =
          mapper.readTree(Path.of("../../packages/generator/fixtures/" + filename).toFile());
      LocalGeometry.validateContours(board.path("definition"));
    }
    ObjectNode definition = mapper.createObjectNode();
    ObjectNode piece = definition.putArray("pieces").addObject();
    piece.putObject("solvedPosition").put("x", 0).put("y", 0);
    ArrayNode edges = piece.putArray("edges");
    int[][] points = {{0, 0}, {100000, 100000}, {0, 100000}, {100000, 0}};
    for (int i = 0; i < points.length; i++) {
      int[] from = points[i], to = points[(i + 1) % points.length];
      ObjectNode edge = edges.addObject();
      edge.putObject("start").put("x", from[0]).put("y", from[1]);
      edge.putArray("segments")
          .addObject()
          .put("kind", "line")
          .putObject("to")
          .put("x", to[0])
          .put("y", to[1]);
    }
    assertThatThrownBy(() -> LocalGeometry.validateContours(definition))
        .isInstanceOf(IllegalArgumentException.class)
        .hasMessageContaining("invalid contour polygon");
  }

  @Test
  void independentSquareVectorsCoverSnapBoundaries() throws Exception {
    JsonNode vectors =
        mapper.readTree(
            Path.of("../../packages/contracts/v1/fixtures/local-geometry-v1.json").toFile());
    for (JsonNode vector : vectors.path("snapCases")) {
      assertThat(
              LocalGeometry.canSnap(
                  vectors.path("pieces").get(vector.path("moving").intValue()),
                  vector.path("movingTransform"),
                  vectors.path("pieces").get(vector.path("target").intValue()),
                  vector.path("targetTransform")))
          .as(vector.path("name").textValue())
          .isEqualTo(vector.path("allowed").booleanValue());
    }
  }

  @Test
  void offsetRibbonUsesStoredCurvesForSnappingAtEveryQuarterTurn() throws Exception {
    JsonNode board =
        mapper.readTree(Path.of("../../packages/generator/fixtures/offset-fit-4.json").toFile());
    JsonNode definition = board.path("definition"), snapshot = board.path("snapshot");
    new BoardValidator().validate(definition, snapshot);
    JsonNode left = definition.path("pieces").get(0), right = definition.path("pieces").get(1);
    long tolerance =
        (long)
            Math.min(
                LocalGeometry.snapToleranceUpperBound(
                    definition, java.util.Set.of(BoardValidator.id(left, "pieceId"))),
                LocalGeometry.snapToleranceUpperBound(
                    definition, java.util.Set.of(BoardValidator.id(right, "pieceId"))));
    assertThat(tolerance).isEqualTo(6666);
    for (int angle : new int[] {0, 90000, 180000, 270000}) {
      ObjectNode a = mapper.createObjectNode().put("rotation", angle);
      a.putObject("translation").put("x", 0).put("y", 0);
      ObjectNode b = a.deepCopy();
      ObjectNode shift = (ObjectNode) b.path("translation");
      shift.put("x", tolerance);
      assertThat(LocalGeometry.canSnap(left, a, right, b)).isTrue();
      shift.put("x", tolerance + 1);
      assertThat(LocalGeometry.canSnap(left, a, right, b)).isFalse();
      shift.put("x", 0);
      b.put("rotation", (angle + 90000) % 360000);
      assertThat(LocalGeometry.canSnap(left, a, right, b)).isFalse();
    }
  }

  @Test
  void snapRejectsMalformedAndLegacyTransforms() throws Exception {
    JsonNode vectors =
        mapper.readTree(
            Path.of("../../packages/contracts/v1/fixtures/local-geometry-v1.json").toFile());
    JsonNode left = vectors.path("pieces").get(0), right = vectors.path("pieces").get(1);
    ObjectNode valid = mapper.createObjectNode().put("rotation", 0);
    valid.putObject("translation").put("x", 0).put("y", 0);
    ObjectNode invalid = valid.deepCopy();
    ((ObjectNode) invalid.path("translation")).put("x", Long.MIN_VALUE);
    assertThatThrownBy(() -> LocalGeometry.canSnap(left, valid, right, invalid))
        .isInstanceOf(IllegalArgumentException.class);
    ((ObjectNode) invalid.path("translation")).put("x", new BigInteger("18446744073709551616"));
    assertThatThrownBy(() -> LocalGeometry.canSnap(left, valid, right, invalid))
        .isInstanceOf(IllegalArgumentException.class);
    ((ObjectNode) invalid.path("translation")).put("x", 0);
    invalid.put("rotation", 12345);
    assertThatThrownBy(() -> LocalGeometry.canSnap(left, valid, right, invalid))
        .isInstanceOf(IllegalArgumentException.class)
        .hasMessageContaining("unsupported transform");
  }
}
