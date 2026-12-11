# Technical Design: Add Sorting Feature for All Columns

Status: Architecture / planning only. No implementation in this document.
Scope: single-column, client-side, toggle sorting of the five visible columns
of the **Today's Interviews** table (`#today-table`), per the Business Analyst
requirements, with no server/API, data, or persistence change.

## 1. Goal and non-goals

### Goal

Let any signed-in user (HR, Security, Interviewer — subject to existing data
visibility) reorder the Today's Interviews list by clicking a column header,
with a visible arrow and correct `aria-sort` state on the active column,
while preserving search, status/interviewer filters, tiles, live SSE/polling
refresh, the 1 s row timers, toasts, and the detail panel exactly as today.

### Non-goals (from the BA requirements, restated)

- No server/API, DTO, store/database, or persistence changes; the sort choice
  is never written to `localStorage`, a profile, or the database.
- No multi-column sorting; no third-click "clear sort" state (unsorted server
  order is restored only by reload / re-login).
- No sorting of the detail-panel audit table (`When / Action / From / To / By
  / Reason`, `public/app.js:371-374`) — it stays chronological. "All columns"
  is interpreted as all five columns of the primary list only.
- No new/removed/renamed/reordered columns: header words stay exactly `ID`,
  `Candidate Name`, `Interviewer Name`, `Status`, `Comments`, in that order.
- No sorting of exports, CSV import, tiles, or dropdowns.

## 2. Current state (verified in the codebase)

| Item | Location | Current behaviour |
| --- | --- | --- |
| Today's table markup | `public/index.html:69-72`, headers at `:70` | Five bare `<th>` cells, no buttons/attributes; rows rendered into `#today-body`. |
| Server default order | `src/server.js:384` (`GET /api/interviews`) | `scheduled_start` ascending, then internal `id` ascending. This is the pre-click order that must be preserved. |
| DTO fields available client-side | `src/server.js:165-199` (esp. `:175-196`) | `candidate_id`, `candidate_name`, `interviewer_name`, `status`, `latest_comment`/`latestComment`, `scheduled_start`, `id` are already sent — everything needed to sort exists; no API change is needed. |
| Latest-comment visibility | `src/server.js:169` | For SECURITY users `latest_comment` is always `null` (comments hidden server-side). Client sorting must work off the DTO only — never fetch comments separately. |
| Filter path | `public/app.js:114-122` (`filtered()`), sole caller `renderTable()` at `:142` | Returns a **new array** (Array.filter) after search + status + interviewer filters. Sorting this copy cannot disturb `state.interviews`. |
| Row rendering | `public/app.js:141-164`; cells at `:153-157`; comment truncation at `:150-151` | Candidate Name cell also contains a schedule caption + round (`schedCaption()`, `:107-113`, rendered at `:154`); Status cell is `badgeHtml()` (`:94-106`) which appends icon, elapsed duration, "Overrun" and "Flagged"; Comments cell shows the latest comment truncated to 80 chars, or `—` when empty (`:157`). **Rendered cell text is therefore not a valid sort key for three of the five columns.** |
| Live refresh | `public/app.js:214-233` (`refresh()`), SSE/polling at `:248-285` | Replaces `state.interviews` and calls `renderTiles(); renderTable();` (`:230`). Any sort applied inside the render path reapplies automatically after every refresh; any sort applied elsewhere (e.g. sorting the DOM) is silently lost. |
| Row timers | `public/app.js:168-187` (`updateTimers()`, shared 1 s tick) | Mutates badge cells in place by row `data-id`; never re-renders or reorders rows. Sorting must not be hooked here (rows would jump every second). |
| Filter/tile wiring | `public/app.js:134-138` (tiles), `:474-476` (search/status/interviewer listeners) | All end in `renderTable()` — if sorting lives in that path it composes with filters for free. |
| Client state | `public/app.js:11-16` (`state`), login at `:461-472`, `showLogin()` at `:70-75` | No sort state exists yet. Reload naturally resets `state`; re-login reset must be explicit (see §4.3). |
| Styling hooks | `public/styles.css:7` (button cursor), `:10` (`:focus-visible`), `:27-28` (`th`/`td`) | Global focus outline already exists; header buttons need only a reset + arrow rule. |
| Existing header test | `test/api.test.js:72-77` (AC1) | Parses headers with `/<th>([^<]+)<\/th>/g` — **any attribute or nested `<button>` inside a `<th>` breaks this parser** (see §8, riskiest item). Server-order test at `:122-123` asserts today's API order and must keep passing. |
| Stack | `package.json:1-15` | Dependency-free CommonJS Node ≥ 18 app, no build step, `npm test` = `node --test test/api.test.js test/domain.test.js` (`:13`). |

## 3. Technology choices

- **Client-side sorting of the already-fetched list, in vanilla JS.** The data
  set is one day's interviews, already in memory (`state.interviews`), and the
  existing filtering is already client-side (`filtered()`). Sorting there is
  zero-network, instant, and inherits live-refresh behaviour for free.
- **Built-in collation only:** `String.prototype.localeCompare` /
  `Intl.Collator` with `sensitivity: 'base'` (case-insensitive) and
  `numeric: true` for the ID column. No new dependency (the project has none
  and must stay build-free), no table-sorting library.
- **Native `<button type="button">` inside `<th>`, with `aria-sort` on the
  `<th>`** — the standard accessible pattern: keyboard operation (Enter/Space)
  and focus come from the native button; sort state is announced via
  `aria-sort="ascending|descending"` on the column header; the visible arrow
  is CSS-generated (see §4.2) so it never pollutes the header's text or
  accessible name.

Rejected alternatives:

- **Server-side sorting** (new query param on `GET /api/interviews`): violates
  the explicit no-API-change scope, costs a round-trip per click, and would
  fight the live-refresh flow (each SSE refresh would need to re-send the sort
  choice). The server order stays exactly as the untouched default.
- **DOM row reordering** (sorting `<tr>` nodes after render): the next
  `refresh()`/`renderTable()` rebuilds rows from the array and would drop the
  order; also diverges order from timers/detail code that works off
  `state.interviews`. Sort the data, before render.
- **Sorting `state.interviews` in place:** destroys the server default order
  for the rest of the session (there is no "unsort" click), and couples the
  tile counts/unfiltered views to sort order. Always sort a copy (the
  `filtered()` result is already a fresh array).
- **Sorting by rendered cell text** (`td.textContent`): wrong for Status
  (timer/Overrun/Flagged suffixes change every second), Candidate Name
  (schedule caption + round), and Comments (80-char truncation, `—` for
  empty). Sort keys are the raw DTO fields (§4.1).
- **JS-only header enhancement** (add buttons/attributes to bare `<th>`s from
  `app.js` at boot, leaving `public/index.html:70` byte-identical to satisfy
  the AC1 regex): works, but ships sortable semantics that do not exist in the
  served markup, needs identical wiring code anyway, and is harder to verify
  statically. Rejected in favour of real markup + updating the brittle AC1
  parser (§4.5). It remains the fallback **only if** AC1 is ruled immutable.
- **Persisting sort in `localStorage`:** explicitly out of scope; also would
  contradict "reload restores default order".

## 4. Component / file-level approach

### 4.1 Column → sort-key mapping and comparator semantics

Sort keys are raw DTO fields, never rendered text:

| Header (visible text frozen) | `data-sort` key | Sort value (DTO field) | Comparison |
| --- | --- | --- | --- |
| `ID` | `candidate_id` | `iv.candidate_id` (e.g. `CAN-1001`, rendered at `public/app.js:153`) — **not** the internal numeric `iv.id` | Collator, `sensitivity:'base'`, `numeric:true` (so `CAN-2` < `CAN-10`) |
| `Candidate Name` | `candidate_name` | `iv.candidate_name` only — excludes `schedCaption()` time/round rendered at `:154` | Collator, `sensitivity:'base'` |
| `Interviewer Name` | `interviewer_name` | `iv.interviewer_name` | Collator, `sensitivity:'base'` |
| `Status` | `status` | Raw `iv.status` only — excludes icon/elapsed/"Overrun"/"Flagged" from `badgeHtml()` (`:94-106`) | Collator, `sensitivity:'base'` (alphabetical; see assumption §9) |
| `Comments` | `comments` | `iv.latest_comment \|\| iv.latestComment` (same fallback as `:150`), full untruncated text | Collator, `sensitivity:'base'`; empty always last (below) |

Comparator contract (single pure helper, §4.3):

1. **No active key** (`sortKey == null`, initial state): return the filtered
   rows untouched — i.e. server order `scheduled_start` ↑, `id` ↑ (`src/server.js:384`).
2. **Non-empty values:** collator comparison × direction (+1 asc / −1 desc).
3. **Empty values** (`null`/`undefined`/`''` after string coercion — all
   SECURITY comments, interviews with no comment): always **last, in both
   directions** (emptiness placement is *not* multiplied by direction). Two
   empties fall through to the tie-breaker. For SECURITY users every comment
   is empty, so Comments sorting degrades gracefully to tie-breaker order —
   ordering-only, no information leak (keys come from the already-filtered DTO).
4. **Tie-breaker (always ascending, never reversed):** equal primary values
   (e.g. same interviewer, same status, same comment) order by
   `scheduled_start` ascending (`Date.parse`, `NaN` guarded), then internal
   `id` ascending. This makes output deterministic regardless of direction and
   does not rely on JS sort stability, even though modern engines are stable
   and `filtered()` preserves server order.
5. The comparator operates on a **copy**; `state.interviews` order is never
   mutated.

### 4.2 `public/index.html` — header markup only (line 70)

Wrap each header label in a native button; keep the five words and their order
byte-identical as visible text:

```html
<thead><tr>
  <th><button type="button" class="sort-btn" data-sort="candidate_id">ID</button></th>
  <th><button type="button" class="sort-btn" data-sort="candidate_name">Candidate Name</button></th>
  <th><button type="button" class="sort-btn" data-sort="interviewer_name">Interviewer Name</button></th>
  <th><button type="button" class="sort-btn" data-sort="status">Status</button></th>
  <th><button type="button" class="sort-btn" data-sort="comments">Comments</button></th>
</tr></thead>
```

- `type="button"` prevents any form-submit semantics; native button gives
  keyboard activation and `:focus-visible` styling (`public/styles.css:10`).
- No `aria-label` on the buttons: the accessible name must remain exactly the
  visible header word (label-in-name). Sort state is conveyed by `aria-sort`
  on the `<th>`, set by JS (§4.3); inactive `<th>`s carry no `aria-sort`.
- Rows, `#today-table`, `#today-body`, empty-state, filters, tiles, detail
  panel markup: untouched.

### 4.3 `public/app.js` — state, sort helper, render hook, wiring

1. **State** (extend the `state` literal, `public/app.js:11-16`):
   `sortKey: null, sortDir: 'asc'` — in-memory only, never persisted.
2. **Sort configuration + comparator** next to `filtered()` (`:114-122`):
   a key→accessor map for the five keys in §4.1, one shared
   `Intl.Collator` per comparison flavour, and a pure `sortRows(rows)` helper
   implementing §4.1 (empty-last, direction, ascending tie-break). `filtered()`
   itself is **not** modified (it stays a pure filter; its name/semantics are
   relied on elsewhere conceptually and by static tests).
3. **Render hook:** in `renderTable()` (`:142`), change `const rows = filtered();`
   to pass the result through `sortRows(...)`. Because every path that changes
   the visible set already ends in `renderTable()` — search `:474`, status
   `:475`, interviewer `:476`, tiles `:134-138`, live `refresh()` `:230` — the
   active sort then (a) composes with all filters, (b) survives SSE/polling
   refreshes without any extra plumbing, and (c) is never applied by
   `updateTimers()` (`:168-183`), so the 1 s tick can never reorder rows under
   the user. `renderTiles()`, `refresh()`, `openDetail()`/`renderDetail()`,
   toasts: untouched.
4. **Indicator sync:** one idempotent `syncSortHeader()` that, for each of the
   five `<th>`s, sets `aria-sort="ascending"|"descending"` on the active column
   and removes the attribute from the other four. The CSS arrow (§4.4) keys
   off `aria-sort`, so AT state and visual state share a single source of truth
   and cannot drift. Header DOM is never re-rendered by `renderTable()`
   (it rewrites only `#today-body`), so button focus survives re-sorts.
5. **Toggle wiring, bound once** in the bootstrap/wiring section near
   `:474-476` (not inside `renderTable()`, to avoid duplicate listeners):
   click on `.sort-btn` → if `data-sort` equals current `sortKey`, flip
   `sortDir`; otherwise set `sortKey = data-sort`, `sortDir = 'asc'`; then
   `syncSortHeader()` + `renderTable()`. No third-click clear.
6. **Reset on re-login:** clear `sortKey`/`sortDir` and re-sync the header in
   `showLogin()` (`:70-75`) so the next login starts from server order, per
   "restored only by reload/re-login". Page reload resets via the fresh
   `state` literal. `refresh()`/`applyMeta()` must **not** reset sort state.

### 4.4 `public/styles.css` — minimal additions

- `.sort-btn` reset so the header looks identical to today except for
  affordance: `background:none; border:none; padding:0; font:inherit;
  font-weight:inherit; text-align:left;` (global `button{cursor:pointer}`,
  `public/styles.css:7`, already applies; keep the `:focus-visible` outline
  from `:10` — do not remove it).
- Arrow via CSS-generated content keyed off the `aria-sort` attribute, e.g.
  `#today-table th[aria-sort="ascending"]::after{content:" ▲"}` /
  `[aria-sort="descending"]::after{content:" ▼"}` (plus a muted colour).
  Generated content is not part of `textContent`/accessible name, so it cannot
  break header-word assertions, and `aria-sort` remains the AT-facing state.
- No layout, tile, badge, row, or detail-panel styling changes.

### 4.5 `test/api.test.js` — implementer-stage test updates

- **AC1 parser fix (required, same change):** the regex at `:75`
  (`/<th>([^<]+)<\/th>/g`) cannot match `<th><button…>` markup. Update it to
  capture each `<th>…</th>` block, strip inner tags, trim, and assert the same
  five strings in the same order — preserving the contract (visible words +
  order) while tolerating buttons/attributes. The server-order assertion at
  `:122-123` stays valid and unchanged (server untouched).
- **New sorting coverage** in the repo's existing static-contract style
  (cf. `:758-794`): served HTML contains five `.sort-btn` buttons with the five
  `data-sort` keys and header words intact; `app.js` contains the sort state,
  key map, `aria-sort` sync, desc/asc toggle, and reset-on-login wiring; no
  `localStorage` persistence of sort; audit-table markup untouched.
  (Logic-level asc/desc/tie/empty behaviour is verified manually per §6 —
  `public/app.js` is a browser script with top-level DOM wiring and no module
  exports, so a Node unit import is not available without a refactor, which is
  out of proportion for this feature.)

### 4.6 Files explicitly NOT modified

| File | Reason |
| --- | --- |
| `src/server.js`, `src/store.js`, domain/seed files | DTO already carries every sort field (`src/server.js:175-196`); server order (`:384`) is the required default. No API/DTO/data change permitted. |
| `public/app.js` — `refresh()`, `updateTimers()`, `renderTiles()`, `renderDetail()`/audit table, `toastFor()`, `badgeHtml()`, `filtered()` body | All preserved by design (§4.3.3); sorting hooks only into `renderTable()`'s row list. |
| `package.json`, `data/**` | No dependencies, no persisted state. |

## 5. Implementation plan (for the implementer stage — not executed here)

1. **Markup:** edit only the `<thead>` row at `public/index.html:70` per §4.2.
   Confirm the five visible words/order are unchanged.
2. **State + comparator:** add `sortKey`/`sortDir` to `state`
   (`public/app.js:11-16`); add the key→accessor map and pure `sortRows()`
   beside `filtered()` implementing §4.1 exactly (raw fields, collators,
   empty-last-both-directions, ascending `scheduled_start`→`id` tie-break,
   copy-not-mutate).
3. **Render hook:** route `renderTable()`'s rows (`:142`) through `sortRows()`.
   Verify no other caller/renderer needs any change.
4. **Header sync + wiring:** add `syncSortHeader()` (sole writer of `aria-sort`);
   bind the five header buttons **once** in the bootstrap section with the
   §4.3.5 toggle rules; call `renderTable()` after each toggle.
5. **Reset:** clear sort state + re-sync in `showLogin()` (`:70-75`).
6. **CSS:** `.sort-btn` reset + `aria-sort`-keyed arrows in
   `public/styles.css` (§4.4); confirm focus outline remains visible.
7. **Tests:** update the AC1 parser (`test/api.test.js:72-77`) and add the
   static-contract sorting assertions (§4.5). Run `npm test` and the manual
   matrix (§6). Diff must be confined to `public/index.html`, `public/app.js`,
   `public/styles.css`, `test/api.test.js`.
8. **Rollback:** reverting those four files fully restores today's behaviour;
   there is no server/data state to unwind.

## 6. Verification plan

### Automated

- `npm test` (`node --test test/api.test.js test/domain.test.js`,
  `package.json:13`) passes, including: updated AC1 five-header assertion,
  server-order assertion (`test/api.test.js:122-123`), static-contract test
  (`:758-771`), and the new sorting assertions (§4.5).
- Grep guards: header words/order intact in served HTML; `data-sort` keys are
  exactly the five in §4.1; no `localStorage` sort persistence; audit-table
  markup (`public/app.js:372`) byte-unchanged; `src/**` untouched in diff.

### Manual (dashboard, each role: `hr1`, `sec1`, `int1` per `public/index.html:20`)

1. **Default:** on load, order = server order (by scheduled start); no arrow,
   no `aria-sort` anywhere.
2. **Per column** (all five): first click sorts ascending (▲, `aria-sort=
   "ascending"`); second click on the same header reverses (▼, `"descending"`);
   clicking a different header makes it active ascending and clears the old
   arrow/`aria-sort`. Spot-check semantics: ID numeric-aware (`CAN-2` before
   `CAN-10`); names case-insensitive (`alice` vs `Bob`); Status grouped by
   status label, **not** by duration/Overrun suffix; Comments: interviews with
   no comment last in **both** directions; equal values keep scheduled-start ↑.
3. **Composition:** with a sort active, search / status filter / interviewer
   filter / status tile still filter correctly and preserve the sort within
   the visible subset; clearing filters restores the full sorted list.
4. **Live behaviour:** trigger an SSE refresh (status change in a second
   session / overrun alert) and the 60 s resync — sort order and indicator
   persist, no jump on the 1 s timer tick; row click still opens the correct
   detail panel; toasts unaffected.
5. **Keyboard/AT:** Tab reaches each header button with a visible focus ring;
   Enter/Space toggles sort; accessibility tree shows `aria-sort` only on the
   active columnheader and the accessible name remains the bare header word.
6. **Reset:** reload → server order, no indicator. Log out → log back in →
   server order, no indicator.
7. **Role check:** as SECURITY, Comments sorting is inert-but-stable (all
   comment values empty → tie-break order), and no comment text is exposed.

## 7. Constraints

- **Frozen header contract:** visible words `ID`, `Candidate Name`,
  `Interviewer Name`, `Status`, `Comments` — text, order, and count — are
  unchanged (`public/index.html:70`; `test/api.test.js:72-77` as updated in §4.5).
- **Client-only:** no server/API/DTO/store change; pool of sortable values is
  exactly what the existing DTO sends (`src/server.js:175-196`). Sort choice
  is session-memory only (`state`), never persisted.
- **Single-column toggle model:** one active key; same-key click flips
  direction; new-key click starts ascending; no clear-sort state.
- **Default-order preservation:** pre-click order remains
  `scheduled_start` ↑ then `id` ↑ (`src/server.js:384`); sorting must copy,
  never mutate `state.interviews`.
- **Sort-after-filter:** sorting applies to the filtered subset only; filter
  semantics (`public/app.js:114-122`) and tile counts are unaffected.
- **Live-behaviour freeze:** SSE/polling refresh, 1 s tick, detail panel,
  audit table, and toasts behave exactly as today; rows never reorder on tick.
- **No-leak constraint:** sort keys come solely from the DTO, so SECURITY's
  hidden comments (`src/server.js:169`) cannot be inferred from order beyond
  uniform emptiness.
- **No-build / no-dependency constraint:** vanilla HTML/CSS/JS served from
  `public/`; built-in collators only.

## 8. Risks

- **Riskiest part — sorting the rendered cell instead of the raw field:**
  three of five columns render composite text (Status badge with live timer +
  Overrun/Flagged at `public/app.js:101-105`; Candidate Name + schedule
  caption/round at `:154`; Comments truncated to 80 chars with `—` for empty
  at `:150-157`). A naive implementation (sorting DOM text, `localeCompare` on
  the badge HTML, or sorting `state.interviews` in place) produces visibly
  wrong order that changes every second, or permanently destroys the server
  default order. Mitigation: the §4.1 raw-field accessor map, copy-not-mutate
  rule, empty-last handling, and the per-column manual checks in §6.2 (Status
  not ordered by duration; Comments empties last both ways).
- **AC1 test brittleness:** accessible header markup (`<button>` inside `<th>`,
  `aria-sort` attributes) breaks the existing `<th>([^<]+)</th>` parser at
  `test/api.test.js:75`. Shipping markup without the §4.5 parser update fails
  the suite; shipping click-only bare `<th>`s to avoid the parser fails
  keyboard/AT requirements. Mitigation: update the parser to strip inner tags
  in the same change (contract preserved); if AC1 is ruled byte-immutable, fall
  back to the JS-enhancement alternative in §3.
- **Sort lost on live refresh:** if sorting is applied outside the
  `renderTable()` path (DOM reorder, or sorting once after fetch), the next
  SSE/poll `refresh()` (`public/app.js:230`) silently resets the order.
  Mitigation: §4.3.3 render-path hook; verify in §6.4.
- **Focus loss / duplicate listeners:** re-binding header handlers per render
  or re-creating header DOM would drop keyboard focus mid-tab-sequence.
  Mitigation: static header buttons bound once (§4.3.5); `renderTable()` only
  rewrites `#today-body`.
- **Ambiguous collation expectations:** Status alphabetical vs lifecycle order,
  ID numeric vs lexicographic, comments empty-last vs pure reversal, and
  full-vs-truncated comment text are judgement calls (§9). All are concentrated
  in the one comparator/accessor map, so correcting any of them is a one-place
  change — but they must be confirmed against the BA's full text before
  implementation locks them in.

## 9. Assumptions to confirm / traceability

Assumed where the BA text available to the Architect was truncated after the
toggle/default-order decisions; each is isolated to §4.1 and cheap to flip:

| # | Assumption chosen | Alternative |
| --- | --- | --- |
| A1 | Status sorts alphabetically by raw status label | Lifecycle order of `renderTiles()` (`public/app.js:125`) |
| A2 | ID uses numeric-aware collation (`CAN-2` < `CAN-10`) | Plain lexicographic |
| A3 | Empty comments last in both directions | Pure reversal (empties first when descending) |
| A4 | Comments key = full latest-comment text (display truncates at 80) | Sort by truncated display text |
| A5 | Tie-breaker always `scheduled_start` ↑, `id` ↑, even when descending | Reverse tie-break with direction |
| A6 | No indicator/`aria-sort` before first click; `aria-sort` attribute removed (not `"none"`) on inactive headers | `aria-sort="none"` |

| BA requirement | Satisfied by | Verified by |
| --- | --- | --- |
| Sort all five visible columns of Today's Interviews | §4.1 key map + §4.3.3 render hook | §6 manual per-column checks; new static tests §4.5 |
| Single-column toggle (asc → desc → asc; new column starts asc; no clear) | §4.3.5 wiring | §6.2, §6.5 |
| Default (pre-click) order unchanged = server order | §4.1 rule 1; no server change | `npm test` server-order assert (`test/api.test.js:122-123`); §6.1 |
| Indicator + accessibility state on active column | §4.2 buttons, §4.3.4 `aria-sort` sync, §4.4 CSS arrows | §6.2, §6.5 |
| Search/filters/tiles/live-refresh/timers/detail preserved | §4.3.3 hook placement; §4.6 untouched files | §6.3, §6.4; existing suite |
| No persistence; reload/re-login restores default | §4.3.1/§4.3.6 | §6.6; grep guard §6 |
| Audit table & other surfaces out of scope | §1 non-goals; §4.6 | Grep/diff guards §6 |
