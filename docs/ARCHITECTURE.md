# Architecture

Source, schemas, migrations and tests define the implementation. Setup is in
[Development](DEVELOPMENT.md); deployment and privacy requirements are in [Operations](OPERATIONS.md).

## Code map

| Location                                            | Responsibility                                                                      |
| --------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [`apps/web/src`](../apps/web/src)                   | HTML/CSS, TypeScript and Canvas 2D; UI copy in `i18n/locales/en.json` through `t()` |
| [`services/game`](../services/game)                 | Rust (tokio/axum) game authority: rules, one puzzle actor, PostgreSQL, WebTransport |
| [`services/chat`](../services/chat)                 | Independent Rust relay; separate settings DB, temporary messages                    |
| [`packages/contracts/v1`](../packages/contracts/v1) | JSON schema, generated types, validators and fixtures                               |
| [`packages/generator`](../packages/generator)       | Deterministic definitions, starting boards and original artwork                     |
| [`packages/rules`](../packages/rules)               | Pure TypeScript draft calculations; Rust port is `services/game/crates/rules`       |
| [`deploy`](../deploy)                               | Local containers and gateway templates                                              |

One browser origin serves HTTP reads/commands, game WebSocket updates (or WebTransport when enabled) and chat SSE. PostgreSQL owns
saved state; chat failure must not block saving. One database supports **one active writer on one
host**, fenced by local file and PostgreSQL locks. Preserve the shared lock boundary and lock volume;
replacing a live lock or using writers across hosts is unsupported.

## Game rules and durable state

- One puzzle per UTC day, five charged moves per recognized anonymous identity shared across tabs.
  Unused allowance expires at midnight; an identity does not prove a unique human.
- Sorting loose pieces outside is free. Entering the surface or moving/rotating an eligible saved
  piece/group provisionally costs one move; adjustments and no-effect actions cost no extra move.
  Existing groups count as one action. Joining independent actions preserves their charges;
  moving an unjoined entry back outside turns it into a free sort.
- Each completed gesture saves automatically after its exact final pose is acknowledged. Five
  visible ticks show the authoritative daily allowance; free sorting does not spend a tick.
- Undo reverts only your most recent saved move and refunds its charge once. It is allowed while
  nobody else has changed the pieces that move touched: they are still where the move left them, or
  back at their original position. It is refused if another player has changed them, if the puzzle
  definition changed, or if a turn is moving them right now. Undo does not walk back older moves,
  and it is available at zero remaining moves. Escape still abandons a held gesture;
  the internal draft undo/cancel operations remain for interruption and recovery.
- Saving atomically writes board, quota, version, event, command outcome and touched-group Undo
  history. The board lock precedes the server UTC admission check: admission before close may
  finish later; admission at/after close rejects. Missing next-day content returns `PUZZLE_UNAVAILABLE`.
- Lost save/Undo replies are **unknown**. Retry the identical command ID/payload or query its receipt;
  never substitute a new ID. The browser retains pending commands across reload and blocks further
  moves while their outcomes are unknown. Pending final poses remain visible for recovery, without
  granting editing proof. Receipts are identity-scoped and survive disconnect/restart.
- Saved boards, receipts and identifier tombstones survive restart; drafts and presence do not.
  Receipts/tombstones currently remain indefinitely, pending [privacy work](OPERATIONS.md#privacy-requirements).

## API and synchronization

| Endpoint                                                 | Purpose                                                                          |
| -------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `POST /api/v1/session`                                   | Anonymous identity; host-only, HttpOnly, SameSite=Strict cookie, Secure on HTTPS |
| `GET /api/v1/game/current`                               | Definition, snapshot, UTC close, allowance and own turn                          |
| `POST /api/v1/game/turns`                                | Begin a turn                                                                     |
| `POST /api/v1/game/turns/{turnId}/{save,cancel,undo}`    | Settle or change a draft                                                         |
| `GET /api/v1/game/moves/latest`                          | Latest own durable move available for Undo                                       |
| `POST /api/v1/game/moves/undo`                           | Conflict-checked durable Undo with replay protection                             |
| `GET /api/v1/game/commands/{commandId}`                  | Resolve a save; optional `puzzleId` for an old puzzle                            |
| `/api/v1/game/stream`                                    | Authenticated, Origin-checked WebSocket                                          |
| `POST /api/v1/game/realtime-ticket`                      | Single-use ticket for the WebTransport endpoint `/api/v1/game/wt` (when enabled) |
| `GET /api/v1/chat/config`                                | Loaded validation settings                                                       |
| `GET /api/v1/chat/stream` / `POST /api/v1/chat/messages` | SSE / message submission                                                         |

[`schema.json`](../packages/contracts/v1/schema.json) and handlers define payloads. Generate types with
`pnpm --filter @world-jigsaw/contracts generate`; contract tests check them. Closed v1 messages need
explicit negotiation for extensions. Schema/board validation does not replace authorization or game rules.

The client negotiates `subscribe.v2` inside the v1 envelope. One handoff captures snapshot, allowance,
own turn, draft revision, client sequence and previews; `includeTurnBase` adds the starting snapshot.
Edit only after handoff. Preview sequences and durable board versions are separate: apply the next
board version, deduplicate events, resync on gaps/incompatibility, and permanently discard stale
turn generations. Identity changes invalidate subscriptions.

With `includeDraftUpdates: true`, same-identity siblings receive complete `draft.updated` revision
metadata under the coordinator lock **before** preview frames. Only the submitting socket gets its
correlated ACK. Siblings display motion but lose edit proof and become observers: no save/draft Undo
of an unproven draft. Legacy subscriptions still invalidate; retry without the capability once only
on the exact initial unsupported-message response. Begin, Undo, Cancel, durable changes, gaps and
incompatible revisions still require authoritative recovery.

`preview.accepted` proves the sender's exact action set/revision; a broadcast does not. Recovery may
use `submissionId` only with matching turn, generation, revision and sequence. `ConfirmV2` (the retained v1 transaction payload name, sent to `POST /turns/{turn}/save`; the server accepts
only this and has no legacy `/confirm` route) fences turn and draft revision; `UndoV2` fences observed draft revision. Retries reuse request IDs and payloads.
[LiveGame](../apps/web/src/game/live-game.ts) retains unresolved saves for reconciliation. Session/current
HTTP reads share a 20-second deadline; socket open/handoff has 10 seconds. Missing-day UI retries
while disconnected; silent streams after handoff and remaining command/summary deadlines need work.

## Frontend interaction

`main.ts` owns gestures and a persistent HTML/chat shell; `board-controller.ts` owns pending moves
and recovery; `canvas-board.ts` owns drawing. Mouse input is click–move–click; release never drops.
Touch/pen drag-and-release and zoomed empty-table pan use pointer capture. Pointer leave freezes a
hold; Escape, blur or hidden document restores/undoes it. Interruption stops local input and queued previews immediately. There is no separate Confirm or Cancel button. Camera controls wait for drop acknowledgement. A held cue never resizes the canvas.

Local motion draws immediately. Keep the latest unsent preview, pace movement at 50 ms and allow
one outstanding ACK. Drop, rotation and recovery bypass the timer but preserve ACK order.
Replaceable cursor positions are dropped while the socket buffers outgoing data.
The renderer caches paths/artwork, caps pixel density at 2, skips offscreen groups and interpolates
remote poses/cursors over 90 ms using the shortest angular path. These are display choices, not
latency guarantees; see [Performance](PERFORMANCE.md).

Preserve tentative local positions through initial turn setup and prefer acknowledged poses over
late preview echoes. Temporarily missing edit proof must not make placed pieces jump back.
Drawing may retain the acknowledged draft during an in-flight preview; editing and saving still
need current proof. Interpolation and recovery overlays never feed commands, ownership or quota.

## Geometry and ownership

Definitions are immutable per puzzle/version; checksum is SHA-256 of RFC 8785 canonical JSON excluding
`checksum`. Coordinates are integer thousandths; clockwise millidegrees rotate about puzzle origin
before translation. Interaction uses quarter turns; legacy arbitrary angles remain readable but
cannot be edited without rewriting data. Every piece has one canonical group; bounds are half-open.

Pieces/groups may stack, including simultaneous previews. Movement, snaps, Undo, saving and contour
changes do not reject intersections. Ownership, revisions, bounds, connectivity and quota still apply.
[local geometry](../services/game/crates/rules/src/geometry.rs) requires reciprocal
neighbors, equal orientation and snap distance within 5% of the smaller piece scale. Contours use
32 samples per cubic, integer rounding and at most 4,096 vertices for snap bounds/individual validity.
Shared [geometry fixtures](../packages/contracts/v1/fixtures/local-geometry-v1.json) and
[rules vectors](../packages/rules/vectors) cover parity. TypeScript rules have no persistence/leases;
the Rust draft rules and the game coordinator enforce server decisions.

The default `classic` generator layout uses `world-jigsaw-grid-11`: six cubic segments per interior
edge form a neck and rounded tab, projected once and reversed for its neighbor. Exterior edges
are straight. A deterministic narrow image margin and side trays enlarge the puzzle on desktop.
Previous definitions and generator layouts are unchanged; existing games retain their cuts.
The Canvas uses the same paths for drawing and picking. Mobile opens closer, with pan, Fit and
piece-navigation controls to reach the trays.

## Chat

The relay validates game cookies through the internal identity endpoint. Only settings persist;
message bodies do not. Reconnecting SSE starts empty (`Last-Event-ID` does not replay). HTTP 202 means
queued to at least one stream, not delivered to everyone; retrying an unknown send may duplicate it.
Connection/send deadlines are 15 seconds. Bounded queues disconnect slow subscribers.

Normalize NFC and trim Unicode whitespace; allow 40 Unicode 15.1 grapheme clusters, reject original
control characters and cap encoded JSON at 64 KiB. Render names/text as plain text.
`CHAT_IDENTITY_MODE=local` accepts a caller UUID for disposable tests only. The optional `assertion`
adapter checks Ed25519 JWTs, but the game's issuer endpoint is absent; public-origin mode uses sessions.
Configuration lives in [main.rs](../services/chat/src/main.rs) and [identity.rs](../services/chat/src/identity.rs).

## Product decisions and remaining work

Keep one shared board, configurable piece count (the new preview uses 48) (maximum 80), original landscape, shared loose pieces,
faint reference, Fit/pan/zoom and docked move controls; no private bag. English first, MIT software,
separate artwork rights. No required sign-up/admin login: operator tools run locally. Retain basic
rate limits; accept bots without mandatory challenges, covert fingerprints or one-player-per-IP rules.
No paid-service dependency or third-party analytics; first-party aggregates need policy review.

Public defaults are safe adjective–animal pairs derived from the stable anonymous subject. A
transactional unique registry assigns a numeric suffix only when the name is already taken and
preserves it across sessions/tabs. Existing generic Player names are upgraded without changing
cookies, subjects, saved moves or allowance. Player-facing text (labels, cursors, initials) shows only
the readable name: raw UUIDs and `Player <id>` fallbacks are removed by
[display-name.ts](../apps/web/src/identity/display-name.ts) before rendering.
The local-only chat adapter derives the same base pair; production chat uses the session name.

Planned work: fading chat popups, masked-word moderation, public length/rate/repeat limits,
reports, mutes and retraction. Hide-my-name and reroll behavior remain separate product work.
Passkeys, browser keys and bot challenges remain optional future work.

Build puzzle records (moves, distinct contributors, solve time only when finished), an activity ticker
of meaningful confirmed actions, curation tools, archives and dashboard; replay follows archives.
No player rankings.
Rooms, emotes, arbitrary rotation and unlimited continuous play are separate feature proposals.
Verify **Finished**/read-only behavior and return-tomorrow messaging, UTC rollover, unavailable days,
touch/keyboard access and deterministic draw/hit order; future z-order needs a normalized group-ID
tie-breaker, including initial groups. Finish recovery deadlines above and [public-release work](OPERATIONS.md#before-public-release).
Targets remain unproven: WCAG 2.2 AA outside Canvas, keyboard Canvas play/non-WebGL fallback,
60 FPS desktop, graceful 30 FPS on older phones, <250 ms p95 ACK and <300 ms peer updates.
Measure a single server before adding nodes, Redis or Kubernetes; distinguish durable events from
throwaway motion/presence in any later fanout or projections.

On narrow touch screens, Pieces/Puzzle controls navigate the same world-space camera. Zoom gives
larger picking targets; a held touch or pen near a Canvas edge pans at a bounded speed without
releasing the piece. Release performs one automatic save at the final world pose. Fit still exposes
the whole workspace. This preserves one authoritative coordinate system across devices.
