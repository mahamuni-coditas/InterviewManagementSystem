# Technical Design Document: Interview Date Column

**Document ID:** SF_PLAN_add-an-interview-date-column-which-shoul-87a3d2  
**Version:** 1.0  
**Date:** 2026-12-12  
**Author:** Architect (AI)

---

## 1. Context and Scope

### 1.1 Problem Statement
Add a dedicated "Date" column to the interview dashboard table that displays the `scheduled_date` value separately from the candidate name column.

### 1.2 Current State
- **Data Model:** `interviews` table already stores `scheduled_date` field (computed from `scheduled_start` using `dateInTz()` in `src/time.js:5-10`)
- **Storage Format:** ISO 8601 date string (`YYYY-MM-DD`), e.g., `"2026-12-11"`
- **Timezone:** Server-configured timezone (default: `Asia/Kolkata`)
- **UI Display:** Date is embedded within the Candidate Name column as part of the `schedCaption()` output (line 109-115 in `app.js`)
- **Data Flow:** `scheduled_start` (UTC epoch) → `dateInTz()` → `scheduled_date` → stored → DTO → UI

### 1.3 Assumptions
1. **No Backend Changes Required:** `scheduled_date` already exists in the data model and API DTO (see `server.js:177`)
2. **Date Format Consistency:** `YYYY-MM-DD` (ISO 8601) is stable and will not change
3. **Timezone Handling:** Server timezone configuration is already working; no new timezone logic needed
4. **No New Database Fields:** Existing `scheduled_date` column suffices; no migrations needed
5. **No Filtering:** User does not require date-based filtering (only display)
6. **Sort Behavior:** Date sort should integrate with existing `sortRows()` logic

---

## 2. Component-Level Design

### 2.1 File/Component Breakdown

#### A. `public/app.js` (Primary Modification)
**Lines to Modify:** 126-132 (SORT_ACCESSORS), 186-209 (renderTable), 1-20 (existing code)

**Changes Required:**

1. **Add Date Column to SORT_ACCESSORS** (lines 126-132)
   - Add `scheduled_date: iv => iv.scheduled_date` accessor
   - **Rationale:** Enables client-side sorting by date using existing `sortRows()` infrastructure

2. **Update renderTable() HTML Structure** (lines 186-209)
   - Insert new `<td>` between Candidate ID and Candidate Name columns
   - Position: After ID cell (`<td>${esc(iv.candidate_id)}</td>`), before Name cell
   - Content: `${esc(iv.scheduled_date)}`
   - **Rationale:** Minimal DOM change; uses existing date field from interview DTO

3. **Update Table Header** (line 70 in `index.html`)
   - Add `<th><button type="button" class="sort-btn" data-sort="scheduled_date">Date</button></th>` between ID and Candidate Name headers
   - **Rationale:** Provides clickable header for sorting; consistent with existing pattern

#### B. `public/styles.css` (Minor Enhancement)
**Lines to Consider:** 34-47 (existing styles)

**Changes Required:**

1. **Date Column Styling** (add after line 34)
   ```css
   .sched-date {
     font-variant-numeric: tabular-nums;
     white-space: nowrap;
   }
   ```
   - **Rationale:** Tabular numbers ensure consistent column width; nowrap prevents wrapping

2. **Optional: Responsive Priority**
   - Consider adding media query to prioritize date column on mobile (if needed per requirements)

#### C. `public/index.html` (Minor Modification)
**Line to Modify:** 70

**Changes Required:**
- Insert new header `<th>` between ID and Candidate Name header buttons

---

### 2.2 Data Flow

```
Backend (server.js:640)
  └─ scheduled_start (UTC epoch) → dateInTz() → scheduled_date (YYYY-MM-DD)
       ↓
API Response (server.js:177 DTO)
  └─ scheduled_date included in all interview DTOs
       ↓
Frontend (app.js)
  └─ Interview record stored in state.interviews
       ↓
Table Render (app.js:186-209)
  └─ scheduled_date accessed via iv.scheduled_date
       ↓
UI Display (index.html:70)
  └─ Rendered as text in dedicated <td>
```

---

## 3. Technology Choices

### 3.1 Existing Stack (No Changes)
- **Frontend:** Vanilla JavaScript (no frameworks)
- **Backend:** Node.js ( Express-style HTTP routes)
- **Data Storage:** JSON-file store (`src/store.js`)
- **Date Handling:** `Intl.DateTimeFormat` with `en-CA` locale (ensures `YYYY-MM-DD` format)

### 3.2 Rationale for Minimal Changes
1. **Leverage Existing Infrastructure:** `scheduled_date` is already computed and stored
2. **No New Dependencies:** Vanilla JS handles all requirements
3. **No Database Migration:** Existing schema sufficient
4. **Sort Reuse:** Existing `sortRows()` and `SORT_ACCESSORS` pattern can be extended

---

## 4. Implementation Plan

### Phase 1: UI Column Addition (High Priority)
**Estimate:** 15-20 minutes

1. Update `public/index.html` line 70
   - Add Date header between ID and Candidate Name
   
2. Update `public/app.js` lines 126-132
   - Add `scheduled_date` accessor to `SORT_ACCESSORS`

3. Update `public/app.js` lines 186-209
   - Insert date `<td>` in table row template

4. Update `public/styles.css` line 34
   - Add `.sched-date` styling for consistent width

### Phase 2: Sorting Validation (Medium Priority)
**Estimate:** 10 minutes

1. Test date sorting behavior
   - Click Date header → sort ascending
   - Click again → sort descending
   - Verify tie-breaker falls back to `scheduled_start` time

2. Verify default sort order unchanged
   - Default should still be by `scheduled_start` time

### Phase 3: Responsive & Cross-Browser Testing (Medium Priority)
**Estimate:** 15 minutes

1. Test on mobile viewport (≤480px width)
   - Ensure date remains visible
   - Verify auto-sizing works (10 characters: `YYYY-MM-DD`)

2. Cross-browser check
   - Chrome/Firefox/Edge: Date rendering
   - Verify `Intl.DateTimeFormat` support (modern browsers only; existing constraint)

### Phase 4: Integration Testing (High Priority)
**Estimate:** 20 minutes

1. Verify data accuracy
   - Date matches `scheduled_start` in configured timezone
   - Edge case: DST boundary dates

2. Sort accuracy
   - Multiple interviews on same date sort by time correctly
   - Date-only comparisons (no time component in sort)

3. Empty/null handling
   - Test with interviews missing `scheduled_date` (should show blank or fallback)

---

## 5. Constraints

### 5.1 Technical Constraints
| Constraint | Impact | Mitigation |
|------------|--------|------------|
| Existing `scheduled_date` field format (`YYYY-MM-DD`) | Low risk | Format is stable; no conversion needed |
| Timezone configuration (`TZ` env variable) | Low risk | Server already handles timezone conversion via `dateInTz()` |
| Client-side only sorting | Medium | Sort uses `Date.parse()` on date string (ISO 8601 is parseable) |
| No database migrations allowed | Low risk | No schema changes required |
| Existing sort infrastructure | Low risk | Can extend `SORT_ACCESSORS` without refactor |

### 5.2 Business Constraints
| Constraint | Impact |
|------------|--------|
| Requirement: "Date should match scheduled date" | Satisfied by existing `scheduled_date` field |
| No date filtering requested | Scope creep avoided |
| No backend changes | Faster deployment, lower risk |

---

## 6. Risk Assessment

### 6.1 Risk Matrix

| Risk | Likelihood | Impact | Mitigation |
|------|------------|--------|------------|
| Timezone misalignment (client vs server) | **High** | Medium | Server computes `scheduled_date`; client only displays (no recalculation) |
| Date sorting order incorrect | Medium | Medium | Test with multiple dates; verify ISO 8601 parse behavior |
| Column width causes overflow on mobile | Medium | Low | Auto-size (10 chars); existing overflow handling in CSS (`overflow-x:auto`) |
| Breaking existing functionality | Low | High | Minimal changes (4 lines in app.js, 1 in index.html, 1 in CSS) |

### 6.2 Riskiest Part

**TIMEZONE MISALIGNMENT** is the highest-risk element.

**Why:**
- The requirement states "date should match the scheduled date"
- `scheduled_date` is computed server-side in the configured timezone (`Asia/Kolkata` default)
- Client receives pre-computed string; no recalculation occurs
- **However:** If timezone configuration is incorrect or user expects local browser timezone, discrepancies may be noticed

**Mitigation Strategy:**
1. Server-side computation is already tested and stable (current production behavior)
2. Client only displays; does not recompute
3. Document timezone in UI header (already present: `TODAY · ${state.tz}`)
4. Test with multiple timezone configurations if supported

---

## 7. Testing Checklist

### 7.1 Unit Tests (if applicable)
- [ ] `SORT_ACCESSORS.scheduled_date` returns correct value
- [ ] `sortRows()` with `sortKey='scheduled_date'` orders correctly
- [ ] Tie-breaker uses `scheduled_start` time

### 7.2 Integration Tests
- [ ] Date column displays correct `YYYY-MM-DD` format
- [ ] Date matches server-computed `scheduled_date` from `scheduled_start`
- [ ] Sorting works (click header → asc/desc toggle)
- [ ] Default sort (by time) unaffected
- [ ] Mobile viewport: date remains visible
- [ ] Empty/null `scheduled_date`: graceful handling

### 7.3 Regression Tests
- [ ] Existing columns (ID, Name, Interviewer, Status, Comments) unchanged
- [ ] Filter/search functionality intact
- [ ] Detail panel still opens correctly
- [ ] Status badges render properly

---

## 8. Rollback Plan

If issues are detected post-deployment:

1. **Immediate:** Revert the following files:
   - `public/app.js` (revert lines 126-132, 197-202)
   - `public/index.html` (revert line 70)
   - `public/styles.css` (remove `.sched-date` rule)

2. **Cache Clear:** Advise users to hard-refresh (`Ctrl+Shift+R` / `Cmd+Shift+R`)

3. **No Database Rollback Required:** No schema changes

---

## 9. Future Considerations

### 9.1 Potential Enhancements (Out of Scope)
1. **Date Filtering:** Add date picker to filter interviews by date range
2. **Date Grouping:** Group rows by date (collapsible sections)
3. **Date Range Selection:** Allow users to view multiple days at once
4. **Export to CSV:** Include date column in downloaded reports

### 9.2 Technical Debt Notes
1. Consider extracting date formatting to reusable `formatDateInTz()` helper (avoid duplication)
2. If more date-based features added, consider backend date range queries (currently only "today" endpoint exists)

---

## 10. Sign-Off

| Role | Name | Date | Status |
|------|------|------|--------|
| Architect | AI | 2026-12-12 | ✅ Design Complete |
| QA Lead | _TBD_ | _TBD_ | ⏳ Testing Pending |
| Dev Lead | _TBD_ | _TBD_ | ⏳ Implementation Pending |

---

**APPROACH:** Add a dedicated Date column by extending existing `SORT_ACCESSORS`, inserting the `scheduled_date` field into the table row template, and adding a sortable header—no backend changes needed since `scheduled_date` is already computed and stored.  
**RISK:** Timezone misalignment if the server's configured timezone (`TZ` env variable) differs from user expectations, though this risk is mitigated by server-side computation (client only displays pre-computed value).
