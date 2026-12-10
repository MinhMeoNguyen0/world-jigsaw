# World Jigsaw

A shared daily puzzle with five moves per anonymous player, live previews, automatic saving, Undo and chat.
The local game works; public release is unfinished. It runs on TypeScript/Canvas 2D, Java and
PostgreSQL, without a cloud account or Supabase.

## Quick start

Use the Node/pnpm versions in [`.nvmrc`](.nvmrc) and [`package.json`](package.json), JDK 21 and Docker:

```sh
pnpm install --frozen-lockfile
docker compose up -d postgres chat-postgres
```

Follow [Start the game](docs/DEVELOPMENT.md#start-the-game) to create today's board and start the
three applications, then open **http://127.0.0.1:5173**. Existing installations keep their databases;
ordinary restarts do not import or reset a board.

Mouse: click to pick up, move, click to drop. Mouse release does nothing. **R** or right-click
rotates, **Escape** puts the piece back, and dropping saves automatically. Touch/pen use drag-and-release.

| Guide                                             | Contents                                                   |
| ------------------------------------------------- | ---------------------------------------------------------- |
| [Development](docs/DEVELOPMENT.md)                | Setup, daily boards, checks and troubleshooting            |
| [Architecture](docs/ARCHITECTURE.md)              | Rules, data, transport and product decisions               |
| [Performance](docs/PERFORMANCE.md)                | Reference implementation, tradeoffs and measurement work   |
| [Operations](docs/OPERATIONS.md)                  | Containers, maintenance, recovery and release requirements |
| [Deployment packet](deploy/public-beta/README.md) | Packaged installation, TLS, backup and restore             |

Software: [MIT](LICENSE). Artwork rights are separate; retain the
[legacy image notice](apps/web/public/hoi-an-generated.NOTICE.md). Use disposable databases for
tests and keep credentials, certificates and saved data outside Git.
