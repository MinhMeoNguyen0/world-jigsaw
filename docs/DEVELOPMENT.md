# Development

Use Node/pnpm from [`.nvmrc`](../.nvmrc) and [`package.json`](../package.json) and Docker
with Compose, plus the stable Rust toolchain for the game server in `services/game` and the chat relay in
`services/chat` (Cargo downloads the pinned crates from each `Cargo.lock`).
Commands start at the repository root and use a POSIX shell unless marked PowerShell.

## Start the game

```sh
corepack enable
pnpm start
```

This one command installs web dependencies, starts both databases with Docker, builds the game
server and chat relay, creates today's board if the database has none, and runs the game server
(8080), chat (8081) and web app (5173) with their output prefixed `[game]`, `[chat]` and `[web]`.
Ctrl+C stops all three; on Windows run the same command in PowerShell. Boards are per UTC day, so a run on a new day
creates that day's board; existing boards are never replaced.

### Running the pieces separately

To restart one service while you work on it, start the databases with
`docker compose up -d postgres chat-postgres` and run each part in its own terminal from the
repository root. To create a board by hand:

```sh
BOARD_DAY=$(date -u +%F)
pnpm --silent --filter @world-jigsaw/generator generate \
  --seed "local-$BOARD_DAY" --columns 10 --rows 6 --width 1200000 --height 800000 \
  --image fixture://original-landscape > /tmp/world-jigsaw-board.json
cd services/game
DATABASE_URL=postgres://worldjigsaw:worldjigsaw@127.0.0.1:5432/worldjigsaw \
  cargo run --release --bin wj-game -- --game-import-day=$BOARD_DAY --game-import-file=/tmp/world-jigsaw-board.json
```

Otherwise start the game server without the import arguments; import refuses an existing date or
conflicting puzzle ID. Chat and the web app:

```sh
cd services/chat && cargo run --release
```

```sh
pnpm dev
```

Open **http://127.0.0.1:5173** on the same computer. Keep that hostname: cookies are host-only.
Vite proxies game HTTP/WebSocket to 8080 and chat HTTP/SSE to 8081. Separate browser profiles have
separate identities; separate installations have separate data.

On Windows, after starting the databases, normal restarts use three PowerShell terminals:

```powershell
$env:DATABASE_URL = 'postgres://worldjigsaw:worldjigsaw@127.0.0.1:5432/worldjigsaw'
cargo run --release --manifest-path services\game\Cargo.toml --bin wj-game
cargo run --release --manifest-path services\chat\Cargo.toml
pnpm.cmd dev
```

These reuse today's imported board. Stop apps with Ctrl+C and databases with `docker compose stop`.
Saved moves and durable Undo receipts survive; drafts, cursors and chat do not. `down -v` deletes database volumes.
A database created by the earlier game server is not upgraded: the current server uses a fresh schema, so run `docker compose down -v` once before starting it on such a volume.
Keep one game writer per database and preserve its lock; see [Operations](OPERATIONS.md).

## Configuration and troubleshooting

| Service     | Local defaults                                                      | Environment overrides                                                  |
| ----------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Game DB     | `localhost:5432/worldjigsaw`; user/password `worldjigsaw`           | `DATABASE_URL`                                                         |
| Chat DB     | `localhost:5433/worldjigsaw_chat`; user/password `worldjigsaw_chat` | `CHAT_DATABASE_URL`, `CHAT_DATABASE_USER`, `CHAT_DATABASE_PASSWORD`    |
| Game / chat | Ports `8080` / `8081`                                               | `SERVER_PORT` / `CHAT_PORT`; chat also needs `GAME_PORT` if game moves |

`DATABASE_URL` and `CHAT_DATABASE_URL` take a `postgres://` URL.
`CHAT_TRANSPORT=https` serves chat over TLS from the PEM files named by `CHAT_TLS_CERT` and `CHAT_TLS_KEY`.
Existing PostgreSQL also works with separate game/chat databases and credentials. Changed ports need matching [Vite proxy targets](../apps/web/vite.config.ts).
These defaults are local only.

```sh
curl -fsS http://127.0.0.1:8080/actuator/health
curl -fsS http://127.0.0.1:8081/actuator/health
curl -fsS http://127.0.0.1:8081/api/v1/chat/config
curl -fsS http://127.0.0.1:5173/api/v1/game/current
```

Check service output, database health and port conflicts first. `PUZZLE_UNAVAILABLE` means today's
UTC board is missing. Chat needs the game server as well as its own database; reconnect after fixing them. Health is not a
gameplay check.

## Daily boards

The generator emits `{ definition, snapshot }`; identical inputs/version give identical IDs and
geometry. Use a distinct day-specific seed, retain the output and do not overwrite checked-in fixtures.
Use 48–60 pieces (maximum 80). The default classic layout uses grid-11 contours, close side trays and a smaller board margin. Explicit legacy layouts still reproduce issued puzzles.
Dimensions are integer thousandths of puzzle units; `--placed-pieces` changes placement, not identity.

`fixture://original-landscape` uses the bundled SVG. The legacy `fixture://hoi-an-generated` resolves
to Sao Beach; review that asset's rights separately. The [Hoi An notice](../apps/web/public/hoi-an-generated.NOTICE.md)
continues to apply to `hoi-an-generated.png`.

Import each date with the startup arguments above. For scheduled imports, set
`WORLDJIGSAW_SCHEDULE_DIRECTORY` (an absolute path) and atomically rename complete `YYYY-MM-DD.json` files into its
read-only mount. The writer checks today/tomorrow every minute and preserves existing days.
Legacy fixture layouts (`tray`, `surround`, `balanced`, `expanded`, `compact`, `offset-ribbon`)
remain in the [CLI](../packages/generator/src/cli.ts). The `mosaic` layout (four sides, object-shaped pieces, `world-jigsaw-grid-12`) is opt-in: without `--artwork-id` it yields `columns×rows` grid pieces on all four sides (60 for the 10×6 configuration), while `--artwork-id original-landscape` with `--image fixture://original-landscape` adds the object-shaped pieces, and [`mosaic-60.json`](../packages/generator/fixtures/mosaic-60.json) is its checked-in fixture. Changing an issued cut needs [maintenance](OPERATIONS.md#revise-an-issued-cut).

## Checks

| Command from repository root                                                                         | Coverage                                                                  |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `pnpm typecheck` / `pnpm lint`                                                                       | TypeScript / web lint                                                     |
| `pnpm format:check`                                                                                  | Formatting (`pnpm format` rewrites files)                                 |
| `pnpm test` / `pnpm build`                                                                           | Contract, generator, rules and web unit tests / production build          |
| `pnpm test:e2e` / `pnpm check`                                                                       | Build + browser smoke tests / all preceding JS checks                     |
| `cargo fmt --check` and `cargo clippy --workspace --all-targets -- -D warnings` in `services/game`   | Game server formatting and lints                                          |
| `cargo test --workspace` in `services/game`                                                          | Game server rules parity, protocol and actor tests                        |
| `cargo test --workspace -- --ignored --test-threads=1` in `services/game` (set `TEST_DATABASE_URL`)  | Postgres undo, save and public-name parity; database name ends in `_test` |
| `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test` in `services/chat` | Chat formatting, lints, Unicode 15.1 conformance and relay tests          |

Install Chromium with `pnpm --filter @world-jigsaw/web exec playwright install chromium`.
The chat settings test runs with `cargo test -- --ignored` in `services/chat` and `TEST_DATABASE_URL` set. Chat's Unicode
tables come from the UCD 15.1 files in `services/chat/unicode`; `python3 services/chat/tools/gen-unicode-tables.py` regenerates them.
Run heavy browser jobs sequentially on small machines.

`pnpm --filter @world-jigsaw/web test:integration` changes the board and spends test moves. Start a
**disposable** game/chat/web stack with `hoi-an-expanded-60.json` at board version zero. Set
`WORLD_JIGSAW_TEST_ORIGIN` to its loopback frontend (default `http://127.0.0.1:5183`); the harness
rejects live ports 5173/8080/8081. Proxies must target the disposable services. Optional
`WORLD_JIGSAW_TEST_ARTIFACTS` selects the screenshot/trace/JSON output directory.
The [Compose workflow](../.github/workflows/compose-integration.yml) supplies that stack on 8088;
the [group workflow](../.github/workflows/hosted-group.yml) isolates each recovery/race scenario.
CI also covers chat and secret scanning. Current tests, not historical demos or counts, define coverage.

For the touch regression, import a fresh `--layout classic` fixture into a separate disposable stack.
Run `node apps/web/integration/classic-mobile.mjs` with `WORLD_JIGSAW_TEST_ORIGIN` and
`WORLD_JIGSAW_TEST_ARTIFACTS`. It checks a real 390px touch drag from an outer tray through edge
panning, exactly one charged automatic save, peer delivery and lost-response Undo recovery after reload.
