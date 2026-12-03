# Remaining work and product decisions

The local game is implemented. Public release, privacy workflows and the features below are not
complete. [Architecture](ARCHITECTURE.md) describes current behavior; source and tests own the details.

## Keep the product simple

- One shared daily puzzle, UTC midnight deadline, five moves per anonymous identity.
- 60 pieces by default, maximum 80; original landscape, shared loose pieces, faint reference,
  Fit/pan/zoom, docked move controls, Undo and real Confirm. No private piece bag.
- English first; MIT software license. Artwork rights are separate.
- No required sign-up or admin login; operator tools run locally. Keep basic rate limits.
  Bots are an accepted tradeoff: no mandatory challenge, covert fingerprinting or one-player-per-IP rule.
- Short fading chat popups by the bottom input, no transcript; 40 graphemes. Mask detected bad words
  as `****`. Filtering and moderation still need implementation/verification.
- Puzzle records rather than player rankings: moves, distinct contributors and solve time
  (no solve time for unfinished puzzles). Aggregate meaningful confirmed actions in an activity ticker.
- No paid-service assumption or third-party analytics. First-party aggregates require policy review.

## Next development work

1. Finish connection recovery: silent streams after successful handoff and remaining command/summary
   HTTP deadlines, preserving unresolved saves.
2. Verify completion/read-only behavior (show **Finished**, invite a return tomorrow), UTC rollover,
   unavailable-day UX, touch/keyboard accessibility and deterministic rendering/hit-testing order.
   Future z-order needs a normalized group-ID tie-breaker, including initial groups.
3. Implement the approved public identity, privacy and moderation behavior below.
4. Build curation/operator tools, puzzle records, archives and dashboard; replay can follow archives.
5. Measure a single-server release before considering another node, Redis or Kubernetes.

Targets needing evidence: WCAG 2.2 AA outside the canvas, keyboard canvas play/non-WebGL fallback,
60 FPS desktop, graceful 30 FPS on older phones, <250 ms p95 acknowledgement and <300 ms peer updates.
They are goals, not guarantees. Historical loopback demos do not establish them.

## Identity and chat still to finish

Public names use adjective + fruit + three digits, separate from private UUIDs. Allocate transactionally
and render as text. The reviewed proposal allows one reroll before the first public action, reserves
used public names, and reuses unused names only after approved inactivity cleanup.
**C9 remains open:** word lists and hide-my-name behavior.

Check public message length, rate limits, repeat suppression, reports, mutes and retraction.
Any later moderation storage keeps only masked content for an approved period, with no public history.
Optional passkeys, browser keys and bot challenges remain later options.

## Privacy requirements still to implement

- Anonymize attribution **30 days after an identity's first move on that puzzle**, or immediately on
  **Delete my data**. Cover source events, contributions, projections, caches, queued output and archives.
- Use a fresh random placeholder per identity/puzzle, with “A traveler” and a generic avatar. Keep
  anonymous totals/replay and distinct players' command IDs; do not link placeholders back to profiles
  or reserved names. Later moves on the same puzzle may expire sooner than 30 days.
- Serialize cleanup with projection. Reads and delayed broadcasts suppress expired attribution even
  before cleanup finishes; rebuilding/replaying cannot restore names.
- Delete personal sessions, keys, risk data, sanctions and relevant chat content; unlink reserved names
  and reporter references. A deleted-message report retains only permitted category/timestamps, clearing
  content link, reporter and resolution atomically. Extended moderation cases lose author attribution
  at 30 days. Any necessary identity tombstone has no profile/activity link.
- **Anonymize all restored names and linked activity before public exposure**, even if under 30 days.
  Cover every projection/cache/queue and verify anonymous rebuild/replay. Do not retain a long-lived
  deletion ledger to recover named activity. This needs a reviewed restore implementation.

**C7 remains open:** operator legal identity/jurisdiction, minimum age, policy wording and other retention.
Earlier seven-day logs, 400-day cookie, idle-identity cleanup and moderation periods were proposals,
not approved defaults. Current local command receipts remain indefinitely retained until this work lands.

## Before public release

The intended first public beta is one server, unannounced. The existing packet is tooling, not launch approval.

- Resolve **C7–C9**. **C8** covers future artwork curation, rights/attribution, license categories and
  disputed places. Online availability is not reuse permission. Approve takedown/reserve behavior;
  never silently replace an issued board or grant new allowance through substitution.
- Prepare approved future UTC boards and an unavailable-day policy. Publish terms, privacy,
  copyright/abuse contacts and accessibility information; establish moderation/report handling.
- Implement and test expiry, deletion and restored-backup anonymization, including concurrent projection,
  delayed cleanup, two identities sharing a command ID, anonymous replay and restore after deletion.
- Review public origin, trusted TLS/renewal, access boundaries, abuse limits, capacity, monitoring,
  independent backup custody and rollback. Complete the planned external security review.
- Test the exact configuration on two devices: WSS/SSE, five pending actions/sixth refusal, Undo,
  Confirm/reload/unknown replies, network recovery, midnight and restart. Use disposable data.
- Enable public routing only after explicit approval. Never treat a source update as permission to
  restart an existing installation, migrate its data or expose it.

Monitor saves/rejections, commit latency, board age/scheduled days, rollover, writer ownership,
connections/resyncs/slow consumers, chat and host resources. Keep confirmed events separate from
throwaway motion/presence when adding future fanout or projections.
