plugins {
    java
    id("org.springframework.boot") version "3.4.4" apply false
    id("io.spring.dependency-management") version "1.1.7" apply false
}

allprojects {
    group = "com.coffeeshop"
    version = "0.0.1-SNAPSHOT"

    repositories {
        mavenCentral()
    }
}

subprojects {
    apply(plugin = "java")

    java {
        toolchain {
            languageVersion.set(JavaLanguageVersion.of(21))
        }
    }

    tasks.withType<JavaCompile> {
        options.encoding = "UTF-8"
    }

    tasks.withType<Test> {
        useJUnitPlatform()
    }

    // Spring Boot services ship only the executable boot jar. Without this,
    // `build` also writes a `-plain.jar` to build/libs, and the Dockerfiles'
    // `COPY .../build/libs/*.jar app.jar` would match two files.
    plugins.withId("org.springframework.boot") {
        tasks.named<Jar>("jar") {
            enabled = false
        }
    }
}
