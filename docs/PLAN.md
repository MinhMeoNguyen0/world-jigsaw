# WORLD JIGSAW — Complete Product and Engineering Blueprint

**Version:** 3.1  
**Status:** Implementation-ready design specification (proposed, not an existing product); twelve captain decisions are still open and marked **OPEN C1–C12**  
**Core concept:** One world, one daily destination, one shared jigsaw puzzle, five accepted moves per anonymous contributor, and a global countdown.

---

## Changelog

### v3.1 (2026-11-07)

Corrections from an end-to-end gap review. This version fixes contradictions and fills in engineering defaults. It takes **none of the twelve captain decisions (C1–C12)**: each is marked inline as **OPEN Cn** with its options and a recommendation. It does adopt engineering defaults, including the player-visible ones listed at the end of this entry.

- **Lifecycle (§1.1, §1.3, §12):** "current puzzle" is now separate from `ACTIVE`, so an early-completed puzzle no longer breaks "exactly one ACTIVE". Added `DRAFT`, `READY` and `WITHDRAWN`; dropped `ARCHIVED` (the archive is every past puzzle). Completion happens inside the move transaction. The midnight cutoff is a conditional database update.
- **IDs, units and coordinates (§6.4, §7.2):** UUID puzzle IDs; integer group IDs scoped to a puzzle; world units are pixels of the solved image; a rule for which group ID survives a merge.
- **Geometry (§7.1, §18, §20):** generated once per puzzle by one TypeScript generator and stored. Java only needs the grid, neighbors and solved positions. The two languages agree through shared test vectors, not shared seeds.
- **Board rules and leases (§7.3, §7.6):** stacking order, table bounds, anchored islands, snap distance, "Find an open area", and lease timings.
- **Protocol (§6.4, §13, §16):** `group.*` message names; a message envelope with protocol version; added messages (`quota.updated`, `challenge.required`, chat acknowledgements, time sync, `lease.revoked`, `client.outdated`, `server.restarting`); one error-code list (§13.3); RFC 9457 errors for HTTP; app, API and WebSocket on one origin.
- **Identity (§2.1, §4, §5):** identities created at first interaction; session lifetime; rename rules; avatars that don't depend on emoji; bot-check API; sanctions; a new retention and deletion section (§5.8).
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

**OPEN Cn** marks a decision only the captain can make. The block lists the options and a recommendation; nothing in this version decides it.

---

## 0. Executive summary and non-negotiable decisions

World Jigsaw is a browser-based, collaborative daily jigsaw puzzle. At a server-defined time (initially **00:00 UTC**), the platform reveals exactly one curated photograph of a city or landmark. Every visitor worldwide sees the **same puzzle instance**, the same global progress, and the same deadline. Anonymous players contribute up to **five accepted drag-and-drop moves per daily puzzle**. Other players' meaningful actions become visible through live puzzle movement, an activity ticker below the board, a global activity dashboard, and chat.

**Decisions:**

1. **Exactly one active global puzzle per UTC day.** Historical puzzles remain viewable but read-only. Countries and cities are themes for the daily photograph, not parallel active puzzle rooms.
2. **Five moves per daily puzzle, not rolling 24-hour cooldowns.** A new UTC day's puzzle grants every recognized anonymous identity a new quota. No rollover of unused moves.
3. **A move is one server-accepted drop**, whether bringing a piece out of the bag, repositioning a loose piece/group, joining two groups, or joining several groups in a single drop. Invalid drops, grabbing, panning, zooming, clicking, chat and watching cost zero.
4. **Commit accepted moves immediately**, atomically with quota and event persistence. The **Confirm** screen only dismisses the contribution summary in the browser; it saves nothing, because nothing is waiting for a dangerous multi-move commit.
5. **No required sign-up.** Users receive a stable, human-friendly name, **Adjective + Fruit + three digits**, e.g. `SleepyMango042`, and a distinct server-side UUID that is never public.
6. **Uniqueness is enforced transactionally.** Display names are unique for all time: a name that has appeared in any public record is never reissued. The UUID, not the display name, is used for identity and access control.
7. **Anonymous identity cannot conclusively establish a human.** Cookie and browser-key continuity, IP/UA anomaly checks, rate limiting and adaptive challenges discourage casual evasion without covert device fingerprinting or false human-level guarantees.
8. **Java 21 + Spring Boot** runs the server-authoritative game coordinator, APIs and gateways. React + TypeScript + PixiJS renders the front end. PostgreSQL stores durable truth. Redis is for ephemeral signaling and counters once there is more than one server node; a single node keeps those in memory (§10.5).
9. **At scale, fanout is interest-based.** Everyone has the same durable board, but not every participant receives every mouse movement or drag preview globally. Broadcast durable group changes efficiently; sample and cap nearby cursor presence.
10. **The bottom activity ticker shows notable accepted actions only.** A full dashboard shows aggregate activity and a compact recent event feed. Never stream individual mouse clicks into the public activity timeline.
11. **Use images whose rights permit online interactive reuse.** Do not automatically scrape and republish Fine Art America images without permission/license; curated Wikimedia Commons assets or permissioned artist uploads are better initial sources.

**One-sentence pitch:** *Five moves each. One shared puzzle. One world. Every day.*

> **OPEN C1 — captain decision: what World Jigsaw is for, what it may cost, and who runs it.**
> The plan reads both as a commercial product (§15, "commercial web interactive use") and as a portfolio piece (§24). This choice drives image licensing, legal duties, moderation staffing and hosting spend.
> - **Options:**
>   - A. Portfolio/demo: public but small, minimal operations.
>   - B. Free public product run as a hobby under a monthly budget cap, no revenue at first.
>   - C. Commercial product: ads, sponsorship, donations, prints or paid features.
> - **Also needed:** a monthly budget ceiling for the beta, and who handles the daily rollover, moderation, photo curation and alerts (§11, §19).
> - **Recommendation:** B, choosing image licenses that allow commercial use so C stays possible. The captain is on call, curator and moderator until there is help.
> - **Needed by:** now; it frames the launch scope (OPEN C2).

---

## 1. Daily game and lifecycle

### 1.1 Authoritative UTC schedule

- Example `puzzle_day`: `2026-11-07` (UTC date).
- `starts_at = 2026-11-07T00:00:00Z` and `ends_at = 2026-11-08T00:00:00Z`.
- At any instant there is exactly one **current** puzzle (the `SCHEDULED`, `ACTIVE` or `COMPLETED` puzzle whose `[starts_at, ends_at)` contains now; a `WITHDRAWN` puzzle is never current) and at most one `ACTIVE` puzzle. The current puzzle is `ACTIVE` until it is solved, then `COMPLETED` until `ends_at`. Each puzzle has a globally unique `puzzle_id` (a UUID) independent of its day.
- Everyone sees the same server-supplied `ends_at`. The browser updates a smooth local countdown using an estimated server offset; the server never pushes every tick.
- At the boundary, an unsolved `ACTIVE` puzzle transitions to `EXPIRED` (a solved one is already `COMPLETED`), and the next `SCHEDULED` puzzle transitions to `ACTIVE` in an idempotent, serialized rollover operation. If no puzzle is `SCHEDULED` for the new day, the same rollover transaction assigns a `READY` reserve to that day, activates it and alerts the operator (§1.3).
- If a rollover scheduler is late or fails, *any* read or command path should detect the expired active puzzle and fail closed for old moves; a leader/scheduler reconciles missing activation. Never accept an old puzzle move after `ends_at`.
- Default tie-breaker: authoritative database time decides. PostgreSQL's `now()` is the transaction *start* time, so the cutoff is a conditional update on the puzzle row inside every move transaction: `... WHERE status = 'ACTIVE' AND owner_epoch = ? AND clock_timestamp() < ends_at`. The rollover takes the same row lock, so a move counts for the old day only if it serializes before the rollover. A drop that loses that race is rejected with `DAY_ENDED`, consumes no move, and is rolled back visually.
- A daily puzzle that completes early stays in celebration/read-only mode until the next reset. Users can view the completed image, chat, inspect activity, and browse archives. Do not silently replace it early.

### 1.2 Puzzle sizing and the crowding problem

A single 150-piece puzzle with thousands of eager contributors will finish quickly. Do not promise five meaningful moves to *every* visitor once the board is complete.

- Launch experiments: 300–600 pieces, with a fast renderer and a curated image.
- Build for 1,000–5,000 pieces if daily participation warrants it (performance/UX validation required).
- Calculate the next day's piece count from prior days' unique legitimate contributors, accepted moves, time-to-finish, and actual connections; target a satisfying fraction of the 24-hour window rather than guaranteeing completion.
- Choose piece count *before activation*. Do not change geometry or add pieces in the middle of a day.
- Show both **pieces anchored** and **pieces in connected assemblies**; these are not interchangeable progress metrics.
- Provide a smart **Find an open area** action to help players find movable pieces, especially on crowded boards.
- If the board completes early, accept that the day's puzzle is finished; show celebration, read-only replay, chat, activity, and a countdown to tomorrow.
- **The opposite risk matters at launch.** Every piece needs at least one accepted move to leave the bag, so a board of N pieces needs at least N accepted moves, which at five moves each means at least N/5 fully used contributors. Realistically, at 2–3 moves per piece with visitors using about 3 of their 5 moves, a 300-piece board needs about 200–300 contributors and a 600-piece board about 400–600. At low beta traffic a board that is too large will never finish.

> **OPEN C4 — captain decision: puzzle size, and how late in the day it should finish.**
> - **Options:**
>   - A. Aim to finish late in the UTC day, about 18–22 hours after reveal.
>   - B. Aim to finish around mid-day, so most visitors see a solved world.
>   - C. Don't aim to finish; progress is the point.
> - **Also needed:** a starting size for a low-traffic beta, and whether the size is set automatically or by hand.
> - **Recommendation:** A.
>   - Start the beta at about 100 pieces.
>   - The scheduler proposes tomorrow's size from the last three days' moves per piece and contributor count; the curator can override it.
>   - Nothing above 600 pieces until it has been profiled.
>   - Note on fairness: 00:00 UTC is 1–2 a.m. in central Europe and 4–5 p.m. on the US west coast. If boards finish early, the same time zones miss out every day.
> - **Needed by:** Phase 5 (scheduler), and before the beta.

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
- Invariants: exactly one current puzzle; at most one `ACTIVE` puzzle, enforced by a partial unique index (§12); commands commit only while the puzzle is `ACTIVE`.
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
   - The local drag preview runs meanwhile (§7.3). If the grab is denied, or a bot check is needed first (§5.5), the piece springs back.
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
- Suspicious rate limit: **We need a quick verification before more moves. You can still watch.**
- Completed early: **World solved! Come back for a new destination in 05:42:18.**
- Drop crossed midnight (`DAY_ENDED`): **Today's puzzle just ended. No move used.**
- Join target busy (`TARGET_BUSY`): **Someone is moving that group. No move used.**
- Lease expired: **You held that piece too long. It went back. No move used.**
- Reconnecting / offline: **Reconnecting… your moves are safe.** / **You're offline. You can keep looking around.**
- Moves paused (operator switch or coordinator handover): **Moves are paused for a moment. You can still watch and chat.**
- Verification failed: **We couldn't verify you. Try again, or keep watching.**
- New version: **A new version is ready. Reload to keep playing.**

> **OPEN C11 — captain decision: languages at launch.**
> - **Options:**
>   - A. English only, with all interface text kept in translation files from day one.
>   - B. English plus specific other languages.
> - **Recommendation:** A. Engineering keeps text out of code either way.
> - **Needed by:** Phase 8.

---

## 3. Information architecture, layout and screens

### 3.1 Main screen: desktop

```text
┌───────────────────────────────────────────────────────────────────────────────┐
│ WORLD JIGSAW  Today: Hoi An 🇻🇳   Next Puzzle 08:42:17   3,121 online  ☰    │
├────────────────────────────────────────────────────────┬──────────────────────┤
│                                                        │ REFERENCE PHOTO      │
│                 SHARED VIRTUAL TABLE                   │ [full small photo]   │
│   piece       [connected group]                          │ 1,146/2,000 anchored │
│                                                        │                      │
│             ┌────────────────────────┐                 │ WORLD CHAT           │
│  piece      │    FINAL IMAGE FRAME   │       group     │ SleepyMango042: ...  │
│             │  correctly anchored    │                 │ BraveKiwi508: ...    │
│             └────────────────────────┘                 │ [Message...]         │
│                                                        │                      │
├────────────────────────────────────────────────────────┤ TODAY'S STATS        │
│ BAG [piece] [piece] [piece] [piece]  Filter: edges      │ contributors / joins │
├────────────────────────────────────────────────────────┴──────────────────────┤
│ ACTIVITY ▾  🥭 SleepyMango042 joined 3 pieces  ·  🥝 BraveKiwi508 anchored... │
├───────────────────────────────────────────────────────────────────────────────┤
│  Zoom   Pan   Reference  Fit   Find open area       Moves ●●●○○  [Finish]    │
└───────────────────────────────────────────────────────────────────────────────┘
```

Key: activity ticker is **below the board** as requested; it expands into the recent activity feed. The **World Activity** button opens a full dashboard as a panel or route `/activity`.

### 3.2 Mobile

- Header: destination, countdown, live participant number.
- Puzzle board takes most of the screen.
- Reference becomes floating expandable thumbnail; chat becomes collapsible bottom sheet.
- Piece bag becomes bottom drawer; activity ticker appears just under board with swipeable 1–2 notable items.
- Sticky five-move counter and disabled/enabled interaction state.
- One-finger drag piece, background pan, two-finger zoom, accessible keyboard alternatives where possible.
- Option to hide cursor overlays and animations for performance/accessibility.

### 3.3 Other screens

- `/` — today's event lobby, live overview and join CTA.
- `/play` — the one shared active board.
- `/activity` — full public daily dashboard, chart and recent contributions.
- `/archive` — read-only previous puzzle destinations and outcomes.
- `/archive/{date}` — photograph, final state, stats and credits. A time-lapse replay comes later (§21 Phase 8); events are stored in a replayable form from the start (§8.2). Chat is not archived.
- `/about` — how five moves, daily clock and privacy protections work, plus the copyright and abuse contact.
- `/privacy` — transparent policy, data retention and deletion process (§5.8).
- `/terms` — terms of service and community rules (operator, minimum age and wording are OPEN C7).
- `/admin` — secured non-public content, moderation and operations console. It has its own sign-in, separate from anonymous identities (§11 Operations defaults).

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
- Name is stable across days as long as the anonymous identity persists. One reroll is permitted, and only before the identity's first public action (an accepted move or a chat message), so nobody can post abuse and then reroll away from reports. It is implemented in one transaction: insert the new name into `name_history`, mark the old row retired, and update the identity's current name. There are no later rerolls. The retired name keeps its `name_history` row, so it stays reserved like the current one. Public event attribution keeps the name used at event time.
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
| CAPTCHA/Turnstile outcome | Reducing automated new-session spam | No |
| Move rate, invalid commands, scripted timing | Detecting probable automation/abuse | No |
| Request rate / connection count | Rate limiting | No |
| Time zone, GPS, canvas/audio fingerprint | Do not use for identity binding | No |

Do **not** collect location permission, IMEI/MAC, exact street location, persistent canvas/WebGL fingerprints, hidden browser resurrection IDs, or cross-site identifiers. Network location should not lock normal legitimate visitors out simply because they share Wi-Fi or cellular carrier NAT.

Use short-lived HMAC/pseudonymized risk keys for coarse network aggregation, with rotating secrets and documented deletion. Be careful: IP-derived data can still be personal data and hashes are not a magic privacy exemption.

### 5.5 Layer 4: adaptive anti-bot challenges

- Use a managed challenge such as Cloudflare Turnstile when a *new identity* appears abusive, or optionally before its first contribution if launch traffic is heavily bot-driven.
- Validate the challenge **server-side** using the provider API; client widgets alone are not proof of success. Token validation is single-use and time-limited.
- Normal visitors should not see repeated puzzles or challenges for every one of five moves.
- Rate-limit session creation, reconnect storms, chat spam, invalid/malformed group commands and excessive group grabs by identity and, secondarily, coarse network origin.
- Maintain risk tiers: low → allow; medium → challenge at new identity/first move; high → limit new contributions and permit spectating/chat according to moderation policy. Provide explanation and dispute/recovery path. The dispute path is the contact address on `/privacy`.
- Challenge flow:
  - When a grab needs a check, the server answers with `challenge.required`.
  - The browser fetches a Turnstile token just in time and posts it to `POST /api/v1/identity/verify`. Tokens are valid for 300 seconds and only once.
  - The server validates the token with Cloudflare and records `verified_at` on the identity (§12).
- Sanctions (`CHAT_MUTE`, `PLAY_BLOCK`, with reason and optional expiry) live in `identity_sanctions` (§12) and map to the `SUSPENDED` error code (§13.3).
- A global brake for bot swarms: when new-identity velocity spikes, cap the accepted moves per minute from identities less than an hour old. Operators also have a "pause moves" switch (§11).

> **OPEN C5 — captain decision: a bot check before each new identity's first move.**
> - **Options:**
>   - A. Adaptive only: challenge when risk signals fire (the default above).
>   - B. One Turnstile check per new identity, right before its first move; usually invisible to people.
>   - C. B plus a minimum identity age before the first move.
> - **Recommendation:** B. A script with a few hundred fresh identities can finish the day's board minutes after reveal (§5.7), and one check per identity costs a real visitor almost nothing.
> - **Needed by:** Phase 4.

### 5.6 Optional stronger continuity without email

Offer **Save my name with a passkey**. Using WebAuthn, an opted-in visitor can bind a discoverable passkey credential to their anonymous identity. This is credential-backed continuity, not mandatory conventional account registration. Some passkeys can sync across devices, depending on the credential provider, allowing identity recovery. A malicious actor can still create many passkeys; this is *not proof of one human*. A phone-number or identity-verification gate would be a bigger privacy/friction tradeoff and should not be imposed on the default fun experience.

### 5.7 Threat-response matrix

| Attack | Primary mitigation | Known residual risk |
|---|---|---|
| Refresh to regain moves | Quota keyed by identity+puzzle in DB | None if session retained |
| Open second tab | Shared identity, atomic quota row lock | None within recognized identity |
| Duplicate move frame | Unique command ID, idempotent result | None for correct implementation |
| Delete cookies / private mode | New-identity velocity checks, challenge | Determined actor can evade |
| New browser/device | Device registration/optional passkey | Cannot force same human identity |
| Spoof IP/User-Agent | Never treat as authentication | Coarse signals are spoofable |
| Flood grab requests | Token buckets + ownership lease limits | Botnet can distribute requests |
| Replay stolen session token | TLS, HTTP-only cookie, rotation and optional key binding | Browser compromise remains possible |
| Submit altered `movesLeft` | Server derives quota, never trusts client | None if server correctly verifies |
| False positive shared household | No blanket one-IP-one-user policy | Risk models still need tuning |
| Scripted swarm of fresh identities speed-solves the board after reveal | Bot check before first move (OPEN C5), new-identity move brake, operator pause-moves switch | Determined botnet with human-solved challenges |
| Cover the frame with loose pieces | Loose groups may not rest over the frame (OPEN C3) | Repositioning loose groups elsewhere |
| Grab-and-hold to block others | One lease per identity, 30 s maximum hold (§7.3) | Many identities each holding one group |

The solution can't be kept secret: everyone sees the full reference photo and each piece's place in the grid. Defenses must therefore sit at identity creation and move rate, not in hiding the answer.

**MVP line:** secure cookie + durable quota + idempotency + network rate limiting + adaptive challenge. **Post-launch hardening (roadmap Phase 7):** browser signing key + optional passkey. Whether that hardening comes before or after the public beta is OPEN C2. Avoid invasive device fingerprinting; it is brittle, unfair, and still bypassable.

### 5.8 Retention and deletion

Every store of personal or pseudonymous data has a retention period, enforced by scheduled cleanup jobs and date-partitioned tables. Raw IP addresses never enter the database. A **Delete my data** action (`DELETE /api/v1/identity/me`) leaves no record that links the person's identity or name to their activity. This is the engineering default; the final retention and deletion rules are still set by OPEN C7.
- **Deleted:** the identity's sessions, browser keys, chat messages, risk events and sanctions.
- **Unlinked:** `reporter_identity_id` is set to NULL on chat reports they filed. On their `name_history` rows `identity_id` is set to NULL, so every name they held stays reserved and is never reissued (§4), but points at nobody.
- **Anonymized:** on their move events (`puzzle_events`) and their `daily_contributions` rows, the identity ID is replaced by a fresh random placeholder, one per puzzle. It is never a shared constant: two identities may use the same command ID, and a shared value would collide on `UNIQUE(identity_id, command_id)` and on the contributions primary key. Accepted moves stay on the board.
- **Tombstone:** the identity row keeps only its ID, `status = DELETED` and `first_public_action_at`, with no name and no profile fields, so it links to nothing.
- Records already published under the name (activity feed, archive) keep it, which is why the name stays reserved.

> **OPEN C7 — captain decision: legal and privacy setup.**
> - **Needed:** who the operator is in the terms and privacy policy (person or company, which country); minimum age; the retention periods to publish; who drafts the terms and privacy policy, and whether to pay for a legal review before launch.
> - **Recommended retention periods:**
>   - Risk events and coarse network keys: 7 days, with the HMAC key rotated daily.
>   - Raw IP addresses: only in application and CDN logs, at most 7 days.
>   - Session cookie: 400 days, renewed on each visit.
>   - Chat messages: 30 days, longer only while under a moderation case.
>   - Identity ID on move events and daily contributions: replaced after 90 days with a fresh random placeholder, one per identity and puzzle, never a shared constant (§5.8).
>   - Identities with no moves or chat: deleted after 30 idle days.
> - **Recommendation:** minimum age 13 in the terms; with no free-text chat (OPEN C6) the product collects almost nothing personal. Have a lawyer review the terms and privacy policy before public launch.
> - **Needed by:** Phase 4 for the retention numbers; Phase 8 for the published documents.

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
| Bag → table, valid position | 1 | Yes | Possibly aggregated |
| Bag → join or anchor in the same drop | 1 | Yes | Yes (allowed if OPEN C3 keeps the recommended bag rule) |
| Reposition a loose piece/group | 1 | Yes | Not individually |
| Join piece to piece | 1 | Yes | Yes, aggregate |
| Join group to group | 1 | Yes | Yes |
| Join several groups with one release | 1 | Yes | Yes |
| Anchor a piece or group into the image frame | 1 | Yes | Yes |
| Return a piece to the bag | Not allowed | — | — |
| Drop a loose group so it rests over the frame | 0, rejected `OUT_OF_BOUNDS` (if OPEN C3 keeps the recommended rule) | No | No |
| Chat | 0 | Message history only | No, chat separate |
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
5. Begin PostgreSQL transaction. Fence on the puzzle row with the conditional update from §1.1 (`status = 'ACTIVE'`, matching `owner_epoch`, `clock_timestamp() < ends_at`); zero rows updated means reject. Insert-or-lock the contribution row (`INSERT ... ON CONFLICT DO NOTHING`, then `SELECT ... FOR UPDATE`) and verify `moves_used` is below the puzzle's `move_quota` and the contribution is not finished.
6. Atomically update groups, membership, the puzzle's `state_version` and `anchored_count`, insert the `puzzle_events` row (it is both the move history and the outbox, §10.5), set `moves_used += 1`, set the identity's `first_public_action_at` if it is still empty, and mark the puzzle `COMPLETED` if this move anchored the last piece.
7. Commit, acknowledge, then asynchronously broadcast. If publishing fails, consumers catch up from `puzzle_events` by version without applying anything twice.
8. If client-reported result differs from authority, send correction/rollback.

Rejected commands are not written to the database: rejections cost the player nothing, so persisting them would let anyone generate database writes for free. Recent rejections live in a short in-memory cache so a retried command gets the same answer.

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

Failure ack (`move.rejected`) has a stable machine-readable code from the single error-code list in §13.3, such as `GROUP_BUSY`, `TARGET_BUSY`, `STALE_REVISION`, `LEASE_EXPIRED`, `OUT_OF_BOUNDS`, `DAILY_LIMIT`, `DAY_ENDED`, `NO_EFFECT`, or `RISK_CHECK_REQUIRED`; no quota charged.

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
  inBag: boolean;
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

All groups begin as individual pieces in a virtual shared bag/staging area, or lazily instantiated from a known initial distribution (which one is OPEN C3, §7.6). Bag state belongs to the *global puzzle*, not to a player's private browser.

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

Anchoring uses the same threshold against the frame: a group anchors when its transform is within it of `(0,0)`. Under the recommended OPEN C3(a) rule that is the only condition. Under the alternative, the group must also touch the frame border or an already-anchored group. Anchored groups need not touch each other. Each anchored island stays its own group, so every group remains a connected component (§12 invariant 2), and islands merge when an anchored piece connects them. The puzzle is complete when one anchored group contains every piece.

Track distinct metrics:
- `anchored_pieces` = pieces fixed in correct final image frame / total pieces (primary progress bar).
- `largest_group_size` = size of biggest assembly (secondary fun metric).
- `connected_pieces` = pieces belonging to a group of size >= 2 (do not misleadingly call this anchored progress).
- `merged_groups` = number of successful pair/group merges, deduplicated.
- `accepted_moves` = accepted drops.
- `contributors` = distinct recognized identity IDs with accepted moves.

The activity projector keeps these in `daily_stats` (§8.5), the only source for dashboard totals. The puzzle row keeps only `anchored_count`, because the move transaction needs it to detect completion; the dashboard never reads it.

### 7.5 Controls and polish

Desktop: left-drag pieces, left-drag background pan, Space-drag pan, wheel zoom around cursor, Escape cancel preview, F fit, H reference overlay, E edge filter, click to inspect. Mobile: one-finger piece drag or empty-space pan, pinch zoom, bottom bag drawer, chat drawer, collapse live overlays. All gesture paths must support pointer capture; cancel on page visibility change.

Visual polish: piece raises under cursor; good matching edge glows; snap eases ~100–150 ms; subtle optional sound; server failure animates spring-back; no quota decrement before ack. Add reduced-motion setting, keyboard equivalents and high-contrast accessible focus states.

Accessibility target: WCAG 2.2 AA for everything outside the canvas (lobby, chat, dashboard, archive). On the canvas, keyboard play is best effort: Tab to a group, arrow keys to move it, Enter to drop. Browsers without WebGL get a read-only board with an explanation.

### 7.6 Board rules (v3.1 defaults)

- **Stacking order:** the group with the highest `z` (the puzzle version of its last move) is on top. Every client resolves taps the same way.
- **Table bounds:** as in §7.2. A drop outside them is rejected with `OUT_OF_BOUNDS`.
- **The bag:**
  - Pieces never return to the bag.
  - The bag drawer shows bag pieces in one shared, seeded-shuffle order, with an edges-only filter.
- **Find an open area:** moves the camera to the nearest cluster of loose pieces that nobody is holding and few people are viewing.
- **Click to inspect:** shows an enlarged preview of the piece.

> **OPEN C3 — captain decision: how the puzzle feels.**
> - **(a) What can anchor into the frame?**
>   - A. Any piece or group, when dropped near its true position.
>   - B. Only groups touching the frame border or pieces already anchored.
> - **(b) Where do pieces start?**
>   - A. In the shared bag as drawn in §3.1, and a drop straight from the bag may join or anchor in the same move.
>   - B. Pre-scattered on the table around the frame, with no bag.
> - **(c)** May loose pieces rest on top of the frame area? Saying no stops griefers from covering it.
> - **(d)** May players show a faint reference image inside the frame (the H key, §7.5)?
> - **Recommendation:** (a) A, (b) A, (c) no, (d) yes, faint. Engineering builds all four as switches; the engine starts on the recommendation.
> - **Needed by:** the end of Phase 1.

---

## 8. Activity system — bottom ticker and real-time dashboard

### 8.1 Product behavior

- **Bottom ticker** (under board): one to three meaningful recent actions, e.g. “🥭 SleepyMango042 joined 4 pieces” and “🥝 BraveKiwi508 anchored a corner group”. Click/tap expands recent activity.
- **Dashboard** (`/activity`): live online count, distinct contributors, total accepted moves, successful joins, anchored pieces/percentage, groups left, time until reset, activity per minute, top *non-competitive* contributors (meaning undefined until OPEN C9 is answered), and recent notable events.

> **OPEN C9 — captain decision: names and public credit.**
> - **(a) Contributor display on the dashboard:**
>   - A. No ranking: show recent contributors and notable joins.
>   - B. Daily highlights picked from notable joins and anchors.
>   - C. A ranked list by connections made.
> - **(b)** A "hide my name in the activity feed" option, showing the player as "A traveler" (stored as `anonymous_identities.hide_in_activity`, §12)?
> - **(c)** Name word lists: engineering drafts about 150 adjectives and 100 fruits plus the blocklists in §4, and the captain approves them before anyone outside the team sees names.
> - **Recommendation:** (a) A, (b) yes, (c) as described.
> - **Needed by:** Phase 4 for names, Phase 6 for the dashboard.
- **Chat** remains a separate panel; chat messages never intermingle with event ticker.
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
- Its kind is the first that applies, in this order: `GROUPS_JOINED`, `GROUP_ANCHORED`, `PIECE_PLACED_FROM_BAG`, `GROUP_MOVED`.
- Its payload carries a boolean flag for each other thing the drop did: `fromBag`, `anchored`, `contributionFinished` (the identity's fifth move) and `puzzleCompleted` (the last piece anchored).
- The projector emits one public item for the kind and one for each set flag. A final drop that joins and anchors is stored as `GROUPS_JOINED` with `anchored` and `puzzleCompleted` set, and yields `PIECES_JOINED` or `GROUPS_MERGED`, `GROUP_ANCHORED` and `PUZZLE_COMPLETED` (plus `CONTRIBUTION_FINISHED` if it was the player's fifth move).
- System events have no identity or command ID: rollover writes `PUZZLE_ACTIVATED` and `PUZZLE_EXPIRED`, and a live snap-threshold change writes `SNAP_THRESHOLD_CHANGED` (§7.4).

| Domain kind or payload flag | Meaning | Public activity kind |
|---|---|---|
| kind `GROUPS_JOINED` | One or more joins; payload lists merged and removed group IDs | `PIECES_JOINED` if every merged group was a single piece, otherwise `GROUPS_MERGED` |
| kind `GROUP_ANCHORED`, or flag `anchored` | A group anchored into the frame | `GROUP_ANCHORED` |
| kind `PIECE_PLACED_FROM_BAG`, or flag `fromBag` | A bag piece dropped on the table | `PIECES_PLACED` (coalesced) |
| kind `GROUP_MOVED` | A loose group repositioned, no join | none (counted in stats) |
| flag `contributionFinished` | Fifth move used (early finishes are not public) | `CONTRIBUTION_FINISHED` |
| flag `puzzleCompleted` | Last piece anchored | `PUZZLE_COMPLETED` |
| kind `PUZZLE_ACTIVATED` | Rollover activated the puzzle | `DAILY_REVEAL` |
| kind `PUZZLE_EXPIRED` | Day ended unsolved | none |
| kind `SNAP_THRESHOLD_CHANGED` | An operator changed the live puzzle's snap threshold; payload holds the new value | none |

Every event payload carries `schema_version` and the group's resulting transform, so archived puzzles can be replayed later (time-lapse).

### 8.3 Events and aggregation examples

Raw persistent events:

```text
12:00:01 SleepyMango042 drop piece 21 from bag
12:00:04 SleepyMango042 drop piece 22 from bag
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

Never insert raw IP, UUID, session token, browser metadata, or public geolocation into activity. Add opt-out from detailed named leaderboard if needed, while showing aggregated room progress (the "hide my name" option is OPEN C9(b); a hidden player appears as "A traveler").

### 8.5 Dashboard data projections

These names match the tables in §12:

- `activity_minute_rollups(puzzle_id, minute_bucket, accepted_moves, merges, anchors, unique_contributor_estimate)`.
- `daily_stats(puzzle_id, online_count_estimate, contributors, accepted_moves, merged_groups, anchored_pieces, connected_pieces, largest_group_size, completion_pct, last_event_at)` holds the §7.4 metrics and is the only source of dashboard totals.
- `activity_events(puzzle_id, id, public_name, actor_avatar, kind, summary, payload, created_at, source_event_version)` is the recent-activity read model, with capped retention.
- The activity projector reads `puzzle_events` in version order and records its position in `projector_checkpoints`, so a restart or replay never duplicates feed items (§10.5).
- On reconnect, fetch last 20 projected activities via HTTP; subscribe for new batches; deduplicate by `activityId`.

Metrics are updated asynchronously for dashboard only. **Game integrity never depends on dashboard freshness**. Show `updated seconds ago` if feed falls behind.

---

## 9. Live chat and presence

- One global room chat accompanying the one daily puzzle. Lobby and board can display the same global channel, with separate UI presentation rather than duplicate logical rooms.
- One anonymous name per participant; fruit avatar and cursor color.
- Prevent spam: message length cap, per-identity token bucket, repeat-message suppression, report/mute functions, moderation queue, automatic cooldown for abusive chat.
- Chat belongs to one day's puzzle and clears at rollover; it is not shown in the archive.
- Messages render as plain text only, with no links.
- "Mute" for yourself is a browser-side setting. A moderator mute is a `CHAT_MUTE` sanction (§5.5).
- Each message has a `status` and `removed_reason`, and reports go to `chat_reports` (§12). A message removed after broadcast is retracted with `chat.removed`.
- Durable recent chat messages in PostgreSQL with an explicit retention period (§5.8); optional ephemeral typing indicator in memory, or in Redis once there is a second node (§10.5).
- Counting online means approximate distinct active recognized identities, not socket count (same user with two tabs counts once), plus anonymous spectator connections that have no identity yet (§2.1). Heartbeat every 20 seconds and expire after 60 seconds; debounce count updates.
- UI allows hide chat and hide remote cursor overlays without leaving shared puzzle.

Free-text chat between anonymous people brings legal duties. Under the UK Online Safety Act, the site becomes a user-to-user service, and services of every size must carry out an illegal-content risk assessment. Under the EU Digital Services Act, it becomes a hosting service with a notice-and-action duty (Article 16). Someone also has to moderate it.

> **OPEN C6 — captain decision: chat at launch.**
> - **Options:**
>   - A. Free-text global chat as described above. Needs moderators, word filters in several languages, a report flow, appeals, an age policy (OPEN C7) and the legal processes above.
>   - B. Preset phrases and emoji reactions only ("Nice!", "Found an edge!", "Who has the sky?"); no free text.
>   - C. No chat.
> - **Recommendation:** B for the beta. Move to A once someone can moderate and there is a written risk assessment, a report button that reaches a person, a published contact point, and a word filter.
> - **Needed by:** Phase 6.

---

## 10. Network and real-time scaling

### 10.1 Traffic classes

| Class | Examples | Persistence | Delivery rule | Rate |
|---|---|---|---|---|
| Authoritative mutations | group drops, joins, anchors, quota | PostgreSQL | Ordered, acked, idempotent, resyncable | On valid action |
| Critical lifecycle | day reset, completion, quota lock | PostgreSQL | Durable events + snapshot/reconnect | On event |
| Semi-live projections | activity ticker, stats, presence | cache/read model | Batches, periodic repair | ~1 Hz or slower |
| Ephemeral interaction | cursors, drag previews, clicks | None | Best effort, droppable | Capped/sampled |
| Chat | messages | PostgreSQL recent history | Ack, moderated, replay recent | Low user rate |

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

1. HTTP serves immutable puzzle geometry and image assets through CDN.
2. Initial current snapshot through HTTP or WS; versioned state.
3. After valid movement, server emits compact `puzzle.patch(version, changedGroups, removedGroups)` (§13.2). Dashboard totals are not in the patch; they arrive in `stats.updated` from `daily_stats` (§8.5).
4. Gateways batch/coalesce nondependent patches for their subscribers under load, without skipping logical versions without a recoverable checkpoint.
5. Client detects version gaps and resyncs via snapshot + bounded event replay.
6. Optional view-based snapshots for very large boards plus authoritative whole-board version. Panning loads missing regions and revisions; server always maintains one global truth.

**Midnight rush and reveal secrecy:**
- Every open tab rolls over in the same second, so the new board's snapshot is pushed over the already-open WebSocket rather than fetched by everyone at once.
- New images are pre-loaded into the CDN before midnight, and browsers spread their image fetches over 0–5 seconds.
- Tomorrow's destination must not leak before its reveal:
  - Image and definition URLs use unguessable paths and are published only at activation.
  - The public API lists the states it serves rather than the ones it hides: the current puzzle only while `ACTIVE` or `COMPLETED`, and past puzzles only if `COMPLETED` or `EXPIRED`. `DRAFT`, `READY`, `SCHEDULED` and `WITHDRAWN` puzzles are never returned.
  - Withdrawing a puzzle unpublishes its assets: they are removed from their public storage paths and purged from the CDN, so links already shared stop working (§15).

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

Redis Pub/Sub is **at-most-once**: excellent for cursors and disposable presence, insufficient as sole source for committed moves. Use PostgreSQL transactional outbox + a retrying publisher for committed game events; durable event catch-up via DB or persisted stream. Introduce Kafka or Redis Streams for higher-throughput durable projections after real need appears. Public dashboard and fanout can be rebuilt from persisted gameplay events.

**v3.1 defaults:**
- **`puzzle_events` is the outbox.** It is written in the move transaction and ordered by `event_version`, so there is no separate `outbox_events` table while there is one puzzle at a time.
- **Single node:** the server publishes to an in-process event bus after commit. The activity projector and other consumers read `puzzle_events` forward from their saved position in `projector_checkpoints(name, puzzle_id, last_version)`.
- **Several nodes:** add PostgreSQL `LISTEN/NOTIFY` or Redis Streams as the wake-up signal. `puzzle_events` stays the source.
- **Redis** joins with the second gateway node. Until then, presence, cursors and rate limits live in memory on the single server.

---

## 11. Distributed deployment topology

```text
                         CDN / edge / WAF
                          /      |       \
                     Static    HTTP API   WebSocket LB
                       |         |        /    |    \
                   React app   API pods   WS Gateway pods (N)
                                   \       |       /
                                  Command routing
                                         |
                              DAILY GAME COORDINATOR
                              authoritative actor + lease
                                 /         |          \
                           Postgres     Redis        Image worker
                         state/outbox  transient      + S3 CDN
                                 |
                          Activity projector
                            /         \
                      minute stats    ticker batches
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
9. **Operations console:** content queue, health, bans, moderation, repair.

### Recovery

- Coordinator holds owner lease with monotonically increasing `owner_epoch`. While there is one server, the lease is a PostgreSQL advisory lock, and `owner_epoch` is incremented at startup. A lease row with holder and expiry is added with the second node (Phase 7).
- On crash, new leader acquires epoch and loads the current state from the state tables (`puzzle_groups`, `puzzle_group_members`). These tables are the recovery truth, updated in every move transaction; snapshots are not needed for recovery. It then cancels transient drag leases and resumes at the next version.
- Old leader's delayed writes fail fencing checks.
- Gateways require resync after leadership change. No accepted committed group mutation can be lost; clients may briefly see drag rollback.
- Identity quota and replayed command ID are durable across failover.

### Operations defaults (v3.1)

- **Deploys** restart the coordinator and drop every WebSocket.
  - Shut down gracefully: finish in-flight moves, release leases, and send `server.restarting`.
  - Clients reconnect after a random delay.
  - No deploys between 23:30 and 00:30 UTC.
  - Ownership is handed over with the `owner_epoch` fence.
- **Environments and backups:**
  - Separate dev, staging and production environments, defined as code; secrets live in the provider's secret store.
  - Managed PostgreSQL with point-in-time recovery, losing at most 5 minutes of data; a restore drill every month.
  - Staging can run short "days" (e.g. one hour) because puzzles are scheduled by `starts_at`/`ends_at`.
  - The server clock is injectable, with a test-only time-control endpoint, so rollover can be tested quickly.
- **Admin console:**
  - Its own sign-in: allow-listed OIDC accounts or passkeys, with two-factor authentication. Never an anonymous identity.
  - Roles: curator, moderator, operator.
  - An append-only `admin_audit_log`.
  - API under `/api/admin/v1`.
  - "Repair" is limited to named operations the coordinator performs: revoke leases, force rollover, rebuild projections, pause moves, set the live snap threshold. Early on, these can be command-line scripts.
- **Runtime settings:** the default snap threshold copied into new puzzles, coalescing window, cursor caps and risk thresholds live in `runtime_settings` (§12). Admins can edit them, and every change is audited. A live puzzle's threshold is its own `snap_threshold` column; changing it is a named coordinator operation, also audited, that writes a `SNAP_THRESHOLD_CHANGED` event (§7.4).
- **Pause-moves switch:** a global operator switch that rejects grabs and drops with `MOVES_PAUSED` while spectating and chat continue.
- **Failure modes:**
  - Database down: watch-only, with a banner.
  - Coordinator handover: moves paused for a few seconds.
  - Redis down: ephemeral features degrade (§20).
  - CDN failure: images fall back to the origin, at reduced quality.
- **Security baseline:**
  - Content-Security-Policy and standard security headers.
  - Dependency and secret scanning; the repository is public.
  - WAF rules and request limits at the edge.
  - An external security review before public launch.

> **OPEN C10 — captain decision: hosting, region and domain.**
> - **Options:**
>   - A. Cloudflare in front (CDN, WAF, Turnstile), the app in one region, managed PostgreSQL with point-in-time recovery.
>   - B. One cloud provider end to end. Watch per-gigabyte egress pricing, because cursor fanout is the largest traffic cost (§10.2).
>   - C. A self-managed virtual server.
> - **Also needed:**
>   - The region. Players far from it wait about 250–400 ms for a move to be confirmed; dragging stays smooth because it is local.
>   - The domain name, and whether "World Jigsaw" is clear to use as a name.
> - **Recommendation:** A, in a region near the expected beta audience. Buy the domain early.
> - **Needed by:** before Phase 5, which sets up the first hosted staging environment.

---

## 12. Data model (PostgreSQL)

Core tables:

```text
anonymous_identities(
  id UUID PK, display_name TEXT UNIQUE nullable (NULL on a DELETED tombstone),
  avatar_key TEXT, cursor_color TEXT,
  created_at, last_seen_at, status (ACTIVE | DELETED),
  verified_at nullable, risk_tier, hide_in_activity BOOLEAN,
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
  seed, generator_version, piece_count, grid_rows, grid_cols,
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
  rotation, anchored, in_bag, z BIGINT, revision, updated_at,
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
  identity_id UUID nullable, kind, schema_version INT, payload JSONB, created_at,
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
  id UUID PK, puzzle_id UUID, identity_id UUID, public_name TEXT,
  message TEXT, created_at, status (VISIBLE | REMOVED),
  removed_reason nullable, moderated_at nullable
)

chat_reports(
  id UUID PK, message_id UUID FK, reporter_identity_id UUID, category,
  created_at, resolved_at nullable, resolution nullable
)

image_assets(
  id UUID PK, city_name, country_code, storage_key, thumbnail_key,
  width, height, sha256, crop_rect JSONB,
  author_name, source_url, license_name, license_url,
  attribution_text, changes_note, license_evidence_key,
  license_verification, reviewed_by, approved_at, status
)

admin_users(
  id UUID PK, oidc_subject TEXT UNIQUE, display_name,
  roles TEXT[] (curator | moderator | operator), created_at, disabled_at
)

admin_audit_log(
  id BIGSERIAL PK, admin_id UUID FK, action, target, details JSONB, created_at
)

runtime_settings(
  key TEXT PK, value JSONB, updated_by UUID FK, updated_at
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
7. No command may commit unless its puzzle is `ACTIVE` and `clock_timestamp() < ends_at`.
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
POST   /api/v1/identity/verify      submit Turnstile token; records verified_at (§5.5)
POST   /api/v1/identity/key         register browser public key (post-launch hardening)
POST   /api/v1/identity/challenge   request challenge to prove key possession (post-launch hardening)
GET    /api/v1/daily                current puzzle meta (ACTIVE or COMPLETED) + serverTime + starts/ends
GET    /api/v1/daily/snapshot       authoritative board snapshot, version
GET    /api/v1/daily/events?after=  durable move event catch-up
GET    /api/v1/daily/activity       recent aggregated public activity
GET    /api/v1/daily/stats          dashboard totals and chart buckets
GET    /api/v1/daily/chat           recent moderated global chat
POST   /api/v1/daily/chat/{id}/report  report a chat message
GET    /api/v1/archive              paginated past puzzles, COMPLETED or EXPIRED only (§10.3)
GET    /api/v1/archive/{date}       that day's COMPLETED or EXPIRED puzzle: read-only state + credits; NOT_FOUND otherwise, including for a withdrawn puzzle
/api/admin/v1/...                   admin API; separate sign-in and roles (§11)
```

HTTP errors use RFC 9457 problem-details JSON, carrying a `code` from the list in §13.3.

### 13.2 WebSocket

```text
wss://<site>/ws
```

The app, `/api` and `/ws` are served from one origin behind the CDN. That lets the host-only `__Host-wj_session` cookie (§5.2) reach every endpoint without cross-origin requests.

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
chat.send              moderated and rate limited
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
challenge.required     a bot check is needed before more moves (§5.5)
cursor.batch           nearby cursor samples
chat.ack               your message was accepted
chat.rejected          your message was refused, with code
chat.message           accepted chat message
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
OUT_OF_BOUNDS            outside the table bounds, or resting over the frame (OPEN C3)
NO_EFFECT                no movement above epsilon and no join/anchor
DAILY_LIMIT              no moves left today, or finished early; refuses both grabs and drops
DAY_ENDED                the puzzle's day ended before the move committed
PUZZLE_NOT_ACTIVE        the puzzle is not ACTIVE (scheduled, expired or withdrawn)
PUZZLE_COMPLETED         the puzzle is already solved
WRONG_PUZZLE             the command names a puzzle that is not current
RISK_CHECK_REQUIRED      a bot check is needed first (§5.5)
VERIFICATION_FAILED      the bot-check token was invalid, expired or already used (§5.5)
NOT_AUTHENTICATED        no valid session; a spectator socket or cookieless request may only watch (§5.2)
RENAME_NOT_ALLOWED       the one reroll is used, or the identity already made a public action (§4)
CHAT_NOT_ALLOWED         chat rules refused the message, e.g. a blocked word or not a preset phrase (OPEN C6)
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
- Network delay causes an ack after midnight for a move committed before midnight: it remains accepted in old puzzle history, but old board is now archive; don't apply it as a new puzzle command.
- User disconnects at reset: next HTTP load or reconnect fetches new puzzle and quota.
- Two scheduler instances try same rollover, or a rollover races a withdrawal swap: the partial unique indexes on day and on `ACTIVE` (§12) ensure only one wins.
- Next image is not prepared: fail safe to explicitly announced maintenance/fallback approved asset, not a broken board. Concretely, at least three reserve puzzles are kept `READY`. If no puzzle is `SCHEDULED` for tomorrow by 23:00 UTC, the scheduler assigns a `READY` reserve to tomorrow (it becomes `SCHEDULED`) and alerts the operator. Withdrawing tomorrow's puzzle after 23:00 re-runs that assignment, and if the midnight rollover still finds nothing `SCHEDULED` it activates a reserve itself (§1.1, §1.3).
- Server restarts at midnight: DB-driven active-puzzle reconciliation restores correct day.
- Completed puzzle at 13:00 UTC: preserve finished event and celebrate; don't falsely give new moves until next day's reset. `GET /api/v1/daily` keeps returning it as the current puzzle until `ends_at`.
- Current puzzle withdrawn at 10:00 UTC: it becomes `WITHDRAWN`, a reserve puzzle is assigned today and becomes `ACTIVE` with fresh moves for everyone, and clients receive `puzzle.rolled_over` (the policy is OPEN C8). The withdrawn puzzle's assets are unpublished (§10.3).

---

## 15. Artwork ingestion, licensing and scheduling

Fine Art America can be a discovery/inspiration source but artwork cannot safely be republished or cropped automatically simply because it can be viewed online. Acquire a proper usage license/permission including interactive redistribution, or use photographs with verified rights for web puzzle adaptation. Wikimedia Commons has reusable assets, but each file's attribution/share-alike terms need individual review.

Admin flow:

1. Search/select candidate photograph of a city/country.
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
9. Show photographer attribution and license links on preview and archive.

Avoid real-time scraping when users visit. Every daily puzzle asset should be ready before reveal and cached through CDN, at unguessable paths published only at activation and unpublished again (storage paths removed, CDN purged) if the puzzle is withdrawn (§10.3).

Never use flag emoji: Windows renders them as two letters (e.g. "VN"). The header mock in §3.1 is only a sketch. Whether to show a drawn flag icon next to the country name or text only, and how to treat disputed places, is OPEN C8.

> **OPEN C8 — captain decision: where photos come from, and content rules.**
> - **Licenses:**
>   - A. Only public domain, CC0 and CC BY.
>   - B. A plus CC BY-SA. Share-alike requires adapted works to carry the same license, and Creative Commons' guidance does not settle whether a cropped, cut-up puzzle is an adaptation, so B needs legal sign-off.
>   - C. Paid licenses (stock agencies, Fine Art America artists, commissioned photographers), with contracts that explicitly allow interactive puzzles.
>   - In every case, exclude NonCommercial (if OPEN C1 might become commercial) and NoDerivatives licenses.
> - **Content rules:** the checks in step 3, plus no repeat city within 60 days and a rotation of continents.
> - **Flags:** text plus drawn flag icons, with the curator checking disputed places, or text only?
> - **Curation:** who picks 365 photos a year and keeps at least seven queued?
> - **A photo pulled mid-day** (rights complaint, offensive detail):
>   - A. Swap to a reserve puzzle with fresh moves for everyone.
>   - B. Hide the image but keep playing.
>   - C. Pause the day.
> - **Recommendation:** licenses A; the content rules above; text plus drawn flags; the captain curates in a weekly batch at first; reserve swap (A) for takedowns.
> - **Needed by:** Phase 5. The Phase 1 test puzzle uses one public-domain photo.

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

> **OPEN C12 — captain decision: repository license.** The repository is public and has no LICENSE file, so people can read the code but not reuse it.
> - **Options:**
>   - A. Stay public with no license for now (all rights reserved), and say so in the README.
>   - B. Open-source it: MIT or Apache-2.0, or AGPL-3.0 to stop others running a closed copy.
>   - C. Make it private until launch.
> - **Recommendation:** A now, revisit at launch.
> - **Needed by:** repository setup; A is the default until answered.

### Backend packages

```text
services/backend/src/main/java/com/worldjigsaw/
  api/             HTTP controllers and DTOs
  identity/        AnonymousIdentityService, NameAllocator, SessionService
  risk/            AbuseRiskService, ChallengeVerifier, RateLimitService
  catalog/         ImageAsset, DailyPuzzleScheduler
  daily/           DayRolloverService, PuzzleLifecycleService
  puzzle/          PieceDefinition, GroupState, SnapEngine
  coordinator/     RoomActor, CommandRouter, LeaseManager, OwnerEpoch
  contribution/    MoveQuotaService, ContributionRepository
  persistence/     MoveTransactionService, EventStore (SnapshotStore deferred, §12)
  outbox/          EventPublisher (tails puzzle_events; projector_checkpoints)
  admin/           AdminAuth, AuditLog, RuntimeSettings, OperatorActions
  activity/        ActivityProjector, ActivityQueryService
  chat/            ChatService, ModerationService
  realtime/        WebSocketHandler, SubscriptionManager, FanoutService
  metrics/         PuzzleMetrics
```

Service boundaries are logical first. In deployment stage one they can share a single JVM so end-to-end tests are straightforward. Later split WS gateway, coordinator and projector using stable protocols.

**Hot-path Java-style pseudocode:**

```java
MoveResult handleDrop(Identity id, DropCommand c) {
    return transaction.execute(() -> {
        MoveResult prior = eventRepo.findAcceptedResult(id.id(), c.commandId());
        if (prior != null) return prior;

        // computed by the coordinator from in-memory state before the transaction (§6.3 step 4)
        GroupMutation mutation = c.precomputedMutation();
        if (!mutation.hasMeaningfulChange())
            return MoveResult.rejected("NO_EFFECT");          // not persisted

        // fence: status ACTIVE, owner_epoch, clock_timestamp() < ends_at (§1.1)
        DailyPuzzle puzzle = puzzleRepo.fenceAndIncrementVersion(c.puzzleId(), c.ownerEpoch());
        if (puzzle == null)
            return MoveResult.rejected("DAY_ENDED");          // or PUZZLE_NOT_ACTIVE / COORDINATOR_UNAVAILABLE
        Contribution quota = contributionRepo.insertOrLock(id.id(), puzzle.id());
        if (quota.movesUsed() >= puzzle.moveQuota() || quota.isFinished())
            return MoveResult.rejected("DAILY_LIMIT");        // transaction rolls back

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

React + TypeScript (strict) + Vite + PixiJS, React Router, Zustand for small client state, TanStack Query for HTTP cache, a single dedicated WebSocket client module, Vitest for unit tests and Playwright for browser tests. All interface text lives in translation files from day one (OPEN C11).

```text
apps/web/src/
  app/             routing and app bootstrap
  pages/           TodayPage, PlayPage, ActivityPage, ArchivePage
  components/
    header/        GlobalCountdown, IdentityChip, OnlineCount
    puzzle/        PuzzleCanvas, PieceBag, Preview, CameraToolbar
    contribution/  FiveMoveBar, ConfirmSummary, SpectatorBanner
    activity/      BottomTicker, ActivityDrawer, DashboardCharts
    chat/          ChatPanel, MessageRow, ReportDialog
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

- A 60/150-piece offline puzzle can be completed flawlessly on desktop and mobile first.
- 300–600-piece daily puzzles on launch with deterministic generation; larger boards after profiling.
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
worldjigsaw_risk_challenge_rate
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

SLO-focused alerts should watch move success/latency, stuck active puzzle or rollover, event consumer (outbox) lag, coordinator fencing failures, serious client version drift and abuse surges. Do not treat high chat volume as system success if gameplay is broken. Pages go to whoever is on call (OPEN C1).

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
- Refresh/reconnect same session does not replenish quota.
- New UTC puzzle grants fresh quota; prior day remains immutable.
- Expired cookie/new browser receives new identity unless optional recovery succeeds; do not claim same-human detection.
- Challenge tokens verified server-side; replay rejected.
- Browser key challenge rejects stale nonce or wrong public key.

### Distributed failures

- Node crash before transaction commit: no move charged and no change committed.
- Crash after commit before ack: same `commandId` returns original outcome.
- Gateway misses a patch: resync and exact state convergence.
- Old owner tries writing after lease transfer: fenced out.
- Multiple rollover attempts, or a rollover racing a withdrawal swap: exactly one current puzzle and at most one `ACTIVE`.
- Drop crosses UTC boundary: no accepted old-day mutation after deadline.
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

Chat moderation and reports, ticker coalescing (including a single drop that joins, anchors and completes the puzzle, which must yield the join, anchor and completion items), finishing early, renaming (only before first public action; a retired name stays reserved while its identity exists, and the name of an identity that used Delete my data is never reallocated), refusing commands on archived puzzles over WebSocket, spectator sockets refused with `NOT_AUTHENTICATED`, data deletion (afterwards no row links the identity or its name to its moves, contributions, chat or reports; two deleted identities that used the same command ID anonymize without a conflict; idle cleanup never removes a `DELETED` tombstone), admin sign-in and roles, rate limits, the bot-check flow, and retention cleanup jobs.

### UX automation (Playwright)

1. Two browser contexts open one global puzzle and see same version.
2. A grabs piece 12; B sees remote drag if in same viewport.
3. B tries to grab same group; denied; quota unchanged.
4. A joins pieces; both see exact same merged group.
5. A makes five accepted moves; bar reaches zero and group grab disables.
6. A refreshes and remains at zero; B still has its own moves.
7. A can chat and see bottom activity ticker while locked.
8. Browser clock is wrong; countdown and server validation still correct.
9. Force rollover; everyone sees new destination and fresh quota.
10. View 24-hour archive; old puzzle is read-only.

### Product acceptance definition

A fresh visitor joins with `AdjectiveFruitNNN`, sees one global daily destination and countdown, drags and snaps pieces in real time with another browser, has exactly five accepted moves enforced across tabs, views a low-noise activity ticker and live chat, sees all accepted moves survive refresh/failure, and receives fresh quota on next UTC daily puzzle.

---

## 21. Step-by-step implementation roadmap and deliverables

> **OPEN C2 — captain decision: what ships in the first public beta.**
> - **Options:**
>   - A. Lean beta: Phases 0–6 on a single server (no Redis, browser key or passkey), a bot check before each new identity's first move (OPEN C5), preset-phrase chat (OPEN C6), and an archive without time-lapse.
>   - B. Everything through Phase 7 (multi-node scale, browser key, passkey) before anyone outside sees it.
>   - C. Leaner still: Phases 0–5 plus the activity ticker; no chat, no full dashboard.
> - **Also needed:**
>   - Beta exit criteria, for example 14 days without a failed rollover, a median finish time inside the OPEN C4 target, and a chat report rate under an agreed level.
>   - Whether the beta is public-but-unannounced or password-gated. One global board cannot be split into a private beta.
> - **Recommendation:** A, public but unannounced, with small puzzles.
> - **Needed by:** before Phase 4 is planned. It decides whether Phase 7 comes before or after launch.

### Phase 0 — Definition and prerequisites

- Finalize daily reset policy, quota semantics, UI maps, database invariants, licensing requirements and identity privacy policy.
- Decide a representative first licensed photo and fixtures with 60/150 pieces.
- Write event schemas and fixture tests; define metrics before architecture splitting.
- Set up the repository (§17 layout), web and backend tooling, and CI on every pull request.
- Create `contracts/` with the message schemas, the error-code list (§13.3) and the puzzle-definition schema.

**Exit:** everyone can describe what counts as a move, when quota resets, and what Confirm does; CI runs on every pull request.

### Phase 1 — Standalone puzzle engine (no network)

- The shared TypeScript generator: deterministic jigsaw piece geometry and image clipping, written to a stored puzzle definition (§7.1).
- Pure TypeScript game rules (groups, snap, join, anchor, move cost, bag, bounds, stacking) that also emit the shared test vectors.
- PixiJS renderer, pan/zoom, bag, drag/select, snap, connected groups, anchored frame and rollback.
- Test full completion and mobile touch interactions with 60/150 pieces.

**Exit:** satisfying single-browser puzzle with deterministic placement and no rendering bugs; OPEN C3 answered or its recommendation confirmed.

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
- Add rate limiting, the bot check (OPEN C5), sanctions, retention cleanup and data deletion (OPEN C7).

**Exit:** refresh, retries and multi-tab concurrency cannot exceed five moves for a recognized identity.

### Phase 5 — Daily rollout, lobby and archives

- Curated photo catalog (OPEN C8), media pipeline, reserve puzzles, active-puzzle scheduler (sizing per OPEN C4), UTC clock, rollover, expiry/completion/withdrawal and historical gallery.
- Admin sign-in, roles and audit log for curation (§11).
- First hosted staging environment (OPEN C10).
- World lobby, large board screen and small-screen layouts.

**Exit:** date boundary cleanly changes destination and quota while preserving old boards.

### Phase 6 — Chat, ticker and full dashboard

- Moderated chat in the form chosen in OPEN C6, presence count, activity projector and 1-second batches, recent timeline and minute metrics.
- Bottom activity ticker that filters low-value movement; dashboard contributor display per OPEN C9.

**Exit:** names, meaningful activity and counters are useful without drowning players in events.

### Phase 7 — Hardening and distribution (post-launch hardening; before or after the beta per OPEN C2)

- Outbox replay, Redis gateway signaling (Redis arrives here, with the second node), multi-node WS scale, fencing/leader handoff, backpressure, observability.
- Introduce browser signing key, optional passkey, nuanced abuse rules.
- Large-puzzle profiling, many-viewer, grab-contention and reveal-burst drop-rate load tests (§19), coordinated crash tests. Spatial partitioning of moves is not planned unless those tests show it is needed (§10.4).

**Exit:** measured capacity at explicit loads, reliable failover, clear degradation modes, no data loss and no double move charge.

### Phase 8 — Public release and iteration

- Curate at least a week of approved artwork.
- Publish terms, privacy policy, copyright and abuse contact, and accessibility statement (OPEN C7); complete an external security review.
- Release a small beta (public-but-unannounced or gated, per OPEN C2) and measure puzzle completion time and abandonment from our own database (daily players, next-day return, moves used per visitor, finish hour, chat report rate). No third-party analytics.
- Tune piece count, snap threshold, activity batching, cursor cap and challenge thresholds.
- Consider time-lapse replays, contributor history, optional profiles and worldwide daily statistics.

---

## 22. Work tracking — epic breakdown

**Epic A — Core engine:** shape generator, deterministic seed, group transform, snap validator, bag, anchors, camera, UI input, tests.

**Epic B — Persistence:** DB schema/migrations, command IDs, the `puzzle_events` store (also the outbox and idempotency record), transactional quota; snapshots deferred (§12).

**Epic C — Real time:** WS auth/protocol, remote cursors, leases, stale revision rejection, reconnect/resync.

**Epic D — Anonymous identity:** session management, unique adjective/fruit/three-digit allocator, nickname/avatar, risk signals, key binding later.

**Epic E — Daily:** scheduling, countdown offset, completion/expiry, reset fanout, archives, daily contribution reset.

**Epic F — Social:** global chat, moderation, occupancy, bottom activity ticker, dashboard queries and rollups.

**Epic G — Media:** licensed image review, processing, generation, publication queue and attribution.

**Epic H — Scale:** gateways, message batching/interest regions, actor ownership, fenced failover, load tests, metrics and dashboards.

**Epic I — Platform and delivery:** repository and toolchain, CI/CD, `contracts/` and shared test vectors, environments as code, secrets, backups and restore drills, deploy rules, monitoring and paging, admin sign-in and audit log, runtime settings and the pause-moves switch.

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
