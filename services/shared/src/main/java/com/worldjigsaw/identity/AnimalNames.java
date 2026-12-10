package com.worldjigsaw.identity;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.UUID;

public final class AnimalNames {
  private static final String[] ADJECTIVES = {
    "Brave", "Bright", "Calm", "Clever", "Cozy", "Curious", "Daring", "Gentle",
    "Happy", "Kind", "Lively", "Lucky", "Merry", "Nimble", "Patient", "Playful",
    "Quiet", "Quick", "Sunny", "Swift", "Thoughtful", "Tiny", "Warm", "Wise",
    "Agile", "Bold", "Cheerful", "Friendly", "Jolly", "Keen", "Peaceful", "Steady"
  };
  private static final String[] ANIMALS = {
    "Badger", "Bear", "Beaver", "Bison", "Crane", "Deer", "Dolphin", "Dove",
    "Falcon", "Finch", "Fox", "Gecko", "Heron", "Koala", "Lark", "Lemur",
    "Lynx", "Marten", "Otter", "Owl", "Panda", "Penguin", "Puffin", "Rabbit",
    "Robin", "Seal", "Sparrow", "Squirrel", "Swan", "Tiger", "Turtle", "Wren"
  };

  private AnimalNames() {}

  public static String forSubject(UUID subject) {
    try {
      byte[] hash =
          MessageDigest.getInstance("SHA-256")
              .digest(
                  ("world-jigsaw-public-name-v1:" + subject).getBytes(StandardCharsets.US_ASCII));
      return ADJECTIVES[Byte.toUnsignedInt(hash[0]) % ADJECTIVES.length]
          + " "
          + ANIMALS[Byte.toUnsignedInt(hash[1]) % ANIMALS.length];
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  public static String display(UUID subject, String existing) {
    return existing == null || existing.isBlank() || existing.matches("Player ?[0-9a-fA-F-]*")
        ? forSubject(subject)
        : existing;
  }
}
