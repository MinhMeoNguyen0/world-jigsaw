FROM rust:1-slim-bookworm AS build
WORKDIR /src/services/chat
COPY services/chat ./
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/src/services/chat/target \
    cargo build --release --locked --bin wj-chat && cp target/release/wj-chat /usr/local/bin/wj-chat

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/wj-chat /usr/local/bin/wj-chat
ENTRYPOINT ["/usr/local/bin/wj-chat"]
