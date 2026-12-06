package com.worldjigsaw.game;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Clock;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.SpringBootTest.WebEnvironment;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;

@SpringBootTest(webEnvironment = WebEnvironment.RANDOM_PORT)
@Testcontainers
class LocalSessionsTest {
  @Container static PostgreSQLContainer postgres = new PostgreSQLContainer("postgres:18-alpine");
  @LocalServerPort int port;
  @Autowired JdbcTemplate jdbc;
  @Autowired Clock clock;
  @Autowired GameWriterGuard writer;
  @Autowired LocalSessions sessions;
  private final ObjectMapper mapper = new ObjectMapper();

  @DynamicPropertySource
  static void properties(DynamicPropertyRegistry registry) {
    registry.add("spring.datasource.url", postgres::getJdbcUrl);
    registry.add("spring.datasource.username", postgres::getUsername);
    registry.add("spring.datasource.password", postgres::getPassword);
  }

  @Test
  void twoClientsGetPrivatePersistentSessionsAndCrossOriginIsRejected() throws Exception {
    String origin = "http://127.0.0.1:" + port;
    URI uri = URI.create(origin + "/api/v1/session");
    HttpClient first = HttpClient.newHttpClient(), second = HttpClient.newHttpClient();
    HttpResponse<String> blocked =
        first.send(
            HttpRequest.newBuilder(uri)
                .header("Origin", "http://attacker.test")
                .POST(HttpRequest.BodyPublishers.noBody())
                .build(),
            HttpResponse.BodyHandlers.ofString());
    assertThat(blocked.statusCode()).isEqualTo(403);
    assertThat(jdbc.queryForObject("SELECT count(*) FROM game_sessions", Integer.class)).isZero();
    HttpResponse<String> a =
        first.send(
            HttpRequest.newBuilder(uri)
                .header("Origin", origin)
                .POST(HttpRequest.BodyPublishers.noBody())
                .build(),
            HttpResponse.BodyHandlers.ofString());
    HttpResponse<String> b =
        second.send(
            HttpRequest.newBuilder(uri)
                .header("Origin", origin)
                .POST(HttpRequest.BodyPublishers.noBody())
                .build(),
            HttpResponse.BodyHandlers.ofString());
    assertThat(a.statusCode()).isEqualTo(200);
    assertThat(b.statusCode()).isEqualTo(200);
    String cookieA = a.headers().firstValue("set-cookie").orElseThrow();
    String cookieB = b.headers().firstValue("set-cookie").orElseThrow();
    assertThat(cookieA).contains("HttpOnly", "SameSite=Strict", "Path=/").doesNotContain("Domain=");
    assertThat(cookieA).isNotEqualTo(cookieB);
    String token = cookieA.substring("wj_session=".length(), cookieA.indexOf(';'));
    assertThat(
            jdbc.queryForObject(
                "SELECT count(*) FROM game_sessions WHERE token_hash = ?", Integer.class, token))
        .isZero();
    LocalSessions afterRestart = new LocalSessions(jdbc, clock, writer);
    assertThat(afterRestart.lookup(token)).isNotNull();
    HttpResponse<String> again =
        first.send(
            HttpRequest.newBuilder(uri)
                .header("Origin", origin)
                .header("Cookie", cookieA.substring(0, cookieA.indexOf(';')))
                .POST(HttpRequest.BodyPublishers.noBody())
                .build(),
            HttpResponse.BodyHandlers.ofString());
    assertThat(mapper.readTree(again.body())).isEqualTo(mapper.readTree(a.body()));
    assertThat(again.headers().firstValue("set-cookie")).isEmpty();
    assertThat(mapper.readTree(a.body()).path("displayName"))
        .isNotEqualTo(mapper.readTree(b.body()).path("displayName"));
    URI identity = URI.create(origin + "/api/v1/session/identity");
    HttpResponse<String> verified =
        first.send(
            HttpRequest.newBuilder(identity)
                .header("Cookie", cookieA.substring(0, cookieA.indexOf(';')))
                .header("X-Local-Subject", "00000000-0000-4000-8000-000000000000")
                .GET()
                .build(),
            HttpResponse.BodyHandlers.ofString());
    assertThat(verified.statusCode()).isEqualTo(200);
    assertThat(mapper.readTree(verified.body()).path("displayName"))
        .isEqualTo(mapper.readTree(a.body()).path("displayName"));
    assertThat(mapper.readTree(verified.body()).path("subject").asText())
        .isEqualTo(afterRestart.lookup(token).subject().toString());
    assertThat(
            first
                .send(
                    HttpRequest.newBuilder(identity).GET().build(),
                    HttpResponse.BodyHandlers.ofString())
                .statusCode())
        .isEqualTo(401);
    assertThat(
            first
                .send(
                    HttpRequest.newBuilder(identity)
                        .header("Origin", "http://attacker.test")
                        .header("Cookie", cookieA.substring(0, cookieA.indexOf(';')))
                        .GET()
                        .build(),
                    HttpResponse.BodyHandlers.ofString())
                .statusCode())
        .isEqualTo(403);

    var candidates = new java.util.HashMap<String, java.util.UUID>();
    java.util.UUID left = null, right = null;
    String base = null;
    for (int i = 0; i < 10000; i++) {
      var candidate = new java.util.UUID(0, i);
      String name = com.worldjigsaw.identity.AnimalNames.forSubject(candidate);
      var prior = candidates.putIfAbsent(name, candidate);
      if (prior != null
          && jdbc.queryForObject(
                  "SELECT count(*) FROM game_public_names WHERE display_name = ?",
                  Integer.class,
                  name)
              == 0) {
        left = prior;
        right = candidate;
        base = name;
        break;
      }
    }
    assertThat(left).isNotNull();
    assertThat(right).isNotNull();
    String[] tokens = {"A".repeat(43), "B".repeat(43)};
    int index = 0;
    for (var subject : java.util.List.of(left, right)) {
      jdbc.update("INSERT INTO game_subjects(subject_id) VALUES (?)", subject);
      String digest =
          java.util.HexFormat.of()
              .formatHex(
                  java.security.MessageDigest.getInstance("SHA-256")
                      .digest(
                          tokens[index++].getBytes(java.nio.charset.StandardCharsets.US_ASCII)));
      jdbc.update(
          "INSERT INTO game_sessions(token_hash, subject_id, display_name, expires_at) VALUES (?,"
              + " ?, 'Player', ?)",
          digest,
          subject,
          java.sql.Timestamp.from(clock.instant().plusSeconds(3600)));
    }
    try (var executor = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
      var firstName = executor.submit(() -> sessions.getOrCreate(tokens[0]));
      var secondName = executor.submit(() -> sessions.getOrCreate(tokens[1]));
      var one = firstName.get();
      var two = secondName.get();
      assertThat(java.util.Set.of(one.displayName(), two.displayName()))
          .containsExactlyInAnyOrder(base, base + " 2");
      assertThat(sessions.getOrCreate(tokens[0]).displayName()).isEqualTo(one.displayName());
      assertThat(afterRestart.lookup(tokens[1]).displayName()).isEqualTo(two.displayName());
    }
  }
}
