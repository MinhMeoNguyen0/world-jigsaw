# WORLD JIGSAW — Complete Product and Engineering Blueprint

**Version:** 3.2

**Status:** Proposed design specification; remaining decisions are marked OPEN C7, C8 and C9.

**Core concept:** One world, one daily destination, one shared jigsaw puzzle, five accepted moves per anonymous contributor, and a global countdown.

---

## Changelog

### v3.2 (2026-11-07)

Records the captain’s decisions on local deployment, puzzle size and feel, popup chat, moderation, art, records, language and MIT. Corrects move admission, transaction rollback and deletion. Player attribution is anonymized at 30 days or immediately on request, and all public-exposure prerequisites precede the beta. The v3.1 changelog below is historical.

### v3.1 (2026-11-07)

Corrections from an end-to-end gap review. This version fixes contradictions and fills in engineering defaults. It takes **none of the twelve captain decisions (C1–C12)**: each is marked inline as **OPEN Cn** with its options and a recommendation. It does adopt engineering defaults, including the player-visible ones listed at the end of this entry.

- **Lifecycle (§1.1, §1.3, §12):** "current puzzle" is now separate from `ACTIVE`, so an early-completed puzzle no longer breaks "exactly one ACTIVE". Added `DRAFT`, `READY` and `WITHDRAWN`; dropped `ARCHIVED` (the archive is every past puzzle). Completion happens inside the move transaction. The midnight cutoff is a conditional database update.
- **IDs, units and coordinates (§6.4, §7.2):** UUID puzzle IDs; integer group IDs scoped to a puzzle; world units are pixels of the solved image; a rule for which group ID survives a merge.
- **Geometry (§7.1, §18, §20):** generated once per puzzle by one TypeScript generator and stored. Java only needs the grid, neighbors and solved positions. The two languages agree through shared test vectors, not shared seeds.
- **Board rules and leases (§7.3, §7.6):** stacking order, table bounds, anchored islands, snap distance, "Find an open area", and lease timings.
- **Protocol (§6.4, §13, §16):** `group.*` message names; a message envelope with protocol version; added messages (`quota.updated`, `challenge.required`, chat acknowledgements, time sync, `lease.revoked`, `client.outdated`, `server.restarting`); one error-code list (§13.3); RFC 9457 errors for HTTP; app, API and WebSocket on one origin.
- **Identity (§2.1, §4, §5):** identities created at first interaction; session lifetime; rename rules; avatars that don't depend on emoji; sanctions; a new retention and deletion section (§5.8).
- **Data model (§12):** the current-state tables are the recovery truth. `puzzle_events` doubles as the outbox and the idempotency record, so `move_commands` and `outbox_events` are removed and `puzzle_snapshots` is deferred. Added the missing columns and tables.
- **Activity (§8):** one list of domain event kinds, one list of public kinds with a mapping between them, and projection names that match §12.
- **Scale (§10):** one serialized coordinator stays the plan, checked by a reveal-burst load test instead of spatial partitioning of moves. Redis arrives only with a second server node.
- **Operations (§11, §15, §19):** deploy rules, backups, admin sign-in with roles and an audit log, a pause-moves switch, failure modes, reserve puzzles, reveal secrecy, and the missing metrics.
- **Roadmap (§5, §21, §22):** §5's "Phase 2" is renamed "post-launch hardening". A minimal session and names now come before two-browser play. Added Epic I (platform and delivery) and Epic J (policy and operations).

**Player-visible defaults adopted in v3.1 (the captain may revise):**
1. One name reroll, only before the identity's first public action; no later rerolls (§4).
2. Finishing early is never shown publicly; only using all five moves appears in activity (§6.1, §8.2).
3. A drop that would join a group someone else is holding is rejected with `TARGET_BUSY`, never turned into a plain reposition (§16 Scenario C).
4. Chat clears at rollover and is not archived (§3.3, §9).
5. Chat is plain text with no links (§9).
6. The archive launches without time-lapse replays; they come in Phase 8 (§3.3, §21).
7. WCAG 2.2 AA outside the canvas, and a read-only board for browsers without WebGL (§7.5).
8. No third-party analytics (§21 Phase 8).
9. A piece or group can be held for at most 30 seconds (§7.3).

**OPEN Cn** marks a remaining captain decision; v3.2 decisions supersede historical defaults.

---

## 0. Executive summary and non-negotiable decisions

World Jigsaw is a browser-based, collaborative daily jigsaw puzzle. At a server-defined time (initially **00:00 UTC**), the platform reveals exactly one curated fine-art image of a city or landmark. Every visitor worldwide sees the **same puzzle instance**, the same global progress, and the same deadline. Anonymous players contribute up to **five accepted drag-and-drop moves per daily puzzle**. Other players' meaningful actions become visible through live puzzle movement, an activity ticker below the board, a global activity dashboard, and chat.

**Decisions:**

1. **Exactly one active global puzzle per UTC day.** Historical puzzles remain viewable but read-only. Countries and cities are themes for the daily artwork, not parallel active puzzle rooms.
2. **Five moves per daily puzzle, not rolling 24-hour cooldowns.** A new UTC day's puzzle grants every recognized anonymous identity a new quota. No rollover of unused moves.
3. **A move is one server-accepted drop**, whether bringing a piece out of the tray, repositioning a loose piece/group, joining two groups, or joining several groups in a single drop. Invalid drops, grabbing, panning, zooming, clicking, chat and watching cost zero.
4. **Commit accepted moves immediately**, atomically with quota and event persistence. The **Confirm** screen only dismisses the contribution summary in the browser; it saves nothing, because nothing is waiting for a dangerous multi-move commit.
5. **No required sign-up.** Users receive a stable, human-friendly name, **Adjective + Fruit + three digits**, e.g. `SleepyMango042`, and a distinct server-side UUID that is never public.
6. **Uniqueness is enforced transactionally.** Display names are unique for all time: a name that has appeared in any public record is never reissued. The UUID, not the display name, is used for identity and access control.
7. **Anonymous identity cannot conclusively establish a human.** Cookie continuity and rate limiting discourage casual evasion without covert device fingerprinting or false human-level guarantees.
8. **Java 21 + Spring Boot** runs the server-authoritative game coordinator, APIs and gateways. React + TypeScript + PixiJS renders the front end. PostgreSQL stores durable truth. Redis is for ephemeral signaling and counters once there is more than one server node; a single node keeps those in memory (§10.5).
9. **At scale, fanout is interest-based.** Everyone has the same durable board, but not every participant receives every mouse movement or drag preview globally. Broadcast durable group changes efficiently; sample and cap nearby cursor presence.
10. **The bottom activity ticker shows notable accepted actions only.** A full dashboard shows aggregate activity and a compact recent event feed. Never stream individual mouse clicks into the public activity timeline.
11. **Use images whose rights permit online interactive reuse.** Do not automatically scrape and republish Fine Art America images without permission/license; curated Wikimedia Commons assets or permissioned artist uploads are better initial sources.

**One-sentence pitch:** *Five moves each. One shared puzzle. One world. Every day.*

**C1 decided:** A portfolio piece and hobby product run by the repository owner; assume no paid services. The owner handles curation, moderation and operations for now.

---

## 1. Daily game and lifecycle

### 1.1 Authoritative UTC schedule

- Example `puzzle_day`: `2026-11-07` (UTC date).
- `starts_at = 2026-11-07T00:00:00Z` and `ends_at = 2026-11-08T00:00:00Z`.
- At any instant there is exactly one **current** puzzle (the `SCHEDULED`, `ACTIVE` or `COMPLETED` puzzle whose `[starts_at, ends_at)` contains now; a `WITHDRAWN` puzzle is never current) and at most one `ACTIVE` puzzle. The current puzzle is `ACTIVE` until it is solved, then `COMPLETED` until `ends_at`. Each puzzle has a globally unique `puzzle_id` (a UUID) independent of its day.
- Everyone sees the same server-supplied `ends_at`. The browser updates a smooth local countdown using an estimated server offset; the server never pushes every tick.
- At the boundary, an unsolved `ACTIVE` puzzle transitions to `EXPIRED` (a solved one is already `COMPLETED`), and the next `SCHEDULED` puzzle transitions to `ACTIVE` in an idempotent, serialized rollover operation. If no puzzle is `SCHEDULED` for the new day, the same rollover transaction assigns a `READY` reserve to that day, activates it and alerts the operator (§1.3).
- If a rollover scheduler is late or fails, read and command paths fail closed for new old-day moves; a leader/scheduler reconciles missing activation.
- Cutoff is serialized admission time, not commit time: after acquiring the puzzle row lock, check `status = 'ACTIVE'`, `owner_epoch`, and database `clock_timestamp() < ends_at`. A move admitted before the deadline may commit afterward; rollover takes the same lock and waits, then expires the old puzzle before activating the next. A move acquiring the lock at or after the deadline is rejected `DAY_ENDED` without quota charge. PostgreSQL `now()` is transaction start time and cannot decide admission.
- A daily puzzle that completes early stays in celebration/read-only mode until the next reset. Users can view the completed image, chat, inspect activity, and browse archives. Do not silently replace it early.

### 1.2 Puzzle sizing and the crowding problem

Use 60 pieces by default and at most 80, chosen before activation. Show a visible countdown to the next 00:00 UTC puzzle. Once solved, display **Finished** and tell visitors to return for the next day's puzzle; accept no more moves. Early completion and unfinished days are possible; tune size within the cap using observed participation.

### 1.3 State machine

```text
DRAFT
    |
    v (assets generated and checked)
READY
    |
    v (assigned a day)
SCHEDULED
    |
    v (UTC start)
ACTIVE -- last piece anchored --> COMPLETED (read-only until ends_at)
    |
    v (UTC end if unsolved)
EXPIRED

Any state -- content withdrawn --> WITHDRAWN
```

A reserve puzzle waits in `READY` with no day. It is used in three ways:
- If no puzzle is `SCHEDULED` for tomorrow by 23:00 UTC, a reserve is assigned tomorrow and becomes `SCHEDULED` (§14). Withdrawing tomorrow's `SCHEDULED` puzzle after 23:00 re-runs this assignment at once.
- If the rollover still finds no `SCHEDULED` puzzle for the new day (the 23:00 job failed, or a late withdrawal raced it), it assigns a reserve to the day and activates it in the rollover transaction. Every path into a new day goes through the rollover, so this is the guard that keeps exactly one current puzzle.
- If the current puzzle is withdrawn, a reserve is assigned the current day and passes through `SCHEDULED` to `ACTIVE` in the same transaction that withdraws the old one.

- `ARCHIVED` is no longer a state: the archive is every puzzle whose day has ended, whether `COMPLETED` or `EXPIRED`. `WITHDRAWN` puzzles are never in the archive.
- Invariants: exactly one current puzzle; at most one `ACTIVE` puzzle, enforced by a partial unique index (§12); commands are admitted only while the puzzle is `ACTIVE` and before its deadline.
- Completion happens inside the move transaction that anchors the last piece.
- `WITHDRAWN` covers a rights complaint or an offensive detail found after scheduling. If the withdrawn puzzle is current, a reserve `READY` puzzle takes over (§15; the policy is OPEN C8).
- A puzzle day may have one withdrawn puzzle plus its replacement, so uniqueness is a partial unique index on `puzzle_day` that ignores `WITHDRAWN` and `DRAFT` rows (§12).

Rollover and completion must be idempotent. Never let the same puzzle be completed twice or the next day's puzzle be activated twice.

---

## 2. Complete user journey

### 2.1 First visit

1. Visitor loads home page. No account wall, no personal-data form.
2. HTTPS cookie is checked. If it is absent, the visitor watches through an anonymous spectator connection. The server creates the anonymous identity and session at the first interaction (Join, first grab, or chat), so crawlers, link-preview bots and drive-by tabs don't each burn a permanent name.
   - A spectator socket may only send read-only and presence messages (§5.2).
   - On that first interaction the browser calls `POST /api/v1/identity/session`, which sets the cookie. It then reopens the WebSocket so the new handshake carries the cookie (never a token in the URL, §13.2), and only then sends `group.grab` or `chat.send`.
   - The local drag preview runs meanwhile (§7.3). If the grab is denied, the lease is unavailable, the piece springs back.
3. Server assigns a unique display name like **CuriousLychee317** and an avatar/color. Optionally establish a browser cryptographic key during post-launch hardening (§5.3).
4. Visitor sees today's place, global countdown, live worldwide occupancy and progress.
5. Large **Join today's puzzle** button opens the same global board; the viewer is a spectator by default until they grab a movable piece.
6. First accepted drop begins their daily contribution implicitly; there is no mandatory modal just to start moving.
7. A persistent five-dot move counter shows their remaining quota.
8. After five accepted moves, controls lock; a contribution summary can be confirmed/dismissed. The shared board is already saved.
9. They continue watching, chatting, exploring the dashboard and replaying history until tomorrow.

### 2.2 Returning visit

- Restore existing anonymous identity, name and cursor color if valid.
- Fetch current UTC puzzle and `daily_contribution` keyed by `(identity_id, puzzle_id)`.
- If 2/5 moves used earlier, show 3 left. If 5/5 used, show spectator mode and the common reset timer.
- If previous puzzle expired, grant fresh quota on the *new* puzzle; no independent 24-hour cooldown.

### 2.3 User-facing UX copy

- Header: **One world. One puzzle. Five moves.**
- Quota: **3 of 5 moves left today**.
- Valid drop: **Nice! You connected two groups · 2 moves left**.
- Invalid drop: **That piece can’t go there. No move used.**
- Group busy: **BraveKiwi508 is moving this group. Try another.**
- After five: **You're done for today! Your five moves are part of the world puzzle.**
- Rollover: **Tomorrow's destination is here. Your five moves are ready.**
- Rate limit: **Please slow down. You can still watch.**
- Completed early: **Finished. Come back for the next puzzle in 05:42:18.**
- Drop crossed midnight (`DAY_ENDED`): **Today's puzzle just ended. No move used.**
- Join target busy (`TARGET_BUSY`): **Someone is moving that group. No move used.**
- Lease expired: **You held that piece too long. It went back. No move used.**
- Reconnecting / offline: **Reconnecting… your moves are safe.** / **You're offline. You can keep looking around.**
- Moves paused (operator switch or coordinator handover): **Moves are paused for a moment. You can still watch and chat.**
- New version: **A new version is ready. Reload to keep playing.**

**C11 decided:** English only at launch, with interface text in translation files.

---

## 3. Information architecture, layout and screens

### 3.1 Main screen: desktop

```text
WORLD JIGSAW   Today: Hoi An   Next puzzle 08:42:17   3,121 online
SHARED TRAY: scattered pieces     FRAME: low-opacity reference image
ACTIVITY: SleepyMango042 joined 3 pieces
[Message...]   Messages pop up above the input and fade
Moves ●●●○○   Zoom   Pan   Fit   Find open area   [Finish]
```

Key: activity ticker is **below the board** as requested; it expands into the recent activity feed. The **World Activity** button opens a full dashboard as a panel or route `/activity`.

### 3.2 Mobile

- Header: destination, countdown, live participant number.
- Puzzle board takes most of the screen.
- The frame retains its faint reference; the shared tray remains a separate area beside it. Chat uses a bottom input and fading popups.
- Activity ticker appears just under the board.
- Sticky five-move counter and disabled/enabled interaction state.
- One-finger drag piece, background pan, two-finger zoom, accessible keyboard alternatives where possible.
- Option to hide cursor overlays and animations for performance/accessibility.

### 3.3 Other screens

- `/` — today's event lobby, live overview and join CTA.
- `/play` — the one shared active board.
- `/activity` — full public daily dashboard, chart and recent contributions.
- `/archive` — read-only previous puzzle destinations and outcomes.
- `/archive/{date}` — artwork, final state, stats and credits. A time-lapse replay comes later (§21 Phase 8); events are stored in a replayable form from the start (§8.2). Chat is not archived.
- `/about` — how five moves, daily clock and privacy protections work, plus the copyright and abuse contact.
- `/privacy` — transparent policy, data retention and deletion process (§5.8).
- `/terms` — terms of service and community rules (operator, minimum age and wording are OPEN C7).

---

## 4. Anonymous naming — adjective + fruit + exactly three digits

**Format:** `AdjectiveFruitNNN` such as `SleepyMango042`, `CleverPeach807`, `GentleLychee003`. Three digits are zero-padded and always present (`000`–`999`). Enforce ASCII-safe curated words with no spaces, punctuation or offensive combinations. User-friendly but non-sensitive.

**Two separate IDs:**

```json
{
  "identityId": "b4a3617c-733f-4a8f-968f-28a8aef52d16",
  "displayName": "SleepyMango042",
  "avatar": "fruit-mango",
  "cursorColor": "#8B5CF6"
}
```

`avatar` is an icon key, not an emoji. Unicode has only about twenty fruit emoji, so most of a 100-fruit list has no emoji; avatars are drawn fruit icons, or a cursor color plus the name's initial when no icon exists.

- `identityId`: server-generated UUID v4 or similar random 128-bit opaque identifier; only for internal association. Not shown to users. Never use username as authorization key.
- `displayName`: unique public alias. Every name ever assigned, current or retired, has a row in `name_history` (§12). Its primary key on `display_name` is the one reservation that both the allocator and the reroll insert into. All usernames are generated and allocated by server transaction; retry collisions, or allocate from an indexed pool. A name that has appeared in any public record (activity, chat, archive) is never reissued, even after its identity is deleted (§5.8).
- E.g., 150 adjectives × 100 fruits × 1,000 suffixes = 15 million possible names. Expansion requires more word combinations, not a fourth digit. Track the share of the namespace used as a metric (§19).
- Names are capped at 20 characters so the ticker and cursor labels stay readable. Curated lists carry an adjective×fruit pair blocklist (fruit words invite innuendo, e.g. "Juicy"/"Moist" with "Peach"/"Melon"/"Banana") and a suffix blocklist (e.g. 069, 420, 666). The lists are approved by the captain (OPEN C9).
- Name is stable across days as long as the anonymous identity persists. One reroll is permitted, and only before the identity's first public action (an accepted move or a chat message), so nobody can post abuse and then reroll away from reports. It is implemented in one transaction: insert the new name into `name_history`, mark the old row retired, and update the identity's current name. There are no later rerolls. The retired name keeps its `name_history` row, so it stays reserved like the current one. Public event attribution uses the name from event time for at most 30 days, or until Delete my data (§5.8).
- Public chat, cursors and activity show the `displayName`; never expose IP, user-agent, cookie, real location or internal identifiers.
- Multiple tabs using the same identity share the same move allowance even if they display duplicate avatars; participant count de-duplicates identity IDs.

**Transactional pseudocode:**

```text
begin transaction
  identity_id = cryptographicallyRandomUUID()
  repeat:
     proposed = random(adjectives) + random(fruits) + pad3(randomInt(0,999))
     INSERT name_history(display_name,identity_id,assigned_at)
     ON CONFLICT (display_name) DO NOTHING
  until inserted
  INSERT anonymous_identities(identity_id,display_name = proposed,...)
commit
```

Use bounded retries (e.g. 10) and a safe fallback allocation strategy, such as picking from a pre-generated pool of free names. Never spin infinitely when a small namespace fills.

Identities that never made an accepted move or sent a chat message are deleted after a period of inactivity (30 days recommended, OPEN C7), together with their `name_history` rows. The cleanup selects only `status = 'ACTIVE' AND first_public_action_at IS NULL`; `first_public_action_at` is set once, by the first accepted move or chat message. None of their names was ever public, so they return to the pool. This is the only way a name is released. `DELETED` tombstones (§5.8) are never cleaned up, and the names of deleted identities stay reserved.

---

## 5. Identity trust and defending the five-move limit

### 5.1 Truth about anonymous identity

You can reliably enforce **five moves per server-recognized anonymous identity per puzzle**. You cannot reliably enforce **five moves per physical human** without stronger identity proof. A visitor can delete browser storage, open a private window, switch devices or create new credentials. IP addresses and browser metadata cannot prove personhood. Avoid promising otherwise.

Optimize for deterring casual abuse, protecting the shared puzzle from bots, and keeping legitimate users friction-free.

### 5.2 Layer 1: secure server-issued session (launch requirement)

- `POST /api/v1/identity/session` issues a CSPRNG-generated opaque session token; set `__Host-wj_session` cookie with `Secure; HttpOnly; Path=/; SameSite=Lax` (or Strict after evaluating navigation flows), host-only, server-enforced TTL.
- Keep identity and quota in PostgreSQL; session token only authenticates an existing server-side identity. Store session token *hash* rather than raw token server-side, with session rotation/revocation support.
- Cookies identify browser sessions, not real-world people. A second cookie should not create a separate quota; multiple sessions for same identity map to one identity.
- Session is validated on HTTP and WSS handshakes; check message-level authorization thereafter.
- A socket opened without a session is a spectator socket. It may send only `session.hello`, `puzzle.subscribe`, `viewport.update`, `presence.heartbeat` and `time.ping`; anything else is refused with `NOT_AUTHENTICATED`. A socket never gains an identity mid-connection: the browser reconnects after creating the session (§2.1).
- If storage is deleted, the server can't automatically trust a new user is the same person.
- Lifetime defaults:
  - Cookie `Max-Age` of 400 days, re-set on every visit so active players never lose their name. Chrome caps cookie lifetimes at 400 days anyway.
  - The session token is rotated every 30 days.
  - Open WebSocket connections recheck the session every 5 minutes.

### 5.3 Layer 2: browser-held proof-of-possession key (post-launch hardening, roadmap Phase 7)

On first successful session creation, generate a **non-extractable asymmetric keypair** with Web Crypto; store the private `CryptoKey` in IndexedDB, and register only the public key with the backend.

At WebSocket connection or high-value action:

1. Server sends a fresh, expiring nonce/challenge bound to session, origin and intended action.
2. Browser signs it using the private key.
3. Server verifies signature with the registered public key and consumes nonce.
4. Session continues under identity ID, subject to quota and risk rules.

**Benefits:** hardens continuity and challenges stolen cookies, demonstrates possession of a registered browser key, and lets the server detect unexpected identity/key changes.

**Limits:** non-extractable does not equal tamper-proof device attestation. Browser data can be deleted; someone can mint unlimited new keys; signing can be triggered by compromised same-origin JavaScript; some browsers evict IndexedDB. **It does not solve Sybil identity fraud.** Provide graceful fallback for unsupported or lost keys; do not silently resurrect deleted user identity across browsing resets.

### 5.4 Layer 3: risk-limited metadata, not invasive fingerprinting

Collect only operationally justified, disclosed coarse signals, and set short retention:

| Signal | Useful for | Is it identity proof? |
|---|---|---|
| Server-side session ID | Continuing a recognized anonymous identity | No |
| Browser public key proof | Returning registered browser key | No |
| IP/network prefix and velocity | Unusual new-session bursts and DDoS/automation hints | No |
| Coarse user-agent family/version | Unexpected changes in an existing session | No |
| Session age / creation timestamp | Newly minted identities trying many moves | No |
| Move rate, invalid commands, scripted timing | Detecting probable automation/abuse | No |
| Request rate / connection count | Rate limiting | No |
| Time zone, GPS, canvas/audio fingerprint | Do not use for identity binding | No |

Do **not** collect location permission, IMEI/MAC, exact street location, persistent canvas/WebGL fingerprints, hidden browser resurrection IDs, or cross-site identifiers. Network location should not lock normal legitimate visitors out simply because they share Wi-Fi or cellular carrier NAT.

Use short-lived HMAC/pseudonymized risk keys for coarse network aggregation, with rotating secrets and documented deletion. Be careful: IP-derived data can still be personal data and hashes are not a magic privacy exemption.

### 5.5 Rate limits and moderation

No bot check is required. Use basic per-identity and coarse-network rate limits for sessions, reconnects, chat and commands. Sanctions (`CHAT_MUTE`, `PLAY_BLOCK`) map to `SUSPENDED`. Operators can pause moves. Turnstile is a possible future option, not part of beta.

### 5.6 Optional stronger continuity without email

Offer **Save my name with a passkey**. Using WebAuthn, an opted-in visitor can bind a discoverable passkey credential to their anonymous identity. This is credential-backed continuity, not mandatory conventional account registration. Some passkeys can sync across devices, depending on the credential provider, allowing identity recovery. A malicious actor can still create many passkeys; this is *not proof of one human*. A phone-number or identity-verification gate would be a bigger privacy/friction tradeoff and should not be imposed on the default fun experience.

### 5.7 Threat-response matrix

| Attack | Primary mitigation | Known residual risk |
|---|---|---|
| Refresh to regain moves | Quota keyed by identity+puzzle in DB | None if session retained |
| Open second tab | Shared identity, atomic quota row lock | None within recognized identity |
| Duplicate move frame | Unique command ID, idempotent result | None for correct implementation |
| Delete cookies / private mode | Basic rate limits | Determined actor can evade |
| New browser/device | Device registration/optional passkey | Cannot force same human identity |
| Spoof IP/User-Agent | Never treat as authentication | Coarse signals are spoofable |
| Flood grab requests | Token buckets + ownership lease limits | Botnet can distribute requests |
| Replay stolen session token | TLS, HTTP-only cookie, rotation and optional key binding | Browser compromise remains possible |
| Submit altered `movesLeft` | Server derives quota, never trusts client | None if server correctly verifies |
| False positive shared household | No blanket one-IP-one-user policy | Risk models still need tuning |
| Scripted swarm of fresh identities speed-solves the board after reveal | Basic rate limits and operator pause-moves switch | Fresh identities can speed-solve the board |
| Cover the frame with loose pieces | Loose groups may not rest over the frame | Repositioning loose groups elsewhere |
| Grab-and-hold to block others | One lease per identity, 30 s maximum hold (§7.3) | Many identities each holding one group |

The solution can't be kept secret: everyone sees the full reference image and each piece's place in the grid. Defenses must therefore sit at identity creation and move rate, not in hiding the answer.

**MVP line:** secure cookie + durable quota + idempotency + network rate limiting. **Post-launch hardening (roadmap Phase 7):** browser signing key + optional passkey. Avoid invasive device fingerprinting; it is brittle, unfair, and still bypassable.

### 5.8 Retention and deletion

Every store of personal or pseudonymous data has a retention period, enforced by scheduled cleanup jobs and date-partitioned tables. Raw IP addresses never enter the database. Player attribution is anonymized at 30 days; a **Delete my data** action (`DELETE /api/v1/identity/me`) anonymizes it immediately and leaves no record that links the person's identity or name to their activity. Other legal and privacy rules remain OPEN C7.
- **Deleted:** the identity's sessions, browser keys, chat messages, risk events and sanctions. Both deletion and retention cleanup clear reporter references and resolutions for reports of each deleted message in the same transaction as deleting it; the foreign key clears the message reference. Only the report category and timestamps remain.
- **Unlinked:** `reporter_identity_id` is set to NULL on chat reports they filed. On their `name_history` rows `identity_id` is set to NULL, so every name they held stays reserved and is never reissued (§4), but points at nobody.
- **Anonymized:** on their move events (`puzzle_events`) and their `daily_contributions` rows, the identity ID is replaced by a fresh random placeholder, one per puzzle. It is never a shared constant: two identities may use the same command ID, and a shared value would collide on `UNIQUE(identity_id, command_id)` and on the contributions primary key. Accepted moves stay on the board.
- **Tombstone:** the identity row keeps only its ID, `status = DELETED` and `first_public_action_at`, with no name and no profile fields, so it links to nothing.
- **Attribution expiry:** 30 days after the identity's first move on a puzzle, anonymize its source move events and contribution for that puzzle using one fresh random placeholder for that identity and puzzle; this also anonymizes any later moves in that contribution before they reach 30 days. In the same serialized operation, replace the name and avatar with “A traveler” and a generic avatar in associated activity projections and archive output, including summaries and cached or queued broadcasts. Delete my data applies the same anonymization immediately to all of that identity's puzzles, using its still-linked names to find projections before unlinking them. Serialize both paths with the projector so delayed projection cannot restore attribution. Source event payloads contain no public name; a placeholder has no link to an identity or name, so rebuild and replay use “A traveler”. Retain anonymous results and replay, not permanent named activity history or long-lived deletion markers. Names remain reserved under §4.
- A chat message retained for a moderation case beyond 30 days also loses its author identity and public name at 30 days; the masked message can remain for the case. Pending cleanup must not expose expired attribution: activity and archive reads and queued broadcasts use the source contribution's first-move time to suppress a name at the deadline.

> **OPEN C7 — captain decision: legal and privacy setup.**
> - **Needed:** who the operator is in the terms and privacy policy (person or company, which country); minimum age; the retention periods to publish; who drafts the terms and privacy policy, and whether to pay for a legal review before launch.
> - **Recommended retention periods:**
>   - Risk events and coarse network keys: 7 days, with the HMAC key rotated daily.
>   - Raw IP addresses: only in application and CDN logs, at most 7 days.
>   - Session cookie: 400 days, renewed on each visit.
>   - Chat messages: delete as soon as moderation no longer needs them; 30 days maximum by default, longer only while under a moderation case.
>   - Player attribution: the 30-day rule in §5.8 is decided; publish it in the privacy policy.
>   - Identities with no moves or chat: deleted after 30 idle days.
> - **Recommendation:** minimum age 13 in the terms; free-text chat requires moderation and a privacy policy. Have a lawyer review the terms and privacy policy before public launch.
> - **Needed by:** before any public exposure, including the unannounced beta.

---

## 6. Five-move accounting and confirmation UX

### 6.1 Rules and edge cases

| Action | Cost | Durable? | Public activity? |
|---|---:|---|---|
| Grab/mouse-down | 0 | No | No |
| Cursor movement / drag preview | 0 | No | No |
| Pan, zoom, inspect preview | 0 | No | No |
| Invalid/out-of-bounds drop | 0 | No | No |
| Drop same location, no join | 0 | No | No |
| tray → table, valid position | 1 | Yes | Possibly aggregated |
| tray → join or anchor in the same drop | 1 | Yes | Yes |
| Reposition a loose piece/group | 1 | Yes | Not individually |
| Join piece to piece | 1 | Yes | Yes, aggregate |
| Join group to group | 1 | Yes | Yes |
| Join several groups with one release | 1 | Yes | Yes |
| Anchor a piece or group into the image frame | 1 | Yes | Yes |
| Return a piece to the tray | Not allowed | — | — |
| Drop a loose group so it rests over the frame | 0, rejected `OUT_OF_BOUNDS` | No | No |
| Chat | 0 | Moderation retention only | No, chat separate |
| Finish early | Remaining moves forfeited voluntarily | Yes | No; only finishing all five moves appears publicly |

**Drop validity:** movement above small world-coordinate epsilon, or a real join/anchor, no conflicts with ownership/state revision, within the table bounds (§7.6), correct geometry. Group size does not multiply move cost.

### 6.2 Contribution state machine

```text
AVAILABLE(5 remaining) --> PLAYING(1..4 used)
       |                       |
       |                       +-- explicitly finish early --> FINISHED
       |                       |
       +-----------------------+-- fifth accepted move -----> FINISHED

FINISHED or PLAYING -- UTC rollover --> NEW DAILY QUOTA for next puzzle
```

Each valid movement commits on release. If user closes tab with 2 moves remaining, those two are still available on return *until that same day's puzzle ends*. Do not impose a 15-minute timeout because that belonged to the older rolling-lock design.

After the fifth move: immediately disable group grabs and display a small celebration/Confirm button. Clicking Confirm **dismisses the summary**, not a transactional commit; it never reaches the server. If they never click it, they remain at 0 moves and cannot replay the five actions. An optional **Finish for today** button at 1–4 used should warn it permanently forfeits unused moves for that day's puzzle. Only that early finish is sent to the server, as `contribution.finish` with an explicit confirmation flag; it is idempotent.

### 6.3 Transactional acceptance

At `group.drop`:

1. Resolve authenticated `identity_id` and the server-current `puzzle_id`.
2. Check if this identity already committed this `command_id`. The lookup is keyed by `(identity_id, command_id)`; if found, return the original result.
3. In the coordinator's in-memory state, verify the group lease, expected revisions and puzzle status/deadline.
4. Compute canonical new transforms, joins and anchor status server-side, from in-memory state and outside any database lock.
5. Begin PostgreSQL transaction. Lock the puzzle row and check status, epoch and database time as in §1.1; reject if admission fails. Insert-or-lock the contribution row (`INSERT ... ON CONFLICT DO NOTHING`, then `SELECT ... FOR UPDATE`) and verify `moves_used` is below the puzzle's `move_quota` and the contribution is not finished.
6. Atomically update groups, membership, the puzzle's `state_version` and `anchored_count`, insert the `puzzle_events` row (it is both the move history and the outbox, §10.5), set `moves_used += 1`, set the identity's `first_public_action_at` if it is still empty, and mark the puzzle `COMPLETED` if this move anchored the last piece.
7. Commit, acknowledge, then asynchronously broadcast. If publishing fails, consumers catch up from `puzzle_events` by version without applying anything twice.
8. If client-reported result differs from authority, send correction/rollback.

Every rejection after a write marks the transaction rollback-only, including contribution-row creation. Rejected commands are not written to the database: rejections cost the player nothing, so persisting them would let anyone generate database writes for free. Recent rejections live in a short in-memory cache so a retried command gets the same answer.

A single identity using two tabs cannot execute six accepted moves because quota updates serialize through the database.

### 6.4 Example payload

```json
{
  "type": "group.drop",
  "commandId": "94f3b0f7-2fb5-4a86-852f-bacb260099b3",
  "puzzleId": "6f1c2a7e-0d4b-4c3e-9a51-2b7d8e4f1a90",
  "groupId": 251,
  "groupRevision": 22,
  "leaseToken": "opaque-grab-lease",
  "transform": { "x": 450.25, "y": 280.0, "rotation": 0 }
}
```

The message envelope (`v`, `type`, optional `id`) is defined in §13; the example shows the fields flat for readability.

**IDs and units:**
- `puzzleId` is a UUID string.
- `groupId` is an integer scoped to the puzzle (§7.2).
- `transform` is in world units, which are pixels of the puzzle's full-size solved image (§7.2).
- `rotation` is always 0 in no-rotation mode.

Success ack:

```json
{
  "type": "move.accepted",
  "commandId": "94f3b0f7-2fb5-4a86-852f-bacb260099b3",
  "puzzleVersion": 18422,
  "remainingMoves": 2,
  "event": { "kind": "GROUPS_JOINED", "piecesJoined": 3, "anchored": true }
}
```

`event` carries the stored event's kind and flags (§8.2).

Failure ack (`move.rejected`) has a stable machine-readable code from the single error-code list in §13.3, such as `GROUP_BUSY`, `TARGET_BUSY`, `STALE_REVISION`, `LEASE_EXPIRED`, `OUT_OF_BOUNDS`, `DAILY_LIMIT`, `DAY_ENDED`, or `NO_EFFECT`; no quota charged.

---

## 7. Puzzle engine specification

### 7.1 Immutable definition

- Piece ID, row/col, correct solved transform, edge shape definitions, generated mesh/path and texture crop.
- Deterministically derive tabs/sockets from puzzle seed; shared edges are geometric opposites.
- **One generator, run once.** A single TypeScript generator, shared by the media pipeline and the Phase 1 offline engine, produces each puzzle's definition once. The definition is stamped with `generator_version` and stored as an immutable artifact (§12 `piece_definitions.edge_geometry`, plus the asset manifest).
  - Browsers render from that stored definition and never regenerate shapes.
  - Java never needs edge curves. Validating a snap takes only the grid, which pieces are neighbors, solved positions and thresholds.
  - Changing the generator later therefore cannot alter archived puzzles.
  - The TypeScript and Java rules agree through shared test vectors, not shared seeds (§20).
- A photo is fitted/cropped to a defined aspect ratio without distortion: 3:2 or 4:3 landscape, with rows and columns chosen so pieces are close to square. Make author and license available in preview credits.
- Launch default no-rotation mode; rotation can be a later expert feature.
- Use PixiJS for canvas/WebGL rendering. Use reusable textures and spatial indexes for hit testing.

### 7.2 Mutable group model

Instead of updating every piece's world location, each connected group contains member piece IDs and one rigid transform. Individual local offsets are derived from solved coordinates.

```ts
type Group = {
  id: number;            // integer, scoped to the puzzle
  pieceIds: number[];
  transform: { x: number; y: number; rotation: number }; // offset from solved position, world units
  anchored: boolean;
  inTray: boolean;
  z: number;             // stacking order: puzzle version of this group's last move
  revision: number;
};
```

**Coordinate system:**
- World units are pixels of the puzzle's full-size solved image.
- The image frame spans `(0,0)` to `(W,H)`.
- The table extends one frame-width and one frame-height beyond each side, so the whole table spans `(-W,-H)` to `(2W,2H)`.
- A group's `transform` is how far its pieces are from their solved positions, so an anchored group has transform `(0,0)`.
- Stored coordinates are doubles rounded to 1/16 px.

**Group IDs:**
- A group starts with its single piece's ID.
- When groups merge, the larger group's ID survives, with ties going to the lower ID. Patches stay small and client caches stay stable.

All groups begin as individual pieces scattered in one shared tray beside the board, outside the frame. Their positions belong to the global puzzle and are identical for every client.

### 7.3 Drag lifecycle

```text
pointerdown -> try_grab -> lease granted -> live drag preview
    -> pointerup -> validate drop -> commit and snap OR rollback
```

- Optimistic local motion feels immediate, but server holds truth.
- Other users see leased group's transient motion only when relevant to their viewport.
- Group is exclusive during drag; second grab is denied with subtle outline.
- The drag starts immediately in the browser on `pointerdown`, without waiting for the lease. If the grab is denied, the group springs back.
- Lease timing:
  - Each lease lasts five seconds and is renewed every 1–2 seconds while the pointer is held down, even when it isn't moving.
  - It expires five seconds after the last renewal (`lease.revoked`).
  - Maximum hold is 30 seconds.
  - Each identity holds at most one lease across all its tabs.
- On lease expiration, disconnect, or rejected movement, return the *entire group*, however large, to last committed valid transform.
- If groups merge, calculate canonical result from server geometry and publish removed IDs + new/updated group.
- If a target group is concurrently leased, reject the drop with `TARGET_BUSY` and charge no move, instead of racing another drag.
- When anchored to completed-image frame, group becomes immovable; other groups can join anchored geometry.

### 7.4 Snapping and progress

A snap succeeds only when correctly neighboring pieces/groups are within configured relative-translation/rotation thresholds. The threshold is the puzzle's `snap_threshold` column (§12), the one value both the coordinator and the browser's predictive snap use. It is sent in the snapshot. An operator change during the day is applied by the coordinator, which writes a `SNAP_THRESHOLD_CHANGED` system event with its own version (§8.2) and sends it in `puzzle.patch`, so clients that miss the patch get it through catch-up replay. New puzzles copy the default, 20% of a piece's edge length, from `runtime_settings` (§11). Solve using canonical transforms, not visual approximations supplied by client. A single drop may produce multiple joins (one quota move); each merge persists all membership changes atomically.

Anchoring uses the same threshold against the frame: a group anchors when its transform is within it of `(0,0)`. That is the only anchoring condition. Anchored groups need not touch each other. Each anchored island stays its own group, so every group remains a connected component (§12 invariant 2), and islands merge when an anchored piece connects them. The puzzle is complete when one anchored group contains every piece.

Track distinct metrics:
- `anchored_pieces` = pieces fixed in correct final image frame / total pieces (primary progress bar).
- `largest_group_size` = size of biggest assembly (secondary fun metric).
- `connected_pieces` = pieces belonging to a group of size >= 2 (do not misleadingly call this anchored progress).
- `merged_groups` = number of successful pair/group merges, deduplicated.
- `accepted_moves` = accepted drops.
- `contributors` = distinct recognized identity IDs with accepted moves.

The activity projector keeps these in `daily_stats` (§8.5), the only source for dashboard totals. The puzzle row keeps only `anchored_count`, because the move transaction needs it to detect completion; the dashboard never reads it.

### 7.5 Controls and polish

Desktop: left-drag pieces, left-drag background pan, Space-drag pan, wheel zoom around cursor, Escape cancel preview, F fit, E edge filter, click to inspect. Mobile: one-finger piece drag or empty-space pan, pinch zoom, shared tray and bottom chat input, collapse live overlays. All gesture paths must support pointer capture; cancel on page visibility change.

Visual polish: piece raises under cursor; good matching edge glows; snap eases ~100–150 ms; subtle optional sound; server failure animates spring-back; no quota decrement before ack. Add reduced-motion setting, keyboard equivalents and high-contrast accessible focus states.

Accessibility target: WCAG 2.2 AA for everything outside the canvas (lobby, chat, dashboard, archive). On the canvas, keyboard play is best effort: Tab to a group, arrow keys to move it, Enter to drop. Browsers without WebGL get a read-only board with an explanation.

### 7.6 Board rules

- **Stacking order:** the group with the highest `z` (the puzzle version of its last move) is on top. Every client resolves taps the same way.
- **Table bounds:** as in §7.2. A drop outside them is rejected with `OUT_OF_BOUNDS`.
- **Shared tray:** pieces begin scattered outside the frame and do not return after placement. An edges-only filter helps navigation.

- **Find an open area:** moves the camera to the nearest cluster of loose pieces that nobody is holding and few people are viewing.
- **Click to inspect:** shows an enlarged preview of the piece.

**C3 decided:** The frame always shows a low-opacity reference image. Loose groups cannot rest over the frame; a correct drop may anchor directly. Engineering tunes snapping, stacking and feel without alternative tray or reference modes.

---

## 8. Activity system — bottom ticker and real-time dashboard

### 8.1 Product behavior

- **Bottom ticker** (under board): one to three meaningful recent actions, e.g. “🥭 SleepyMango042 joined 4 pieces” and “🥝 BraveKiwi508 anchored a corner group”. Click/tap expands recent activity.
- **Dashboard** (`/activity`): live online count, distinct contributors, total accepted moves, successful joins, anchored pieces/percentage, groups left, time until reset, activity per minute, per-puzzle records and recent notable events; never rank players.

**C9(a) decided:** No player ranking. A per-puzzle records board shows accepted moves, distinct contributors and elapsed solve time for each puzzle; an unfinished puzzle has no solve time.

> **OPEN C9(b–c):** Whether to offer hide-my-name in activity and approval of name word lists remain captain decisions, needed before names are shown publicly.

- Chat popups remain separate from the activity ticker.
- **Do not show every piece move or mouse click** in the public feed. Server captures underlying accepted moves for correctness; a projector creates feed entries only when meaningful, and coalesces repetitive actions into summaries.

### 8.2 Canonical event → projection

```text
Committed puzzle_events row (PostgreSQL; also the outbox, §10.5)
        |
        v
Activity Projector
  - classify event, expanding payload flags
  - deduplicate by event version
  - coalesce per identity over a 5s window, across categories (§8.3)
  - aggregate important counts
        |
        +-- recent activity read model (PostgreSQL activity_events, §8.5)
        +-- compact activity.changed event to WS gateways (<= 1 Hz)
        +-- minute rollups for chart
```

Public types: `PIECES_PLACED`, `PIECES_JOINED`, `GROUPS_MERGED`, `GROUP_ANCHORED`, `CONTRIBUTION_FINISHED`, `PUZZLE_COMPLETED`, `DAILY_REVEAL`. Ordinary `GROUP_MOVED` should not become an individual ticker event unless especially meaningful; count it in total stats. A grab, click, drag preview, or invalid move does not enter the public event log.

**Domain event kinds** are what `puzzle_events.kind` stores. One accepted drop writes one event.
- Its kind is the first that applies, in this order: `GROUPS_JOINED`, `GROUP_ANCHORED`, `PIECE_PLACED_FROM_TRAY`, `GROUP_MOVED`.
- Its payload carries a boolean flag for each other thing the drop did: `fromTray`, `anchored`, `contributionFinished` (the identity's fifth move) and `puzzleCompleted` (the last piece anchored).
- The projector emits one public item for the kind and one for each set flag. A final drop that joins and anchors is stored as `GROUPS_JOINED` with `anchored` and `puzzleCompleted` set, and yields `PIECES_JOINED` or `GROUPS_MERGED`, `GROUP_ANCHORED` and `PUZZLE_COMPLETED` (plus `CONTRIBUTION_FINISHED` if it was the player's fifth move).
- System events have no identity or command ID: rollover writes `PUZZLE_ACTIVATED` and `PUZZLE_EXPIRED`, and a live snap-threshold change writes `SNAP_THRESHOLD_CHANGED` (§7.4).

| Domain kind or payload flag | Meaning | Public activity kind |
|---|---|---|
| kind `GROUPS_JOINED` | One or more joins; payload lists merged and removed group IDs | `PIECES_JOINED` if every merged group was a single piece, otherwise `GROUPS_MERGED` |
| kind `GROUP_ANCHORED`, or flag `anchored` | A group anchored into the frame | `GROUP_ANCHORED` |
| kind `PIECE_PLACED_FROM_TRAY`, or flag `fromTray` | A tray piece dropped on the table | `PIECES_PLACED` (coalesced) |
| kind `GROUP_MOVED` | A loose group repositioned, no join | none (counted in stats) |
| flag `contributionFinished` | Fifth move used (early finishes are not public) | `CONTRIBUTION_FINISHED` |
| flag `puzzleCompleted` | Last piece anchored | `PUZZLE_COMPLETED` |
| kind `PUZZLE_ACTIVATED` | Rollover activated the puzzle | `DAILY_REVEAL` |
| kind `PUZZLE_EXPIRED` | Day ended unsolved | none |
| kind `SNAP_THRESHOLD_CHANGED` | An operator changed the live puzzle's snap threshold; payload holds the new value | none |

Every event payload carries `schema_version` and the group's resulting transform, so archived puzzles can be replayed later (time-lapse).

### 8.3 Events and aggregation examples

Event examples, displayed with their current public attribution:

```text
12:00:01 SleepyMango042 drop piece 21 from tray
12:00:04 SleepyMango042 drop piece 22 from tray
12:00:06 SleepyMango042 connect pieces 21 & 22
12:00:09 BraveKiwi508 attach group of 3 to group of 4
```

Projected feed:

```text
🥭 SleepyMango042 placed 2 pieces and made 1 connection
🥝 BraveKiwi508 connected 2 groups (7 pieces total)
```

Avoid action spam by coalescing per identity over a rolling window (start with five seconds, tunable). Coalescing crosses categories, as in the example above, which combines placements and connections. Maximum 10–20 visible entries, more from paged history. Feed flush interval ~1 s. Never generate a *second* gameplay commit because a feed entry was created.

### 8.4 Data model and display samples

```json
{
  "type": "activity.batch",
  "puzzleId": "6f1c2a7e-0d4b-4c3e-9a51-2b7d8e4f1a90",
  "latestVersion": 18422,
  "items": [
    {
      "activityId": "act-9002",
      "at": "2026-11-07T12:00:12Z",
      "actorName": "SleepyMango042",
      "actorAvatar": "fruit-mango",
      "kind": "PIECES_JOINED",
      "summary": "connected 3 pieces",
      "groupSize": 3
    }
  ]
}
```

Never insert raw IP, UUID, session token, browser metadata, or public geolocation into activity. Show aggregated room progress (the "hide my name" option is OPEN C9(b); a hidden player appears as "A traveler").

### 8.5 Dashboard data projections

These names match the tables in §12:

- `activity_minute_rollups(puzzle_id, minute_bucket, accepted_moves, merges, anchors, unique_contributor_estimate)`.
- `daily_stats(puzzle_id, online_count_estimate, contributors, accepted_moves, merged_groups, anchored_pieces, connected_pieces, largest_group_size, completion_pct, last_event_at)` holds the §7.4 metrics and is the only source of dashboard totals.
- The per-puzzle records board reads accepted moves and contributors from `daily_stats`, and solve time from `daily_puzzles.completed_at - activated_at`; unfinished puzzles show no solve time.
- `activity_events(puzzle_id, id, public_name, actor_avatar, kind, summary, payload, created_at, source_event_version)` is the recent-activity read model; attribution expires with its source contribution under §5.8.
- The activity projector reads `puzzle_events` in version order and records its position in `projector_checkpoints`, so a restart or replay never duplicates feed items (§10.5). It renders anonymized source identities as “A traveler” and cannot recover expired or deleted names.
- On reconnect, fetch last 20 projected activities via HTTP; subscribe for new batches; deduplicate by `activityId`.

Metrics are updated asynchronously for dashboard only. **Game integrity never depends on dashboard freshness**. Show `updated seconds ago` if feed falls behind.

---

## 9. Live chat and presence

- One global free-text channel accompanies the puzzle. A bottom input sends messages; received messages pop up briefly above it and fade, without a history panel or replay endpoint. The requested model is “ghep chanh” at https://damcuoichuot.com/; its current public landing page did not expose chat to inspect, so this behavior follows the captain's description.
- The configurable length limit defaults to 40 characters; the exact limit remains to be confirmed by the captain. The server filters before storage and broadcast, replacing each detected bad word with `****`; only masked text is stored and sent in `chat.message`.
- Use plain text, no links, rate limits, repeat suppression, reports and moderator mutes. Removed messages are retracted with `chat.removed`; reports follow §5.8 and §12. Chat clears at rollover and is not archived. Retain messages only as long as moderation needs them; C7 sets the period.
- Count distinct active identities plus spectators approximately, with 20-second heartbeats and 60-second expiry. Users may hide chat and cursor overlays.
- Before public exposure, establish a moderation runbook, risk assessment, report flow and contact; legal and privacy rules remain OPEN C7.

## 10. Network and real-time scaling

### 10.1 Traffic classes

| Class | Examples | Persistence | Delivery rule | Rate |
|---|---|---|---|---|
| Authoritative mutations | group drops, joins, anchors, quota | PostgreSQL | Ordered, acked, idempotent, resyncable | On valid action |
| Critical lifecycle | day reset, completion, quota lock | PostgreSQL | Durable events + snapshot/reconnect | On event |
| Semi-live projections | activity ticker, stats, presence | cache/read model | Batches, periodic repair | ~1 Hz or slower |
| Ephemeral interaction | cursors, drag previews, clicks | None | Best effort, droppable | Capped/sampled |
| Chat | messages | PostgreSQL for moderation retention | Ack, masked broadcast; no replay | Low user rate |

### 10.2 The N-squared cursor problem

At 10,000 connected users, if each sends ten pointer updates/second, this is 100,000 incoming updates/second. Naively forwarding every update to every viewer approaches a billion outgoing messages/second. **Do not do this.**

- Only publish cursor updates when pointer is moving, and throttle client to about 5–10 Hz; cap server rates per identity.
- Partition the virtual canvas into viewport interest regions / spatial cells. Clients subscribe to their visible region and maybe adjacent cells.
- Gateway sends a sample of nearby active cursors; cap e.g. 20–30 displayed remote cursors per client; prefer users actually dragging relevant groups. Use deterministic sampling so names don't flicker randomly.
- Send cursor state as delta/coalesced messages, not per-frame updates. Drop older queued cursor packets under backpressure.
- For viewers outside region, send only global activity and progress totals, never global pointer traffic.
- Add a `Hide others' cursors` toggle and lower animation rate for low-end devices.
- Cursors are the biggest bandwidth cost even when capped. At about 30 visible cursors updating 5 times a second at roughly 30 bytes each, 10,000 concurrent viewers would receive about 45 MB/s, or about 3.9 TB a day if sustained. Once traffic is measured, send cursor batches at about 4 Hz with quantized binary coordinates.

### 10.3 Board update fanout

Everyone must converge on one durable board, but not necessarily receive every transient visual gesture:

1. HTTP serves immutable puzzle geometry and image assets from local storage; a CDN may be added in a later hosting phase.
2. Initial current snapshot through HTTP or WS; versioned state.
3. After valid movement, server emits compact `puzzle.patch(version, changedGroups, removedGroups)` (§13.2). Dashboard totals are not in the patch; they arrive in `stats.updated` from `daily_stats` (§8.5).
4. Gateways batch/coalesce nondependent patches for their subscribers under load, without skipping logical versions without a recoverable checkpoint.
5. Client detects version gaps and resyncs via snapshot + bounded event replay.
6. Optional view-based snapshots for very large boards plus authoritative whole-board version. Panning loads missing regions and revisions; server always maintains one global truth.

**Midnight rush and reveal secrecy:**
- Every open tab rolls over in the same second, so the new board's snapshot is pushed over the already-open WebSocket rather than fetched by everyone at once.
- New images are prepared in local storage before midnight, and browsers spread their image fetches over 0–5 seconds.
- Tomorrow's destination must not leak before its reveal:
  - Image and definition URLs use unguessable paths and are published only at activation.
  - The public API lists the states it serves rather than the ones it hides: the current puzzle only while `ACTIVE` or `COMPLETED`, and past puzzles only if `COMPLETED` or `EXPIRED`. `DRAFT`, `READY`, `SCHEDULED` and `WITHDRAWN` puzzles are never returned.
  - Withdrawing a puzzle unpublishes its assets: they are removed from public storage paths, so links already shared stop working (§15); purge any CDN added later.

### 10.4 Room owner and actor model

One active puzzle initially maps to **one authoritative Java coordinator actor** with a single command processing queue, plus horizontally scaled WebSocket gateway pods. This serializes conflicting game mutations and makes correctness tractable. Identity quotas still transact in PostgreSQL.

The gateway layer can scale horizontally for connection volume; the puzzle actor remains a throughput bottleneck by design. Measure it. A single daily board is an intentional hot key; simply deploying many game processors does *not* magically parallelize the same state.

If measurement demands higher mutation throughput:

- Partition work by **puzzle region / solution-coordinate zones** for routine independent moves.
- Keep a global authoritative merge/anchor coordinator for cross-region joins, or design explicit ordered multi-zone commands with safe ownership handoff and durable transaction semantics.
- Never allow independently authoritative processors to accept conflicting edits to the same group.
- Use epoch/fencing IDs for actor ownership transitions and database-backed conditional commits.
- Treat spatially partitioned game mutation as a later, separately load-tested optimization; start with a single actor per global puzzle.

**v3.1: one coordinator is expected to be enough, so partitioning is not planned, but the reveal burst must be measured.**
- Accepted moves per day are at most 5 × contributing identities. Board size does not cap them, because repositioning moves count without making progress, and fresh bot identities multiply the cap (§5.7).
- What matters is the peak rate at reveal, not the daily total. For example, 10,000 visitors at reveal each making five drops in the first five minutes is about 170 drops a second.
- A single serialized coordinator with transactions of about 5 ms handles about 200 drops a second, so that burst is close to its ceiling.
- Phase 7 load tests therefore measure a reveal-burst drop rate, as well as grab/lease requests, drag previews, cursors and fanout to spectators.
- Spatial partitioning of mutations stays out of the roadmap unless those measurements prove otherwise.

### 10.5 Redis vs durable stream

Redis Pub/Sub is **at-most-once**: excellent for cursors and disposable presence, insufficient as sole source for committed moves. Use PostgreSQL transactional outbox + a retrying publisher for committed game events; durable event catch-up via DB or persisted stream. Introduce Kafka or Redis Streams for higher-throughput durable projections after real need appears. Public dashboard and fanout can be rebuilt from persisted gameplay events, with expired or deleted player attribution remaining anonymous (§5.8).

**v3.1 defaults:**
- **`puzzle_events` is the outbox.** It is written in the move transaction and ordered by `event_version`, so there is no separate `outbox_events` table while there is one puzzle at a time.
- **Single node:** the server publishes to an in-process event bus after commit. The activity projector and other consumers read `puzzle_events` forward from their saved position in `projector_checkpoints(name, puzzle_id, last_version)`.
- **Several nodes:** add PostgreSQL `LISTEN/NOTIFY` as the wake-up signal. `puzzle_events` stays the source.
- **Redis** joins with the second gateway node. Until then, presence, cursors and rate limits live in memory on the single server.

---

## 11. Distributed deployment topology

```text
Local Docker Compose: React app → HTTP / WebSocket gateway → coordinator
                                 PostgreSQL state/events → activity projector
                                 local image storage ← media worker
Phase 7: second gateway node + Redis and LISTEN/NOTIFY for event wakeups
```

Components (start modular in one Spring Boot binary, split when ready):

1. **Identity module:** anonymous sessions, naming, browser key registration and risk signals.
2. **Catalog module:** licensed image assets and scheduled daily puzzles.
3. **Game coordinator:** group leases, geometry validation, merges, authoritative placement, quota mutations.
4. **Gateway:** WebSocket lifecycle, subscription, routing, rate limiting, fanout and backpressure.
5. **Activity projector:** aggregated activity and per-minute statistics.
6. **Chat module:** moderated global messages.
7. **Rollover scheduler:** idempotent UTC activation/archival/completion reconciliation.
8. **Media worker:** puzzle generation and optimized textures.
9. **Local operator scripts:** content queue, health, bans, moderation, repair.

### Recovery

- Coordinator holds owner lease with monotonically increasing `owner_epoch`. While there is one server, the lease is a PostgreSQL advisory lock, and `owner_epoch` is incremented at startup. A lease row with holder and expiry is added with the second node (Phase 7).
- On crash, new leader acquires epoch and loads the current state from the state tables (`puzzle_groups`, `puzzle_group_members`). These tables are the recovery truth, updated in every move transaction; snapshots are not needed for recovery. It then cancels transient drag leases and resumes at the next version.
- Old leader's delayed writes fail fencing checks.
- Gateways require resync after leadership change. No accepted committed group mutation can be lost; clients may briefly see drag rollback.
- Identity quota and replayed command ID are durable across failover.

### Operations defaults (v3.2)

- **Deploys** restart the coordinator and drop every WebSocket.
  - Shut down gracefully: finish in-flight moves, release leases, and send `server.restarting`.
  - Clients reconnect after a random delay.
  - No deploys between 23:30 and 00:30 UTC.
  - Ownership is handed over with the `owner_epoch` fence.
- **Environments and backups:** Docker image per service and full-stack local Docker Compose. Local dev and staging; scheduled PostgreSQL dumps or volume snapshots and monthly restore drill. Kubernetes is a later option. Managed PostgreSQL, provider secret storage, hosted staging, region and domain are deferred to a later hosting phase; assume no paid services.
- **Operator scripts:** local command-line scripts handle curation, moderation, settings and named coordinator repairs. No admin login, roles, web console or admin API.
- **Runtime settings:** default snap threshold, coalescing window, cursor caps and chat length limit live in `runtime_settings`. A live threshold change writes a versioned `SNAP_THRESHOLD_CHANGED` event (§7.4).

- **Pause-moves switch:** a global operator switch that rejects grabs and drops with `MOVES_PAUSED` while spectating and chat continue.
- **Failure modes:**
  - Database down: watch-only, with a banner.
  - Coordinator handover: moves paused for a few seconds.
  - Redis down: ephemeral features degrade (§20).
- **Security baseline:**
  - Content-Security-Policy and standard security headers.
  - Dependency and secret scanning; the repository is public.
  - Server request limits; edge protection may be added with hosting.
  - An external security review before public launch.

**C10 decided:** Local-first deployment; beta uses one main server. Add the second node, Redis and PostgreSQL LISTEN/NOTIFY in Phase 7. Choose hosting, region and domain in a later hosting phase.

---

## 12. Data model (PostgreSQL)

Core tables:

```text
anonymous_identities(
  id UUID PK, display_name TEXT UNIQUE nullable (NULL on a DELETED tombstone),
  avatar_key TEXT, cursor_color TEXT,
  created_at, last_seen_at, status (ACTIVE | DELETED),
  hide_in_activity BOOLEAN,
  first_public_action_at nullable
)

name_history(
  display_name TEXT PK,
  identity_id UUID FK DEFERRABLE INITIALLY DEFERRED nullable (NULL after Delete my data),
  assigned_at, retired_at nullable
)

identity_sanctions(
  id UUID PK, identity_id UUID FK, kind (CHAT_MUTE | PLAY_BLOCK),
  reason TEXT, created_by, created_at, expires_at nullable
)

identity_sessions(
  session_id UUID PK, identity_id UUID FK, secret_hash BYTEA,
  created_at, last_seen_at, expires_at, rotated_at, revoked_at
)

identity_browser_keys(
  key_id UUID PK, identity_id UUID FK, public_key BYTEA,
  created_at, last_verified_at, revoked_at
)

identity_risk_events(
  id UUID PK, identity_id nullable, kind, coarse_network_key,
  created_at, expires_at, decision
)

daily_puzzles(
  id UUID PK, puzzle_day DATE nullable (set when scheduled), image_id UUID FK,
  status (DRAFT | READY | SCHEDULED | ACTIVE | COMPLETED | EXPIRED | WITHDRAWN),
  starts_at, ends_at, activated_at, completed_at, expired_at, withdrawn_at,
  seed, generator_version, piece_count INT CHECK (piece_count BETWEEN 1 AND 80), grid_rows, grid_cols,
  image_width, image_height, snap_threshold, move_quota INT DEFAULT 5,
  asset_manifest_key,
  owner_epoch, state_version, anchored_count
)

piece_definitions(
  puzzle_id UUID FK, piece_id INT, row, col, solved_x, solved_y,
  edge_geometry JSONB, PRIMARY KEY(puzzle_id,piece_id)
)

puzzle_groups(
  puzzle_id UUID FK, id INT, position_x DOUBLE, position_y DOUBLE,
  rotation, anchored, in_tray, z BIGINT, revision, updated_at,
  PRIMARY KEY(puzzle_id,id)
)

puzzle_group_members(
  puzzle_id UUID FK, piece_id INT, group_id INT,
  PRIMARY KEY(puzzle_id,piece_id)
)

daily_contributions(
  identity_id UUID (not an FK: anonymization replaces it, §5.8),
  puzzle_id UUID FK, moves_used INT CHECK (moves_used >= 0),
  first_move_at, last_move_at, finished_at nullable, version INT,
  PRIMARY KEY(identity_id,puzzle_id)
)

puzzle_events(
  puzzle_id UUID FK, event_version BIGINT, command_id UUID nullable,
  identity_id UUID nullable (replaced on attribution expiry, §5.8),
  kind, schema_version INT, payload JSONB (no public name), created_at,
  PRIMARY KEY(puzzle_id,event_version),
  UNIQUE(identity_id, command_id)
)

projector_checkpoints(
  name TEXT, puzzle_id UUID, last_version BIGINT, updated_at,
  PRIMARY KEY(name, puzzle_id)
)

activity_events(
  id UUID PK, puzzle_id UUID, public_name TEXT, actor_avatar TEXT, kind,
  summary TEXT, payload JSONB, created_at, source_event_version BIGINT
)

activity_minute_rollups(
  puzzle_id UUID, minute_bucket TIMESTAMPTZ, accepted_moves,
  merges, anchors, unique_contributor_estimate,
  PRIMARY KEY(puzzle_id,minute_bucket)
)

daily_stats(
  puzzle_id UUID PK, online_count_estimate, contributors, accepted_moves,
  merged_groups, anchored_pieces, connected_pieces, largest_group_size,
  completion_pct, last_event_at
)

chat_messages(
  id UUID PK, puzzle_id UUID, identity_id UUID nullable, public_name TEXT nullable,
  message TEXT, created_at, status (VISIBLE | REMOVED),
  removed_reason nullable, moderated_at nullable
)

chat_reports(
  id UUID PK, message_id UUID nullable FK ON DELETE SET NULL, reporter_identity_id UUID nullable, category,
  created_at, resolved_at nullable, resolution nullable (cleared when message is deleted)
)

image_assets(
  id UUID PK, city_name, country_code, storage_key, thumbnail_key,
  width, height, sha256, crop_rect JSONB,
  author_name, source_url, license_name, license_url,
  attribution_text, changes_note, license_evidence_key,
  license_verification, reviewed_by, approved_at, status
)



runtime_settings(
  key TEXT PK, value JSONB, updated_at
)
```

**v3.1 simplifications:**
- **The current-state tables (`puzzle_groups`, `puzzle_group_members`) are the truth for recovery** (§11).
- **`puzzle_events` is the move history, the outbox and the idempotency record at once**, via `UNIQUE(identity_id, command_id)`. That is why `move_commands` and `outbox_events` are removed.
- **`puzzle_snapshots` is deferred** until time-lapse replays or very large boards need it.
- **Rejected commands are not stored** (§6.3).
- **`move_quota` is stored per puzzle (default 5)** and enforced inside the move transaction, instead of a hard-coded `CHECK`.
- **Dashboard totals live only in `daily_stats`**, written by the activity projector (§7.4, §8.5). The puzzle row keeps only what the move transaction needs: `state_version`, and `anchored_count` to detect completion.
- **`name_history` holds every name ever assigned**, current or retired. Its primary key is the one name reservation. Delete my data sets its `identity_id` to NULL, so a name that went public stays reserved without pointing at anyone (§4, §5.8).
- **The browser public key lives only in `identity_browser_keys`**, so `optional_public_key_id` is removed.
- **Derived assets** (thumbnail, image tiers, texture atlas) are listed in the asset manifest named by `asset_manifest_key`.

Indexes:
- Partial unique index on `daily_puzzles(puzzle_day)` where `status NOT IN ('WITHDRAWN','DRAFT')`, so a withdrawn puzzle can be replaced the same day.
- Partial unique index on `daily_puzzles(status)` where `status = 'ACTIVE'`, so at most one puzzle is ever `ACTIVE`. A rollover or withdrawal swap must move the old puzzle out of `ACTIVE` before activating the new one, in the same transaction; a racing attempt that would leave two puzzles `ACTIVE` fails on this index.
- `daily_puzzles(status)`.
- `puzzle_groups(puzzle_id)`.
- `chat_messages(puzzle_id,created_at DESC)`.
- `activity_events(puzzle_id,created_at DESC)`.
- `identity_sessions(identity_id,expires_at)`.
- `identity_sanctions(identity_id)`.

Primary keys already cover `puzzle_events(puzzle_id,event_version)` and `daily_contributions(identity_id,puzzle_id)`. Prefer retention/partitioning for high-volume event, chat and risk tables (§5.8).

### Consistency invariants

1. Piece belongs to exactly one current group.
2. Every group's set of pieces forms a valid connected component of the solution adjacency graph.
3. Anchored groups cannot move; completed puzzle has exactly one correct anchored component with all pieces. Separate anchored islands before completion are separate groups (§7.4).
4. Each puzzle version is unique and monotonically increasing.
5. For any `(identity_id,puzzle_id)`, `0 <= moves_used <= move_quota` of that puzzle (5 by default).
6. Each accepted command ID incurs at most one move, even across retries/failover.
7. A move is admitted only with the puzzle row locked, `ACTIVE`, and database time before `ends_at`; an admitted transaction may commit afterward before rollover acquires the lock.
8. Last committed position can always be reconstructed.
9. Activity/feed projection never changes canonical puzzle state.
10. At any instant there is exactly one current puzzle (never a `WITHDRAWN` one, §1.1) and at most one `ACTIVE` puzzle (enforced by the partial unique index above).

---

## 13. API and WebSocket contracts

### 13.1 HTTP

```text
POST   /api/v1/identity/session     create/restore recognized anonymous visitor (called at first interaction; the client then reopens its socket, §2.1)
GET    /api/v1/identity/me          public profile + today's quota
DELETE /api/v1/identity/me          delete my data (§5.8)
POST   /api/v1/identity/rename      one-time alias reroll, only before first public action
POST   /api/v1/identity/key         register browser public key (post-launch hardening)
POST   /api/v1/identity/challenge   request challenge to prove key possession (post-launch hardening)
GET    /api/v1/daily                current puzzle meta (ACTIVE or COMPLETED) + serverTime + starts/ends
GET    /api/v1/daily/snapshot       authoritative board snapshot, version
GET    /api/v1/daily/events?after=  durable move event catch-up
GET    /api/v1/daily/activity       recent aggregated public activity
GET    /api/v1/daily/stats          dashboard totals and chart buckets
POST   /api/v1/daily/chat/{id}/report  report a chat message
GET    /api/v1/archive              paginated past puzzles, COMPLETED or EXPIRED only (§10.3)
GET    /api/v1/archive/{date}       that day's COMPLETED or EXPIRED puzzle: read-only state + credits; NOT_FOUND otherwise, including for a withdrawn puzzle
```

HTTP errors use RFC 9457 problem-details JSON, carrying a `code` from the list in §13.3.

### 13.2 WebSocket

```text
wss://<site>/ws
```

The app, `/api` and `/ws` are served from one origin on the local server. That lets the host-only `__Host-wj_session` cookie (§5.2) reach every endpoint without cross-origin requests.

Every message uses one envelope: `{ "v": 1, "type": "...", "id": "optional client message id", "payload": { ... } }`. `session.hello` carries `protocolVersion` and `clientBuild`. A client that is too old receives `client.outdated` and must reload. Each message type has one JSON Schema in the shared `contracts/` folder. TypeScript types are generated from it; Java is checked against it by contract tests.

Client → server:

```text
session.hello          bind the session the handshake cookie authenticated (none for a spectator socket, §5.2), protocolVersion, clientBuild, optional key proof
puzzle.subscribe       subscribe to daily state/selected viewport cells
viewport.update        change interest subscription for nearby cursors
cursor.move            throttled and best effort
cursor.click           optional visual pulse, best effort
group.grab             request exclusive group lease
group.drag             transient drag preview (throttled); also renews the lease
group.drop             accepted mutation request; requires commandId
group.cancel           release without move
contribution.finish    finish early, forfeiting remaining moves; requires explicit confirm flag; idempotent
chat.send              free text, length limited and rate limited; server masks detected bad words
presence.heartbeat     renew presence
time.ping              clock-offset sample (§14)
```

Server → client:

```text
session.ready          public identity + serverTime + daily quota
puzzle.snapshot        full immutable/mutable state + version
puzzle.patch           authoritative changed group(s) or snap threshold (§7.4) + version
group.granted          lease token and expiration
group.denied           busy or invalid state, with code (§13.3)
group.dragging         sampled remote movement
lease.revoked          your lease expired or was revoked
move.accepted          commandId + remaining moves + version
move.rejected          code + rollback transform
quota.updated          remaining moves / finished, sent to every tab of the identity
cursor.batch           nearby cursor samples
chat.ack               your message was accepted
chat.rejected          your message was refused, with code
chat.message           accepted message with detected bad words masked as ****
chat.removed           a message was removed by moderation
activity.batch         aggregated recent actions
stats.updated          chart/counter projection
presence.updated       online count estimate
puzzle.completed       live celebration
puzzle.rolled_over     new puzzle ID, serverTime and reset deadline (snapshot follows on the same socket)
resync.required        client must catch up
time.pong              serverTime for clock-offset estimation
client.outdated        protocol too old; reload
server.restarting      planned restart; reconnect after a random delay
```

**WS security:** WSS, strict Origin allowlist, cookie auth + CSRF considerations, session validation and revalidation every 5 minutes, per-message authorization, strict schema and message-size limits, rate limiting and backpressure. Never put session tokens in URL query strings. Validate all client geometry commands and reject stale revisions.

### 13.3 Error codes

One list, shared by `move.rejected`, `group.denied`, `chat.rejected` and HTTP problem details. No rejection ever charges a move.

```text
GROUP_BUSY               the group is leased by someone else
TARGET_BUSY              a group the drop would join is leased by someone else
STALE_REVISION           the dropped group changed since it was grabbed
LEASE_EXPIRED            the lease ran out before the drop
LEASE_INVALID            the lease token is unknown or belongs to someone else
LEASE_LIMIT              this identity already holds a lease (one per identity)
ANCHORED                 anchored groups cannot move
OUT_OF_BOUNDS            outside the table bounds, or resting over the frame (§7.6)
NO_EFFECT                no movement above epsilon and no join/anchor
DAILY_LIMIT              no moves left today, or finished early; refuses both grabs and drops
DAY_ENDED                the move was not admitted before the deadline
PUZZLE_NOT_ACTIVE        the puzzle is not ACTIVE (scheduled, expired or withdrawn)
PUZZLE_COMPLETED         the puzzle is already solved
WRONG_PUZZLE             the command names a puzzle that is not current
NOT_AUTHENTICATED        no valid session; a spectator socket or cookieless request may only watch (§5.2)
RENAME_NOT_ALLOWED       the one reroll is used, or the identity already made a public action (§4)
CHAT_NOT_ALLOWED         chat rules refused the message, e.g. a link or muted sender
NOT_FOUND                no such puzzle, archive date or chat message
RATE_LIMITED             too many requests
SUSPENDED                a sanction blocks this action (§5.5)
MOVES_PAUSED             an operator paused moves (§11)
COORDINATOR_UNAVAILABLE  ownership is changing hands; retry shortly
MALFORMED                schema or size violation
```

---

## 14. Time synchronization and reset edge cases

The daily countdown should use `serverTime` and `endsAt` supplied together. Calculate `offset = serverTime - clientLocalTime`, then render from a monotonic performance clock; periodically resynchronize offset on HTTP responses or `time.ping`/`time.pong` (§13.2). Timer is visual only; the database fence in §1.1 decides whether a move is valid.

Test cases:

- Browser clock intentionally set wrong: timer still near correct, backend authoritative.
- Player drags before midnight and releases after: reject no quota, rollback old piece, transition to new puzzle.
- An ack after midnight for a move admitted before midnight, including one committed afterward while rollover waited: it remains accepted in old puzzle history, but old board is now archive; don't apply it as a new puzzle command.
- User disconnects at reset: next HTTP load or reconnect fetches new puzzle and quota.
- Two scheduler instances try same rollover, or a rollover races a withdrawal swap: the partial unique indexes on day and on `ACTIVE` (§12) ensure only one wins.
- Next image is not prepared: fail safe to explicitly announced maintenance/fallback approved asset, not a broken board. Concretely, at least three reserve puzzles are kept `READY`. If no puzzle is `SCHEDULED` for tomorrow by 23:00 UTC, the scheduler assigns a `READY` reserve to tomorrow (it becomes `SCHEDULED`) and alerts the operator. Withdrawing tomorrow's puzzle after 23:00 re-runs that assignment, and if the midnight rollover still finds nothing `SCHEDULED` it activates a reserve itself (§1.1, §1.3).
- Server restarts at midnight: DB-driven active-puzzle reconciliation restores correct day.
- Completed puzzle at 13:00 UTC: preserve finished event and celebrate; don't falsely give new moves until next day's reset. `GET /api/v1/daily` keeps returning it as the current puzzle until `ends_at`.
- Current puzzle withdrawn at 10:00 UTC: it becomes `WITHDRAWN`, a reserve puzzle is assigned today and becomes `ACTIVE` with fresh moves for everyone, and clients receive `puzzle.rolled_over` (the policy is OPEN C8). The withdrawn puzzle's assets are unpublished (§10.3).

---

## 15. Artwork ingestion, licensing and scheduling

Use public-domain or open-access paintings or prints of the day's city, with verified rights for interactive puzzle adaptation. Wikimedia Commons and open-access collections have reusable assets, but each work's attribution and share-alike terms need individual review.

Local curation script flow:

1. Search/select a public-domain or open-access painting or print of the day’s city.
2. Save source URL, artist name, license, allowed derivative/use conditions and evidence.
3. Approve/deny for commercial web interactive use. Also check:
   - freedom-of-panorama rules for modern buildings and public art;
   - no identifiable people as the subject;
   - no prominent logos;
   - the exact credit text and a note of the changes made (CC licenses require one).
4. Download authorized high-resolution image (at least 3,000 px on the long edge) and verify quality/crop.
5. Generate thumbnail, preview, texture atlas, puzzle seed, edge geometry and metadata.
   - Image tiers are 1024, 2048 and 4096 px, never larger.
   - Aim for about 3 MB or less on a phone's first load.
   - The pipeline runs in Node (the `sharp` image library) so it shares the TypeScript generator (§7.1).
   - The puzzle becomes `READY` only after this step succeeds.
6. Preview solved/unsolved puzzle and rendering performance.
7. Schedule for a date; enforce unique puzzle per UTC day (ignoring withdrawn and draft puzzles, §12).
8. Audit that following days have at least seven approved images queued; alert when fewer remain, and keep at least three reserve puzzles `READY` for a day with nothing scheduled or a takedown (§1.3, §14).
9. Show artist attribution and license links on preview and archive.

Avoid real-time scraping when users visit. Every daily puzzle asset should be ready in local storage before reveal, at unguessable paths published only at activation and unpublished again if withdrawn (§10.3).

Never use flag emoji: Windows renders them as two letters (e.g. "VN"). The header mock in §3.1 is only a sketch. Whether to show a drawn flag icon next to the country name or text only, and how to treat disputed places, is OPEN C8.

**C8 source interpretation:** Use public-domain or open-access fine-art images (paintings or prints) of each day's city, subject to the licensing checks above. The captain should confirm this interpretation. The owner curates and keeps reserves ready; a withdrawn current puzzle is replaced with a reserve and fresh quotas.

> **OPEN C8:** Confirm the interpretation and decide remaining content rules, license categories (including CC BY-SA after legal review), and treatment of disputed places. Exclude NoDerivatives and unlicensed works; verify commercial interactive reuse and attribution for every asset. Needed before public curation.

---

## 16. Real-world concurrency scenarios

### Scenario A: Two visitors grab the same group

The authoritative game actor grants one short lease. Winner moves; loser sees small owner outline and can grab something else. Grab itself costs zero moves. Lease expires on drop, cancel, disconnect or inactivity; old stale leaseToken rejected.

### Scenario B: Two tabs sharing same identity submit their fifth move simultaneously

Both requests carry distinct IDs. DB serializes `daily_contributions` row. First valid drop increments 4→5; second sees no remaining moves and is rejected with `DAILY_LIMIT` (no extra move). Both tabs receive `quota.updated` with zero remaining moves.

### Scenario C: Player's group connects to a third party's moving group

Reject the drop with `TARGET_BUSY` because the target group is leased, roll the dropped group back, and consume no move. Once the pointer is released there is no way to ask the player whether they would accept a plain reposition instead, so the server never converts a blocked join into one. Do not move another player's group as a side effect.

### Scenario D: Reconnect after accepted drop but lost acknowledgement

Client retries same `commandId`; backend detects prior outcome, replays same accepted ack with original room version and quota; no second move charged.

### Scenario E: Heavy cursor load

Interest region and server-side max-cursor cap; sample at low Hz. Aggressively drop ephemeral frames before delaying board commits or chat.

### Scenario F: Coordinator crashes after DB commit before fanout

Outbox republish and client revision-gap detection ensure eventual state convergence; never reverse a committed move just because no WebSocket ack was received.

---

## 17. Java backend design and packages

Use Java 21, Spring Boot (4.x line), Gradle (Kotlin DSL), Flyway migrations, Spring Data JDBC for catalogs and identity, explicit transactional SQL through Spring `JdbcClient` for the hot move path (no JPA there), Testcontainers for database tests, Micrometer/OpenTelemetry. The Redis client arrives with the second node (§10.5).

### Repository layout and toolchain

```text
apps/web/            React + TypeScript front end (§18)
services/backend/    Java/Spring Boot server (this section)
contracts/           JSON Schemas for HTTP/WS messages, the error-code list, puzzle definitions,
                     and shared rules test vectors that TypeScript and Java must both pass
docs/                this plan and later decision records
```

- **Web tooling:** pnpm, with the Node LTS current at setup time pinned in `.nvmrc` and `engines`.
- **CI:** GitHub Actions runs on every pull request.
  - Web job: type check, lint, test, build.
  - Backend job: build and test.
  - Dependency updates and secret scanning are on from the first commit, because the repository is public.
- **Local development:** `docker-compose.yml` with PostgreSQL.

**C12 decided:** The repository uses MIT; revisit the license at launch. Artwork has its own separately verified license.

### Backend packages

```text
services/backend/src/main/java/com/worldjigsaw/
  api/             HTTP controllers and DTOs
  identity/        AnonymousIdentityService, NameAllocator, SessionService
  risk/            RateLimitService
  catalog/         ImageAsset, DailyPuzzleScheduler
  daily/           DayRolloverService, PuzzleLifecycleService
  puzzle/          PieceDefinition, GroupState, SnapEngine
  coordinator/     RoomActor, CommandRouter, LeaseManager, OwnerEpoch
  contribution/    MoveQuotaService, ContributionRepository
  persistence/     MoveTransactionService, EventStore (SnapshotStore deferred, §12)
  outbox/          EventPublisher (tails puzzle_events; projector_checkpoints)
  operations/      RuntimeSettings, local operator scripts
  activity/        ActivityProjector, ActivityQueryService
  chat/            ChatService, ModerationService
  realtime/        WebSocketHandler, SubscriptionManager, FanoutService
  metrics/         PuzzleMetrics
```

Service boundaries are logical first. In deployment stage one they can share a single JVM so end-to-end tests are straightforward. Later split WS gateway, coordinator and projector using stable protocols.

**Hot-path Java-style pseudocode:**

```java
MoveResult handleDrop(Identity id, DropCommand c) {
    return transaction.execute(status -> {
        MoveResult prior = eventRepo.findAcceptedResult(id.id(), c.commandId());
        if (prior != null) return prior;

        // computed by the coordinator from in-memory state before the transaction (§6.3 step 4)
        GroupMutation mutation = c.precomputedMutation();
        if (!mutation.hasMeaningfulChange())
            return MoveResult.rejected("NO_EFFECT");          // not persisted

        DailyPuzzle puzzle = puzzleRepo.lockAndCheckAdmission(c.puzzleId(), c.ownerEpoch());
        if (puzzle == null)
            return MoveResult.rejected("DAY_ENDED");          // or PUZZLE_NOT_ACTIVE / COORDINATOR_UNAVAILABLE
        Contribution quota = contributionRepo.insertOrLock(id.id(), puzzle.id());
        if (quota.movesUsed() >= puzzle.moveQuota() || quota.isFinished())
            { status.setRollbackOnly(); return MoveResult.rejected("DAILY_LIMIT"); }

        puzzleRepo.incrementVersion(puzzle);
        groupRepo.apply(mutation);
        quota.incrementMove();
        puzzleRepo.updateAnchoredCountAndCompleteIfSolved(puzzle, mutation);
        // puzzle_events row = move history + outbox + idempotency record
        eventRepo.insertUnique(c.commandId(), id.id(), puzzle.id(), puzzle.stateVersion(), mutation);
        return MoveResult.accepted(c.commandId(), puzzle.stateVersion(), puzzle.moveQuota() - quota.movesUsed());
    });
}
```

Real implementation must handle database uniqueness races and failed transactions, isolate geometry computation from held locks where possible, verify ephemeral lease and epoch with the authoritative actor, and revalidate mutable revisions under commit. Pseudocode illustrates atomicity, not a copy-paste complete concurrency algorithm.

---

## 18. Web frontend packages

React + TypeScript (strict) + Vite + PixiJS, React Router, Zustand for small client state, TanStack Query for HTTP cache, a single dedicated WebSocket client module, Vitest for unit tests and Playwright for browser tests. All interface text lives in translation files from day one (English only).

```text
apps/web/src/
  app/             routing and app bootstrap
  pages/           TodayPage, PlayPage, ActivityPage, ArchivePage
  components/
    header/        GlobalCountdown, IdentityChip, OnlineCount
    puzzle/        PuzzleCanvas, PieceTray, Preview, CameraToolbar
    contribution/  FiveMoveBar, ConfirmSummary, SpectatorBanner
    activity/      BottomTicker, ActivityDrawer, DashboardCharts
    chat/          ChatInput, MessagePopup, ReportDialog
  engine/
    generation/    the shared TypeScript generator (also used by the media pipeline); the
                   browser renders stored definitions and does not regenerate them (§7.1)
    rendering/     atlas, display objects, hit tests
    group/         rigid group transform and caching
    input/         pointer capture, drag, pan/zoom, touch
    snapping/      client-only predictive preview
  realtime/        socket, schema validation, patch sequencing, resync
  stores/          puzzle, transient cursors, identity, quota, view state
  api/             http client
  styles/          tokens and responsive layout
```

Visual game state should separate authoritative `committedGroups` from `localDragPreview` and `remoteDragPreviews`. Rendered drag motion does not mutate the canonical store until a server ack/patch arrives.

---

## 19. Metrics, dashboards and performance budgets

**Proposed targets to validate with measured load (not performance claims):**

- A 60/80-piece offline puzzle can be completed flawlessly on desktop and mobile first.
- Daily puzzles use 60 pieces by default and at most 80, with deterministic generation.
- Client pointer tracking/drag locally targets 60 FPS on representative desktop, graceful 30+ FPS on older mobile hardware.
- Healthy-region accepted drop acknowledgement p95 target < 250 ms, measured from client release to ack.
- Relative real-time group update target p95 < 300 ms in same region at tested load, with degradations visible in telemetry.
- Cursor updates emitted <= 10 Hz; delivered only to selected nearby viewers; cap displayed remote cursors ~20–30.
- Activity ticker <= 1 broadcast/s to each gateway subscription; chat independently rate limited.
- Reliable replay from snapshot + durable events, no double charges, no lost accepted moves.
- Load test 100, 1,000, 10,000 viewers and separately 10, 50, 200 simultaneous *active dragging* visitors, since viewer and editor loads differ.
- Load test a reveal burst: 10,000 visitors each making five drops within five minutes of reveal, about 170 accepted drops a second against one coordinator (§10.4).

Metrics:

```text
worldjigsaw_ws_connections
worldjigsaw_presence_distinct_identities
worldjigsaw_active_drags
worldjigsaw_grab_denials_total
worldjigsaw_moves_accepted_total
worldjigsaw_moves_rejected_total{reason}
worldjigsaw_move_commit_duration_seconds
worldjigsaw_puzzle_version_lag
worldjigsaw_gateway_outbound_bytes
worldjigsaw_cursor_dropped_packets_total
worldjigsaw_resync_total
worldjigsaw_activity_projector_lag_seconds
worldjigsaw_rollover_failures_total
worldjigsaw_new_identity_velocity
worldjigsaw_coordinator_owner_changes_total
worldjigsaw_fencing_rejections_total
worldjigsaw_event_consumer_lag_versions{consumer}
worldjigsaw_rollover_duration_seconds
worldjigsaw_current_puzzle_age_seconds
worldjigsaw_rate_limited_total{bucket}
worldjigsaw_ws_messages_rejected_total{reason}
worldjigsaw_name_allocation_retries_total
worldjigsaw_name_namespace_used_ratio
worldjigsaw_reserve_puzzles_ready
worldjigsaw_scheduled_days_queued
```

Browser-side performance and errors (drop-to-ack latency, frame rate, JavaScript errors) are reported to the server with personal data removed. The p95 latency target above is measured in the browser.

SLO-focused alerts should watch move success/latency, stuck active puzzle or rollover, event consumer (outbox) lag, coordinator fencing failures, serious client version drift and abuse surges. Do not treat high chat volume as system success if gameplay is broken. Pages go to the repository owner.

---

## 20. Testing plan and acceptance criteria

### Unit: puzzle geometry

- Shared Bézier edges match exactly; non-neighbors never connect.
- Group transforms preserve relative offsets after merges and drags.
- Large group invalid drop restores entire last committed position.
- The same seed and `generator_version` reproduce the same stored definition. TypeScript and Java rules both pass the shared test vectors in `contracts/`. Java never regenerates edge geometry (§7.1).
- Multiple adjoining groups can merge atomically with a single move charge.
- Anchored groups cannot be moved.
- Piece counts, group memberships and anchored count are consistent.

### Identity/quota

- `SleepyMango042` name has exact 3 digits and unique allocation under concurrent creation.
- Public names never become auth keys.
- Both tabs share quota; 4→5 and attempted 6th move results in exactly 5 accepted.
- A rejected quota or other post-write command rolls back all writes and leaves `state_version` and the event sequence unchanged; the next accepted command produces the next contiguous version.
- Refresh/reconnect same session does not replenish quota.
- New UTC puzzle grants fresh quota; prior day remains immutable.
- Expired cookie/new browser receives new identity unless optional recovery succeeds; do not claim same-human detection.
- Browser key challenge rejects stale nonce or wrong public key.

### Distributed failures

- Node crash before transaction commit: no move charged and no change committed.
- Crash after commit before ack: same `commandId` returns original outcome.
- Gateway misses a patch: resync and exact state convergence.
- Old owner tries writing after lease transfer: fenced out.
- Multiple rollover attempts, or a rollover racing a withdrawal swap: exactly one current puzzle and at most one `ACTIVE`.
- Drop admitted before midnight and held past midnight commits before rollover; a drop acquiring the lock at or after midnight is rejected without mutation or quota charge.
- Activity projector restarts/replays: no duplicated public feed items.
- Redis outage: durable game data not lost; degrade ephemeral features gracefully.
- Database outage: board turns watch-only with a banner; no move is acknowledged without a commit.
- Pause-moves switch: grabs and drops rejected with `MOVES_PAUSED`; chat and spectating continue.
- Puzzle completes early: `COMPLETED` inside the last move's transaction; further drops rejected `PUZZLE_COMPLETED`; `GET /api/v1/daily` still returns it.
- Current puzzle withdrawn: reserve puzzle activates with fresh quota for everyone; the withdrawn puzzle is absent from `/daily` and `/archive`, and its asset URLs stop resolving.
- No puzzle `SCHEDULED` for tomorrow at 23:00 UTC: a reserve is assigned to tomorrow and the operator alerted.
- Tomorrow's puzzle withdrawn at 23:30, or the 23:00 job fails: at midnight the rollover activates a reserve, and the new day has exactly one current puzzle.
- Old client after a deploy: receives `client.outdated`.

### Features that need tests when they are built

Chat moderation and reports (a bad word is stored and broadcast as `****`; deleting a reported message by request or retention leaves only category and timestamps), ticker coalescing (including a single drop that joins, anchors and completes the puzzle, which must yield the join, anchor and completion items), finishing early, renaming (only before first public action; a retired name stays reserved while its identity exists, and the name of an identity that used Delete my data is never reallocated), refusing commands on archived puzzles over WebSocket, spectator sockets refused with `NOT_AUTHENTICATED`, data deletion (afterwards no row links the identity or its name to its moves, contributions, chat or reports; two deleted identities that used the same command ID anonymize without a conflict; idle cleanup never removes a `DELETED` tombstone), local operator scripts, and rate limits.

Attribution acceptance: before 30 days a normal contribution may be named; at 30 days, source events, contribution, feed, archive and queued output are anonymous, while board results and replay survive. A chat message retained beyond 30 days for a moderation case has no author identity or name. Delete my data produces the same anonymous attribution immediately. In both cases, delayed projection and rebuild/replay cannot restore the name; check a player with multiple moves, a coalesced activity, delayed cleanup and two identities sharing a command ID. Reserved names are not reallocated.

### UX automation (Playwright)

1. Two browser contexts open one global puzzle and see same version.
2. A grabs piece 12; B sees remote drag if in same viewport.
3. B tries to grab same group; denied; quota unchanged.
4. A joins pieces; both see exact same merged group.
5. A makes five accepted moves; bar reaches zero and group grab disables.
6. A refreshes and remains at zero; B still has its own moves.
7. A sends filtered free text while locked; both see a masked popup fade without a history panel, alongside the activity ticker.
8. Browser clock is wrong; countdown and server validation still correct.
9. Force rollover; everyone sees new destination and fresh quota.
10. View 24-hour archive; old puzzle is read-only.

### Product acceptance definition

A fresh visitor sees the shared tray and faint reference, then joins with `AdjectiveFruitNNN`, sees one global daily destination and countdown, drags and snaps pieces in real time with another browser, has exactly five accepted moves enforced across tabs, views a low-noise activity ticker and filtered fading chat popups, sees all accepted moves survive refresh/failure, and receives fresh quota on next UTC daily puzzle.

---

## 21. Step-by-step implementation roadmap and deliverables

**C2 decided:** Phases 0–6 form a one-server public-but-unannounced beta only after the public-exposure prerequisites below are complete. Phase 7 adds a second node and distribution hardening.

### Phase 0 — Definition and prerequisites

- Finalize daily reset policy, quota semantics, UI maps, database invariants, licensing requirements and identity privacy policy.
- Decide a representative first licensed artwork and fixtures with 60/80 pieces.
- Write event schemas and fixture tests; define metrics before architecture splitting.
- Set up the repository (§17 layout), web and backend tooling, and CI on every pull request.
- Create `contracts/` with the message schemas, the error-code list (§13.3) and the puzzle-definition schema.

**Exit:** everyone can describe what counts as a move, when quota resets, and what Confirm does; CI runs on every pull request.

### Phase 1 — Standalone puzzle engine (no network)

- The shared TypeScript generator: deterministic jigsaw piece geometry and image clipping, written to a stored puzzle definition (§7.1).
- Pure TypeScript game rules (groups, snap, join, anchor, move cost, tray, bounds, stacking) that also emit the shared test vectors.
- PixiJS renderer, pan/zoom, tray, drag/select, snap, connected groups, anchored frame and rollback.
- Test full completion and mobile touch interactions with 60/80 pieces.

**Exit:** satisfying single-browser puzzle with the shared tray and faint reference, deterministic placement and no rendering bugs.

### Phase 2 — Authoritative Java + PostgreSQL, plus minimal anonymous sessions

- Define immutable puzzle, mutable groups and accepted command events (snapshots deferred, §12), with the v3.1 lifecycle states.
- Import stored puzzle definitions; serve `GET /api/v1/daily` and the snapshot.
- Implement game actor and geometric validation in Java, checked against the shared test vectors.
- Persist accepted moves transactionally; test duplicate command handling and revision conflicts.
- Minimal anonymous session and name allocator (cookie session, draft word lists with blocklists, `POST /identity/session`, `GET /identity/me`). Moved here from Phase 4 because two-browser play in Phase 3 needs identities for leases and names.

**Exit:** refresh/load reproduces exact state; server rejects impossible joins; two browsers get two distinct names.

### Phase 3 — WebSockets and two-browser collaboration

- Spring WS handler with the §13.2 envelope and `group.*` messages, source-of-truth event patches, leases, remote drag previews, resync and reconnect.
- Add live cursors limited to room viewport.

**Exit:** two clients independently see same authoritative moves and conflicting grabs resolve deterministically.

### Phase 4 — Five daily moves and abuse protection

- Per-puzzle contribution quota, `quota.updated` across tabs, early finish, confirm summary and two-tab transaction tests.
- Add basic rate limiting, sanctions, retention cleanup and data deletion (OPEN C7).

**Exit:** refresh, retries and multi-tab concurrency cannot exceed five moves for a recognized identity.

### Phase 5 — Daily rollout, lobby and archives

- Curated fine-art catalog (OPEN C8), media pipeline, reserve puzzles, active-puzzle scheduler (60 pieces by default, 80 maximum), UTC clock, rollover, expiry/completion/withdrawal and historical gallery.
- Local command-line scripts for curation and operations (§11).
- Full-stack Docker Compose and local staging, database backups and restore drill.
- World lobby, large board screen and small-screen layouts.

**Exit:** date boundary cleanly changes destination and quota while preserving old boards.

### Phase 6 — Chat, ticker and full dashboard

- Moderated free-text popup chat with masking, presence count, activity projector and 1-second batches, recent timeline and minute metrics.
- Bottom activity ticker that filters low-value movement; per-puzzle records without player ranking.

**Exit:** names, meaningful activity and counters are useful without drowning players in events.

**Before the first public beta:** Resolve C7's legal and privacy decisions, C8's artwork and licensing decisions, and C9(b–c)'s name visibility and word-list approval. Curate at least a week of approved artwork and maintain reserves. Establish the chat moderation runbook, risk assessment, report flow and contact; publish terms, privacy policy, copyright and abuse contact, and accessibility statement; complete the external security review. Only then expose the one-server beta publicly and measure completion and abandonment from our own database; use no third-party analytics.

### Phase 7 — Hardening and distribution (after the one-server beta)

- Outbox replay, PostgreSQL LISTEN/NOTIFY wakeups and Redis gateway signaling (both arrive here with the second node), multi-node WS scale, fencing/leader handoff, backpressure, observability.
- Introduce browser signing key, optional passkey, nuanced abuse rules.
- Large-puzzle profiling, many-viewer, grab-contention and reveal-burst drop-rate load tests (§19), coordinated crash tests. Spatial partitioning of moves is not planned unless those tests show it is needed (§10.4).

**Exit:** measured capacity at explicit loads, reliable failover, clear degradation modes, no data loss and no double move charge.

### Phase 8 — Public release and iteration after the beta

- Continue measuring puzzle completion time and abandonment from our own database (daily players, next-day return, moves used per visitor, finish hour, chat report rate). No third-party analytics.
- Tune piece count, snap threshold, activity batching, cursor cap and rate limits.
- Consider time-lapse replays, contributor history, optional profiles and worldwide daily statistics.

---

## 22. Work tracking — epic breakdown

**Epic A — Core engine:** shape generator, deterministic seed, group transform, snap validator, tray, anchors, camera, UI input, tests.

**Epic B — Persistence:** DB schema/migrations, command IDs, the `puzzle_events` store (also the outbox and idempotency record), transactional quota; snapshots deferred (§12).

**Epic C — Real time:** WS auth/protocol, remote cursors, leases, stale revision rejection, reconnect/resync.

**Epic D — Anonymous identity:** session management, unique adjective/fruit/three-digit allocator, nickname/avatar, risk signals, key binding later.

**Epic E — Daily:** scheduling, countdown offset, completion/expiry, reset fanout, archives, daily contribution reset.

**Epic F — Social:** global chat, moderation, occupancy, bottom activity ticker, dashboard queries and rollups.

**Epic G — Media:** licensed image review, processing, generation, publication queue and attribution.

**Epic H — Scale:** gateways, message batching/interest regions, actor ownership, fenced failover, load tests, metrics and dashboards.

**Epic I — Platform and delivery:** repository and toolchain, CI/CD, `contracts/` and shared test vectors, environments as code, secrets, backups and restore drills, deploy rules, monitoring and paging, local operator scripts, runtime settings and the pause-moves switch.

**Epic J — Policy and operations:** terms, privacy policy and retention schedule, cookie notice, copyright/abuse contact, accessibility statement, chat moderation runbook and risk assessment, curation runbook (365 photos a year, reserve puzzles), incident runbook for rollover and takedowns.

---

## 23. Product compromises and decisions to validate in beta

1. **One board, many visitors:** expect early completion or contention if popular. Adaptive *next-day* difficulty, view-based editing, and good spectating matter. Keep one global board, not secretly separate copies.
2. **Five moves vs fairness:** a single group drag counts one regardless of group size; this is simple and fun, but can be gamed with low-value repositioning. Provide a visible contribution count vs meaningful connection count, rather than silently charging extra for group size.
3. **Identity trust:** user-requested 'no login' fundamentally conflicts with strict one-human-five-moves enforcement. Communicate best-effort protections; consider optional passkey for retention/recovery rather than turning the game into surveillance.
4. **Confirm:** do not let a multi-move client-side batch overwrite collaborators. Commit individually and use Confirm as completion UX only.
5. **Daily clock:** choose 00:00 UTC first, revisit after community feedback. Set globally, not by visitor locale.
6. **No meaningless public noise:** store valid moves for integrity, aggregate feed, and never show mouse clicks as ticker entries.
7. **Image rights:** verify every photo. 'Available online' is not a license to republish an interactive crop.

---

## 24. Public README / interview overview

### README elevator pitch

> World Jigsaw is a distributed, real-time collaborative daily puzzle where anonymous visitors worldwide share a single canvas, receive five authoritative moves per day, and race a common UTC countdown. Java/Spring Boot coordinates concurrent group movement and transactional contribution limits; React/PixiJS renders jigsaw geometry and WebSocket interactions; PostgreSQL events make accepted moves replayable; interest-based fanout (with Redis once there is more than one server node) keeps cursor, presence and chat responsive; an aggregated activity projector powers a live ticker and dashboard.

### The three most interesting engineering deep dives

1. **The hot-room coordinator:** ensuring exactly one authoritative sequence of accepted group merges while supporting thousands of connected spectators and concurrent active editors. Explore ownership leases, revision checks, spatial interest regions, leader fencing and failover.
2. **Five moves exactly once per identity and daily puzzle:** two tabs racing to make a fifth move, duplicated WebSocket frames, network timeouts, idempotent command records and PostgreSQL transactional updates. Distinguish identity continuity from proving personhood.
3. **Separate ephemeral from durable streams:** a cursor event can be dropped, but an accepted jigsaw connection cannot. Contrast Redis Pub/Sub with transactional outbox, durable event log, snapshot/replay and dashboard projections.

Use real load numbers in your résumé only **after measuring them**. The blueprint is a design, not a claim that the application already handles a specific number of users.

---

## 25. Engineering references

- OWASP Session Management Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html
- OWASP WebSocket Security Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html
- Cloudflare Turnstile server-side validation: https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
- MDN Web Crypto non-extractable keys: https://developer.mozilla.org/en-US/docs/Web/API/CryptoKey/extractable
- MDN Passkeys: https://developer.mozilla.org/en-US/docs/Web/Security/Authentication/Passkeys
- Redis Pub/Sub delivery semantics: https://redis.io/docs/latest/develop/pubsub/
- Wikimedia Commons reuse guidance: https://commons.wikimedia.org/wiki/Commons:Reusing_content_outside_Wikimedia
- Fine Art America digital image license offerings: https://fineartamerica.com/tour/sell-digital-downloads
- Chrome caps cookie lifetime at 400 days: https://developer.chrome.com/blog/cookie-max-age-expires
- Spring Boot support dates: https://endoflife.date/spring-boot
- UK Online Safety Act, illegal content duties (Ofcom): https://www.ofcom.org.uk/online-safety/illegal-and-harmful-content/illegal-content-duties-under-the-online-safety-act
- EU Digital Services Act, Regulation (EU) 2022/2065: https://eur-lex.europa.eu/eli/reg/2022/2065/oj
- Creative Commons ShareAlike interpretation: https://wiki.creativecommons.org/wiki/ShareAlike_interpretation
- RFC 9457 Problem Details for HTTP APIs: https://www.rfc-editor.org/rfc/rfc9457

**Final definition of done:** Two independent anonymous browsers, each with unique public `AdjectiveFruitNNN` aliases, can enter the same current-day global board, observe each other's relevant interactions, make correct authoritative jigsaw movements with at most five accepted moves per recognized identity per puzzle, read a quiet bottom activity ticker and chat, survive refresh and failover without losing committed state, and see the next global puzzle/reset together at the UTC day boundary.
