FROM node:26.13.0-alpine AS web-build
WORKDIR /src
RUN npm install --global pnpm@12.18.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/generator/package.json packages/generator/package.json
COPY packages/rules/package.json packages/rules/package.json
RUN pnpm install --frozen-lockfile --network-concurrency=4
COPY apps/web apps/web
COPY packages/contracts packages/contracts
RUN pnpm --filter @world-jigsaw/web exec tsc -p tsconfig.app.json \
 && pnpm --filter @world-jigsaw/web exec vite build

FROM nginx:stable-alpine AS gateway
RUN sed -i -E 's/^worker_processes[[:space:]]+auto;/worker_processes 1;/' /etc/nginx/nginx.conf \
 && grep -qx 'worker_processes 1;' /etc/nginx/nginx.conf \
 && rm -rf /usr/share/nginx/html && rm /etc/nginx/conf.d/default.conf
COPY deploy/public-beta/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=web-build /src/apps/web/dist/ /usr/share/nginx/html/
# Vite emits name-<eight-character hash> for these immutable build outputs.
RUN set -eu; for asset in /usr/share/nginx/html/assets/*-????????.js /usr/share/nginx/html/assets/*-????????.css; do \
      [ -f "$asset" ] || continue; \
      gzip -9c < "$asset" > "$asset.gz"; \
      touch -r "$asset" "$asset.gz"; \
    done

FROM eclipse-temurin:21-jdk AS java-source
WORKDIR /src
COPY services services
COPY packages/contracts/v1/schema.json packages/contracts/v1/schema.json

FROM java-source AS game-build
COPY deploy/public-beta/afterMigrate.sql /src/services/backend/src/main/resources/db/migration/afterMigrate.sql
WORKDIR /src/services/backend
RUN ./gradlew --no-daemon --max-workers=1 bootJar

FROM java-source AS chat-build
WORKDIR /src/services/chat
RUN ./gradlew --no-daemon --max-workers=1 installDist

FROM eclipse-temurin:21-jre AS java-runtime
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
USER 10001:10001

FROM java-runtime AS game
WORKDIR /work
USER root
RUN chown 10001:10001 /work
USER 10001:10001
COPY --from=game-build /src/services/backend/build/libs/*.jar /opt/game.jar
COPY packages/generator/fixtures/review-60.json packages/generator/fixtures/surround-60.json /opt/
ENTRYPOINT ["java", "-jar", "/opt/game.jar"]

FROM java-runtime AS chat
COPY --from=chat-build /src/services/chat/build/install/world-jigsaw-chat /opt/chat
ENTRYPOINT ["/opt/chat/bin/world-jigsaw-chat"]
