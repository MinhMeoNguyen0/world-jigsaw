plugins {
    // Lets the Java toolchain download JDK 21 when it is not installed locally.
    id("org.gradle.toolchains.foojay-resolver-convention") version "1.0.0"
}

rootProject.name = "world-jigsaw-chat"

include(":shared")
project(":shared").projectDir = file("../shared")
