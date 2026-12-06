# Multiplayer performance

Use the [Ghep Tranh server](https://github.com/hoangpx/dam-cuoi-chuot/tree/bf442fa21b2d186b4922e10578599168cc15f09e/server/phong-choi)
at commit `bf442fa21b2d186b4922e10578599168cc15f09e` as the main design reference.
Keep local input immediate, send small incremental updates, and separate movement from durable saves.

## What the reference does

Its [shared jigsaw engine](https://github.com/hoangpx/dam-cuoi-chuot/blob/bf442fa21b2d186b4922e10578599168cc15f09e/server/phong-choi/src/jigsaw.js):

- Holds groups in memory, with a piece-to-group index and a set of changed groups.
- Handles `lift`, `move` and `drop` separately. Movement checks ownership and updates the held pose.
- Broadcasts only changed poses as compact arrays on a 100 ms tick.
- Schedules ordinary saves separately from movement and requests an immediate save on joins.
- Stops the tick when idle in hibernation mode.

The [room wrapper](https://github.com/hoangpx/dam-cuoi-chuot/blob/bf442fa21b2d186b4922e10578599168cc15f09e/server/phong-choi/src/jigsawroom.js)
configures this same engine inside a Cloudflare Durable Object. Its shared-jigsaw motion does not
use Supabase Realtime. These are useful patterns for our local Java server; adopting its hosting
stack is unnecessary. We reference the design, not its code or artwork.

## What World Jigsaw does now

- Plain HTML, CSS and TypeScript with a persistent Canvas 2D renderer; no React runtime.
- Mouse click–move–click, with immediate local motion and placement. Mouse release is ignored;
  touch and pen use drag-and-release. Acknowledged local positions remain visible through delayed echoes.
- Preview positions coalesce at 50 ms intervals. Final placement and recovery bypass the timer
  once any outstanding preview is acknowledged. Rotation bypasses the timer when editing proof
  is available; while a preview awaits acknowledgement, keyboard rotation is ignored and the
  toolbar control is disabled. Rotate again after the acknowledgement; the input is not queued.
- Remote poses and cursors interpolate over 90 ms. Cached geometry and artwork survive compatible
  recovery; sibling tabs receive incremental `draft.updated` events instead of resyncing on every move.
- Backend previews read fresh board versions, memberships and allowance in one repeatable-read
  transaction, using `GameBoards.currentStateFor` to omit the turn's immutable definition.
  `BoardValidator` retains at most one privately owned, verified definition. Reuse requires full
  content equality, including puzzle, version and checksum; snapshots are validated on every call.
  A replacement or rollover cannot reuse a different definition, and client checksums alone never
  authorize reuse. Leases, ownership and durable Confirm still use their existing authority checks.
- WebSocket carries game updates, HTTP carries durable commands, and SSE carries chat.
  Pieces can overlap; ownership, bounds, snapping and the five-moves-per-day rule still apply.

Display smoothing does not reduce network round-trip time. Switching transport alone would not
remove validation, database work or acknowledgement waits.

## Next latency work

1. Continue profiling [GameCoordinator.preview](../services/backend/src/main/java/com/worldjigsaw/game/GameCoordinator.java)
   and [GameBoards](../services/backend/src/main/java/com/worldjigsaw/game/GameBoards.java).
   Previews still make three fresh mutable-state reads under the coordinator's shared lock; they
   omit definition loading and reuse verified definition checks. Separate lock wait, database
   reads, snapshot validation and broadcast cost before changing the protocol.
2. Measure multi-group joins before extending reuse to sampled contours or neighbor indexes.
   Keep any geometry cache bounded and invalidate on replacement and rollover; never treat client
   checksums or mutable ownership as trusted cached data.
3. Introduce cheap, replaceable held-pose messages separately from reliable final staging if profiling
   supports it. Specify lease ownership, sequence/generation fences, expiry and reconnect behavior.
   Final staging must be acknowledged; late motion must never overwrite it. Keep transactional
   Confirm, revision checks and quota accounting. Removing the current acknowledgement guard is insufficient.
4. Reduce full refreshes at board-change boundaries only when a versioned update can consistently
   carry board, allowance and own-turn state. Keep gap recovery and unknown-Confirm reconciliation.

## Verification and measurement

Run the [frontend checks](DEVELOPMENT.md) after changes. Preserve pixel continuity on pickup/drop,
two-client motion, same-identity tabs, stacking, joins, Undo/Cancel/Confirm, expiry and recovery.
Use disposable state for gameplay checks so tests do not consume live moves.

For performance claims, compare identical fixtures and builds on the same devices. Measure local
input-to-paint, peer-visible updates, preview/final-stage acknowledgements and durable Confirm separately.
Include queueing and coalescing; record server lock/validation/database time, message volume, resyncs
and failures. Repeat on LAN and controlled delayed/lossy networks; synchronize clocks for cross-device
timings. Local correctness tests do not establish WAN latency or phone frame rates.

Targets remain 60 FPS on desktop, graceful 30 FPS on older phones, under 250 ms p95 acknowledgement
and under 300 ms peer updates. Identify the acknowledgement type and network conditions when reporting
results. These are goals, not measured guarantees.
