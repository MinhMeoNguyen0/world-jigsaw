plugins {
    id("com.diffplug.spotless")
}

// Keep each service build's formatter outputs in its own build directory.
layout.buildDirectory = rootProject.layout.buildDirectory.dir("shared")

repositories { mavenCentral() }

spotless {
    java {
        target("src/**/*.java")
        googleJavaFormat("2.0.0").reflowLongStrings()
    }
    kotlinGradle { ktlint() }
}
