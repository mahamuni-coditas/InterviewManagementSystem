'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatElapsed, dateInTz, parseScheduled, slotEndMs, slotRangeLabel } = require('../src/time');
const { alertState, effectiveThresholdMinutes } = require('../src/alertLogic');
const { Store } = require('../src/store');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SM = require('../src/stateMachine');

test('R25 formatElapsed: mm:ss then h:mm:ss', () => {
  assert.equal(formatElapsed(0), '00:00');
  assert.equal(formatElapsed(1000), '00:01');
  assert.equal(formatElapsed(3 * 60000), '03:00');
  assert.equal(formatElapsed(17 * 60000 + 5000), '17:05');
  assert.equal(formatElapsed(59 * 60000 + 59000), '59:59');
  assert.equal(formatElapsed(60 * 60000), '1:00:00');
  assert.equal(formatElapsed(65 * 60000 + 9000), '1:05:09');
});

test('AC8 today boundary converts in configured TZ (Asia/Kolkata), not host TZ', () => {
  // 23:59:59 IST on 15 Jun == 18:29:59 UTC; next second rolls to 16 Jun.
  assert.equal(dateInTz(Date.parse('2026-06-15T18:29:59.000Z'), 'Asia/Kolkata'), '2026-06-15');
  assert.equal(dateInTz(Date.parse('2026-06-15T18:30:00.000Z'), 'Asia/Kolkata'), '2026-06-16');
  assert.equal(dateInTz(Date.parse('2026-06-15T04:30:00.000Z'), 'Asia/Kolkata'), '2026-06-15');
});

test('naive scheduled_start is interpreted as configured-TZ wall time', () => {
  const ms = parseScheduled('2026-06-15T10:00', 'Asia/Kolkata');
  assert.equal(new Date(ms).toISOString(), '2026-06-15T04:30:00.000Z');
});

test('AC4 alert logic (30-min slot): strictly greater than threshold; red at 2x', () => {
  const iv = { status: 'Ongoing', started_at: 0 };
  assert.equal(alertState(iv, 30 * 60000, 30).overrun, false); // exactly 30:00 -> no alert
  assert.equal(alertState(iv, 30 * 60000 + 1, 30).overrun, true);
  assert.equal(alertState(iv, 35 * 60000, 30).overrun, true);
  assert.equal(alertState(iv, 60 * 60000, 30).red, false);
  assert.equal(alertState(iv, 60 * 60000 + 1, 30).red, true);
  assert.equal(alertState({ status: 'Rejected', started_at: 0 }, 90 * 60000, 30).overrun, false);
});

test('effective threshold: override wins, else slot_minutes, else 30', () => {
  assert.equal(effectiveThresholdMinutes({ slot_minutes: 30 }, 1), 1);
  assert.equal(effectiveThresholdMinutes({ slot_minutes: 30 }, null), 30);
  assert.equal(effectiveThresholdMinutes({ slot_minutes: 45 }, null), 45);
  assert.equal(effectiveThresholdMinutes({}, null), 30);
  assert.equal(effectiveThresholdMinutes(null, null), 30);
});

test('slotEndMs derives start + 30 min; slot range caption', () => {
  const start = parseScheduled('2026-06-15T10:00', 'Asia/Kolkata');
  assert.equal(slotEndMs(start), start + 30 * 60000);
  assert.equal(slotEndMs(start, 30), start + 1800000);
  assert.equal(slotRangeLabel(start, 30, 'Asia/Kolkata'), '10:00–10:30');
});

test('legacy store row without slot fields is backfilled to 30 at load', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-legacy-'));
  try {
    const start = Date.parse('2026-06-15T04:30:00.000Z');
    fs.writeFileSync(path.join(dir, 'ims.json'), JSON.stringify({
      users: [], comments: [], audit: [], sessions: [], nextId: 9,
      interviews: [{ id: 3, candidate_id: 'CAN-OLD', scheduled_start: start, scheduled_date: '2026-06-15' }],
    }));
    const store = new Store(dir);
    const iv = store.data.interviews[0];
    assert.equal(iv.slot_minutes, 30);
    assert.equal(iv.scheduled_end, start + 30 * 60000);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('state machine: legal pairs and normalisation', () => {
  assert.equal(SM.canTransition('Interview Pending', 'Appeared for Interview'), true);
  assert.equal(SM.canTransition('Interview Pending', 'Ongoing'), false);
  assert.equal(SM.canTransition('Ongoing', 'Rejected'), true);
  assert.equal(SM.canTransition('Rejected', 'Ongoing'), false);
  assert.equal(SM.normalizeStatus('APPEARED_FOR_INTERVIEW'), 'Appeared for Interview');
  assert.equal(SM.normalizeOutcome('move_to_next_round'), 'Move to Next Round');
});

// ---- gap coverage: formatter/parse edges, waiting alert, full state matrix ----

test('R25 formatElapsed edges: negative/null clamp to 00:00, sub-second floors', () => {
  assert.equal(formatElapsed(-5000), '00:00');
  assert.equal(formatElapsed(null), '00:00');
  assert.equal(formatElapsed(59999), '00:59');
  assert.equal(formatElapsed(3599999), '59:59');
});

test('parseScheduled edges: null/empty/garbage -> null, date-only -> 09:00 in tz, numeric passthrough', () => {
  assert.equal(parseScheduled(null, 'Asia/Kolkata'), null);
  assert.equal(parseScheduled('', 'Asia/Kolkata'), null);
  assert.equal(parseScheduled('garbage', 'Asia/Kolkata'), null);
  assert.equal(new Date(parseScheduled('2026-06-15', 'Asia/Kolkata')).toISOString(), '2026-06-15T03:30:00.000Z');
  assert.equal(parseScheduled(12345, 'Asia/Kolkata'), 12345);
  assert.equal(slotEndMs(null), null);
});

test('R33 waiting alert: strictly greater than waitingMinutes, Appeared only', () => {
  const iv = { status: 'Appeared for Interview', appeared_at: 1000 };
  assert.equal(alertState(iv, 1000 + 20 * 60000, 30, 2, 20).waitingTooLong, false); // exactly 20:00
  assert.equal(alertState(iv, 1000 + 20 * 60000 + 1, 30, 2, 20).waitingTooLong, true);
  assert.equal(alertState({ status: 'Appeared for Interview' }, 999999999, 30, 2, 20).waitingTooLong, false); // no appeared_at
  assert.equal(alertState({ status: 'Ongoing', started_at: 0, appeared_at: 0 }, 60 * 60000, 30, 2, 20).waitingTooLong, false);
  assert.equal(alertState({ status: 'Ongoing' }, 999999999, 30).overrun, false); // no started_at
});

test('state machine: full transition matrix (spec section 3)', () => {
  const S = SM.STATUS;
  const legal = [
    [S.PENDING, S.APPEARED], [S.PENDING, S.NO_SHOW], [S.PENDING, S.CANCELLED],
    [S.APPEARED, S.ONGOING], [S.APPEARED, S.CANCELLED],
    [S.ONGOING, S.REJECTED], [S.ONGOING, S.NEXT_ROUND],
  ];
  for (const [f, t] of legal) assert.equal(SM.canTransition(f, t), true, `${f} -> ${t}`);
  const illegal = [
    [S.PENDING, S.ONGOING], [S.PENDING, S.REJECTED], [S.PENDING, S.NEXT_ROUND], [S.PENDING, S.PENDING],
    [S.APPEARED, S.PENDING], [S.APPEARED, S.REJECTED], [S.APPEARED, S.NO_SHOW], [S.APPEARED, S.NEXT_ROUND],
    [S.ONGOING, S.PENDING], [S.ONGOING, S.APPEARED], [S.ONGOING, S.CANCELLED], [S.ONGOING, S.NO_SHOW],
    [S.REJECTED, S.ONGOING], [S.REJECTED, S.PENDING], [S.NEXT_ROUND, S.ONGOING],
    [S.NO_SHOW, S.PENDING], [S.CANCELLED, S.PENDING], ['Bogus', S.ONGOING],
  ];
  for (const [f, t] of illegal) assert.equal(SM.canTransition(f, t), false, `${f} -> ${t}`);
});

test('status/outcome/id-type normalisation edges', () => {
  assert.equal(SM.normalizeStatus(null), null);
  assert.equal(SM.normalizeStatus(''), null);
  assert.equal(SM.normalizeStatus(' garbage '), null);
  assert.equal(SM.normalizeStatus('  PENDING '), 'Interview Pending');
  assert.equal(SM.normalizeOutcome('Ongoing'), null);
  assert.equal(SM.normalizeOutcome(null), null);
  assert.equal(SM.normalizeOutcome('Rejected'), 'Rejected');
  assert.equal(SM.normalizeIdType('passport'), 'Passport');
  assert.equal(SM.normalizeIdType('Driving License'), 'Driving licence');
  assert.equal(SM.normalizeIdType('govt id'), 'Government ID');
  assert.equal(SM.normalizeIdType('Company_ID'), 'Company ID');
  assert.equal(SM.normalizeIdType('Library Card'), null);
  assert.equal(SM.normalizeIdType(null), null);
});
