import assert from 'node:assert/strict'
import { expect } from '@playwright/test'
import { confirm, expectPeerPreviews, ready } from './board-helpers.mjs'
import {
  checkBoard,
  expectPixels,
  move,
  pieceId,
  source,
  withPlayers,
} from './fixed-shape-helpers.mjs'

await withPlayers(async (owner, peer, ownerWire, peerWire) => {
  const before = await checkBoard(owner)
  assert.deepEqual(await checkBoard(peer), before)
  const preview = await move(owner, peer, ownerWire, peerWire)
  assert.deepEqual(await checkBoard(peer), before, 'A preview does not mutate the canonical board')
  const [action] = await confirm(owner, before.boardVersion + 1, 1)
  assert.deepEqual(action, preview.action)
  await expect.poll(() => peerWire.snapshot?.boardVersion).toBe(before.boardVersion + 1)
  await expectPeerPreviews(peerWire, [])
  await ready(peer, false)
  assert.deepEqual(peerWire.pose(pieceId), action.intendedTransform)
  await expectPixels(peer, preview.point, preview.pixels)
  const after = await checkBoard(peer)
  assert.equal(after.boardVersion, before.boardVersion + 1)
  assert.deepEqual(
    after.groups.find((group) => group.groupId === source.groupId).transform,
    action.intendedTransform,
  )
  assert.deepEqual(await checkBoard(owner), after)
  console.log(
    'Both Canvas players retained the fixed definition and visible piece pose through preview and confirmation',
  )
})
