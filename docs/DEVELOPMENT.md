# Development

[Start here](../README.md) · [Architecture](ARCHITECTURE.md) · [Operations](OPERATIONS.md)

## Prerequisites

- Node and pnpm at the versions pinned in [`.nvmrc`](../.nvmrc) and
  [`package.json`](../package.json); JDK 21 for both Java services.
- Docker with Compose for PostgreSQL and integration tests. Existing PostgreSQL instances
  also work if game and chat use separate databases and credentials.
- A POSIX shell and `curl`; on Windows, use WSL. The development browser runs on the same computer.

## Start the game

From the repository root:

```sh
pnpm install --frozen-lockfile
docker compose up -d postgres chat-postgres
docker compose ps
```

Wait for both databases to become healthy. On a **new game database**, generate an original-landscape
board for today and start the game in terminal 1:

```sh
BOARD_DAY=$(date -u +%F)
pnpm --silent --filter @world-jigsaw/generator generate \
  --seed "local-$BOARD_DAY" --columns 10 --rows 6 --width 1200000 --height 800000 \
  --image fixture://original-landscape > /tmp/world-jigsaw-board.json
cd services/backend
./gradlew bootRun --args="--game-import-day=$BOARD_DAY --game-import-file=/tmp/world-jigsaw-board.json"
```

For a normal restart, run `./gradlew bootRun` without import arguments.
Import refuses an existing date or conflicting puzzle ID. Never reset an existing board to get past
that refusal. Every later UTC day needs a new board; see [Daily boards](#daily-boards).

In terminal 2, from the repository root:

```sh
cd services/chat
./gradlew run
```

In terminal 3, from the repository root:

```sh
pnpm dev
```

Open **http://127.0.0.1:5173**. Keep the same hostname throughout the session because the cookie is
host-only. Vite forwards game HTTP/WebSocket requests to port 8080 and chat HTTP/SSE to port 8081.
Separate browser profiles provide separate local identities; separate installations have separate data.

## Configuration and recovery

| Service           | Defaults                                                            | Overrides                                                                           |
| ----------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Game database     | `localhost:5432/worldjigsaw`, user/password `worldjigsaw`           | `SPRING_DATASOURCE_URL`, `SPRING_DATASOURCE_USERNAME`, `SPRING_DATASOURCE_PASSWORD` |
| Chat database     | `localhost:5433/worldjigsaw_chat`, user/password `worldjigsaw_chat` | `CHAT_DATABASE_URL`, `CHAT_DATABASE_USER`, `CHAT_DATABASE_PASSWORD`                 |
| Game / chat ports | `8080` / `8081`                                                     | `SERVER_PORT` / `CHAT_PORT`; also set chat's `GAME_PORT` if game moves              |

Database URLs use the `jdbc:postgresql://` prefix. These credentials are local examples only.
Changing ports also requires updating the corresponding local proxy targets.

```sh
curl -fsS http://127.0.0.1:8080/actuator/health
curl -fsS http://127.0.0.1:8081/actuator/health
curl -fsS http://127.0.0.1:8081/api/v1/chat/config
curl -fsS http://127.0.0.1:5173/api/v1/game/current
```

If a service fails, check its terminal output, database health and port conflicts. If the page has no
puzzle, check today's **UTC** date and import status. `PUZZLE_UNAVAILABLE` is expected without today's
board. If chat fails, check both Java services and reconnect. Health alone does not prove gameplay.

Stop each application with Ctrl+C; `docker compose stop` stops the development databases.
Normal restart preserves confirmed moves. Drafts, cursors and chat messages are temporary.
Never use `down -v` on data you need. One game database needs one active writer on one host; keep
its local writer lock intact and stop the old process before replacing it.

## Daily boards

The generator emits `{ definition, snapshot }` JSON. The same inputs and generator version produce
the same IDs and geometry. Use a unique day-specific seed for each new day and retain the output.
The default is the Offset ribbon cut; dimensions are integer thousandths of puzzle units, not pixels.
Use 60 pieces normally, at most 80. `--placed-pieces` changes the starting snapshot, not puzzle identity.

The start command above generates an original landscape board with all pieces outside the surface.
`fixture://original-landscape` maps to the bundled SVG. Legacy `fixture://hoi-an-generated` maps to
Sao Beach and requires the [asset rights review](../apps/web/public/hoi-an-generated.NOTICE.md).
Do not overwrite checked-in fixture JSON to provision a day.

Import a new board with the same startup arguments and its own UTC date. Alternatively, configure
`worldjigsaw.schedule.directory`: publish complete `YYYY-MM-DD.json` files by atomic rename into a
read-only mounted schedule. The writer checks today and tomorrow every minute and preserves existing
days. The packet's equivalent setting is `WJ_SCHEDULE_DIR`.

Legacy layout flags remain for fixtures: `tray`, `surround`, `balanced`, `expanded`, `compact`;
`offset-ribbon` is the current default. See [generator source](../packages/generator/src/cli.ts) and
[fixtures](../packages/generator/fixtures). Issued geometry needs the separate
[maintenance procedure](OPERATIONS.md#revise-an-issued-cut), not a new import.

## Checks

Run from the repository root:

| Command                                              | Purpose                                                     |
| ---------------------------------------------------- | ----------------------------------------------------------- |
| `pnpm typecheck` / `pnpm lint`                       | TypeScript / web lint                                       |
| `pnpm format:check`                                  | Formatting; `pnpm format` rewrites files                    |
| `pnpm test`                                          | Contract, generator, rules and web unit tests               |
| `pnpm build`                                         | Web production build                                        |
| `pnpm test:e2e`                                      | Build and Playwright smoke tests                            |
| `pnpm check`                                         | Typecheck, lint, format, unit tests and browser smoke tests |
| `services/backend/gradlew -p services/backend build` | Game formatting and tests                                   |
| `services/chat/gradlew -p services/chat build`       | Chat formatting and tests                                   |

Install Chromium for browser tests with `pnpm --filter @world-jigsaw/web exec playwright install chromium`.
Java database tests use Testcontainers and need Docker. Run heavy JVM/browser jobs one at a time on
small machines. For Java formatting, replace `build` with `spotlessApply`.

The live multiplayer test (`pnpm --filter @world-jigsaw/web test:integration`) expects the expanded
Hoi An fixture; the collision test (`test:collision-integration` in the same package) expects the
surround fixture. Import each into its own disposable database and start all services first.
Both tests change the board. CI also checks Java services and leaked secrets; a local demo is not a CI result.

For a historical illustration, [this two-player recording](demo/two-player-local.webm) shows two
isolated browser sessions on one computer. Its old UI/artwork and timing are not current acceptance evidence.
