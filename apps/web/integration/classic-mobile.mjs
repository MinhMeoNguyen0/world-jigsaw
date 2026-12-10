import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import {
  origin,
  ready,
  watchGame,
  currentGame,
  camera,
  referencePoint,
  saved,
} from './board-helpers.mjs'

const directory = process.env.WORLD_JIGSAW_TEST_ARTIFACTS
assert.ok(directory, 'Choose an isolated artifact directory')
await mkdir(directory, { recursive: true })
const browser = await chromium.launch({ headless: true })
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
})
const peerContext = await browser.newContext({ viewport: { width: 1280, height: 800 } })
await context.tracing.start({ screenshots: true, snapshots: true })
const page = await context.newPage(),
  peer = await peerContext.newPage()
const wire = await watchGame(page),
  peerWire = await watchGame(peer)
const errors = []
page.on('pageerror', (error) => errors.push(String(error)))
try {
  await Promise.all([ready(page), ready(peer)])
  const initial = await currentGame(page),
    definition = initial.definition
  assert.equal(initial.snapshot.boardVersion, 0, 'Use a fresh classic fixture')
  assert.equal(definition.shape.generatorVersion, 'world-jigsaw-grid-11')
  await page.locator('#pieces-left').tap()
  await page.locator('#zoom-in').tap()
  const zoom = 1.9 * 1.8
  const fit = await camera(definition, page, 1.9)
  const view = await camera(definition, page, zoom)
  const middle = (definition.workspace.min.x + definition.workspace.max.x) / 2
  const leftCenter = Math.max(
    definition.workspace.min.x + fit.box.width / fit.scale / 2,
    middle - (fit.box.width * 0.75) / fit.scale,
  )
  const screen = (world) => ({
    x: view.screen(world).x + (middle - leftCenter) * view.scale,
    y: view.screen(world).y,
  })
  const candidates = initial.snapshot.groups
    .map((group) => ({
      group,
      world: referencePoint(definition, group.pieceIds[0], group.transform),
    }))
    .filter((item) => {
      const p = screen(item.world)
      return item.world.x < 0 && p.x > 35 && p.x < 355 && p.y > 300 && p.y < 500
    })
    .sort((a, b) => a.world.x - b.world.x)
  assert.ok(candidates.length)
  const { group, world } = candidates[0],
    piece = group.pieceIds[0],
    start = screen(world)
  const cdp = await context.newCDPSession(page)
  const touch = (type, x, y) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }],
    })
  await touch('touchStart', start.x, start.y)
  await expect(page.locator('canvas#board')).toHaveAttribute('data-holding', 'true')
  const edge = view.box.x + view.box.width - 4
  for (let i = 1; i <= 16; i++)
    await touch('touchMove', start.x + ((edge - start.x) * i) / 16, start.y)
  await expect(page.locator('#hold-hint')).toContainText('edge to pan')
  const width = definition.imageBounds.max.x - definition.imageBounds.min.x
  await expect
    .poll(
      () => {
        const action = wire.accepted.find((item) => item.affectedPieceIds.includes(piece))
        return action ? referencePoint(definition, piece, action.intendedTransform).x : -Infinity
      },
      { timeout: 20000 },
    )
    .toBeGreaterThan(width * 0.9)
  assert.equal(wire.saves.length, 0, 'Holding and edge panning never saves an intermediate pose')
  assert.equal((await currentGame(page)).allowance.used, 0)
  await touch('touchMove', edge - 48, start.y)
  await page.screenshot({ path: directory + '/held-far-side.png' })
  await touch('touchEnd')
  await saved(page, wire, 1, 1)
  await expect.poll(() => peerWire.snapshot?.boardVersion).toBe(1)
  const final = await currentGame(peer)
  const placed = final.snapshot.groups.find((item) => item.pieceIds.includes(piece))
  assert.ok(referencePoint(definition, piece, placed.transform).x > width * 0.7)
  assert.equal(wire.saves.length, 1)
  await page.screenshot({ path: directory + '/saved-far-side.png' })
  let lostPayload
  await page.route('**/api/v1/game/moves/undo', async (route) => {
    lostPayload = route.request().postDataJSON()
    const response = await route.fetch()
    assert.equal((await response.json()).outcome, 'confirmed')
    await route.abort('failed')
  })
  await page.locator('#undo').tap()
  await expect.poll(() => lostPayload).toBeTruthy()
  await expect.poll(async () => (await currentGame(peer)).snapshot.boardVersion).toBe(2)
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('world-jigsaw-pending-undo')))
    .toBeTruthy()
  await page.unroute('**/api/v1/game/moves/undo')
  await page.reload()
  await ready(page, false)
  const response = page.waitForResponse((value) => value.url().endsWith('/api/v1/game/moves/undo'))
  await page.locator('#undo').tap()
  const replay = await response
  assert.deepEqual(replay.request().postDataJSON(), lostPayload)
  assert.equal((await replay.json()).outcome, 'confirmed')
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('world-jigsaw-pending-undo')))
    .toBeNull()
  const restored = await currentGame(page)
  assert.equal(restored.snapshot.boardVersion, 2, 'Retry cannot add a second Undo or refund')
  assert.equal(restored.allowance.used, 0)
  assert.deepEqual(
    restored.snapshot.groups.find((item) => item.pieceIds.includes(piece)).transform,
    group.transform,
  )
  assert.deepEqual(errors, [])
  await writeFile(
    directory + '/report.json',
    JSON.stringify(
      {
        origin: origin.href,
        checks: [
          '390px touch outer tray to far side through edge pan',
          'one durable save and one charged tick',
          'real peer receives final pose',
          'lost Undo response survives reload and exact replay refunds once',
        ],
        metrics: wire.metrics(),
        errors,
      },
      null,
      2,
    ),
  )
  console.log('PASS classic mobile edge pan, one automatic save, real peer and reload Undo replay')
} finally {
  await context.tracing.stop({ path: directory + '/trace.zip' })
  await browser.close()
}
