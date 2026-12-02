# Local full game

This overlay removes the browser login at `https://jigsaw.localhost/`. It keeps HTTPS,
the existing game and chat services, database protections, issued boards and saved state.
Only IPv4 loopback port 443 is published. The generated gateway accepts only
`jigsaw.localhost`; its API allowlist, Origin handling, internal TLS verification and
rate limits are inherited from the existing gateway. This is not a public deployment.

Stage the current web production build in a versioned operator directory. Include
`index.html`, `assets/`, and the unchanged `original-landscape.svg`. Precompress the
versioned JS/CSS files with `gzip -9c`, retaining their uncompressed originals.
Render the configuration with `python3 deploy/local-game/gateway-template` and record
the file hashes. Set `WJ_LOCAL_GAME_WEB` and `WJ_LOCAL_GAME_TEMPLATE` to these absolute
paths, then apply this directory's `compose.yml` **last** to the installation's existing
Compose inputs. Inspect the resolved configuration before making any service change.
The legacy environment may still contain an invite-roster path required by its base
Compose file; the local gateway does not mount or consult that roster.

Use the existing owner and approved maintenance procedure. Preserve its project and
service names, pinned runtime images, original data volume, writer-lock volume,
credentials, certificates and schedule. Do not use `down --volumes`, initialize another
cluster or replace historical artifacts. Gateway recreation also requires recreating
game/chat containers that share its network namespace; record that in the update plan.
Inventory durable state with the application writers stopped before and after the update,
then refresh the owner's identity and asset receipts only after verifying the new containers.

Acceptance: anonymous HTTPS shell/artwork/API reads return 200 without a Basic challenge;
the game session cookie remains Secure, HttpOnly and SameSite=Strict; current-day play,
Confirm/Cancel/Undo, saved allowance after reload, WSS and chat work; wrong Host, internal
identity and management routes remain inaccessible; only `127.0.0.1:443` is published.
Use disposable state for mutation, restart and rollover checks.

Rollback removes this last overlay and restores the prior owner/asset configuration with
the same runtime images and original storage. This restores the former browser gate and
frontend. Recheck the saved-state inventory and owner adoption. Keep the staged update
and previous files available until verification completes.
