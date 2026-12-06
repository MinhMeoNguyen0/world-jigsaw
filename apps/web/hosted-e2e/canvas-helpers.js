import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { expect } from '@playwright/test'

export const fixture = JSON.parse(
  readFileSync(
    new URL('../../../packages/generator/fixtures/hoi-an-expanded-60.json', import.meta.url),
    'utf8',
  ),
)
const cameraZoom = new WeakMap()

// CI creates its own disposable stack on 5173. A temporary Playwright config can
// select another loopback port for local validation without touching that stack.
export function testOrigin(testInfo) {
  const origin = new URL(testInfo.project.use.baseURL)
  assert.ok(
    origin.protocol === 'http:' &&
      ['localhost', '127.0.0.1'].includes(origin.hostname) &&
      origin.port &&
      !origin.username &&
      !origin.password &&
      origin.pathname === '/' &&
      !origin.search &&
      !origin.hash,
    'The hosted CI harness requires its disposable loopback fixture stack',
  )
  return origin.href
}

export async function currentGame(page) {
  const response = await page.request.get(new URL('/api/v1/game/current', page.url()).href)
  expect(response.ok()).toBe(true)
  return response.json()
}

export async function requireFreshFixture(page) {
  const game = await currentGame(page)
  expect(game.snapshot.puzzleId).toBe(fixture.snapshot.puzzleId)
  expect(game.definition.checksum).toBe(fixture.definition.checksum)
  expect(game.snapshot.boardVersion).toBe(0)
  return game
}

/** Observe only genuine frames; held frames and everything after them stay ordered. */
export async function watchGame(page) {
  const wire = {
    incoming: [],
    outgoing: [],
    delivered: [],
    receipts: [],
    saves: [],
    handoff: null,
    snapshot: null,
    route: null,
    queued: [],
    heldType: null,
    turns: new Map(),
  }
  const preview = (event) => {
    const key = event.turnId.toLowerCase()
    let turn = wire.turns.get(key)
    if (!turn || event.generation > turn.generation) {
      turn = { generation: event.generation, sequence: -1, closed: false, actions: new Map() }
      wire.turns.set(key, turn)
    }
    if (event.generation < turn.generation || turn.closed) return
    if (event.type === 'previewCleared') {
      turn.closed = true
      turn.actions.clear()
    } else if (event.sequence > turn.sequence) {
      turn.sequence = event.sequence
      turn.actions.set(event.action.actionId, event.action)
    }
  }
  const deliver = ({ route, raw, event }) => {
    wire.delivered.push({ at: Date.now(), event })
    if (event.type === 'subscribed.v2') {
      wire.handoff = event
      wire.snapshot = event.snapshot
      wire.turns.clear()
      for (const item of event.previews) preview(item)
    } else if (event.type === 'preview.accepted') wire.receipts.push(event)
    else if (event.type === 'preview' || event.type === 'previewCleared') preview(event)
    else if (
      event.type === 'boardChanged' &&
      wire.snapshot &&
      event.boardVersion > wire.snapshot.boardVersion
    ) {
      const groups = new Map(wire.snapshot.groups.map((group) => [group.groupId, group]))
      for (const id of event.removedGroupIds) groups.delete(id)
      for (const group of event.groups) groups.set(group.groupId, group)
      wire.snapshot = {
        ...wire.snapshot,
        boardVersion: event.boardVersion,
        groups: [...groups.values()],
      }
    }
    route.send(raw)
  }
  page.on('response', async (response) => {
    if (/\/turns\/[^/]+\/save$/.test(new URL(response.url()).pathname))
      wire.saves.push(await response.json())
  })
  await page.routeWebSocket('**/api/v1/game/stream', (route) => {
    wire.route = route
    const server = route.connectToServer()
    server.onMessage((raw) => {
      const event = JSON.parse(String(raw))
      wire.incoming.push({ at: Date.now(), event })
      const entry = { route, raw, event }
      if (event.type === wire.heldType || wire.queued.length) wire.queued.push(entry)
      else deliver(entry)
    })
    route.onMessage((raw) => {
      wire.outgoing.push({ at: Date.now(), event: JSON.parse(String(raw)) })
      server.send(raw)
    })
  })
  wire.hold = (type) => {
    assert.equal(wire.queued.length, 0)
    wire.heldType = type
  }
  wire.release = () => {
    wire.heldType = null
    const queue = wire.queued.splice(0)
    for (const entry of queue) deliver(entry)
  }
  wire.actions = () => [...wire.turns.values()].flatMap((turn) => [...turn.actions.values()])
  wire.pose = (pieceId) => {
    const action = wire.actions().findLast((item) => item.affectedPieceIds.includes(pieceId))
    if (action) return action.intendedTransform
    const group = wire.snapshot?.groups.find((item) => item.pieceIds.includes(pieceId))
    assert.ok(group, `No server pose for ${pieceId}`)
    return group.transform
  }
  wire.submissions = () => wire.outgoing.filter(({ event }) => event.type === 'preview.submit')
  wire.evidence = () => ({
    incoming: wire.incoming,
    delivered: wire.delivered,
    outgoing: wire.outgoing,
    held: wire.queued.map(({ event }) => event),
  })
  return wire
}

export async function frames(page, count = 2) {
  await page.evaluate(
    (count) =>
      new Promise((resolve) => {
        const next = () => (--count <= 0 ? resolve() : requestAnimationFrame(next))
        requestAnimationFrame(next)
      }),
    count,
  )
}

export async function ready(page, origin) {
  if (origin) await page.goto(origin)
  await expect(page.locator('#app')).toHaveAttribute('data-connection', 'ready', { timeout: 30000 })
  await expect(page.locator('canvas#board')).toBeVisible()
  await fitCanvas(page)
  // Turn off the optional reference underlay so a stray canonical/ghost copy
  // cannot hide in the faint full image during our pixel assertions.
  if ((await page.locator('#picture').getAttribute('aria-pressed')) === 'true')
    await page.locator('#picture').click()
  await page.waitForFunction(() => {
    const canvas = document.querySelector('canvas#board')
    const picture = document.querySelector('#reference-image')
    return canvas?.width > 0 && canvas.height > 0 && picture?.complete && picture.naturalWidth > 0
  })
  await frames(page)
}

export async function fitCanvas(page) {
  const fit = page.getByRole('button', { name: 'Fit whole canvas', exact: true })
  if (await fit.isEnabled()) await fit.click()
  cameraZoom.set(page, 1)
  await frames(page)
}

export async function joinPrecision(page) {
  await fitCanvas(page)
  // Align neighboring cells at a readable scale through the public centered
  // zoom controls, without reading or changing renderer internals.
  await page.locator('#zoom-in').click()
  await page.locator('#zoom-in').click()
  cameraZoom.set(page, 1.8 * 1.8)
  await frames(page)
}

export async function settled(page, wire, previousReceipts) {
  if (previousReceipts !== undefined)
    await expect
      .poll(() => wire.receipts.length, { timeout: 20000 })
      .toBeGreaterThan(previousReceipts)
  await expect(page.locator('#app')).toHaveAttribute('data-connection', 'ready', { timeout: 20000 })
  await expect(page.locator('#app')).toHaveAttribute('data-preview-pending', 'false')
  await expect(page.locator('#move-counts')).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('#confirm')).toHaveCount(0)
  await frames(page)
}

// Independent geometry: no renderer/controller imports or application debug state.
export function referencePoint(pieceId, transform) {
  const piece = fixture.definition.pieces.find((item) => item.pieceId === pieceId)
  assert.ok(piece)
  const x = piece.solvedPosition.x + piece.referencePoint.x
  const y = piece.solvedPosition.y + piece.referencePoint.y
  const angle = (transform.rotation * Math.PI) / 180000
  return {
    x: x * Math.cos(angle) - y * Math.sin(angle) + transform.translation.x,
    y: x * Math.sin(angle) + y * Math.cos(angle) + transform.translation.y,
  }
}

export async function camera(page) {
  const box = await page.locator('canvas#board').boundingBox()
  assert.ok(box && box.width > 0 && box.height > 0)
  const { min, max } = fixture.definition.workspace
  const scale =
    Math.min(box.width / (max.x - min.x), box.height / (max.y - min.y)) *
    (cameraZoom.get(page) ?? 1)
  return {
    scale,
    screen: (point) => ({
      x: box.x + box.width / 2 + (point.x - (min.x + max.x) / 2) * scale,
      y: box.y + box.height / 2 + (point.y - (min.y + max.y) / 2) * scale,
    }),
    contains: (point) =>
      point.x > box.x &&
      point.x < box.x + box.width &&
      point.y > box.y &&
      point.y < box.y + box.height,
  }
}

export async function points(page, wire, pieceId, target) {
  const view = await camera(page)
  const pose = wire.pose(pieceId)
  const source = referencePoint(pieceId, pose)
  const destination = target.transform ? referencePoint(pieceId, target.transform) : target
  const start = view.screen(source)
  const end = view.screen(destination)
  assert.ok(
    view.contains(start) && view.contains(end),
    'Both drag points must be inside the canvas',
  )
  return {
    start,
    end,
    transform: {
      rotation: pose.rotation,
      translation: {
        x: pose.translation.x + destination.x - source.x,
        y: pose.translation.y + destination.y - source.y,
      },
    },
  }
}

export async function expectHolding(page, holding) {
  await expect(page.locator('canvas#board')).toHaveAttribute('data-holding', String(holding))
  const cue = page.locator('#hold-hint')
  if (holding) {
    await expect(cue).toContainText('Click to drop')
    await expect(cue).toBeVisible()
  } else await expect(cue).toBeHidden()
}

export async function drag(page, wire, pieceId, target, { hold = false, wait = true } = {}) {
  const previous = wire.receipts.length
  const saves = wire.saves.length
  const result = await points(page, wire, pieceId, target)
  await page.mouse.click(result.start.x, result.start.y)
  await expectHolding(page, true)
  await page.mouse.move(result.end.x, result.end.y, { steps: 12 })
  await expectHolding(page, true)
  if (!hold) {
    await page.mouse.click(result.end.x, result.end.y)
    await expectHolding(page, false)
  }
  if (wait) {
    if (hold) {
      await expect.poll(() => wire.receipts.length, { timeout: 20000 }).toBeGreaterThan(previous)
      await expect(page.locator('#app')).toHaveAttribute('data-preview-pending', 'false')
    } else {
      await settled(page, wire, previous)

      await expect.poll(() => wire.saves.length, { timeout: 20000 }).toBeGreaterThan(saves)
      expect(wire.saves.at(-1).outcome).toBe('confirmed')
      await expect(page.locator('#save-status')).toHaveText('Moves save automatically')
      await expect(page.locator('#app')).toHaveAttribute('data-connection', 'ready')
    }
  }
  return result
}

export async function pixels(page, worldPoints) {
  const view = await camera(page)
  return page.locator('canvas#board').evaluate((canvas, points) => {
    const box = canvas.getBoundingClientRect()
    return points.map((point) => {
      const x = Math.round(((point.x - box.left) * canvas.width) / box.width)
      const y = Math.round(((point.y - box.top) * canvas.height) / box.height)
      return [...canvas.getContext('2d').getImageData(x - 1, y - 1, 3, 3).data]
    })
  }, worldPoints.map(view.screen))
}

export function difference(first, second) {
  assert.equal(first.length, second.length)
  return (
    first.reduce((sum, value, index) => sum + Math.abs(value - second[index]), 0) / first.length
  )
}

export async function expectPixels(page, worldPoints, expected, tolerance = 2) {
  await expect
    .poll(
      async () => {
        const actual = await pixels(page, worldPoints)
        return Math.max(...actual.map((patch, index) => difference(patch, expected[index])))
      },
      { timeout: 15000 },
    )
    .toBeLessThan(tolerance)
}

export async function expectPainted(page, worldPoints, background) {
  await expect
    .poll(
      async () =>
        Math.min(
          ...(await pixels(page, worldPoints)).map((patch) => difference(patch, background)),
        ),
      { timeout: 15000 },
    )
    .toBeGreaterThan(5)
}

export async function expectRetained(handle) {
  expect(
    await handle.evaluate(
      (canvas) =>
        canvas.isConnected &&
        canvas === document.querySelector('canvas#board') &&
        canvas.width > 0 &&
        canvas.height > 0,
    ),
  ).toBe(true)
}

/** Sample actual pixels once per frame, retaining the original Canvas node. */
export async function observeCanvas(page, worldPoints) {
  const view = await camera(page)
  await page.evaluate((points) => {
    const canvas = document.querySelector('canvas#board')
    const samples = []
    const probe = { samples, frame: 0, canvas }
    window.hostedCanvasProbe = probe
    const sample = () => {
      const box = canvas.getBoundingClientRect()
      const root = document.querySelector('#app')
      samples.push({
        at: performance.now(),
        connection: root?.dataset.connection,
        pending: root?.dataset.previewPending,
        retained: canvas.isConnected && canvas === document.querySelector('canvas#board'),
        pixels: points.map((point) => {
          const x = Math.round(((point.x - box.left) * canvas.width) / box.width)
          const y = Math.round(((point.y - box.top) * canvas.height) / box.height)
          return [...canvas.getContext('2d').getImageData(x - 1, y - 1, 3, 3).data]
        }),
      })
      probe.frame = requestAnimationFrame(sample)
    }
    probe.frame = requestAnimationFrame(sample)
  }, worldPoints.map(view.screen))
  return () =>
    page.evaluate(() => {
      const probe = window.hostedCanvasProbe
      cancelAnimationFrame(probe.frame)
      delete window.hostedCanvasProbe
      return probe.samples
    })
}

export async function command(page, label, endpoint) {
  const pending = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith(`/${endpoint}`) &&
      response.request().method() === 'POST',
  )
  await page.getByRole('button', { name: label, exact: true }).click()
  const response = await pending
  expect(response.ok(), await response.text()).toBe(true)
  return response.json()
}

export const previewIds = (wire) =>
  [...new Set(wire.actions().flatMap((action) => action.affectedPieceIds))].sort()
