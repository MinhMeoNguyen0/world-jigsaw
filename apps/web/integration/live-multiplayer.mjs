import {
  ready,
  settle,
  dragPiece,
  requireFreshFixture,
  confirm,
  svgTransform,
} from './board-helpers.mjs'
import { chromium, expect } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
const fixture = JSON.parse(
  await readFile(
    new URL('../../../packages/generator/fixtures/hoi-an-expanded-60.json', import.meta.url),
    'utf8',
  ),
)
const ids = fixture.snapshot.groups.slice(0, 5).map((g) => g.groupId)
const pieces = fixture.snapshot.groups.slice(0, 5).map((g) => g.pieceIds[0])
await requireFreshFixture(fixture)
const browser = await chromium.launch({ headless: true })
const ac = await browser.newContext({ viewport: { width: 1280, height: 720 } })
const bc = await browser.newContext({ viewport: { width: 1280, height: 720 } })
const a = await ac.newPage(),
  b = await bc.newPage()
const errors = []
for (const page of [a, b]) page.on('pageerror', (e) => errors.push(String(e)))
const dragTo = dragPiece.bind(null, fixture.definition)
let socket
let submissions = 0
let accepted
let handoff
await b.routeWebSocket('**/api/v1/game/stream', (route) => {
  socket = route
  const server = route.connectToServer()
  route.onMessage((raw) => {
    if (JSON.parse(raw).type === 'preview.submit') submissions++
    server.send(raw)
  })
  server.onMessage((raw) => {
    const msg = JSON.parse(raw)
    if (msg.type === 'preview.accepted') accepted = msg.actions
    if (msg.type === 'subscribed.v2') handoff = msg
    route.send(raw)
  })
})
async function cancelTurn(page) {
  const reply = page.waitForResponse(
    (r) => r.url().endsWith('/cancel') && r.request().method() === 'POST',
  )
  await page.getByRole('button', { name: 'Cancel batch' }).click()
  const response = await reply
  assert.equal(response.status(), 200)
  assert.equal((await response.json()).outcome, 'canceled')
  // Preview clearing can arrive before the canceling player's new subscription is ready.
  await expect(
    page.locator('[data-connection=ready]').getByRole('button', { name: 'Cancel batch' }),
  ).toBeDisabled({ timeout: 20000 })
}
async function expectPeerPreviews(actions) {
  const expected = Object.fromEntries(
    actions.map((action) => [action.actionId, svgTransform(action.intendedTransform)]),
  )
  await expect
    .poll(() =>
      a
        .locator('[data-preview-action]')
        .evaluateAll((nodes) =>
          Object.fromEntries(
            nodes.map((node) => [node.dataset.previewAction, node.getAttribute('transform')]),
          ),
        ),
    )
    .toEqual(expected)
}
const status = (page) => page.locator('[role=status]')
try {
  await ready(a)
  await ready(b)
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 700, height: 500 },
    { width: 375, height: 700 },
  ]) {
    await a.setViewportSize(viewport)
    await a.waitForTimeout(100)
    const coverage = await a.evaluate((definition) => {
      const groups = [...document.querySelectorAll('[data-group-id]')]
      return groups.map((group) => {
        const id = group.dataset.pieceIds
        const piece = definition.pieces.find((item) => item.pieceId === id)
        const point = new DOMPoint(
          piece.solvedPosition.x + piece.referencePoint.x,
          piece.solvedPosition.y + piece.referencePoint.y,
        ).matrixTransform(group.getScreenCTM())
        return {
          id,
          hit: document.elementFromPoint(point.x, point.y)?.closest('[data-group-id]') === group,
        }
      })
    }, fixture.definition)
    assert.equal(coverage.length, 60)
    assert.equal(new Set(coverage.map((piece) => piece.id)).size, 60)
    assert.ok(
      coverage.every((piece) => piece.hit),
      `pieces are selectable at ${JSON.stringify(viewport)}`,
    )
  }
  await a.setViewportSize({ width: 1280, height: 720 })
  const zoomIn = a.getByRole('button', { name: 'Zoom in' })
  const zoomOut = a.getByRole('button', { name: 'Zoom out' })
  const fit = a.getByRole('button', { name: 'Fit whole canvas' })
  const initialPictureWidth = await a.locator('[data-picture-overlay]').evaluate((image) => {
    return Number(image.getAttribute('width')) * image.getScreenCTM().a
  })
  for (let i = 0; i < 10 && (await zoomIn.isEnabled()); i++) await zoomIn.click()
  assert.equal(await zoomIn.isDisabled(), true)
  const pictureWidth = await a.locator('[data-picture-overlay]').evaluate((image) => {
    return Number(image.getAttribute('width')) * image.getScreenCTM().a
  })
  assert.ok(pictureWidth > initialPictureWidth * 7, 'maximum zoom enlarges the picture')
  await zoomOut.click()
  assert.equal(await zoomIn.isEnabled(), true)
  await fit.click()
  assert.equal(await zoomOut.isDisabled(), true)
  const boardBox = await a.locator('svg.board').boundingBox()
  assert.ok(boardBox)
  await a.mouse.move(boardBox.x + boardBox.width / 2, boardBox.y + boardBox.height / 2)
  await b.locator('[data-remote-cursor]').waitFor({ state: 'attached', timeout: 10000 })
  const trailing = await a.locator('svg.board').evaluate((board) => {
    const rect = board.getBoundingClientRect()
    const x = rect.x + rect.width / 2
    const y = rect.y + rect.height / 2
    for (const offset of [-30, 30])
      board.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerType: 'mouse',
          clientX: x + offset,
          clientY: y,
        }),
      )
    const position = new DOMPoint(x + 30, y).matrixTransform(board.getScreenCTM().inverse())
    return `translate(${Math.round(position.x)} ${Math.round(position.y)})`
  })
  await b.waitForFunction(
    (expected) =>
      document
        .querySelector('[data-remote-cursor]')
        ?.getAttribute('transform')
        ?.startsWith(expected),
    trailing,
    { timeout: 5000 },
  )
  await a.locator('svg.board').evaluate((board) => {
    const rect = board.getBoundingClientRect()
    for (const offset of [0, 20])
      board.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerType: 'mouse',
          clientX: rect.x + rect.width / 2 + offset,
          clientY: rect.y + rect.height / 2,
        }),
      )
    board.dispatchEvent(
      new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body }),
    )
  })
  await b.locator('[data-remote-cursor]').waitFor({ state: 'detached', timeout: 5000 })
  await b.waitForTimeout(150)
  assert.equal(await b.locator('[data-remote-cursor]').count(), 0)
  console.log('peer saw pointer in another browser session')
  await a.getByRole('button', { name: /Live chat/ }).click()
  await b.getByRole('button', { name: /Live chat/ }).click()
  await a.getByRole('textbox', { name: 'Message' }).fill('Chat survives board changes')
  await a.getByRole('button', { name: 'Send', exact: true }).click()
  await b.getByText('Chat survives board changes').waitFor()
  const original = await b.locator(`[data-group-id="${ids[0]}"]`).getAttribute('transform')
  await dragTo(a, ids[0], pieces[0], { x: 500000, y: 200000 }, true)
  await b.locator('[data-preview-action]').first().waitFor({ state: 'attached', timeout: 20000 })
  await a.locator('[data-preview-pending=false]').waitFor()
  await a.locator('svg.board').dispatchEvent('contextmenu', { button: 2 })
  assert.ok(
    (await a.locator('[data-local-ghost]').getAttribute('transform')).includes('rotate(90)'),
  )
  console.log('peer saw preview while pointer held')
  await a.mouse.up()
  await settle(a, 1)
  await b.evaluate(() => {
    window.previewObservations = []
    const main = document.querySelector('main')
    const record = () =>
      window.previewObservations.push({
        connection: main.dataset.connection,
        previews: document.querySelectorAll('[data-preview-action]').length,
      })
    record()
    new MutationObserver(record).observe(main, { attributes: true, childList: true, subtree: true })
  })
  const sourceBox = await a.locator(`[data-preview-piece-ids="${pieces[0]}"] > path`).boundingBox()
  const targetBox = await a.locator(`[data-group-id="${ids[1]}"] > path`).boundingBox()
  assert.ok(sourceBox && targetBox)
  await a.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2)
  await a.mouse.down()
  await a.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, {
    steps: 12,
  })
  await a.mouse.up()
  await status(a)
    .filter({ hasText: "That piece can't be placed there. Try another spot." })
    .waitFor()
  assert.equal(await b.locator('[data-preview-action]').count(), 1)
  const observations = await b.evaluate(() => window.previewObservations)
  assert.ok(observations.every((sample) => sample.connection === 'ready' && sample.previews === 1))
  console.log('invalid placement preserved the peer preview and connection')
  await dragTo(a, ids[1], pieces[1], { x: 800000, y: 200000 }, true)
  await b.locator(`[data-preview-piece-ids="${pieces[1]}"]`).waitFor({ state: 'attached' })
  await a.locator('svg.board').dispatchEvent('pointercancel', { pointerId: 1 })
  await a.mouse.up()
  await a.waitForFunction(
    (id) =>
      document.querySelector('.pill-count')?.textContent?.includes('1 pending') &&
      !document.querySelector('.pill-confirm')?.disabled &&
      !document.querySelector(`[data-preview-piece-ids="${id}"]`),
    pieces[1],
  )
  await b.locator(`[data-preview-piece-ids="${pieces[1]}"]`).waitFor({ state: 'detached' })
  assert.ok(await b.locator(`[data-preview-piece-ids="${pieces[0]}"]`).count())
  await cancelTurn(a)
  await b.waitForFunction(() => document.querySelectorAll('[data-preview-action]').length === 0)
  assert.equal(await b.locator(`[data-group-id="${ids[0]}"]`).getAttribute('transform'), original)
  console.log('cancel restored peer canonical position')
  await a.locator('[data-connection=ready]').waitFor()
  let undoAttempts = 0
  const rejectUndo = async (route) => {
    undoAttempts++
    await route.fulfill({
      status: 409,
      json: {
        schemaVersion: 1,
        error: {
          code: 'INVALID_ACTION',
          message: 'Undo would cause forbidden piece overlap',
          requestId: '00000000-0000-4000-8000-000000000099',
          retryable: false,
        },
      },
    })
  }
  await a.route('**/api/v1/game/turns/*/undo', rejectUndo)
  await dragTo(a, ids[0], pieces[0], { x: 500000, y: 200000 }, true)
  await b.locator(`[data-preview-piece-ids="${pieces[0]}"]`).waitFor({ state: 'attached' })
  await a.locator('[data-preview-pending=false]').waitFor()
  await a.locator('svg.board').dispatchEvent('pointercancel', { pointerId: 1 })
  await a.mouse.up()
  await status(a).filter({ hasText: 'Undo would cause forbidden piece overlap' }).waitFor()
  await a.locator('[data-connection=ready]').waitFor({ timeout: 30000 })
  await settle(a, 1)
  await a.waitForTimeout(1000)
  assert.equal(undoAttempts, 1)
  assert.ok(await b.locator(`[data-preview-piece-ids="${pieces[0]}"]`).count())
  await a.unroute('**/api/v1/game/turns/*/undo', rejectUndo)
  await cancelTurn(a)
  await b.waitForFunction(() => document.querySelectorAll('[data-preview-action]').length === 0)
  await a.locator('[data-connection=ready]').waitFor()
  await dragTo(a, ids[0], pieces[0], { x: 500000, y: 200000 })
  await settle(a, 1)
  const undoResponse = a.waitForResponse(
    (response) => response.url().includes('/undo') && response.request().method() === 'POST',
  )
  await a.getByRole('button', { name: 'Undo last change' }).click()
  assert.equal((await undoResponse).status(), 200)
  await b.waitForFunction(() => document.querySelectorAll('[data-preview-action]').length === 0)
  await a.locator('[data-connection=ready]').waitFor()
  assert.equal(await a.getByRole('button', { name: 'Rotate selected piece' }).isDisabled(), true)
  await dragTo(a, ids[0], pieces[0], { x: 500000, y: 200000 })
  await settle(a, 1)
  const beforeInterruptedMove = await b
    .locator(`[data-preview-piece-ids="${pieces[0]}"]`)
    .getAttribute('transform')
  await dragTo(a, ids[0], pieces[0], { x: 800000, y: 200000 }, true, true)
  await b.waitForFunction(
    ({ piece, before }) => {
      const value = document
        .querySelector(`[data-preview-piece-ids="${piece}"]`)
        ?.getAttribute('transform')
      return value && value !== before
    },
    { piece: pieces[0], before: beforeInterruptedMove },
  )
  await dragTo(b, ids[1], pieces[1], { x: 500000, y: 200000 })
  await settle(b, 1)
  await a.locator('svg.board').dispatchEvent('pointercancel', { pointerId: 1 })
  await a.mouse.up()
  await a.getByRole('status').filter({ hasText: 'Preview rejected:' }).waitFor({ timeout: 20000 })
  await a.locator('[data-connection=ready]').waitFor({ timeout: 20000 })
  await settle(a, 1)
  await a.waitForTimeout(1000)
  assert.equal(await a.locator('[data-connection=ready]').count(), 1)
  assert.equal(await a.getByRole('button', { name: 'Confirm changes' }).isEnabled(), true)
  assert.ok(await a.locator(`[data-preview-piece-ids="${pieces[1]}"]`).count())
  await cancelTurn(b)
  await cancelTurn(a)
  await b.waitForFunction(() => document.querySelectorAll('[data-preview-action]').length === 0)
  const targets = [
    { x: 500000, y: 200000 },
    { x: 800000, y: 200000 },
    { x: 500000, y: 600000 },
    { x: 800000, y: 600000 },
    { x: 1000000, y: 400000 },
  ]
  for (let i = 0; i < 5; i++) {
    await dragTo(b, ids[i], pieces[i], targets[i])
    await settle(b, i + 1)
    await expectPeerPreviews(accepted)
    console.log(`both players settled placement ${i + 1} of 5`)
  }
  await a.waitForFunction(() => document.querySelectorAll('[data-preview-action]').length === 5)
  console.log('five independent previews visible to peer')
  const paidIds = accepted.map((action) => action.actionId)
  for (const i of [2, 0, 4, 1, 3]) {
    const before = accepted
    const target = { x: targets[i].x + 120000, y: targets[i].y + 80000 }
    await dragTo(b, ids[i], pieces[i], target, false, true)
    await expect.poll(() => accepted[i].intendedTransform).not.toEqual(before[i].intendedTransform)
    await settle(b, 5)
    assert.deepEqual(
      accepted.map((action) => action.actionId),
      paidIds,
    )
    assert.deepEqual(accepted[i].affectedPieceIds, [pieces[i]])
    assert.deepEqual(
      accepted.filter((_, index) => index !== i),
      before.filter((_, index) => index !== i),
    )
    await expectPeerPreviews(accepted)
  }
  const edited = accepted
  const beforeSixth = submissions
  const sixth = fixture.snapshot.groups[5]
  await dragTo(b, sixth.groupId, sixth.pieceIds[0], { x: 1350000, y: 800000 })
  await status(b)
    .filter({
      hasText: 'All moves are pending. You can reposition a pending piece before confirming.',
    })
    .waitFor()
  await settle(b, 5)
  assert.equal(await a.locator(`[data-preview-piece-ids="${sixth.pieceIds[0]}"]`).count(), 0)
  assert.equal(await a.locator('[data-preview-action]').count(), 5)
  console.log('sixth move blocked; five accepted actions retained')
  assert.equal(submissions, beforeSixth)
  const previousHandoff = handoff
  await socket.close({ code: 1001, reason: 'reconnect with a full batch' })
  await b.locator('[data-connection=disconnected]').waitFor()
  await b.locator('button.reconnect').click()
  await b.locator('[data-connection=ready]').waitFor()
  await settle(b, 5)
  assert.notEqual(handoff, previousHandoff)
  assert.deepEqual(handoff.actions, edited)
  const undo = b.waitForResponse(
    (r) => r.url().endsWith('/undo') && r.request().method() === 'POST',
  )
  await b.getByRole('button', { name: 'Undo last change' }).click()
  const undone = await undo
  assert.equal(undone.status(), 200)
  const result = await undone.json()
  assert.equal(result.actionId, paidIds.at(-1))
  assert.deepEqual(result.actions, edited.slice(0, -1))
  await settle(b, 4)
  await expectPeerPreviews(result.actions)
  assert.deepEqual(await confirm(b, 1, 4), result.actions)
  await a.reload()
  await a.locator('[data-connection=ready]').waitFor()
  const persisted = await (
    await a.request.get(new URL('/api/v1/game/current', a.url()).href)
  ).json()
  assert.equal(persisted.snapshot.boardVersion, 1)
  for (const [i, id] of ids.entries()) {
    const transform = result.actions[i]?.intendedTransform ?? fixture.snapshot.groups[i].transform
    assert.deepEqual(
      persisted.snapshot.groups.find((group) => group.groupId === id).transform,
      transform,
    )
    await expect(a.locator(`[data-group-id="${id}"]`)).toHaveAttribute(
      'transform',
      svgTransform(transform),
    )
  }
  console.log(
    'five pending pieces repositioned individually; reconnect, Undo and four committed transforms verified by peer reload',
  )
  await a.getByRole('button', { name: /Live chat/ }).click()
  await dragTo(b, ids[4], pieces[4], targets[4])
  await settle(b, 1)
  await confirm(b, 2, 5)
  const sixthTransform = await b
    .locator(`[data-group-id="${sixth.groupId}"]`)
    .getAttribute('transform')
  await dragTo(b, sixth.groupId, sixth.pieceIds[0], { x: 1350000, y: 800000 })
  await status(b).filter({ hasText: 'No moves left today' }).waitFor()
  assert.equal(await b.locator('[data-local-ghost]').count(), 0)
  assert.equal(
    await b.locator(`[data-group-id="${sixth.groupId}"]`).getAttribute('transform'),
    sixthTransform,
  )
  await a.locator('[data-connection=ready]').waitFor({ timeout: 30000 })
  await b.getByText('Chat survives board changes').waitFor()
  await a.getByRole('textbox', { name: 'Message' }).fill('Still connected after confirmation')
  await a.getByRole('button', { name: 'Send', exact: true }).click()
  await b.getByText('Still connected after confirmation').waitFor()
  await a.getByRole('button', { name: 'Close chat' }).click()
  await b.getByRole('button', { name: 'Close chat' }).click()
  const saved = await Promise.all(
    ids.map((id) => b.locator(`[data-group-id="${id}"]`).getAttribute('transform')),
  )
  await a.reload()
  await a.locator('[data-connection=ready]').waitFor()
  assert.deepEqual(
    await Promise.all(
      ids.map((id) => a.locator(`[data-group-id="${id}"]`).getAttribute('transform')),
    ),
    saved,
  )
  console.log('five charged moves persisted and peer reload matched')
  // Inspect this close join at playing scale so a subpixel pointer release stays in range.
  await zoomIn.click()
  const targetTransform = await b.locator(`[data-group-id="${ids[1]}"]`).getAttribute('transform')
  const match = /translate\((-?\d+) (-?\d+)\)/.exec(targetTransform)
  assert.ok(match)
  const offsetX = 2500
  await dragTo(a, ids[0], pieces[0], { groupId: ids[1], offsetX }, true)
  // Mouse coordinates are quantized by the browser. Compare the intended grab point in
  // screen pixels, then require the peer to reproduce the owner's exact unsnapped pose.
  const ghost = a.locator('[data-local-ghost]')
  await expect
    .poll(async () => {
      const pose = await ghost.getAttribute('transform')
      const held = /translate\((-?\d+) (-?\d+)\)/.exec(pose ?? '')
      if (!held) return Infinity
      const scale = await a.locator('svg.board').evaluate((board) => board.getScreenCTM().a)
      return (
        Math.hypot(
          Number(held[1]) - Number(match[1]) - offsetX,
          Number(held[2]) - Number(match[2]),
        ) * scale
      )
    })
    .toBeLessThan(1)
  const heldTransform = await ghost.getAttribute('transform')
  assert.notEqual(heldTransform, targetTransform)
  await expect(b.locator(`[data-preview-piece-ids="${pieces[0]}"]`)).toHaveAttribute(
    'transform',
    heldTransform,
  )
  await a.mouse.up()
  await settle(a, 1)
  const joinedPreview = b.locator(`[data-preview-piece-ids*="${pieces[0]}"]`)
  await expect(joinedPreview).toHaveAttribute('data-preview-piece-ids', new RegExp(pieces[1]))
  await a.getByRole('button', { name: 'Undo last change' }).click()
  await b.waitForFunction(() => document.querySelectorAll('[data-preview-action]').length === 0)
  await a.locator('[data-connection=ready]').waitFor({ timeout: 30000 })
  await dragTo(a, ids[0], pieces[0], { groupId: ids[1] })
  await settle(a, 1)
  await confirm(a, 3, 1)
  await b.reload()
  await b.locator('[data-connection=ready]').waitFor()
  const merged = await b
    .locator('[data-group-id]')
    .evaluateAll(
      (groups, ids) =>
        groups.find((g) => ids.every((id) => g.dataset.pieceIds.split(',').includes(id)))?.dataset
          .groupId,
      pieces.slice(0, 2),
    )
  assert.ok(merged, 'merged component after reload')
  console.log('adjacent pieces joined and persisted; one move charged')
  await fit.click()
  await a.locator('[data-connection=ready]').waitFor()
  await dragTo(a, merged, pieces[0], { x: -200000, y: 0 })
  await settle(a, 1)
  await b.locator('[data-preview-piece-ids]').first().waitFor({ state: 'attached' })
  const groupPreview = await b
    .locator('[data-preview-piece-ids]')
    .first()
    .getAttribute('data-preview-piece-ids')
  assert.ok(
    pieces.slice(0, 2).every((id) => groupPreview.includes(id)),
    'whole group previewed',
  )
  const [movement] = await confirm(a, 4, 2)
  const moved = svgTransform(movement.intendedTransform)
  await expect(a.locator(`[data-group-id="${merged}"]`)).toHaveAttribute('transform', moved)
  await b.reload()
  await b.locator('[data-connection=ready]').waitFor()
  assert.equal(await b.locator(`[data-group-id="${merged}"]`).getAttribute('transform'), moved)
  console.log('connected group moved as one charged action and persisted')
  for (const angle of [0, 90000, 180000, 270000]) {
    const candidate = fixture.snapshot.groups
      .slice(5)
      .find((group) => group.transform.rotation === angle)
    assert.ok(candidate, `fixture contains ${angle} orientation`)
    await a.locator('[data-connection=ready]').waitFor()
    await a.locator(`[data-group-id="${candidate.groupId}"] > path`).click()
    await a.getByRole('button', { name: 'Rotate selected piece' }).click()
    await settle(a, 0)
    const preview = b.locator(`[data-preview-piece-ids="${candidate.pieceIds[0]}"]`)
    await preview.waitFor({ state: 'attached' })
    assert.ok(
      (await preview.getAttribute('transform')).includes(
        `rotate(${((angle + 90000) % 360000) / 1000})`,
      ),
    )
    await cancelTurn(a)
    await b.waitForFunction(() => document.querySelectorAll('[data-preview-action]').length === 0)
    await a.locator('[data-connection=ready]').waitFor()
  }
  console.log('all four initial orientations rotated and canceled')
  await a.getByRole('button', { name: /Live chat/ }).click()
  await b.getByRole('button', { name: /Live chat/ }).click()
  const displayName = await a.evaluate(
    async () => (await (await fetch('/api/v1/session', { method: 'POST' })).json()).displayName,
  )
  await a.getByRole('textbox', { name: 'Message' }).fill('A real shared message')
  await a.getByRole('button', { name: 'Send', exact: true }).click()
  await b.getByText('A real shared message').waitFor()
  assert.equal(
    await b.getByText('A real shared message').locator('..').locator('strong').textContent(),
    displayName,
  )
  await a.reload()
  await a.locator('[data-connection=ready]').waitFor()
  await a.getByRole('button', { name: /Live chat/ }).click()
  await a.getByRole('textbox', { name: 'Message' }).fill('Same player after reload')
  await a.getByRole('button', { name: 'Send', exact: true }).click()
  await b.getByText('Same player after reload').waitFor()
  assert.equal(
    await b.getByText('Same player after reload').locator('..').locator('strong').textContent(),
    displayName,
  )
  console.log('mounted chat delivered to peer')
  await a.route('**/sao-beach.jpg', (route) => route.abort())
  await a.reload()
  await status(a).filter({ hasText: 'Puzzle image is unsupported or unavailable.' }).waitFor()
  await a.locator('[data-connection=ready]').waitFor()
  assert.equal(await a.locator('.feedback').count(), 1)
  const feedback = a.locator('.feedback')
  assert.ok((await feedback.textContent()).includes('Connected to the shared board'))
  await expect(feedback).toBeVisible()
  await expect(feedback.locator('.visually-hidden')).toHaveText('Connected to the shared board')
  assert.deepEqual(errors, [])
} catch (error) {
  console.error('FAILED', error)
  console.error(
    'A',
    await status(a)
      .textContent()
      .catch(() => ''),
  )
  console.error(
    'B',
    await status(b)
      .textContent()
      .catch(() => ''),
  )
  process.exitCode = 1
} finally {
  await browser.close()
}
