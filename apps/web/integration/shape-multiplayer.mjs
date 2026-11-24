import assert from 'node:assert/strict'
import { expect } from '@playwright/test'
import { confirm, svgTransform } from './board-helpers.mjs'
import { checkBoard, move, source, withPlayers } from './fixed-shape-helpers.mjs'

await withPlayers(async (owner, peer) => {
  const before = await checkBoard(owner)
  assert.deepEqual(await checkBoard(peer), before)
  await move(owner, peer)
  const [action] = await confirm(owner, 1, 1)
  await expect(peer.locator(`[data-group-id="${source.groupId}"]`)).toHaveAttribute(
    'transform',
    svgTransform(action.intendedTransform),
  )
  const after = await checkBoard(peer)
  assert.equal(after.boardVersion, before.boardVersion + 1)
  assert.deepEqual(
    after.groups.find((group) => group.groupId === source.groupId).transform,
    action.intendedTransform,
  )
  assert.deepEqual(await checkBoard(owner), after)
  console.log('Both players retained all imported outlines through preview and confirmation')
})
