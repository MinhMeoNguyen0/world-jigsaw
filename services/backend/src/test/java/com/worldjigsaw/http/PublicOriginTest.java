package com.worldjigsaw.http;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class PublicOriginTest {
  @Test
  void absentConfigurationSelectsLocalModeAndMalformedConfigurationFailsStartup() {
    assertThat(PublicOrigin.fromEnvironment(Map.of())).isEmpty();
    for (String value :
        List.of(
            "",
            "http://game.example",
            "https://game.example/",
            "https://game.example?",
            "https://game.example#",
            "https://player@game.example",
            "https://game.example:",
            "https://game.example:65536",
            "https://*.example")) {
      assertThatIllegalArgumentException()
          .isThrownBy(() -> PublicOrigin.fromEnvironment(Map.of("WJ_PUBLIC_ORIGIN", value)));
    }
  }

  @Test
  void browserReadsCanOmitOriginAndWritesAndUpgradesRequireIt() {
    var site =
        PublicOrigin.fromEnvironment(Map.of("WJ_PUBLIC_ORIGIN", "https://GAME.example:443"))
            .orElseThrow();
    var host = List.of("game.example");
    var origin = List.of("https://game.example");
    assertThat(site.serialized()).isEqualTo("https://game.example");
    assertThat(site.allows(host, List.of(), false)).isTrue();
    assertThat(site.allows(host, List.of(), true)).isFalse();
    assertThat(site.allows(List.of("GAME.example:443"), origin, true)).isTrue();
    assertThat(site.allows(List.of("game.example:8443"), origin, true)).isFalse();
    assertThat(site.allows(List.of("127.0.0.1:8080"), origin, false)).isFalse();
    assertThat(site.allows(host, List.of("http://game.example"), false)).isFalse();
    assertThat(site.allows(host, List.of("https://game.example", "https://game.example"), false))
        .isFalse();
    assertThat(site.allows(List.of("game.example", "game.example"), origin, false)).isFalse();
  }

  @Test
  void explicitPortIsPartOfBothHostAndOrigin() {
    var site =
        PublicOrigin.fromEnvironment(Map.of("WJ_PUBLIC_ORIGIN", "https://game.example:8443"))
            .orElseThrow();
    var host = List.of("game.example:8443");
    var origin = List.of("https://game.example:8443");
    assertThat(site.allows(host, origin, true)).isTrue();
    assertThat(site.allows(host, List.of("https://game.example"), false)).isFalse();
    assertThat(site.allows(List.of("game.example"), origin, false)).isFalse();
  }

  @Test
  void internalLookupRequiresLoopbackAuthorityAndNoBrowserOrigin() {
    var host = List.of("127.0.0.1:8080");
    assertThat(PublicOrigin.directLoopback(host, List.of(), 8080)).isTrue();
    assertThat(PublicOrigin.directLoopback(host, List.of(), 8081)).isFalse();
    assertThat(PublicOrigin.directLoopback(host, List.of("https://game.example"), 8080)).isFalse();
    assertThat(PublicOrigin.directLoopback(List.of("game.example"), List.of(), 8080)).isFalse();
  }
}
