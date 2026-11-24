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

Use Bash, Python 3, Git, GNU tar/coreutils, util-linux flock, OpenSSL 3.2+ (with `pkcs12 -jdktrust`), age and age-keygen, htpasswd, and Linux/amd64 Docker Engine with Compose v2 or later and BuildKit. The launcher selects Docker context `default`. Confirm the engine, free TCP 443 on the chosen IP and available memory. The four runtime memory ceilings total 1 GiB, with zero additional container swap. Image builds need separate headroom. On a shared host obtain a build/start slot and build sequentially.

Keep external TCP 443 closed until the board and admission checks pass. Supply a certificate chain and private key for the canonical host through the operator's certificate process. Provide one htpasswd entry per invite. Use `htpasswd -cB /etc/wj-beta/invites first-player` for a **new** file, then `htpasswd -B /etc/wj-beta/invites next-player` to add someone. The Nginx worker needs read access to the mounted roster (e.g. 0644 inside an operator-owned 0700 directory). Only the gateway receives the roster and external TLS material. Its root master can read a 0600 key.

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
    echo 'WJ_INTERNAL_TLS_DIR=/etc/wj-beta/tls-01'
    for role in ADMIN MIGRATION GAME CHAT; do
      printf 'WJ_%s_PASSWORD=' "$role"
      openssl rand -hex 32
    done
  } > "$WJ_BETA_ENV"
)
```

Keep this trusted Bash assignment file at mode 0600. PostgreSQL initializes roles only on an empty volume. Flyway uses a schema migration login. The game uses a separate DML login, and chat can initialize tables in its own database. The app logins lack superuser, database creation and role administration privileges. Docker administrators can read container environments. Use the launcher's quiet config check with real credentials. Rotate passwords in PostgreSQL and the file together.

## Provision internal TLS

In an operator-owned mode 0700 directory on a protected Linux filesystem, run the packet helper. Keep these files outside the packet and its build context. Use a separate directory for each installation. For the supplied Linux/amd64 images the Java processes run as UID 10001 and Alpine PostgreSQL runs as UID 70. Docker Compose file-backed secrets use the source files' ownership and mode. Verify those IDs if you change the images.

```bash
./internal-tls /etc/wj-beta/tls-01
sudo chown 10001 /etc/wj-beta/tls-01/{game.key,chat.p12}
sudo chown 70 /etc/wj-beta/tls-01/db.key
```

Each listener receives only its own mode 0600 key. The helper issues three 90-day server certificates using a dedicated private CA, then removes the temporary issuer material. The gateway verifies `game.internal` and `chat.internal` over HTTPS on their loopback sockets. Chat uses Java HTTPS with the dedicated trust store to verify the game's IP SAN `127.0.0.1`. It sends only the session cookie to that endpoint. HTTP Host and browser Origin are checked separately. The PostgreSQL SAN is `db`. Game, Flyway and chat use pgJDBC `verify-full` with the mounted CA. The HBA file permits TLS with SCRAM only for the three named application/DB role pairs. Operator and image initialization commands use the DB container's private Unix socket.

Monitor expiry with `openssl x509 -in /etc/wj-beta/tls-01/game.crt -noout -enddate`. Before expiry or after suspected key exposure, provision a new directory and prepare the new owner settings. Close ingress, stop the instance, replace `WJ_INTERNAL_TLS_DIR` in its operator file and resume all four services together. Verify app health, a game session, chat, and DB TLS before readmission. The helper and packet do not modify host trust. See the [pgJDBC verification modes](https://jdbc.postgresql.org/documentation/ssl/), [PostgreSQL server file permissions](https://www.postgresql.org/docs/18/ssl-tcp.html) and [Nginx upstream TLS options](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_ssl_verify).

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

To continue beyond the initial fixtures, set `WJ_SCHEDULE_DIR` to an absolute operator-controlled board directory and run `./beta resume`. Resume and edge reload mount it read-only for the writer. Stage reviewed original-landscape files named `YYYY-MM-DD.json` with distinct puzzle IDs for today and tomorrow in UTC. Give UID 10001 read access and publish each complete file by atomic rename. The writer checks every minute and preserves dates already in the database. The operator supplies subsequent dates before midnight. Without further scheduled input the final board closes at midnight UTC. The strict two-fixture bootstrap runs independently of this optional mount.

## Admission and release checks

Get security and scope sign-off on the combined images, artwork rights, public date, host resources, operator coverage and invite list. Before opening ingress, verify the trusted certificate and Host, an unauthenticated invite challenge, and access with a roster entry. Check the game cookie is Secure, HttpOnly and SameSite=Strict, the same-origin WebSocket upgrades, and chat SSE delivers without buffering. Verify the internal identity lookup, actuator and private art paths are unreachable from the gateway. Runtime checks and measured capacity are outstanding.

Only browser headers needed for session, game, WS and chat reach loopback upstreams. Forwarding headers and the invite Authorization header end at Nginx. Chat resolves sessions on the internal game identity route. Public mode must accept the preserved Host/Origin, set Secure cookies across the loopback hop and support local health probes. The edge caps session requests at 6/min/IP and 20/min/site, game writes at 4/s/IP and chat posts at 1/s/IP, with small bursts. Requests share site and per-IP concurrency and rate ceilings. HTTP bodies are capped at 64 KiB. After upgrade the game enforces a 64 KiB WS message limit and 120 incoming messages/s/peer. Chat accepts 16 subscribers. Shared NAT addresses share edge quotas.

Removing the invite challenge admits anyone to anonymous session issuance, game writes and chat. Review abuse response, moderation, retention, capacity and quota behavior before approving open access. Invite revocation takes effect on subsequent requests. Stop the beta to end established streams. After replacing certificate or roster files, use `./beta reload-edge` during a maintenance window to recreate the gateway and both apps sharing its network namespace. Keep the internal identity and management routes private in either admission mode.

## Backup, restore and rollback

The cold archive includes both databases, role verifiers and session records. Before a live export, obtain separate authorization for the recovery destination, its access controls and the custodian's native age X25519 public recipient. Verify the recipient through an independent channel. On the **recovery system**, the custodian can run the commands below. Keep the identity in protected independent custody and give only the public recipient to the backup operator.

```bash
umask 077
age-keygen -o /secure/recovery/wj.identity
age-keygen -y /secure/recovery/wj.identity
```

Set `WJ_BACKUP_DIR` to the absolute approved recovery directory and `WJ_BACKUP_RECIPIENT` to that public recipient in the mode 0600 operator file. Verify the destination is mounted and accessible before each export. It must support private files and hard links. Close ingress, ask players to finish or discard drafts, then run the command below. It stops the writers, computes a SHA-256 digest of the recovery inventory on the private database socket, stops the cluster and streams the compressed archive directly into age. A successful run publishes a new mode 0600 ciphertext file without overwriting another backup. Preserve pre-existing plaintext backups and volumes under their existing access restrictions pending the owner's retention decision.

```bash
./beta backup /approved/recovery/wj-before-change.tar.gz.age
./beta resume
```

Recover on an approved isolated system with protected volume storage, the matching PostgreSQL image digest/platform, release packet, images, credentials and a fresh named instance. Keep the operator settings, roster and TLS material under separate protected custody. They are outside the DB archive. Verify the archive's provenance with the custodian. Anyone with the public recipient can create a new archive for it. The launcher verifies age integrity and checks the PG18 archive before extracting into a fresh volume. It starts only PostgreSQL and compares its inventory digest with the one inside the encrypted backup. The digest covers UTC dates, board and definition versions, player and command rows, and chat settings. It excludes the writer token that changes at every startup. Point `TMPDIR` to protected space sufficient for a copy of the ciphertext. If a restore is interrupted, reserve its volume for inspection and retry in another fresh instance.

```bash
export WJ_BETA_INSTANCE=restore-01
./beta restore /approved/recovery/wj-before-change.tar.gz.age /secure/recovery/wj.identity
./beta resume
./beta ps
./beta verify-restore
```

Compare immediately after resuming, while admission and new board imports are still held. The inventory covers rolling dates. The strict `./beta verify "$BOARD_DAY"` command checks only the initial two-fixture schedule. Confirm ordinary game and chat access, the saved board and player quota on the restored instance. Keep the failed installation stopped and retain its volumes. Database files become plaintext inside restored volumes. Windows/WSL/Docker disk encryption, independent custody and an actual off-PC restore require operator evidence. Chat bodies and in-flight drafts are ephemeral.

For rollback, stop the failing instance with its own packet and suffix, then use the previous packet, its retained images and its pre-change backup in a fresh suffix as above. Keep ingress closed until the restored state and date are verified. If both dates have passed, schedule a new board before reopening. Retain the selected suffix for subsequent commands. A planned shutdown is `./beta stop`.

## Disposable transport and recovery rehearsal

With local candidate images built by `./beta build`, run `deploy/public-beta/tests/rehearse /absolute/staged/packet` from the corresponding checkout. The script needs node with TypeScript support, Python's websocket-client package, htpasswd, age, and Compose with `!override` support. It creates distinct source and restore projects, uses new credentials and loopback-only ephemeral ports, and removes the test projects at exit. It imports two historical fixtures, schedules the next two generated boards, confirms one move through WSS and checks chat delivery through SSE. It rejects a wrong recovery identity and a truncated backup before comparing the normal restored session, board, quota and chat access.
