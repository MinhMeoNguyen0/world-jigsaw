import assert from 'node:assert/strict'
import { expect } from '@playwright/test'
import { checkBoard, expectedPaths, move, pieceId, withPlayers } from './fixed-shape-helpers.mjs'

await withPlayers(async (owner, peer) => {
  const before = await checkBoard(peer)
  const preview = await move(owner, peer)
  const actionId = await preview.getAttribute('data-preview-action')
  const transform = await preview.getAttribute('transform')
  await peer.reload()
  await peer.locator('[data-connection=ready]').waitFor()
  await expect(preview).toHaveAttribute('data-preview-action', actionId)
  await expect(preview).toHaveAttribute('transform', transform)
  await expect(preview.locator(':scope > path')).toHaveAttribute('d', expectedPaths[pieceId])
  await owner.getByRole('button', { name: 'Cancel batch' }).click()
  await expect(preview).toHaveCount(0)
  assert.deepEqual(await checkBoard(peer), before)
  assert.deepEqual(await checkBoard(owner), before)
  console.log(
    'Peer reload restored the active fixed-shape preview; Cancel restored the imported board',
  )
})
