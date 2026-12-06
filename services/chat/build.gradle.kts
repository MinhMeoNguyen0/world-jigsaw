plugins {
    application
    id("com.diffplug.spotless") version "8.11.0"
}

group = "com.worldjigsaw"
version = "0.0.1-SNAPSHOT"
java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }
sourceSets.main { java.srcDir("../shared/src/main/java") }

repositories { mavenCentral() }
dependencies {
    implementation("com.ibm.icu:icu4j:74.2") // Unicode 15.1
    implementation("com.fasterxml.jackson.core:jackson-databind:2.21.8")
    runtimeOnly("org.postgresql:postgresql:42.7.15")
    testImplementation("com.h2database:h2:2.3.232")
    testImplementation("org.junit.jupiter:junit-jupiter:5.11.4")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}
application { mainClass = "com.worldjigsaw.chat.ChatServer" }
tasks.withType<Test> { useJUnitPlatform() }
spotless {
    java {
        target("src/**/*.java")
        googleJavaFormat("2.0.0").reflowLongStrings()
    }
    kotlinGradle { ktlint() }
}

// Both services compile the shared sources directly. Their formatter lives in :shared.
tasks.named("spotlessCheck") { dependsOn(":shared:spotlessCheck") }
tasks.named("spotlessApply") { dependsOn(":shared:spotlessApply") }
