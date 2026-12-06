import {
  origin,
  ready,
  settle,
  dragPiece,
  requireFreshFixture,
  confirm,
  cancelTurn,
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
  await a.locator('#chat-close').click()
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
  const dropPoint = view.screen(destination)
  await a.mouse.click(dropPoint.x, dropPoint.y)
  await expect(a.locator('canvas#board')).toHaveAttribute('data-holding', 'false')
  await settle(a, 1)
  await expectPeerPreviews(wb, wa.accepted)
  await expectPeerPreviews(ws, wa.accepted)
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
    assert.equal(
      metrics.connections - before[name].connections,
      0,
      `${name} opened no sockets while carrying`,
    )
    assert.equal(
      metrics.currentReads - before[name].currentReads,
      0,
      `${name} reread no current game`,
    )
    assert.equal(
      metrics.resyncs - before[name].resyncs,
      0,
      `${name} received no resync while carrying`,
    )
  }
  assert.ok(report.sameIdentity.sibling.draftUpdates >= 10)
  assert.ok(report.sameIdentity.actor.acknowledgments >= 10)
  assert.equal(report.sameIdentity.independent.draftUpdates, 0)
  assert.equal(
    await retainedCanvas.evaluate(
      (node) => node.isConnected && node === document.querySelector('canvas#board'),
    ),
    true,
  )
  await expect(sibling.locator('#confirm')).toBeDisabled()
  await expect(sibling.locator('#undo')).toBeDisabled()
  await expect(sibling.locator('#feedback-text')).toContainText('another tab')
  // Departure removes cursor pixels so the following pixel evidence is from the piece itself.
  await a.mouse.move(5, 5)
  await movedPixels(sibling, destination, originalSiblingPixels)
  await movedPixels(b, destination, originalPeerPixels)
  await expectRetainedChat(b, retainedPeerChat, 'independent')
  await expectRetainedChat(sibling, retainedSiblingChat, 'sibling')
  await expect(b.locator('#chat-panel')).toBeVisible()
  await expect(sibling.locator('#chat-panel')).toBeVisible()
  await expect(b.locator('#chat-input')).toBeFocused()
  await expect(sibling.locator('#chat-input')).toBeFocused()
  await checkpoint('same identity continuous carry zero resync')
  await cancelTurn(a)
  await expectPeerPreviews(wb, [])
  await expect
    .poll(async () =>
      pixelDifference(originalPeerPixels, await pixelPatch(definition, b, destination)),
    )
    .toBeLessThan(2)
  assert.equal((await currentGame(a)).allowance.used, 0)
  await b.locator('#chat-close').click()
  await checkpoint('Cancel restores rendered canonical board')

  // Two independent identities can stack loose pieces outside the surface and save both for free.
  const stack = { x: -1100000, y: 0 }
  await ready(sibling, false)
  await drag(a, wa, pieces[3], stack)
  await settle(a, 0)
  await drag(b, wb, pieces[4], stack)
  await settle(b, 0)
  assert.equal(wa.accepted.length, 1)
  assert.equal(wb.accepted.length, 1)
  assert.equal(wa.accepted[0].affectedPieceIds.length, 1)
  assert.equal(wb.accepted[0].affectedPieceIds.length, 1)
  const aStack = structuredClone(wa.accepted[0]),
    bStack = structuredClone(wb.accepted[0])
  await expectPeerPreviews(ws, [aStack, bStack])
  const pa = referencePoint(definition, pieces[3], aStack.intendedTransform)
  const pb = referencePoint(definition, pieces[4], bStack.intendedTransform)
  assert.ok(Math.hypot(pa.x - pb.x, pa.y - pb.y) * (await camera(definition, a)).scale < 2)
  await confirm(a, 1, 0)
  await settle(b, 0)
  await confirm(b, 2, 0)
  const stacked = await currentGame(a)
  assert.deepEqual(group(stacked.snapshot, pieces[3]).transform, aStack.intendedTransform)
  assert.deepEqual(group(stacked.snapshot, pieces[4]).transform, bStack.intendedTransform)
  await checkpoint('two player free stacking and Confirm')
  await expectRetainedChat(b, retainedPeerChat, 'independent')
  await expectRetainedChat(sibling, retainedSiblingChat, 'sibling')
  await expect(sibling.locator('#chat-panel')).toBeVisible()
  await expect(sibling.locator('#chat-input')).toBeFocused()
  await sendChat(a, 'Still connected after confirmation')
  assert.equal(await chatAuthor(b, 'Still connected after confirmation'), actorName)
  await a.locator('#chat-close').click()
  await checkpoint('chat panel draft and stream survive board changes')

  // Move the top stacked piece first. These five disjoint placements each cost one move.
  const stackedOrder = [3, 4].sort(
    (left, right) =>
      wb.snapshot.groups.findIndex((item) => item.pieceIds.includes(pieces[right])) -
      wb.snapshot.groups.findIndex((item) => item.pieceIds.includes(pieces[left])),
  )
  const order = [...stackedOrder, 0, 1, 2]
  const targets = [
    { x: 400000, y: 100000 },
    { x: 900000, y: 100000 },
    { x: 1400000, y: 100000 },
    { x: 400000, y: 650000 },
    { x: 900000, y: 650000 },
  ]
  for (const [index, pieceIndex] of order.entries()) {
    await drag(b, wb, pieces[pieceIndex], targets[index])
    await settle(b, index + 1)
    await expectPeerPreviews(wa, wb.accepted)
  }
  const actionIds = wb.accepted.map((action) => action.actionId)
  for (const index of [2, 0, 4, 1, 3]) {
    const old = structuredClone(wb.accepted)
    const piece = pieces[order[index]]
    await drag(b, wb, piece, { x: targets[index].x + 50000, y: targets[index].y + 50000 })
    await settle(b, 5)
    const action = wb.accepted.find((item) => item.affectedPieceIds.includes(piece))
    assert.notDeepEqual(
      action.intendedTransform,
      old.find((item) => item.actionId === action.actionId).intendedTransform,
    )
    assert.deepEqual(
      wb.accepted.map((item) => item.actionId),
      actionIds,
    )
    assert.deepEqual(
      wb.accepted.filter((item) => item.actionId !== action.actionId),
      old.filter((item) => item.actionId !== action.actionId),
    )
  }
  const fullBatch = structuredClone(wb.accepted)
  const submits = wb.outgoing.filter((frame) => frame.type === 'preview.submit').length
  await drag(b, wb, pieces[5], { x: 1400000, y: 650000 }, { expectPickup: false })
  await settle(b, 5)
  assert.equal(wb.outgoing.filter((frame) => frame.type === 'preview.submit').length, submits)
  assert.deepEqual(wb.accepted, fullBatch)
  await checkpoint('five pending moves editable sixth blocked')

  const priorHandoff = wb.handoff
  await wb.route.close({ code: 1001, reason: 'integration full batch reconnect' })
  await expect(b.locator('#app')).toHaveAttribute('data-connection', 'disconnected')
  await b.locator('#reconnect').click()
  await ready(b, false)
  await settle(b, 5)
  assert.notEqual(wb.handoff, priorHandoff)
  assert.deepEqual(wb.handoff.actions, fullBatch)
  await expectRetainedChat(b, retainedPeerChat, 'independent')
  const { result: undone } = await command(b, 'Undo last change', 'undo')
  assert.equal(undone.actionId, actionIds.at(-1))
  assert.deepEqual(undone.actions, fullBatch.slice(0, -1))
  await settle(b, 4)
  await expectPeerPreviews(wa, undone.actions)
  assert.deepEqual(await confirm(b, 3, 4), undone.actions)
  await a.reload()
  await ready(a, false)
  const persisted = await currentGame(a)
  await sendChat(a, 'Same player after reload')
  assert.equal(await chatAuthor(b, 'Same player after reload'), actorName)
  await expectRetainedChat(b, retainedPeerChat, 'independent')
  await a.locator('#chat-close').click()
  for (const action of undone.actions) {
    assert.deepEqual(
      group(persisted.snapshot, action.affectedPieceIds[0]).transform,
      action.intendedTransform,
    )
  }
  await checkpoint('reconnect Undo Confirm and peer reload')

  await drag(b, wb, pieces[2], { x: 950000, y: 700000 })
  await settle(b, 1)
  await confirm(b, 4, 5)
  const exhausted = await currentGame(b)
  const sixthBefore = group(exhausted.snapshot, pieces[5])
  await drag(b, wb, pieces[5], { x: 1400000, y: 650000 }, { expectPickup: false })
  await expect(b.locator('#feedback-text')).toContainText('No moves left today')
  const afterSixth = await currentGame(b)
  assert.deepEqual(afterSixth.allowance, { limit: 5, used: 5, remaining: 0 })
  assert.equal(afterSixth.snapshot.boardVersion, 4)
  assert.deepEqual(group(afterSixth.snapshot, pieces[5]), sixthBefore)
  if (afterSixth.ownTurn) await cancelTurn(b)
  await checkpoint('five move allowance persists and sixth cannot save')

  // Adjacent saved pieces join on release; Undo restores membership, then Confirm persists it.
  await ready(a, false)
  const peerPose = group((await currentGame(a)).snapshot, pieces[1]).transform
  const joinSavedPieces = async () => {
    // At whole-workspace fit the snap tolerance is under one CSS pixel. Use the
    // actual zoom controls so a real mouse can place adjacent edges precisely.
    await a.locator('#zoom-in').click()
    await a.locator('#zoom-in').click()
    await drag(a, wa, pieces[0], { transform: peerPose }, { zoom: 1.8 ** 2 })
  }
  await joinSavedPieces()
  await settle(a, 1)
  await expect
    .poll(() =>
      wa.accepted.some((action) =>
        pieces.slice(0, 2).every((id) => action.affectedPieceIds.includes(id)),
      ),
    )
    .toBe(true)
  const joinUndo = await command(a, 'Undo last change', 'undo')
  assert.equal(joinUndo.result.actions.length, 0)
  await expectPeerPreviews(wb, [])
  await ready(a, false)
  await joinSavedPieces()
  await settle(a, 1)
  await confirm(a, 5, 1)
  await b.reload()
  await ready(b, false)
  const joined = group((await currentGame(b)).snapshot, pieces[0])
  assert.ok(joined.pieceIds.includes(pieces[1]))
  await drag(a, wa, pieces[0], { x: -300000, y: 200000 })
  await settle(a, 1)
  const [movement] = await confirm(a, 6, 2)
  const final = await currentGame(b)
  assert.deepEqual(group(final.snapshot, pieces[0]).transform, movement.intendedTransform)
  assert.ok(group(final.snapshot, pieces[0]).pieceIds.includes(pieces[1]))
  await checkpoint('joined group Undo and whole group persistence')
  assert.deepEqual(errors, [])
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
