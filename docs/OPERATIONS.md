# Operations

Use [Development](DEVELOPMENT.md) for a fresh coding session. This guide is for operating an
installation. Preserve its data, project name, credentials, TLS files, images and writer lock.
Stop/start preserves volumes; `down -v` destroys them. A local volume is not an independent backup.

## Full-stack development containers

This separate Compose project runs web, game, chat and two databases. Check for existing containers
and volumes first; reuse is automatic. Use a distinct `COMPOSE_PROJECT_NAME` for a separate installation
and ensure port 8088 is free.

```sh
docker compose -f deploy/local/compose.yml ps -a
docker compose -f deploy/local/compose.yml up --build -d
docker compose -f deploy/local/compose.yml ps
```

Open **http://127.0.0.1:8088** on the Docker host. Only that loopback port is published.
A new database has no puzzle. After the databases are healthy, stop the regular writer and import the
bundled original-landscape board once, using the same project and writer lock:

```sh
docker compose -f deploy/local/compose.yml stop game
docker compose -f deploy/local/compose.yml run --rm --no-deps \
  -v "$PWD/packages/generator/fixtures/review-60.json:/opt/board.json:ro" game \
  --game-import-day="$(date -u +%F)" --game-import-file=/opt/board.json
```

The one-off process keeps serving after import. In another terminal, check
`curl -fsS http://127.0.0.1:8088/api/v1/game/current`: its puzzle ID must match `review-60.json`.
On success, Ctrl+C the one-off process, wait for it to exit, then run:

```sh
docker compose -f deploy/local/compose.yml up -d game chat
```

An existing date or puzzle ID refuses import. This fixed fixture cannot serve another day in the
same database; [generate a distinct board](DEVELOPMENT.md#daily-boards). Use `logs game chat` for
errors and `stop` for shutdown with the same Compose file.

Game and chat share web's network namespace: recreate all three if web is recreated. Keep one game
writer and its writer-lock volume. Never scale it or share its database across hosts. The loopback
setup is not a public gateway. `/api/v1/chat/config` checks chat settings; health alone does not prove play.

## Existing local HTTPS game

[`deploy/local-game/compose.yml`](../deploy/local-game/compose.yml) is an overlay for an existing
TLS installation, not a fresh stack. It serves `https://jigsaw.localhost/` without Basic login and
publishes only `127.0.0.1:443`. Keep the existing certificate trust, databases, schedule and runtime images.

1. Stage a versioned web build containing `index.html`, `assets/` and unchanged `original-landscape.svg`.
   Precompress JS/CSS with `gzip -9c`, keeping originals; record file hashes.
2. Render `python3 deploy/local-game/gateway-template` to an operator-owned file. Set
   `WJ_LOCAL_GAME_WEB` and `WJ_LOCAL_GAME_TEMPLATE` to the absolute staged paths.
3. Inspect the combined configuration with this overlay **last** in the installation's existing
   Compose inputs. The base may still require `WJ_INVITES`, although this overlay does not mount it.
4. During approved maintenance, stop writers, record saved-state inventory and recreate gateway,
   game and chat together. Verify state again before readmission.

Check trusted TLS, no Basic challenge, Secure/HttpOnly/SameSite cookies, current board, Confirm/Undo,
saved allowance on reload, WSS and SSE. Wrong Host, internal identity and management routes stay closed.
Rollback removes the last overlay and restores the prior frontend/configuration with the same storage
and images. Keep both versions until verified. Do not initialize a new cluster to update the frontend.

## Packaged deployment and recovery

The [standalone packet guide](../deploy/public-beta/README.md) travels with exported releases and owns
operator settings, internal TLS, staged days, encrypted backup and isolated restore. Public exposure
still needs the [release prerequisites](PLAN.md#before-public-release). A source update does not restart
an installed game. Keep external admission closed during maintenance and verification.

## Windows staging connector

[`deploy/windows-tunnel`](../deploy/windows-tunnel) contains the WSL2/Docker Desktop connector.
The staging configuration is deny-only (`http_status:404`); a healthy connection does not publish the game.
Copy the reviewed directory into a durable, operator-owned Linux directory (0700) and run there:

```sh
./build "$PWD"
./connector config
./connector up
./install-broker
./connector status
```

Use Docker context `default`. Before updates, verify the pinned packages/images, vendor security
advisories and allowed edge addresses. Retain `image.id` and the matching build for rollback.
The broker uses DPAPI CurrentUser ciphertext at `%LOCALAPPDATA%\WorldJigsaw\Tunnel\staging-token.dpapi`.
Restrict that directory, ciphertext and matching `unlock.ps1` to the chosen user and SYSTEM. The broker
checks the helper bytes and pipes the secret into container tmpfs: never run the helper by itself,
trace it, log headers, or place the token in arguments/environment/plaintext files. Docker administrators
and the same Windows user are trusted; disk/pagefile/backup encryption is separate.

The user service restores credentials when tmpfs returns; it does not start WSL, Docker or the game.
Check its status with `systemctl --user status wj-windows-tunnel-broker.service`. Test Windows sign-in,
sleep/wake and cold boot on the target machine before claiming unattended availability.

The optional approved `worldjigsaw.com` origin uses verified HTTPS over `/run/wj-origin/gateway.sock`,
with no TCP origin port. Use a separate apex certificate (the localhost certificate is insufficient),
invite roster and protected installation. Its packet requires `WJ_BETA_INSTANCE=windows-tunnel`,
`WJ_BIND_IPV4=127.0.0.1`, `WJ_PUBLIC_HOST=worldjigsaw.com` and `WJ_TUNNEL_ORIGIN_CA`.
Create `wj-windows-invite-socket`; only the gateway writes it. In the connector copy, place the approved
public trust PEM at `trust/origin.pem`, its independently verified SHA-256 at `trust/origin.sha256`, and
allow UID 65532 to read the PEM. After mount approval, use `./connector --origin up` and
`./install-broker --origin`. Default staging mounts no application files.

`target.example.yml` is an offline example, not remote account policy. Before public admission, the
account owner verifies effective routes/DNS, final 404, no alternate/private routes, cache bypass and
authentic visitor-IP forwarding. Keep canonical Host/Origin, upstream TLS and database `verify-full`.
Verify invite challenge, cookies, artwork, WSS/SSE, current UTC board and restore readiness.

To close access, restore the remote 404-only rule and remove public associations; stop the game gateway
to end established streams. Then stop this connector without removing game data:

```sh
systemctl --user disable --now wj-windows-tunnel-broker.service
./connector down
```

For rollback, restore the previous durable scripts and retained image ID. Preserve encrypted credentials,
socket volume and backups; credential rotation/revocation belongs to the account owner.

## Revise an issued cut

This maintenance path changes an open grid-9 edition to Offset ribbon without resetting its saved
moves. Do not use it for ordinary board creation. Use matching generator/backend revisions and retain
the issued definitions, forward manifest and rollback manifest for each database.

Export this query with a read-only `psql -XqAt -v ON_ERROR_STOP=1` connection to `issued.json`:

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

Finish pending turns, close admission and stop the regular writer. Use its database credentials,
runtime role and exact writer-lock directory for the temporary writer:

```sh
java -jar /path/to/maintenance.jar --spring.flyway.enabled=false \
  --worldjigsaw.ribbon-revisions=/absolute/path/ribbon.json
```

It validates source checksum, stable fields, connectivity and current placements atomically; closed
boards are skipped. It appends definition/board versions without replacing memberships, moves or quota.
Restart the regular writer and verify the active checksum before reopening. Clients reconnect/reload.
Rollback uses `original-cut.json` through the same drained procedure; incompatible later placements
reject rollback atomically, so keep the compatible cut if rejected.
