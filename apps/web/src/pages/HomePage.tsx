/* SVG coordinates are numeric by design. */
import { memo, useEffect, useRef, useState } from 'react'
import { ChatPanel } from '../chat/ChatPanel.tsx'
import { PlayerStrip } from '../game/PlayerStrip.tsx'
import { matrix, useLiveBoard } from '../game/use-live-board.ts'
import { t } from '../i18n/translate.ts'
import './HomePage.css'

const MAX_ZOOM = 7.2

// The reviewed page's movable pill stays within the visible viewport.
const clampPill = (position: { x: number; y: number }, pill: HTMLElement) => {
  const { width, height } = pill.getBoundingClientRect()
  return {
    x: Math.max(0, Math.min(window.innerWidth - width, position.x)),
    y: Math.max(0, Math.min(window.innerHeight - height, position.y)),
  }
}

// Like the reviewed GroupArtwork, clip the whole image once for a connected group.
const Artwork = memo(function Artwork({
  id,
  path,
  hasImage,
}: {
  id: string
  path: string
  hasImage: boolean
}) {
  const clipId = `joined-${id}`
  return (
    <>
      {path && hasImage && (
        <>
          <defs>
            <clipPath id={clipId}>
              <path d={path} />
            </clipPath>
          </defs>
          <use href="#board-artwork" clipPath={`url(#${clipId})`} pointerEvents="none" />
        </>
      )}
      <path
        d={path}
        fill={hasImage ? 'transparent' : '#999'}
        stroke="#514b42"
        strokeWidth="0.8"
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
      />
    </>
  )
})

function Countdown({ serverTime, endsAt }: { serverTime: string; endsAt: string }) {
  const duration = (milliseconds: number) => {
    const seconds = Math.max(0, Math.floor(milliseconds / 1000))
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
      .map((n) => String(n).padStart(2, '0'))
      .join(':')
  }
  const [time, setTime] = useState(() => duration(Date.parse(endsAt) - Date.parse(serverTime)))
  useEffect(() => {
    const deadline = Date.now() + Date.parse(endsAt) - Date.parse(serverTime)
    const timer = window.setInterval(() => {
      setTime(duration(deadline - Date.now()))
    }, 1000)
    return () => {
      window.clearInterval(timer)
    }
  }, [serverTime, endsAt])
  return time
}

// This component is keyed by day, puzzle and own turn. A previous complete
// reading is presentation only; canMove and commands use the current proof.
function MoveCounts({
  saved,
  pending,
  hasTurn,
}: {
  saved: number | null
  pending: number | null
  hasTurn: boolean
}) {
  const [last, setLast] = useState<{ saved: number; pending: number } | null>(null)
  const complete = saved !== null && pending !== null && saved >= pending
  if (complete && (last?.saved !== saved || last.pending !== pending)) {
    setLast({ saved, pending })
  }
  const shownSaved = complete ? saved : (last?.saved ?? saved)
  const shownPending = complete ? pending : last?.pending
  const remaining = shownSaved != null && shownPending != null ? shownSaved - shownPending : null
  const unknown = t('game.unknownCount')
  return (
    <div
      className="pill-count"
      aria-busy={!complete}
      title={!complete && last ? t('game.lastKnownCounts') : undefined}
    >
      <strong>{t('home.remaining', { count: remaining ?? unknown })}</strong>
      <div className="dots">
        {Array.from({ length: 5 }, (_, i) => (
          <i key={i} className={remaining !== null && i < remaining ? 'available' : ''} />
        ))}
      </div>
      <span>{t('game.pending', { count: shownPending ?? unknown })}</span>
      {hasTurn && <span>{t('game.savedAllowance', { count: shownSaved ?? unknown })}</span>}
    </div>
  )
}

export function HomePage() {
  const {
    state,
    client,
    game,
    actions,
    undoPending,
    pendingMoves,
    canMove,
    summaryUnavailable,
    retrySummary,
    proven,
    selected,
    error,
    setError,
    overlay,
    setOverlay,
    reference,
    setReference,
    ghost,
    dragging,
    board,
    pending,
    pan: panRef,
    camera,
    setCamera,
    width,
    height,
    bounds,
    previews,
    previewOwners,
    ghostIds,
    previewed,
    pieceMap,
    paths,
    connected,
    workspace,
    play,
    image,
    supportedImage,
    imageError,
    down,
    move,
    leave,
    up,
    abort,
    rotate,
    cancel,
    undo,
    confirm,
  } = useLiveBoard()
  const [pillPosition, setPillPosition] = useState<{ x: number; y: number } | null>(null)
  const pillRef = useRef<HTMLDivElement>(null)
  const pillDrag = useRef<{ x: number; y: number; left: number; top: number } | null>(null)
  const zoomFocus = useRef<string | null>(null)
  useEffect(() => {
    const resize = () => {
      setPillPosition((position) =>
        position && pillRef.current ? clampPill(position, pillRef.current) : position,
      )
      setCamera({ zoom: 1, x: 0, y: 0 })
      zoomFocus.current = null
    }
    window.addEventListener('resize', resize)
    return () => {
      window.removeEventListener('resize', resize)
    }
  }, [setCamera])
  const constrainCamera = (zoom: number, x: number, y: number) => {
    const maxX = Math.max(0, (width - width / zoom) / 2),
      maxY = Math.max(0, (height - height / zoom) / 2)
    return { zoom, x: Math.max(-maxX, Math.min(maxX, x)), y: Math.max(-maxY, Math.min(maxY, y)) }
  }
  const zoomCanvas = (factor: number) => {
    let focusId = selected?.pieceIds[0] ?? zoomFocus.current
    if (!focusId && factor > 1 && camera.zoom === 1 && game && workspace) {
      let nearest = Number.POSITIVE_INFINITY
      for (const group of game.snapshot.groups) {
        const piece = pieceMap.get(group.pieceIds[0].toLowerCase())
        if (!piece) continue
        const x = piece.solvedPosition.x + piece.referencePoint.x
        const y = piece.solvedPosition.y + piece.referencePoint.y
        const angle = (group.transform.rotation * Math.PI) / 180000
        const dx =
          Math.cos(angle) * x -
          Math.sin(angle) * y +
          group.transform.translation.x -
          (workspace.min.x + workspace.max.x) / 2
        const dy =
          Math.sin(angle) * x +
          Math.cos(angle) * y +
          group.transform.translation.y -
          (workspace.min.y + workspace.max.y) / 2
        const distance = Math.hypot(dx, dy)
        if (distance < nearest) {
          nearest = distance
          focusId = piece.pieceId
        }
      }
    }
    const piece = focusId ? pieceMap.get(focusId.toLowerCase()) : null
    const group = focusId ? game?.snapshot.groups.find((g) => g.pieceIds.includes(focusId)) : null
    const transform = selected?.transform ?? group?.transform
    if (factor > 1 && focusId) zoomFocus.current = focusId
    setCamera((current) => {
      const zoom = Math.max(1, Math.min(MAX_ZOOM, current.zoom * factor))
      if (factor > 1 && piece && transform && workspace) {
        const x = piece.solvedPosition.x + piece.referencePoint.x,
          y = piece.solvedPosition.y + piece.referencePoint.y
        const angle = (transform.rotation * Math.PI) / 180000
        return constrainCamera(
          zoom,
          Math.cos(angle) * x -
            Math.sin(angle) * y +
            transform.translation.x -
            (workspace.min.x + workspace.max.x) / 2,
          Math.sin(angle) * x +
            Math.cos(angle) * y +
            transform.translation.y -
            (workspace.min.y + workspace.max.y) / 2,
        )
      }
      return constrainCamera(zoom, current.x, current.y)
    })
  }
  const committedRemaining = game?.allowance?.remaining ?? null
  const remaining =
    committedRemaining === null || pendingMoves === null ? null : committedRemaining - pendingMoves
  return (
    <main
      className="app"
      data-connection={state.connection}
      data-preview-pending={String(state.previewPending)}
      data-accepted={String(actions.length > 0 && !state.previewPending)}
      onContextMenu={(event) => {
        if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
          return
        event.preventDefault()
        if (pending.current?.active) rotate(pending.current.group)
      }}
    >
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">{t('symbol.brand')}</span>
          <div>
            <h1>{t('app.name')}</h1>
            <span>
              {t(
                game?.definition.image === 'fixture://hoi-an-generated'
                  ? 'game.generatedCaption'
                  : 'live.local',
              )}
            </span>
          </div>
        </div>
        <div className="top-right">
          <span className="piece-tally" data-testid="live-tally">
            {t('live.groups', { count: game?.snapshot.groups.length ?? t('game.unknownCount') })}
          </span>
          <span
            className="progress-count"
            aria-label={t('game.progressLabel', {
              count: game ? connected : t('game.unknownCount'),
              total: game?.definition.pieces.length ?? t('game.unknownCount'),
            })}
          >
            <span aria-hidden="true">
              {t('live.progress', {
                count: game ? connected : t('game.unknownCount'),
                total: game?.definition.pieces.length ?? t('game.unknownCount'),
              })}
            </span>
          </span>
          <span className="timer">
            {game ? (
              <Countdown
                key={game.snapshot.puzzleId}
                serverTime={game.serverTime}
                endsAt={game.endsAt}
              />
            ) : (
              t('game.unknownCount')
            )}
          </span>
          <button
            className="overlay-toggle"
            type="button"
            aria-pressed={overlay}
            onClick={() => {
              setOverlay(!overlay)
            }}
          >
            <span aria-hidden="true">{t('symbol.overlay')}</span>
            {t(overlay ? 'home.pictureOn' : 'home.pictureOff')}
          </button>
          <button
            className="header-action"
            type="button"
            aria-label={t(reference ? 'home.hideReference' : 'home.showReference')}
            aria-pressed={reference}
            onClick={() => {
              setReference(!reference)
            }}
          >
            {t('home.view')}
          </button>
        </div>
      </header>
      <section className="workspace">
        <div className="board-wrap">
          <div className="board-scroll">
            <svg
              ref={board}
              style={{
                aspectRatio: `${String(width)} / ${String(height)}`,
                width: `min(100%, calc((100dvh - var(--board-chrome)) * ${String(width / height)}))`,
              }}
              className={camera.zoom > 1 ? 'board is-zoomed' : 'board'}
              viewBox={bounds}
              role="img"
              aria-label={t('live.board')}
              aria-describedby="canvas-help"
              onPointerDown={(event) => {
                if (event.button !== 0 || event.target !== event.currentTarget) return
                if (event.pointerType === 'touch') {
                  let nearest: { group: NonNullable<typeof selected>; distance: number } | null =
                    null
                  for (const element of event.currentTarget.querySelectorAll<SVGGElement>(
                    '[data-group-id], [data-preview-action]',
                  )) {
                    const rect = element.querySelector(':scope > path')?.getBoundingClientRect()
                    if (!rect) continue
                    if (!rect.width || !rect.height) continue
                    const distance = Math.hypot(
                      Math.max(rect.left - event.clientX, 0, event.clientX - rect.right),
                      Math.max(rect.top - event.clientY, 0, event.clientY - rect.bottom),
                    )
                    if (distance > 22 || (nearest && distance >= nearest.distance)) continue
                    const action = actions.find(
                      (item) => item.actionId === element.dataset.previewAction,
                    )
                    const group = action
                      ? {
                          groupId: action.targetId,
                          revision: 0,
                          pieceIds: action.affectedPieceIds,
                          transform: action.intendedTransform,
                          finalPosition: false,
                        }
                      : game?.snapshot.groups.find(
                          (item) =>
                            item.groupId === element.dataset.groupId && !!element.dataset.pieceIds,
                        )
                    if (group) nearest = { group, distance }
                  }
                  if (nearest) {
                    down(event, nearest.group)
                    return
                  }
                }
                if (camera.zoom <= 1) return
                const m = board.current?.getScreenCTM()
                if (!m?.a || !m.d) return
                event.currentTarget.setPointerCapture(event.pointerId)
                panRef.current = {
                  x: event.clientX,
                  y: event.clientY,
                  originX: camera.x,
                  originY: camera.y,
                  scaleX: 1 / m.a,
                  scaleY: 1 / m.d,
                }
              }}
              onPointerMove={move}
              onPointerLeave={leave}
              onPointerUp={up}
              onPointerCancel={abort}
              onContextMenu={(event) => {
                event.preventDefault()
                event.stopPropagation()
                if (pending.current?.active) rotate(pending.current.group)
              }}
            >
              {play && (
                <rect
                  x={play.min.x}
                  y={play.min.y}
                  width={play.max.x - play.min.x}
                  height={play.max.y - play.min.y}
                  rx="16000"
                  fill="#d0c8b9"
                  stroke="#b8ae9d"
                  strokeWidth="3000"
                  pointerEvents="none"
                />
              )}
              {image && supportedImage && (
                <>
                  <defs>
                    <image
                      id="board-artwork"
                      href={supportedImage}
                      x={image.min.x}
                      y={image.min.y}
                      width={image.max.x - image.min.x}
                      height={image.max.y - image.min.y}
                      preserveAspectRatio="xMidYMid slice"
                    />
                  </defs>
                  <use
                    data-picture-overlay="true"
                    href="#board-artwork"
                    width={image.max.x - image.min.x}
                    height={image.max.y - image.min.y}
                    opacity={overlay ? '.22' : '0'}
                    pointerEvents="none"
                  />
                </>
              )}
              {game?.snapshot.groups.map((group) => {
                const ids = group.pieceIds.filter((id) => !previewed.has(id.toLowerCase()))
                return (
                  <g
                    key={group.groupId}
                    className="board-piece"
                    data-group-id={group.groupId}
                    data-piece-ids={ids.join(',')}
                    transform={matrix(group.transform)}
                    onPointerDown={(event) => {
                      down(event, group)
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      rotate(group)
                    }}
                  >
                    <Artwork
                      id={`board-${group.groupId}`}
                      path={paths(ids)}
                      hasImage={Boolean(supportedImage && image)}
                    />
                  </g>
                )
              })}
              {previews.map((action) => {
                const ids = action.affectedPieceIds.filter(
                  (id) =>
                    !ghostIds.has(id.toLowerCase()) &&
                    previewOwners.get(id.toLowerCase()) === action.actionId,
                )
                const own = actions.find((item) => item.actionId === action.actionId)
                const group = own
                  ? {
                      groupId: own.targetId,
                      revision: 0,
                      pieceIds: own.affectedPieceIds,
                      transform: action.intendedTransform,
                      finalPosition: false,
                    }
                  : null
                return ids.length ? (
                  <g
                    key={action.actionId}
                    className="board-piece"
                    data-preview-action={action.actionId}
                    data-preview-piece-ids={ids.join(',')}
                    transform={matrix(action.intendedTransform)}
                    onPointerDown={(event) => {
                      if (group) down(event, group)
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      if (group) rotate(group)
                      else if (pending.current?.active) rotate(pending.current.group)
                    }}
                  >
                    <Artwork
                      id={`preview-${action.actionId}`}
                      path={paths(ids)}
                      hasImage={Boolean(supportedImage && image)}
                    />
                  </g>
                ) : null
              })}
              {ghost && (
                <g
                  className="selection-ghost"
                  data-local-ghost="true"
                  transform={matrix(ghost.transform)}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    if (pending.current?.active) rotate(pending.current.group)
                  }}
                >
                  <Artwork
                    id="ghost"
                    path={paths(ghost.ids)}
                    hasImage={Boolean(supportedImage && image)}
                  />
                </g>
              )}
              {Object.values(state.cursors).map(
                (cursor) =>
                  cursor.position && (
                    <g
                      key={cursor.cursorId}
                      data-remote-cursor={cursor.cursorId}
                      transform={`translate(${String(cursor.position.x)} ${String(cursor.position.y)}) scale(${String(width / camera.zoom / 1000)})`}
                      pointerEvents="none"
                      aria-hidden="true"
                    >
                      <path
                        d="M 0 0 L 0 23 L 6 17 L 11 27 L 15 25 L 10 15 L 19 15 Z"
                        fill="#ae563d"
                        stroke="white"
                        strokeWidth="2"
                      />
                      <text
                        x="20"
                        y="24"
                        fontSize="16"
                        fill="#49372f"
                        stroke="white"
                        strokeWidth="3"
                        paintOrder="stroke"
                      >
                        {cursor.displayName}
                      </text>
                    </g>
                  ),
              )}
            </svg>
          </div>
          {reference && supportedImage && (
            <div className="reference-card">
              <img
                src={supportedImage}
                alt={t(
                  game?.definition.image === 'fixture://hoi-an-generated'
                    ? 'game.generatedAlt'
                    : game?.definition.image === 'fixture://original-landscape'
                      ? 'live.fixtureAlt'
                      : 'game.importedImage',
                )}
              />
              <span>
                {t(
                  game?.definition.image === 'fixture://hoi-an-generated'
                    ? 'game.generatedCaption'
                    : game?.definition.image === 'fixture://original-landscape'
                      ? 'live.fixture'
                      : 'game.importedImage',
                )}
              </span>
            </div>
          )}
        </div>
        <div className="feedback" aria-live="polite" role="status">
          {(Boolean(state.recoveryView) || Object.keys(state.peerRecoveryViews).length > 0) && (
            <>
              {t('game.recoveryView')}
              <br />
            </>
          )}
          {imageError && (
            <>
              {imageError}
              <br />
            </>
          )}
          {error ??
            state.issue ??
            (summaryUnavailable ? t('game.summaryUnavailable') : null) ??
            (state.connection === 'ready' && game?.allowance?.remaining === 0
              ? t('game.noMoves')
              : null) ??
            (remaining === 0 ? t('game.movesInBatch') : null) ??
            (selected && remaining !== null && remaining > 0 && !canMove(selected)
              ? t('game.notEnoughMovesForGroup')
              : null) ??
            t(state.connection === 'ready' ? 'probe.ready' : 'live.connecting')}
        </div>
      </section>
      <p id="canvas-help" className="visually-hidden">
        {t('home.canvasHelp')}
      </p>
      {state.connection === 'disconnected' && (
        <button
          className="reconnect"
          type="button"
          onClick={() => {
            setError(null)
            void client.connect().catch(() => {
              /* adapter publishes connection errors */
            })
          }}
        >
          {t('probe.reconnect')}
        </button>
      )}
      {summaryUnavailable && (
        <button className="reconnect" type="button" onClick={retrySummary}>
          {t('game.retrySummary')}
        </button>
      )}
      <div className="board-controls">
        <div className="canvas-controls" aria-label={t('home.canvasControls')}>
          <button
            type="button"
            onClick={() => {
              if (selected) rotate(selected)
            }}
            disabled={
              !selected ||
              !canMove(selected) ||
              state.connection !== 'ready' ||
              (!!game?.ownTurn && proven === null)
            }
            aria-label={t('home.rotate')}
            title={t('home.rotate')}
          >
            {t('symbol.rotate')}
          </button>
          <button
            type="button"
            onClick={() => {
              zoomCanvas(1.8)
            }}
            disabled={camera.zoom >= MAX_ZOOM}
            aria-label={t('home.zoomIn')}
            title={t('home.zoomIn')}
          >
            {t('symbol.zoomIn')}
          </button>
          <button
            type="button"
            onClick={() => {
              zoomCanvas(1 / 1.8)
            }}
            disabled={camera.zoom <= 1}
            aria-label={t('home.zoomOut')}
            title={t('home.zoomOut')}
          >
            {t('symbol.zoomOut')}
          </button>
          <button
            type="button"
            onClick={() => {
              zoomFocus.current = null
              setCamera({ zoom: 1, x: 0, y: 0 })
            }}
            disabled={camera.zoom === 1}
            aria-label={t('home.fitCanvas')}
            title={t('home.fitCanvas')}
          >
            {t('symbol.fitCanvas')}
          </button>
        </div>
        <div className="pill-slot">
          <div
            className="move-pill"
            ref={pillRef}
            style={
              pillPosition
                ? { position: 'fixed', left: pillPosition.x, top: pillPosition.y }
                : undefined
            }
          >
            <button
              className="pill-handle"
              aria-label={t('home.movePill')}
              onPointerDown={(event) => {
                event.stopPropagation()
                event.currentTarget.setPointerCapture(event.pointerId)
                const rect = event.currentTarget.parentElement?.getBoundingClientRect()
                if (!rect) return
                pillDrag.current = {
                  x: event.clientX,
                  y: event.clientY,
                  left: rect.left,
                  top: rect.top,
                }
              }}
              onPointerMove={(event) => {
                if (!pillDrag.current || !pillRef.current) return
                event.stopPropagation()
                const origin = pillDrag.current
                setPillPosition(
                  clampPill(
                    {
                      x: origin.left + event.clientX - origin.x,
                      y: origin.top + event.clientY - origin.y,
                    },
                    pillRef.current,
                  ),
                )
              }}
              onPointerUp={(event) => {
                event.stopPropagation()
                pillDrag.current = null
              }}
              onPointerCancel={() => {
                pillDrag.current = null
              }}
            >
              {t('symbol.grip')}
            </button>
            <MoveCounts
              key={JSON.stringify([game?.day, game?.snapshot.puzzleId, game?.ownTurn?.turnId])}
              saved={committedRemaining}
              pending={game ? (proven?.length === 0 ? 0 : pendingMoves) : null}
              hasTurn={Boolean(game?.ownTurn)}
            />
            <button
              className="pill-action"
              disabled={!game?.ownTurn || state.connection !== 'ready'}
              onClick={cancel}
              aria-label={t('game.cancel')}
            >
              {t('symbol.close')}
            </button>
            <button
              className="pill-action"
              disabled={
                (!actions.length && !undoPending) ||
                dragging ||
                state.previewPending ||
                state.connection !== 'ready'
              }
              onClick={undo}
              aria-label={t('home.undo')}
            >
              {t('symbol.undo')}
            </button>
            <button
              className="pill-confirm"
              disabled={
                dragging ||
                !actions.length ||
                state.previewPending ||
                state.connection !== 'ready' ||
                !!state.issue ||
                !!state.pendingConfirm ||
                !!state.unresolvedCommand ||
                !game?.ownTurn
              }
              onClick={confirm}
              aria-label={t('home.confirm')}
            >
              {t('symbol.confirm')}
            </button>
          </div>
        </div>
      </div>
      {state.pendingConfirm && (
        <div className="recovery-controls">
          <button type="button" onClick={confirm}>
            {t('game.confirmRetry')}
          </button>
          <button
            type="button"
            onClick={() => {
              void client.resolveConfirm().catch((e: unknown) => {
                setError(String(e))
              })
            }}
          >
            {t('game.resolve')}
          </button>
        </div>
      )}
      {state.unresolvedCommand && (
        <div className="recovery-controls">
          <button
            type="button"
            onClick={() => {
              void client.resolveCancelCommand().catch((e: unknown) => {
                setError(String(e))
              })
            }}
          >
            {t('game.resolve')}
          </button>
        </div>
      )}
      <ChatPanel
        ready={state.connection === 'ready'}
        presence={
          <PlayerStrip puzzleId={game?.snapshot.puzzleId} ready={state.connection === 'ready'} />
        }
      />
    </main>
  )
}
