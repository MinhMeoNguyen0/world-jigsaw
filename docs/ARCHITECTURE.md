# Architecture

[Setup and checks](DEVELOPMENT.md) · [Remaining work](PLAN.md)

## Code map

| Location                                            | Responsibility                                                               |
| --------------------------------------------------- | ---------------------------------------------------------------------------- |
| [`apps/web/src`](../apps/web/src)                   | React UI; SVG puzzle, camera, input and live game/chat adapters              |
| [`services/backend`](../services/backend)           | Java 21/Spring Boot game, sessions, single writer and PostgreSQL persistence |
| [`services/chat`](../services/chat)                 | Independent Java chat relay; separate settings database, temporary messages  |
| [`packages/contracts/v1`](../packages/contracts/v1) | Shared JSON schema, generated types, validators and fixtures                 |
| [`packages/generator`](../packages/generator)       | Deterministic definitions, initial boards and original landscape             |
| [`packages/rules`](../packages/rules)               | Pure TypeScript draft calculations; Java counterpart is `DraftRules`         |
| [`deploy`](../deploy)                               | Local containers, HTTPS packet and Windows connector                         |

The browser uses one origin. HTTP reads/settles turns, WebSocket carries game updates, and SSE carries
chat. PostgreSQL is authoritative for saved game state. Chat failure must not prevent Confirm.
Keep UI copy in [`en.json`](../apps/web/src/i18n/locales/en.json), rendered through `t()`.

## Game rules to preserve

- One puzzle per UTC day; five charged moves per recognized anonymous identity, shared across tabs.
  Unused allowance expires at midnight. An identity is not proof of a unique human.
- Outer loose-piece sorting is free. Entry into the surface or moving/rotating an eligible saved
  piece/group creates one provisional charge. Adjusting that action costs no extra move; a no-effect
  action is free. Joining independent actions preserves their charges. An unjoined entry moved back
  outside becomes a free sort. Existing groups count as one action regardless of piece count.
- Undo removes a selected draft action and reconciles surviving components. Cancel reveals the latest
  saved board. Only Confirm saves the accepted batch and charges its moves.
- Confirm atomically writes board, quota, version, event and command outcome. A lost response is
  **unknown**: retry the identical command ID/payload or query it. Never issue a new ID for the same
  uncertain save. An admitted Confirm survives disconnect and cannot be reversed by a late Cancel.
- Confirm locks the board before reading the server UTC clock. Admission before close may finish
  afterward; admission at/after close rejects. Missing next-day content returns `PUZZLE_UNAVAILABLE`.
- Saved boards and command receipts survive restart; drafts and presence do not. Current receipts
  and identifier tombstones are retained indefinitely, pending the [privacy implementation](PLAN.md).

## API and synchronization

| Endpoint                                                 | Use                                                                             |
| -------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `POST /api/v1/session`                                   | Anonymous session; host-only, HttpOnly, SameSite=Strict cookie, Secure on HTTPS |
| `GET /api/v1/game/current`                               | Current definition, snapshot, UTC close, allowance and own turn                 |
| `POST /api/v1/game/turns`                                | Begin a turn                                                                    |
| `POST /api/v1/game/turns/{turnId}/{confirm,cancel,undo}` | Settle or change a draft                                                        |
| `GET /api/v1/game/commands/{commandId}`                  | Resolve a save; optional `puzzleId` for an old puzzle                           |
| `/api/v1/game/stream`                                    | Authenticated, Origin-checked WebSocket                                         |
| `GET /api/v1/chat/config`                                | Loaded chat validation settings                                                 |
| `GET /api/v1/chat/stream` / `POST /api/v1/chat/messages` | Live SSE / message submission                                                   |

[`schema.json`](../packages/contracts/v1/schema.json) and the service handlers define exact payloads.
Regenerate `types.d.ts` with `pnpm --filter @world-jigsaw/contracts generate`; do not edit it by hand.
Contract tests check generated types. Closed v1 messages cannot gain fields silently; extensions need
explicit negotiation. `validate` and `validateBoard` do not replace authorization or full game validation.

The client negotiates `subscribe.v2` inside the v1 envelope. Its handoff captures snapshot, allowance,
own turn, draft revision, client sequence and previews together; `includeTurnBase` includes the turn's
starting snapshot. Edit only after that handoff. Broadcast preview sequences and durable board
versions are distinct. Apply only the next board version, deduplicate events, and resync on gaps or
incompatible state. Clear stale generations permanently. Identity changes invalidate subscriptions.

`preview.accepted` acknowledges the submitting socket's exact action set/revision; a broadcast alone
does not. `submissionId` can prove the latest accepted preview during recovery only when turn,
generation, revision and sequence also match. `ConfirmV2` fences both turn and draft revision;
`UndoV2` fences the observed draft revision. Reuse request IDs and payloads for retries.

[`LiveGame`](../apps/web/src/game/live-game.ts) retains an unresolved Confirm for reconciliation.
Tentative recovery overlays are display aids, never inputs to commands or quota. Session/current
HTTP reads share a 20-second deadline; socket opening/handoff has 10 seconds. Missing-day UI retries
while disconnected. Silent streams after handoff and other HTTP deadlines remain open work.

## Geometry and ownership

Definitions are checksummed using SHA-256 of RFC 8785 canonical JSON excluding `checksum`.
They are immutable per puzzle/version. Coordinates are integer thousandths; rotations are clockwise
millidegrees about the puzzle origin, then translation. Active interaction uses quarter turns.
Legacy arbitrary angles remain readable but reject interaction without rewriting data.
Every piece belongs to exactly one canonical group. Surface/workspace bounds use half-open intervals.

[`LocalGeometry`](../services/backend/src/main/java/com/worldjigsaw/game/LocalGeometry.java) owns the
current server policy: 32 samples per cubic, integer rounding, at most 4,096 vertices per piece,
19% contour-core inset, and reciprocal-neighbor snaps within 5% of the smaller piece scale at equal
orientation. Touching the inset boundary is allowed. These are provisional contour rules, not an
exact penetration-distance guarantee. Validate the whole snapped board, including other previews.
Shared [geometry fixtures](../packages/contracts/v1/fixtures/local-geometry-v1.json) and
[rules vectors](../packages/rules/vectors) are the regression reference.

The TypeScript rules package computes drafts without persistence, leases or full contour collision
checks. Java `DraftRules`, the coordinator and `ConfirmationJournal` enforce server-side decisions.
One database needs one active writer on one host, fenced by local file and PostgreSQL locks.
Keep all writers for that database in the same lock boundary; never replace a live lock file/volume.
No multi-host/high-availability writer is supported.

## Chat

The normal relay validates the game session cookie through the internal game identity endpoint.
It stores validation settings separately and never stores message bodies. SSE reconnect starts empty;
`Last-Event-ID` has no replay meaning. HTTP 202 means queued to at least one stream, not received by
all players. Retrying an unknown send can duplicate it. Both connection and send deadlines are 15 seconds.

Text is NFC-normalized, Unicode-whitespace-trimmed, and limited to 40 Unicode 15.1 grapheme clusters;
reject original control characters. The encoded JSON body is capped at 64 KiB. Render names/text as
plain text. Slow subscribers are disconnected; bounded queues keep chat independent from the game.

`CHAT_IDENTITY_MODE=local` allows a caller-selected UUID and is for disposable tests only.
The optional `assertion` adapter verifies configured Ed25519 JWTs, but the game assertion issuer
endpoint is not implemented. It is not the current browser path; public-origin mode requires sessions.
See [`ChatServer`](../services/chat/src/main/java/com/worldjigsaw/chat/ChatServer.java) for configuration.
