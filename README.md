# World Jigsaw

A shared daily puzzle with five moves per anonymous player, live previews, automatic saving, Undo and chat.
The local game works; public release is unfinished. It runs on TypeScript/Canvas 2D, Rust (game server and chat) and
PostgreSQL, without a cloud account or Supabase.

## Quick start

Install [Node](https://nodejs.org) (the version in [`.nvmrc`](.nvmrc)), [Rust](https://rustup.rs) and
[Docker](https://docs.docker.com/get-docker/), start Docker, then run:

```sh
corepack enable
pnpm start
```

`pnpm start` starts the databases, builds and starts the game server and chat, creates today's board
if there is none, and starts the web app. Open **http://127.0.0.1:5173** when it says so. Ctrl+C stops
the apps; `docker compose stop` stops the databases. Saved games survive restarts. The first run builds
everything and takes a few minutes; later runs start in seconds.
Working inside WSL on Windows? Turn on Docker Desktop's WSL integration for your distribution
(**Settings → Resources → WSL integration**) and open a new terminal first.

Mouse: click to pick up, move, click to drop. Mouse release does nothing. **R** or right-click
rotates, **Escape** puts the piece back, and dropping saves automatically. Touch/pen use drag-and-release.

| Guide                                | Contents                                                   |
| ------------------------------------ | ---------------------------------------------------------- |
| [Development](docs/DEVELOPMENT.md)   | Setup, daily boards, checks and troubleshooting            |
| [Architecture](docs/ARCHITECTURE.md) | Rules, data, transport and product decisions               |
| [Performance](docs/PERFORMANCE.md)   | Reference implementation, tradeoffs and measurement work   |
| [Operations](docs/OPERATIONS.md)     | Containers, maintenance, recovery and release requirements |

Software: [MIT](LICENSE). Artwork rights are separate; retain the
[legacy image notice](apps/web/public/hoi-an-generated.NOTICE.md). Use disposable databases for
tests and keep credentials, certificates and saved data outside Git.
