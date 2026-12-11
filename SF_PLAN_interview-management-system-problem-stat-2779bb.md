# Interview Management System — Technical Design Plan

Version: 1.1 (Architect revision — 30-minute interview slot)
Supersedes: v1.0
Source: enriched problem statement v1.0 + Business Analyst requirements v1.0
Reviewer change applied in this revision: **"Make interview time slot to 30 minutes."**
Priority legend: **MUST** = MVP-blocking, **SHOULD** = build unless explicitly cut, **COULD** = only after all MUST/SHOULD pass.

This document is the implementation contract for the factory. It fixes the
component/file layout, technology choices, data model, API surface, key
algorithms (server-clock timers, derived overrun alerts, timezone "today",
30-minute slot handling), and the build order. Anything not listed here as
in-scope is a non-goal.

---

## 0. Revision delta — the 30-minute slot (v1.0 → v1.1)

The reviewer asked to make the interview time slot 30 minutes. This revision
applies that as a single, aligned decision rather than a display-only tweak:

**Decision (interpretation, recorded explicitly):** the standard booked slot
is **30 minutes**, and the overrun alert fires when an ongoing interview has
run **longer than its 30-minute slot**. The two numbers are aligned by
default because v1.0's pairing (a 30-minute class of interview with a
15-minute alert) would fire the amber overrun state halfway through every
normal interview, training HR to ignore it. The threshold remains
configurable for demos/tests (see §4 config), but the shipped default is
30/30, not 30/15.

| Aspect | v1.0 (superseded) | v1.1 (this plan) |
|---|---|---|
| Booked slot length | Not modelled; only `scheduled_start` existed | Every interview has `slot_minutes = 30` (server-assigned) and a derived `scheduled_end = scheduled_start + 30 min` |
| Overrun threshold default | 15 min elapsed → amber | **30 min elapsed** (one full slot) → amber; still strictly-greater, still configurable via `ALERT_THRESHOLD_MINUTES` |
| Second-level (red) alert | At 2×15 = 30 min | At 2×30 = **60 min** (two full slots), same `ALERT_RED_MULTIPLIER=2` formula, COULD priority unchanged |
| Seed/demo overrun example | CAN-1003 started 18 min ago (past the old threshold) | CAN-1003 started **35 min ago** (past the new 30-min threshold), so the demo still shows amber + toast on first load; CAN-1004 (5 min ago) stays normal |
| Create/edit/import UI | Start time only | Fixed "30-minute slot" label with a live end-time preview (`10:00–10:30`); no per-interview duration picker in MVP |
| Client/server fallbacks | Hardcoded fallback threshold 15 | Fallback slot/threshold **30**; server returns the effective values and the client must not hardcode 15 anywhere |
| Tests (AC4) | 15:00 no alert / 15:00+ε alert / red at 30 min | **30:00 no alert / 30:00+ε alert / red at 60 min**, plus new slot tests (end-time derivation, slot validation, legacy backfill) |

**Deliberately unchanged:**

- Overrun is still measured from the actual start (`started_at`, server
  clock), per the original R28 semantics and the §11/Q1 default. The slot's
  wall-clock end (`scheduled_end`) is the *planned* end used for display and
  scheduling; if an interview starts 10 minutes late, its alert fires
  30 minutes after it actually started. If the owner instead meant
  "alert at wall-clock slot end regardless of start time", that is a
  one-line change to `alertState`'s input (see §12) — flagged for
  confirmation, not silently assumed away.
- The "waiting too long" alert (`WAITING_ALERT_MINUTES=20`, Appeared →
  not started, R33/COULD) is unchanged: it measures gate waiting time, not
  interview duration, so the slot change does not apply to it.
- Everything else from v1.0 — state machine, RBAC, SSE live updates,
  server-clock timers, audit, gate verification — is unchanged.

---

## 1. Design principles (load-bearing decisions)

1. **Server clock is the single source of truth.** The server stamps every
   transition (`started_at`, `ended_at`, `verified_at`, `alert_fired_at`,
   audit timestamps) from an injectable clock. The browser never trusts its
   own clock for elapsed time: every list/detail/auth response carries
   `server_now`, and the client computes `offset = server_now - browser_now`
   once per response and renders `serverNow() = Date.now() + offset`.
2. **The slot is 30 minutes, end to end.** `INTERVIEW_SLOT_MINUTES`
   (default **30**) is the standard booked duration. Every interview
   persists `slot_minutes` (snapshotted from config at creation) and a
   derived `scheduled_end = scheduled_start + slot_minutes`. The create/
   edit/import paths all assign it server-side; clients cannot set a
   different value in the MVP (a supplied value other than the configured
   slot is a `400`). The slot is displayed as a range caption
   (`10:00–10:30`) under the candidate name and as an end-time preview in
   the scheduling forms — within the existing 5-column deviation, no new
   table column.
3. **Alerts are derived, not scheduled in memory.** Overrun state is a pure
   function of `(status, started_at, now, effectiveThreshold)` where the
   effective threshold defaults to the interview's slot (30 min). A
   persisted `alert_fired_at` claim makes the HR toast fire exactly once
   per interview and survive page reloads and server restarts. No
   `setInterval` on the server decides alerting; a lazy "sweep" on read
   claims newly-crossed alerts (see §7).
4. **One status column, one state machine.** Display requirements ask for a
   single Status column mixing progress (Pending / Appeared / Ongoing) and
   outcome (Rejected / Move to Next Round). The store keeps one `status`
   string (the exact display text) plus an internal `outcome` mirror for
   future reporting. Every transition is validated server-side against an
   explicit allow-list; anything else is `409`. HR "correction" is the only
   escape hatch and always requires a reason and writes an audit row.
5. **RBAC is enforced on the server, on every endpoint.** The UI hiding
   buttons is cosmetic only. Each route declares its allowed roles and
   returns `403` otherwise; comment/outcome fields are stripped from DTOs
   for Security before serialization, not merely hidden in the page.
6. **Timezone is explicit, never the host's.** All instants are stored as
   UTC epoch milliseconds. "Today" is computed per request in the configured
   zone (`TZ`, default `Asia/Kolkata`) via `Intl`, so the list rolls over at
   local midnight with no cached day and no dependence on the server OS zone.
   Slot end times are computed in epoch-ms (`start + 30×60000`), so they are
   correct across DST/offset edges by construction.
7. **Single process, dependency-free Node.** The deployment target is one
   laptop-class server, ≤300 interviews/day, Chrome/Edge only. A single
   Node process with a JSON-file store and filesystem uploads removes all
   native-build and operational risk (see §3 for the trade-off and the
   documented upgrade path).
8. **Append-only audit.** Every mutation (status change, verification,
   flag, acknowledgement, comment, correction, alert claim, CSV import)
   writes an `AuditLog` row in the same critical section as the change.
   Comments are never edited in place (no edit endpoint in MVP).
9. **Privacy by construction for gate images.** Only JPEG/PNG ≤5 MB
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
  |-- timezone + elapsed + slot-end math ------------- src/time.js
  |-- injectable clock (SystemClock / FakeClock) ----- src/clock.js
  |-- JSON store, atomic persist, optimistic version - src/store.js
  '-- demo seed users + today's interviews ----------- src/seed.js, src/seed-cli.js
        |                                  |
        v                                  v
   data/ims.json (runtime)        data/uploads/<interviewId>/
```

Request flow for a dashboard load: `GET /api/interviews?date=today` →
server sweeps alerts (claims any interview that has overrun its 30-minute
slot, emits SSE `interview.alert_fired`) → DTOs are role-shaped (Security
gets no comments; every row carries `slot_minutes`, `scheduled_end`, and its
effective `alert_threshold_minutes`) → response includes `server_now`, `tz`,
`slotMinutes`, `alertThresholdMinutes` → client sets its clock offset,
renders the 5-column TODAY table (slot range as caption under the candidate
name), starts one shared 1-second tick to repaint elapsed timers, colours
rows amber past 30 min and red past 60 min, and opens `GET /api/events`.

---

## 3. Technology choices

| Layer | Choice | Rationale | Rejected alternative |
|---|---|---|---|
| Runtime | Node.js ≥18, CommonJS (`"type": "commonjs"`), stdlib only (`http`, `fs`, `path`, `crypto`) | Matches the repository's existing `package.json` scripts (`start`/`seed`/`test`); zero install/build risk on Windows; `node:test` and `crypto.scryptSync` are built in | Express/Fastify: adds no needed capability for the route count and would be a new dependency to pin and audit |
| Persistence | Single JSON document (`data/ims.json`) written via tmp-file + atomic rename after every mutation | Data volume is tiny (≤300 interviews/day, one office); synchronous in-process critical sections make check-and-claim and version checks atomic without locks; human-inspectable for a demo | SQLite via a native driver (build toolchain risk on Windows) and Postgres (server/ops overhead). **Upgrade path:** if multi-process deployment or >1 office is required, port `src/store.js` to SQLite/Postgres behind the same interface and add the `(candidate_id, round, scheduled_date)` unique index in the DB (currently enforced in code). The 30-min slot fields port trivially (`slot_minutes INT`, `scheduled_end TIMESTAMPTZ` generated column) |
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
| `src/time.js` | Timezone math + elapsed/slot formatting (pure functions) | `dateInTz(ms,tz)` (en-CA → `YYYY-MM-DD`), `partsInTz`, `tzOffsetMs`, `wallToUtc`, `parseScheduled` (naive datetimes interpreted as wall time in configured TZ, offset/`Z` forms parsed as absolute), `formatElapsed` (`mm:ss` <60 min, else `h:mm:ss`, R25), **`slotEndMs(startMs, slotMinutes)` = `startMs + slotMinutes×60000` (default slot 30 → +1,800,000 ms)** and a slot-range formatter for the `10:00–10:30` caption |
| `src/stateMachine.js` | Domain enums and transition rules (pure) | `STATUS` display texts exactly as spec §3; `TERMINAL` set; `TRANSITIONS` allow-list; `canTransition(from,to)`; `normalizeStatus`/`normalizeOutcome`/`normalizeIdType` accepting enum, snake_case, and display-text inputs (defensive against client variance, still strict on unknown values → `400`/`409`) |
| `src/alertLogic.js` | Pure alert derivation (R28/R32/R33) | `alertState(interview, nowMs, thresholdMinutes, redMultiplier=2, waitingMin=20)` → `{overrun, red, waitingTooLong}`. Overrun is **strictly greater** than the threshold (at exactly **30:00** with the default slot nothing fires; at 30:00+ε it does); red at `>2×` (60:00 default); waiting alert from `appeared_at`. Also exports `effectiveThresholdMinutes(interview, configuredOverride)` implementing §7.3's resolution order (explicit override → interview `slot_minutes` → 30) |
| `src/store.js` | Persistence + atomicity | Loads `ims.json` (missing file → empty store; corrupt file → start empty rather than crash-loop, limitation documented in README), `persist()` = write `<file>.tmp` then `renameSync`; monotonic `nextId()` across all collections; synchronous mutations so multi-step check-and-set (version check, alert claim, uniqueness) is atomic in-process. **v1.1 migration:** on load, backfill legacy interviews missing `slot_minutes` with the configured slot (30) and recompute `scheduled_end`, so pre-revision data files behave under the new rule without a reseed |
| `src/seed.js` | Passwords, audit/comment helpers, demo data (R3/R16) | `hashPassword`/`verifyPassword` (scrypt, `timingSafeEqual`); `DEMO_USERS` `hr1`/`sec1`/`int1` (passwords documented in README, demo only); `ensureUsers` idempotent; `audit()` and `addComment()` helpers used by every mutation path; `seedDemo(store, clock, tz, slotMinutes=30)` builds the six spec-§9 interviews **relative to `clock.now()`**, each with `slot_minutes=30` and `scheduled_end = scheduled_start + 30 min`, scheduled on 30-minute boundaries (09:00, 09:30, 10:00, 10:30, 11:00, 11:30 local). **CAN-1003 is Ongoing, started 35 min ago** — past its 30-min slot — so the amber overrun + toast demo works on first load under the new default; CAN-1004 started 5 min ago (normal). Idempotent per `(candidate_id, round, scheduled_date)`; note an already-seeded `data/` directory keeps its old `started_at` values (the store backfill still applies the 30-min threshold to them, so CAN-1003 simply stops alerting until it crosses 30 min — operators wanting the canned demo should seed into a fresh `DATA_DIR`) |
| `src/seed-cli.js` | `npm run seed` entry point | Opens the store at `DATA_DIR` (default `data/`) and runs `seedDemo` with `SystemClock` and the configured slot |
| `src/server.js` | HTTP server, routing, auth, RBAC, all business endpoints, multipart parsing, image sniffing, DTO shaping, SSE hub, alert sweep, static file serving | See §5 (routes), §6 (RBAC), §7 (alerts), §8 (uploads). `createServer(options)` accepts `{dataDir, clock, tz, slotMinutes, alertThresholdMinutes, ...}` so tests inject `FakeClock` + temp dir; `slotMinutes` defaults to `INTERVIEW_SLOT_MINUTES` env or **30**, and a non-positive-integer value is a startup error (fail fast, no silent fallback to a wrong slot). `require.main` block loads optional `.env`, binds `PORT` (default 3000). Errors are a single `ApiError(status,msg)` → wire body `{"error":"<message>"}` with 400/401/403/404/409 |
| `public/index.html` | Page skeleton | Login view + app view: summary tiles, search/filter bar, create form (HR) with the fixed 30-minute slot label + end-time preview, CSV form (HR, COULD), TODAY table with exactly the five headers `ID \| Candidate Name \| Interviewer Name \| Status \| Comments`, empty-state div, detail-panel `<aside>`, toast container (`aria-live=polite`) |
| `public/app.js` | All client behaviour | API wrapper (credentials same-origin, CSRF header on mutations, offset resync from every `server_now`); state defaults are **slot 30 / threshold 30** and are overwritten by every server response that carries `slotMinutes`/`alertThresholdMinutes` (never hardcode 15); single shared 1 s tick (`updateTimers`) repainting every Ongoing badge from timestamps using each row's effective threshold (`alert_threshold_minutes` → global → 30) — hidden tabs skip rendering and recompute on `visibilitychange` (R25b); SSE subscription with debounced refetch + 10 s polling fallback + 60 s resync (R10); status badges (text + icon + colour, timer inside badge, scheduled slot range `HH:MM–HH:MM` as caption under candidate name per the §4.2 deviation note, no extra columns); overrun toast deduped in `sessionStorage` by `(id, started_at, alert_fired_at)` key and HR-only (R29); detail panel forms (verify incl. `getUserMedia` camera capture with file-upload fallback R19, flag, start, complete, comment, ack, cancel/no-show, HR correction, audit display); create/edit forms show the 30-min slot and a computed end preview that updates as the start time changes; HTML-escaping helper applied to all server-supplied strings before `innerHTML` |
| `public/styles.css` | Presentation | Status badge colours (always paired with text/icon — colour is never the only signal), amber overrun row (past 30 min), red 2× row (past 60 min), flagged marker, tiles, toasts, detail panel; contrast target WCAG AA |
| `test/domain.test.js` | Pure-logic tests (no server) | `formatElapsed` boundaries; TZ date conversion and naive-datetime parsing (AC8); **`slotEndMs` derivation (start + 30 min, incl. across an offset boundary)**; `alertState` strict-greater at **30:00** and red at **60:00** with threshold 30 (AC4 revised), plus effective-threshold resolution (override wins; else `slot_minutes`; else 30); state-machine allow-list and normalisation (AC6 partially) |
| `test/api.test.js` | End-to-end API tests mapped to AC1–AC10 + slot ACs | Boots `createServer` on an ephemeral port with `FakeClock` + temp `DATA_DIR`; login helper per role; covers column/DTO shape incl. `slot_minutes`/`scheduled_end` (AC1 + slot), verification gating (AC2), timer fields (AC3), overrun claim + ack at 30 min (AC4), Rejected-requires-comment (AC5), illegal transitions → 409 (AC6), Security 403 + comment stripping (AC7), today filtering (AC8), SSE event emission on mutation (AC9, API-level), upload rejection + unauthenticated image 401 (AC10), **create with `slot_minutes: 45` → 400, create without it → slot 30 + end = start+30m, edit of start recomputes end, legacy row without `slot_minutes` loads backfilled to 30** |
| `data/` (runtime, not source) | Live store + uploads | `ims.json`, `uploads/<interviewId>/photo.<ext>`, `id-doc.<ext>`. Created by the server; must be excluded from VCS/commits with real candidate data; retention purge (default 30 days) is COULD |
| `README.md` | Operator/developer contract | One command each to install/seed/run/test; demo credentials; config env table (incl. the 30-min slot vars); assumptions and defaulted open questions (Q1–Q12, with Q1's slot-end variant noted); known limitations (single-process JSON store, manual multipart parser, no retention purge in MVP, slot fixed at 30 min unless env-reconfigured) |

### Configuration (environment, all with spec defaults)

| Variable | Default | Drives |
|---|---|---|
| `PORT` | `3000` | Listen port |
| `TZ` | `Asia/Kolkata` | "Today" resolution and naive-datetime parsing |
| `INTERVIEW_SLOT_MINUTES` | **`30`** | **NEW in v1.1.** Standard booked slot length; snapshotted onto each interview as `slot_minutes` at create/import/seed and used to derive `scheduled_end`. Must be a positive integer (startup fails otherwise). Changing it affects newly created interviews only — existing rows keep their snapshotted slot |
| `ALERT_THRESHOLD_MINUTES` | *(unset)* → **effective default 30** | Overrun threshold. **Unset (the normal deployment): the threshold is each interview's `slot_minutes` — 30 min by default, i.e. one full slot.** Set explicitly only for demos/tests (e.g. `1` to make the overrun fire almost immediately; this overrides the slot for alerting but does not change booked slot lengths or displayed slot ranges) |
| `ALERT_RED_MULTIPLIER` | `2` | Second-level (red) alert at 2× the effective threshold → **60 min** by default (R32, COULD) |
| `WAITING_ALERT_MINUTES` | `20` | Appeared-too-long alert (R33, COULD). Unchanged by the slot revision — it measures gate waiting, not interview duration |
| `SESSION_IDLE_MINUTES` | `30` | Session idle expiry, touched on each authenticated request (R1). Unrelated coincidence: this 30 is minutes of session idle time, not the interview slot |
| `SECURITY_CAN_SEE_COMMENTS` | `false` | Whether Security DTOs include comments (spec assumption, configurable) |
| `UPLOAD_MAX_MB` | `5` | Per-image size cap (R22) |
| `DATA_DIR` | `<repo>/data` | Store + uploads location (tests use a temp dir) |
| `NODE_ENV` | — | `production` adds `Secure` to the session cookie |

---

## 5. Data model

Stored as UTC epoch-ms numbers in the JSON document; serialized to ISO-8601
UTC strings in DTOs. `scheduled_date` is a derived `YYYY-MM-DD` string in the
configured TZ, recomputed on create/edit and used for the today filter and
the uniqueness rule. **`scheduled_end` is likewise derived and stored**
(`scheduled_start + slot_minutes×60000`), recomputed whenever
`scheduled_start` or `slot_minutes` changes, and shown to users as the
30-minute slot range.

| Entity | Fields |
|---|---|
| `User` | `id, username (unique), display_name, password_hash (scrypt), role ∈ {HR, SECURITY, INTERVIEWER}, created_at` |
| `Interview` | `id, candidate_id, candidate_name, interviewer_name, interviewer_user_id?` (nullable; Interviewer-role ownership also matched by display name), `round (≥1), scheduled_start, scheduled_end, slot_minutes (default 30, server-assigned), scheduled_date, status, outcome?` (mirror of Rejected/Move to Next Round for reporting), `started_at?, ended_at?, appeared_at?, verified_by?, verified_at?, id_type?, id_last4?, photo_path?, id_doc_path?, flagged, flag_reason?, flagged_by?, flagged_at?, alert_fired_at?, alert_ack_by?, alert_ack_at?, version (optimistic-lock counter, starts 1), created_at, updated_at` |
| `Comment` | `id, interview_id, author_id, author_name (denormalised snapshot), text, created_at` — append-only, no edit/delete endpoint |
| `AuditLog` | `id, interview_id, actor_id, actor_role, action, from_status?, to_status?, reason?, created_at` — `action ∈ {CREATED, EDITED, VERIFIED, FLAGGED, STARTED, COMPLETED, NO_SHOW, CANCELLED, COMMENT, ACK_ALERT, ALERT_FIRED, CORRECTED}` |
| `Session` | `id (random sid), user_id, csrf token, created_at, expires_at (idle-refreshed)` |

Constraints enforced in code (single-process store): unique
`(candidate_id, round, scheduled_date)` → `400` on duplicate create/import
row; `id_last4` length ≤4 and required at verification; Rejected completion
requires a non-empty comment → `400 {"error":"comment is required when rejecting"}`;
flag/cancel/no-show/correction require a reason → `400`;
**`slot_minutes` is immutable after creation in the MVP and server-assigned:
create/edit/import payloads that carry a `slot_minutes`/`slotMinutes` value
different from the configured slot (30 by default) are rejected —
create/edit → `400 {"error":"interview slot must be 30 minutes"}` (message
interpolates the configured value), CSV import → that row appears in the
row-level error list and is not created.** Legacy rows loaded without
`slot_minutes` are backfilled to the configured slot (30) with
`scheduled_end` derived, in `src/store.js` at load time.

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
| Appeared for Interview | Ongoing | HR, assigned Interviewer | sets `started_at` from server clock (slot/alert timing runs from here) |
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
| `POST /api/auth/login` | public | Verify scrypt hash; rotate any pre-existing session (fixation defence); set `HttpOnly; SameSite=Lax` cookie; return user + CSRF token + `server_now` + `slotMinutes` (30) + effective `alertThresholdMinutes` |
| `POST /api/auth/logout` | all | Destroy session |
| `GET /api/auth/me`, `GET /api/auth/csrf` | all | Current user / CSRF token (client bootstrap + offset seeding) |
| `GET /api/health` | public | `{ok, server_now, tz, slotMinutes, alertThresholdMinutes}` liveness |
| `GET /api/interviews?date=today` | all | TODAY list (date defaults to today in TZ; explicit `YYYY-MM-DD` allowed for tests). Sweeps alerts first (§7.3). Includes `server_now`, `tz`, `slotMinutes`, `alertThresholdMinutes`. Each row carries `slot_minutes`, `scheduled_start`, `scheduled_end`, and its effective `alert_threshold_minutes` (30 by default). Security DTOs omit comments; Interviewer sees only own rows. Sorted by `scheduled_start` asc (R9) |
| `POST /api/interviews` | HR | Create (fields per R15). Server assigns `slot_minutes` from config (30) and derives `scheduled_end`; a client-supplied slot ≠ configured → `400`. Duplicate `(candidate_id, round, date)` → `400` |
| `POST /api/interviews/import` | HR | CSV bulk import (R18, COULD): original 5-column format unchanged — every imported row gets the configured 30-min slot. An optional trailing `slot_minutes` column is tolerated only if every value equals the configured slot; any other value makes that row an error. Row-level errors returned, valid rows created + audited |
| `GET /api/interviews/:id` | all (own-only for Interviewer) | Detail DTO (incl. slot fields above) + comments + audit (audit hidden from Security; comments role-shaped) |
| `PATCH /api/interviews/:id` | HR | Edit schedule fields, only while `Interview Pending` (else `409`); version-checked. Changing `scheduled_start` recomputes `scheduled_end` (+30 min). Changing `slot_minutes`, or supplying a different one, → `400` |
| `POST /api/interviews/:id/verify` | Security | Multipart gate verification (R19/R20); Pending → Appeared only |
| `POST /api/interviews/:id/flag` | Security | Flag mismatch with reason; status stays Pending, `flagged` marker set (R21, SHOULD) |
| `POST /api/interviews/:id/start` | HR, assigned Interviewer | Appeared → Ongoing; stamps `started_at` (the 30-min alert clock starts here, not at `scheduled_start`) |
| `POST /api/interviews/:id/complete` | HR, assigned Interviewer | `{outcome, comment}`; Ongoing → Rejected / Move to Next Round |
| `POST /api/interviews/:id/no-show`, `/cancel` | HR | With mandatory reason (reason stored as comment + audit) |
| `POST /api/interviews/:id/comments` | HR, Interviewer (own); Security only if `SECURITY_CAN_SEE_COMMENTS` | Append-only comment (R27) |
| `POST /api/interviews/:id/ack-alert` | HR | Records `alert_ack_by/at`; idempotent; audited (R30, SHOULD) |
| `POST /api/interviews/:id/correct` | HR | `{status, reason}` — any→any correction, reason mandatory, audited, timestamps (`started_at`/`ended_at`/`appeared_at`) backfilled only if absent. Slot fields are not correctable (a correction never changes `slot_minutes`/`scheduled_end`) |
| `GET /api/interviews/:id/images/photo`, `.../images/id-doc` | HR, Security | Auth-gated image serving, `private, no-store`, content type from sniffed bytes (R22); Interviewer gets `403` |
| `GET /api/events` | all | SSE stream: `connected` (with `server_now`, `tz`, `slotMinutes`, `alertThresholdMinutes`), `interview.upserted`, `interview.alert_fired`, `interview.flagged`, `interview.alert_acked`; heartbeat comments keep proxies open |

RBAC matrix (server-enforced, R2): **HR** — everything except verify/flag.
**Security** — list/detail (comments stripped), verify, flag, view images.
**Interviewer** — list/detail/start/complete/comment for own interviews only
(match on `interviewer_user_id`, falling back to display-name match because
interviewers are also entered as free-text names). The 30-min slot rules are
role-independent: no role can create, edit, or import a non-30-minute slot
through the API; only an operator changing `INTERVIEW_SLOT_MINUTES` for
future interviews can.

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
  (server/tests) and `public/app.js` (browser). Note the format boundary
  (60 min) now coincides with the red-alert level (60 min at the default
  2×30); the two are independent rules that happen to share a number —
  tests must cover them separately so a future multiplier change doesn't
  silently break the formatter expectation.
- Badge styling is derived from the same elapsed value each tick against
  each row's effective threshold: normal, amber `⚠ Overrun` past **30 min**
  (one slot), red past **60 min** (R25d/R32).

### 7.2 "Today" in the configured timezone (R4/R9, AC8) — and slot ranges

- `scheduled_date = dateInTz(scheduled_start, TZ)` and
  `scheduled_end = scheduled_start + slot_minutes×60000` are computed at
  create/edit/import (and backfilled at load for legacy rows) and stored.
  The TODAY filter compares `scheduled_date` against
  `dateInTz(clock.now(), TZ)` **per request** — nothing caches "today", so
  the 00:00 local rollover needs no job and no client cooperation.
- `Intl.DateTimeFormat` (en-CA for `YYYY-MM-DD`, `hourCycle: 'h23'` for
  parts) does all zone math — no timezone database dependency, and DST/offset
  edges follow the platform ICU. Naive input datetimes (`2026-06-15T10:00`)
  are interpreted as wall time in the configured zone via a
  guess-and-correct offset computation (`wallToUtc`), never as host-local
  time (covered by a domain test). Slot-end derivation is pure epoch-ms
  addition on the resulting instant, so a 10:00 slot is 10:00–10:30 in
  wall-clock terms in the configured zone even on DST-transition days;
  the caption formatter renders both endpoints with `partsInTz`.

### 7.3 Overrun alerts — exactly once, restart-safe (R28–R34, AC4, revised to 30 min)

- **Effective threshold resolution:** `effectiveThreshold(interview)` =
  explicit `ALERT_THRESHOLD_MINUTES`/`alertThresholdMinutes` override if
  configured, else the interview's `slot_minutes`, else 30. In the default
  deployment this is **30 minutes — one full slot**. The server stamps each
  DTO row with its effective `alert_threshold_minutes` so the client never
  guesses; the client's fallback chain (row → response global → 30) mirrors
  the server's.
- **Derivation:** `alertState` is pure: Ongoing ∧ `now - started_at >
  effectiveThresholdMs` ⇒ overrun (strictly greater; exactly **30:00** is
  not an alert, 30:00+1ms is); `> effectiveThresholdMs × 2` ⇒ red level
  (**60:00** by default). Leaving Ongoing clears both automatically because
  derivation requires `status === Ongoing` (R31).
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
  `FakeClock` and `advance()` across the 30-min threshold deterministically.
  `ALERT_THRESHOLD_MINUTES=1` gives the same behaviour in a live demo
  (override only — booked slots remain 30 min), but the demo seed no longer
  needs it: CAN-1003 (35 min elapsed) already demonstrates the alert.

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

### 7.6 Slot assignment, derivation, and validation (new in v1.1)

- **Single assignment point:** a `withSlot(fields, cfg)` helper in
  `src/server.js` (used by create, edit, import, and seed) sets
  `slot_minutes = cfg.slotMinutes` (30 default) and
  `scheduled_end = slotEndMs(scheduled_start, slot_minutes)`, and rejects a
  client-supplied slot that differs from config. Keeping this in one helper
  is what prevents the four creation paths from drifting apart.
- **Edit semantics:** editing `scheduled_start` (Pending only) recomputes
  `scheduled_end` and `scheduled_date` in the same mutation/audit write.
  Interviews that have started (Appeared/Ongoing/terminal) cannot be
  rescheduled via edit at all (existing `409` rule), so a live interview's
  slot range and alert basis can never shift mid-flight.
- **Legacy backfill:** `src/store.js` load path fills `slot_minutes` (30)
  and `scheduled_end` for any stored interview missing them, then persists
  on the next mutation. This makes a pre-v1.1 `data/ims.json` safe to run
  under v1.1 code: its rows immediately alert at 30 min instead of the old
  threshold. (Seed rows are *not* rewritten — see the `src/seed.js` note in
  §4 — but their alert behaviour follows the new threshold via backfill.)
- **No overlap enforcement (explicit non-goal for MVP):** slot *length* is
  fixed at 30 min, but the system does not reject two interviews for the
  same interviewer whose slots overlap, nor require starts to align to
  :00/:30 boundaries. HR may legitimately book back-to-back or overlapping
  panels; enforcing either rule would reject valid schedules (and CSV
  rows) for no stated requirement. If the owner later wants alignment or
  conflict detection, it is an additive validation in `withSlot`.

---

## 8. Security and privacy notes

- Passwords: scrypt with per-user random salt, constant-time verify; demo
  credentials exist only for seeded demo users and are documented as such.
- Sessions: server-side store, random 24-byte sid, `HttpOnly`,
  `SameSite=Lax`, `Secure` under `NODE_ENV=production`, idle expiry
  30 min refreshed per request, sid rotation on login, logout invalidates.
  (Session idle 30 min is unrelated to the 30-min interview slot.)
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
  (Retention 30 *days* is likewise unrelated to the 30-*minute* slot.)
- Auditability: every mutation path in `server.js` funnels through one
  `mutation()` helper (apply change → bump `version`/`updated_at` → audit →
  persist → publish), which is the single place to verify R35 coverage.
  Slot assignment/validation lives inside that same funnel (§7.6), so a
  rejected slot attempt mutates nothing and audits nothing.

---

## 9. Implementation plan (build order)

Each step ends with its tests green before the next begins; steps 1–4 are
the serial spine, the rest can interleave.

1. **Skeleton + pure domain core, incl. the 30-min slot.** `package.json`
   scripts; `src/clock.js`, `src/time.js` (with `slotEndMs` + slot-range
   formatting), `src/stateMachine.js`, `src/alertLogic.js` exactly as §4 —
   thresholds parameterised, with **30** used as the default-slot value in
   tests/examples, never 15. *Exit:* `test/domain.test.js` green (elapsed
   format, TZ today boundary, naive-datetime parsing, slot-end derivation,
   strict-greater alert at 30:00 / red at 60:00, effective-threshold
   resolution, transition allow-list). No server, no I/O.
2. **Store + seed, incl. legacy slot backfill.** `src/store.js` (atomic
   persist, id allocation, load-time backfill of `slot_minutes`/
   `scheduled_end` for legacy rows), `src/seed.js` (scrypt helpers, demo
   users, idempotent relative-time seed with 30-min slots on :00/:30
   boundaries and CAN-1003 started 35 min ago), `src/seed-cli.js`. *Exit:*
   `npm run seed` twice is a no-op the second time; store reload
   round-trips; a hand-made legacy JSON row without slot fields loads with
   `slot_minutes=30` and a correct `scheduled_end`.
3. **Server spine: auth, RBAC, CRUD, transitions, slot rules.**
   `createServer(options)` with injectable clock/dataDir/`slotMinutes`
   (default 30, fail-fast validation); session login/logout/me; role guard
   helper; interview create/list/detail/edit with slot assignment +
   `scheduled_end` derivation and the ≠30 → `400` rule; start/complete/
   comments/no-show/cancel/correct through the single `mutation()` funnel
   with version checks and audit writes; custom `ApiError` → `{error}`
   mapping. *Exit:* API tests for AC1 (incl. slot DTO fields), AC5, AC6,
   AC7, and the slot-validation cases (create `slot_minutes:45` → 400;
   default create → end = start+30m; edit recomputes end) green with
   `FakeClock`.
4. **Gate verification + uploads.** Multipart parser with streamed size
   caps, magic-byte sniffing, verify/flag endpoints, authenticated image
   serving. *Exit:* AC2 + AC10 green (missing field → 400 unchanged;
   8 MB / `.exe` → 400; unauthenticated image → 401; Security image → 200).
5. **Alerts + live updates (30-min threshold).** `sweepAlerts` claim
   integrated into list/detail reads using each row's effective threshold
   (default: its 30-min slot); `alert_just_fired` DTO flag + per-row
   `alert_threshold_minutes`; ack endpoint; SSE hub (`/api/events` +
   publish on mutation, `connected` carries slot/threshold values). *Exit:*
   AC4 (revised) + AC9 (API-level) green: crossing 30 min claims once,
   reload does not re-claim, red level engages past 60 min, completion
   clears highlight state in DTOs, mutation emits SSE upsert.
6. **Frontend.** `index.html` skeleton (login/app views, 5-column table,
   tiles, filters, forms, detail panel, toasts); `app.js` in slices:
   (a) login + list render + empty state + badges/captions incl. the
   `HH:MM–HH:MM` slot-range caption;
   (b) clock-offset + single-tick timers + visibility resync, with
   client fallbacks defaulting to slot/threshold **30** (explicitly
   guarding against any leftover 15 default);
   (c) SSE/polling live refresh + toast dedupe + ack;
   (d) detail-panel actions incl. camera capture and verification gating;
   (e) create/edit forms with fixed 30-min slot label + live end preview,
   CSV forms, tiles-as-filters, search (R11/R12 SHOULD);
   `styles.css` (badge/row/toast states — amber past 30, red past 60 — AA
   contrast, keyboard-operable rows). *Exit:* manual pass of AC1/AC3/AC4/
   AC9 in two browsers, one with a deliberately skewed OS clock; tab-hide/
   show shows correct timers; CAN-1003 renders amber with exactly one
   toast on first HR load.
7. **CSV import (COULD, R18).** Parser tolerant of header/no-header and
   quoted fields; per-row error list; created rows audited/published;
   optional `slot_minutes` column validated against the configured slot
   (row error if ≠30). *Exit:* API test with mixed valid/invalid rows,
   including a bad-slot row.
8. **Hardening + docs.** Origin/CSRF checks verified; README (runbook,
   demo credentials, env table with `INTERVIEW_SLOT_MINUTES` and the
   unset-means-slot rule for `ALERT_THRESHOLD_MINUTES`, assumptions Q1–Q12
   defaults incl. the Q1 slot-end variant note, known limitations);
   5-minute demo script using seed data (CAN-1003 already overruns its
   30-min slot; `ALERT_THRESHOLD_MINUTES=1` still available if an audience
   demo must trigger faster); confirm no secrets/PII in repo or logs.
   *Exit:* fresh-`DATA_DIR` flow `npm run seed && npm start` serves a
   working demo; `npm test` fully green.

**MVP cut order if time runs short** (spec §13): cut CSV import first,
then Interviewer-role niceties, flagging, red 2× level, filters/tiles,
retention purge. Never cut: server-side RBAC, state-machine 409s,
server-clock timers, exactly-once alert claim, audit writes — and never
"save time" by reverting the slot/threshold defaults to 15; if the alert
level must be cut, cut the red tier, not the 30-min alignment.

---

## 10. Testing strategy mapped to acceptance criteria

| AC | Where | Technique |
|---|---|---|
| AC1 — 5 columns, row shape | API DTO test + manual UI check | List response fields/order; rendered `<th>` texts; row DTO includes `slot_minutes=30`, `scheduled_end = scheduled_start + 30m` |
| AC2 — verification gating | `api.test.js` | Multipart posts missing each required part → 400 + status unchanged; complete → Appeared + `verified_by` + one audit row |
| AC3/AC3b — timers | domain test (format) + API (fields) + manual two-browser/clock-skew pass | `FakeClock.advance`; at 29:59 elapsed the row is still normal (no premature amber); UI tick behaviour is manual (Playwright smoke only if time allows) |
| AC4 — overrun once (**revised: 30-min slot**) | domain (`alertState` strictness + effective threshold) + API (claim/ack/clear) | Advance FakeClock to exactly 30:00 elapsed (no fire), 30:00+1ms (fire once, toast "…has been in interview for 30 min"—rendered elapsed), re-read (no re-fire), past 60:00 (red), complete (clears). Seed-level: CAN-1003 at 35 min is amber on first load |
| AC5 — Rejected needs comment | `api.test.js` | Empty comment → exact 400 body; with comment → `ended_at` set |
| AC6 — illegal transitions | domain + API | Pending→start 409; Rejected→verify 409; status unchanged |
| AC7 — RBAC + comment stripping | `api.test.js` | Security start/complete → 403; list/detail payloads contain no comment text |
| AC8 — today rollover | domain + API | TZ boundary instants; list contains only today's date at 00:00 IST edge |
| AC9 — live update ≤5 s | API (SSE frame received after mutation) + manual two-browser check | Subscribe to `/api/events`, mutate, assert event payload (incl. slot/threshold values on `connected`) |
| AC10 — upload limits | `api.test.js` | Oversize/wrong-magic uploads → 400; image GET without cookie → 401 |
| **Slot rules (new, v1.1)** | domain + API | `slotEndMs` = start+30m (incl. TZ-offset edge); create with `slot_minutes:45` → 400 `interview slot must be 30 minutes`, nothing persisted; create without → 30 + derived end; PATCH start → end recomputed, PATCH slot → 400; CSV row with slot 45 → row error, other rows still import; legacy stored row without slot fields → backfilled to 30 at load; `INTERVIEW_SLOT_MINUTES=45` server option → new rows get 45 (proves the value is config-driven, defaulting to 30), existing rows unchanged |

Definition of Done (spec §12): every MUST has ≥1 automated test at API or
domain level; AC1–AC10 (with AC4 at the 30-min threshold) pass as above;
README documents install/seed/run/test, assumptions, limitations, and
defaulted open questions.

---

## 11. Constraints

**Hard constraints (from the problem statement, as revised):**

1. Exactly five table columns (`ID, Candidate Name, Interviewer Name,
   Status, Comments`) — the 30-min slot range appears only as a caption
   under the candidate name and row actions only in the detail panel (the
   spec's recorded deviation); no extra columns may be added.
2. Status set is closed: the seven display texts in §5 (5 MUST + No Show +
   Cancelled SHOULD). Colour is never the sole signal (text + icon required).
3. All non-allow-listed transitions are errors (`409`); HR correction with
   mandatory reason is the only bypass, and it is always audited.
4. Rejected requires a comment; exceeding the interview's **30-minute slot**
   (configurable, §4) while Ongoing must highlight + toast exactly once for
   HR (red at 60 min); timers must be server-clock based, ≤2 s accurate,
   and identical across reloads/clients.
5. **The booked slot is 30 minutes by default and server-assigned:**
   `scheduled_end = scheduled_start + 30 min` on every create/edit/import/
   seed path; a client-supplied different slot is a `400`. The slot length
   is operator-configurable (`INTERVIEW_SLOT_MINUTES`) for future
   interviews only; it is not a per-interview UI choice in the MVP, and
   starts are not required to align to :00/:30 boundaries nor checked for
   overlap (§7.6).
6. Gate verification is human-only (no face/ID AI — explicit non-goal);
   images JPEG/PNG ≤5 MB, authenticated access only; store last-4 of the ID
   only, never the full number.
7. Server-side RBAC on every endpoint (`403`); Security must not receive
   comments/outcome details (configurable flag); sessions expire after
   30 min idle; passwords hashed.
8. "Today" is defined in the configured timezone (default `Asia/Kolkata`),
   single office, single timezone, English UI, Chrome/Edge current versions.
9. Dashboard updates without manual refresh within 5 s (SSE primary,
   10 s polling fallback); first load <2 s and updates <1 s at ≤300 rows.

**Scope constraints (non-goals):** no face/ID matching AI, no candidate
portal, no email/SMS/chat notifications, no calendar/HRMS/payroll
integration, no resume/offer management, no mobile app, no walk-ins,
no SSO (local accounts), no Upcoming/History sections in MVP (COULD),
no interviewer-overlap or slot-alignment enforcement (v1.1, §7.6).

**Assumed defaults where the owner has not answered (spec §11):** the
30-min overrun counts from `started_at` (actual start), not from the
wall-clock `scheduled_end` — so a late start shifts the alert (§0, §12);
HR performs start/complete (Interviewer SHOULD role also allowed);
interviews enter via manual-create + seed (CSV COULD); overrun
notification goes to HR dashboard users only; retention 30 days.

**Architectural constraints accepted by this design:** single-process
deployment (the JSON store's atomicity argument depends on it — scaling to
multiple processes requires the §3 store upgrade); camera capture requires
HTTPS or localhost; audit/comments are append-only within the store file
(no separate log pipeline); file uploads live on local disk under
`DATA_DIR`; changing `INTERVIEW_SLOT_MINUTES` applies to future interviews
only (rows snapshot their slot at creation, so a mid-day config change
cannot silently move an existing interview's alert point).

---

## 12. Riskiest part

The load-bearing risk remains the **exactly-once overrun alert combined
with server-clock timers across reloads, hidden tabs, multiple
simultaneous clients, and skewed browser clocks** (§7.1 + §7.3). Getting
any one of the three mechanisms wrong — timestamp-derived elapsed instead
of tick-counted time, the persisted `alert_fired_at` claim instead of an
in-memory timer, and client-side `sessionStorage` toast dedupe keyed on
`(id, started_at, alert_fired_at)` — produces user-visible failures that
are intermittent by nature (duplicate alerts, frozen timers, alerts lost
on restart) and therefore hard to catch without the `FakeClock`-driven
tests specified in §10.

The 30-minute revision adds one focused risk on top of that: **slot
semantics drift between the four creation paths and the alert path.** If
create, edit, CSV import, and seed do not all funnel through the single
`withSlot` helper (§7.6) — or if any client code keeps a stale 15-minute
fallback (the old `public/app.js` default) — the dashboard can show a
30-minute range while alerting at 15 minutes, or vice versa, and the
failure looks like "the alert fired early" with no error anywhere. This
is why the plan makes the server the only source of slot/threshold values
(per-row DTO fields + response-level `slotMinutes`/
`alertThresholdMinutes`), defaults every client fallback to 30, backfills
legacy rows at store load, and pins the alignment with dedicated slot
tests (§10). A residual product ambiguity is also recorded rather than
hidden: if "30-minute slot" was intended as a wall-clock deadline
(alert at `scheduled_end` even when the interview started late) rather
than 30 elapsed minutes from actual start, `alertState`'s input changes
from `started_at` to `scheduled_end` — a small, contained change, but one
only the owner can confirm (§0, §11).

Secondary risks, in order: timezone edge cases at local midnight during
"today" filtering (mitigated by per-request `Intl` computation and
boundary tests); the hand-rolled multipart parser (mitigated by hard size
caps and magic-byte validation before any disk write); and JSON-store
corruption under abrupt termination (mitigated by tmp-write + atomic
rename; residual risk documented in the README).
