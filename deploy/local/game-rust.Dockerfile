FROM rust:1-slim-bookworm AS build
WORKDIR /src
COPY packages/contracts/v1/schema.json packages/contracts/v1/schema.json
COPY services/game services/game
WORKDIR /src/services/game
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/src/services/game/target \
    cargo build --release --locked --bin wj-game && cp target/release/wj-game /usr/local/bin/wj-game

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/wj-game /usr/local/bin/wj-game
COPY packages/generator/fixtures/hoi-an-compact-60.json /opt/hoi-an-compact-60.json
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/wj-game"]
