/// <reference lib="dom" />
import { expect, test } from '@playwright/test'
import type { Turn } from '@world-jigsaw/contracts'
import fixture from '../../../packages/generator/fixtures/hoi-an-compact-60.json' with { type: 'json' }

// Unhandled reads and mutations stay inside the fixture, never the local services.
test.beforeEach(async ({ page }) => {
  await page.route('**/api/**', async (route) => {
    await route.fulfill({ status: 503, body: '' })
  })
})

test.use({ hasTouch: true })
const allowance = { limit: 5, used: 0, remaining: 5 }
const viewports = [
  [1365, 768],
  [390, 844],
  [320, 568],
  [768, 1024],
  [800, 961],
  [1920, 720],
  [1440, 900],
  [700, 500],
  [375, 700],
  [320, 300],
  [350, 320],
  [374, 320],
  [375, 320],
  [376, 320],
  [399, 320],
  [400, 320],
  [460, 320],
  [461, 320],
  [700, 320],
  [400, 399],
  [400, 400],
  [400, 401],
  [700, 400],
  [700, 401],
] as const

for (const [width, height] of viewports) {
  test(`Canvas pieces and controls work at ${String(width)}x${String(height)}`, async ({
    page,
  }) => {
    const errors: Error[] = []
    const turnRequests: string[] = []
    let ownTurn: Turn | null = null
    let invalidate: () => void = () => {
      throw new Error('Game stream has not connected')
    }
    page.on('pageerror', (error) => errors.push(error))
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/game/turns')
        turnRequests.push(request.url())
    })
    await page.setViewportSize({ width, height })
    await page.route('**/api/v1/session', (route) =>
      route.fulfill({
        json: {
          schemaVersion: 1,
          displayName: 'Calm Otter 392bc041',
          expiresAt: '2030-01-02T00:00:00Z',
        },
      }),
    )
    await page.route('**/api/v1/game/current', (route) =>
      route.fulfill({
        json: {
          schemaVersion: 1,
          day: '2030-01-01',
          serverTime: '2030-01-01T12:00:00Z',
          endsAt: '2030-01-02T00:00:00Z',
          ...fixture,
          allowance,
          ownTurn,
        },
      }),
    )
    await page.route('**/api/v1/game/presence?*', (route) =>
      route.fulfill({
        json: {
          schemaVersion: 1,
          puzzleId: fixture.snapshot.puzzleId,
          players: [],
        },
      }),
    )
    await page.routeWebSocket('**/api/v1/game/stream', (socket) => {
      invalidate = () => {
        socket.send(
          JSON.stringify({
            schemaVersion: 1,
            type: 'resyncRequired',
            puzzleId: fixture.snapshot.puzzleId,
            reason: 'gap',
          }),
        )
      }
      socket.onMessage((message) => {
        if ((JSON.parse(String(message)) as { type?: unknown }).type !== 'subscribe.v2') return
        socket.send(
          JSON.stringify({
            schemaVersion: 1,
            type: 'subscribed.v2',
            snapshot: fixture.snapshot,
            watermark: fixture.snapshot.boardVersion,
            previews: [],
            allowance,
            ownTurn,
            actions: [],
            nextSequence: 0,
            draftRevision: ownTurn ? 0 : null,
          }),
        )
      })
    })
    await page.goto('/')
    await expect(page.locator('[data-connection=ready]')).toBeVisible()
    await page.evaluate(async () => {
      await document.fonts.ready
      // ResizeObserver and the retained renderer draw on the following frames.
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve()
          })
        })
      })
    })
    const initialFit = page.getByRole('button', { name: 'Fit whole canvas' })
    if (await initialFit.isEnabled()) await initialFit.click()
    const canvas = page.locator('canvas.board')
    const box = await canvas.boundingBox()
    expect(box?.width).toBe(width)
    expect(box?.height).toBeGreaterThan(100)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
    // Verify Canvas pixels at independently calculated reference points, without renderer internals.
    const pieces = await canvas.evaluate((node, data) => {
      const board = node as HTMLCanvasElement
      const rect = board.getBoundingClientRect()
      const workspace = data.definition.workspace
      const scale = Math.min(
        rect.width / (workspace.max.x - workspace.min.x),
        rect.height / (workspace.max.y - workspace.min.y),
      )
      const cx = (workspace.min.x + workspace.max.x) / 2,
        cy = (workspace.min.y + workspace.max.y) / 2
      const context = board.getContext('2d')
      if (!context) throw new Error('Missing Canvas context')
      return data.snapshot.groups.map((group) => {
        const piece = data.definition.pieces.find((p) => p.pieceId === group.pieceIds[0])
        if (!piece) throw new Error('Missing piece')
        const a = (group.transform.rotation * Math.PI) / 180000
        const px = piece.solvedPosition.x + piece.referencePoint.x,
          py = piece.solvedPosition.y + piece.referencePoint.y
        const wx = px * Math.cos(a) - py * Math.sin(a) + group.transform.translation.x
        const wy = px * Math.sin(a) + py * Math.cos(a) + group.transform.translation.y
        const x = rect.width / 2 + (wx - cx) * scale,
          y = rect.height / 2 + (wy - cy) * scale
        const pixel = context.getImageData(
          Math.floor((x * board.width) / rect.width),
          Math.floor((y * board.height) / rect.height),
          1,
          1,
        ).data
        return {
          x: rect.left + x,
          y: rect.top + y,
          visible: x > 0 && y > 0 && x < rect.width && y < rect.height,
          painted: pixel[3] === 255,
        }
      })
    }, fixture)
    expect(pieces).toHaveLength(60)
    expect(pieces.every((piece) => piece.visible && piece.painted)).toBe(true)
    const first = pieces[0]
    if (!first) throw new Error('Missing first piece')
    await page.mouse.click(first.x, first.y)
    await expect(canvas).toHaveAttribute('data-holding', 'true')
    await expect(page.locator('#hold-hint')).toContainText('Click to drop')
    await expect(page.locator('#hold-hint')).toBeVisible()
    await expect.poll(() => canvas.boundingBox()).toEqual(box)
    await page.mouse.click(first.x, first.y)
    await expect(canvas).toHaveAttribute('data-holding', 'false')
    await expect(page.locator('#hold-hint')).toBeHidden()
    await expect.poll(() => canvas.boundingBox()).toEqual(box)
    expect(turnRequests).toEqual([])
    await page.touchscreen.tap(first.x, first.y)
    await expect(page.getByRole('button', { name: 'Rotate selected piece' })).toBeEnabled()
    await page.getByRole('button', { name: 'Zoom in' }).click()
    await expect(page.getByRole('button', { name: 'Zoom out' })).toBeEnabled()
    await page.getByRole('button', { name: 'Fit whole canvas' }).click()
    await expect(page.getByRole('button', { name: 'Zoom out' })).toBeDisabled()
    // A sibling opening/closing our turn changes the count rows through the real
    // recovery path. It must not change the camera's CSS surface at any viewport.
    const retainedCanvas = await canvas.elementHandle()
    for (const open of [true, false, true, false]) {
      ownTurn = open
        ? {
            schemaVersion: 1,
            puzzleId: fixture.snapshot.puzzleId,
            turnId: 'a62ae43d-9e3c-4ba2-9fb2-d980cf28b511',
            turnRevision: 0,
            generation: 0,
            expiresAt: '2030-01-01T12:00:30Z',
            boardVersion: fixture.snapshot.boardVersion,
          }
        : null
      invalidate()
      await expect(page.locator('#dots i')).toHaveCount(5)
      await expect(page.locator('#confirm')).toHaveCount(0)
      await expect(page.locator('#app')).toHaveAttribute('data-connection', 'ready')
      await expect.poll(() => canvas.boundingBox()).toEqual(box)
      expect(
        await retainedCanvas.evaluate(
          (node) => node.isConnected && node === document.querySelector('canvas#board'),
        ),
      ).toBe(true)
    }
    const controls = await page.locator('.board-controls button').evaluateAll((buttons) =>
      buttons.map((button) => {
        const rect = button.getBoundingClientRect()
        const target = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        )
        return (
          rect.left >= 0 &&
          rect.top >= 0 &&
          rect.right <= innerWidth &&
          rect.bottom <= innerHeight &&
          (target === button || button.contains(target))
        )
      }),
    )
    expect(controls).toHaveLength(5)
    expect(controls.every(Boolean)).toBe(true)
    expect(turnRequests).toEqual([])
    expect(errors).toEqual([])
  })
}
