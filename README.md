# World Jigsaw

A browser-based, collaborative daily jigsaw puzzle.

## Handoff and demo

The [project handoff](docs/HANDOFF.md) maps the current architecture, operational constraints and
known gaps. The [documentation and recording notes](docs/demo/README.md) include playback and
reproduction instructions. [Watch the two-player local demo](docs/demo/two-player-local.webm): two
independent browser contexts on one computer show a remote pointer, live chat and drag preview,
confirmation and a saved position after reload. The original [Player A](docs/demo/player-a.webm) and
[Player B](docs/demo/player-b.webm) recordings are also available. The silent recordings use disposable
local data; they do not demonstrate separate devices or a public deployment. The earlier [product plan](docs/PLAN.md)
is a proposal, not the current wire contract.

## Repository layout

| Path                 | Contents                                           |
| -------------------- | -------------------------------------------------- |
| `apps/web`           | Web client: Vite, React, TypeScript, React Router  |
| `services/backend`   | Java Spring Boot backend                           |
| `services/chat`      | Independent local ephemeral chat relay             |
| `packages/contracts` | Versioned shared schemas, fixtures and types       |
| `packages/generator` | Deterministic puzzle generator and review fixtures |
| `packages/rules`     | Local puzzle rules                                 |
| `docs`               | Handoff, demo recordings, and product plan         |
| `.github`            | CI workflows and Dependabot configuration          |

The [puzzle generator](packages/generator/README.md) produces standalone definitions and starting snapshots.

The [local rules package](packages/rules/README.md) computes draft puzzle interactions without saving or transmitting them.

The [shared v1 contract](packages/contracts/README.md) describes the wire used by the local services and web client.

The [single-host invite beta operator guide](deploy/public-beta/README.md) covers packaging the original landscape, TLS admission, UTC board import and recovery.

The [local full-game overlay](deploy/local-game/README.md) removes the browser login at
`https://jigsaw.localhost/` while preserving loopback-only HTTPS and the existing saved game.

## Local infrastructure

Self-hosting currently means running the full stack on one computer with Docker Compose. Docker
builds separate web, game and chat images and starts a private PostgreSQL database for each service:

```text
Browser on this computer
        | 127.0.0.1:8088
        v
Web / gateway ---- loopback ---- game ---- game database ---- game data volume
        |                         |
        |                    writer-lock volume
        +--------- loopback ---- chat ---- chat database ---- chat data volume
```

The gateway, game and chat share a network namespace; only the gateway is published on the host's
loopback interface. Chat checks player sessions with the game service. The game backend owns its
database and runs independently of the hosting tooling. Named volumes retain data on this host, but
are not backups. This private setup does not support other computers or public access; Kubernetes
and backups are deferred. See the
[full-stack container guide](deploy/local/README.md) for startup, puzzle import, and shutdown.

## Local setup

Requirements:

- **Node.js 26.13.0** (pinned in `.nvmrc`). With nvm: `nvm install && nvm use`.
- **pnpm 12.18.0** (pinned in `package.json` `packageManager`). Install it with
  `npm install --global pnpm@12.18.0`, or run `corepack enable` if your Node.js ships Corepack.

Then, from the repository root:

```sh
pnpm install
pnpm dev        # start the web app at http://localhost:5173
```

For a playable private-local game, start the game and chat services below, import a puzzle for
the current UTC day, and open `http://127.0.0.1:5173` in each browser. The development server
proxies game and chat requests to their separate loopback services; it is not a public gateway.
Use the same literal loopback host for the page throughout a session. The Hoi An fixture identifier displays the Sao Beach image by Massimo Ripani, sourced from [Fine Art America](https://fineartamerica.com/featured/sao-beach-phu-quoc-vietnam-massimo-ripani.html?product=puzzle). Image rights must be confirmed before distribution.

Players on the same puzzle can see each other's pointers while they are over the board. Pointers
are temporary and may disappear when updates stop. If no moves remain, dragging and rotation are
disabled; confirm or undo pending moves when prompted, or retry move availability if it cannot be
loaded. An invalid placement leaves the last accepted preview in place. The board opens up to one zoom step above the full-workspace view, keeping a selection of loose pieces in sight.
Drag the empty canvas to pan, or select **Fit whole canvas** to see the entire tray.
During reconnection or resynchronization, recently visible joined previews may remain on screen
temporarily, marked unconfirmed; they can change when synchronization completes.

The [multiplayer latency assessment](docs/multiplayer-latency-assessment.md) describes the local
measurements, gameplay networking options, and infrastructure observations.

To run the Playwright smoke test you also need its browser, once per machine:

```sh
pnpm --filter @world-jigsaw/web exec playwright install --with-deps chromium
```

## Checks

Run these from the repository root. CI (`.github/workflows/web.yml`) runs the same checks on every
pull request and on pushes to `main`.

| Command             | What it does                                            |
| ------------------- | ------------------------------------------------------- |
| `pnpm typecheck`    | TypeScript type check (strict mode)                     |
| `pnpm lint`         | ESLint                                                  |
| `pnpm format:check` | Prettier check (`pnpm format` rewrites files)           |
| `pnpm test`         | Shared contract, generator, rules and web unit tests    |
| `pnpm build`        | Production build of the web app                         |
| `pnpm test:e2e`     | Builds the web app, then runs the Playwright smoke test |
| `pnpm check`        | All of the above, in CI order                           |

A separate workflow (`.github/workflows/secret-scan.yml`) scans for leaked secrets with
[Gitleaks](https://github.com/gitleaks/gitleaks). Pull requests and pushes to `main` scan their new
commits; the weekly run (or a manual run) scans the full git history.

## Interface text

Keep user-facing component text in `apps/web/src/i18n/locales/en.json` and render it with `t()`
from `apps/web/src/i18n/translate.ts`. The initial HTML title is in `apps/web/index.html`.
ESLint rejects literal text written directly in JSX under `apps/web/src`:

- text between tags, such as `<p>Play now</p>`;
- a string or template literal written as a child, such as `<p>{'Play now'}</p>`;
- a string or template literal given to a text attribute (`alt`, `title`, `placeholder`, `label`,
  `aria-label`, `aria-description`, `aria-placeholder`, `aria-roledescription`,
  `aria-valuetext`), such as `alt="Map"` or `aria-label={'Close'}`.

Whitespace-only string literals such as `{' '}` and `alt=""` are allowed. Text assembled in other
expressions (variables, conditionals, concatenation) is not detected, so keep it in the catalog too.

## Backend local setup

The Java 21 Spring Boot backend runs independently of the web app and deployment tooling.
It binds to `127.0.0.1` by default. It has no public authentication or security review; changing
the bind address or placing it behind a proxy is not authorized as a public deployment.
You need JDK 21 or newer and a reachable PostgreSQL database. The database and its user must
already exist, and the user needs permission to run Flyway migrations. Connection settings
default to `jdbc:postgresql://localhost:5432/worldjigsaw`, user `worldjigsaw`, password
`worldjigsaw` (local development only). Override them for your database with
`SPRING_DATASOURCE_URL`, `SPRING_DATASOURCE_USERNAME`, and `SPRING_DATASOURCE_PASSWORD`.

For example, if Docker Compose is available, it can provide the local database from the
repository root. Docker and Compose are optional when using another PostgreSQL instance:

```sh
docker compose up -d postgres
```

Run the service from `services/backend`; Flyway applies migrations on startup:

```sh
./gradlew bootRun
```

Check it with `curl http://localhost:8080/actuator/health`; a healthy service reports
`"status":"UP"`. No frontend, gateway, dashboard, Kubernetes, or self-host platform is needed.

The private local game service provides `POST /api/v1/session` and an authenticated WebSocket at
`/api/v1/game/stream`. Session creation, mutations and the socket require an `Origin` matching the
service's literal `localhost` or `127.0.0.1` origin, including port. A session uses a host-only,
HttpOnly, SameSite=Strict cookie; its random secret is stored only as a hash. Sessions last 30 days.
This is local prototype identity, not public authentication. No proxy, cross-origin frontend, public
address or TLS termination has been reviewed. The service uses a process-lifetime local file lock
and PostgreSQL advisory locks to fence a single writer. For standalone development, run every backend
using the same database on one host, from the same absolute `services/backend` directory on a local
filesystem supporting cross-process locks; do not remove or replace `.world-jigsaw-writer.lock` while
any backend runs.
All instances for that database must use the same JDBC URL. For the container setup, follow the
[shared writer-lock volume instructions](deploy/local/README.md). Multiple hosts, isolated filesystem
namespaces without a shared lock, network filesystems and high-availability deployment are not
supported.
Once loss of the database lock connection is detected, new game operations fail closed and connected
clients are closed. The service attempts to reacquire ownership after earlier durable transactions
settle, provided its local lock remains valid and no successor has replaced its ownership. Clients
must resubscribe after recovery. Stop the backend process before starting a replacement; after restart,
unsaved drafts are lost, while committed Confirm results remain available by command ID.

The socket accepts v1 `subscribe` or the negotiated `subscribe.v2` handoff, `preview.submit`,
`heartbeat`, and opt-in `cursor.update` messages, and fans out temporary
previews, clears, committed board events and UTC puzzle changes. `POST /api/v1/game/turns` opens a
turn; its `/confirm`, `/cancel`, and `/undo` routes settle or discard that turn. A confirmed batch,
its quota charge, board version, event and command result commit together. Cancel reveals the latest
saved board. Lost Confirm replies can be retried with the same command ID and payload or queried at
`GET /api/v1/game/commands/{commandId}`; an unknown old-puzzle command can supply `?puzzleId=`.
Receipts and identifier tombstones are retained indefinitely in this local prototype.

Puzzle shapes are fixed by the imported shared definition and cannot be changed by players. See the
[generator documentation](packages/generator/README.md) for layout and existing-board behavior.
The presence endpoint reports live game subscriptions, and the turn summary reports server-calculated pending move charges.

The [turn wire note](services/backend/TURN-WIRE.md) explains the local v1 join request and outgoing
sequence semantics. The [geometry note](services/backend/LOCAL-GEOMETRY.md) documents provisional
collision and snap rules. The web client uses acknowledged previews and Confirm commands and
connects to the independent live chat relay. The separate [preview demo](services/backend/PREVIEW-INTEGRATION.md)
is not the game service.

Run formatting checks and tests from `services/backend`:

```sh
./gradlew build
```

The integration tests start their own PostgreSQL container with Testcontainers, so Docker must
be running for the tests; the Compose database is not needed. Fix formatting with
`./gradlew spotlessApply`.

### Game board import and reads

The backend owns the game database only. Chat must use a separate database and credentials; the
backend does not connect to it. A trusted operator can import a JSON document with `definition`
and `snapshot` fields, assigning its UTC day explicitly. For example, from `services/backend`:

```sh
./gradlew bootRun --args='--game-import-day=2026-11-07 --game-import-file=../../packages/generator/fixtures/hoi-an-compact-60.json'
```

Replace the example date with the current UTC date. Import runs once during startup and fails startup on invalid input, a conflicting puzzle ID or UTC day, or an existing
board. A matching reserved puzzle identity can be used for its first import. Remove the import arguments on subsequent starts. The fixture is synthetic, not production
puzzle content. Import verifies the v1 JSON schemas, canonical SHA-256 checksum, definition and
snapshot identity, bounds, contour continuity, reciprocal edge geometry and complete unique piece
membership. It commits the definition and canonical board together. It does not verify all geometry,
collision or game rules; generated content needs further validation before production use.

To exercise two independent browser sessions, use a separate fresh disposable database imported with
`hoi-an-expanded-60.json`, start the game, chat and web services, and run
`pnpm --filter @world-jigsaw/web test:integration`. This test changes the imported board; do not
point it at data you want to keep.
The reviewed collision-pair regression uses a separate disposable database imported with
`hoi-an-surround-60.json` and runs with `pnpm --filter @world-jigsaw/web test:collision-integration`.

`GET /api/v1/game/current` returns today's UTC definition and canonical snapshot, server time and
UTC close time. If today's puzzle has not been imported, it returns `PUZZLE_UNAVAILABLE` (503),
not a previous day's board. A valid local session receives its committed allowance and active turn;
without a session both are null. Reads use a repeatable-read database transaction.

Confirm locks the board before sampling the authoritative UTC clock. Admission strictly before
close permits the transaction to finish afterward; admission at or after close is rejected. An
unconfirmed preview is cleared at rollover without a charge. On restart, committed command results
remain queryable and unconfirmed drafts are discarded. Imported legacy arbitrary-angle boards remain
readable but interaction returns `UNSUPPORTED_LEGACY_ORIENTATION` in an `INVALID_ACTION` error;
their data is not rewritten.

## Chat local setup

See [`services/chat/README.md`](services/chat/README.md) for the independent development-only
relay, its API, and its delivery and security limitations.
