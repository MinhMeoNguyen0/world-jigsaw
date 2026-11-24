package com.worldjigsaw;

import java.util.Arrays;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class WorldJigsawApplication {

  public static void main(String[] args) {
    SpringApplication app = new SpringApplication(WorldJigsawApplication.class);
    if (Arrays.stream(args).anyMatch(arg -> arg.startsWith("--worldjigsaw.ribbon-revisions="))) {
      app.setWebApplicationType(WebApplicationType.NONE);
      app.run(args).close();
      return;
    }
    app.run(args);
  }
}
