# Technical Design: Interview Date Field Enhancement

## 1. Overview
Add an "Interview Date" field (internal name: `interview_date`) to HR interview forms that maps to the existing `scheduled_date` database column. The field defaults to today (Asia/Kolkata), validates as a real date (not past), and combines with a separate start time to compute `scheduled_start` in the configured timezone. Display the date in the HR table and detail panel. CSV import gets an optional `interview_date` column (blank = today). All existing interviews and imports must continue working.

---

## 2. Current Architecture Analysis

### 2.1 Data Model (src/store.js, src/server.js)
- Interviews stored in JSON file (`data/ims.json`)
- Key fields: `scheduled_date` (YYYY-MM-DD string in Asia/Kolkata), `scheduled_start` (UTC epoch ms), `scheduled_end` (UTC epoch ms)
- `scheduled_date` is **derived** from `scheduled_start` via `dateInTz(scheduled_start, cfg.tz)` in `buildInterviewFromBody`
- No separate `interview_date` column exists — the requirement maps to existing `scheduled_date`

### 2.2 Time Handling (src/time.js)
- `parseScheduled(value, tz)`: Parses ISO datetime (`YYYY-MM-DDTHH:MM`) or date-only (`YYYY-MM-DD`). Naive datetimes interpreted as wall time in configured TZ.
- `wallToUtc(year, month, day, hour, minute, second, tz)`: Converts wall time in TZ to UTC ms.
- `dateInTz(ms, tz)`: Returns YYYY-MM-DD in specified TZ (uses `en-CA` locale).
- Server timezone configurable via `TZ` env var (default `Asia/Kolkata`).

### 2.3 Interview Creation (src/server.js:625-656)
- `buildInterviewFromBody(body, existing)` accepts `scheduled_start` (ISO string or epoch ms)
- Extracts `scheduled_date = dateInTz(scheduled_start, cfg.tz)`
- Validates `scheduled_start` is present and parsable
- Duplicate check: same `candidate_id` + `round` + `scheduled_date`

### 2.4 Interview Editing (src/server.js:438-450)
- PATCH `/api/interviews/:id` only allowed when `status === PENDING`
- Calls `buildInterviewFromBody(body, iv)` to rebuild, then merges fields
- Version conflict check via `body.version`

### 2.5 CSV Import (src/server.js:658-698)
- `importCsv(csvText, user)` parses CSV with headers: `candidate_id,candidate_name,interviewer,start_time,round,slot_minutes`
- `start_time` column maps to `scheduled_start` in body
- Per-row errors collected, valid rows created

### 2.6 Frontend (public/index.html, public/app.js)
- Create form: `<input name="scheduled_start" type="datetime-local" required>`
- Table: columns ID, Candidate Name, Interviewer Name, Status, Comments
- Detail panel: shows `scheduled_start` formatted via `schedCaption()`

---

## 3. Component/File-Level Design

### 3.1 Backend Changes

#### A. `src/time.js` — Add helper to combine date + time
```javascript
// New function: combine date (YYYY-MM-DD) + time (HH:MM) in configured TZ -> UTC ms
function combineDateTime(dateStr, timeStr, tz) {
  // dateStr: "YYYY-MM-DD", timeStr: "HH:MM" (24h)
  // Returns UTC epoch ms or null if invalid
}
```
- Validates dateStr format (YYYY-MM-DD), timeStr format (HH:MM)
- Uses `wallToUtc` internally
- Returns `null` for invalid/malformed inputs

#### B. `src/server.js` — Modify `buildInterviewFromBody`
- Accept new optional fields: `interview_date` (YYYY-MM-DD), `start_time` (HH:MM)
- **Priority logic**:
  1. If `interview_date` + `start_time` provided → combine via `combineDateTime`
  2. Else if `scheduled_start` provided (legacy) → parse via `parseScheduled`
  3. Else → fail 400
- Default `interview_date` to `dateInTz(now(), cfg.tz)` (today in configured TZ) if not provided
- Validate `interview_date`:
  - Must be valid YYYY-MM-DD
  - Must not be before today (Asia/Kolkata) — business rule: no past dates
- Compute `scheduled_date = interview_date` (since it's already in TZ)
- Compute `scheduled_start` from combined date+time
- Keep duplicate check on `scheduled_date`

#### C. `src/server.js` — Modify CSV Import (`importCsv`)
- Detect optional `interview_date` column in header (aliases: `interview_date`, `interviewdate`, `date`)
- For each row:
  - If `interview_date` present and non-empty → validate, use it
  - If blank/missing → default to today (Asia/Kolkata)
  - `start_time` column remains required (or default 09:00 if only date given? Requirement says "use together with start time" — assume `start_time` column still required)
  - Combine via `combineDateTime(interview_date, start_time, cfg.tz)`
- Backward compatible: existing CSVs without `interview_date` column work (fallback to `start_time` parsing which handles date-only as 09:00)

#### D. `src/server.js` — PATCH endpoint
- Already calls `buildInterviewFromBody(body, iv)` — will automatically handle new fields
- Pre-populate edit form: frontend needs to send `interview_date` + `start_time` instead of `scheduled_start`

#### E. `src/server.js` — DTO (`toDto`)
- Add `interview_date` field to DTO (same as `scheduled_date`) for frontend convenience
- Already returns `scheduled_date` — can alias or add explicit `interview_date`

### 3.2 Frontend Changes

#### A. `public/index.html` — Create Form
Replace:
```html
<label>Scheduled start <input name="scheduled_start" type="datetime-local" required></label>
```
With:
```html
<label>Interview Date <input name="interview_date" type="date" required></label>
<label>Start Time <input name="start_time" type="time" required></label>
```
- `interview_date` default: today (set via JS on form show)
- `start_time` default: 09:00 (or configurable)

#### B. `public/app.js` — Create Form Handling
- On `#create-toggle` click: set `interview_date` input to today (Asia/Kolkata)
  - Use `state.tz` to compute today string via `Intl.DateTimeFormat`
- Form submit: send `interview_date` + `start_time` instead of `scheduled_start`
- Keep `slot-preview` logic working with new inputs

#### C. `public/app.js` — Edit Form (in Detail Panel)
- When rendering detail for HR on PENDING interview, show edit fields
- Currently no inline edit form — detail panel shows read-only. Requirement says "edit form" — likely means the PATCH API + a form in detail panel.
- Add edit form in detail panel for HR when status=PENDING:
  - Pre-fill `interview_date` from `iv.scheduled_date`
  - Pre-fill `start_time` from time portion of `iv.scheduled_start` in `state.tz`
  - Submit via PATCH with `interview_date` + `start_time` + `version`

#### D. `public/app.js` — HR Table
- Add "Interview Date" column after Candidate Name
- Display `iv.scheduled_date` formatted as DD/MM/YYYY (localized) or keep YYYY-MM-DD
- Sortable by `scheduled_date` (string sort works for YYYY-MM-DD)
- Filterable: add date filter input (optional, not explicitly required)

#### E. `public/app.js` — Detail Panel
- Show "Interview Date" read-only: `iv.scheduled_date` formatted as DD/MM/YYYY
- Already shows scheduled time — add date label

### 3.3 Test Changes

#### A. `test/domain.test.js` — Time Helpers
- Test `combineDateTime`:
  - Valid date + time → correct UTC ms
  - Invalid date format → null
  - Invalid time format → null
  - Past date → null (or validation at server layer)

#### B. `test/api.test.js` — API Tests
- **Create interview**:
  - Valid `interview_date` + `start_time` → 201, `scheduled_start` computed correctly in IST
  - Missing `interview_date` → defaults to today, accepted
  - Invalid `interview_date` (malformed) → 400
  - Past `interview_date` → 400
  - Legacy `scheduled_start` still works → 201 (backward compat)
- **Edit interview (PATCH)**:
  - Valid new date+time → 200, updated
  - Past date → 400
  - Existing interview (seeded) → shows original date, editable
- **CSV Import**:
  - Row with `interview_date=2025-01-15` + `start_time=10:00` → uses that date
  - Row without `interview_date` column → defaults to today
  - Row with blank `interview_date` → defaults to today
  - Existing CSV without column still imports → 201
- **Table/Detail**: Verify `interview_date` / `scheduled_date` returned in DTO

---

## 4. Technology Choices

| Area | Choice | Rationale |
|------|--------|-----------|
| Date parsing | `Intl.DateTimeFormat` + custom `combineDateTime` | Already used in `time.js`; no new dependencies |
| Timezone | IANA `Asia/Kolkata` (configurable via `TZ` env) | Existing pattern; server is source of truth |
| Validation | Server-side (primary) + HTML5 `type="date"`/`type="time"` (client) | Defense in depth; server rejects invalid with 400 |
| CSV parsing | Extend existing manual parser in `importCsv` | Zero dependencies; already handles quoted fields |
| Testing | Node `node:test` + `FakeClock` | Existing framework; deterministic time tests |

---

## 5. Implementation Plan

### Phase 1: Backend Core (Time Helper + Build Logic)
1. Add `combineDateTime(dateStr, timeStr, tz)` to `src/time.js` with unit tests
2. Modify `buildInterviewFromBody` in `src/server.js` to accept `interview_date` + `start_time`
3. Add validation: date format, not past, combination valid
4. Default `interview_date` to today (Asia/Kolkata) when omitted
5. Ensure `scheduled_date` = `interview_date`, `scheduled_start` = combined UTC ms

### Phase 2: CSV Import
1. Extend `importCsv` header detection for `interview_date` column
2. Per-row logic: use provided date or default to today
3. Combine with `start_time` column (required)
4. Test backward compatibility with existing CSV format

### Phase 3: Frontend Create Form
1. Update `public/index.html`: replace `datetime-local` with `date` + `time` inputs
2. Update `public/app.js`:
   - Set `interview_date` default to today on form show (using `state.tz`)
   - Set `start_time` default (e.g., 09:00)
   - Submit `interview_date` + `start_time` in create request
   - Update `slot-preview` to use new inputs

### Phase 4: Frontend Edit Form + Display
1. Add edit form in detail panel for HR when status=PENDING
2. Pre-fill from `iv.scheduled_date` + time portion of `iv.scheduled_start`
3. Submit via PATCH with `version`
4. Add "Interview Date" column to HR table (`public/index.html` + `renderTable`)
5. Show "Interview Date" in detail panel (read-only)

### Phase 5: Tests
1. Domain tests for `combineDateTime` (valid, invalid, edge cases)
2. API tests for create: valid, missing (default), invalid, past, legacy
3. API tests for edit: valid, past, existing interview
4. API tests for CSV: with date, without date, blank, legacy CSV
5. Verify DTO includes `interview_date` / `scheduled_date`

---

## 6. Constraints

| Constraint | Impact |
|------------|--------|
| No new DB column | `interview_date` maps to existing `scheduled_date`; no migration needed |
| Single-process JSON store | All mutations synchronous; no race conditions on date computation |
| Asia/Kolkata timezone | All date operations use configured TZ; server clock is source of truth |
| PATCH only on PENDING | Edit form only shown/enabled for PENDING interviews |
| CSV backward compat | Must not break imports without `interview_date` column |
| No past dates | Business rule: reject dates before today (Asia/Kolkata) |
| 30-minute slot fixed | `slot_minutes` validated against configured value (default 30) |

---

## 7. Riskiest Part

**Timezone-correct date+time combination and validation across create/edit/CSV paths.**

- The `combineDateTime` function must correctly interpret naive date+time as wall time in Asia/Kolkata, matching `parseScheduled` behavior for legacy `scheduled_start`.
- Edge cases: DST transitions (Asia/Kolkata has no DST, but code should be correct), midnight boundaries, invalid combinations (Feb 30, 25:00).
- CSV import must default to "today in Asia/Kolkata" at import time, not server host timezone.
- Frontend default "today" must use `state.tz` (from server) not browser timezone.
- Validation "not past" must compare against `dateInTz(now(), cfg.tz)` server-side.

A bug here causes interviews to be scheduled on wrong days or rejected incorrectly — silent data corruption risk.

---

## 8. Acceptance Criteria Mapping

| Requirement | Implementation |
|-------------|----------------|
| New Interview form: date picker, default today, validates real date | Phase 3: HTML `type="date"`, JS default, server validation |
| Edit Interview form: pre-populated, same validation | Phase 4: detail panel edit form, PATCH endpoint |
| `scheduled_start` = date + time in Asia/Kolkata | `combineDateTime` in `time.js`, used in `buildInterviewFromBody` |
| HR table: Interview Date column, localized, sortable | Phase 4: table column + sort accessor |
| Detail panel: read-only Interview Date | Phase 4: render in detail panel |
| CSV: optional `interview_date`, blank = today | Phase 2: header detection + default logic |
| Backward compat: existing interviews, CSV without column | Phase 1-2: legacy `scheduled_start` path preserved |
| Tests: valid, invalid, missing, past, CSV with/without | Phase 5: comprehensive test coverage |

---

## 9. File Change Summary

| File | Changes |
|------|---------|
| `src/time.js` | Add `combineDateTime`, export it |
| `src/server.js` | Modify `buildInterviewFromBody`, `importCsv`, `toDto` (add `interview_date`) |
| `public/index.html` | Replace `datetime-local` with `date` + `time` inputs; add table column header |
| `public/app.js` | Form defaults, submit payload, edit form in detail, table render, detail render |
| `test/domain.test.js` | Tests for `combineDateTime` |
| `test/api.test.js` | Tests for create, edit, CSV, DTO |

---

## 10. Rollout Notes

- No database migration required (maps to existing column)
- Deploy backend first (handles both legacy and new payloads)
- Deploy frontend second (sends new payload format)
- Existing scheduled interviews unaffected — `scheduled_date` unchanged
- CSV imports without `interview_date` column continue working