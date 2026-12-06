# Deployment packet

This standalone guide operates one game writer, a chat relay, PostgreSQL 18 with separate databases,
and an Nginx TLS gateway. Keep ingress closed until the exact installation is verified and public
release is approved. Retain packet revision, image IDs, operator files and storage for recovery.

## Prepare once

Export a reviewed commit into a new directory outside the checkout (uncommitted changes are excluded):

```bash
deploy/public-beta/package "$RELEASE_COMMIT" /srv/wj/releases/candidate
cd /srv/wj/releases/candidate
```

Requires Linux/amd64 Docker Engine, Compose v2 with `!override`, BuildKit, Bash, Python 3, Git,
GNU tar/coreutils, `flock`, OpenSSL 3.2+ (`pkcs12 -jdktrust`), `htpasswd`, `age` and `age-keygen`.
The launcher uses Docker context `default`; check TCP 443 and memory. Runtime limits total 1 GiB;
builds need extra memory and run sequentially. Packaging verifies original-landscape artwork hashes.

Keep certificate/key and invite roster in an operator-owned 0700 directory, key at 0600 and readable
by the gateway. Create a roster with `htpasswd -cB` only once; add entries with `htpasswd -B`.
Set `WJ_BETA_ENV` to an absolute operator-owned 0600 Bash assignment file containing:

| Required setting                                                                     | Value                                                                               |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `WJ_PUBLIC_HOST`                                                                     | Lowercase canonical DNS hostname, no port/trailing dot; matches certificate/browser |
| `WJ_BIND_IPV4`                                                                       | Approved IPv4 bind address                                                          |
| `WJ_TLS_CERT`, `WJ_TLS_KEY`, `WJ_INVITES`                                            | Absolute certificate, key and roster paths                                          |
| `WJ_INTERNAL_TLS_DIR`                                                                | Separate protected internal-TLS directory                                           |
| `WJ_ADMIN_PASSWORD`, `WJ_MIGRATION_PASSWORD`, `WJ_GAME_PASSWORD`, `WJ_CHAT_PASSWORD` | Four distinct outputs of `openssl rand -hex 32`                                     |

No secrets in Git, logs or tracing. Use `./beta config` for a quiet check, not rendered Compose output.
Roles initialize only on empty storage; rotate live passwords in PostgreSQL and the file together.
Docker administrators can inspect environments. Generate internal TLS outside the packet/build context:

```bash
./internal-tls /etc/wj-beta/tls-01
sudo chown 10001 /etc/wj-beta/tls-01/{game.key,chat.p12}
sudo chown 70 /etc/wj-beta/tls-01/db.key
```

Set `WJ_INTERNAL_TLS_DIR` to that 0700 directory; keys stay 0600. Recheck UIDs if images change.
Gateway verifies `game.internal`/`chat.internal`, chat verifies game HTTPS, and DB uses `db`, TLS/SCRAM
and `verify-full`. Internal certificates last 90 days; check with
`openssl x509 -in /etc/wj-beta/tls-01/game.crt -noout -enddate`. Before expiry or after exposure,
create a new directory, close ingress, stop, update the setting and resume all four services.
Verify TLS on game/chat/DB before reopening; do not disable verification or change host trust.

## Start and supply days

With `WJ_BETA_ENV` set and ingress closed, initialize a **new** installation:

```bash
set -e
./beta config
./beta fresh
./beta build
read -r -p 'Opening date (YYYY-MM-DD UTC): ' BOARD_DAY
./beta config-day "$BOARD_DAY"
./beta first-day "$BOARD_DAY"
./beta ps
./beta verify "$BOARD_DAY"
```

`first-day` imports pinned tray/surround boards for opening/next day. Always pass the original opening
date to `verify`; after interruption, retry `first-day` with that date. Verified boards/moves persist,
conflicts refuse; inspect partial DB initialization. Normal lifecycle: `./beta resume` / `./beta stop`.
For later dates, set absolute `WJ_SCHEDULE_DIR` and resume. Atomically publish complete original-landscape
`YYYY-MM-DD.json` files with distinct IDs, readable by UID 10001. Its mount is read-only; the writer
checks today/tomorrow each minute without replacing days. Missing content at midnight makes play unavailable.

Before admission, check trusted TLS/Host, invites, Secure/HttpOnly/SameSite cookies, board/artwork,
Confirm/reload, WSS/SSE and reconnect. Internal identity, health and private-art paths remain closed.
Verify capacity, moderation/privacy, renewal and restore readiness; bounded queues/rates are not capacity
proof. Removing Basic login opens anonymous access. Roster revocation affects new requests; stop gateway
to end streams. After replacing external TLS or roster, `./beta reload-edge` recreates gateway/game/chat.

## Encrypted backup and isolated restore

Approve the recovery destination and independently verify the custodian's native age X25519 recipient.
The custodian creates/keeps the private identity on the recovery system:

```bash
umask 077
age-keygen -o /secure/recovery/wj.identity
age-keygen -y /secure/recovery/wj.identity
```

Set `WJ_BACKUP_DIR` and `WJ_BACKUP_RECIPIENT` in the operator file. The destination must be mounted,
private and support hard links. Close ingress and finish/discard drafts:

```bash
./beta backup /approved/recovery/wj-before-change.tar.gz.age
./beta resume
```

Backup stops writers/DB, hashes the recovery inventory and streams a cold archive into new 0600
ciphertext without overwriting backups. It contains DBs, role verifiers and sessions; separately retain
credentials, roster, TLS, packet and images. Local volumes/disk encryption are not independent custody.

Restore to protected storage in a **fresh named instance**, with matching PostgreSQL image/platform,
packet, images and operator files. Verify provenance with the custodian: anyone with the public
recipient can encrypt an archive. `TMPDIR` needs protected space for a ciphertext copy.

```bash
export WJ_BETA_INSTANCE=restore-01
./beta restore /approved/recovery/wj-before-change.tar.gz.age /secure/recovery/wj.identity
./beta resume
./beta ps
./beta verify-restore
```

Keep admission and scheduled imports closed until inventory/game/chat checks pass. Interrupted restores
retain volumes for inspection; retry in a fresh instance. Restored volumes contain plaintext.
**Before public exposure, anonymize all restored names and linked activity and verify anonymous
rebuild/replay. This policy is not implemented by the launcher.**
Rollback uses prior packet/images and a pre-change backup in another fresh suffix; keep the failed
instance stopped with volumes retained. Supply new boards if dates expired, keep the chosen suffix
for subsequent commands and never remove a live writer lock.

For disposable rehearsal, run `deploy/public-beta/tests/rehearse /absolute/staged/packet` from the
matching repository after building images. It needs Node with TypeScript support and Python
`websocket-client`; tests isolated WSS/SSE, scheduling and encrypted restore; removes only test projects.
A rehearsal is not public-launch or off-PC recovery evidence.
