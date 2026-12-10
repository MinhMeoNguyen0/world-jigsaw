import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { expect } from '@playwright/test'
import { currentGame, origin, referencePoint } from './board-helpers.mjs'
import {
  checkBoard,
  expectPixels,
  fixture,
  patch,
  pieceId,
  source,
  withPlayers,
} from './fixed-shape-helpers.mjs'

async function post(page, path, payload) {
  const response = await page.request.post(new URL(path, origin).href, {
    headers: { origin: origin.origin },
    data: payload,
  })
  return {
    status: response.status(),
    body: response.ok() ? await response.json() : await response.text(),
  }
}

await withPlayers(async (owner, peer, _ownerWire, peerWire) => {
  const initial = await checkBoard(peer)
  const point = referencePoint(fixture.definition, pieceId, source.transform)
  const pixels = await patch(peer, point)
  for (let iteration = 0; iteration < 10; iteration++) {
    const before = await currentGame(owner)
    const puzzleId = before.snapshot.puzzleId
    const shape = before.definition.shape
    const request = {
      schemaVersion: 1,
      puzzleId,
      requestId: randomUUID(),
      definitionVersion: before.definition.definitionVersion,
      tabDepthPermille: shape.tabDepthPermille === 130 ? 140 : 130,
      tabWidthPermille: shape.tabWidthPermille,
      edgeWavePermille: shape.edgeWavePermille,
    }
    const [shapeReply, admitted] = await Promise.all([
      post(owner, '/api/v1/game/shape', request),
      post(peer, '/api/v1/game/turns', { schemaVersion: 1, puzzleId, requestId: randomUUID() }),
    ])
    assert.equal(admitted.status, 200, JSON.stringify(admitted))
    assert.equal(shapeReply.status, 404, 'The player shape route stays retired during admission')
    await expect.poll(() => peerWire.handoff?.ownTurn?.turnId).toBe(admitted.body.turnId)
    const current = await currentGame(peer)
    assert.equal(current.ownTurn.turnId, admitted.body.turnId)
    assert.deepEqual(current.definition, fixture.definition)
    assert.deepEqual(current.snapshot, initial)
    assert.deepEqual(current.allowance, { limit: 5, used: 0, remaining: 5 })
    const canceled = await post(peer, `/api/v1/game/turns/${admitted.body.turnId}/cancel`, {
      schemaVersion: 1,
      puzzleId,
      turnId: admitted.body.turnId,
      requestId: randomUUID(),
      turnRevision: admitted.body.turnRevision,
      generation: admitted.body.generation,
    })
    assert.equal(canceled.status, 200, JSON.stringify(canceled))
    assert.equal(canceled.body.outcome, 'canceled')
    assert.deepEqual(canceled.body.allowance, { limit: 5, used: 0, remaining: 5 })
    await expect.poll(() => peerWire.handoff?.ownTurn).toBeNull()
  }
  assert.equal((await currentGame(peer)).ownTurn, null)
  assert.deepEqual(await checkBoard(owner), initial)
  assert.deepEqual(await checkBoard(peer), initial)
  await expectPixels(peer, point, pixels)
  console.log(
    'Ten retired-route races preserved admitted turns, quota, fixed definition and Canvas pixels',
  )
})
