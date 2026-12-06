import { expect, test } from '@playwright/test'
import {
  camera,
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
  pixels,
  previewIds,
  ready,
  referencePoint,
  requireFreshFixture,
  settled,
  testOrigin,
  watchGame,
} from './canvas-helpers.js'

const scenario = process.env.GROUP_SCENARIO
const [moving, neighbor] = fixture.snapshot.groups.slice(0, 2).map((group) => group.pieceIds[0])
const unrelated = fixture.snapshot.groups[10].pieceIds[0]
const group = (game, id) => game.snapshot.groups.find((item) => item.pieceIds.includes(id))

test(`carried Canvas piece respects the turn-base neighbor: ${scenario}`, async ({
  page,
  browser,
}, testInfo) => {
  test.skip(!['changed-neighbor', 'unrelated-change'].includes(scenario), 'Neighbor matrix only')
  test.setTimeout(180000)
  const origin = testOrigin(testInfo)
  const peerContext = await browser.newContext({
    viewport: page.viewportSize(),
    reducedMotion: 'reduce',
    recordVideo: { dir: testInfo.outputPath('peer-video') },
  })
  const peer = await peerContext.newPage()
  const wire = await watchGame(page)
  const peerWire = await watchGame(peer)
  const events = []
  await page.addInitScript(() => {
    window.pointerEvidence = []
    for (const type of [
      'pointerdown',
      'pointerup',
      'pointermove',
      'pointercancel',
      'lostpointercapture',
    ]) {
      document.addEventListener(
        type,
        (event) => {
          if (event.target !== document.querySelector('canvas#board')) return
          window.pointerEvidence.push({
            type,
            at: performance.now(),
            trusted: event.isTrusted,
            buttons: event.buttons,
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
          })
        },
        true,
      )
    }
  })
  try {
    await Promise.all([ready(page, origin), ready(peer, origin)])
    await requireFreshFixture(page)
    const retained = await page.locator('canvas#board').elementHandle()
    const identities = await Promise.all(
      [page, peer].map((player) =>
        player.evaluate(async () => (await fetch('/api/v1/session/identity')).json()),
      ),
    )
    expect(identities[0].subject).toBeTruthy()
    expect(identities[1].subject).toBeTruthy()
    expect(identities[0].subject).not.toBe(identities[1].subject)
    const background = (await pixels(page, [{ x: 500000, y: 200000 }]))[0]
    await drag(page, wire, moving, { x: 500000, y: 200000 })
    const base = await currentGame(page)
    expect(base.ownTurn).toBeTruthy()
    const before = structuredClone(group(base, neighbor))
    await joinPrecision(page)
    const heldPoint = await drag(
      page,
      wire,
      moving,
      { transform: before.transform },
      { hold: true, wait: false },
    )
    await expectPainted(page, [referencePoint(moving, heldPoint.transform)], background)
    // Wait for the final remote pose before picking its neighbor; an in-flight
    // preview can cross the click point and correctly block selection there.
    await expect
      .poll(
        () =>
          peerWire.actions().find((action) => action.affectedPieceIds.includes(moving))
            ?.intendedTransform,
        { timeout: 20000 },
      )
      .toEqual(heldPoint.transform)
    await frames(peer)
    events.push({
      at: Date.now(),
      marker: 'owner carrying with button released before peer move',
      before,
    })
    const changed = scenario === 'changed-neighbor' ? neighbor : unrelated
    await drag(peer, peerWire, changed, { x: 800000, y: 600000 })
    const result = await command(peer, 'Confirm changes', 'confirm')
    events.push({ at: Date.now(), marker: 'peer confirmation', result })
    expect(result.outcome).toBe('confirmed')
    // Observe delivery to this client's socket, not just an HTTP read of the newer board.
    await expect
      .poll(() => wire.snapshot?.boardVersion, { timeout: 20000 })
      .toBeGreaterThan(base.snapshot.boardVersion)
    await expect(page.locator('#app')).toHaveAttribute('data-connection', 'ready', {
      timeout: 20000,
    })
    await expect(page.locator('#app')).toHaveAttribute('data-preview-pending', 'false')
    const after = await currentGame(page)
    const afterNeighbor = group(after, neighbor)
    if (scenario === 'changed-neighbor') expect(afterNeighbor).not.toEqual(before)
    else expect(afterNeighbor).toEqual(before)
    expect(group(after, changed)).not.toEqual(group(base, changed))
    await expectRetained(retained)
    await expectHolding(page, true)

    const view = await camera(page)
    const heldWorld = referencePoint(moving, heldPoint.transform)
    const hoverWorld = {
      x: heldWorld.x + (heldPoint.start.x - heldPoint.end.x) / view.scale,
      y: heldWorld.y + (heldPoint.start.y - heldPoint.end.y) / view.scale,
    }
    const beforeHover = (await pixels(page, [hoverWorld]))[0]
    const sentBeforeHover = wire.submissions().length
    await page.mouse.move(heldPoint.start.x, heldPoint.start.y, { steps: 4 })
    await expectHolding(page, true)
    await expect
      .poll(() => wire.submissions().length, { timeout: 20000 })
      .toBeGreaterThan(sentBeforeHover)
    await expectPainted(page, [hoverWorld], background)
    await expect
      .poll(async () => difference(beforeHover, (await pixels(page, [hoverWorld]))[0]))
      .toBeGreaterThan(5)
    await page.mouse.move(heldPoint.end.x, heldPoint.end.y, { steps: 4 })
    await expectHolding(page, true)
    await expectPainted(page, [heldWorld], background)
    const held = await page.evaluate(() => window.pointerEvidence)
    events.push({
      at: Date.now(),
      marker: 'owner hover still moves piece after peer synchronization',
      afterNeighbor,
      boardVersion: after.snapshot.boardVersion,
      pointerEvidence: held,
    })
    const lastDown = held.findLastIndex((event) => event.type === 'pointerdown')
    expect(lastDown).toBeGreaterThanOrEqual(0)
    expect(held[lastDown].trusted).toBe(true)
    const release = held.findIndex((event, index) => index > lastDown && event.type === 'pointerup')
    expect(release).toBeGreaterThan(lastDown)
    expect(held[release].trusted).toBe(true)
    expect(held[release].buttons).toBe(0)
    const hoverMoves = held.slice(release + 1).filter((event) => event.type === 'pointermove')
    expect(hoverMoves.length).toBeGreaterThan(0)
    expect(hoverMoves.every((event) => event.trusted && event.buttons === 0)).toBe(true)
    const previousReceipts = wire.receipts.length
    await page.mouse.click(heldPoint.end.x, heldPoint.end.y)
    await expectHolding(page, false)
    await settled(page, wire, previousReceipts)
    await fitCanvas(page)
    const last = wire.receipts.at(-1)
    events.push({ at: Date.now(), marker: 'post-drop-click receipt', last })
    const action = last.actions.find((item) => item.affectedPieceIds.includes(moving))
    expect(action).toBeTruthy()
    if (scenario === 'changed-neighbor') expect(action.affectedPieceIds).not.toContain(neighbor)
    else expect(action.affectedPieceIds).toContain(neighbor)
    const expected = [...new Set(last.actions.flatMap((item) => item.affectedPieceIds))].sort()
    await expect.poll(() => previewIds(wire), { timeout: 20000 }).toEqual(expected)
    await expect.poll(() => previewIds(peerWire), { timeout: 20000 }).toEqual(expected)
    // Moving the pointers out after dropping removes cursor decorations from sampled cells.
    await page.mouse.move(1, 1)
    await peer.mouse.move(1, 1)
    const renderedPoints = action.affectedPieceIds.map((id) =>
      referencePoint(id, action.intendedTransform),
    )
    for (const player of [page, peer]) await expectPainted(player, renderedPoints, background)
    events.push({
      at: Date.now(),
      marker: 'Canvas pixels after drop click',
      owner: await pixels(page, renderedPoints),
      peer: await pixels(peer, renderedPoints),
    })
    const ownResult = await command(page, 'Confirm changes', 'confirm')
    events.push({ at: Date.now(), marker: 'owner confirmation', ownResult })
    expect(ownResult.outcome).toBe('confirmed')
    await expect
      .poll(
        async () =>
          group(await currentGame(peer), moving)
            ?.pieceIds.slice()
            .sort(),
        { timeout: 20000 },
      )
      .toEqual(action.affectedPieceIds.slice().sort())
    await peer.reload()
    await ready(peer)
    expect(
      group(await currentGame(peer), moving)
        .pieceIds.slice()
        .sort(),
    ).toEqual(action.affectedPieceIds.slice().sort())
    await expectPainted(peer, renderedPoints, background)
    await expectRetained(retained)
  } finally {
    await testInfo.attach('neighbor-timeline.json', {
      body: Buffer.from(
        JSON.stringify(
          {
            scenario,
            moving,
            neighbor,
            unrelated,
            events,
            owner: wire.evidence(),
            peer: peerWire.evidence(),
          },
          null,
          2,
        ),
      ),
      contentType: 'application/json',
    })
    await peerContext.close()
  }
})
