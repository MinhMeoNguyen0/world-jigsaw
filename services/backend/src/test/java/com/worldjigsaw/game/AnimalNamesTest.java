package com.worldjigsaw.game;

import static org.junit.jupiter.api.Assertions.*;

import com.worldjigsaw.identity.AnimalNames;
import java.util.UUID;
import org.junit.jupiter.api.Test;

class AnimalNamesTest {
  @Test
  void stableAnonymousNamesReplaceLegacyFallbacks() {
    UUID subject = UUID.fromString("12345678-1234-4234-8234-123456789abc");
    String name = AnimalNames.forSubject(subject);
    assertTrue(name.matches("[A-Z][a-z]+ [A-Z][a-z]+"));
    assertEquals(name, AnimalNames.display(subject, "Player12345678"));
    assertEquals(name, AnimalNames.display(subject, "Player 12345678"));
    assertEquals(name, AnimalNames.display(subject, null));
    assertEquals("Curious Otter", AnimalNames.display(subject, "Curious Otter"));
    assertFalse(name.contains("12345678"));
  }
}
