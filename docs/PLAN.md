# World Jigsaw — product decisions and engineering plan

**Version:** 3.3 · 2026-12-02

**Status:** Local game implemented; public release and the roadmap below remain unfinished.
The installed game is intentionally stopped. Consolidating source does not authorize starting it,
changing saved data, opening public routing or deploying a new build.

One shared daily puzzle, one UTC deadline, and five moves per recognized anonymous player.
The repository owner runs this portfolio and hobby project. Assume no paid services.

## Changelog and authority

- **3.3:** Reconciles the approved 3.2 decisions with the implemented multiplayer game, original
  landscape, login-free local HTTPS, staged UTC boards, current camera and controls, and Confirm
  semantics. Adds the approved requirement to anonymize all restored player attribution before
  public exposure. The game remains stopped until restoration is requested.
- **3.2:** Approved local deployment, 60-piece default and 80-piece maximum, shared loose pieces,
  faint reference, short filtered popup chat, puzzle records rather than player rankings, English,
  MIT, 30-day attribution expiry, and prerequisites before any public beta.
- **3.1:** Reviewed lifecycle, protocol, identity, geometry, operations and delivery gaps.

The earlier blueprints mixed proposed schemas and protocols with requirements. The implemented
[shared contract](../packages/contracts/README.md), [turn wire reference](../services/backend/TURN-WIRE.md),
[geometry rules](../services/backend/LOCAL-GEOMETRY.md), migrations and tests define the current
integration. This plan does not replace them with the earlier `group.drop`, immediate-commit,
integer group-ID or alternative database proposals. Future items below are requirements or
proposals, not claims that endpoints, UI, cleanup jobs or distribution already exist.

## Current product and invariants

### Access, artwork and presentation

The full local game uses `https://jigsaw.localhost/` without a browser login prompt. Its gateway
binds to loopback, while game, chat and database remain private. The
[local-game guide](../deploy/local-game/README.md) preserves the existing operator configuration,
TLS trust and saved data. The separate development workflows in the [README](../README.md) use
independent data. They are not an instruction to replace or restart the installed game.

Keep the original landscape and the existing shared layouts, versioned cut geometry, docked
move controls, opening camera, Fit, pan, zoom and reference controls. Loose pieces occupy the
shared outer workspace; there is no private bag. The initial layout belongs to the definition,
so every client sees the same pieces. The faint reference helps play. Current interaction and
collision rules take precedence over the old proposal to permanently anchor every correctly
placed piece or forbid every loose placement over the frame.

Use 60 pieces by default and at most 80. A visible countdown ends at the next UTC midnight.
The approved completion presentation is **Finished**, with an invitation to return for the next
day. Completion, read-only enforcement and real-device accessibility still need their own
acceptance evidence; this consolidation makes no new implementation claim for them.

English is the launch language. Keep interface copy in translation files. The software uses
[MIT](../LICENSE), subject to a later launch review. Artwork has its own rights and is not
relicensed by the software license. The former ten-photo/private-art schedule and standalone
mock do not replace the current original-landscape game.

### Five moves, previews, Undo and Confirm

Five moves apply per recognized identity and daily puzzle, shared across tabs. They are not
five per physical human and are not a rolling 24-hour allowance. Unused moves do not carry to
tomorrow. Deleting browser storage can create a new identity; do not promise human uniqueness.

The server computes charges from the canonical board and acknowledged draft history:

| Action                                                                                    | Effect                                                                              |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Look, pan, zoom, chat, invalid drop, no-effect movement                                   | No move charge                                                                      |
| Sort a loose piece outside the play surface                                               | Uncharged provisional sort                                                          |
| Bring an eligible piece into the surface, or move/rotate an eligible saved piece or group | One provisional action charge                                                       |
| Adjust that same pending action                                                           | No additional charge                                                                |
| Join separately counted actions                                                           | Preserve their independent charges; joining does not erase them                     |
| Undo                                                                                      | Remove a selected pending action and reconcile surviving components                 |
| Cancel                                                                                    | Clear the unadmitted draft and reveal the latest saved board                        |
| Confirm                                                                                   | Atomically save the accepted batch, quota, board version, event and command outcome |

Moving an existing connected group is one action regardless of its piece count. The precise
sort promotion/demotion, join, eligibility and no-effect rules are in the shared contract.
Five pending actions may still be adjusted; further charged actions must be refused. Unused
committed allowance remains usable later that UTC day. There is no early-finish forfeiture or
cosmetic-only Confirm flow.

Temporary previews never become saved state merely because they are rendered, sent or
acknowledged. A successful Confirm receipt establishes durability. An absent response is
unknown: retain and retry the identical command ID and payload, or query its outcome. Do not
allocate a new command ID to repeat an uncertain save. An admitted Confirm survives disconnect
and cannot be undone by a late Cancel. Rejection must not partially change board, quota or event
version. Preserve the current writer fencing, command journal and retry semantics.

### Daily content and rollover

The UTC day has at most one available board. If no board exists for today, show temporary
unavailability rather than yesterday's game or an invented fallback. Never silently replace
an already issued board, change its artwork, reset its allowance or regenerate its geometry.

The active writer can import reviewed files from an optional read-only schedule directory.
The [operator guide](../deploy/public-beta/README.md) defines atomic staging, names, validation
and existing-day preservation. Operators stage subsequent original-landscape boards before the
current schedule ends. The older default-on in-process Node generator and private-photo cycling
are superseded by this path; a missing staged day remains unavailable.

Confirm admission takes the board lock before sampling the authoritative UTC clock. A save
admitted strictly before close may finish afterward. An unadmitted preview clears at rollover;
a new admission at or after close is rejected without charge. The next puzzle has fresh quota.
Old command outcomes remain queryable against the old puzzle. A client's clock cannot grant
moves or extend the day.

### Connection recovery and data contract

Editing requires the atomic versioned subscription handoff: snapshot, allowance, own turn,
draft revision, sequence and previews must agree. Ignore stale socket callbacks and generations;
resynchronize on gaps or incompatible state. Tentative retained previews during reconnect or
Undo are display aids, never authority for moves or quota.

Session/current-game HTTP reads have a shared twenty-second deadline, including bodies. After
those reads the socket has ten seconds to open and supply its handoff. Unavailable-puzzle state
allows manual retry and periodic checks while disconnected; clear it only after successful
handoff. Chat connection and send requests have fifteen-second deadlines. A timed-out chat send
is unknown and is not retried automatically. Silent streams after a successful game handoff and
other command/summary HTTP deadlines remain separate reliability work.

Definitions are immutable and checksummed; snapshots and durable board versions are separate
from preview sequences. IDs, coordinate units, rotations, schema versions, membership and wire
errors must follow the actual contract. Generate shared geometry once, validate imports, and
use shared vectors to compare frontend and Java behavior. Do not introduce a second schema or
copy speculative SQL over the current migrations.

Rendering and hit-testing must use the same stable ordering. Preserve canonical snapshot order;
for any future z-order feature, define a total order with a normalized group-ID tie-breaker,
including the unmoved initial groups. Test overlapping initial pieces in two clients. This
closes the older plan's unresolved equal-z case without changing current board data.

### Local architecture and custody

The web client, authoritative Java game and independent ephemeral chat relay remain separate
components. PostgreSQL owns durable game truth. Chat failures must not block game confirmation.
The local game writer uses its existing local file and database locks; this is not multi-host
write availability. Preserve the lock volume, existing credentials, certificates and databases.

Docker images per service and full-stack Compose provide the local deployment model. The
retired separate gateway is not a second supported topology. Kubernetes, a second server node,
Redis and cross-node signaling are later options, after measured need and a reviewed identity,
transport and fencing design. No shared infrastructure administration follows from this plan.

Normal stop/start preserves data; deleting volumes does not. Local volumes alone are not an
independent backup. The operator package includes encrypted cold-backup and isolated restore
procedures. Independent custody and off-machine restoration need separate evidence. A backup
restore is not permission to reopen ingress or anonymize the installed game during this task.

## Approved requirements still to complete

### Identity and abuse handling

No required sign-up or admin login. Operator actions use local command-line tools. Basic rate
limits remain; bots are accepted as a product tradeoff and no bot challenge is required.
Turnstile, browser keys and optional passkeys are possible later work, not launch gates or a
reason to collect covert fingerprints. Do not equate a shared IP with one player.

The intended public name is adjective + fruit + three digits, independent of the private UUID.
Allocate names transactionally and safely render plain text. The reviewed naming proposal
allows one reroll before the first public action, reserves names that have appeared publicly,
and returns unused names only after approved inactivity cleanup. Approval of word lists and
hide-my-name behavior remains open (C9). These policies require implementation and compatibility
review against current anonymous sessions; the current local service does not claim the entire
planned identity system.

### Chat and moderation

Free text appears briefly as fading popups near a bottom input, with no conversation-history
panel or transcript. The approved short limit is 40 letters; the current contract implements
40 Unicode grapheme clusters with pinned Unicode validation and a 64 KiB request-body cap.
Maintain the current ephemeral relay and empty reconnect behavior.

The approved word-filter requirement masks detected bad words as `****`. Safe plain-text
rendering, message length, rate limits, repeat suppression, reports, mutes and retraction must
be checked on the actual public configuration. Masking and moderation workflows must not be
claimed complete merely because a relay exists. If moderation later requires retained messages,
store only masked content for the approved period, with no public history; do not silently turn
this local ephemeral relay into a persistent chat store.

### Retention, deletion and restored backups

The approved attribution policy is **30 days**, or immediate anonymization on **Delete my data**.
It applies consistently to source events, contributions, activity projections, cached or queued
output and archives. Keep anonymous puzzle results and replay. Do not preserve permanent named
activity history or long-lived deletion markers to make named replay possible.

Measure expiry from an identity's first move on that puzzle, so later moves in the same
contribution may become anonymous sooner. Replace the identity with a fresh random placeholder
per identity and puzzle, preserving distinct players' command IDs and aggregate counts. Replace
name/avatar with “A traveler” and a generic avatar in projections. The placeholder must not
link back to an identity or reserved name. Serialize cleanup and projection; reads and queued
broadcasts suppress expired attribution even while cleanup catches up. Rebuild and replay must
not restore names.

Delete personal sessions, keys, risk data, sanctions and relevant chat content; unlink reporter
and reserved-name references. When a message is deleted, retain only permitted report category
and timestamps, clearing the content link, reporter and resolution in the same operation.
An extended moderation case may retain masked content, but loses author attribution at 30 days.
Any necessary identity tombstone contains no profile or link back to activity. These are planned
migration and cleanup requirements, not a statement that current local tables already comply.

**Restoration decision:** anonymize all player names and linked activity attribution in restored
backups before any public exposure, including contributions that had not yet reached 30 days.
Apply this to source records, projections, caches and queued outputs, then verify anonymous
rebuild and replay. This prevents a pre-deletion backup from republishing a deleted or expired
name without retaining a long-lived deletion ledger. Run this only through a separately
reviewed restore implementation; this consolidation does not modify production data.

C7 still covers the operator's legal identity/jurisdiction, minimum age, policy wording, and
remaining retention decisions. Earlier suggestions for seven-day risk/log retention, a 400-day
cookie, 30 idle days for unused identities and moderation retention are proposals requiring
approval. They do not override the current session lifetime or create new data collection.

### Records, artwork and public release

No player ranking. The planned per-puzzle records board shows moves, distinct contributors and
elapsed solve time; unfinished puzzles have no solve time. A low-noise activity ticker should
aggregate meaningful confirmed actions, not clicks, cursors or every motion. Anonymous results
must survive attribution expiry. Gallery/archive, dashboard and replay are unfinished; replay
can follow the initial archive.

Current local artwork remains the original landscape. C8's older interpretation of “fine arts
of the city” as public-domain/open-access paintings or prints, future content rules, attribution,
license categories and disputed-place presentation still require a public-curation decision.
Online availability alone is not permission for interactive reuse. Preserve provenance and
verify rights and changes for each future asset. A takedown/reserve policy needs approval before
implementing same-day replacement; do not grant fresh moves through an unapproved substitution.

The eventual beta is one-server, public but unannounced. The latest delivery remains local and
the installed site remains stopped. Before **any** public beta, complete the following:

- Resolve C7, C8 and C9; verify artwork rights and public names, and curate enough approved future
  boards with an explicit reserve/unavailable policy.
- Publish terms, privacy, copyright/abuse contact and an accessibility statement. Establish a
  moderation runbook, report handling and the applicable risk assessment.
- Implement and test the decided retention, deletion and restored-attribution rules.
- Review the canonical public origin, trusted TLS and renewal, access boundaries, basic rate
  limits, capacity, monitoring, independent backup custody and rollback. Complete the planned
  external security review. Public routing requires explicit authorization.
- Test two-device WSS/SSE, Confirm/reload, unknown receipts, network recovery, UTC rollover,
  real-device interaction and restart/recovery on the proposed exact configuration.

Use no third-party analytics. Measure daily participants, return visits, move use, completion
time and moderation workload from appropriate first-party aggregates after policy review.

## Engineering roadmap and validation

1. **Maintain the local baseline.** Keep generation, contracts, geometry, authoritative previews,
   Confirm/Cancel/Undo, identity-scoped receipts, fencing, chat and current UI compatible. Extend
   recovery from reproduced failures without losing unresolved saves. Keep the installed game
   stopped unless restoration is requested.
2. **Finish product acceptance.** Verify completion behavior, midnight and unavailable-day UX,
   touch and keyboard accessibility, readable real presence, and current artwork/cut behavior.
   Proposed accessibility target is WCAG 2.2 AA outside the canvas; canvas keyboard play and a
   non-WebGL fallback require implementation and testing, not an unsupported compliance claim.
3. **Complete public prerequisites and remaining product features.** Build reviewed local
   curation/operator tools, identity/privacy/moderation work, records and archives, activity
   projections and dashboard. Keep public exposure gated on the preceding checklist.
4. **Measure a one-server beta after approval.** Profile startup, recovery, memory, CPU, frame
   rate, Confirm latency and fanout at an explicitly supported capacity. Proposed targets include
   60 FPS desktop, graceful 30 FPS on older phones, under 250 ms p95 interaction acknowledgement
   and under 300 ms peer update latency. These are goals, not measured guarantees. Distinguish
   viewers, authenticated streams, simultaneous drags and durable saves in load evidence.
5. **Add distribution only when justified.** Evaluate a second node, Redis or LISTEN/NOTIFY,
   interest-based cursor fanout, safe ownership transfer and slow-consumer recovery. Keep durable
   board events separate from disposable motion and presence. Spatially partitioned writes and
   Kubernetes are not prerequisites for the local game.

Validation must exercise the boundary that changed. Unit and shared-vector tests cover geometry,
quota and protocol. Isolated database tests cover atomicity, races, fencing, recovery and UTC
admission. Disposable browser tests cover two independent players, five pending moves, sixth
refusal, Undo, Confirm, saved allowance on reload, unknown responses, chat and next-day recovery.
Never use saved user data as a fixture. Bound test resources and stop task-owned fixtures.

For privacy work, test normal 30-day expiry, immediate deletion, coalesced activity, delayed
cleanup, concurrent projection, two identities sharing a command ID, rebuild/replay and a
backup restored after deletion. Verify no restored attribution escapes before admission opens.
For layout work, test deterministic rendering/hit-testing ties and small screens as well as
canonical shared membership. CI, lint, formatting, generated-contract checks and secret scanning
remain part of the repository's checks; a historical run is not proof for a new head.

Monitor move success/rejections, commit latency, current-board age, queued schedule days, UTC
rollover failures, writer ownership/fencing, socket count, resyncs, slow consumers, outbound
traffic, chat availability and host memory/swap pressure. Future activity consumers also need
version-lag and projection-lag metrics. Alerts belong to the operator; high chat volume cannot
stand in for healthy gameplay. Rehearse backups and restoration on isolated data, and record the
revision and configuration actually tested.
