import assert from 'node:assert/strict'
import { expect } from '@playwright/test'
import { closeWebTransportSessions, observeWebTransport } from './webtransport-observer.mjs'

export const origin = new URL(process.env.WORLD_JIGSAW_TEST_ORIGIN ?? 'http://127.0.0.1:5183')
if (
  origin.protocol !== 'http:' ||
  !['localhost', '127.0.0.1'].includes(origin.hostname) ||
  !origin.port ||
  ['5173', '8080', '8081'].includes(origin.port) ||
  origin.username ||
  origin.password ||
  origin.pathname !== '/' ||
  origin.search ||
  origin.hash
)
  throw new Error('Use an isolated private loopback test origin, never the live service ports')

export async function requireFreshFixture(fixture) {
  const response = await fetch(new URL('/api/v1/game/current', origin))
  assert.equal(response.status, 200)
  const current = await response.json()
  assert.equal(
    current.snapshot.puzzleId,
    fixture.snapshot.puzzleId,
    'Import the disposable fixture',
  )
  assert.equal(current.definition.checksum, fixture.definition.checksum)
  assert.equal(current.snapshot.boardVersion, 0, 'A fresh, unmodified test board is required')
}

/** Real protocol observations stay in Node, never in production objects or window globals. */
export async function watchGame(page) {
  const wire = {
    connections: 0,
    currentReads: 0,
    undoReads: 0,
    saves: [],
    incoming: [],
    outgoing: [],
    handoff: null,
    accepted: [],
    snapshot: null,
    route: null,
    turns: new Map(),
  }
  const preview = (frame) => {
    const key = frame.turnId.toLowerCase()
    let turn = wire.turns.get(key)
    if (!turn || frame.generation > turn.generation) {
      turn = { generation: frame.generation, sequence: -1, closed: false, actions: new Map() }
      wire.turns.set(key, turn)
    }
    if (frame.generation < turn.generation || turn.closed) return
    if (frame.type === 'previewCleared') {
      turn.closed = true
      turn.actions.clear()
    } else if (frame.sequence > turn.sequence) {
      turn.sequence = frame.sequence
      turn.actions.set(frame.action.actionId, frame.action)
    }
  }
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/v1/game/current') wire.currentReads++
    if (new URL(request.url()).pathname === '/api/v1/game/moves/latest') wire.undoReads++
  })
  page.on('response', async (response) => {
    if (/\/turns\/[^/]+\/save$/.test(new URL(response.url()).pathname)) {
      wire.saves.push({ payload: response.request().postDataJSON(), result: await response.json() })
    }
  })
  const sent = (frame) => {
    wire.outgoing.push(frame)
  }
  const received = (frame) => {
    wire.incoming.push(frame)
    if (frame.type === 'subscribed.v2') {
      wire.handoff = frame
      wire.snapshot = frame.snapshot
      wire.accepted = frame.actions
      wire.turns.clear()
      for (const item of frame.previews) preview(item)
    } else if (frame.type === 'preview.accepted') wire.accepted = frame.actions
    else if (frame.type === 'preview' || frame.type === 'previewCleared') preview(frame)
    else if (
      frame.type === 'boardChanged' &&
      wire.snapshot &&
      frame.boardVersion > wire.snapshot.boardVersion
    ) {
      const groups = new Map(wire.snapshot.groups.map((group) => [group.groupId, group]))
      for (const id of frame.removedGroupIds) groups.delete(id)
      for (const group of frame.groups) groups.set(group.groupId, group)
      wire.snapshot = {
        ...wire.snapshot,
        boardVersion: frame.boardVersion,
        groups: [...groups.values()],
      }
    }
  }
  // WebSocket frames are routed by Playwright. WebTransport frames are observed in the page.
  await page.routeWebSocket('**/api/v1/game/stream', (route) => {
    wire.connections++
    wire.route = route
    const server = route.connectToServer()
    route.onMessage((raw) => {
      sent(JSON.parse(String(raw)))
      server.send(raw)
    })
    server.onMessage((raw) => {
      received(JSON.parse(String(raw)))
      route.send(raw)
    })
  })
  if (process.env.WJ_INTEGRATION_TRANSPORT === 'webtransport') {
    await observeWebTransport(page, (event) => {
      if (event.type === 'open') wire.connections++
      else if (event.type === 'in') received(event.frame)
      else sent(event.frame)
    })
    wire.disconnect = (code, reason) => closeWebTransportSessions(page, code, reason)
  } else {
    wire.disconnect = (code, reason) => wire.route.close({ code, reason })
  }
  wire.actions = () => [...wire.turns.values()].flatMap((turn) => [...turn.actions.values()])
  wire.pose = (pieceId) => {
    const action = wire.actions().findLast((item) => item.affectedPieceIds.includes(pieceId))
    if (action) return action.intendedTransform
    const group = wire.snapshot?.groups.find((item) => item.pieceIds.includes(pieceId))
    assert.ok(group, `No server pose for piece ${pieceId}`)
    return group.transform
  }
  wire.metrics = () => ({
    connections: wire.connections,
    currentReads: wire.currentReads,
    undoReads: wire.undoReads,
    resyncs: wire.incoming.filter((frame) => frame.type === 'resyncRequired').length,
    draftUpdates: wire.incoming.filter((frame) => frame.type === 'draft.updated').length,
    previews: wire.incoming.filter((frame) => frame.type === 'preview').length,
    acknowledgments: wire.incoming.filter((frame) => frame.type === 'preview.accepted').length,
  })
  return wire
}

export async function ready(page, navigate = true) {
  if (navigate) await page.goto(origin.href)
  await page.locator('#app[data-connection=ready]').waitFor({ timeout: 30000 })
  await expect(page.locator('canvas#board')).toBeVisible()
  const fit = page.getByRole('button', { name: 'Fit whole canvas' })
  if (await fit.isEnabled()) await fit.click()
  await page.waitForFunction(() => {
    const canvas = document.querySelector('canvas#board')
    return canvas?.width > 0 && canvas?.height > 0
  })
  await page.waitForFunction(() => {
    const picture = document.querySelector('#reference-image')
    return picture?.complete && picture.naturalWidth > 0
  })
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  )
}

export async function settle(page, used) {
  await expect(page.locator('#app')).toHaveAttribute('data-connection', 'ready', { timeout: 20000 })
  await expect(page.locator('#app')).toHaveAttribute('data-preview-pending', 'false')
  await expect.poll(async () => (await currentGame(page)).allowance.used).toBe(used)
  await expect(page.locator('#remaining')).toHaveText(`${5 - used} left`)
  await expect(page.locator('#dots i:not(.available)')).toHaveCount(used)
  await expect(page.locator('#save-status')).toHaveText('Moves save automatically')
  await expect(page.locator('#confirm')).toHaveCount(0)
}

export async function saved(page, wire, boardVersion, used) {
  await expect
    .poll(() => wire.saves.at(-1)?.result.boardVersion, { timeout: 20000 })
    .toBe(boardVersion)
  const { result, payload } = wire.saves.at(-1)
  assert.equal(result.outcome, 'confirmed')
  assert.deepEqual(result.allowance, { limit: 5, used, remaining: 5 - used })
  await settle(page, used)
  return payload.actions
}

export async function undoSaved(page, used) {
  await expect(page.locator('#undo')).toBeEnabled()
  const { result, payload } = await command(page, 'Undo last change', 'undo')
  assert.equal(result.outcome, 'confirmed')
  await settle(page, used)
  return { result, payload }
}

/** Independent fit/centered-zoom camera: fixture bounds and the CSS canvas rectangle only. */
export async function camera(definition, page, zoom = 1) {
  const box = await page.locator('canvas#board').boundingBox()
  assert.ok(box && box.width > 0 && box.height > 0)
  const { min, max } = definition.workspace
  const scale = Math.min(box.width / (max.x - min.x), box.height / (max.y - min.y)) * zoom
  return {
    box,
    scale,
    screen: (point) => ({
      x: box.x + box.width / 2 + (point.x - (min.x + max.x) / 2) * scale,
      y: box.y + box.height / 2 + (point.y - (min.y + max.y) / 2) * scale,
    }),
  }
}

export function referencePoint(definition, pieceId, pose) {
  const piece = definition.pieces.find((item) => item.pieceId === pieceId)
  assert.ok(piece)
  const x = piece.solvedPosition.x + piece.referencePoint.x
  const y = piece.solvedPosition.y + piece.referencePoint.y
  const radians = (pose.rotation * Math.PI) / 180000
  return {
    x: x * Math.cos(radians) - y * Math.sin(radians) + pose.translation.x,
    y: x * Math.sin(radians) + y * Math.cos(radians) + pose.translation.y,
  }
}

export async function dragPiece(
  definition,
  page,
  wire,
  pieceId,
  target,
  { hold = false, zoom = 1, expectPickup = true } = {},
) {
  const view = await camera(definition, page, zoom)
  const start = view.screen(referencePoint(definition, pieceId, wire.pose(pieceId)))
  const world = target.transform ? referencePoint(definition, pieceId, target.transform) : target
  const end = view.screen({ x: world.x + (target.offsetX ?? 0), y: world.y })
  for (const point of [start, end]) {
    assert.ok(point.x > view.box.x && point.x < view.box.x + view.box.width, 'drag x is in canvas')
    assert.ok(point.y > view.box.y && point.y < view.box.y + view.box.height, 'drag y is in canvas')
    assert.equal(
      await page.evaluate(
        ({ x, y }) => document.elementFromPoint(x, y) === document.querySelector('canvas#board'),
        point,
      ),
      true,
      'drag point is not obstructed by a panel or control',
    )
  }
  await page.mouse.click(start.x, start.y)
  await expect(page.locator('canvas#board')).toHaveAttribute('data-holding', String(expectPickup))
  if (expectPickup) {
    await expect(page.locator('#hold-hint')).toContainText('Click to drop')
    await expect(page.locator('#hold-hint')).toBeVisible()
  } else await expect(page.locator('#hold-hint')).toBeHidden()
  await page.mouse.move(end.x, end.y, { steps: 12 })
  await expect(page.locator('canvas#board')).toHaveAttribute('data-holding', String(expectPickup))
  if (!hold) {
    await page.mouse.click(end.x, end.y)
    await expect(page.locator('canvas#board')).toHaveAttribute('data-holding', 'false')
    await expect(page.locator('#hold-hint')).toBeHidden()
  }
  return { start, end }
}

export async function pixelPatch(definition, page, point, zoom = 1) {
  const position = (await camera(definition, page, zoom)).screen(point)
  return page.locator('canvas#board').evaluate((canvas, position) => {
    const box = canvas.getBoundingClientRect()
    const x = Math.round(((position.x - box.left) * canvas.width) / box.width)
    const y = Math.round(((position.y - box.top) * canvas.height) / box.height)
    return [...canvas.getContext('2d').getImageData(x - 3, y - 3, 7, 7).data]
  }, position)
}

export function pixelDifference(first, second) {
  assert.equal(first.length, second.length)
  return (
    first.reduce((sum, value, index) => sum + Math.abs(value - second[index]), 0) / first.length
  )
}

export async function expectPeerPreviews(wire, actions) {
  const sorted = (items) => [...items].sort((a, b) => a.actionId.localeCompare(b.actionId))
  await expect.poll(() => sorted(wire.actions()), { timeout: 15000 }).toEqual(sorted(actions))
}

export async function currentGame(page) {
  const response = await page.request.get(new URL('/api/v1/game/current', origin).href)
  assert.equal(response.status(), 200)
  return response.json()
}

export async function command(page, name, endpoint) {
  const reply = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith(`/${endpoint}`) &&
      response.request().method() === 'POST',
  )
  await page.getByRole('button', { name, exact: true }).click()
  const response = await reply
  assert.equal(response.status(), 200, `${endpoint}: ${await response.text()}`)
  return { result: await response.json(), payload: response.request().postDataJSON() }
}
