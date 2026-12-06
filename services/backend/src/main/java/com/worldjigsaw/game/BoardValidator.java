package com.worldjigsaw.game;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.networknt.schema.Schema;
import java.io.IOException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.erdtman.jcs.JsonCanonicalizer;
import org.springframework.stereotype.Component;

/** Validates the shared wire shape and the board invariants before any database writes. */
@Component
public class BoardValidator {
  private final ObjectMapper mapper = new ObjectMapper();
  private final Schema definitionSchema;
  private final Schema snapshotSchema;
  // One privately owned definition bounds memory even across old-day receipt/recovery reads.
  // Equality covers puzzle, version, checksum AND content; a supplied checksum is never proof.
  private volatile VerifiedDefinition verified;

  private record VerifiedDefinition(JsonNode definition, Set<UUID> pieces) {}

  public BoardValidator() throws IOException {
    ContractSchemas schemas = new ContractSchemas();
    definitionSchema = schemas.definition("Definition");
    snapshotSchema = schemas.definition("Snapshot");
  }

  public void validate(JsonNode definition, JsonNode snapshot) {
    VerifiedDefinition trusted = verifiedDefinition(definition);
    require(ContractSchemas.matches(snapshotSchema, snapshot), "invalid snapshot shape");
    require(
        id(trusted.definition(), "puzzleId").equals(id(snapshot, "puzzleId")), "puzzle mismatch");
    require(
        trusted.definition().path("definitionVersion").longValue()
            == snapshot.path("definitionVersion").longValue(),
        "version mismatch");
    Set<UUID> groups = new HashSet<>();
    Set<UUID> seen = new HashSet<>();
    for (JsonNode group : snapshot.path("groups")) {
      require(groups.add(id(group, "groupId")), "duplicate group");
      for (JsonNode piece : group.path("pieceIds")) {
        UUID pieceId = UUID.fromString(piece.textValue());
        require(
            trusted.pieces().contains(pieceId) && seen.add(pieceId), "invalid piece membership");
      }
    }
    require(seen.size() == trusted.pieces().size(), "missing piece membership");
  }

  private VerifiedDefinition verifiedDefinition(JsonNode input) {
    VerifiedDefinition cached = verified;
    if (cached != null && cached.definition().equals(input)) return cached;
    // Do not retain the caller's mutable tree, including on a successful validation.
    JsonNode definition = input.deepCopy();
    require(ContractSchemas.matches(definitionSchema, definition), "invalid definition shape");
    verifyChecksum(definition);
    JsonNode workspace = definition.path("workspace");
    for (String name : new String[] {"imageBounds", "playSurface", "workspace"}) {
      JsonNode r = definition.path(name);
      for (String axis : new String[] {"x", "y"}) {
        long min = r.path("min").path(axis).longValue();
        long max = r.path("max").path(axis).longValue();
        require(min < max, "invalid bounds");
        require(
            min >= workspace.path("min").path(axis).longValue()
                && max <= workspace.path("max").path(axis).longValue(),
            "bounds outside workspace");
      }
    }
    Map<UUID, JsonNode> pieces = new HashMap<>();
    for (JsonNode piece : definition.path("pieces")) {
      require(pieces.put(id(piece, "pieceId"), piece) == null, "duplicate piece");
      Set<String> edges = new HashSet<>();
      JsonNode contours = piece.path("edges");
      for (int i = 0; i < contours.size(); i++) {
        JsonNode edge = contours.get(i);
        JsonNode next = contours.get((i + 1) % contours.size());
        JsonNode segments = edge.path("segments");
        require(
            samePoint(segments.get(segments.size() - 1).path("to"), next.path("start")),
            "piece contour is not closed");
      }
      for (JsonNode edge : piece.path("edges")) {
        require(edges.add(edge.path("edgeId").textValue()), "duplicate edge");
        require(
            edge.path("neighborPieceId").isNull() == edge.path("neighborEdgeId").isNull(),
            "incomplete adjacency");
      }
    }
    for (JsonNode piece : pieces.values()) {
      for (JsonNode edge : piece.path("edges")) {
        if (edge.path("neighborPieceId").isNull()) continue;
        UUID neighborId = id(edge, "neighborPieceId");
        JsonNode other = pieces.get(neighborId);
        require(other != null && other != piece, "unknown adjacent piece");
        JsonNode back = null;
        for (JsonNode candidate : other.path("edges")) {
          if (candidate.path("edgeId").equals(edge.path("neighborEdgeId"))) back = candidate;
        }
        require(
            back != null
                && !back.path("neighborPieceId").isNull()
                && id(back, "neighborPieceId").equals(id(piece, "pieceId"))
                && back.path("neighborEdgeId").equals(edge.path("edgeId")),
            "non-reciprocal adjacency");
        require(reversedGeometry(piece, edge, other, back), "adjacent geometry mismatch");
      }
    }
    VerifiedDefinition result = new VerifiedDefinition(definition, Set.copyOf(pieces.keySet()));
    verified = result;
    return result;
  }

  private static boolean reversedGeometry(JsonNode a, JsonNode edge, JsonNode b, JsonNode back) {
    JsonNode as = edge.path("segments"), bs = back.path("segments");
    if (as.size() != bs.size()) return false;
    for (int i = 0; i < as.size(); i++) {
      JsonNode x = as.get(i), y = bs.get(bs.size() - 1 - i);
      JsonNode startA = i == 0 ? edge.path("start") : as.get(i - 1).path("to");
      int j = bs.size() - 1 - i;
      JsonNode startB = j == 0 ? back.path("start") : bs.get(j - 1).path("to");
      if (!x.path("kind").equals(y.path("kind"))
          || !samePoint(startA, a, y.path("to"), b)
          || !samePoint(x.path("to"), a, startB, b)) return false;
      if (x.path("kind").asText().equals("cubic")
          && (!samePoint(x.path("control1"), a, y.path("control2"), b)
              || !samePoint(x.path("control2"), a, y.path("control1"), b))) return false;
    }
    return true;
  }

  private static boolean samePoint(JsonNode x, JsonNode y) {
    return x.path("x").longValue() == y.path("x").longValue()
        && x.path("y").longValue() == y.path("y").longValue();
  }

  private static boolean samePoint(JsonNode x, JsonNode a, JsonNode y, JsonNode b) {
    for (String axis : new String[] {"x", "y"}) {
      if (x.path(axis).longValue() + a.path("solvedPosition").path(axis).longValue()
          != y.path(axis).longValue() + b.path("solvedPosition").path(axis).longValue())
        return false;
    }
    return true;
  }

  private void verifyChecksum(JsonNode definition) {
    ObjectNode withoutChecksum = definition.deepCopy();
    withoutChecksum.remove("checksum");
    try {
      byte[] canonical =
          new JsonCanonicalizer(mapper.writeValueAsString(withoutChecksum)).getEncodedUTF8();
      String actual =
          "sha256:"
              + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(canonical));
      require(actual.equals(definition.path("checksum").textValue()), "checksum mismatch");
    } catch (IOException | NoSuchAlgorithmException ex) {
      throw new IllegalArgumentException("invalid canonical definition", ex);
    }
  }

  static UUID id(JsonNode node, String field) {
    return UUID.fromString(node.path(field).textValue());
  }

  private static void require(boolean valid, String message) {
    if (!valid) throw new IllegalArgumentException(message);
  }
}
