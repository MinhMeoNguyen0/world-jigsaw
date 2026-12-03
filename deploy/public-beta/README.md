# Deployment packet

This guide is copied into each release packet. It operates one game writer, a chat relay,
one PostgreSQL 18 cluster with separate databases, and an Nginx TLS gateway. Public release
requires separate approval; keep ingress closed until the exact installation is verified.

## Prepare once

From the repository, export the reviewed commit into a new directory outside the checkout:

```bash
deploy/public-beta/package "$RELEASE_COMMIT" /srv/wj/releases/candidate
cd /srv/wj/releases/candidate
```

Requires Linux/amd64 Docker Engine, Compose v2 with `!override` support, BuildKit, Bash, Python 3,
Git, GNU tar/coreutils, `flock`, OpenSSL 3.2+ (`pkcs12 -jdktrust`), `htpasswd`, `age` and `age-keygen`.
The launcher uses Docker context `default`. Check TCP 443 and memory headroom; build sequentially
on small hosts. Retain the packet, revision and image IDs for rollback. Runtime memory limits total 1 GiB;
builds need extra memory. Artwork is the bundled original landscape; packaging verifies its hashes.

Supply a certificate/key for the canonical hostname and an invite file (`htpasswd -cB` only when new;
use `htpasswd -B` to add another entry). The gateway needs to read the roster and key. Keep them in
an operator-owned 0700 directory; protect the key at 0600. Create a trusted Bash assignment file,
owned by the operator at mode 0600, and set `WJ_BETA_ENV` to its absolute path:

| Required setting                                                                     | Value                                                                                               |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `WJ_PUBLIC_HOST`                                                                     | Lowercase canonical DNS hostname, without port/trailing dot; must match certificate and browser URL |
| `WJ_BIND_IPV4`                                                                       | Approved IPv4 bind address; keep admission closed                                                   |
| `WJ_TLS_CERT`, `WJ_TLS_KEY`, `WJ_INVITES`                                            | Absolute certificate, key and roster paths                                                          |
| `WJ_INTERNAL_TLS_DIR`                                                                | Separate protected directory for internal TLS                                                       |
| `WJ_ADMIN_PASSWORD`, `WJ_MIGRATION_PASSWORD`, `WJ_GAME_PASSWORD`, `WJ_CHAT_PASSWORD` | Four distinct values, each generated with `openssl rand -hex 32`                                    |

Do not put secrets in Git, logs or shell tracing. Database roles initialize only on an empty volume;
rotate live passwords in PostgreSQL and the file together. Docker administrators can inspect environments.
Use `./beta config` for a quiet configuration check, not raw rendered Compose output with credentials.

Generate internal TLS outside the packet/build context, in an operator-owned 0700 location:

```bash
./internal-tls /etc/wj-beta/tls-01
sudo chown 10001 /etc/wj-beta/tls-01/{game.key,chat.p12}
sudo chown 70 /etc/wj-beta/tls-01/db.key
```

Set `WJ_INTERNAL_TLS_DIR` to that location. These UIDs match the supplied images; recheck if images change.
Keep keys at 0600. Gateway verifies `game.internal`/`chat.internal`; chat verifies game HTTPS;
PostgreSQL uses `db` with `verify-full`, TLS and SCRAM. Do not disable these checks.
Internal certificates last 90 days. Check expiry (`openssl x509 -in /etc/wj-beta/tls-01/game.crt -noout -enddate`).
Before expiry or after exposure, provision a new directory, close ingress, stop the instance, update
the setting and resume all four services. Verify game/chat/DB TLS before reopening. Host trust is unchanged.

## Start and supply days

Set `WJ_BETA_ENV` in the shell. For a new installation, with ingress still closed:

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

`first-day` imports the pinned tray board for the opening date and surround board for the next date.
Always pass the original opening date to `verify`. After interruption, repeat `first-day` with that
date: verified boards/moves are preserved, conflicts refuse. Inspect partial database initialization.
Use `./beta resume` for normal starts and `./beta stop` for planned shutdowns.

For later dates, set `WJ_SCHEDULE_DIR` to an absolute operator-controlled directory and run `resume`.
Publish complete original-landscape `YYYY-MM-DD.json` boards with distinct IDs by atomic rename;
UID 10001 needs read access. The mount is read-only. The writer checks today/tomorrow each minute,
preserving existing days. Supply future boards before midnight or the game becomes unavailable.

Before admission, verify trusted TLS/Host, invite challenge, Secure/HttpOnly/SameSite cookies,
current board/artwork, Confirm and reload, WSS, SSE and reconnect. Internal identity, health and
private-art paths stay inaccessible. Confirm capacity, moderation/privacy, renewal and restore readiness.
The packet has bounded rates/queues; they are not proof of safe public capacity. Removing Basic login
opens anonymous game/chat access. Roster revocation affects new requests; stop the gateway to end streams.
After replacing the external certificate or roster, `./beta reload-edge` recreates gateway and both apps.

## Encrypted backup and isolated restore

Approve the recovery destination and verify the custodian's native age X25519 public recipient through
an independent channel. The custodian creates and keeps the private identity on the recovery system:

```bash
umask 077
age-keygen -o /secure/recovery/wj.identity
age-keygen -y /secure/recovery/wj.identity
```

Set `WJ_BACKUP_DIR` and `WJ_BACKUP_RECIPIENT` in the operator file. The destination must be mounted,
private and support hard links. Close ingress and finish/discard drafts before export:

```bash
./beta backup /approved/recovery/wj-before-change.tar.gz.age
./beta resume
```

Backup stops writers and PostgreSQL, hashes the recovery inventory and streams the cold archive into
age. It publishes new 0600 ciphertext without overwriting backups. The archive contains databases,
role verifiers and sessions; credentials, roster, TLS files, packet and images need separate custody.
Local volumes and disk encryption alone do not establish an independent backup.

Restore only to protected storage in a fresh named instance, with the matching PostgreSQL image/platform,
packet, images and operator files. Verify archive provenance with the custodian: anyone holding the
public recipient can encrypt an archive. `TMPDIR` needs protected space for a ciphertext copy.

```bash
export WJ_BETA_INSTANCE=restore-01
./beta restore /approved/recovery/wj-before-change.tar.gz.age /secure/recovery/wj.identity
./beta resume
./beta ps
./beta verify-restore
```

Keep admission and new scheduled imports closed until the inventory comparison and game/chat checks
pass. An interrupted restore keeps its volume for inspection; retry in a fresh instance. Restored
volumes contain plaintext. Before public exposure, apply and verify the approved restored-attribution
anonymization policy; that implementation remains separate work, not a capability of this launcher.

Rollback uses the prior packet/images and pre-change backup in another fresh suffix. Keep the failed
installation stopped with its volumes retained. If scheduled dates expired, supply a new board before
reopening. Keep the selected suffix for every subsequent command. Never remove a live writer lock.

For a disposable rehearsal, run `deploy/public-beta/tests/rehearse /absolute/staged/packet` from the
matching repository after building images. It additionally needs Node with TypeScript support and
Python `websocket-client`. It tests isolated WSS/SSE, scheduled imports and encrypted restore, then
removes only its test projects. It is not public launch or off-PC recovery evidence.
