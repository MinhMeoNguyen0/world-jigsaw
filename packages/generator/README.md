# Puzzle generator

This standalone Node 26 TypeScript generator produces a contract-v1 `{ definition, snapshot }` JSON document. The definition is immutable and its checksum is SHA-256 over RFC 8785 canonical JSON excluding `checksum`. Given the same inputs and generator version it produces identical bytes, IDs, contours and initial groups. Seed, grid, dimensions, image and definition version determine the puzzle ID; do not reuse an ID for a different definition. Publishing/importing, selecting a UTC day, and persisting a snapshot belong to the game service.

```sh
pnpm --silent --filter @world-jigsaw/generator generate --seed daily-2030-01-01 --columns 10 --rows 6 --width 1200000 --height 800000 --image fixture://original-landscape > board.json
pnpm --filter @world-jigsaw/generator test
```

Dimensions are integer thousandths of puzzle-space units, not pixels; specify the image aspect ratio using width and height. Grid cells can be rectangular. Counts must be 1–80, each dimension at least 1,000 per cell and at most 10,000,000; CLI integers are decimal and nonnegative. The contour uses clockwise edges with shared, reversed cubic curves. The default cut is **Offset ribbon**, `world-jigsaw-grid-10`, with initial definition version 2. The original eight cubic spans make the shoulders, neck, cheeks and crown. Interior junctions shift by up to one tenth of the shorter cell dimension, and the frame stays straight. A seed chooses each neck center from 31–39% or 61–69% of its seam, a 30–35% head width and a 21–26% crown height. The neck spans 49–61% of the head width. Each seam fits within the two adjacent cells. On unusually narrow cells the generator scales the transverse profile to fit. The shape parameters record the nominal depth and head width and the maximum shoulder wave. The integer control points stored on each piece define the actual geometry.

Each loose piece starts at a seeded quarter turn around the shared play surface. Grid 10 allows clearance for the rotated control hulls. The default places all pieces outside the surface. `--placed-pieces N` starts the first N pieces at their solved positions as independent groups and changes only the initial snapshot. Transforms rotate solved coordinates about the puzzle-space origin, then translate.

To provision a **new, unassigned UTC date**, run the example above with a unique day-specific seed, the approved artwork and no pre-placed pieces. Omitting `--layout` selects B. Packaging can pin it explicitly with `--layout offset-ribbon`. If the writer has `worldjigsaw.schedule.directory` configured, atomically publish the completed file as `YYYY-MM-DD.json` in that directory. The writer checks the current and next UTC date every minute and imports missing dates. For a one-time startup import, use `--game-import-file=<board.json> --game-import-day=<YYYY-MM-DD>`. Retain the generated file, puzzle ID and checksum alongside the date. For the public-beta packet, set `WJ_SCHEDULE_DIR` to the absolute staging directory and run `./beta resume` to mount it read-only for the writer. The two bootstrap dates retain their pinned inputs. See the [public-beta deployment guide](../../deploy/public-beta/README.md).

Explicit `--layout tray` reproduces `world-jigsaw-grid-3`. The legacy layouts retain their original definition version, IDs and geometry when given the same inputs.

Pass `--layout surround` to generate version `world-jigsaw-grid-6`, which places the shared loose
pieces around all sides of the picture. The layout participates in puzzle identity and does not
rewrite an existing board. `fixtures/surround-60.json` preserves that example.

Pass `--layout balanced` for version `world-jigsaw-grid-7`, which spreads pieces farther vertically
so a uniform shared-board fit uses more of a portrait viewport. The version has its own puzzle
identity; it never changes an existing board. The [local setup](../../README.md#local-setup) identifies
the fixture used by the web UI.

Pass `--layout expanded` for `world-jigsaw-grid-8` and `--layout compact` for `world-jigsaw-grid-9`.

`fixtures/original-landscape.svg` is original geometric artwork created for this repository; no external image or license is involved. `fixture://original-landscape` is a placeholder identifier, not a hosted URL. The 60-piece review and 80-piece examples can be reproduced by the commands in `fixtures/README.md`; they have no implied production image distribution or import contract.

## Updating the cut on an issued grid-9 edition

For an open compact edition, the maintenance writer can append an Offset ribbon definition to the same puzzle. The current-game API, SVG artwork clip and pointer path, snap tests and collision rules then consume the revised control points. Use the same source revision for the Node generator and the Java 21 backend bootJar.

Export the issued definitions separately for each game database with a read-only psql connection. Keep this file with the installation record.

```sql
SELECT COALESCE(jsonb_agg(definition ORDER BY closes_at), '[]'::jsonb)
FROM game_boards
WHERE closes_at > CURRENT_TIMESTAMP
  AND definition->'shape'->>'generatorVersion' = 'world-jigsaw-grid-9';
```

Save the single result from `psql -XqAt -v ON_ERROR_STOP=1` as `issued.json`. From the repository root, prepare both manifests.

```sh
node packages/generator/src/ribbon-revisions.ts < issued.json > ribbon.json
node packages/generator/src/ribbon-revisions.ts --rollback < issued.json > original-cut.json
services/backend/gradlew -p services/backend bootJar
```

Finish pending turns, drain admission and stop the regular game writer. Use the existing writer lock directory, game database connection and runtime role. Run the temporary writer with the absolute path to this database's manifest.

```sh
java -jar /path/to/maintenance.jar --spring.flyway.enabled=false --worldjigsaw.ribbon-revisions=/path/to/ribbon.json
```

The command runs without an HTTP listener. It locks the selected boards and verifies the source checksum, stable fields and current placements. It checks reciprocal seams, group connectivity and forbidden overlaps with the game's own rules. A stale or incompatible board rolls back the whole transaction. Boards that have closed before the lock check are skipped. Repeating the same manifest after a successful revision is a no-op even if more moves have been confirmed.

Each revised board advances one board version and one definition version. Its new checksum covers the same puzzle and piece IDs, seed, artwork, bounds, reference points and neighbor graph with the new cut. The writer appends to definition history and updates the active definition. Groups, transforms, memberships, charges, saved commands, board events and earlier definition history stay intact.

Restart the regular writer before resuming admission. An open tab disconnected by the drain can use **Reconnect** or reload. The client fetches and verifies the full current definition, replaces the old paths on checksum change and subscribes to the new board version. Check the current checksum against the prepared manifest before reopening.

To roll back, repeat the drain and run the same command with `original-cut.json`. This appends the old contours as the next definition version and retains subsequent accepted moves and quota. A placement incompatible with the old contours fails the rollback atomically. Keep the compatible cut active in that case.
