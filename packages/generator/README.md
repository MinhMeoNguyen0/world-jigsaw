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
