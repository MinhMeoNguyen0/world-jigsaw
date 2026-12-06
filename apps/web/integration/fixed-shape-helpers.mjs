import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import {
  ready,
  requireFreshFixture,
  dragPiece,
  settle,
  watchGame,
  currentGame,
  expectPeerPreviews,
  referencePoint,
  pixelPatch,
  pixelDifference,
} from './board-helpers.mjs'

export const fixture = JSON.parse(
  await readFile(
    new URL('../../../packages/generator/fixtures/hoi-an-expanded-60.json', import.meta.url),
    'utf8',
  ),
)
export const source = fixture.snapshot.groups[0]
export const pieceId = source.pieceIds[0]

export async function withPlayers(check) {
  await requireFreshFixture(fixture)
  const browser = await chromium.launch()
  try {
    const owner = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    const peer = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    const ownerWire = await watchGame(owner)
    const peerWire = await watchGame(peer)
    const errors = []
    for (const page of [owner, peer]) {
      page.on('pageerror', (error) => errors.push(error.message))
      await ready(page)
    }
    await expect(peer.locator('#online')).toHaveText('2 connected')
    await check(owner, peer, ownerWire, peerWire)
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}

export async function checkBoard(page) {
  const current = await currentGame(page)
  assert.deepEqual(current.definition, fixture.definition)
  await expect(page.getByRole('button', { name: 'Piece shape settings' })).toHaveCount(0)
  await expect(page.locator('canvas#board')).toBeVisible()
  await expect
    .poll(() =>
      page.locator('canvas#board').evaluate((canvas) => {
        const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
        const colors = new Set()
        for (let index = 0; index < pixels.length; index += 64)
          if (pixels[index + 3] > 0)
            colors.add(`${pixels[index]},${pixels[index + 1]},${pixels[index + 2]}`)
        return colors.size
      }),
    )
    .toBeGreaterThan(50)
  return current.snapshot
}

export async function patch(page, point) {
  return pixelPatch(fixture.definition, page, point)
}

export async function expectPixels(page, point, expected) {
  await expect
    .poll(async () => pixelDifference(expected, await patch(page, point)), { timeout: 10000 })
    .toBeLessThan(8)
}

export async function move(owner, peer, ownerWire, peerWire) {
  const destination = { x: 500000, y: 200000 }
  const before = await patch(peer, destination)
  await dragPiece(fixture.definition, owner, ownerWire, pieceId, destination)
  // Presence is separate from puzzle artwork; keep the cursor outside the sampled patch.
  await owner.mouse.move(0, 0)
  await settle(owner, 1)
  await expectPeerPreviews(peerWire, ownerWire.accepted)
  assert.equal(ownerWire.accepted.length, 1)
  const action = structuredClone(ownerWire.accepted[0])
  assert.deepEqual(action.affectedPieceIds, [pieceId])
  assert.deepEqual(peerWire.pose(pieceId), action.intendedTransform)
  const point = referencePoint(fixture.definition, pieceId, action.intendedTransform)
  await expect
    .poll(async () => pixelDifference(before, await patch(peer, point)), { timeout: 10000 })
    .toBeGreaterThan(8)
  await expect
    .poll(async () => pixelDifference(await patch(owner, point), await patch(peer, point)), {
      timeout: 10000,
    })
    .toBeLessThan(8)
  return { action, point, pixels: await patch(peer, point), destination, background: before }
}
