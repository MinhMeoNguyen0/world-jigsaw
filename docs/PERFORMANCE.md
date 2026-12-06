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

The requested browser implementation at [js/ghep](https://github.com/hoangpx/dam-cuoi-chuot/tree/182d9d365eb6eab6237d60b37ad8c3ac5e479a0b/js/ghep)
was separately inspected at `182d9d365eb6eab6237d60b37ad8c3ac5e479a0b`. Its `manh.js` scans
pieces in reverse draw order, narrows with bounds before `Path2D` hit testing, changes a held
pose immediately, and examines four lattice neighbors when snapping. It caches piece raster
artwork and the stationary drawing. These ideas support the existing retained Canvas approach;
no reference code or artwork was copied.

## What World Jigsaw does now

- Plain HTML, CSS and TypeScript with a persistent Canvas 2D renderer; no React runtime.
- Mouse click–move–click, with immediate local motion and placement. Mouse release is ignored;
  touch and pen use drag-and-release. Acknowledged local positions remain visible through delayed echoes.
- Preview positions coalesce at 50 ms intervals. Final placement, rotation and recovery bypass
  the timer, but still wait for an outstanding preview acknowledgement.
- Remote poses and cursors interpolate over 90 ms. Cached geometry and artwork survive compatible
  recovery; sibling tabs receive incremental `draft.updated` events instead of resyncing on every move.
- Backend previews read fresh board versions, memberships and allowance in one repeatable-read
  transaction, using `GameBoards.currentStateFor` to omit the turn's immutable definition.
  `BoardValidator` retains at most one privately owned, verified definition. Reuse requires full
  content equality, including puzzle, version and checksum; snapshots are validated on every call.
  A replacement or rollover cannot reuse a different definition, and client checksums alone never
  authorize reuse. Leases, ownership and durable saving still use their existing authority checks.
- Final placement automatically sends one durable save after the final preview ACK. Preview samples
  remain temporary. Removing the manual button removes human interaction, not the transaction or
  its network round trip. Five separately dropped charged moves now produce five transactions;
  the former manual batch could save those five actions in one transaction. Free sorts also save
  their final pose, without spending allowance. Undo is another durable transaction.
- Latest Undo availability is keyed by puzzle and board version, so cursor/preview updates and
  repeated unchanged snapshots do not trigger fresh lookups. The server checks the current UTC
  puzzle and finds the latest own Undo row in one narrow query, without loading all groups or
  allowance. Session authentication and writer admission remain separate work.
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
   saving, revision checks and quota accounting. Removing the current acknowledgement guard is insufficient.
4. Reduce full refreshes at board-change boundaries only when a versioned update can consistently
   carry board, allowance and own-turn state. Keep gap recovery and unknown-save reconciliation.

## Verification and measurement

Run the [frontend checks](DEVELOPMENT.md) after changes. Preserve pixel continuity on pickup/drop,
two-client motion, same-identity tabs, stacking, joins, durable Undo, interrupted gestures, automatic saving, expiry and recovery.
Use disposable state for gameplay checks so tests do not consume live moves.

For performance claims, compare identical fixtures and builds on the same devices. Measure local
input-to-paint, peer-visible updates, preview/final-stage acknowledgements and durable saving separately.
Include queueing and coalescing; record server lock/validation/database time, message volume, resyncs
and failures. Repeat on LAN and controlled delayed/lossy networks; synchronize clocks for cross-device
timings. Local correctness tests do not establish WAN latency or phone frame rates.

Targets remain 60 FPS on desktop, graceful 30 FPS on older phones, under 250 ms p95 acknowledgement
and under 300 ms peer updates. Identify the acknowledgement type and network conditions when reporting
results. These are goals, not measured guarantees.

There is no pairwise collision-resolution pass in movement or persistence. Reverse-order picking,
point-in-path checks, neighbor snapping, connectivity and contour validation remain necessary;
their presence must not be described as collision resolution. Stacked pieces are allowed.

Local measurements must distinguish work counts from timings. Native PostgreSQL substitutes only
for test bootstrap; it does not validate the packaged Docker/TLS stack. Headless desktop browser
measurements do not establish performance on physical phones, mobile GPUs or public networks.

## Local play-experience measurements (2026-12-06)

These measurements cover the integrated Canvas implementation and the new Undo lookup. They do not
replace the earlier backend lane's one/eight-player preview benchmark, and do not measure public
network latency.

- **Canvas:** five alternating before/after pairs, the same legacy 60-piece fixture, loaded artwork,
  1425×900 Canvas at DPR 1 in headless Chromium 159. After 700 ms artwork warm-up, each sample observed
  one idle second, 120 identical scenes, 120 moving-ghost frames and 120 cursor frames. Both variants
  drew zero idle/identical-scene frames and allocated zero new paths/images in the moving/cursor
  phases. Ghost draw p95 ranged from 0.2–0.5 ms before to 0.2–0.4 ms after. The overlapping, quantized
  submillisecond results support retained low work, not a robust rendering speedup. The baseline was
  the integrated renderer before this experience change, not the former React app.
- **Latest Undo lookup:** JDK 21 and native PostgreSQL 18.7, the same 60-piece board and latest own
  saved move, 100 warm-up pairs followed by five alternating pairs of 200 calls per variant. Every
  result matched. Actual prepared SELECTs fell from 4,000 to 1,000 for 1,000 calls per variant.
  Per-pair p50 ranged from 1.79–3.95 ms before to 0.39–0.87 ms after; p95 ranged from 2.08–9.14 ms to
  0.56–1.28 ms. Both variants continued warming during the run; no stable multiplier is claimed.
  Measurement ran from 14:00:00.716 to 14:00:04.115 UTC inside a coordinated quiet window. This is
  core lookup time including the counter, excluding HTTP, session authentication and coordinator
  admission. The previous path loaded fresh board state and allowance before reading the Undo row;
  the new single query preserves the current-day puzzle check without projecting groups.
- **Real three-tab carry:** one actor, its same-identity sibling and an independent player; 60 paced
  pointer steps produced 60 actor ACKs and 60 sibling draft updates with zero current-state reads,
  Undo-availability reads, reconnects or resyncs in that steady carry interval. A 7.93-second trace
  window for the actor and sibling together carried 41,781 application payload bytes outbound and
  154,664 inbound (about 5.3 and 19.5 kB/s). These are JSON payload bytes, excluding WebSocket/TLS
  framing and compression. The script includes pacing and UI waits; this is not a capacity test.

The first Canvas capture lacked artwork and was discarded. Backend attempts with an incomplete
fixture, a transaction-unaware counter or a counter that missed JDBC overloads were also discarded.
Only the loaded-artwork Canvas pairs and the transaction-aware, asserted query-count run above are
reported. Physical-phone frame rate, WAN latency and the exact local Docker/TLS package remain
unmeasured here.
