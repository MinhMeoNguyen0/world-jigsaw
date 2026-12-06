import assert from 'node:assert/strict'
import { expect } from '@playwright/test'
import { cancelTurn, expectPeerPreviews, ready } from './board-helpers.mjs'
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
  await expectPeerPreviews(peerWire, [preview.action])
  assert.deepEqual(peerWire.pose(pieceId), preview.action.intendedTransform)
  await expectPixels(peer, preview.point, preview.pixels)
  assert.deepEqual(await checkBoard(peer), before)
  await cancelTurn(owner)
  await expectPeerPreviews(peerWire, [])
  assert.deepEqual(peerWire.pose(pieceId), source.transform)
  await expectPixels(peer, preview.destination, preview.background)
  assert.deepEqual(await checkBoard(peer), before)
  assert.deepEqual(await checkBoard(owner), before)
  console.log(
    'Peer reload restored the fixed-shape wire preview and Canvas pixels; Cancel restored the imported board',
  )
})
