# Single-host invite beta

This packet runs one game writer, the chat relay, one PostgreSQL 18 cluster with separate game and chat databases, and an Nginx TLS gateway. Only the gateway publishes a port, on the selected IPv4 address at TCP 443. The private preview keeps its own project, ports and volumes.

## Stage the release

From the repository root, stage a reviewed commit containing **both** the public-origin application change and this packaging change. The operator picks the date and hostname. The initial content candidate is the project's original landscape, in two 60-piece layouts with distinct puzzle IDs.

```bash
deploy/public-beta/package "$RELEASE_COMMIT" /srv/wj/releases/candidate
cd /srv/wj/releases/candidate
```

The new directory contains the revision, operator files and an allowlisted build context extracted from that commit. The packager checks hashes of the sole artwork, `original-landscape.svg`, and both board files, `review-60.json` and `surround-60.json`. Keep the resulting image IDs, source revision and packet for rollback. The application base image tags and system package repositories can change between builds. Artwork provenance is recorded in the repository's `packages/generator/fixtures/README.md`.

## Prepare the host

Use Bash, Python 3, Git, GNU tar/coreutils, OpenSSL, htpasswd, and Linux/amd64 Docker Engine with Compose v2 or later and BuildKit. The launcher selects Docker context `default`. Confirm the engine, free TCP 443 on the chosen IP and available memory. The four runtime memory ceilings total 1 GiB, with zero additional container swap. Image builds need separate headroom. On a shared host obtain a build/start slot and build sequentially.

Keep external TCP 443 closed until the board and admission checks pass. Supply a certificate chain and private key for the canonical host through the operator's certificate process. Provide one htpasswd entry per invite. Use `htpasswd -cB /etc/wj-beta/invites first-player` for a **new** file, then `htpasswd -B /etc/wj-beta/invites next-player` to add someone. The Nginx worker needs read access to the mounted roster (e.g. 0644 inside an operator-owned 0700 directory). Only the gateway receives the roster and TLS material. Its root master can read a 0600 key.

Create the private operator file once. Replace the reserved hostname, documentation IP and absolute paths below. Use the **same DNS name**, without a port or trailing dot, in the certificate, DNS record, browser URL and `WJ_PUBLIC_HOST`. Compose derives the exact `WJ_PUBLIC_ORIGIN=https://<host>` for both apps. Direct TLS termination at the gateway preserves the client IP for rate limits.

```bash
export WJ_BETA_ENV=/etc/wj-beta/operator.env
( set -euC; umask 077
  {
    echo 'WJ_PUBLIC_HOST=beta.example.invalid'
    echo 'WJ_BIND_IPV4=192.0.2.10'
    echo 'WJ_TLS_CERT=/etc/wj-beta/fullchain.pem'
    echo 'WJ_TLS_KEY=/etc/wj-beta/key.pem'
    echo 'WJ_INVITES=/etc/wj-beta/invites'
    for role in ADMIN MIGRATION GAME CHAT; do
      printf 'WJ_%s_PASSWORD=' "$role"
      openssl rand -hex 32
    done
  } > "$WJ_BETA_ENV"
)
```

Keep this trusted Bash assignment file at mode 0600. PostgreSQL initializes roles only on an empty volume. Flyway uses a schema migration login. The game uses a separate DML login, and chat can initialize tables in its own database. The app logins lack superuser, database creation and role administration privileges. Docker administrators can read container environments. Use the launcher's quiet config check with real credentials. Rotate passwords in PostgreSQL and the file together.

## Prepare both UTC boards

With the release slot and admission still closed, run the following from the staged packet. Use `fresh` on a new installation. Choose the opening UTC date. The next date is derived from it and can be imported before opening day.

```bash
set -e
./beta config
./beta fresh
./beta build
read -r -p 'Approved board date (YYYY-MM-DD UTC): ' BOARD_DAY
./beta config-day "$BOARD_DAY"
./beta first-day "$BOARD_DAY"
./beta ps
```

`first-day` imports the tray layout for the selected date and the surround layout for the following UTC date. One writer imports each missing board in sequence, then resumes ordinary startup. The launcher checks the dates, puzzle IDs, original definition checksums, artwork, piece counts and midnight close times directly in PostgreSQL. On either scheduled day it also checks the current-board response. Repeat `./beta verify "$BOARD_DAY"` before sending invitations and after rollover. Always supply the original opening date.

After interruption, keep ingress closed and repeat `./beta first-day "$BOARD_DAY"`. The launcher skips verified boards, preserves confirmed moves and stops if it finds a conflicting board or an incomplete record. Partial database initialization requires operator inspection before retry. Use `./beta resume` for ordinary starts.

After the second board closes there is no current board. Further dates in this database require new reviewed generator inputs, distinct puzzle IDs and an updated import schedule. Each fixture ID is unique across dates. The staged files and offline renders establish the schedule inputs. Live import, rollover and client reconnection require an authorized rehearsal.

## Admission and release checks

Get security and scope sign-off on the combined images, artwork rights, public date, host resources, operator coverage and invite list. Before opening ingress, verify the trusted certificate and Host, an unauthenticated invite challenge, and access with a roster entry. Check the game cookie is Secure, HttpOnly and SameSite=Strict, the same-origin WebSocket upgrades, and chat SSE delivers without buffering. Verify the internal identity lookup, actuator and private art paths are unreachable from the gateway. Runtime checks and measured capacity are outstanding.

Only browser headers needed for session, game, WS and chat reach loopback upstreams. Forwarding headers and the invite Authorization header end at Nginx. Chat resolves sessions on the internal game identity route. Public mode must accept the preserved Host/Origin, set Secure cookies across the loopback hop and support local health probes. The edge caps session requests at 6/min/IP and 20/min/site, game writes at 4/s/IP and chat posts at 1/s/IP, with small bursts. Requests share site and per-IP concurrency and rate ceilings. HTTP bodies are capped at 64 KiB. After upgrade the game enforces a 64 KiB WS message limit and 120 incoming messages/s/peer. Chat accepts 16 subscribers. Shared NAT addresses share edge quotas.

Removing the invite challenge admits anyone to anonymous session issuance, game writes and chat. Review abuse response, moderation, retention, capacity and quota behavior before approving open access. Invite revocation takes effect on subsequent requests. Stop the beta to end established streams. After replacing certificate or roster files, use `./beta reload-edge` during a maintenance window to recreate the gateway and both apps sharing its network namespace. Keep the internal identity and management routes private in either admission mode.

## Backup, restore and rollback

Ask players to finish or discard drafts, close ingress and take a cold backup before changing the release. Keep the operator file, packet and exact images in protected storage alongside TLS and invite material. The archive contains both public databases, role hashes and session records. Encrypt and restrict off-host copies. Chat bodies and in-flight drafts are ephemeral. The writer takes new file and database locks on restart.

```bash
./beta backup /secure/backups/wj-before-change.tar.gz
# The beta stays stopped. To continue the same release:
./beta resume
```

Restore a trusted archive on the same PostgreSQL major, image digest and platform. Use the **matching release, images and credentials** and a new beta project suffix with empty storage. Keep the failed installation stopped and its volumes available.

```bash
export WJ_BETA_INSTANCE=restore-01
./beta fresh
./beta restore /secure/backups/wj-before-change.tar.gz
./beta resume
./beta ps
# Supply the original opening date to check both saved boards:
./beta verify "$BOARD_DAY"
```

For rollback, stop the failing instance with its own packet and suffix, then use the previous packet, its retained images and its pre-change backup in a fresh suffix as above. Keep ingress closed until the restored state and date are verified. If both dates have passed, schedule a new board before reopening. Retain the selected suffix for subsequent commands. A planned shutdown is `./beta stop`.
