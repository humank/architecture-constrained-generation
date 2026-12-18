# Stage 1: Build
FROM eclipse-temurin:21-jdk AS builder
WORKDIR /app
COPY gradlew .
COPY gradle gradle
COPY build.gradle.kts settings.gradle.kts ./
# settings.gradle.kts includes every service, and Gradle 9 refuses to configure
# a project whose directory does not exist. Create empty placeholders so only
# this service's sources are copied into the builder (and its cache key).
RUN mkdir -p services/ordering-service services/preparation-service \
             services/inventory-service services/reporting-service
COPY shared-kernel shared-kernel
COPY services/preparation-service services/preparation-service
RUN chmod +x gradlew && ./gradlew :services:preparation-service:bootJar --no-daemon -x test

# Stage 2: Run
FROM eclipse-temurin:21-jre
WORKDIR /app
COPY --from=builder /app/services/preparation-service/build/libs/*.jar app.jar
EXPOSE 8082
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q --spider http://localhost:8082/actuator/health || exit 1
ENTRYPOINT ["java", "-jar", "app.jar"]
