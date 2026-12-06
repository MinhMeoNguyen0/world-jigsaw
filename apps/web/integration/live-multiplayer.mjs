import {
  origin,
  ready,
  settle,
  dragPiece,
  requireFreshFixture,
  saved,
  undoSaved,
  command,
  watchGame,
  camera,
  referencePoint,
  pixelPatch,
  pixelDifference,
  expectPeerPreviews,
  currentGame,
} from './board-helpers.mjs'
import { chromium, expect } from '@playwright/test'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const fixture = JSON.parse(
  await readFile(
    new URL('../../../packages/generator/fixtures/hoi-an-expanded-60.json', import.meta.url),
    'utf8',
  ),
)
await requireFreshFixture(fixture)
const directory =
  process.env.WORLD_JIGSAW_TEST_ARTIFACTS ??
  join(tmpdir(), 'world-jigsaw-validation', `canvas-integration-${Date.now()}`)
await mkdir(directory, { recursive: true })
const browser = await chromium.launch({ headless: true })
const ac = await browser.newContext({ viewport: { width: 1280, height: 800 } })
const bc = await browser.newContext({ viewport: { width: 1280, height: 800 } })
await ac.tracing.start({ screenshots: true, snapshots: true })
await bc.tracing.start({ screenshots: true, snapshots: true })
const a = await ac.newPage(),
  b = await bc.newPage(),
  sibling = await ac.newPage()
const wa = await watchGame(a),
  wb = await watchGame(b),
  ws = await watchGame(sibling)
const pages = { actor: a, independent: b, sibling }
const errors = []
const chatStreams = { actor: 0, independent: 0, sibling: 0 }
for (const [name, page] of Object.entries(pages)) {
  page.on('pageerror', (error) => errors.push(`${name}: ${error}`))
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/v1/chat/stream') chatStreams[name]++
  })
}
const definition = fixture.definition
const pieces = fixture.snapshot.groups.slice(0, 6).map((group) => group.pieceIds[0])
const group = (snapshot, piece) => snapshot.groups.find((item) => item.pieceIds.includes(piece))
const drag = (page, wire, piece, target, options) =>
  dragPiece(definition, page, wire, piece, target, options)
const report = { origin: origin.href, artifacts: directory, checks: [], errors }
const checkpoint = async (name) => {
  report.checks.push(name)
  console.log(`PASS ${name}`)
  await b.screenshot({
    path: join(directory, `${report.checks.length}-${name.replaceAll(' ', '-')}.png`),
  })
}
const movedPixels = async (page, point, before) => {
  await expect
    .poll(async () => pixelDifference(before, await pixelPatch(definition, page, point)), {
      timeout: 10000,
    })
    .toBeGreaterThan(8)
}
const openChat = async (page) => {
  if (!(await page.locator('#chat-panel').isVisible())) await page.locator('#chat-toggle').click()
  await expect(page.locator('#chat-status')).toHaveText('Live · messages are not saved')
}
const sendChat = async (page, text) => {
  await openChat(page)
  await page.locator('#chat-input').fill(text)
  const response = page.waitForResponse(
    (value) =>
      value.request().method() === 'POST' &&
      new URL(value.url()).pathname === '/api/v1/chat/messages',
  )
  await page.locator('#chat-send').click()
  const accepted = await response
  assert.equal(accepted.status(), 202)
  assert.equal((await accepted.json()).messageId, accepted.request().postDataJSON().messageId)
  await expect(page.locator('#chat-input')).toHaveValue('')
  for (const peer of [a, b, sibling])
    await expect(peer.locator('#chat-messages').getByText(text, { exact: true })).toHaveCount(1)
}
const retainChat = async (page, draft) => {
  await openChat(page)
  await page.locator('#chat-input').fill(draft)
  return {
    panel: await page.locator('#chat-panel').elementHandle(),
    input: await page.locator('#chat-input').elementHandle(),
    draft,
  }
}
const expectRetainedChat = async (page, retained, name) => {
  for (const [id, handle] of [
    ['chat-panel', retained.panel],
    ['chat-input', retained.input],
  ])
    assert.equal(
      await handle.evaluate(
        (node, id) => node.isConnected && node === document.getElementById(id),
        id,
      ),
      true,
    )
  await expect(page.locator('#chat-input')).toHaveValue(retained.draft)
  await expect(page.locator('#chat-status')).toHaveText('Live · messages are not saved')
  assert.equal(chatStreams[name], 1, `${name} chat stream survived game updates`)
}
const chatAuthor = (page, text) =>
  page
    .locator('.chat-entry')
    .filter({ has: page.getByText(text, { exact: true }) })
    .locator('strong')
    .textContent()

try {
  await ready(a)
  await ready(b)
  await ready(sibling)
  assert.equal(ws.handoff.ownTurn, null)
  assert.equal(wb.handoff.ownTurn, null)
  const turnRoute = '/api/v1/game/turns/00000000-0000-4000-8000-000000000001'
  for (const [allowedMethod, path] of [
    ['POST', `${turnRoute}/save`],
    ['GET', '/api/v1/game/moves/latest'],
    ['POST', '/api/v1/game/moves/undo'],
  ]) {
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS']) {
      if (method === allowedMethod) continue
      const response = await a.request.fetch(new URL(path, origin).href, { method })
      assert.equal(response.status(), 404, `${method} ${path} must remain private`)
    }
  }
  for (const [method, path] of [
    ['POST', `${turnRoute}/confirm`],
    ['POST', '/api/v1/game/turns/invalid/save'],
    ['POST', `${turnRoute}/save/extra`],
    ['GET', '/api/v1/game/moves/latest/extra'],
    ['POST', '/api/v1/game/moves/undo/extra'],
    ['GET', '/api/v1/session/identity'],
  ]) {
    const response = await a.request.fetch(new URL(path, origin).href, { method })
    assert.equal(response.status(), 404, `${method} ${path} must remain private`)
  }
  const latest = await a.request.get(
    new URL(`/api/v1/game/moves/latest?puzzleId=${fixture.snapshot.puzzleId}`, origin).href,
  )
  assert.equal(latest.status(), 200)
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 700, height: 500 },
    { width: 375, height: 700 },
  ]) {
    await a.setViewportSize(viewport)
    await ready(a, false)
    const view = await camera(definition, a)
    for (const item of fixture.snapshot.groups) {
      const point = view.screen(referencePoint(definition, item.pieceIds[0], item.transform))
      assert.ok(point.x > view.box.x && point.x < view.box.x + view.box.width)
      assert.ok(point.y > view.box.y && point.y < view.box.y + view.box.height)
    }
    const painted = await a.locator('canvas#board').evaluate((canvas) => {
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let count = 0
      for (let index = 3; index < pixels.length; index += 256) if (pixels[index] > 0) count++
      return count
    })
    assert.ok(painted > 50, 'responsive Canvas contains painted board pixels')
  }
  await a.setViewportSize({ width: 1280, height: 800 })
  await ready(a, false)
  for (let count = 0; count < 10 && (await a.locator('#zoom-in').isEnabled()); count++)
    await a.locator('#zoom-in').click()
  await expect(a.locator('#zoom-in')).toBeDisabled()
  await a.locator('#zoom-out').click()
  await expect(a.locator('#zoom-in')).toBeEnabled()
  await a.locator('#fit').click()
  await expect(a.locator('#zoom-out')).toBeDisabled()
  await checkpoint('responsive Canvas and zoom controls')

  await openChat(b)
  await openChat(sibling)
  await sendChat(a, 'Chat survives board changes')
  const actorName = await chatAuthor(b, 'Chat survives board changes')
  await sendChat(b, 'Peer received the shared message')
  const peerName = await chatAuthor(a, 'Peer received the shared message')
  assert.ok(actorName && peerName && actorName !== peerName)
  const retainedPeerChat = await retainChat(b, 'Unsent peer draft')
  const retainedSiblingChat = await retainChat(sibling, 'Unsent sibling draft')
  if (await a.locator('#chat-close').isVisible()) await a.locator('#chat-close').click()
  await checkpoint('chat delivers both ways with session identity')

  // Begin may invalidate same-identity siblings once. Measure steady carrying after it.
  const destination = { x: 730000, y: 300000 }
  const originalSiblingPixels = await pixelPatch(definition, sibling, destination)
  const originalPeerPixels = await pixelPatch(definition, b, destination)
  const retainedCanvas = await sibling.locator('canvas#board').elementHandle()
  await drag(a, wa, pieces[0], { x: 550000, y: 300000 }, { hold: true })
  await expect.poll(() => wa.accepted.length, { timeout: 20000 }).toBe(1)
  await expect.poll(() => ws.handoff?.ownTurn?.turnId).toBe(wa.handoff.ownTurn.turnId)
  await expect(sibling.locator('#app')).toHaveAttribute('data-connection', 'ready')
  const before = Object.fromEntries(
    [
      ['actor', wa],
      ['sibling', ws],
      ['independent', wb],
    ].map(([name, wire]) => [name, wire.metrics()]),
  )
  const view = await camera(definition, a)
  for (let step = 1; step <= 60; step++) {
    const point = view.screen({
      x: 550000 + step * 3000,
      y: 300000 + Math.sin((step / 60) * Math.PI * 2) * 80000,
    })
    await a.mouse.move(point.x, point.y)
    await a.waitForTimeout(50)
    assert.equal(await sibling.locator('#app').getAttribute('data-connection'), 'ready')
  }
  await expect(a.locator('canvas#board')).toHaveAttribute('data-holding', 'true')
  await expect(a.locator('#hold-hint')).toContainText('Click to drop')
  await expect(a.locator('#hold-hint')).toBeVisible()
  report.sameIdentity = {}
  for (const [name, wire] of [
    ['actor', wa],
    ['sibling', ws],
    ['independent', wb],
  ]) {
    const metrics = wire.metrics()
    report.sameIdentity[name] = Object.fromEntries(
      Object.keys(metrics).map((key) => [key, metrics[key] - before[name][key]]),
    )
    for (const key of ['connections', 'currentReads', 'undoReads', 'resyncs'])
      assert.equal(metrics[key] - before[name][key], 0, `${name} ${key} while carrying`)
  }
  assert.ok(report.sameIdentity.sibling.draftUpdates >= 10)
  assert.ok(report.sameIdentity.actor.acknowledgments >= 10)
  await expect(sibling.locator('#undo')).toBeDisabled()
  await expect(sibling.locator('#feedback-text')).toContainText('another tab')
  await expectRetainedChat(b, retainedPeerChat, 'independent')
  await expectRetainedChat(sibling, retainedSiblingChat, 'sibling')
  await checkpoint('same identity continuous carry zero resync')
  const ownerExpiry = Date.parse((await currentGame(a)).ownTurn.expiresAt)
  const observerFrames = ws.outgoing.length
  await expect
    .poll(async () => Date.parse((await currentGame(a)).ownTurn.expiresAt), { timeout: 15000 })
    .toBeGreaterThan(ownerExpiry)
  assert.deepEqual(
    ws.outgoing.slice(observerFrames).filter((frame) => frame.type === 'heartbeat'),
    [],
  )
  const dropPoint = view.screen(destination)
  await a.mouse.click(dropPoint.x, dropPoint.y)
  await expect(a.locator('canvas#board')).toHaveAttribute('data-holding', 'false')
  await saved(a, wa, 1, 1)
  await expect.poll(() => wb.snapshot.boardVersion).toBe(1)
  await expect.poll(() => ws.snapshot.boardVersion).toBe(1)
  await a.mouse.move(5, 5)
  await movedPixels(sibling, destination, originalSiblingPixels)
  await movedPixels(b, destination, originalPeerPixels)
  assert.equal(
    await retainedCanvas.evaluate(
      (node) => node.isConnected && node === document.querySelector('canvas#board'),
    ),
    true,
  )
  await checkpoint('drop automatically saves for both players and sibling')
  const undone = await undoSaved(sibling, 0)
  assert.equal(undone.result.boardVersion, 2)
  const replay = await a.request.post(new URL('/api/v1/game/moves/undo', origin).href, {
    headers: { origin: origin.origin },
    data: undone.payload,
  })
  assert.deepEqual(await replay.json(), undone.result)
  assert.deepEqual(
    group((await currentGame(a)).snapshot, pieces[0]).transform,
    fixture.snapshot.groups[0].transform,
  )
  await checkpoint('durable Undo restores pose and duplicate refund is idempotent')
  if (await b.locator('#chat-close').isVisible()) await b.locator('#chat-close').click()
  if (await sibling.locator('#chat-close').isVisible()) await sibling.locator('#chat-close').click()

  const stack = { x: -1100000, y: 0 }
  await drag(a, wa, pieces[3], stack)
  const [aStack] = await saved(a, wa, 3, 0)
  await drag(b, wb, pieces[4], stack)
  const [bStack] = await saved(b, wb, 4, 0)
  const stacked = await currentGame(a)
  assert.deepEqual(group(stacked.snapshot, pieces[3]).transform, aStack.intendedTransform)
  assert.deepEqual(group(stacked.snapshot, pieces[4]).transform, bStack.intendedTransform)
  const pa = referencePoint(definition, pieces[3], aStack.intendedTransform),
    pb = referencePoint(definition, pieces[4], bStack.intendedTransform)
  assert.ok(Math.hypot(pa.x - pb.x, pa.y - pb.y) * (await camera(definition, a)).scale < 2)
  await checkpoint('two players stack freely without collision resolution')
  await expectRetainedChat(b, retainedPeerChat, 'independent')
  await expectRetainedChat(sibling, retainedSiblingChat, 'sibling')
  if (await b.locator('#chat-close').isVisible()) await b.locator('#chat-close').click()
  if (await sibling.locator('#chat-close').isVisible()) await sibling.locator('#chat-close').click()

  const order = [4, 3, 0, 1, 2]
  const targets = [
    { x: 400000, y: 100000 },
    { x: 900000, y: 100000 },
    { x: 1400000, y: 100000 },
    { x: 400000, y: 650000 },
    { x: 900000, y: 650000 },
  ]
  for (const [index, pieceIndex] of order.entries()) {
    await drag(b, wb, pieces[pieceIndex], targets[index])
    await saved(b, wb, 5 + index, index + 1)
    await expect.poll(() => wa.snapshot.boardVersion).toBe(5 + index)
  }
  const exhausted = await currentGame(b)
  await drag(b, wb, pieces[5], { x: 1400000, y: 650000 }, { expectPickup: false })
  assert.deepEqual((await currentGame(b)).snapshot, exhausted.snapshot)
  await settle(b, 5)
  await checkpoint('all five ticks spent sixth charged move blocked')
  await b.reload()
  await ready(b, false)
  await settle(b, 5)
  const undo = await undoSaved(b, 4)
  assert.equal(undo.result.boardVersion, 10)
  await drag(b, wb, pieces[2], { x: 950000, y: 700000 })
  await saved(b, wb, 11, 5)
  await a.reload()
  await ready(a, false)
  assert.equal(await a.locator('#self-name').textContent(), actorName)
  await sendChat(a, 'Same animal after reload')
  assert.equal(await chatAuthor(b, 'Same animal after reload'), actorName)
  if (await a.locator('#chat-close').isVisible()) await a.locator('#chat-close').click()
  if (await b.locator('#chat-close').isVisible()) await b.locator('#chat-close').click()
  if (await sibling.locator('#chat-close').isVisible()) await sibling.locator('#chat-close').click()
  await checkpoint('reload preserves identity allowance and latest own Undo')

  const peerPose = group((await currentGame(a)).snapshot, pieces[1]).transform
  const joinSavedPieces = async () => {
    await ready(a, false)
    await a.locator('#zoom-in').click()
    await a.locator('#zoom-in').click()
    await drag(a, wa, pieces[0], { transform: peerPose }, { zoom: 1.8 ** 2 })
  }
  await joinSavedPieces()
  await saved(a, wa, 12, 1)
  assert.ok(group((await currentGame(a)).snapshot, pieces[0]).pieceIds.includes(pieces[1]))
  await undoSaved(a, 0)
  const split = await currentGame(a)
  assert.equal(group(split.snapshot, pieces[0]).pieceIds.length, 1)
  assert.equal(group(split.snapshot, pieces[1]).pieceIds.length, 1)
  await joinSavedPieces()
  await saved(a, wa, 14, 1)
  await ready(a, false)
  await drag(a, wa, pieces[0], { x: -300000, y: 200000 })
  const [movement] = await saved(a, wa, 15, 2)
  const moved = await currentGame(b)
  assert.deepEqual(group(moved.snapshot, pieces[0]).transform, movement.intendedTransform)
  assert.ok(group(moved.snapshot, pieces[0]).pieceIds.includes(pieces[1]))
  await checkpoint('joined group durable Undo splits and subsequent movement persists')
  await undoSaved(b, 4)
  await drag(b, wb, pieces[0], { x: 900000, y: 200000 })
  await saved(b, wb, 17, 5)
  const otherPlayersMove = await currentGame(a)
  await expect(a.locator('#undo')).toBeEnabled()
  const { result: conflict } = await command(a, 'Undo last change', 'undo')
  assert.equal(conflict.outcome, 'rejected')
  assert.equal(conflict.error.code, 'STALE_REVISION')
  assert.deepEqual((await currentGame(a)).snapshot, otherPlayersMove.snapshot)
  await checkpoint('Undo cannot overwrite a subsequent other-player move')

  await ready(a, false)
  const savesBeforeReload = wa.saves.length
  const recoveryTarget = { x: 1400000, y: 650000 }
  await drag(a, wa, pieces[2], recoveryTarget, { hold: true })
  await expect
    .poll(() => wa.accepted.some((action) => action.affectedPieceIds.includes(pieces[2])))
    .toBe(true)
  const abandoned = (await currentGame(a)).ownTurn
  await a.route('**/api/v1/game/turns/*/undo', (route) => route.abort())
  await a.reload()
  await ready(a, false)
  await a.unroute('**/api/v1/game/turns/*/undo')
  assert.equal(wa.handoff.ownTurn.turnId, abandoned.turnId)
  assert.ok(wa.handoff.actions.length > 0)
  assert.equal(wa.saves.length, savesBeforeReload)
  const reloadedFrames = wa.outgoing.length
  const siblingFrames = ws.outgoing.length
  await expect.poll(async () => (await currentGame(a)).ownTurn, { timeout: 45000 }).toBeNull()
  await expect.poll(() => wa.handoff.ownTurn).toBeNull()
  await expect
    .poll(() =>
      wb.incoming.some(
        (frame) =>
          frame.type === 'previewCleared' &&
          frame.turnId === abandoned.turnId &&
          frame.reason === 'expired',
      ),
    )
    .toBe(true)
  for (const [wire, start] of [
    [wa, reloadedFrames],
    [ws, siblingFrames],
  ])
    assert.deepEqual(
      wire.outgoing.slice(start).filter((frame) => frame.type === 'heartbeat'),
      [],
    )
  assert.deepEqual((await currentGame(a)).snapshot, otherPlayersMove.snapshot)
  await drag(a, wa, pieces[2], recoveryTarget)
  await saved(a, wa, 18, 3)
  assert.notEqual(wa.saves.at(-1).payload.turnId, abandoned.turnId)
  await undoSaved(a, 2)
  await checkpoint('reload before save expires abandoned locks and restores editing')

  assert.deepEqual(errors, [])
  const final = await currentGame(b)
  report.finalBoardVersion = final.snapshot.boardVersion
  report.allowances = { actor: (await currentGame(a)).allowance, independent: final.allowance }
  report.chat = {
    bidirectionalDelivery: true,
    identityPreservedAfterReload: true,
    panelAndDraftRetainedDuringDragAndBoardChange: true,
    independentStreamRetainedThroughGameReconnect: true,
    streams: chatStreams,
  }
  report.passed = true
} catch (error) {
  report.passed = false
  report.failure = String(error.stack ?? error)
  console.error('FAILED', error)
  for (const [name, page] of Object.entries(pages)) {
    console.error(
      name,
      await page
        .locator('#feedback-text')
        .textContent()
        .catch(() => 'unavailable'),
    )
    await page.screenshot({ path: join(directory, `failure-${name}.png`) }).catch(() => {})
  }
  process.exitCode = 1
} finally {
  report.metrics = { actor: wa.metrics(), independent: wb.metrics(), sibling: ws.metrics() }
  await writeFile(join(directory, 'report.json'), JSON.stringify(report, null, 2))
  await writeFile(
    join(directory, 'frames.json'),
    JSON.stringify({ actor: wa.incoming, independent: wb.incoming, sibling: ws.incoming }, null, 2),
  )
  await ac.tracing.stop({ path: join(directory, 'actor-and-sibling-trace.zip') })
  await bc.tracing.stop({ path: join(directory, 'independent-trace.zip') })
  await browser.close()
  console.log(`Artifacts: ${directory}`)
}
