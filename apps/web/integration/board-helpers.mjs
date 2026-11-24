import assert from 'node:assert/strict'
export const origin = new URL(process.env.WORLD_JIGSAW_TEST_ORIGIN ?? 'http://127.0.0.1:5173')
if (
  origin.protocol !== 'http:' ||
  !['localhost', '127.0.0.1'].includes(origin.hostname) ||
  origin.username ||
  origin.password ||
  origin.pathname !== '/' ||
  origin.search ||
  origin.hash
)
  throw new Error('Use a private loopback test origin')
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

export async function ready(page) {
  await page.goto(origin.href)
  await page.locator('[data-connection=ready]').waitFor({ timeout: 30000 })
  await page.getByRole('button', { name: 'Fit whole canvas' }).click()
}
export async function settle(page, expected) {
  await page.waitForFunction(
    (n) =>
      document.querySelector('[data-connection=ready][data-preview-pending=false]') &&
      !document.querySelector('[data-local-ghost]') &&
      document
        .querySelector('.pill-count[aria-busy=false]')
        ?.textContent?.includes(`${n} pending`) &&
      document.querySelector('.pill-confirm:enabled'),
    expected,
    { timeout: 20000 },
  )
}
export async function dragPiece(
  definition,
  page,
  groupId,
  pieceId,
  target,
  hold = false,
  preview = false,
) {
  const selector = preview
    ? `[data-preview-piece-ids="${pieceId}"] > path`
    : `[data-group-id="${groupId}"] > path`
  const points = await page.locator(selector).evaluate(
    (path, { pieceId, target, definition }) => {
      const group = path.parentElement,
        board = document.querySelector('svg.board'),
        rect = path.getBoundingClientRect()
      const piece = definition.pieces.find((p) => p.pieceId === pieceId)
      if (!group || !board || !piece || !rect.width) throw new Error('missing drag source')
      const local = new DOMPoint(
        piece.solvedPosition.x + piece.referencePoint.x,
        piece.solvedPosition.y + piece.referencePoint.y,
      )
      const current = local.matrixTransform(path.getScreenCTM())
      let desired
      if (target.groupId) {
        const neighbor = document.querySelector(`[data-group-id="${target.groupId}"]`)
        if (!neighbor) throw new Error('missing join target')
        desired = local.matrixTransform(neighbor.getScreenCTM())
        if (target.offsetX) desired.x += target.offsetX * board.getScreenCTM().a
      } else desired = new DOMPoint(target.x, target.y).matrixTransform(board.getScreenCTM())
      const sx = rect.x + rect.width / 2,
        sy = rect.y + rect.height / 2
      return { sx, sy, tx: desired.x + sx - current.x, ty: desired.y + sy - current.y }
    },
    { pieceId, target, definition },
  )
  await page.mouse.move(points.sx, points.sy)
  await page.mouse.down()
  await page.mouse.move(points.tx, points.ty, { steps: 12 })
  if (!hold) await page.mouse.up()
  return points
}

export function svgTransform(transform) {
  return `translate(${transform.translation.x} ${transform.translation.y}) rotate(${transform.rotation / 1000})`
}

export async function confirm(page, boardVersion, used) {
  const reply = page.waitForResponse(
    (r) => r.url().endsWith('/confirm') && r.request().method() === 'POST',
  )
  await page.getByRole('button', { name: 'Confirm changes' }).click()
  const response = await reply
  assert.equal(response.status(), 200)
  const receipt = await response.json()
  assert.equal(receipt.outcome, 'confirmed')
  assert.equal(receipt.boardVersion, boardVersion)
  assert.equal(receipt.allowance.used, used)
  await page.waitForFunction(
    () =>
      document.querySelector('[data-connection=ready]') &&
      document.querySelector('.pill-count[aria-busy=false]')?.textContent.includes('0 pending') &&
      !document.querySelector('[data-preview-action]'),
  )
  return response.request().postDataJSON().actions
}
