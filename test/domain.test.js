'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatElapsed, dateInTz, parseScheduled } = require('../src/time');
const { alertState } = require('../src/alertLogic');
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

test('AC4 alert logic: strictly greater than threshold; red at 2x', () => {
  const iv = { status: 'Ongoing', started_at: 0 };
  assert.equal(alertState(iv, 15 * 60000, 15).overrun, false); // exactly 15:00 -> no alert
  assert.equal(alertState(iv, 15 * 60000 + 1, 15).overrun, true);
  assert.equal(alertState(iv, 16 * 60000, 15).overrun, true);
  assert.equal(alertState(iv, 30 * 60000, 15).red, false);
  assert.equal(alertState(iv, 30 * 60000 + 1, 15).red, true);
  assert.equal(alertState({ status: 'Rejected', started_at: 0 }, 60 * 60000, 15).overrun, false);
});

test('state machine: legal pairs and normalisation', () => {
  assert.equal(SM.canTransition('Interview Pending', 'Appeared for Interview'), true);
  assert.equal(SM.canTransition('Interview Pending', 'Ongoing'), false);
  assert.equal(SM.canTransition('Ongoing', 'Rejected'), true);
  assert.equal(SM.canTransition('Rejected', 'Ongoing'), false);
  assert.equal(SM.normalizeStatus('APPEARED_FOR_INTERVIEW'), 'Appeared for Interview');
  assert.equal(SM.normalizeOutcome('move_to_next_round'), 'Move to Next Round');
});
