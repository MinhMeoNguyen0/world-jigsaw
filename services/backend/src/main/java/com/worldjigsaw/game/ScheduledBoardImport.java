package com.worldjigsaw.game;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/** Import today's and tomorrow's operator-staged files through the active game writer. */
@Component
@ConditionalOnProperty("worldjigsaw.schedule.directory")
class ScheduledBoardImport {
  private static final Logger log = LoggerFactory.getLogger(ScheduledBoardImport.class);
  private final GameBoards boards;
  private final JdbcTemplate jdbc;
  private final Clock clock;
  private final Path directory;
  private final ObjectMapper mapper = new ObjectMapper();

  ScheduledBoardImport(
      GameBoards boards,
      JdbcTemplate jdbc,
      Clock clock,
      @Value("${worldjigsaw.schedule.directory}") Path directory) {
    if (!directory.isAbsolute())
      throw new IllegalArgumentException("Expected absolute schedule path");
    this.boards = boards;
    this.jdbc = jdbc;
    this.clock = clock;
    this.directory = directory;
  }

  @Scheduled(fixedDelay = 60000)
  void importUpcoming() {
    LocalDate today = LocalDate.now(clock.withZone(ZoneOffset.UTC));
    LocalDate tomorrow = today.plusDays(1);
    var existing =
        Set.copyOf(
            jdbc.query(
                "SELECT puzzle_day FROM puzzles WHERE puzzle_day BETWEEN ? AND ?",
                (rs, row) -> rs.getObject(1, LocalDate.class),
                today,
                tomorrow));
    for (LocalDate day = today; !day.isAfter(tomorrow); day = day.plusDays(1)) {
      if (existing.contains(day)) continue;
      Path file = directory.resolve(day + ".json");
      try {
        if (!Files.isRegularFile(file)) continue;
        var board = mapper.readTree(file.toFile());
        boards.importBoard(day, board.path("definition"), board.path("snapshot"));
        log.info("Imported scheduled board for {}", day);
      } catch (IOException | RuntimeException e) {
        log.error("Failed to import scheduled board for " + day, e);
      }
    }
  }
}
