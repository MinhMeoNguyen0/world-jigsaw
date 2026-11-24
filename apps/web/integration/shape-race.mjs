import { origin, requireFreshFixture } from './board-helpers.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
const fixture = JSON.parse(
  await readFile(
    new URL('../../../packages/generator/fixtures/hoi-an-balanced-60.json', import.meta.url),
    'utf8',
  ),
)
await requireFreshFixture(fixture)
const base = origin.origin
async function session() {
  let r = await fetch(base + '/api/v1/session', {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(r.status, 200)
  return r.headers.get('set-cookie').split(';')[0]
}
async function get(cookie) {
  let r = await fetch(base + '/api/v1/game/current', { headers: { cookie } })
  assert.equal(r.status, 200)
  return r.json()
}
async function post(cookie, path, payload) {
  let r = await fetch(base + path, {
    method: 'POST',
    headers: { origin: base, cookie, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return { status: r.status, body: r.ok ? await r.json() : await r.text() }
}
const a = await session(),
  b = await session()
for (let i = 0; i < 10; i++) {
  const before = await get(a),
    id = before.snapshot.puzzleId,
    shape = before.definition.shape
  const req = {
    schemaVersion: 1,
    puzzleId: id,
    requestId: randomUUID(),
    definitionVersion: before.definition.definitionVersion,
    tabDepthPermille: shape.tabDepthPermille === 130 ? 140 : 130,
    tabWidthPermille: shape.tabWidthPermille,
    edgeWavePermille: shape.edgeWavePermille,
  }
  const begin = { schemaVersion: 1, puzzleId: id, requestId: randomUUID() }
  const [s, t] = await Promise.all([
    post(a, '/api/v1/game/shape', req),
    post(b, '/api/v1/game/turns', begin),
  ])
  assert.equal(t.status, 200, JSON.stringify(t))
  assert.equal(s.status, 404, 'The player shape route stays retired during turn admission')
  const now = await get(b)
  assert.equal(now.ownTurn.turnId, t.body.turnId)
  assert.deepEqual(now.definition, before.definition)
  assert.deepEqual(now.snapshot, before.snapshot)
  const cancel = {
    schemaVersion: 1,
    puzzleId: id,
    turnId: t.body.turnId,
    requestId: randomUUID(),
    turnRevision: t.body.turnRevision,
    generation: t.body.generation,
  }
  const c = await post(b, `/api/v1/game/turns/${t.body.turnId}/cancel`, cancel)
  assert.equal(c.status, 200, JSON.stringify(c))
}
assert.equal((await get(b)).ownTurn, null)
console.log(
  'Ten concurrent retired-route requests returned 404 and preserved admitted turns and fixed definitions',
)
