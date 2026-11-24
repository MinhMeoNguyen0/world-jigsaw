import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { outline } from '../src/game/piece-outline.ts'
import { ready, requireFreshFixture, dragPiece, settle } from './board-helpers.mjs'

export const fixture = JSON.parse(
  await readFile(
    new URL('../../../packages/generator/fixtures/hoi-an-balanced-60.json', import.meta.url),
    'utf8',
  ),
)
export const source = fixture.snapshot.groups[0]
export const pieceId = source.pieceIds[0]
export const expectedPaths = Object.fromEntries(
  fixture.definition.pieces.map((piece) => [piece.pieceId, outline(piece, true)]),
)

export async function withPlayers(check) {
  await requireFreshFixture(fixture)
  const browser = await chromium.launch()
  try {
    const owner = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    const peer = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    const errors = []
    for (const page of [owner, peer]) {
      page.on('pageerror', (error) => errors.push(error.message))
      await ready(page)
    }
    await expect(peer.locator('.players-full')).toContainText('2 connected')
    await check(owner, peer)
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}

export async function checkBoard(page) {
  const current = await (
    await page.request.get(new URL('/api/v1/game/current', page.url()).href)
  ).json()
  assert.deepEqual(current.definition, fixture.definition)
  await expect(page.getByRole('button', { name: 'Piece shape settings' })).toHaveCount(0)
  await expect(page.locator('[data-group-id] > path')).toHaveCount(fixture.definition.pieces.length)
  const paths = () =>
    page
      .locator('[data-group-id]')
      .evaluateAll((groups) =>
        Object.fromEntries(
          groups.map((group) => [
            group.dataset.pieceIds,
            group.querySelector(':scope > path').getAttribute('d'),
          ]),
        ),
      )
  await expect.poll(paths).toEqual(expectedPaths)
  return current.snapshot
}

export async function move(owner, peer) {
  await dragPiece(fixture.definition, owner, source.groupId, pieceId, { x: 500000, y: 200000 })
  await settle(owner, 1)
  const selector = `[data-preview-piece-ids="${pieceId}"]`
  const transform = await owner.locator(selector).getAttribute('transform')
  const preview = peer.locator(selector)
  await expect(preview).toHaveAttribute('transform', transform)
  await expect(preview.locator(':scope > path')).toHaveAttribute('d', expectedPaths[pieceId])
  return preview
}
