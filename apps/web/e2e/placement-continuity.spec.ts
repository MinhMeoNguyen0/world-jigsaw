/// <reference lib="dom" />
import { expect, test, type Page, type Route, type WebSocketRoute } from '@playwright/test'
import {
  validate,
  type Action,
  type Point,
  type Preview,
  type PreviewAcceptedV2,
  type PreviewSubmit,
  type SubscribedV2,
  type Turn,
} from '@world-jigsaw/contracts'
import fixture from '../../../packages/generator/fixtures/hoi-an-compact-60.json' with { type: 'json' }

test.use({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
  reducedMotion: 'no-preference',
})

const allowance = { limit: 5, used: 0, remaining: 5 } satisfies SubscribedV2['allowance']
if (!validate('Snapshot', fixture.snapshot).valid) throw new Error('Invalid fixture snapshot')
const snapshot = fixture.snapshot as SubscribedV2['snapshot']
const turn: Turn = {
  schemaVersion: 1,
  puzzleId: fixture.snapshot.puzzleId,
  turnId: 'a62ae43d-9e3c-4ba2-9fb2-d980cf28b511',
  turnRevision: 0,
  generation: 0,
  expiresAt: '2030-01-01T12:05:00Z',
  boardVersion: fixture.snapshot.boardVersion,
}

async function openBoard(page: Page, hasTurn = true) {
  const errors: Error[] = []
  const unexpected: string[] = []
  const submissions: PreviewSubmit[] = []
  let ownTurn = hasTurn ? turn : null
  let actions: Action[] = []
  let revision = 0
  let stream: WebSocketRoute | null = null
  let begin: Route | null = null
  let handoff: Route | null = null
  let holdCurrent = false
  page.on('pageerror', (error) => errors.push(error))
  const game = () => ({
    schemaVersion: 1,
    day: '2030-01-01',
    serverTime: '2030-01-01T12:00:00Z',
    endsAt: '2030-01-02T00:00:00Z',
    ...fixture,
    snapshot,
    allowance,
    ownTurn,
  })
  // All API traffic stays in this fixture, including unexpected mutations.
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    switch (path) {
      case '/api/v1/session':
        await route.fulfill({
          json: { schemaVersion: 1, displayName: 'Calm Otter', expiresAt: '2030-01-02T00:00:00Z' },
        })
        break
      case '/api/v1/game/moves/latest':
        await route.fulfill({
          json: { schemaVersion: 1, puzzleId: turn.puzzleId, commandId: null },
        })
        break
      case `/api/v1/game/turns/${turn.turnId}/save`:
        // The accepted final pose must remain visible if the durable reply is lost.
        await route.abort('failed')
        break
      case '/api/v1/game/current':
        if (holdCurrent) handoff = route
        else await route.fulfill({ json: game() })
        break
      case '/api/v1/game/presence':
        await route.fulfill({
          json: { schemaVersion: 1, puzzleId: turn.puzzleId, players: [] },
        })
        break
      case '/api/v1/game/turns':
        expect(route.request().method()).toBe('POST')
        begin = route
        break
      case `/api/v1/game/turns/${turn.turnId}/summary`:
        await route.fulfill({
          json: {
            schemaVersion: 1,
            puzzleId: turn.puzzleId,
            turnId: turn.turnId,
            generation: 0,
            draftRevision: revision,
            pendingMoves: actions.length,
            chargedActionIds: actions.map((action) => action.actionId),
            movementCosts: actions.map((action) => ({
              actionId: action.actionId,
              additionalMoves: 0,
            })),
          },
        })
        break
      case '/api/v1/game/realtime-ticket':
        // 404 means no WebTransport endpoint: this fixture exercises the WebSocket stream.
        await route.fulfill({ status: 404, body: '' })
        break
      case '/api/v1/chat/stream':
        await route.fulfill({ status: 503, body: '' })
        break
      default:
        unexpected.push(`${route.request().method()} ${path}`)
        await route.abort()
    }
  })
  await page.routeWebSocket('**/api/v1/game/stream', (socket) => {
    stream = socket
    socket.onMessage((raw) => {
      const message: unknown = JSON.parse(String(raw))
      if (validate('SubscribeV2', message).valid) {
        socket.send(
          JSON.stringify({
            schemaVersion: 1,
            type: 'subscribed.v2',
            snapshot,
            watermark: fixture.snapshot.boardVersion,
            previews: [],
            allowance,
            ownTurn,
            actions,
            nextSequence: revision,
            draftRevision: ownTurn ? revision : null,
          } satisfies SubscribedV2),
        )
      } else if (validate('PreviewSubmit', message).valid) {
        submissions.push(message as PreviewSubmit)
      }
    })
  })
  await page.clock.install()
  await page.goto('/')
  await expect(page.locator('#app')).toHaveAttribute('data-connection', 'ready')
  await page.locator('#picture').click()
  await page.evaluate(async () => {
    await document.fonts.ready
    const image = document.querySelector('#reference-image')
    if (!(image instanceof HTMLImageElement)) throw new Error('Missing reference image')
    await image.decode()
  })
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000)
  await page.clock.runFor(32)
  return {
    errors,
    unexpected,
    async nextPreview() {
      await expect.poll(() => submissions.length).toBeGreaterThan(0)
      const submission = submissions.shift()
      if (!submission) throw new Error('Missing preview submission')
      return submission
    },
    async accept(submission: PreviewSubmit) {
      actions = [
        ...actions.filter((action) => action.actionId !== submission.action.actionId),
        submission.action,
      ]
      revision++
      if (!stream) throw new Error('Missing game stream')
      stream.send(
        JSON.stringify({
          schemaVersion: 1,
          type: 'preview.accepted',
          puzzleId: turn.puzzleId,
          turnId: turn.turnId,
          generation: 0,
          sequence: submission.sequence,
          actionId: submission.action.actionId,
          actions,
          draftRevision: revision,
        } satisfies PreviewAcceptedV2),
      )
      await expect(page.locator('#app')).toHaveAttribute('data-preview-pending', 'false')
    },
    echo(submission: PreviewSubmit) {
      if (!stream) throw new Error('Missing game stream')
      stream.send(
        JSON.stringify({
          schemaVersion: 1,
          type: 'preview',
          puzzleId: turn.puzzleId,
          turnId: turn.turnId,
          generation: 0,
          sequence: submission.sequence,
          action: submission.action,
          expiresAt: turn.expiresAt,
        } satisfies Preview),
      )
    },
    async beginTurn() {
      await expect.poll(() => begin !== null).toBe(true)
      if (!begin) throw new Error('Missing begin request')
      ownTurn = turn
      holdCurrent = true
      await begin.fulfill({ json: turn })
      await expect.poll(() => handoff !== null).toBe(true)
      await expect(page.locator('#app')).toHaveAttribute('data-connection', 'resyncing')
    },
    async finishBegin() {
      if (!handoff) throw new Error('Missing resync request')
      holdCurrent = false
      await handoff.fulfill({ json: game() })
      await expect(page.locator('#app')).toHaveAttribute('data-connection', 'ready')
    },
  }
}

async function boardPoints(page: Page) {
  const box = await page.locator('canvas#board').boundingBox()
  if (!box) throw new Error('Missing Canvas bounds')
  const { min, max } = fixture.definition.workspace
  const scale = Math.min(box.width / (max.x - min.x), box.height / (max.y - min.y))
  const screen = (point: Point) => ({
    x: box.x + box.width / 2 + (point.x - (min.x + max.x) / 2) * scale,
    y: box.y + box.height / 2 + (point.y - (min.y + max.y) / 2) * scale,
  })
  const sources = fixture.snapshot.groups.slice(0, 2).map((group) => {
    const piece = fixture.definition.pieces.find((item) => item.pieceId === group.pieceIds[0])
    if (!piece) throw new Error('Missing fixture piece')
    const x = piece.solvedPosition.x + piece.referencePoint.x
    const y = piece.solvedPosition.y + piece.referencePoint.y
    const angle = (group.transform.rotation * Math.PI) / 180000
    return screen({
      x: x * Math.cos(angle) - y * Math.sin(angle) + group.transform.translation.x,
      y: x * Math.sin(angle) + y * Math.cos(angle) + group.transform.translation.y,
    })
  })
  const [first, second] = sources
  if (!first || !second) throw new Error('Missing fixture sources')
  return {
    first,
    second,
    older: screen({ x: 350000, y: 250000 }),
    final: screen({ x: 650000, y: 650000 }),
    other: screen({ x: 1050000, y: 300000 }),
  }
}

async function pixels(page: Page, points: Point[], radius = 20) {
  return page.locator('canvas#board').evaluate(
    (node, { points, radius }) => {
      if (!(node instanceof HTMLCanvasElement)) throw new Error('Missing Canvas')
      const context = node.getContext('2d')
      if (!context) throw new Error('Missing Canvas context')
      const box = node.getBoundingClientRect()
      return points.map((point) => {
        const x = Math.round(((point.x - box.left) * node.width) / box.width)
        const y = Math.round(((point.y - box.top) * node.height) / box.height)
        return Array.from(
          context.getImageData(x - radius, y - radius, radius * 2 + 1, radius * 2 + 1).data,
        )
      })
    },
    { points, radius },
  )
}

async function frames(page: Page, points: Point[]) {
  const samples = []
  // Time is paused before the transition: include its very first paint, then
  // every frame across the renderer's correction window. No eventual-pixel poll.
  for (let frame = 0; frame < 8; frame++) {
    await page.clock.runFor(16)
    samples.push(await pixels(page, points))
  }
  return samples
}

function expectUnchanged(samples: number[][][], expected: number[][]) {
  for (const [frame, patches] of samples.entries()) {
    expect(
      patches.map(
        (patch, index) =>
          patch.filter((value, offset) => value !== expected[index]?.[offset]).length,
      ),
      `changed Canvas channels in frame ${String(frame + 1)}`,
    ).toEqual(expected.map(() => 0))
  }
}

for (const echo of ['missing', 'older']) {
  test(`unknown automatic save keeps its final pixels with a ${echo} preview echo`, async ({
    page,
  }) => {
    const wire = await openBoard(page)
    const points = await boardPoints(page)
    const destinations = [points.older, points.final]
    const background = await pixels(page, destinations)
    await page.mouse.click(points.first.x, points.first.y)
    await expect(page.locator('canvas#board')).toHaveAttribute('data-holding', 'true')
    await page.mouse.move(points.older.x, points.older.y)
    const earlier = await wire.nextPreview()
    await page.clock.runFor(16)
    await wire.accept(earlier)
    await page.mouse.move(points.final.x, points.final.y)
    await page.mouse.click(points.final.x, points.final.y)
    const dropped = await wire.nextPreview()
    expect(dropped.action.actionId).toBe(earlier.action.actionId)
    expect(dropped.action.intendedTransform).not.toEqual(earlier.action.intendedTransform)
    await expect(page.locator('canvas#board')).toHaveAttribute('data-holding', 'false')
    await page.clock.runFor(16)
    await wire.accept(dropped)
    if (echo === 'older') wire.echo(earlier)
    const afterAck = await frames(page, destinations)
    const last = afterAck.at(-1)
    if (!last) throw new Error('Missing painted frames')
    expect(last[0], 'old preview location must stay empty').toEqual(background[0])
    expect(last[1], 'piece must occupy the final location').not.toEqual(background[1])
    expectUnchanged(afterAck, last)
    const [source] = await pixels(page, [points.first], 1)
    expect(source?.filter((_, index) => index % 4 === 3)).toEqual(Array<number>(9).fill(0))

    await expect(page.locator('#retry-save')).toBeVisible()
    await expect(page.locator('#undo')).toBeDisabled()
    await page.mouse.click(points.second.x, points.second.y)
    await expect(page.locator('canvas#board')).toHaveAttribute('data-holding', 'false')
    expectUnchanged(await frames(page, destinations), last)
    expect(wire.unexpected).toEqual([])
    expect(wire.errors).toEqual([])
  })
}

test('first move stays visible through the initial begin-turn resync', async ({ page }) => {
  const wire = await openBoard(page, false)
  const points = await boardPoints(page)
  await page.mouse.click(points.first.x, points.first.y)
  await page.mouse.move(points.older.x, points.older.y)
  await page.clock.runFor(16)
  const held = await pixels(page, [points.first, points.older])
  await wire.beginTurn()
  expectUnchanged(await frames(page, [points.first, points.older]), held)
  await page.mouse.move(points.final.x, points.final.y)
  await page.clock.runFor(16)
  const moved = await pixels(page, [points.first, points.older, points.final])
  expect(moved[1]).not.toEqual(held[1])
  await page.mouse.click(points.final.x, points.final.y)
  await expect(page.locator('canvas#board')).toHaveAttribute('data-holding', 'false')
  expectUnchanged(await frames(page, [points.first, points.older, points.final]), moved)
  await wire.finishBegin()
  await wire.nextPreview()
  expectUnchanged(await frames(page, [points.first, points.older, points.final]), moved)
  expect(wire.unexpected).toEqual([])
  expect(wire.errors).toEqual([])
})
