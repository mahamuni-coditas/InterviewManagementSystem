# Technical Design: Move 'Logout' Button to Top-Right Corner

Status: Architecture / planning only. No implementation in this document.
Ticket scope: horizontal placement only, inside the existing authenticated
app header. Behaviour, visibility rules, and styling are otherwise frozen.

## 1. Goal and non-goals

### Goal

Reposition the existing **Log out** button (`#logout-btn`) to the far-right
end of the existing application header (the top bar inside `#app-view`), so
its right edge aligns with the header's existing right padding on wide
viewports and it stays in the header's top-right region on narrow ones.

### Non-goals (explicitly out of scope)

- No change to authentication, session handling, or the
  `POST /api/auth/logout` API (`public/app.js:473`, `src/server.js:344-350`).
- No change to the button label (`Log out`), its colour/size, a confirmation
  dialog, an avatar, or a dropdown menu.
- No Logout button added to the login view (`#login-view`,
  `public/index.html:10-22`).
- No floating/absolute element outside the header, and no redesign of the
  header beyond this button's horizontal placement — in particular the
  title, `#header-meta`, and `#current-user` stay where they are.

## 2. Current state (grounded in the codebase)

| Item | Location | Current behaviour |
| --- | --- | --- |
| Logout button element | `public/index.html:29` (`<button id="logout-btn" type="button">Log out</button>`), last child of `<header>` (`public/index.html:25-30`) | Already the **last** item in DOM order, after `<h1>` (line 26), `#header-meta` (line 27), and `#current-user` (line 28). There is exactly one such button in the UI. |
| Header layout | `public/styles.css:11` | `header { display:flex; gap:1rem; align-items:center; flex-wrap:wrap; padding:.8rem 1.2rem; ... }` — a left-aligned flex row with **no** `justify-content` and **no** auto margins, so items pack from the left and the button sits left/centre on wide screens. |
| Button base styling | `public/styles.css:7` (`button { ... }`), `:10` (`:focus-visible`) | Shared button appearance and visible focus outline; both must be retained unchanged. |
| Click behaviour | `public/app.js:473` | `$('#logout-btn').addEventListener('click', ...)` → `POST /api/auth/logout`, then `showLogin()`. Selection is by id, so placement changes must preserve `id="logout-btn"`. |
| Visibility rules | `public/app.js:70-76` (`showLogin`/`showApp` toggle `hidden` on `#login-view`/`#app-view`); `#current-user` text set at `public/app.js:467` and `:519`; `#header-meta` text set at `public/app.js:231` | The button is visible only because it lives inside `#app-view`; it must not be moved into `#login-view` or made independently visible/hidden. |
| Logout endpoint | `src/server.js:344-350` | Destroys the session, clears the `sid` cookie, returns `{ok:true}`. Out of scope; untouched. |
| Existing test coverage | `test/api.test.js:652-664` (logout invalidates session at API level); `test/api.test.js:758-771` (static-UI contract — asserts presence of `search`/`status-filter`/`interviewer-filter`/`tiles`/`empty-state` ids, **not** `logout-btn`, and no layout/CSS assertion) | No automated test currently pins the button's position; `npm test` passing is necessary but not sufficient — browser geometry checks are required (§6). |

## 3. Technology choices

No new technology is introduced. This is a one-rule CSS placement change
within the existing stack:

- **Frontend:** the existing dependency-free static HTML/CSS/vanilla JS in
  `public/` (`index.html`, `app.js`, `styles.css`), per `package.json`
  (CommonJS, Node >= 18, no build tooling, no bundler).
- **Layout mechanism:** the header's existing **flexbox** row
  (`public/styles.css:11`). An auto margin is the idiomatic flexbox way to
  push one item to the far end while keeping the others left-packed, and it
  composes with the header's existing `gap:1rem` (minimum spacing) and
  `flex-wrap:wrap` (narrow-viewport behaviour). No framework, utility-CSS,
  grid restructure, or JavaScript repositioning is warranted.
- **Backend:** unchanged. `src/server.js` serves `public/` as-is; no API,
  route, data-model, or configuration change is needed or permitted.

## 4. Component / file-level approach

### 4.1 Chosen approach (exactly one file, one CSS rule)

Add a single rule in `public/styles.css`, adjacent to the existing header
rules (after `header h1 { ... }` at line 12):

```css
#logout-btn { margin-left: auto; }
```

Why this works, with no other change:

- The button is **already the last flex item** in DOM order
  (`public/index.html:29`), so no HTML move is needed — and moving it would
  needlessly risk tab order, the single-instance requirement, and the
  `public/app.js:473` id selector for zero benefit.
- In a flex row, `margin-left: auto` absorbs all free space to the button's
  left, pushing it flush against the header's right content edge — i.e. its
  right edge sits exactly at the header's existing `padding-right: 1.2rem`
  (`public/styles.css:11`). This satisfies "top-right corner … aligned to
  the header's right edge with padding consistent with the header's existing
  padding" **without** introducing any new offset value.
- The existing `gap: 1rem` still guarantees minimum spacing between
  `#current-user` and the button; on wide screens the auto margin takes the
  surplus, on narrow screens `flex-wrap: wrap` lets the button drop to a
  second, still right-aligned line inside the header instead of overflowing
  or clipping (see §7/§8 for this trade-off).
- DOM/tab order is unchanged (title → meta → current-user → Log out), the
  native `<button type="button">` with visible text `Log out` is unchanged,
  and the `:focus-visible` outline (`public/styles.css:10`) is unaffected —
  so accessibility requirements hold by construction.

### 4.2 Files explicitly NOT modified

| File | Reason |
| --- | --- |
| `public/index.html` | The button already sits last in the header (`:29`); its `id`, `type`, and label are the JS/accessibility contract. Moving markup is unnecessary churn. |
| `public/app.js` | Click handler (`:473`), `showLogin`/`showApp` visibility (`:70-76`), and `#current-user`/`#header-meta` population (`:231`, `:467`, `:519`) already satisfy FR-3/FR-4. Touching them risks a behaviour regression for zero benefit. |
| `src/**` (server, domain, store) | Logout is a pure placement change; `POST /api/auth/logout` (`src/server.js:344-350`) is out of scope. |
| `data/**`, `package.json` | No data or dependency impact; no build step exists to update. |
| `test/**` (by the implementer, unless a test update is separately agreed) | Existing tests must keep passing unmodified; see §6 for the verification approach and an optional targeted assertion. |

### 4.3 Alternatives considered and rejected

- **`justify-content: space-between` / `flex-end` on `header`.**
  Rejected: it would spread *all* header items (title/meta/current-user)
  across the row or pack everything right, moving elements the ticket says
  to leave alone. A wrapper `<div>` grouping the left items plus
  `space-between` would work, but requires HTML restructuring and risks
  disturbing ids/text set from `public/app.js` — strictly more invasive than
  the auto margin.
- **Grouping `#current-user` with the button on the right** (both pushed
  right, e.g. via a wrapper or `margin-left:auto` on `#current-user`).
  Rejected: the requirement moves only the Logout button and says to keep
  `header-meta`/`current-user` "visible and uncluttered" where they are;
  relocating the user label is redesign beyond scope.
- **Absolute/fixed positioning** (`position:absolute; top/...; right:...`
  inside a relatively-positioned header, or a floating button).
  Rejected: explicitly contrary to the assumption that "top-right" means the
  right end of the header, not a floating element; it risks overlapping the
  title/meta on narrow screens, needs new offset/z-index values, and breaks
  silently if header height changes with wrapping.
- **`float: right`.** Rejected: floats and flex items do not compose (float
  is ignored on flex items), so it would be a no-op or force a layout-mode
  change — the wrong tool for a flex container.
- **Moving the button node in the DOM** (e.g. re-appending it last — it
  already is — or relocating it after `</header>`). Rejected: out-of-header
  placement violates the assumptions, and any DOM move risks tab-order and
  single-instance regressions for no visual gain over the CSS-only fix.

## 5. Implementation plan (for the implementer stage — not executed here)

1. **Locate and confirm the "before" state.** Open `public/index.html:25-30`
   (confirm `#logout-btn` is the last header child), `public/styles.css:11`
   (confirm the flex header and its `gap`/`padding`/`flex-wrap`), and
   `public/app.js:473` (confirm the id-based click handler). Optionally
   record the button's current rendered position at desktop width.
2. **Add the one CSS rule.** In `public/styles.css`, next to the other
   header rules, add exactly `#logout-btn { margin-left: auto; }`. Do not
   alter the `header` rule, the shared `button` rule (`:7`), or
   `:focus-visible` (`:10`); do not add positioning, float, width, or
   colour properties.
3. **Scope guard.** Inspect the diff and grep to confirm:
   - only `public/styles.css` changed, by the single added rule;
   - `public/index.html` still contains exactly one `id="logout-btn"`,
     still `<button type="button">Log out</button>`, still inside
     `#app-view`'s `<header>`;
   - `public/app.js` and `src/**` are untouched (one grep for `logout-btn`
     should show only the known occurrences: `index.html:29`, `app.js:473`).
4. **Verify (see §6).** Run the existing test suite and the browser checks
   at desktop and narrow widths, for each role.
5. **Rollback path.** If anything regresses, deleting the single added rule
   fully restores the prior layout; there is no markup, script, API, or data
   state to unwind.

## 6. Verification plan

### Automated

- Run the project's test command (`npm test`, i.e.
  `node --test test/api.test.js test/domain.test.js` per `package.json:13`)
  and confirm all existing tests pass — notably the API-level logout test
  (`test/api.test.js:652-664`).
- Grep `public/` to confirm: exactly one `id="logout-btn"` occurrence (in
  `public/index.html:29`), the `#logout-btn` rule with `margin-left: auto`
  present in `public/styles.css`, and no second/copy button anywhere.
- Optional, if the team wants regression coverage: one targeted assertion
  that the served HTML contains exactly one `logout-btn` button inside the
  header and that `styles.css` carries the auto-margin rule for it.
  (Decision left to the implementer stage; not required by the FRs, and any
  such test must be scoped so it cannot false-positive on other ids.)

### Manual (browser, signed in — repeat per role: HR, SECURITY, INTERVIEWER)

1. **Desktop width (e.g. 1280–1440px):** the Log out button's right edge is
   flush with the header's right padding (`1.2rem` from the header's right
   edge), on the same row as the `Today's Interviews` title; title,
   `#header-meta`, and `#current-user` remain fully visible and unobscured.
2. **Single instance / view scoping:** exactly one Log out button is
   visible; after logging out (login view shown) no Log out button is
   visible anywhere.
3. **Behaviour regression:** clicking Log out still calls
   `POST /api/auth/logout`, ends the session, and shows the login view —
   identical for HR, Security, and Interviewer users; role-gated controls
   (e.g. create/CSV toggles) behave as before.
4. **Keyboard/accessibility:** Tab reaches the button in the same order as
   before (it is the last header control), the `:focus-visible` outline is
   visible, and Enter/Space activates logout; the accessible name remains
   the visible text `Log out`.
5. **Narrow/mobile widths (≈320–400px):** the button remains visible within
   the header's top-right region (wrapping to a second, right-aligned line
   inside the header is acceptable per `flex-wrap`), does not overlap or
   obscure the title/`header-meta`/`current-user`, and causes no horizontal
   overflow, scrollbar, or clipping. Resize continuously between widths to
   confirm there is no intermediate width where items collide.

## 7. Constraints

- **Placement-only constraint:** only horizontal placement changes. The
  button's `id="logout-btn"`, `type="button"`, label `Log out`, location
  inside `#app-view`'s `<header>`, and base styling (`public/styles.css:7`)
  are frozen.
- **Single-instance constraint:** exactly one Logout button in the UI, at
  the new position; no copy at the old position, none on `#login-view`.
- **Behaviour-freeze constraint:** `public/app.js:473` click → logout →
  login-view flow, the `showLogin`/`showApp` visibility rules
  (`public/app.js:70-76`), and `POST /api/auth/logout`
  (`src/server.js:344-350`) must not change. Works identically for HR,
  Security, and Interviewer roles.
- **Padding-consistency constraint:** alignment must come from the header's
  existing `padding: .8rem 1.2rem` (`public/styles.css:11`) — no new
  top/right offset values, no absolute/fixed positioning, no floating
  element over page content.
- **Responsive constraint:** at narrow widths the button must stay visible
  in the header's top-right region without overlapping the title,
  `header-meta`, or `current-user`, and without horizontal overflow or
  clipping. The existing `flex-wrap: wrap` is the mechanism; do not defeat
  it with `nowrap`, fixed widths, or absolute positioning.
- **No-build / no-dependency constraint:** the app is served straight from
  `public/`; the change must not introduce frameworks, assets, or build
  steps.
- **Accepted trade-off:** on narrow viewports the button may wrap below the
  title row (still right-aligned, still inside the header). This is the
  requirements' "top-right region" reading and is preferable to squeezing
  or overlapping; it must be confirmed visually (§6.5), not "fixed" with
  absolute positioning.

## 8. Risks

- **Riskiest part — narrow-viewport wrap behaviour:** `margin-left: auto`
  inside a `flex-wrap: wrap` header right-aligns the button on whatever
  line it lands; at ≈320–400px it may drop to a second line rather than
  sharing the title row. That satisfies the stated responsive requirement
  ("visible within the header's top-right region"), but it is the one place
  a literal "top-right corner" reading could be disputed, and it is also
  where a careless variant (`nowrap`, fixed widths, absolute positioning)
  would cause overlap/overflow/clipping of the title, `header-meta`, or
  `current-user`. Mitigation: keep the header's existing wrap behaviour,
  change nothing but the one rule, and verify at 320px and intermediate
  widths (§6.5) before accepting.
- **Wrong-mechanism risk:** reaching for absolute positioning, floats, or
  `justify-content` restructuring (see §4.3) would either no-op, move
  protected header items, or break the responsive/layout contract while
  looking correct at desktop width. Mitigation: the single auto-margin rule
  and the scope-guard diff in §5.3.
- **Contract-damage risk:** editing markup could disturb `id="logout-btn"`
  (breaking the `public/app.js:473` handler) or duplicate the button
  (violating single-instance). Mitigation: the plan touches no markup at
  all; grep confirms exactly one occurrence remains.
- **Verification-gap risk:** no automated test pins layout (existing
  coverage is API-level logout plus a static-id contract that does not
  include `logout-btn`), so `npm test` alone cannot prove the button moved.
  Mitigation: the browser geometry, per-role click, keyboard, and
  narrow-width checks in §6 are mandatory, not optional. Beyond this, the
  technical risk is minimal: one declarative CSS rule, no code path, data,
  API, or styling touched, trivially revertible.

## 9. Acceptance criteria traceability

| Requirement | Satisfied by | Verified by |
| --- | --- | --- |
| FR-1: button at top-right of header, aligned to right edge with existing header padding, for every role | `#logout-btn { margin-left: auto; }` in the existing flex header (§4.1) | Manual geometry check per role, §6.1; `npm test` |
| FR-2: exactly one Logout button, none left at the old position | CSS-only move; markup untouched, button already last/only (§4.1-4.2) | Grep single-occurrence check, §6; visual §6.2 |
| FR-3: not displayed on the login view | Button stays inside `#app-view`; `showLogin`/`showApp` untouched (§4.2) | Manual check after logout, §6.2 |
| FR-4: click behaviour preserved (`POST /api/auth/logout` → session ends → login view) | No change to `public/app.js:473` or `src/server.js:344-350` (§4.2) | Manual click test per role, §6.3; API test `test/api.test.js:652` |
| FR-5: role-based functionality (HR / Security / Interviewer) unaffected | No role-gating code touched (§4.2) | Per-role manual regression, §6.3 |
| NFR — accessibility (native button, focusable, visible label) | `id`/`type`/label/DOM order unchanged; `:focus-visible` (`styles.css:10`) untouched (§4.1) | Keyboard check, §6.4 |
| NFR — responsive (visible top-right, no overlap/overflow/clipping) | Auto margin + existing `flex-wrap`/`gap`/padding (§4.1) | Narrow-width checks, §6.5 |
| NFR — no regression to login/logout API or session handling | Backend and handler explicitly untouched (§4.2) | `npm test`; scope-guard diff, §5.3 |
