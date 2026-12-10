import assert from 'node:assert/strict'
import { expect } from '@playwright/test'
import { undoSaved, expectPeerPreviews, ready } from './board-helpers.mjs'
import {
  checkBoard,
  expectPixels,
  move,
  pieceId,
  source,
  withPlayers,
} from './fixed-shape-helpers.mjs'

await withPlayers(async (owner, peer, ownerWire, peerWire) => {
  const before = await checkBoard(peer)
  const preview = await move(owner, peer, ownerWire, peerWire)
  const connections = peerWire.connections
  await peer.reload()
  await ready(peer, false)
  await expect.poll(() => peerWire.connections).toBe(connections + 1)
  await expectPeerPreviews(peerWire, [])
  assert.deepEqual(peerWire.pose(pieceId), preview.action.intendedTransform)
  await expectPixels(peer, preview.point, preview.pixels)
  assert.equal((await checkBoard(peer)).boardVersion, before.boardVersion + 1)
  await undoSaved(owner, 0)
  await expectPeerPreviews(peerWire, [])
  assert.deepEqual(peerWire.pose(pieceId), source.transform)
  await expectPixels(peer, preview.destination, preview.background)
  const restored = await checkBoard(peer)
  assert.equal(restored.boardVersion, before.boardVersion + 2)
  assert.deepEqual(
    restored.groups.find((group) => group.groupId === source.groupId).transform,
    source.transform,
  )
  assert.deepEqual(await checkBoard(owner), restored)
  console.log(
    'Peer reload restored the saved fixed-shape board and Canvas pixels; Undo restored the original pose',
  )
})
