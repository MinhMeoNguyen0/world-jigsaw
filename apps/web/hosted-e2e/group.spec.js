import { expect, test } from '@playwright/test'
import {
  camera,
  command,
  currentGame,
  difference,
  drag,
  expectHolding,
  expectPainted,
  expectPixels,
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

const groups = fixture.snapshot.groups.slice(0, 3)
const pieces = groups.map((group) => group.pieceIds[0])
const scenario = process.env.GROUP_SCENARIO || 'continuity'
const scenarios = ['continuity', 'cancel', 'undo', 'expiry', 'failed-recovery']

test(`three-piece Canvas group: ${scenario}`, async ({ page, browser }, testInfo) => {
  test.skip(['changed-neighbor', 'unrelated-change'].includes(scenario), 'Covered by neighbor race')
  expect(scenarios).toContain(scenario)
  test.setTimeout(180000)
  const origin = testOrigin(testInfo)
  const peerContext = await browser.newContext({ viewport: page.viewportSize() })
  const peer = await peerContext.newPage()
  const wire = await watchGame(page)
  const peerWire = await watchGame(peer)
  const samples = []
  const marks = []
  let stopSampling
  try {
    await Promise.all([ready(page, origin), ready(peer, origin)])
    await requireFreshFixture(page)
    const retained = await page.locator('canvas#board').elementHandle()
    const originalPoints = groups.map((group, index) =>
      referencePoint(pieces[index], group.transform),
    )
    const originals = await pixels(page, originalPoints)
    const background = (await pixels(page, [{ x: 500000, y: 200000 }]))[0]
    const blank = pieces.map(() => background)

    const grouped = async () => {
      await expect
        .poll(
          () =>
            wire.receipts
              .at(-1)
              ?.actions.some((action) =>
                pieces.every((piece) => action.affectedPieceIds.includes(piece)),
              ),
          { timeout: 20000 },
        )
        .toBe(true)
      const action = wire.receipts
        .at(-1)
        .actions.findLast((item) => pieces.every((piece) => item.affectedPieceIds.includes(piece)))
      expect(action.affectedPieceIds.slice().sort()).toEqual(pieces.slice().sort())
      return action
    }
    const middleClick = async (pose) => {
      const center = (await camera(page)).screen(referencePoint(pieces[1], pose))
      expect(
        await page.evaluate(
          ({ x, y }) => document.elementFromPoint(x, y) === document.querySelector('canvas#board'),
          center,
        ),
      ).toBe(true)
      const before = wire.submissions().length
      await page.mouse.click(center.x, center.y)
      await expectHolding(page, true)
      await frames(page)
      expect(wire.submissions()).toHaveLength(before)
      await expect(
        page.getByRole('button', { name: 'Rotate selected piece', exact: true }),
      ).toBeEnabled()
      await page.mouse.click(center.x, center.y)
      await expectHolding(page, false)
      await frames(page)
      expect(wire.submissions()).toHaveLength(before)
    }
    const expectSources = async () => {
      await expectPixels(page, originalPoints, originals)
      await expectRetained(retained)
      const canonical = await currentGame(page)
      expect(
        canonical.snapshot.groups.filter((group) =>
          group.pieceIds.some((id) => pieces.includes(id)),
        ),
      ).toHaveLength(3)
    }

    await drag(page, wire, pieces[0], { x: 500000, y: 200000 })
    await joinPrecision(page)
    await drag(page, wire, pieces[1], { transform: wire.pose(pieces[0]) })
    await drag(page, wire, pieces[2], { transform: wire.pose(pieces[1]) })
    await fitCanvas(page)
    await page.mouse.move(1, 1)
    await frames(peer, 3)
    const joined = await grouped()
    const joinedPoints = pieces.map((piece) => referencePoint(piece, joined.intendedTransform))
    const canonical = await currentGame(page)
    expect(
      canonical.snapshot.groups.filter((group) => group.pieceIds.some((id) => pieces.includes(id))),
    ).toHaveLength(3)
    await expect.poll(() => previewIds(peerWire), { timeout: 20000 }).toEqual(pieces.slice().sort())
    // All three cells move, and all three old cells disappear, on both canvases.
    for (const player of [page, peer]) {
      await expectPainted(player, joinedPoints, background)
      await expectPixels(player, originalPoints, blank)
    }
    const beforeClick = await pixels(page, joinedPoints)
    await middleClick(joined.intendedTransform)
    await expectPixels(page, joinedPoints, beforeClick)

    if (scenario === 'undo') {
      const result = await command(page, 'Undo last change', 'undo')
      expect(result.actions.length).toBeGreaterThan(0)
      expect(result.actions.some((action) => action.actionId === result.actionId)).toBe(false)
      const surviving = [
        ...new Set(result.actions.flatMap((action) => action.affectedPieceIds)),
      ].sort()
      await expect.poll(() => previewIds(wire), { timeout: 20000 }).toEqual(surviving)
      await expect.poll(() => previewIds(peerWire), { timeout: 20000 }).toEqual(surviving)
      const undone = pieces.filter((piece) => !surviving.includes(piece))
      expect(undone).toHaveLength(1)
      for (const player of [page, peer]) {
        await expectPixels(
          player,
          undone.map((id) => originalPoints[pieces.indexOf(id)]),
          undone.map((id) => originals[pieces.indexOf(id)]),
        )
        await expectPainted(
          player,
          surviving.map((id) => referencePoint(id, wire.pose(id))),
          background,
        )
      }
    }
    if (scenario === 'cancel' || scenario === 'undo') {
      const result = await command(page, 'Cancel batch', 'cancel')
      expect(['canceled', 'already_canceled']).toContain(result.outcome)
      await expect.poll(() => previewIds(wire), { timeout: 20000 }).toEqual([])
      await expect.poll(() => previewIds(peerWire), { timeout: 20000 }).toEqual([])
      await expectSources()
      for (const player of [page, peer]) {
        await expectPixels(player, originalPoints, originals)
        await expectPixels(player, joinedPoints, blank)
      }
      return
    }

    // Retain the genuine ACK and every later frame. The local final ghost must
    // remain visible without either canonical copies or the preceding draft pose.
    const target = { x: 800000, y: 600000 }
    const intended = await points(page, wire, pieces[1], target)
    const pendingPoints = pieces.map((piece) => referencePoint(piece, intended.transform))
    const emptyTarget = await pixels(page, pendingPoints)
    wire.hold('preview.accepted')
    const pendingPoint = await drag(page, wire, pieces[1], target, { wait: false })
    await expect.poll(() => wire.queued.length, { timeout: 20000 }).toBeGreaterThan(0)
    await expect(page.locator('#app')).toHaveAttribute('data-preview-pending', 'true')
    await expectPainted(page, pendingPoints, background)
    await expectPixels(page, [...originalPoints, ...joinedPoints], [...blank, ...blank])
    const pendingPixels = await pixels(page, pendingPoints)
    const sentBeforeClick = wire.submissions().length
    stopSampling = await observeCanvas(page, [...pendingPoints, ...originalPoints, ...joinedPoints])
    await frames(page, 4)
    await page.mouse.click(pendingPoint.end.x, pendingPoint.end.y)
    await expectHolding(page, false)
    await frames(page, 3)
    const pendingFrames = await stopSampling()
    stopSampling = null
    samples.push({ phase: 'pending receipt', frames: pendingFrames })
    expect(pendingFrames.length).toBeGreaterThan(0)
    for (const frame of pendingFrames) {
      expect(frame.retained).toBe(true)
      expect(frame.pending).toBe('true')
      frame.pixels
        .slice(0, 3)
        .forEach((patch, index) => expect(difference(patch, pendingPixels[index])).toBeLessThan(2))
      frame.pixels
        .slice(3)
        .forEach((patch) => expect(difference(patch, background)).toBeLessThan(2))
    }
    expect(wire.submissions()).toHaveLength(sentBeforeClick)
    wire.release()
    await settled(page, wire)
    const accepted = await grouped()
    const stablePoints = pieces.map((piece) => referencePoint(piece, accepted.intendedTransform))
    await expectPainted(page, stablePoints, background)
    const stablePixels = await pixels(page, stablePoints)
    const stableTransform = structuredClone(accepted.intendedTransform)
    marks.push({ phase: 'accepted before disconnect', stableTransform })
    stopSampling = await observeCanvas(page, [...stablePoints, ...originalPoints])
    await wire.route.close({ code: 1001, reason: 'hosted reconnect test' })
    await expect(page.locator('#app')).toHaveAttribute('data-connection', 'disconnected', {
      timeout: 20000,
    })
    expect(
      (await currentGame(page)).snapshot.groups.filter((group) =>
        group.pieceIds.some((id) => pieces.includes(id)),
      ),
    ).toHaveLength(3)

    if (scenario === 'expiry' || scenario === 'failed-recovery') {
      samples.push({ phase: 'initial disconnection', frames: await stopSampling() })
      stopSampling = null
      if (scenario === 'expiry') {
        // The disconnected client cannot heartbeat. Preserve the lease-expiry scenario.
        await page.waitForTimeout(35000)
        await page.locator('#reconnect').click()
        await expect(page.locator('#app')).toHaveAttribute('data-connection', 'ready', {
          timeout: 20000,
        })
        await expect.poll(() => previewIds(wire), { timeout: 20000 }).toEqual([])
        await expect.poll(() => previewIds(peerWire), { timeout: 20000 }).toEqual([])
        expect((await currentGame(page)).ownTurn).toBeFalsy()
        await expectPixels(peer, originalPoints, originals)
      } else {
        await page.route('**/api/v1/game/current', (route) => route.abort('failed'))
        const attempted = page.waitForRequest(
          (request) => new URL(request.url()).pathname === '/api/v1/game/current',
        )
        await page.locator('#reconnect').click()
        await attempted
        await expect(page.locator('#app')).toHaveAttribute('data-connection', 'disconnected', {
          timeout: 20000,
        })
        expect(
          (await currentGame(peer)).snapshot.groups.filter((group) =>
            group.pieceIds.some((id) => pieces.includes(id)),
          ),
        ).toHaveLength(3)
      }
      await expectSources()
      await expectPixels(page, pendingPoints, emptyTarget)
      await expect(
        page.getByRole('button', { name: 'Confirm changes', exact: true }),
      ).toBeDisabled()
      return
    }

    await expectPixels(page, stablePoints, stablePixels)
    for (const name of ['Confirm changes', 'Undo last change', 'Cancel batch'])
      await expect(page.getByRole('button', { name, exact: true })).toBeDisabled()
    const sentBeforeDisconnectedInput = wire.outgoing.length
    await page.mouse.click(pendingPoint.end.x, pendingPoint.end.y)
    await page.mouse.move(pendingPoint.end.x + 30, pendingPoint.end.y + 30, { steps: 4 })
    await page.mouse.click(pendingPoint.end.x + 30, pendingPoint.end.y + 30)
    await expectHolding(page, false)
    expect(wire.outgoing).toHaveLength(sentBeforeDisconnectedInput)
    await expectPixels(page, stablePoints, stablePixels)

    wire.hold('subscribed.v2')
    await page.locator('#reconnect').click()
    await expect.poll(() => wire.queued.length, { timeout: 20000 }).toBeGreaterThan(0)
    expect(wire.queued[0].event.type).toBe('subscribed.v2')
    await expectPixels(page, stablePoints, stablePixels)
    await expect(page.getByRole('button', { name: 'Confirm changes', exact: true })).toBeDisabled()
    wire.release()
    await settled(page, wire)
    await expectPixels(page, stablePoints, stablePixels)
    const recoveryFrames = await stopSampling()
    stopSampling = null
    samples.push({ phase: 'recovery handoff', frames: recoveryFrames })
    expect(recoveryFrames.length).toBeGreaterThan(0)
    for (const frame of recoveryFrames) {
      expect(frame.retained).toBe(true)
      frame.pixels
        .slice(0, 3)
        .forEach((patch, index) => expect(difference(patch, stablePixels[index])).toBeLessThan(2))
      frame.pixels
        .slice(3)
        .forEach((patch) => expect(difference(patch, background)).toBeLessThan(2))
    }
    expect(
      wire.handoff.actions.find((action) => action.affectedPieceIds.includes(pieces[1]))
        .intendedTransform,
    ).toEqual(stableTransform)
    const confirmation = await command(page, 'Confirm changes', 'confirm')
    expect(confirmation.outcome).toBe('confirmed')
    await expect
      .poll(
        async () =>
          (await currentGame(page)).snapshot.groups
            .find((group) => pieces.every((piece) => group.pieceIds.includes(piece)))
            ?.pieceIds.slice()
            .sort(),
        { timeout: 20000 },
      )
      .toEqual(pieces.slice().sort())
    await expect.poll(() => previewIds(wire), { timeout: 20000 }).toEqual([])
    await ready(page)
    await expectPixels(page, stablePoints, stablePixels)
    await middleClick(stableTransform)
    await expectPixels(page, stablePoints, stablePixels)
    await drag(page, wire, pieces[1], { x: 500000, y: 600000 })
    const moved = await grouped()
    expect(moved.intendedTransform).not.toEqual(stableTransform)
    await expectPainted(
      page,
      pieces.map((piece) => referencePoint(piece, moved.intendedTransform)),
      background,
    )
    await expectRetained(retained)
  } finally {
    if (stopSampling)
      samples.push({ phase: 'failure', frames: await stopSampling().catch(() => []) })
    await testInfo.attach('group-timeline.json', {
      body: Buffer.from(
        JSON.stringify(
          { scenario, pieces, marks, samples, owner: wire.evidence(), peer: peerWire.evidence() },
          null,
          2,
        ),
      ),
      contentType: 'application/json',
    })
    await peerContext.close()
  }
})
