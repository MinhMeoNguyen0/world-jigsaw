package com.worldjigsaw.game;

import com.worldjigsaw.identity.AnimalNames;
import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseCookie;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

/** Persistent anonymous game identity. */
@Service
class LocalSessions {
  static final String COOKIE = "wj_session";
  private static final Duration LIFETIME = Duration.ofDays(30);
  private final SecureRandom random = new SecureRandom();
  private final JdbcTemplate jdbc;
  private final Clock clock;
  private final GameWriterGuard writer;

  record Session(UUID subject, String displayName, Instant expiresAt, String newToken) {}

  LocalSessions(JdbcTemplate jdbc, Clock clock, GameWriterGuard writer) {
    this.jdbc = jdbc;
    this.clock = clock;
    this.writer = writer;
  }

  Session lookup(String token) {
    if (token == null || !token.matches("[A-Za-z0-9_-]{43}")) return null;
    List<Session> sessions =
        jdbc.query(
            "SELECT s.subject_id, COALESCE(n.display_name, s.display_name) AS display_name,"
                + " expires_at FROM game_sessions s LEFT JOIN game_public_names n USING"
                + " (subject_id) WHERE token_hash = ? AND expires_at > ?",
            (rs, row) ->
                new Session(
                    rs.getObject("subject_id", UUID.class),
                    AnimalNames.display(
                        rs.getObject("subject_id", UUID.class), rs.getString("display_name")),
                    rs.getTimestamp("expires_at").toInstant(),
                    null),
            hash(token),
            java.sql.Timestamp.from(clock.instant()));
    return sessions.isEmpty() ? null : sessions.getFirst();
  }

  @Transactional
  public Session getOrCreate(String token) {
    writer.transactionBarrier(jdbc);
    Session existing = lookup(token);
    if (existing != null)
      return new Session(
          existing.subject(),
          publicName(existing.subject(), existing.displayName()),
          existing.expiresAt(),
          null);
    byte[] bytes = new byte[32];
    random.nextBytes(bytes);
    String secret = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    UUID subject = UUID.randomUUID();
    String display = AnimalNames.forSubject(subject);
    Instant expiry =
        clock.instant().plus(LIFETIME).truncatedTo(java.time.temporal.ChronoUnit.MICROS);
    jdbc.update("INSERT INTO game_subjects(subject_id) VALUES (?)", subject);
    display = publicName(subject, display);
    jdbc.update(
        "INSERT INTO game_sessions(token_hash, subject_id, display_name, expires_at) VALUES (?, ?,"
            + " ?, ?)",
        hash(secret),
        subject,
        display,
        java.sql.Timestamp.from(expiry));
    return new Session(subject, display, expiry, secret);
  }

  private String publicName(UUID subject, String base) {
    jdbc.queryForObject(
        "SELECT subject_id FROM game_subjects WHERE subject_id = ? FOR UPDATE",
        UUID.class,
        subject);
    var known =
        jdbc.queryForList(
            "SELECT display_name FROM game_public_names WHERE subject_id = ?",
            String.class,
            subject);
    if (!known.isEmpty()) return known.getFirst();
    for (int suffix = 1; ; suffix++) {
      String name = suffix == 1 ? base : base + " " + suffix;
      if (jdbc.update(
              "INSERT INTO game_public_names(subject_id, display_name) VALUES (?, ?) ON CONFLICT"
                  + " (display_name) DO NOTHING",
              subject,
              name)
          == 1) return name;
    }
  }

  static String cookie(HttpServletRequest request) {
    Cookie[] cookies = request.getCookies();
    String token = null;
    if (cookies != null)
      for (Cookie c : cookies)
        if (COOKIE.equals(c.getName())) {
          if (token != null) return null;
          token = c.getValue();
        }
    return token;
  }

  private static String hash(String token) {
    try {
      return HexFormat.of()
          .formatHex(
              MessageDigest.getInstance("SHA-256")
                  .digest(token.getBytes(StandardCharsets.US_ASCII)));
    } catch (NoSuchAlgorithmException ex) {
      throw new IllegalStateException(ex);
    }
  }
}

@RestController
class LocalSessionController {
  private final LocalSessions sessions;
  private final GameRequestOrigin origin;

  LocalSessionController(LocalSessions sessions, GameRequestOrigin origin) {
    this.origin = origin;
    this.sessions = sessions;
  }

  @GetMapping("/api/v1/session/identity")
  ResponseEntity<?> identity(HttpServletRequest request) {
    if (!origin.allowsIdentityLookup(request))
      return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
    LocalSessions.Session session = sessions.lookup(LocalSessions.cookie(request));
    if (session == null) return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
    return ResponseEntity.ok()
        .header(HttpHeaders.CACHE_CONTROL, "no-store")
        .body(
            Map.of(
                "subject",
                session.subject().toString(),
                "displayName",
                session.displayName(),
                "expiresAt",
                session.expiresAt().getEpochSecond()));
  }

  @PostMapping("/api/v1/session")
  ResponseEntity<?> session(HttpServletRequest request) {
    if (!origin.allowsBrowser(request, true))
      return ResponseEntity.status(HttpStatus.FORBIDDEN)
          .body(
              Map.of(
                  "schemaVersion",
                  1,
                  "error",
                  Map.of(
                      "code",
                      "FORBIDDEN",
                      "message",
                      "Origin is not allowed",
                      "requestId",
                      UUID.randomUUID().toString(),
                      "retryable",
                      false)));
    LocalSessions.Session session = sessions.getOrCreate(LocalSessions.cookie(request));
    var response = ResponseEntity.ok().header(HttpHeaders.CACHE_CONTROL, "no-store");
    if (session.newToken() != null) {
      response.header(
          HttpHeaders.SET_COOKIE,
          ResponseCookie.from(LocalSessions.COOKIE, session.newToken())
              .httpOnly(true)
              .secure(origin.publicOrigin.isPresent() || request.isSecure())
              .sameSite("Strict")
              .path("/")
              .maxAge(Duration.ofDays(30))
              .build()
              .toString());
    }
    return response.body(
        Map.of(
            "schemaVersion",
            1,
            "displayName",
            session.displayName(),
            "expiresAt",
            session.expiresAt().toString()));
  }
}
