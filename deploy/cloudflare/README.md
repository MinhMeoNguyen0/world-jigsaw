# worldjigsaw.com ingress

Use the existing [Windows/WSL connector](../windows-tunnel) and
[TLS deployment packet](../public-beta/README.md). The intended traffic path is:

```text
Browser → Cloudflare HTTPS → outbound cloudflared tunnel
        → TLS Unix socket → Nginx route allowlist
        → loopback HTTPS game/chat → private PostgreSQL

Operator → private Tailscale access → host administration
```

Cloudflare Tunnel needs no inbound origin ports. Keep the game writer on one host;
the connector is not another game writer. Tailscale is useful for private SSH and
maintenance. Do not put it in the public request path unless the origin and connector
must live on different hosts. Funnel currently supports only tailnet `*.ts.net` names
and has bandwidth limits, so it is not the direct custom-domain ingress for this site.
See [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/) and
[Tailscale Funnel limitations](https://tailscale.com/docs/features/tailscale-funnel).

## Review the account configuration

`staging-config.json` is the closed configuration. `origin-config.example.json` is
the proposed application route and matches `windows-tunnel/target.example.yml`.
These are review artifacts; creating them does not publish the game or change DNS.

The connector uses a remotely managed tunnel. Inspect the existing account, tunnel,
zone and DNS before making changes. The expected configuration is exactly one apex
hostname, verified origin TLS over the shared socket, disabled private-network routing,
and an unconditional final 404. Keep the socket volume accessible only to the gateway
and connector; mount no source tree, home directory, database volume or Docker socket
in the connector. The public trust bundle is not a private key.

Validate a saved configuration export with Python 3 (no dependencies or network calls):

```sh
python3 deploy/cloudflare/check_config.py < deploy/cloudflare/staging-config.json
python3 deploy/cloudflare/check_config.py --mode origin < deploy/cloudflare/origin-config.example.json
python3 -m unittest discover -s deploy/cloudflare -p 'test_*.py'
```

The checker accepts raw config, `{ "config": ... }`, or the successful JSON response
from `GET /accounts/{account_id}/cfd_tunnel/{tunnel_id}/configurations`. Run it against
the actual export before and after a routing change. It rejects unknown options, extra
hostnames, TCP origins, Host overrides, duplicate JSON keys and disabled TLS verification.
If Cloudflare adds default fields, inspect those and deliberately update the checker;
do not remove checks just to make an export pass. API schema:
[Tunnel configurations](https://developers.cloudflare.com/api/resources/zero_trust/subresources/tunnels/subresources/cloudflared/subresources/configurations/).

This check proves only the supplied ingress shape. Separately inspect:

- The apex DNS record points to this tunnel; no alternate public A/AAAA records or
  wildcard/private routes expose the host. Redirect `www` at the edge if desired.
- HTTPS is enforced. Keep `noTLSVerify: false` and the verified origin CA/name.
- Bypass edge cache for `/api/*` and HTML. Only successful fingerprinted JS/CSS assets
  are marked immutable by the gateway. Keep origin cache headers enabled; avoid a
  broad Cache Everything rule, script rewriting or interactive challenges on WSS/SSE.
- Preserve real visitor IPs to the socket gateway. Do not add arbitrary trusted IP
  ranges; trusting `CF-Connecting-IP` is limited to the protected Unix-socket transport.
- Keep the existing invite admission during beta validation. Public anonymous access
  is a separate release change; local-game overlays are for `jigsaw.localhost` only.

## Files, credentials and writable directories

Serve only the built web output through the gateway's explicit static allowlist.
Source, `.git`, `.env`, source maps, internal identity routes and management endpoints
are not public assets. Build/Git ignore rules exclude nested credentials, keys and backups;
ignore rules do not remove already tracked files or old history.

Keep operator directories outside the checkout at mode 0700 and assignment/credential
files at 0600, with only the specific read access required by their container UID.
Do not recursively chmod the checkout: scripts and public build inputs have different
needs. The checkout root can be 0700 on Linux to prevent access by other ordinary users.
Docker administrators and the owning OS account remain trusted.

The gateway and Java containers use read-only root filesystems with bounded temporary
directories. Only the writer lock volume, database data and gateway socket are persistent
writable surfaces required by this design. Preserve these volumes during maintenance.

This app still has secrets: tunnel token, database passwords, TLS private keys and
session cookies. Keep all of them out of browser bundles, Git, logs and command arguments.
The existing Windows connector uses DPAPI and a tmpfs token file. The Cloudflare MCP OAuth
login is a development credential; it is not the runtime tunnel token. Follow
[Cloudflare's token guidance](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/remote-tunnel-permissions/)
for rotation and revocation.

## Validate before routing traffic

Use the exact packaged revision, disposable database state and the socket overlay to
verify Nginx startup, origin TLS, secure cookies, two-client WSS motion, SSE, Confirm and
recovery. Probe forbidden paths with valid beta credentials so an authentication error
cannot mask an accidentally open route. Confirm no host ports expose game/chat/Postgres.
Then verify the same behavior through Cloudflare, including visitor-specific rate limits
and API cache bypass. Record p50/p95 preview ACK, peer update and durable Confirm timings
separately; an outbound tunnel does not itself guarantee lower latency.

Public launch still needs the existing [release requirements](../../docs/OPERATIONS.md#before-public-release),
especially retention/deletion, moderation, future boards, restore testing and monitoring.
To close ingress, restore the staging 404-only configuration, remove public associations,
and stop the gateway to end existing streams. Preserve database and writer-lock volumes.

## Codex setup

The requested [Cloudflare agent setup](https://developers.cloudflare.com/agent-setup/prompt.md)
installs skills globally and registers `https://mcp.cloudflare.com/mcp` with Codex OAuth.
Reload/restart Codex to load the newly registered MCP server. The optional beta `cf`
CLI is separate and is not needed for this connector or the offline policy checks.
