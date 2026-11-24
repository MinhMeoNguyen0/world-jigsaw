plugins {
    java
    id("org.springframework.boot") version "4.1.3"
    id("com.diffplug.spotless") version "8.11.0"
}

group = "com.worldjigsaw"
version = "0.0.1-SNAPSHOT"

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(21)
    }
}

sourceSets.main { java.srcDir("../shared/src/main/java") }

repositories {
    mavenCentral()
}

dependencies {
    // Spring Boot's BOM pins dependencies without explicit versions.
    implementation(platform(org.springframework.boot.gradle.plugin.SpringBootPlugin.BOM_COORDINATES))

    implementation("org.springframework.boot:spring-boot-starter-webmvc")
    implementation("org.springframework.boot:spring-boot-starter-websocket")
    implementation("org.springframework.boot:spring-boot-starter-actuator")
    implementation("org.springframework.boot:spring-boot-starter-jdbc")
    implementation("org.springframework.boot:spring-boot-starter-flyway")
    implementation("org.flywaydb:flyway-database-postgresql")
    implementation("com.fasterxml.jackson.core:jackson-databind")
    implementation("tools.jackson.core:jackson-databind")
    implementation("com.networknt:json-schema-validator:3.0.9")
    implementation("io.github.erdtman:java-json-canonicalization:1.1")
    implementation("org.locationtech.jts:jts-core:1.20.0")
    runtimeOnly("org.postgresql:postgresql:42.7.15")

    // Boot 4.1.3 still manages Tomcat 11.0.27. Keep the embedded modules on one patch.
    constraints {
        for (module in listOf("core", "el", "websocket")) {
            implementation("org.apache.tomcat.embed:tomcat-embed-$module:11.0.29")
        }
    }

    testImplementation("org.springframework.boot:spring-boot-starter-test")
    testImplementation("org.springframework.boot:spring-boot-testcontainers")
    testImplementation("org.testcontainers:testcontainers-junit-jupiter")
    testImplementation("org.testcontainers:testcontainers-postgresql")
    testImplementation("org.java-websocket:Java-WebSocket:1.6.0")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

tasks.register<JavaExec>("previewDemo") {
    group = "verification"
    description = "Run the private loopback preview transport demo"
    classpath = sourceSets.test.get().runtimeClasspath
    mainClass = "com.worldjigsaw.game.PreviewDemoServer"
}

tasks.withType<Test> {
    useJUnitPlatform()
    systemProperty(
        "worldjigsaw.test.classpath",
        sourceSets.test
            .get()
            .runtimeClasspath.asPath,
    )
}

spotless {
    java {
        target("src/**/*.java")
        googleJavaFormat("2.0.0").reflowLongStrings()
    }
    kotlinGradle {
        ktlint()
    }
}

tasks.processResources {
    from("../../packages/contracts/v1/schema.json") {
        into("contracts/v1")
    }
}

// Both services compile the shared sources directly. Their formatter lives in :shared.
tasks.named("spotlessCheck") { dependsOn(":shared:spotlessCheck") }
tasks.named("spotlessApply") { dependsOn(":shared:spotlessApply") }
