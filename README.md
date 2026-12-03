# World Jigsaw

A browser-based, collaborative daily jigsaw puzzle.

## Handoff and demo

The [project handoff](docs/HANDOFF.md) maps the current architecture, operational constraints and
known gaps. The [documentation and recording notes](docs/demo/README.md) include playback and
reproduction instructions. [Watch the two-player local demo](docs/demo/two-player-local.webm): two
independent browser contexts on one computer show a remote pointer, live chat and drag preview,
confirmation and a saved position after reload. The original [Player A](docs/demo/player-a.webm) and
[Player B](docs/demo/player-b.webm) recordings are also available. The silent recordings use disposable
local data; they do not demonstrate separate devices or a public deployment. The [product plan](docs/PLAN.md) records current decisions and remaining work; the shared
contract remains the wire reference.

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

For the installed full game, use the [local HTTPS overlay](deploy/local-game/README.md)
and its existing operator configuration. Preserve its saved data and keep it stopped until
restoration is explicitly requested. The workflows below create separate development installations.

Choose one of two private, single-computer development workflows:

- **Full-stack containers:** Docker Compose runs web, game, chat and two databases. Follow the
  [full-stack container guide](deploy/local/README.md) for prerequisites, startup, fixture import,
  health checks and shutdown. The browser connects at `http://127.0.0.1:8088`.
- **Host-process development:** run web, game and chat in separate terminals, with two databases
  supplied by Docker or configured independently. Follow [Local setup](#local-setup) below. The
  browser connects at `http://127.0.0.1:5173`.

The supplied Docker configurations use separate database volumes and do not automatically share
boards or sessions.
Both bind to loopback and are intended for browsers on the same computer. The
[infrastructure diagrams](#infrastructure-what-runs-where) show how the services connect.

## Local setup

This is the host-process development workflow. The web app, game backend and chat relay
are separate host processes; the game and chat use separate PostgreSQL databases. The browser
and all services must run on the same computer. The Vite proxy and service identity checks use
loopback addresses, so this is not a setup for other computers to join over a network. Use the
same repository revision and dependency versions on each computer for a consistent development
setup; separate installations have separate data, not one shared game.

### Prerequisites

- **Node.js 26.13.0** (pinned in `.nvmrc`) and **pnpm 12.18.0** (pinned in
  `package.json`). For example, use `nvm install && nvm use`, then
  `npm install --global pnpm@12.18.0`. Corepack may also supply the pinned pnpm version if installed.
- **JDK 21**, available to both Gradle wrappers. The first run downloads Gradle and dependencies.
- Docker with Compose for the two local PostgreSQL databases, or two independently configured
  PostgreSQL databases. Docker is optional if using existing databases. Both users need permission
  to create the required tables; the game user must also be able to run Flyway migrations.
- A shell and `curl`. Commands below use a POSIX shell and are run from a clone of this repository.
  On Windows, use a compatible Linux environment or adapt paths and shell commands.

### Start the services

1. From the repository root, install the web dependencies. If using the supplied Docker databases,
   start them and check their status:

   ```sh
   pnpm install --frozen-lockfile
   docker compose up -d postgres chat-postgres
   docker compose ps
   ```

   If using existing databases instead, run only `pnpm install --frozen-lockfile` from that block,
   ensure both databases are reachable, and configure the separate game and chat connection
   settings described in their sections below. For Docker, wait for both databases to report
   healthy before starting the Java services. Compose binds the game database to `127.0.0.1:5432`
   and chat to `127.0.0.1:5433`. Check for port conflicts if
   either cannot start. The default database names, users and passwords are local-only; see the
   backend and chat sections below for overrides when using existing PostgreSQL instances.

   When using your own databases, set the connection variables in the terminals that start the
   respective applications. For example, these values reproduce the root Compose development
   defaults. Substitute the database owner and connection details for each service:

   ```sh
   # Game terminal
   export SPRING_DATASOURCE_URL='jdbc:postgresql://localhost:5432/worldjigsaw'
   export SPRING_DATASOURCE_USERNAME=worldjigsaw SPRING_DATASOURCE_PASSWORD=worldjigsaw
   # Chat terminal
   export CHAT_DATABASE_URL='jdbc:postgresql://localhost:5433/worldjigsaw_chat'
   export CHAT_DATABASE_USER=worldjigsaw_chat CHAT_DATABASE_PASSWORD=worldjigsaw_chat
   ```

2. In a terminal, start the game backend from `services/backend`. On a **new game database**, import
   the fixture once for today's UTC date as part of the first startup:

   ```sh
   cd services/backend
   ./gradlew bootRun --args="--game-import-day=$(date -u +%F) --game-import-file=../../packages/generator/fixtures/hoi-an-compact-60.json"
   ```

   Flyway applies the database migrations at startup. The import commits a board and fails if the
   day or puzzle conflicts with existing data. Do not repeat it on a normal restart: use
   `./gradlew bootRun` without import arguments. Each UTC day needs an appropriate imported board;
   without one the current-game endpoint returns `PUZZLE_UNAVAILABLE`. The fixture has a fixed
   puzzle ID and cannot be reused for another day in the same database; each later day needs a
   distinct validated definition. See
   [Game board import and reads](#game-board-import-and-reads) before importing into existing data.

3. In a second terminal, start the separate chat relay. It needs its own database and, by default,
   checks sessions with the game backend on port 8080:

   ```sh
   cd services/chat
   ./gradlew run
   ```

4. In a third terminal, from the repository root, start the web app:

   ```sh
   pnpm dev
   ```

   Open **http://127.0.0.1:5173** in each local browser. Keep that same literal host throughout a
   session: the game session cookie is host-only. The development server proxies game requests to
   `127.0.0.1:8080` and chat requests to `127.0.0.1:8081`. Players on the same puzzle can see
   each other's temporary pointers and previews. The Hoi An fixture identifier displays the Sao
   Beach image by Massimo Ripani, sourced from [Fine Art America](https://fineartamerica.com/featured/sao-beach-phu-quoc-vietnam-massimo-ripani.html?product=puzzle).
   Image rights must be confirmed before distribution.

### Check and recover

With the services running, use these checks from another terminal. The Compose status check applies
only if you started the supplied Docker databases:

```sh
docker compose ps
curl -fsS http://127.0.0.1:8080/actuator/health
curl -fsS http://127.0.0.1:8081/actuator/health
curl -fsS http://127.0.0.1:8081/api/v1/chat/config
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5173/
```

The backend health response should report `UP`; chat health checks process liveness and its config
endpoint shows the loaded validation settings. A successful web request reports `200`. These checks
alone do not prove gameplay or message delivery. If a Java service fails to start, inspect its terminal
output, database health, connection settings and port availability. If the page loads but today's
puzzle is unavailable, check the UTC date and import status before changing data. If chat is
unavailable, check both chat and game services and reconnect the browser.

Stop each host process with Ctrl+C in its terminal. For an ordinary restart, ensure the databases
are available, start the backend without import arguments, then chat and web. The Compose named
volumes `postgres-data` and `chat-postgres-data` retain database data across container restarts;
removing volumes destroys that data. Confirmed game state is stored in the game database, while
unconfirmed drafts and presence are lost on restart. Chat stores validation settings in its database,
but messages are ephemeral and reconnect starts empty. Preserve and verify backups before replacing
or migrating databases. No independent backup or same-day loss protection is provided by this setup.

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

## Infrastructure: what runs where

Infrastructure is the machinery that starts and connects the application and keeps its data. The
host-process development setup needs **one computer**. The browser, web development server, game and
chat all run on that computer; Docker Compose supplies two databases. Game and chat are separate
services with separate databases. Arrows show connections, not additional computers.

```mermaid
flowchart LR
  Browser[Browser on this computer] --> Web[Web development server<br/>host process :5173]
  Web -->|game HTTP and WebSocket| Game[Game backend<br/>host process :8080]
  Web -->|chat HTTP and stream| Chat[Chat relay<br/>host process :8081]
  Chat -->|check session| Game
  Game -->|host port 5432| GameDB[(Game PostgreSQL<br/>container :5432)]
  Chat -->|host port 5433| ChatDB[(Chat PostgreSQL<br/>container :5432)]
  GameDB --- GameVol[(Game volume)]
  ChatDB --- ChatVol[(Chat volume)]
```

The ports shown are loopback defaults, not public network endpoints. Compose is a way to describe
and manage services, networks and volumes together; a Compose service can be backed by containers
([Docker Compose overview](https://docs.docker.com/compose/gettingstarted/)). In the checked-in
`docker-compose.yml`, **only the databases are container services**. The web, game and chat
commands in [Local setup](#local-setup) start ordinary host processes. The local developer workflow
is the implemented path described here; its existing demo is evidence of local play, not a deployment
or multi-device test.

### Why Docker Desktop may look empty

Docker Desktop's [Containers view](https://docs.docker.com/desktop/use-desktop/container/) shows
containers, not every process running on the computer. The root development Compose file creates
only the two database containers, even when all three host application processes are running. The
full-stack Compose project creates five containers when started. Images are templates; an image can
exist without a running container. `docker compose ps` shows the root development project; use
`docker compose -f deploy/local/compose.yml ps` for the full-stack project. `docker ps -a` shows all
containers visible to the selected Docker daemon, including stopped ones.

A Docker **context** selects the daemon the CLI talks to. Different daemons can have different
containers, images and volumes. Run `docker context show` and `docker context ls` to see the CLI's
selection and available contexts. On Linux, Docker documents a separate `desktop-linux` context for
Docker Desktop and a `default` context that may refer to another engine
([Docker Desktop for Linux](https://docs.docker.com/desktop/setup/install/linux/)). Context names and
availability depend on the installation; the name `default` alone does not tell you whether its
daemon is Docker Desktop. Compare the CLI context and Desktop on the actual machine;
a list from another host or context does not prove what Desktop contains. Do not remove containers
or volumes to make the view look tidy: they may contain data belonging to another project.

### Data and recovery

The game database stores confirmed game state and related records; the chat database stores chat
validation settings. Chat messages, game drafts and presence are temporary. Compose declares a
separate named volume for each database. [Docker's volume documentation](https://docs.docker.com/reference/compose-file/volumes/)
describes volumes as persistent stores outside the container lifecycle. A normal container restart
therefore need not erase its database, but deleting the volume does. A volume on the same computer is
not an independent backup and cannot protect against losing that computer or disk. No verified
backup or same-day loss protection is provided here. Follow [Check and recover](#check-and-recover)
for the host-process workflow, or the [container guide](deploy/local/README.md) for the full-stack
workflow. Preserve data before migration or replacement.

### Full-stack Compose

The [full-stack container guide](deploy/local/README.md) describes the implemented private stack,
including startup, fixture import and recovery. The browser connects to nginx on loopback; web,
game and chat are separate containers sharing a private network namespace. The databases have
separate containers and named volumes, and the game has a writer-lock volume.

```mermaid
flowchart LR
  Browser[Browser on this computer] -->|127.0.0.1:8088| Web
  subgraph Shared[Shared private container network namespace]
    Web[Web: static files and nginx] -->|HTTP and WebSocket| Game[Game service]
    Web -->|HTTP and SSE| Chat[Chat service]
    Chat -->|session identity| Game
  end
  Game -->|private Compose network| GDB[(Game PostgreSQL)]
  Chat -->|private Compose network| CDB[(Chat PostgreSQL)]
  Game --- Lock[(Writer-lock volume)]
  GDB --- GV[(Game data volume)]
  CDB --- CV[(Chat data volume)]
```

Only the web port is published on host loopback. This stack uses a separate Compose project and
volumes from the root development databases. If web is recreated, recreate game and chat as well
because they share its network namespace. Startup health checks order dependencies, but do not
guarantee ongoing recovery ([Docker startup order](https://docs.docker.com/compose/how-tos/startup-order/)).
Do not scale the game writer, replace its lock volume while it runs, or share its database across
hosts. The Compose integration workflow tests a disposable stack, including two-client game and
chat, confirmation and a game restart; it does not establish public or multi-computer readiness.

### Future hosting

The separate gateway design is retired. Kubernetes remains a possible later option for the
separate application services. Adding machines does not itself provide shared game state,
database failover or a backup. The current
backend's single-writer and loopback constraints must be addressed before a multi-host deployment.
No K3s installation, public gateway, automatic failover or multi-computer deployment is provided or
verified by this guide. Public access, authentication, TLS, abuse controls and recovery need further
work and review.

Before choosing a future host, measure the combined memory, CPU and disk needs of the Java
services, web server and databases under realistic use, including startup and recovery.
The current scope assumes no paid services and no public deployment. Independent backup custody
and restore tests remain part of any later hosting decision.

Use the same versioned code and configuration on compatible computers for consistency; independent
databases still hold independent boards. The host must be running for either local setup to be
available.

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
service's configured origin, including port. The development default accepts literal
`localhost` or `127.0.0.1`; the packaged HTTPS gateway uses an explicit origin. A session uses a host-only,
HttpOnly, SameSite=Strict cookie; its random secret is stored only as a hash. Sessions last 30 days.
This is anonymous local identity. The [local-game overlay](deploy/local-game/README.md)
provides the loopback HTTPS path; public routing still requires separate approval and validation. The service uses a process-lifetime local file lock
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
