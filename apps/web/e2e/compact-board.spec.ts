/// <reference lib="dom" />
import { expect, test } from '@playwright/test'
import fixture from '../../../packages/generator/fixtures/hoi-an-compact-60.json' with { type: 'json' }

test.use({ hasTouch: true })

const allowance = { limit: 5, used: 0, remaining: 5 }

function pictureWidth(image: Element) {
  const matrix = (image as SVGGraphicsElement).getScreenCTM()
  if (!matrix) throw new Error('Missing artwork transform')
  return Number(image.getAttribute('width')) * matrix.a
}

function inspectPieces(groups: Element[], definition: typeof fixture.definition) {
  const board = document.querySelector('svg.board')?.getBoundingClientRect()
  if (!board) throw new Error('Missing board viewport')
  return groups.map((group) => {
    const id = (group as SVGGElement).dataset.pieceIds
    const piece = definition.pieces.find((item) => item.pieceId === id)
    const path = group.querySelector(':scope > path')
    const matrix = (group as SVGGElement).getScreenCTM()
    if (id == null || piece == null || path == null || matrix == null) {
      throw new Error('Expected a piece, path, and screen transform for each group')
    }
    const rect = path.getBoundingClientRect()
    const point = new DOMPoint(
      piece.solvedPosition.x + piece.referencePoint.x,
      piece.solvedPosition.y + piece.referencePoint.y,
    ).matrixTransform(matrix)
    return {
      id,
      x: point.x,
      y: point.y,
      visible:
        rect.width > 0 &&
        rect.height > 0 &&
        rect.left >= board.left &&
        rect.top >= board.top &&
        rect.right <= board.right &&
        rect.bottom <= board.bottom,
      selectable: document.elementFromPoint(point.x, point.y)?.closest('[data-group-id]') === group,
    }
  })
}

for (const viewport of [
  { width: 1365, height: 768 },
  { width: 390, height: 844 },
  { width: 320, height: 568 },
  { width: 768, height: 1024 },
  { width: 800, height: 961 },
  { width: 1920, height: 720 },
  { width: 1440, height: 900 },
  { width: 700, height: 500 },
  { width: 375, height: 700 },
  { width: 320, height: 300 },
  { width: 350, height: 320 },
  { width: 374, height: 320 },
  { width: 375, height: 320 },
  { width: 376, height: 320 },
  { width: 399, height: 320 },
  { width: 400, height: 320 },
  { width: 460, height: 320 },
  { width: 461, height: 320 },
  { width: 700, height: 320 },
  { width: 400, height: 399 },
  { width: 400, height: 400 },
  { width: 400, height: 401 },
  { width: 700, height: 400 },
  { width: 700, height: 401 },
]) {
  test(`compact board is visible and selectable at ${String(viewport.width)}x${String(viewport.height)}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport)
    await page.route('**/api/v1/session', (route) =>
      route.fulfill({
        json: { schemaVersion: 1, displayName: 'Player', expiresAt: '2030-01-02T00:00:00Z' },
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
          ownTurn: null,
        },
      }),
    )
    await page.routeWebSocket('**/api/v1/game/stream', (socket) => {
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
            ownTurn: null,
            actions: [],
            nextSequence: 0,
            draftRevision: null,
          }),
        )
      })
    })
    await page.goto('/')
    await expect(page.locator('[data-connection=ready]')).toBeVisible()
    const picture = page.locator('[data-picture-overlay]')
    const openingWidth = await picture.evaluate(pictureWidth)
    const svg = page.locator('svg.board')
    const groups = page.locator('[data-group-id]')
    const wholeSelectable = async () =>
      (await groups.evaluateAll(inspectPieces, fixture.definition)).filter(
        (piece) => piece.visible && piece.selectable,
      ).length
    await expect.poll(wholeSelectable).toBeGreaterThanOrEqual(6)
    const viewportBox = await svg.boundingBox()
    expect(viewportBox?.width).toBe(viewport.width)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width)
    await expect(page.getByRole('button', { name: 'Move controls' })).toHaveCount(0)
    if (viewport.width === 390 || viewport.width === 1365) {
      if (!viewportBox) throw new Error('Missing board viewport')
      const startX = viewportBox.x + viewportBox.width / 2
      const startY = viewportBox.y + viewportBox.height / 2
      const openingView = await svg.getAttribute('viewBox')
      if (!openingView) throw new Error('Missing opening viewBox')
      await page.mouse.move(startX, startY)
      await page.mouse.down()
      await page.mouse.move(startX + 40, startY + 40)
      await page.mouse.up()
      await expect(svg).not.toHaveAttribute('viewBox', openingView)
      const pannedView = await svg.getAttribute('viewBox')
      if (!pannedView) throw new Error('Missing panned viewBox')
      await page.setViewportSize({ width: viewport.width, height: viewport.height - 24 })
      await expect(svg).toHaveAttribute('viewBox', pannedView)
      // Pan to the tray edge, then rotate. The newly visible long axis re-centers,
      // while the user keeps the same magnification and can still fit every piece.
      await page.mouse.move(startX, startY)
      await page.mouse.down()
      await page.mouse.move(startX + viewport.width, startY + viewport.height)
      await page.mouse.up()
      await page.setViewportSize(
        viewport.width === 390 ? { width: 1365, height: 768 } : { width: 390, height: 844 },
      )
      await expect(svg).toHaveAttribute('viewBox', openingView)
      await expect(page.getByRole('button', { name: 'Zoom out' })).toBeEnabled()
      await page.setViewportSize(viewport)
    }
    if (viewport.width === 800) {
      const piece = (await groups.evaluateAll(inspectPieces, fixture.definition)).find(
        (item) => item.visible && item.selectable,
      )
      if (!piece) throw new Error('Missing opening piece')
      await page.touchscreen.tap(piece.x, piece.y)
      await expect(page.getByRole('button', { name: 'Rotate selected piece' })).toBeEnabled()
    }
    if (viewport.width === 768) {
      const openingView = await svg.getAttribute('viewBox')
      if (!openingView) throw new Error('Missing opening viewBox')
      await page.setViewportSize({ width: 1440, height: 900 })
      await expect(svg).not.toHaveAttribute('viewBox', openingView)
      await page.setViewportSize(viewport)
      await expect.poll(wholeSelectable).toBeGreaterThanOrEqual(6)
      await page.getByRole('button', { name: 'Zoom in' }).click()
      const chosenView = await svg.getAttribute('viewBox')
      await page.setViewportSize({ width: 1440, height: 900 })
      if (!chosenView) throw new Error('Missing chosen viewBox')
      await expect(svg).toHaveAttribute('viewBox', chosenView)
      await page.setViewportSize(viewport)
    }
    await page.getByRole('button', { name: 'Fit whole canvas' }).click()
    const zoom = openingWidth / (await picture.evaluate(pictureWidth))
    expect(zoom).toBeGreaterThan(1)
    if (
      [1440, 390, 1365].includes(viewport.width) ||
      (viewport.width === 320 && viewport.height === 568)
    )
      expect(zoom).toBeCloseTo(1.8, 4)
    await expect(page.getByRole('button', { name: 'Zoom out' })).toBeDisabled()
    const pieces = await groups.evaluateAll(inspectPieces, fixture.definition)
    expect(pieces).toHaveLength(60)
    expect(new Set(pieces.map((piece) => piece.id))).toEqual(
      new Set(fixture.definition.pieces.map((piece) => piece.pieceId)),
    )
    expect(pieces.every((piece) => piece.visible && piece.selectable)).toBe(true)
    const controls = await page.locator('.board-controls button').evaluateAll((buttons) =>
      buttons.map((button) => {
        const rect = button.getBoundingClientRect()
        const target = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        )
        return {
          label: button.getAttribute('aria-label'),
          usable:
            rect.left >= 0 &&
            rect.top >= 0 &&
            rect.right <= innerWidth &&
            rect.bottom <= innerHeight &&
            (target === button || button.contains(target)),
        }
      }),
    )
    expect(controls).toHaveLength(7)
    expect(controls.filter((control) => !control.usable)).toEqual([])
    if (
      (viewport.width === 375 && viewport.height === 320) ||
      (viewport.width === 1440 && viewport.height === 900)
    ) {
      await page.getByRole('button', { name: 'Zoom in' }).click()
      await expect(page.getByRole('button', { name: 'Zoom out' })).toBeEnabled()
      await page.getByRole('button', { name: 'Fit whole canvas' }).click()
      await expect(page.getByRole('button', { name: 'Zoom out' })).toBeDisabled()
    }
  })
}
