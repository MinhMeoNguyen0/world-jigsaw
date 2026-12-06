# Operations

For a coding session, use [Development](DEVELOPMENT.md). Preserve an installation's project name,
databases, credentials, TLS, images and writer lock. Stop/start preserves volumes; `down -v` deletes
them. A local volume is not an independent backup. Keep one writer on one host and admission closed
during maintenance; a source update does not authorize restarting or exposing an installation.

## Full-stack development containers

This separate Compose project publishes only **http://127.0.0.1:8088**. Check existing resources;
use a distinct `COMPOSE_PROJECT_NAME` and free port for another installation.

```sh
docker compose -f deploy/local/compose.yml ps -a
docker compose -f deploy/local/compose.yml up --build -d
docker compose -f deploy/local/compose.yml ps
```

A fresh database has no puzzle. Once healthy, stop the regular writer and import the bundled board
using the same project/lock:

```sh
docker compose -f deploy/local/compose.yml stop game
docker compose -f deploy/local/compose.yml run --rm --no-deps \
  -v "$PWD/packages/generator/fixtures/review-60.json:/opt/board.json:ro" game \
  --game-import-day="$(date -u +%F)" --game-import-file=/opt/board.json
```

The importer keeps serving. In another terminal, run
`curl -fsS http://127.0.0.1:8088/api/v1/game/current` and match its puzzle ID to `review-60.json`.
Then Ctrl+C the importer, wait for exit and run `docker compose -f deploy/local/compose.yml up -d game chat`.
Existing dates/IDs refuse import; use [distinct daily boards](DEVELOPMENT.md#daily-boards) afterward.
Use the same Compose file with `logs game chat` or `stop`. Game/chat share web's network namespace:
recreate all three when web is recreated. Preserve the writer-lock volume; do not scale the writer.
This loopback stack is not a public gateway; health and `/api/v1/chat/config` do not prove gameplay.

## Existing local HTTPS game

[`deploy/local-game/compose.yml`](../deploy/local-game/compose.yml) overlays an **existing** TLS
installation at `https://jigsaw.localhost/`, without Basic login, bound to `127.0.0.1:443`.
Retain its certificate trust, databases, schedule and runtime images.

1. Stage a versioned web build with `index.html`, `assets/` and unchanged `original-landscape.svg`.
   Keep originals, precompress JS/CSS with `gzip -9c` and record hashes.
2. Render `python3 deploy/local-game/gateway-template` to an operator-owned file; set absolute
   `WJ_LOCAL_GAME_WEB` and `WJ_LOCAL_GAME_TEMPLATE` paths.
3. Inspect existing Compose inputs with this overlay **last**. The base can still require `WJ_INVITES`.
4. During maintenance, stop writers, inventory saved state and recreate gateway/game/chat together.
   Verify unchanged state, trusted TLS, no Basic challenge, secure cookies, current board, Undo/Confirm,
   allowance after reload, WSS and SSE. Wrong Host, internal identity and management routes stay closed.

Rollback removes the overlay and restores the prior web/config with the same storage/images. Keep
both versions until verified; frontend updates must not initialize a new cluster.
The [packet guide](../deploy/public-beta/README.md) owns packaged settings, TLS, daily imports and
backup/restore commands. Public exposure also requires [release readiness](#before-public-release).

## Windows staging connector

[`deploy/windows-tunnel`](../deploy/windows-tunnel) is the WSL2/Docker Desktop connector. Default
staging is deny-only (`http_status:404`); connection health does not publish the game. Copy reviewed
files into an operator-owned Linux directory (0700), use Docker context `default` and run there:

```sh
./build "$PWD"
./connector config
./connector up
./install-broker
./connector status
```

Before updates, check pinned packages/images, vendor advisories and allowed edge addresses; retain
`image.id` and matching scripts/build for rollback. DPAPI CurrentUser ciphertext lives at
`%LOCALAPPDATA%\WorldJigsaw\Tunnel\staging-token.dpapi`. Restrict its directory, ciphertext and
matching `unlock.ps1` to the chosen user/SYSTEM. The broker checks helper bytes and pipes the token to
container tmpfs: never invoke the helper alone, trace it, log headers or put tokens in arguments,
environment or plaintext files. Docker admins/the same Windows user are trusted; disk/pagefile/backup
encryption is separate. The user service restores tmpfs credentials, but does not start WSL/Docker/game.
Check `systemctl --user status wj-windows-tunnel-broker.service`; test sign-in, sleep/wake and cold boot.

An approved `worldjigsaw.com` origin uses verified HTTPS at `/run/wj-origin/gateway.sock`, no TCP origin
port, a separate apex certificate, invite roster and protected installation. Set `WJ_BETA_INSTANCE=windows-tunnel`,
`WJ_BIND_IPV4=127.0.0.1`, `WJ_PUBLIC_HOST=worldjigsaw.com` and `WJ_TUNNEL_ORIGIN_CA`.
Create `wj-windows-invite-socket` with only gateway writing. In the connector copy, install public trust
PEM `trust/origin.pem` (readable by UID 65532) and independently verified `trust/origin.sha256`.
After mount approval, run `./connector --origin up` and `./install-broker --origin`.
Default staging mounts no app files; `target.example.yml` is an offline example, not account policy.

Use the [ingress guide](../deploy/cloudflare/README.md#review-the-account-configuration) for account
routing, DNS, cache and visitor-IP checks. Verify canonical Host/Origin, upstream TLS and DB
`verify-full`. Before admission, check invites, cookies, artwork, WSS/SSE, current UTC board and
restore readiness.
To close access, restore remote 404-only routing, remove public associations and stop the game gateway
(to end streams), then stop the connector without removing game data:

```sh
systemctl --user disable --now wj-windows-tunnel-broker.service
./connector down
```

Rollback restores retained scripts/image ID. Preserve encrypted credentials, socket volume and
backups; account owners handle credential rotation/revocation.

## Revise an issued cut

For an open grid-9 edition only, this changes the cut to Offset ribbon while preserving moves.
Use matching generator/backend revisions and retain issued definitions plus forward/rollback manifests.
Export to `issued.json` through a read-only `psql -XqAt -v ON_ERROR_STOP=1` connection:

```sql
SELECT COALESCE(jsonb_agg(definition ORDER BY closes_at), '[]'::jsonb)
FROM game_boards
WHERE closes_at > CURRENT_TIMESTAMP
  AND definition->'shape'->>'generatorVersion' = 'world-jigsaw-grid-9';
```

From the repository root:

```sh
node packages/generator/src/ribbon-revisions.ts < issued.json > ribbon.json
node packages/generator/src/ribbon-revisions.ts --rollback < issued.json > original-cut.json
services/backend/gradlew -p services/backend bootJar
```

Finish pending turns, close admission and stop the regular writer. With its database credentials,
runtime role and exact writer-lock directory, run the temporary writer:

```sh
java -jar /path/to/maintenance.jar --spring.flyway.enabled=false \
  --worldjigsaw.ribbon-revisions=/absolute/path/ribbon.json
```

It atomically checks source checksum, stable fields, connectivity and placements, skips closed boards
and appends definition/board versions without replacing memberships, moves or quota. Restart the
regular writer, verify active checksum and reconnect/reload clients before admission. Rollback uses
`original-cut.json` through the same drained procedure; incompatible later placements reject atomically.

## Before public release

The intended first beta is one server, unannounced; the packet is tooling, not launch approval.
Resolve **C7** below, **C9** [identity/moderation](ARCHITECTURE.md#product-decisions-and-remaining-work), and
**C8**: artwork curation, rights/attribution, license categories, disputed places and takedown/reserve
behavior. Online availability is not reuse permission. Never silently replace an issued board or
use substitution to grant new allowance.

Provide approved future UTC boards and an unavailable-day policy; publish terms, privacy,
copyright/abuse contacts and accessibility information. Establish moderation/report handling and
implement/test [privacy](#privacy-requirements). Review origin, trusted TLS/renewal, access boundaries,
abuse limits, capacity, monitoring, independent backup custody and rollback; complete external security review.
Test the exact configuration on two devices using disposable data: WSS/SSE, five pending actions/sixth
refusal, Undo, Confirm/reload/unknown replies, recovery, midnight and restart. Enable routing only after
explicit approval. Monitor saves/rejections, commit latency, board age/future days, rollover, writer
ownership, connections/resyncs/slow consumers, chat and host resources.

## Privacy requirements

These are approved requirements, **not implemented retention/deletion capabilities**:

- Anonymize attribution 30 days after an identity's **first move on that puzzle**, or immediately on
  **Delete my data**, across source events, contributions, projections, caches, queued output and archives.
  Later moves on that puzzle may expire sooner than 30 days.
- Use a fresh random placeholder per identity/puzzle, “A traveler” and a generic avatar. Preserve
  anonymous totals/replay and distinct players' command IDs; no links to profiles or reserved names.
- Serialize cleanup with projection. Reads and delayed broadcasts suppress expired attribution even
  before cleanup completes; rebuild/replay must never restore names.
- Delete personal sessions, keys, risk data, sanctions and relevant chat content; unlink reserved names
  and reporter references. Deleted-message reports keep only permitted category/timestamps, atomically
  clearing content link, reporter and resolution. Extended moderation loses author attribution at
  30 days; necessary identity tombstones have no profile/activity links.
- **Anonymize all restored names and linked activity before public exposure**, even if under 30 days,
  across every projection/cache/queue. Verify anonymous rebuild/replay; do not keep a long-lived
  deletion ledger to recover named activity. The packet launcher does not implement this policy.

Test concurrent projection, delayed cleanup, two identities sharing a command ID, anonymous replay
and restore after deletion. **C7 remains open:** operator legal identity/jurisdiction, minimum age,
policy wording and other retention. Seven-day logs, a 400-day cookie, idle-identity cleanup and
moderation periods were proposals, not approved defaults. Current local receipts remain indefinitely.
