# Interview Management System — Technical Design Plan

Version: 1.0 (Architect stage, before implementation)
Source: enriched problem statement v1.0 + Business Analyst requirements v1.0
Priority legend: **MUST** = MVP-blocking, **SHOULD** = build unless explicitly cut, **COULD** = only after all MUST/SHOULD pass.

This document is the implementation contract for the factory. It fixes the
component/file layout, technology choices, data model, API surface, key
algorithms (server-clock timers, derived overrun alerts, timezone "today"),
and the build order. Anything not listed here as in-scope is a non-goal.

---

## 1. Design principles (load-bearing decisions)

1. **Server clock is the single source of truth.** The server stamps every
   transition (`started_at`, `ended_at`, `verified_at`, `alert_fired_at`,
   audit timestamps) from an injectable clock. The browser never trusts its
   own clock for elapsed time: every list/detail/auth response carries
   `server_now`, and the client computes `offset = server_now - browser_now`
   once per response and renders `serverNow() = Date.now() + offset`.
2. **Alerts are derived, not scheduled in memory.** Overrun state is a pure
   function of `(status, started_at, now, threshold)`. A persisted
   `alert_fired_at` claim makes the HR toast fire exactly once per interview
   and survive page reloads and server restarts. No `setInterval` on the
   server decides alerting; a lazy "sweep" on read claims newly-crossed
   alerts (see §7).
3. **One status column, one state machine.** Display requirements ask for a
   single Status column mixing progress (Pending / Appeared / Ongoing) and
   outcome (Rejected / Move to Next Round). The store keeps one `status`
   string (the exact display text) plus an internal `outcome` mirror for
   future reporting. Every transition is validated server-side against an
   explicit allow-list; anything else is `409`. HR "correction" is the only
   escape hatch and always requires a reason and writes an audit row.
4. **RBAC is enforced on the server, on every endpoint.** The UI hiding
   buttons is cosmetic only. Each route declares its allowed roles and
   returns `403` otherwise; comment/outcome fields are stripped from DTOs
   for Security before serialization, not merely hidden in the page.
5. **Timezone is explicit, never the host's.** All instants are stored as
   UTC epoch milliseconds. "Today" is computed per request in the configured
   zone (`TZ`, default `Asia/Kolkata`) via `Intl`, so the list rolls over at
   local midnight with no cached day and no dependence on the server OS zone.
6. **Single process, dependency-free Node.** The deployment target is one
   laptop-class server, ≤300 interviews/day, Chrome/Edge only. A single
   Node process with a JSON-file store and filesystem uploads removes all
   native-build and operational risk (see §3 for the trade-off and the
   documented upgrade path).
7. **Append-only audit.** Every mutation (status change, verification,
   flag, acknowledgement, comment, correction, alert claim, CSV import)
   writes an `AuditLog` row in the same critical section as the change.
   Comments are never edited in place (no edit endpoint in MVP).
8. **Privacy by construction for gate images.** Only JPEG/PNG ≤5 MB
   (magic-byte sniffed, not extension-trusted), stored outside the public
   tree, served only through an authenticated HR/Security endpoint with
   `Cache-Control: private, no-store`. Only the last 4 characters of the ID
   number are ever stored; full IDs and image bytes are never logged.

---

## 2. System overview

```text
Browser (public/index.html + app.js + styles.css)
  |  fetch (JSON / multipart) + EventSource (SSE) + 1s local tick
  v
Node HTTP server  src/server.js   (single process, no dependencies)
  |-- auth/session (cookie sid, 30-min idle) -------- src/seed.js (scrypt)
  |-- state machine / RBAC / DTO shaping ------------- src/stateMachine.js
  |-- alert derivation + exactly-once claim ---------- src/alertLogic.js
  |-- timezone + elapsed formatting ------------------ src/time.js
  |-- injectable clock (SystemClock / FakeClock) ----- src/clock.js
  |-- JSON store, atomic persist, optimistic version - src/store.js
  '-- demo seed users + today's interviews ----------- src/seed.js, src/seed-cli.js
        |                                  |
        v                                  v
   data/ims.json (runtime)        data/uploads/<interviewId>/
```

Request flow for a dashboard load: `GET /api/interviews?date=today` →
server sweeps alerts (claims any newly overrun interview, emits SSE
`interview.alert_fired`) → DTOs are role-shaped (Security gets no comments)
→ response includes `server_now`, `tz`, `alertThresholdMinutes` → client
sets its clock offset, renders the 5-column TODAY table, starts one shared
1-second tick to repaint elapsed timers, and opens `GET /api/events`.

---

## 3. Technology choices

| Layer | Choice | Rationale | Rejected alternative |
|---|---|---|---|
| Runtime | Node.js ≥18, CommonJS (`"type": "commonjs"`), stdlib only (`http`, `fs`, `path`, `crypto`) | Matches the repository's existing `package.json` scripts (`start`/`seed`/`test`); zero install/build risk on Windows; `node:test` and `crypto.scryptSync` are built in | Express/Fastify: adds no needed capability for ~15 routes and would be a new dependency to pin and audit |
| Persistence | Single JSON document (`data/ims.json`) written via tmp-file + atomic rename after every mutation | Data volume is tiny (≤300 interviews/day, one office); synchronous in-process critical sections make check-and-claim and version checks atomic without locks; human-inspectable for a demo | SQLite via a native driver (build toolchain risk on Windows) and Postgres (server/ops overhead). **Upgrade path:** if multi-process deployment or >1 office is required, port `src/store.js` to SQLite/Postgres behind the same interface and add the `(candidate_id, round, scheduled_date)` unique index in the DB (currently enforced in code) |
| Password hashing | `crypto.scryptSync` + `crypto.timingSafeEqual` (stdlib) | bcrypt/argon2 would need native or extra packages; scrypt from stdlib satisfies the "hashed passwords" requirement with no dependency | Plaintext or fast hashes (SHA-256) — explicitly rejected |
| Live updates | Server-Sent Events (`GET /api/events`) + 10 s polling fallback + 60 s offset resync | Updates are strictly server→client; SSE auto-reconnects, traverses proxies simply, and needs no socket library | WebSocket: bidirectional capability is unused; polling alone: wastes requests and complicates the ≤5 s freshness bound |
| Uploads | Hand-rolled multipart parser in `src/server.js` with hard body-size caps read before parsing, extension + magic-byte validation | Avoids a dependency for one endpoint; validation happens before anything touches disk | Trusting `Content-Type`/extension only — rejected as spoofable |
| Frontend | Plain HTML/CSS/JS (`public/index.html`, `public/app.js`, `public/styles.css`), no build step, no framework | One page, a handful of forms; a framework would add a toolchain for no user-visible gain at this size; `getUserMedia` camera capture and file-upload fallback are plain DOM APIs | React/Vue SPA — deferred unless the UI grows beyond the detail-panel pattern |
| Tests | `node:test` + `node:assert/strict`, injected `FakeClock`, temp `DATA_DIR` per run | Stdlib, deterministic time travel, no test-framework dependency; matches `npm test` script already in `package.json` | Real timers/sleeps in tests — flaky and slow; Jest — unnecessary dependency |

---

## 4. File-level plan

The repository scaffold already defines this layout; implementation follows
it exactly (no new top-level directories without updating this plan).

| File | Responsibility | Key contents / rules |
|---|---|---|
| `package.json` | Scripts and runtime contract | `"start": "node src/server.js"`, `"seed": "node src/seed-cli.js"`, `"test": "node --test test/api.test.js test/domain.test.js"`, engines Node ≥18, zero runtime dependencies |
| `src/clock.js` | Injectable time source (R34) | `SystemClock.now()` → `Date.now()`; `FakeClock` with `set`/`advance` for tests. **All** server timing goes through `clock.now()`; no other module calls `Date.now()` for business logic |
| `src/time.js` | Timezone math + elapsed formatting (pure functions) | `dateInTz(ms,tz)` (en-CA → `YYYY-MM-DD`), `partsInTz`, `tzOffsetMs`, `wallToUtc`, `parseScheduled` (naive datetimes interpreted as wall time in configured TZ, offset/`Z` forms parsed as absolute), `formatElapsed` (`mm:ss` <60 min, else `h:mm:ss`, R25) |
| `src/stateMachine.js` | Domain enums and transition rules (pure) | `STATUS` display texts exactly as spec §3; `TERMINAL` set; `TRANSITIONS` allow-list; `canTransition(from,to)`; `normalizeStatus`/`normalizeOutcome`/`normalizeIdType` accepting enum, snake_case, and display-text inputs (defensive against client variance, still strict on unknown values → `400`/`409`) |
| `src/alertLogic.js` | Pure alert derivation (R28/R32/R33) | `alertState(interview, nowMs, thresholdMin, redMultiplier=2, waitingMin=20)` → `{overrun, red, waitingTooLong}`. Overrun is **strictly greater** than the threshold (at exactly 15:00 nothing fires); red at `>2×`; waiting alert from `appeared_at` |
| `src/store.js` | Persistence + atomicity | Loads `ims.json` (missing file → empty store; corrupt file → start empty rather than crash-loop, limitation documented in README), `persist()` = write `<file>.tmp` then `renameSync`; monotonic `nextId()` across all collections; synchronous mutations so multi-step check-and-set (version check, alert claim, uniqueness) is atomic in-process |
| `src/seed.js` | Passwords, audit/comment helpers, demo data (R3/R16) | `hashPassword`/`verifyPassword` (scrypt, `timingSafeEqual`); `DEMO_USERS` `hr1`/`sec1`/`int1` (passwords documented in README, demo only); `ensureUsers` idempotent; `audit()` and `addComment()` helpers used by every mutation path; `seedDemo(store, clock, tz)` builds the six spec-§9 interviews **relative to `clock.now()`** (one Ongoing started 18 min ago to demo the overrun alert) and is idempotent per `(candidate_id, round, scheduled_date)` |
| `src/seed-cli.js` | `npm run seed` entry point | Opens the store at `DATA_DIR` (default `data/`) and runs `seedDemo` with `SystemClock` |
| `src/server.js` | HTTP server, routing, auth, RBAC, all business endpoints, multipart parsing, image sniffing, DTO shaping, SSE hub, alert sweep, static file serving | See §5 (routes), §6 (RBAC), §7 (alerts), §8 (uploads). `createServer(options)` accepts `{dataDir, clock, tz, alertThresholdMinutes, ...}` so tests inject `FakeClock` + temp dir; `require.main` block loads optional `.env`, binds `PORT` (default 3000). Errors are a single `ApiError(status,msg)` → wire body `{"error":"<message>"}` with 400/401/403/404/409 |
| `public/index.html` | Page skeleton | Login view + app view: summary tiles, search/filter bar, create form (HR), CSV form (HR, COULD), TODAY table with exactly the five headers `ID \| Candidate Name \| Interviewer Name \| Status \| Comments`, empty-state div, detail-panel `<aside>`, toast container (`aria-live=polite`) |
| `public/app.js` | All client behaviour | API wrapper (credentials same-origin, CSRF header on mutations, offset resync from every `server_now`); single shared 1 s tick (`updateTimers`) repainting every Ongoing badge from timestamps — hidden tabs skip rendering and recompute on `visibilitychange` (R25b); SSE subscription with debounced refetch + 10 s polling fallback + 60 s resync (R10); status badges (text + icon + colour, timer inside badge, scheduled time as caption under candidate name per the §4.2 deviation note, no extra columns); overrun toast deduped in `sessionStorage` by `(id, started_at, alert_fired_at)` key and HR-only (R29); detail panel forms (verify incl. `getUserMedia` camera capture with file-upload fallback R19, flag, start, complete, comment, ack, cancel/no-show, HR correction, audit display); HTML-escaping helper applied to all server-supplied strings before `innerHTML` |
| `public/styles.css` | Presentation | Status badge colours (always paired with text/icon — colour is never the only signal), amber overrun row, red 2× row, flagged marker, tiles, toasts, detail panel; contrast target WCAG AA |
| `test/domain.test.js` | Pure-logic tests (no server) | `formatElapsed` boundaries; TZ date conversion and naive-datetime parsing (AC8); `alertState` strict-greater and 2× red rules (AC4); state-machine allow-list and normalisation (AC6 partially) |
| `test/api.test.js` | End-to-end API tests mapped to AC1–AC10 | Boots `createServer` on an ephemeral port with `FakeClock` + temp `DATA_DIR`; login helper per role; covers column/DTO shape (AC1), verification gating (AC2), timer fields (AC3), overrun claim + ack (AC4), Rejected-requires-comment (AC5), illegal transitions → 409 (AC6), Security 403 + comment stripping (AC7), today filtering (AC8), SSE event emission on mutation (AC9, API-level), upload rejection + unauthenticated image 401 (AC10) |
| `data/` (runtime, not source) | Live store + uploads | `ims.json`, `uploads/<interviewId>/photo.<ext>`, `id-doc.<ext>`. Created by the server; must be excluded from VCS/commits with real candidate data; retention purge (default 30 days) is COULD |
| `README.md` | Operator/developer contract | One command each to install/seed/run/test; demo credentials; config env table; assumptions and defaulted open questions (Q1–Q12); known limitations (single-process JSON store, manual multipart parser, no retention purge in MVP) |

### Configuration (environment, all with spec defaults)

| Variable | Default | Drives |
|---|---|---|
| `PORT` | `3000` | Listen port |
| `TZ` | `Asia/Kolkata` | "Today" resolution and naive-datetime parsing |
| `ALERT_THRESHOLD_MINUTES` | `15` | Overrun threshold (set to `1` for demos/tests) |
| `ALERT_RED_MULTIPLIER` | `2` | Second-level (red) alert at 2× threshold (R32, COULD) |
| `WAITING_ALERT_MINUTES` | `20` | Appeared-too-long alert (R33, COULD) |
| `SESSION_IDLE_MINUTES` | `30` | Session idle expiry, touched on each authenticated request (R1) |
| `SECURITY_CAN_SEE_COMMENTS` | `false` | Whether Security DTOs include comments (spec assumption, configurable) |
| `UPLOAD_MAX_MB` | `5` | Per-image size cap (R22) |
| `DATA_DIR` | `<repo>/data` | Store + uploads location (tests use a temp dir) |
| `NODE_ENV` | — | `production` adds `Secure` to the session cookie |

---

## 5. Data model

Stored as UTC epoch-ms numbers in the JSON document; serialized to ISO-8601
UTC strings in DTOs. `scheduled_date` is a derived `YYYY-MM-DD` string in the
configured TZ, recomputed on create/edit and used for the today filter and
the uniqueness rule.

| Entity | Fields |
|---|---|
| `User` | `id, username (unique), display_name, password_hash (scrypt), role ∈ {HR, SECURITY, INTERVIEWER}, created_at` |
| `Interview` | `id, candidate_id, candidate_name, interviewer_name, interviewer_user_id?` (nullable; Interviewer-role ownership also matched by display name), `round (≥1), scheduled_start, scheduled_date, status, outcome?` (mirror of Rejected/Move to Next Round for reporting), `started_at?, ended_at?, appeared_at?, verified_by?, verified_at?, id_type?, id_last4?, photo_path?, id_doc_path?, flagged, flag_reason?, flagged_by?, flagged_at?, alert_fired_at?, alert_ack_by?, alert_ack_at?, version (optimistic-lock counter, starts 1), created_at, updated_at` |
| `Comment` | `id, interview_id, author_id, author_name (denormalised snapshot), text, created_at` — append-only, no edit/delete endpoint |
| `AuditLog` | `id, interview_id, actor_id, actor_role, action, from_status?, to_status?, reason?, created_at` — `action ∈ {CREATED, EDITED, VERIFIED, FLAGGED, STARTED, COMPLETED, NO_SHOW, CANCELLED, COMMENT, ACK_ALERT, ALERT_FIRED, CORRECTED}` |
| `Session` | `id (random sid), user_id, csrf token, created_at, expires_at (idle-refreshed)` |

Constraints enforced in code (single-process store): unique
`(candidate_id, round, scheduled_date)` → `400` on duplicate create/import
row; `id_last4` length ≤4 and required at verification; Rejected completion
requires a non-empty comment → `400 {"error":"comment is required when rejecting"}`;
flag/cancel/no-show/correction require a reason → `400`.

Status lifecycle (display text is the stored value):

```text
Interview Pending ──verify (Security)──> Appeared for Interview ──start (HR/Interviewer)──> Ongoing
      │                                        │                                              │
      ├── no-show / cancel (HR, reason)        └── cancel (HR, reason)                        ├──> Rejected (comment REQUIRED)
      v                                                                                        └──> Move to Next Round
  No Show / Cancelled (terminal)                                                          (outcome set, ended_at set)
Any status ──correct (HR only, mandatory reason, audited)──> any other status   [escape hatch]
```

Legal non-correction transitions (all others → `409`, status unchanged):

| From | To | Who | Required |
|---|---|---|---|
| Interview Pending | Appeared for Interview | Security | photo + ID image + ID type + last-4 + both match confirmations (R19/R20) |
| Interview Pending | No Show, Cancelled | HR | reason |
| Appeared for Interview | Ongoing | HR, assigned Interviewer | sets `started_at` from server clock |
| Appeared for Interview | Cancelled | HR | reason |
| Ongoing | Rejected | HR, assigned Interviewer | sets `ended_at`; comment **required** |
| Ongoing | Move to Next Round | HR, assigned Interviewer | sets `ended_at`; comment optional |

---

## 6. API contract and access control

All endpoints require an authenticated session except login/health.
Error body is always `{"error":"<message>"}`; codes: `400` validation,
`401` not logged in / bad credentials, `403` wrong role or not own interview,
`404` unknown id/route, `409` illegal transition or version conflict.

| Method & path | Roles | Purpose / key rules |
|---|---|---|
| `POST /api/auth/login` | public | Verify scrypt hash; rotate any pre-existing session (fixation defence); set `HttpOnly; SameSite=Lax` cookie; return user + CSRF token + `server_now` |
| `POST /api/auth/logout` | all | Destroy session |
| `GET /api/auth/me`, `GET /api/auth/csrf` | all | Current user / CSRF token (client bootstrap + offset seeding) |
| `GET /api/health` | public | `{ok, server_now, tz}` liveness |
| `GET /api/interviews?date=today` | all | TODAY list (date defaults to today in TZ; explicit `YYYY-MM-DD` allowed for tests). Sweeps alerts first. Includes `server_now`, `tz`, `alertThresholdMinutes`. Security DTOs omit comments; Interviewer sees only own rows. Sorted by `scheduled_start` asc (R9) |
| `POST /api/interviews` | HR | Create (fields per R15); duplicate `(candidate_id, round, date)` → `400` |
| `POST /api/interviews/import` | HR | CSV bulk import (R18, COULD): row-level errors returned, valid rows created + audited |
| `GET /api/interviews/:id` | all (own-only for Interviewer) | Detail DTO + comments + audit (audit hidden from Security; comments role-shaped) |
| `PATCH /api/interviews/:id` | HR | Edit schedule fields, only while `Interview Pending` (else `409`); version-checked |
| `POST /api/interviews/:id/verify` | Security | Multipart gate verification (R19/R20); Pending → Appeared only |
| `POST /api/interviews/:id/flag` | Security | Flag mismatch with reason; status stays Pending, `flagged` marker set (R21, SHOULD) |
| `POST /api/interviews/:id/start` | HR, assigned Interviewer | Appeared → Ongoing; stamps `started_at` |
| `POST /api/interviews/:id/complete` | HR, assigned Interviewer | `{outcome, comment}`; Ongoing → Rejected / Move to Next Round |
| `POST /api/interviews/:id/no-show`, `/cancel` | HR | With mandatory reason (reason stored as comment + audit) |
| `POST /api/interviews/:id/comments` | HR, Interviewer (own); Security only if `SECURITY_CAN_SEE_COMMENTS` | Append-only comment (R27) |
| `POST /api/interviews/:id/ack-alert` | HR | Records `alert_ack_by/at`; idempotent; audited (R30, SHOULD) |
| `POST /api/interviews/:id/correct` | HR | `{status, reason}` — any→any correction, reason mandatory, audited, timestamps (`started_at`/`ended_at`/`appeared_at`) backfilled only if absent |
| `GET /api/interviews/:id/images/photo`, `.../images/id-doc` | HR, Security | Auth-gated image serving, `private, no-store`, content type from sniffed bytes (R22); Interviewer gets `403` |
| `GET /api/events` | all | SSE stream: `connected` (with `server_now`, `tz`), `interview.upserted`, `interview.alert_fired`, `interview.flagged`, `interview.alert_acked`; 15 s heartbeat comments keep proxies open |

RBAC matrix (server-enforced, R2): **HR** — everything except verify/flag.
**Security** — list/detail (comments stripped), verify, flag, view images.
**Interviewer** — list/detail/start/complete/comment for own interviews only
(match on `interviewer_user_id`, falling back to display-name match because
interviewers are also entered as free-text names).

Concurrency (spec §8): mutating endpoints accept an optional `version`;
mismatch → `409 "version conflict…"`. In the single-process store the
check-and-mutate runs inside one synchronous critical section, so two
simultaneous actors cannot both win. CSRF: mutations require the session
CSRF token header and a same-host `Origin` when present.

---

## 7. Hard problems — algorithms

### 7.1 Live elapsed timers (R25/R25a/R25b/R25c)

- The server stamps `started_at` once, at Start. Elapsed is always
  `now - started_at` recomputed from timestamps — never accumulated by
  counting ticks — so reloads, second browsers, and hidden tabs converge to
  the same value within the ≤2 s tolerance.
- The client measures `offset = Date.parse(server_now) - Date.now()` on
  **every** API response (and on SSE connect), re-syncing at least every
  60 s. A user clock skewed by hours therefore cannot skew the timer (AC3).
- Exactly **one** `setInterval(1000)` drives all rows (not one per row).
  Each tick repaints badge text/classes from the cached DTO timestamps. When
  `document.hidden`, rendering is skipped entirely; on `visibilitychange`
  to visible the client immediately refreshes and repaints — no drift
  accumulates because values are recomputed, not incremented (AC3b).
- On completion the client freezes the duration from `ended_at - started_at`
  (also returned as `elapsed_seconds` in the DTO) and renders e.g.
  `Rejected · 42:10` (R25c). Format: `mm:ss` under 60 minutes, `h:mm:ss`
  after — one pure implementation kept in sync between `src/time.js`
  (server/tests) and `public/app.js` (browser).
- Badge styling is derived from the same elapsed value each tick: normal,
  amber `⚠ Overrun` past threshold, red at 2× (R25d/R32).

### 7.2 "Today" in the configured timezone (R4/R9, AC8)

- `scheduled_date = dateInTz(scheduled_start, TZ)` is computed at
  create/edit/import and stored. The TODAY filter compares it against
  `dateInTz(clock.now(), TZ)` **per request** — nothing caches "today", so
  the 00:00 local rollover needs no job and no client cooperation.
- `Intl.DateTimeFormat` (en-CA for `YYYY-MM-DD`, `hourCycle: 'h23'` for
  parts) does all zone math — no timezone database dependency, and DST/offset
  edges follow the platform ICU. Naive input datetimes (`2026-06-15T10:00`)
  are interpreted as wall time in the configured zone via a
  guess-and-correct offset computation (`wallToUtc`), never as host-local
  time (covered by a domain test).

### 7.3 Overrun alerts — exactly once, restart-safe (R28–R34, AC4)

- **Derivation:** `alertState` is pure: Ongoing ∧ `now - started_at >
  thresholdMs` ⇒ overrun (strictly greater; exactly 15:00 is not an alert);
  `> thresholdMs × redMultiplier` ⇒ red level. Leaving Ongoing clears both
  automatically because derivation requires `status === Ongoing` (R31).
- **Claim:** a server-side *sweep* runs at the top of list/detail reads
  (and is implicitly triggered by every client's normal traffic — no cron,
  no in-memory timers, nothing to lose on restart). The first sweep that
  observes an unclaimed (`alert_fired_at == null`) overrun stamps
  `alert_fired_at`, writes an `ALERT_FIRED` audit row, persists, and
  publishes one SSE `interview.alert_fired` event. Because the sweep runs
  inside the store's synchronous critical section, two racing readers
  cannot double-claim.
- **Toast dedupe (defence in depth):** the DTO returned by the claiming
  sweep carries `alert_just_fired=true`; the HR client shows a toast only
  for that flag (or the SSE event) and additionally dedupes in
  `sessionStorage` under key `ims-toast:{id}:{started_at}:{alert_fired_at}`,
  so a reload re-rendering the highlighted row does not re-toast (AC4).
  Acknowledge (`alert_ack_by/at`) suppresses future toasts for that
  interview but keeps the row highlight until completion (R30).
- **Testability:** all of the above reads `clock.now()`; tests inject
  `FakeClock` and `advance()` across the threshold deterministically.
  `ALERT_THRESHOLD_MINUTES=1` gives the same behaviour in the live demo.

### 7.4 Live dashboard updates (R10, AC9)

- Every mutation publishes a lightweight SSE event `{type, id, version,
  status, server_now}` after persist. Clients respond to any
  `interview.*` event with a 250 ms-debounced refetch of the today list
  (and of the open detail panel, unless the user is mid-typing in it) —
  SSE carries hints, the REST list remains the source of truth, so a missed
  event self-heals on the next event or the 60 s resync.
- If `EventSource` errors (proxy drop, server restart), the client falls
  back to polling every 10 s — still inside the 5 s…10 s budget only via
  SSE normally; polling is the documented acceptable fallback per R10.
  Dead SSE clients are removed on `close`; write failures are swallowed.

### 7.5 Gate verification and uploads (R19–R23, AC2/AC10)

- Client form is fully gated: photo (camera capture via `getUserMedia`
  → canvas → JPEG blob, or file input fallback — camera needs HTTPS or
  localhost, noted in README), ID-document file, ID type select (the five
  spec values), last-4 input (maxlength 4), and both match checkboxes;
  Confirm stays disabled until all are satisfied (R20). The server
  re-validates everything independently — the client gate is UX only.
- Server: body-size cap enforced while reading (before parse); files
  validated by size **and** magic bytes (JPEG `FFD8FF`, PNG `89504E47`),
  extension only as a secondary check; any failure → `400`, status
  unchanged, nothing written to disk. Only then are files written to
  `data/uploads/<interviewId>/photo.<ext>` / `id-doc.<ext>` (extension from
  sniffed type), verification fields stamped, status → Appeared, audit row
  written, SSE published — all-or-nothing within the request.
- No automated matching anywhere: a human Security user makes both
  comparisons (R23, explicit non-goal). No full ID number is accepted
  (last-4 >4 chars → `400`) or stored.

---

## 8. Security and privacy notes

- Passwords: scrypt with per-user random salt, constant-time verify; demo
  credentials exist only for seeded demo users and are documented as such.
- Sessions: server-side store, random 24-byte sid, `HttpOnly`,
  `SameSite=Lax`, `Secure` under `NODE_ENV=production`, idle expiry
  30 min refreshed per request, sid rotation on login, logout invalidates.
- CSRF: per-session token required on mutations (`X-CSRF-Token`) plus
  same-host Origin check on non-GET requests.
- Injection/XSS: no SQL anywhere (JSON store); all user strings escaped on
  render in `app.js`; JSON responses use `application/json`; static server
  sends `X-Content-Type-Options: nosniff` and refuses `..` traversal.
- Images/PII: authenticated HR/Security fetch only, `Cache-Control: private,
  no-store`, `Referrer-Policy: no-referrer`; never log image bytes or ID
  numbers; request logging stays at method/path/status level. Retention
  purge after 30 days is COULD (would be a daily sweep in `src/server.js`
  deleting `uploads/` files older than the cutoff and clearing paths).
- Auditability: every mutation path in `server.js` funnels through one
  `mutation()` helper (apply change → bump `version`/`updated_at` → audit →
  persist → publish), which is the single place to verify R35 coverage.

---

## 9. Implementation plan (build order)

Each step ends with its tests green before the next begins; steps 1–4 are
the serial spine, the rest can interleave.

1. **Skeleton + pure domain core.** `package.json` scripts; `src/clock.js`,
   `src/time.js`, `src/stateMachine.js`, `src/alertLogic.js` exactly as
   §4. *Exit:* `test/domain.test.js` green (elapsed format, TZ today
   boundary, naive-datetime parsing, strict-greater alert rules, transition
   allow-list). No server, no I/O.
2. **Store + seed.** `src/store.js` (atomic persist, id allocation),
   `src/seed.js` (scrypt helpers, demo users, idempotent relative-time
   seed), `src/seed-cli.js`. *Exit:* `npm run seed` twice is a no-op the
   second time; store reload round-trips.
3. **Server spine: auth, RBAC, CRUD, transitions.** `createServer(options)`
   with injectable clock/dataDir; session login/logout/me; role guard
   helper; interview create/list/detail/edit; start/complete/comments/
   no-show/cancel/correct through the single `mutation()` funnel with
   version checks and audit writes; custom `ApiError` → `{error}` mapping.
   *Exit:* API tests for AC1, AC5, AC6, AC7 (list/detail/start/complete)
   green with `FakeClock`.
4. **Gate verification + uploads.** Multipart parser with streamed size
   caps, magic-byte sniffing, verify/flag endpoints, authenticated image
   serving. *Exit:* AC2 + AC10 green (missing field → 400 unchanged;
   8 MB / `.exe` → 400; unauthenticated image → 401; Security image → 200).
5. **Alerts + live updates.** `sweepAlerts` claim integrated into
   list/detail reads; `alert_just_fired` DTO flag; ack endpoint; SSE hub
   (`/api/events` + publish on mutation). *Exit:* AC4 + AC9 (API-level)
   green: crossing threshold claims once, reload does not re-claim,
   completion clears highlight state in DTOs, mutation emits SSE upsert.
6. **Frontend.** `index.html` skeleton (login/app views, 5-column table,
   tiles, filters, forms, detail panel, toasts); `app.js` in slices:
   (a) login + list render + empty state + badges/captions;
   (b) clock-offset + single-tick timers + visibility resync;
   (c) SSE/polling live refresh + toast dedupe + ack;
   (d) detail-panel actions incl. camera capture and verification gating;
   (e) create/CSV forms, tiles-as-filters, search (R11/R12 SHOULD);
   `styles.css` (badge/row/toast states, AA contrast, keyboard-operable
   rows). *Exit:* manual pass of AC1/AC3/AC4/AC9 in two browsers, one with
   a deliberately skewed OS clock; tab-hide/show shows correct timers.
7. **CSV import (COULD, R18).** Parser tolerant of header/no-header and
   quoted fields; per-row error list; created rows audited/published.
   *Exit:* API test with mixed valid/invalid rows.
8. **Hardening + docs.** Origin/CSRF checks verified; README (runbook,
   demo credentials, env table, assumptions Q1–Q12 defaults, known
   limitations); 5-minute demo script using seed data +
   `ALERT_THRESHOLD_MINUTES=1`; confirm no secrets/PII in repo or logs.
   *Exit:* fresh-clone `npm install`-free flow: `npm run seed && npm start`
   serves a working demo; `npm test` fully green.

**MVP cut order if time runs short** (spec §13): cut CSV import first,
then Interviewer-role niceties, flagging, red 2× level, filters/tiles,
retention purge. Never cut: server-side RBAC, state-machine 409s,
server-clock timers, exactly-once alert claim, audit writes.

---

## 10. Testing strategy mapped to acceptance criteria

| AC | Where | Technique |
|---|---|---|
| AC1 — 5 columns, row shape | API DTO test + manual UI check | List response fields/order; rendered `<th>` texts |
| AC2 — verification gating | `api.test.js` | Multipart posts missing each required part → 400 + status unchanged; complete → Appeared + `verified_by` + one audit row |
| AC3/AC3b — timers | domain test (format) + API (fields) + manual two-browser/clock-skew pass | `FakeClock.advance`; UI tick behaviour is manual (Playwright smoke only if time allows) |
| AC4 — overrun once | domain (`alertState` strictness) + API (claim/ack/clear) | Advance FakeClock to 15:00 (no fire), 15:00+1ms (fire once), re-read (no re-fire), complete (clears) |
| AC5 — Rejected needs comment | `api.test.js` | Empty comment → exact 400 body; with comment → `ended_at` set |
| AC6 — illegal transitions | domain + API | Pending→start 409; Rejected→verify 409; status unchanged |
| AC7 — RBAC + comment stripping | `api.test.js` | Security start/complete → 403; list/detail payloads contain no comment text |
| AC8 — today rollover | domain + API | TZ boundary instants; list contains only today's date at 00:00 IST edge |
| AC9 — live update ≤5 s | API (SSE frame received after mutation) + manual two-browser check | Subscribe to `/api/events`, mutate, assert event payload |
| AC10 — upload limits | `api.test.js` | Oversize/wrong-magic uploads → 400; image GET without cookie → 401 |

Definition of Done (spec §12): every MUST has ≥1 automated test at API or
domain level; AC1–AC10 pass as above; README documents install/seed/run/test,
assumptions, limitations, and defaulted open questions.

---

## 11. Constraints

**Hard constraints (from the problem statement):**

1. Exactly five table columns (`ID, Candidate Name, Interviewer Name,
   Status, Comments`) — scheduled time appears only as a caption under the
   candidate name and row actions only in the detail panel (the spec's
   recorded deviation); no extra columns may be added.
2. Status set is closed: the seven display texts in §5 (5 MUST + No Show +
   Cancelled SHOULD). Colour is never the sole signal (text + icon required).
3. All non-allow-listed transitions are errors (`409`); HR correction with
   mandatory reason is the only bypass, and it is always audited.
4. Rejected requires a comment; exceeding 15 min (configurable) while
   Ongoing must highlight + toast exactly once for HR; timers must be
   server-clock based, ≤2 s accurate, and identical across reloads/clients.
5. Gate verification is human-only (no face/ID AI — explicit non-goal);
   images JPEG/PNG ≤5 MB, authenticated access only; store last-4 of the ID
   only, never the full number.
6. Server-side RBAC on every endpoint (`403`); Security must not receive
   comments/outcome details (configurable flag); sessions expire after
   30 min idle; passwords hashed.
7. "Today" is defined in the configured timezone (default `Asia/Kolkata`),
   single office, single timezone, English UI, Chrome/Edge current versions.
8. Dashboard updates without manual refresh within 5 s (SSE primary,
   10 s polling fallback); first load <2 s and updates <1 s at ≤300 rows.

**Scope constraints (non-goals):** no face/ID matching AI, no candidate
portal, no email/SMS/chat notifications, no calendar/HRMS/payroll
integration, no resume/offer management, no mobile app, no walk-ins,
no SSO (local accounts), no Upcoming/History sections in MVP (COULD).

**Assumed defaults where the owner has not answered (spec §11):** 15 min
counts from `started_at`; HR performs start/complete (Interviewer SHOULD
role also allowed); interviews enter via manual-create + seed (CSV COULD);
overrun notification goes to HR dashboard users only; retention 30 days.

**Architectural constraints accepted by this design:** single-process
deployment (the JSON store's atomicity argument depends on it — scaling to
multiple processes requires the §3 store upgrade); camera capture requires
HTTPS or localhost; audit/comments are append-only within the store file
(no separate log pipeline); file uploads live on local disk under
`DATA_DIR`.

---

## 12. Riskiest part

The load-bearing risk is the **exactly-once overrun alert combined with
server-clock timers across reloads, hidden tabs, multiple simultaneous
clients, and skewed browser clocks** (§7.1 + §7.3). Getting any one of the
three mechanisms wrong — timestamp-derived elapsed instead of tick-counted
time, the persisted `alert_fired_at` claim instead of an in-memory timer,
and client-side `sessionStorage` toast dedupe keyed on
`(id, started_at, alert_fired_at)` — produces user-visible failures that
are intermittent by nature (duplicate alerts, frozen timers, alerts lost on
restart) and therefore hard to catch without the `FakeClock`-driven tests
specified in §10. Secondary risks, in order: timezone edge cases at local
midnight during "today" filtering (mitigated by per-request `Intl`
computation and boundary tests), the hand-rolled multipart parser
(mitigated by hard size caps and magic-byte validation before any disk
write), and JSON-store corruption under abrupt termination (mitigated by
tmp-write + atomic rename; residual risk documented in the README).
