import { expect, test } from '@playwright/test'
import {
  command,
  currentGame,
  difference,
  drag,
  expectHolding,
  expectPainted,
  expectRetained,
  fixture,
  fitCanvas,
  frames,
  joinPrecision,
  observeCanvas,
  pixels,
  points,
  previewIds,
  ready,
  referencePoint,
  requireFreshFixture,
  settled,
  testOrigin,
  watchGame,
} from './canvas-helpers.js'

const pieces = fixture.snapshot.groups.slice(0, 3).map((group) => group.pieceIds[0])
const scenario = process.env.GROUP_SCENARIO || 'continuity'
const groupFor = (game, piece) =>
  game.snapshot.groups.find((group) => group.pieceIds.includes(piece))

test(`saved three-piece group and interrupted gesture: ${scenario}`, async ({
  page,
  browser,
}, testInfo) => {
  test.skip(['changed-neighbor', 'unrelated-change'].includes(scenario), 'Covered by neighbor race')
  expect(['continuity', 'cancel', 'undo', 'expiry', 'failed-recovery', 'rotation']).toContain(
    scenario,
  )
  test.setTimeout(180000)
  const peerContext = await browser.newContext({
    viewport: page.viewportSize(),
    reducedMotion: 'reduce',
  })
  const peer = await peerContext.newPage()
  const wire = await watchGame(page),
    peerWire = await watchGame(peer)
  const samples = []
  let stopSampling
  try {
    await Promise.all([ready(page, testOrigin(testInfo)), ready(peer, testOrigin(testInfo))])
    await requireFreshFixture(page)
    const retained = await page.locator('canvas#board').elementHandle()
    const background = (await pixels(page, [{ x: 500000, y: 200000 }]))[0]
    await drag(page, wire, pieces[0], { x: 500000, y: 200000 })
    await joinPrecision(page)
    await drag(page, wire, pieces[1], { transform: wire.pose(pieces[0]) })
    await drag(page, wire, pieces[2], { transform: wire.pose(pieces[1]) })
    await fitCanvas(page)
    await page.mouse.move(1, 1)
    const base = await currentGame(page)
    const joined = groupFor(base, pieces[0])
    expect(joined.pieceIds.slice().sort()).toEqual(pieces.slice().sort())
    expect(base.snapshot.boardVersion).toBe(3)
    expect(base.allowance.used).toBe(3)
    await expect.poll(() => peerWire.snapshot?.boardVersion).toBe(3)
    const joinedPoints = pieces.map((piece) => referencePoint(piece, joined.transform))
    for (const player of [page, peer]) await expectPainted(player, joinedPoints, background)
    await expect.poll(() => previewIds(peerWire)).toEqual([])

    if (scenario === 'undo') {
      await expect(page.locator('#undo')).toBeEnabled()
      const result = await command(page, 'Undo last change', 'undo')
      expect(result.outcome).toBe('confirmed')
      expect(result.allowance.remaining).toBe(3)
      await expect
        .poll(async () => groupFor(await currentGame(peer), pieces[0]).pieceIds.length)
        .toBe(2)
      expect(groupFor(await currentGame(page), pieces[2]).pieceIds).toEqual([pieces[2]])
      await expectRetained(retained)
      return
    }

    const target = { x: 800000, y: 600000 }
    if (scenario === 'rotation') {
      wire.hold('preview.accepted')
      const held = await drag(page, wire, pieces[1], target, { hold: true, wait: false })
      await expect.poll(() => wire.queued.length).toBeGreaterThan(0)
      await expect(page.locator('#app')).toHaveAttribute('data-preview-pending', 'true')
      await page.keyboard.press('r')
      await page.keyboard.press('r')
      await page.keyboard.press('r')
      expect(wire.saves).toHaveLength(3)
      wire.release()
      await expect(page.locator('#app')).toHaveAttribute('data-preview-pending', 'false')
      await page.mouse.click(held.end.x, held.end.y)
      await expect.poll(() => wire.saves.length, { timeout: 20000 }).toBe(4)
      await settled(page, wire)
      const saved = await currentGame(page)
      expect(saved.allowance.used).toBe(4)
      expect(groupFor(saved, pieces[0]).transform.rotation).toBe(
        (held.transform.rotation + 270000) % 360000,
      )
      expect(wire.saves.at(-1).outcome).toBe('confirmed')
      await expect.poll(() => peerWire.snapshot?.boardVersion).toBe(saved.snapshot.boardVersion)
      await page.reload()
      await ready(page)
      expect((await currentGame(page)).snapshot).toEqual(saved.snapshot)
      return
    }
    if (scenario === 'cancel') {
      await drag(page, wire, pieces[1], target, { hold: true })
      await page.keyboard.press('Escape')
      await expectHolding(page, false)
      await expect.poll(() => previewIds(peerWire)).toEqual([])
      expect((await currentGame(page)).snapshot).toEqual(base.snapshot)
      expect((await currentGame(page)).allowance).toEqual(base.allowance)
      for (const player of [page, peer]) await expectPainted(player, joinedPoints, background)
      return
    }

    const intended = await points(page, wire, pieces[1], target)
    const pendingPoints = pieces.map((piece) => referencePoint(piece, intended.transform))
    wire.hold('preview.accepted')
    await drag(page, wire, pieces[1], target, { wait: false })
    await expect.poll(() => wire.queued.length).toBeGreaterThan(0)
    await expect(page.locator('#app')).toHaveAttribute('data-preview-pending', 'true')
    expect(wire.saves).toHaveLength(3)
    expect((await currentGame(page)).snapshot).toEqual(base.snapshot)
    await expectPainted(page, pendingPoints, background)
    const pendingPixels = await pixels(page, pendingPoints)
    stopSampling = await observeCanvas(page, pendingPoints)
    await frames(page, 5)
    const held = await stopSampling()
    stopSampling = null
    samples.push({ phase: 'final ACK withheld', frames: held })
    expect(held.length).toBeGreaterThan(0)
    for (const frame of held) {
      expect(frame.retained).toBe(true)
      frame.pixels.forEach((patch, index) =>
        expect(difference(patch, pendingPixels[index])).toBeLessThan(2),
      )
    }

    if (scenario === 'expiry' || scenario === 'failed-recovery') {
      await wire.route.close({ code: 1001, reason: 'disconnect before final ACK' })
      await expect(page.locator('#app')).toHaveAttribute('data-connection', 'disconnected')
      if (scenario === 'expiry') await page.waitForTimeout(35000)
      else await page.route('**/api/v1/game/current', (route) => route.abort('failed'))
      wire.queued.splice(0)
      wire.heldType = null
      await page.locator('#reconnect').click()
      if (scenario === 'failed-recovery') {
        await expect(page.locator('#app')).toHaveAttribute('data-connection', 'disconnected')
        await expect(page.locator('#undo')).toBeDisabled()
        await page.unroute('**/api/v1/game/current')
        await page.locator('#reconnect').click()
      }
      await expect(page.locator('#app')).toHaveAttribute('data-connection', 'ready', {
        timeout: 20000,
      })
      expect((await currentGame(page)).snapshot).toEqual(base.snapshot)
      expect((await currentGame(page)).allowance).toEqual(base.allowance)
      expect(wire.saves).toHaveLength(3)
      if (scenario === 'expiry') {
        await expect.poll(() => previewIds(peerWire)).toEqual([])
        for (const player of [page, peer]) await expectPainted(player, joinedPoints, background)
      }
      return
    }

    wire.release()
    await expect.poll(() => wire.saves.length, { timeout: 20000 }).toBe(4)
    expect(wire.saves.at(-1).outcome).toBe('confirmed')
    await settled(page, wire)
    await expect.poll(() => peerWire.snapshot?.boardVersion).toBe(4)
    const saved = await currentGame(page)
    const finalPose = groupFor(saved, pieces[0]).transform
    expect(finalPose).toEqual(intended.transform)
    await page.reload()
    await ready(page)
    expect((await currentGame(page)).snapshot).toEqual(saved.snapshot)
    const finalPoints = pieces.map((piece) => referencePoint(piece, finalPose))
    for (const player of [page, peer]) await expectPainted(player, finalPoints, background)
    await drag(page, wire, pieces[1], { x: 500000, y: 600000 })
    expect((await currentGame(page)).allowance.remaining).toBe(0)
    await expect(page.locator('#dots i:not(.available)')).toHaveCount(5)
    expect(
      groupFor(await currentGame(peer), pieces[0])
        .pieceIds.slice()
        .sort(),
    ).toEqual(pieces.slice().sort())
  } finally {
    if (stopSampling)
      samples.push({ phase: 'failure', frames: await stopSampling().catch(() => []) })
    await testInfo.attach('group-timeline.json', {
      body: Buffer.from(
        JSON.stringify(
          { scenario, pieces, samples, owner: wire.evidence(), peer: peerWire.evidence() },
          null,
          2,
        ),
      ),
      contentType: 'application/json',
    })
    await peerContext.close()
  }
})
