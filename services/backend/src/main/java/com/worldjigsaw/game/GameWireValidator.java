package com.worldjigsaw.game;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.networknt.schema.Schema;
import java.io.IOException;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import org.springframework.stereotype.Component;

/** Closed v1 shape and identifier validation, before any authenticated command is processed. */
@Component
class GameWireValidator {
  private static final Set<String> TYPES =
      Set.of(
          "BeginTurn",
          "Confirm",
          "ConfirmV2",
          "Cancel",
          "UndoV2",
          "UndoMove",
          "ShapeChange",
          "Subscribe",
          "SubscribeV2",
          "CursorUpdate",
          "PreviewSubmit",
          "Heartbeat");
  private static final Set<String> UNIQUE_UUID_ARRAYS =
      Set.of("pieceIds", "affectedPieceIds", "removedGroupIds");
  private final ObjectMapper mapper =
      new ObjectMapper()
          .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
          .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
  private final Map<String, Schema> schemas = new HashMap<>();

  GameWireValidator() throws IOException {
    ContractSchemas contracts = new ContractSchemas();
    for (String type : TYPES) {
      schemas.put(type, contracts.definition(type));
    }
  }

  JsonNode parse(String type, String raw) {
    return validate(type, read(raw));
  }

  /** Select and validate the stream schema from the same strictly parsed document. */
  JsonNode parseStream(String raw) {
    JsonNode value = read(raw);
    String type =
        switch (value.path("type").asText()) {
          case "subscribe" -> "Subscribe";
          case "subscribe.v2" -> "SubscribeV2";
          case "cursor.update" -> "CursorUpdate";
          case "preview.submit" -> "PreviewSubmit";
          case "heartbeat" -> "Heartbeat";
          default -> throw new IllegalArgumentException("Invalid request");
        };
    return validate(type, value);
  }

  private JsonNode read(String raw) {
    if (raw == null || raw.length() > 65536) throw new IllegalArgumentException("Invalid request");
    try {
      JsonNode value = mapper.readTree(raw);
      if (value == null) throw new IllegalArgumentException("Invalid request");
      return value;
    } catch (IOException ex) {
      throw new IllegalArgumentException("Invalid request", ex);
    }
  }

  private JsonNode validate(String type, JsonNode value) {
    Schema schema = schemas.get(type);
    if (schema == null || !ContractSchemas.matches(schema, value) || !uniqueIdentifiers(value))
      throw new IllegalArgumentException("Invalid request");
    return value;
  }

  private static boolean uniqueIdentifiers(JsonNode value) {
    if (value.isArray()) {
      for (JsonNode item : value) if (!uniqueIdentifiers(item)) return false;
    } else if (value.isObject()) {
      var fields = value.fields();
      while (fields.hasNext()) {
        var field = fields.next();
        JsonNode item = field.getValue();
        if (UNIQUE_UUID_ARRAYS.contains(field.getKey())) {
          Set<String> seen = new HashSet<>();
          for (JsonNode id : item)
            if (!seen.add(id.textValue().toLowerCase(Locale.ROOT))) return false;
        }
        if ("baseRevisions".equals(field.getKey())) {
          Set<String> seen = new HashSet<>();
          for (JsonNode revision : item)
            if (!seen.add(revision.path("groupId").textValue().toLowerCase(Locale.ROOT)))
              return false;
        }
        if ("actions".equals(field.getKey())) {
          if (item.size() > 80) return false;
          Set<String> seen = new HashSet<>();
          for (JsonNode action : item)
            if (!seen.add(action.path("actionId").textValue().toLowerCase(Locale.ROOT)))
              return false;
        }
        if (!uniqueIdentifiers(item)) return false;
      }
    }
    return true;
  }
}
