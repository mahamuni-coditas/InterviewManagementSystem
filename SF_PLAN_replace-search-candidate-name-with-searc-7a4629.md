# Technical Design: Replace 'Search Candidate Name' with 'Search'

Status: Architecture / planning only. No implementation in this document.
Ticket scope: presentation (label-text) change to the Today's Interviews search field only.

## 1. Goal and non-goals

### Goal

Present the existing search input on the Today's Interviews dashboard with the
short, generic word **Search** instead of wording that refers to candidate
names, in both its visible placeholder and its accessible name.

### Non-goals (explicitly out of scope)

- No change to what the search matches: candidate name or candidate ID only.
- No change to how filtering works (live filtering, trimming, case handling,
  combination with other filters).
- No change to any other label, column header, form field, button, tile, or
  page element — in particular not the `Candidate Name` table column header
  and not the create-form `Candidate name` label.
- No new visible `<label>` element, submit button, icon, layout change, or
  search-expansion feature (e.g. searching interviewer, status, or comments).

## 2. Current state (grounded in the codebase)

| Item | Location | Current behaviour |
| --- | --- | --- |
| Search input element | `public/index.html:35` (`<input id="search" type="search">` inside `#filters`, `public/index.html:34-44`) | Placeholder reads `Search candidate name or ID`; `aria-label` reads `Search by candidate name or ID`. Note: the ticket's quoted string "Search Candidate Name" is a paraphrase — that exact string does not occur verbatim in the code. |
| Live-filter wiring | `public/app.js:474` | Listener on the `input` event of `#search`; updates search state and re-renders the table on every keystroke. No submit/Enter step. |
| Matching semantics | `public/app.js:114-122` (`filtered()`) | Query is trimmed and lower-cased, then matched as a case-insensitive substring against candidate name **or** candidate ID only; AND-combined with the status filter and the interviewer filter; empty/whitespace-only query imposes no constraint. |
| Protected look-alikes | `public/index.html:70` (table header `Candidate Name`), `public/index.html:49` (create-form label `Candidate name`) | Must remain untouched; they are not the search label. |
| Static serving | `src/server.js:19`, `src/server.js:708-713` | Existing Node server serves `public/` directly, `index.html` as the fallback. No build step. |
| Existing test coverage | `test/api.test.js:762` asserts the page contains `id="search"` (among other ids); no test currently asserts the search placeholder or aria-label text | The `id="search"` contract must be preserved. New expected strings are not yet covered by tests (see Verification). |

## 3. Technology choices

No new technology is introduced. This remains a one-line presentation_string
change within the existing stack:

- **Frontend:** the existing dependency-free static HTML/CSS/vanilla JS in
  `public/` (`index.html`, `app.js`, `styles.css`), as defined by
  `package.json` (CommonJS, Node >= 18, no build tooling, no bundler).
- **Backend:** unchanged. The Node server in `src/` serves `public/` as-is;
  no API, route, data-model, or configuration change is needed or permitted.
- **No new dependencies, frameworks, i18n/string-resource extraction, or
  templating changes.** Both candidate strings live inline on the single
  input element today, and the requirement is an exact literal (`Search`),
  so introducing a strings layer would be unjustified scope creep.

## 4. Component / file-level approach

### 4.1 File to modify (exactly one)

`public/index.html` — the `#search` input at line 35 only. Two attributes on
that one element change; everything else on the element and in the file stays
byte-identical:

| Attribute on `#search` (`public/index.html:35`) | Current value | New value |
| --- | --- | --- |
| `placeholder` (visible text, FR-1) | `Search candidate name or ID` | `Search` |
| `aria-label` (accessible name, FR-1) | `Search by candidate name or ID` | `Search` |

Unchanged on the same element: `id="search"` and `type="search"`. The id is
load-bearing: `public/app.js:474` selects `#search`, and `test/api.test.js:762`
asserts its presence. The type keeps native search-input semantics (including
its built-in clear affordance in browsers that provide one).

### 4.2 Files explicitly NOT modified

| File | Reason |
| --- | --- |
| `public/app.js` | Filtering semantics (`filtered()`, lines 114-122) and the `input` listener (line 474) already satisfy FR-2; touching them risks a behaviour regression for zero benefit. |
| `public/styles.css` | No styling change is required; size/layout of the field is unchanged. |
| `src/**` (server, domain, store) | Search is client-side only; no API or data change. |
| `data/**`, `package.json` | No data or dependency impact. |
| `test/**` (by the implementer, unless a test update is separately agreed) | Existing tests must keep passing unmodified; see Verification for the optional targeted assertion. |

### 4.3 Alternatives considered and rejected

- **Placeholder-only change.** Rejected: it would leave the accessible name
  (`aria-label`) describing candidate-name/ID search, violating FR-1's
  consistency requirement and leaving stale wording discoverable by
  assistive-tech users (and by simple string checks).
- **Adding a visible `<label>` element** (e.g. wrapping or linking a label
  reading "Search"). Rejected: larger than the requested change, alters the
  filter-bar layout, and duplicates the accessible name unless the
  `aria-label` is also removed — more moving parts for a label-text ticket.
- **Broadening the match** (searching interviewer/status/comments too)
  because the generic word "Search" might imply "search everything".
  Rejected: FR-2 explicitly preserves name-or-ID-only matching; the generic
  label is a presentation request, not a semantics request.
- **Global find-and-replace of candidate-name wording.** Rejected: it would
  corrupt the protected `Candidate Name` column header
  (`public/index.html:70`) and the `Candidate name` form label
  (`public/index.html:49`), violating FR-3. The change must be targeted at
  the `#search` element only.

## 5. Implementation plan (for the implementer stage — not executed here)

1. **Locate and confirm.** Open `public/index.html:35`; confirm the element
   is `<input id="search" type="search" ...>` inside `#filters` and record
   its current `placeholder` / `aria-label` values as the "before" state.
2. **Edit the two attributes in place.** Set both `placeholder` and
   `aria-label` to exactly `Search` (capital S, no trailing words or
   punctuation). Preserve `id`, `type`, attribute order conventions, and all
   surrounding markup. Diff must show a single-line change in one file.
3. **Scope guard.** Re-inspect the diff (and grep) to confirm:
   - `public/index.html:70` still reads `Candidate Name`;
   - `public/index.html:49` still reads `Candidate name`;
   - no other file changed (especially `public/app.js`).
4. **Verify (see §6).** Run the existing test suite and the manual checks.
5. **Rollback path.** If anything regresses, reverting the single line in
   `public/index.html` fully restores prior behaviour; there is no data or
   API state to unwind.

## 6. Verification plan

### Automated

- Run the project's test command (`npm test`, i.e.
  `node --test test/api.test.js test/domain.test.js` per `package.json:13`)
  and confirm all existing tests pass — notably the page-structure assertion
  at `test/api.test.js:762` that `id="search"` is present.
- Grep the served page source for the exact new strings on the `#search`
  element (`placeholder="Search"`, `aria-label="Search"`), and confirm the
  old strings (`Search candidate name or ID`,
  `Search by candidate name or ID`) no longer appear anywhere in `public/`.
- Confirm via grep/diff that `Candidate Name` (`public/index.html:70`) and
  `Candidate name` (`public/index.html:49`) are unchanged.
- Optional, if the team wants regression coverage: add one targeted
  assertion that the served HTML contains the new placeholder/aria-label —
  keeping it scoped to the `#search` element so the protected header/label
  strings cannot false-positive it. (Decision left to the implementer stage;
  not required by FR-1..FR-3.)

### Manual (dashboard, signed in)

1. Placeholder visibly reads exactly `Search` in the filter bar.
2. Screen-reader/accessibility inspection (or devtools accessibility tree)
   shows the field's accessible name as `Search`.
3. Behaviour regression checks (FR-2), all live per keystroke with no
   Enter/submit:
   - substring of a candidate name (mixed case) filters correctly;
   - substring of a candidate ID filters correctly;
   - leading/trailing spaces in the query are ignored;
   - clearing the field (or spaces only) restores all rows allowed by the
     other filters;
   - search AND-combines with the status and interviewer dropdowns;
   - a query matching only an interviewer name does **not** surface rows
     (matching remains name-or-ID only).
4. Visual check: filter bar layout, tiles, buttons, table, and forms are
   otherwise pixel-identical (no new label element or layout shift).

## 7. Constraints

- **Exact-string constraint:** both `placeholder` and `aria-label` must be
  precisely `Search` — capital S, no extra words, ellipsis, or colon.
- **Single-file, single-element constraint:** only the `#search` input in
  `public/index.html` changes; `id="search"` and `type="search"` are part of
  its contract with `public/app.js:474` and `test/api.test.js:762`.
- **Behaviour-freeze constraint:** `public/app.js:114-122` and `:474`
  semantics (trim, case-insensitive substring, name-or-ID only, live
  filtering, AND-combination with other filters) must not change.
- **Accessibility-consistency constraint:** visible placeholder and
  accessible name move together; neither may retain the old wording.
- **No-build constraint:** the app is served straight from `public/` by
  `src/server.js`; the change must not introduce build steps or assets.
- **Accepted UX trade-off:** users lose the hint that ID (as well as name)
  is searchable. This is a deliberate consequence of the requested generic
  label and is accepted by the requirements; it must not be "fixed" by
  re-adding explanatory text anywhere in FR-3-protected UI.

## 8. Risks

- **Riskiest part — scope creep via broad replacement or reinterpretation:**
  a global replace of candidate-name wording (or treating generic "Search"
  as licence to widen matching beyond name-or-ID in `public/app.js`) would
  silently break FR-2/FR-3 — renaming the protected `Candidate Name`
  header/form label or changing filter semantics — while appearing to
  satisfy the ticket. Mitigation: the targeted single-element edit in §4,
  the scope-guard diff/grep step in §5.3, and the negative manual check
  (interviewer-only query must not match) in §6.
- **Partial edit:** updating `placeholder` but forgetting `aria-label`
  leaves inconsistent accessible naming (FR-1 failure). Mitigation:
  treat the two attributes as one atomic edit and verify both strings.
- **Accidental attribute damage:** editing the line could disturb
  `id="search"`/`type="search"`, breaking the `public/app.js:474` listener
  and the `test/api.test.js:762` assertion. Mitigation: preserve all other
  attributes; existing tests cover the id.
- **Hidden-test/string-check sensitivity:** downstream checks may assert
  the exact new strings and the absence of the old ones on this element,
  while also asserting the untouched `Candidate Name` header — hence the
  emphasis on exactness and targeted scope above. Probability low, impact
  contained to this element; **no other meaningful technical risk exists**
  (no code path, data, API, or styling is touched).

## 9. Acceptance criteria traceability

| Requirement | Satisfied by | Verified by |
| --- | --- | --- |
| FR-1: placeholder exactly `Search`; aria-label exactly `Search` | §4.1 two-attribute edit on `#search` | Automated grep of served HTML; manual a11y-tree check |
| FR-2: live filtering, name-or-ID case-insensitive substring, trim, clear-to-all, AND-combination — unchanged | No change to `public/app.js:114-122`, `:474` (§4.2) | Manual regression list §6; `npm test` |
| FR-3: no other UI changes (incl. `Candidate Name` header, `Candidate name` form label) | Single-element edit; protected strings untouched (§4.1-4.2) | Diff/grep scope guard §5.3; visual check §6 |
