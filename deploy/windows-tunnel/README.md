# Windows staging connector

This is the WSL2/Docker Desktop connector for the account-owned Windows staging tunnel. Its initial remote configuration consists of a single `http_status:404` rule. Firstmate owns the tunnel settings, credential issuance and DNS. The connector needs no Windows firewall exception, port publication, router forwarding or administrator service install.

## Prepare a durable local copy

Use the chosen Windows user's Ubuntu WSL session and the local Docker `default` context. Copy this directory from the approved revision into a dedicated Linux directory owned by the operator with mode 0700. Run commands from that durable copy. The amd64 build downloads Cloudflare's 2026.11.2 Debian package, checks both the package and extracted binary SHA-256, and saves the resulting Docker image ID in `image.id`. The package pin was checked against Cloudflare's signed Debian index, signer `CC94B39C77AE7342A68B89628A682D308D4E5E73`. The runtime base is digest-pinned, with Alpine-signed nftables, setpriv and CA packages. Retain the built image for rollback. Recheck current vendor security advisories, the package signing key, image/package pins and permitted edge addresses before updating. [Cloudflare package signing](https://pkg.cloudflare.com/) · [Required tunnel endpoints](https://developers.cloudflare.com/tunnel/configuration/)

```bash
./build "$PWD"
./connector config
```

Firstmate delivers the tunnel token encrypted under DPAPI CurrentUser at `%LOCALAPPDATA%\WorldJigsaw\Tunnel\staging-token.dpapi`. The directory and ciphertext file need protected access lists limited to this user and SYSTEM. Use the reviewed local copy of `unlock.ps1` beside that file, under the same restricted principals. The broker compares the helper's bytes before use. The Windows principal and its profile must be available. Keep PowerShell's normal execution policy. The helper's standard output must be an anonymous pipe directly into the designated Docker exec session. Run the broker through the entry points below. Never invoke the helper on its own, enable shell tracing or collect HTTP header/debug logs.

```bash
./connector up
./install-broker
./connector status
systemctl --user is-enabled wj-windows-tunnel-broker.service
systemctl --user is-active wj-windows-tunnel-broker.service
```

The executor selects the immutable image and exact container ID. Before unwrapping DPAPI it verifies the effective entrypoint, mounts, private project network, capabilities, environment and dropped daemon privileges. It streams directly to a mode-0600 file on a private 64 KiB container tmpfs. Only after PowerShell and the copy have succeeded does it publish the token file by atomic rename. No plaintext token is needed in argv, environment, Compose output, image layers, WSL disk files or Windows scheduled-task arguments. Docker administrators and processes running as the same trusted Windows user remain within the credential trust boundary. DPAPI protects this file at rest. The host's disk, pagefile, VHDs and backup encryption need separate verification.

The namespace firewall installs before the daemon starts. The daemon runs as UID/GID 65532 with an empty capability bounding set, no new privileges, a read-only root, a 96 MiB memory ceiling and no extra container swap. Its IP destinations are the two documented global IPv4 edge sets on UDP/TCP 7844 and Docker's embedded DNS resolver on port 53. The connector has its own bridge. A Docker health process checks `127.0.0.1:20241/ready` inside that namespace. The daemon UID cannot initiate an IP connection to this management port or any game service. Optional external port 443 features and private network routing are outside this profile. [Cloudflare health endpoint](https://developers.cloudflare.com/tunnel/guides/kubernetes/)

Docker's `unless-stopped` policy restores the connector when Docker restarts. A single enabled WSL user service waits for its credential tmpfs to reappear. The service does not start Docker, WSL, the game or unrelated units. For a scoped restart rehearsal use `./connector restart`, then watch `./connector status` and the broker's user journal until Docker reports healthy. Confirm the remote tunnel connections and the 404-only settings with Firstmate. Windows sign-in, Docker Desktop startup, WSL user-manager startup, sleep/wake and cold power-on need separate target evidence.

## Invite origin

The legacy invite uses verified HTTPS at `127.0.0.1:443` with SNI and Host `jigsaw.localhost`. The apex candidate uses HTTPS over `/run/wj-origin/gateway.sock` with **no TCP origin port**. Its public Host and TLS SNI are `worldjigsaw.com`, its allowed browser Origin is exactly `https://worldjigsaw.com`. The gateway checks the incoming Host itself. Same-origin GET/HEAD can omit Origin. Writes and WebSocket upgrades require it. The canonical Host and Origin reach game and chat unchanged, and their host-only session cookie is Secure, HttpOnly, SameSite=Strict and Path=/. The old self-signed certificate has only the localhost SAN. Provision a separate apex server certificate and key, public trust material, independently revocable invite roster, databases and internal TLS files in the approved candidate. Only the gateway gets the apex key and roster.

Package a revision that includes the encrypted internal beta transport. Use its normal `beta` launcher, with `WJ_PUBLIC_HOST=worldjigsaw.com`, `WJ_BIND_IPV4=127.0.0.1` `WJ_BETA_INSTANCE=windows-tunnel` and `WJ_TUNNEL_ORIGIN_CA` pointing to the approved public trust PEM in its protected operator configuration. The packager renders the socket variant from the reviewed Nginx template. The launcher applies the socket-only overlay to the ordinary, first-day, second-day, resume and restore paths. It clears all gateway port publications. The included Docker health check verifies TLS and the invite challenge on the socket. Preserve the internal CA, upstream name verification, game/chat Origin checks and DB verify-full settings from the encrypted packet. Restore instances with a different suffix use their own socket volume.

Coordinate release-local ownership and obtain the shared heavy slot before starting any game. For an approved isolated candidate, create the dedicated named volume `wj-windows-invite-socket` once, and place only the reviewed public trust PEM at `trust/origin.pem` inside the connector's durable directory. Record the independently approved PEM file SHA-256 as a single lowercase hexadecimal digest in `trust/origin.sha256`. Verify the deployed leaf and SNI using this trust anchor. Cloudflared adds this certificate to its standard trust roots. Grant UID 65532 read access to that PEM inside the container. Only the invite gateway writes the socket volume. Inspect every consumer of that volume. After separate origin-mount approval, `./connector --origin up` and `./install-broker --origin` select the two additional read-only mounts. The connector has no access to gateway keys, invite credentials, app networks, the Docker daemon or the private artwork preview. The default staging mode accepts zero application mounts.

`target.example.yml` is an **offline review artifact** for the exact hostname and final 404. Registering a remotely managed connector does not install a local ingress file as account policy. Firstmate must separately verify the remote effective rules, absence of private network routes, absence of alternate DNS/Workers/load balancer paths, cache bypass for the whole invite hostname, and visitor IP integrity at the edge. Never publish directly from the dashboard while rehearsing. [Cloudflare routing](https://developers.cloudflare.com/tunnel/concepts/routing/) · [Origin TLS parameters](https://developers.cloudflare.com/tunnel/reference/origin-parameters/)

The socket-only gateway accepts `CF-Connecting-IP` from its exclusive Unix peer for per-client limits. Keep Docker/host administrators trusted. Confirm Cloudflare supplies the authentic visitor address and no Worker or transform rewrites it before treating these as per-visitor limits. At Nginx the session-issue quotas are 6/minute per peer and 20/minute sitewide. Concurrent ceilings are 16 per peer and 72 across the site. Request, write and chat limits and bounded queues remain in the beta packet. Nginx strips visitor forwarding headers and Basic Authorization from upstream requests. Edge caching and edge rate rules are separate account controls.

## Health and rollback

Check the actual image ID, Docker health, start time, restart count, service state and the provider's tunnel status. While the account remains deny-only, a green connector establishes an edge connection only. On a locally isolated complete target verify TLS, invite challenge, original artwork hash, game and chat reads, cookie flags, WSS 101, SSE data and reconnect. Check available memory on both Windows and WSL. Confirm the selected board is current and operator restoration has been rehearsed before authorizing a public route.

To close admission, Firstmate restores the single 404 rule and removes any separately approved public association. To stop this connector on the PC, run:

```bash
systemctl --user disable --now wj-windows-tunnel-broker.service
./connector down
```

This removes the connector, its private bridge and the credential tmpfs. The separate app, socket volume, backups, unrelated workloads and DPAPI ciphertext remain available. Stop the invite gateway via its owner to terminate established application streams. Firstmate can revoke or rotate the scoped credential and check connector disconnection. For rollback restore the prior reviewed durable scripts and image-ID receipt, check its retention in Docker, then use the matching broker and start procedure. Retain only protected backup material under the release operator's plan.
