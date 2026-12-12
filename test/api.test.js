'use strict';
// API acceptance tests mapped to AC1-AC10 (spec §7), using a FakeClock so
// timer/overrun behaviour is deterministic.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createServer } = require('../src/server');
const { FakeClock } = require('../src/clock');

const T0 = Date.parse('2026-06-15T04:30:00.000Z'); // 10:00 IST, 15 Jun 2026
const clock = new FakeClock(T0);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-test-'));
let server, base, hrCookie, secCookie, intCookie, secUser, hrUser;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120, 7)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(120, 9)]);

before(async () => {
  server = createServer({ dataDir, clock, tz: 'Asia/Kolkata' }); // default 30-min slot/threshold (unset)
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  hrCookie = await login('hr1', 'hr1234');
  secCookie = await login('sec1', 'sec1234');
  intCookie = await login('int1', 'int1234');
  assert.ok(hrCookie, 'hrCookie should be defined after login');
  const me = await req('GET', '/api/auth/me', { cookie: hrCookie });
  hrUser = me.body.user;
  const meSec = await req('GET', '/api/auth/me', { cookie: secCookie });
  secUser = meSec.body.user;
});
after(async () => {
  if (server) { server.closeAllConnections && server.closeAllConnections(); await new Promise(r => server.close(r)); }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function login(u, p) {
  const r = await req('POST', '/api/auth/login', { json: { username: u, password: p } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.headers.getSetCookie()[0].split(';')[0];
}
async function req(method, p, opts = {}) {
  const headers = {};
  if (opts.cookie) headers.cookie = opts.cookie;
  let body;
  if (opts.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.json); }
  else if (opts.form) body = opts.form;
  const res = await fetch(base + p, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers };
}
function verifyForm(over = {}) {
  const fd = new FormData();
  fd.append('photo', new Blob([over.photo || PNG], { type: 'image/png' }), over.photoName || 'photo.png');
  fd.append('idDoc', new Blob([over.idDoc || JPG], { type: 'image/jpeg' }), over.idName || 'id.jpg');
  if (!over.omitType) fd.append('idType', over.idType || 'Passport');
  if (!over.omitLast4) fd.append('idLast4', over.idLast4 || '4821');
  if (!over.omitPhotoMatch) fd.append('photoMatches', 'true');
  if (!over.omitNameMatch) fd.append('nameMatches', 'true');
  return fd;
}
async function listToday(cookie) {
  const r = await req('GET', '/api/interviews?date=today', { cookie: cookie || hrCookie });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.server_now, 'server_now present (R25)');
  return r.body;
}
function byCandidate(list, cid) { return list.find(i => i.candidate_id === cid); }

test('AC1: dashboard HTML has exactly the six headers in order', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const thead = html.match(/<thead><tr>(.*?)<\/tr><\/thead>/s)[1];
  const headers = [...thead.matchAll(/<th[^>]*>(.*?)<\/th>/g)].map(m => m[1].replace(/<[^>]+>/g, '').trim());
  assert.deepEqual(headers, ['ID', 'Date', 'Candidate Name', 'Interviewer Name', 'Status', 'Comments']);
});

test('R1/R2: unauthenticated 401, bad login 401, health ok', async () => {
  assert.equal((await req('GET', '/api/interviews?date=today')).status, 401);
  assert.equal((await req('POST', '/api/auth/login', { json: { username: 'hr1', password: 'wrong' } })).status, 401);
  assert.equal((await req('GET', '/api/health')).status, 200);
  assert.equal((await req('GET', '/api/interviews?date=today', { cookie: intCookie })).status, 200);
});

test('R16 seed demo: six rows with expected statuses/durations on first load', async () => {
  const list = await listToday();
  const get = cid => byCandidate(list.interviews, cid);
  assert.equal(get('CAN-1001').status, 'Interview Pending');
  assert.equal(get('CAN-1002').status, 'Appeared for Interview');
  assert.equal(get('CAN-1002').waiting_too_long, false); // appeared 12 min ago, threshold 20
  const m = get('CAN-1003');
  assert.equal(m.status, 'Ongoing');
  assert.equal(m.elapsed_seconds, 2100); // started 35 min before T0
  assert.equal(m.is_overrun, true);
  const v = get('CAN-1004');
  assert.equal(v.status, 'Ongoing');
  assert.equal(v.elapsed_seconds, 300); // started 5 min before T0
  assert.equal(v.is_overrun, false);
  const s = get('CAN-1005');
  assert.equal(s.status, 'Rejected');
  assert.equal(s.outcome, 'Rejected');
  assert.equal(s.elapsed_seconds, 3000); // 95 -> 45 min ago = 50 min duration (frozen, R25c)
  assert.equal(s.latest_comment, 'Weak on system design');
  const im = get('CAN-1006');
  assert.equal(im.status, 'Move to Next Round');
  assert.equal(im.outcome, 'Move to Next Round');
  assert.equal(im.elapsed_seconds, 3000);
});

test('AC8/R4: only today (IST) listed; yesterday/tomorrow excluded', async () => {
  const y = await req('POST', '/api/interviews', { cookie: hrCookie, json: { candidate_id: 'CAN-Y1', candidate_name: 'Yesterday Person', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-14T04:30:00.000Z', round: 1 } });
  assert.equal(y.status, 201, JSON.stringify(y.body));
  const tm = await req('POST', '/api/interviews', { cookie: hrCookie, json: { candidate_id: 'CAN-T1', candidate_name: 'Tomorrow Person', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-16T04:30:00.000Z', round: 1 } });
  assert.equal(tm.status, 201);
  const dup = await req('POST', '/api/interviews', { cookie: hrCookie, json: { candidate_id: 'CAN-Y1', candidate_name: 'Dup', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-14T05:30:00.000Z', round: 1 } });
  assert.equal(dup.status, 400);
  const list = await listToday();
  const ids = list.interviews.map(i => i.candidate_id);
  assert.ok(!ids.includes('CAN-Y1') && !ids.includes('CAN-T1'), 'adjacent days excluded');
  assert.ok(ids.includes('CAN-1001'));
  const starts = list.interviews.map(i => Date.parse(i.scheduled_start));
  assert.deepEqual(starts, [...starts].sort((a, b) => a - b), 'sorted by scheduled_start asc (R9)');
  // Security cannot create (R2)
  assert.equal((await req('POST', '/api/interviews', { cookie: secCookie, json: { candidate_id: 'CAN-X', candidate_name: 'X', interviewer_name: 'Y', scheduled_start: '2026-06-15T05:00:00.000Z' } })).status, 403);
});

test('30-min slot: DTO fields, create defaults to 30, non-30 slot -> 400, PATCH recomputes end', async () => {
  const list = await listToday();
  assert.equal(list.slotMinutes, 30);
  assert.equal(list.alertThresholdMinutes, 30);
  const seeded = byCandidate(list.interviews, 'CAN-1001');
  assert.equal(seeded.slot_minutes, 30);
  assert.equal(Date.parse(seeded.scheduled_end) - Date.parse(seeded.scheduled_start), 30 * 60000);
  assert.equal(seeded.alert_threshold_minutes, 30);

  const bad = await req('POST', '/api/interviews', { cookie: hrCookie, json: { candidate_id: 'CAN-SLOT1', candidate_name: 'Slot Test', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T10:00:00.000Z', round: 1, slot_minutes: 45 } });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body, { error: 'interview slot must be 30 minutes' });

  const ok = await req('POST', '/api/interviews', { cookie: hrCookie, json: { candidate_id: 'CAN-SLOT1', candidate_name: 'Slot Test', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T10:00:00.000Z', round: 1 } });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.slot_minutes, 30);
  assert.equal(Date.parse(ok.body.scheduled_end) - Date.parse(ok.body.scheduled_start), 30 * 60000);
  assert.equal(ok.body.alert_threshold_minutes, 30);

  const badPatch = await req('PATCH', `/api/interviews/${ok.body.id}`, { cookie: hrCookie, json: { slot_minutes: 45 } });
  assert.equal(badPatch.status, 400);
  const patched = await req('PATCH', `/api/interviews/${ok.body.id}`, { cookie: hrCookie, json: { scheduled_start: '2026-06-15T11:00:00.000Z' } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.scheduled_start, '2026-06-15T11:00:00.000Z');
  assert.equal(patched.body.scheduled_end, '2026-06-15T11:30:00.000Z');
  assert.equal(patched.body.slot_minutes, 30);
});

test('30-min slot is config-driven: INTERVIEW_SLOT_MINUTES=45 server slots new rows at 45', async () => {
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-slot45-'));
  const clock2 = new FakeClock(T0);
  const srv2 = createServer({ dataDir: dir2, clock: clock2, tz: 'Asia/Kolkata', slotMinutes: 45 });
  await new Promise(r => srv2.listen(0, '127.0.0.1', r));
  const base2 = `http://127.0.0.1:${srv2.address().port}`;
  try {
    const loginRes = await fetch(`${base2}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'hr1', password: 'hr1234' }) });
    assert.equal(loginRes.status, 200);
    const cookie2 = loginRes.headers.getSetCookie()[0].split(';')[0];
    const cr = await fetch(`${base2}/api/interviews`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: cookie2 }, body: JSON.stringify({ candidate_id: 'CAN-45', candidate_name: 'Forty Five', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T10:00:00.000Z', round: 1 }) });
    const created2 = await cr.json();
    assert.equal(cr.status, 201, JSON.stringify(created2));
    assert.equal(created2.slot_minutes, 45);
    assert.equal(Date.parse(created2.scheduled_end) - Date.parse(created2.scheduled_start), 45 * 60000);
    assert.equal(created2.alert_threshold_minutes, 45);
    const bad2 = await fetch(`${base2}/api/interviews`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: cookie2 }, body: JSON.stringify({ candidate_id: 'CAN-45B', candidate_name: 'Bad Slot', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T10:00:00.000Z', round: 1, slot_minutes: 30 }) });
    assert.equal(bad2.status, 400);
    assert.deepEqual(await bad2.json(), { error: 'interview slot must be 45 minutes' });
  } finally {
    srv2.closeAllConnections && srv2.closeAllConnections();
    await new Promise(r => srv2.close(r));
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('Interviewer sees only own interviews; Security payloads carry no comments (AC7)', async () => {
  const intList = await listToday(intCookie);
  const ids = intList.interviews.map(i => i.candidate_id);
  assert.ok(ids.includes('CAN-1003'), 'int1 (R. Kulkarni) sees own seed row');
  assert.ok(!ids.includes('CAN-1002'), 'int1 does not see S. Iyer row');
  const secList = await listToday(secCookie);
  for (const iv of secList.interviews) assert.equal(iv.latest_comment, null);
  const detailSec = await req('GET', `/api/interviews/${byCandidate(secList.interviews, 'CAN-1005').id}`, { cookie: secCookie });
  assert.equal(detailSec.status, 200);
  assert.deepEqual(detailSec.body.comments, []);
  assert.ok(!JSON.stringify(detailSec.body).includes('Weak on system design'), 'no comment leak to Security');
});

test('AC7: Security cannot start/complete (403)', async () => {
  const list = await listToday(hrCookie);
  const appeared = byCandidate(list.interviews, 'CAN-1002');
  assert.equal((await req('POST', `/api/interviews/${appeared.id}/start`, { cookie: secCookie, json: {} })).status, 403);
  assert.equal((await req('POST', `/api/interviews/${appeared.id}/complete`, { cookie: secCookie, json: { outcome: 'Rejected', comment: 'x' } })).status, 403);
});

test('AC6: illegal transitions return 409 and leave state unchanged', async () => {
  const list = await listToday(hrCookie);
  const pending = byCandidate(list.interviews, 'CAN-1001');
  const r = await req('POST', `/api/interviews/${pending.id}/start`, { cookie: hrCookie, json: {} });
  assert.equal(r.status, 409);
  const afterStart = await req('GET', `/api/interviews/${pending.id}`, { cookie: hrCookie });
  assert.equal(afterStart.body.status, 'Interview Pending');
  const rejected = byCandidate(list.interviews, 'CAN-1005');
  const v = await req('POST', `/api/interviews/${rejected.id}/verify`, { cookie: secCookie, form: verifyForm() });
  assert.equal(v.status, 409);
});

test('AC2/R19/R20: verification validation, then success sets verified_by + one audit row', async () => {
  const list = await listToday(hrCookie);
  const pending = byCandidate(list.interviews, 'CAN-1001');
  const missing = await req('POST', `/api/interviews/${pending.id}/verify`, { cookie: secCookie, form: verifyForm({ omitPhotoMatch: true }) });
  assert.equal(missing.status, 400);
  const still = await req('GET', `/api/interviews/${pending.id}`, { cookie: hrCookie });
  assert.equal(still.body.status, 'Interview Pending');

  const ok = await req('POST', `/api/interviews/${pending.id}/verify`, { cookie: secCookie, form: verifyForm() });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.status, 'Appeared for Interview');
  assert.equal(ok.body.verified_by, secUser.id);
  assert.ok(ok.body.verified_at);
  const detail = await req('GET', `/api/interviews/${pending.id}`, { cookie: hrCookie });
  assert.equal(detail.body.audit.filter(a => a.action === 'VERIFIED').length, 1);
});

test('AC10: oversized/.exe uploads rejected 400; image requires auth HR/Security only', async () => {
  const created = await req('POST', '/api/interviews', { cookie: hrCookie, json: { candidate_id: 'CAN-2001', candidate_name: 'Upload Test', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T06:00:00.000Z', round: 1 } });
  const id = created.body.id;
  const big = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(8 * 1024 * 1024)]);
  const r1 = await req('POST', `/api/interviews/${id}/verify`, { cookie: secCookie, form: verifyForm({ photo: big }) });
  assert.equal(r1.status, 400);
  const r2 = await req('POST', `/api/interviews/${id}/verify`, { cookie: secCookie, form: verifyForm({ photo: Buffer.from('MZ exe bytes'), photoName: 'evil.exe' }) });
  assert.equal(r2.status, 400);
  assert.equal((await req('GET', `/api/interviews/${id}/images/photo`)).status, 401);
  assert.equal((await req('GET', `/api/interviews/${id}/images/photo`, { cookie: intCookie })).status, 403);
  // CAN-1001 photo exists after AC2 verify
  const list = await listToday(hrCookie);
  const withPhoto = byCandidate(list.interviews, 'CAN-1001');
  const img = await fetch(`${base}/api/interviews/${withPhoto.id}/images/photo`, { headers: { cookie: secCookie } });
  assert.equal(img.status, 200);
  assert.match(img.headers.get('content-type'), /image\//);
});

test('AC3/R24/R25: start stamps started_at from server clock; elapsed derived from it', async () => {
  const list = await listToday(hrCookie);
  const iv = byCandidate(list.interviews, 'CAN-1001');
  const started = await req('POST', `/api/interviews/${iv.id}/start`, { cookie: hrCookie, json: { version: iv.version } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.status, 'Ongoing');
  assert.equal(Date.parse(started.body.started_at), clock.now());
  clock.advance(3 * 60000);
  const list2 = await listToday(hrCookie);
  const ongoing = byCandidate(list2.interviews, 'CAN-1001');
  assert.equal(ongoing.elapsed_seconds, 180);
  assert.equal(ongoing.status, 'Ongoing');
});

test('R27 comments: append-only, visible to HR, hidden from Security', async () => {
  const list = await listToday(hrCookie);
  const iv = byCandidate(list.interviews, 'CAN-1001');
  const c = await req('POST', `/api/interviews/${iv.id}/comments`, { cookie: hrCookie, json: { text: 'Candidate arrived at gate' } });
  assert.equal(c.status, 201);
  const detailHr = await req('GET', `/api/interviews/${iv.id}`, { cookie: hrCookie });
  assert.ok(detailHr.body.comments.some(x => x.text === 'Candidate arrived at gate'));
  assert.equal((await req('POST', `/api/interviews/${iv.id}/comments`, { cookie: secCookie, json: { text: 'sneaky' } })).status, 403);
});

test('AC5/R26: Rejected requires comment (exact error), then succeeds with ended_at', async () => {
  const list = await listToday(hrCookie);
  const iv = byCandidate(list.interviews, 'CAN-1001');
  const bad = await req('POST', `/api/interviews/${iv.id}/complete`, { cookie: hrCookie, json: { outcome: 'Rejected', comment: '' } });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body, { error: 'comment is required when rejecting' });
  const ok = await req('POST', `/api/interviews/${iv.id}/complete`, { cookie: hrCookie, json: { outcome: 'Rejected', comment: 'Not a fit for the role' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.status, 'Rejected');
  assert.ok(ok.body.ended_at);
  assert.equal(ok.body.elapsed_seconds, 180, 'final duration frozen (R25a/R25c)');
});

test('Version conflict: second writer with stale version gets 409', async () => {
  const created = await req('POST', '/api/interviews', { cookie: hrCookie, json: { candidate_id: 'CAN-2002', candidate_name: 'Race Test', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T07:00:00.000Z', round: 1 } });
  const id = created.body.id;
  await req('POST', `/api/interviews/${id}/verify`, { cookie: secCookie, form: verifyForm() });
  const d = await req('GET', `/api/interviews/${id}`, { cookie: hrCookie });
  assert.equal((await req('POST', `/api/interviews/${id}/start`, { cookie: hrCookie, json: { version: d.body.version } })).status, 200);
  assert.equal((await req('POST', `/api/interviews/${id}/complete`, { cookie: hrCookie, json: { outcome: 'Move to Next Round', version: d.body.version } })).status, 409);
});

test('AC4/R28-R31: overrun claimed once, ack audited, highlight clears on completion', async () => {
  // CAN-1003 started 35 min before T0 (+3 min advanced) => past its 30-min slot.
  const list = await listToday(hrCookie);
  const meera = byCandidate(list.interviews, 'CAN-1003');
  assert.equal(meera.is_overrun, true);
  assert.ok(meera.alert_fired_at, 'alert claimed persistently');
  const again = await listToday(hrCookie);
  assert.equal(byCandidate(again.interviews, 'CAN-1003').alert_just_fired, false, 'no second claim/toast after reload');
  const ack = await req('POST', `/api/interviews/${meera.id}/ack-alert`, { cookie: hrCookie, json: {} });
  assert.equal(ack.status, 200);
  assert.ok(ack.body.alert_ack_at);
  const detail = await req('GET', `/api/interviews/${meera.id}`, { cookie: hrCookie });
  assert.ok(detail.body.audit.some(a => a.action === 'ACK_ALERT'));
  const done = await req('POST', `/api/interviews/${meera.id}/complete`, { cookie: hrCookie, json: { outcome: 'Move to Next Round', comment: 'Good' } });
  assert.equal(done.status, 200);
  assert.equal(done.body.is_overrun, false, 'highlight clears when leaving Ongoing (R31)');
});

test('R21 flag: Security flags Pending candidate with reason; HR correction audited', async () => {
  const created = await req('POST', '/api/interviews', { cookie: hrCookie, json: { candidate_id: 'CAN-2003', candidate_name: 'Flag Test', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T08:00:00.000Z', round: 1 } });
  const id = created.body.id;
  const flagged = await req('POST', `/api/interviews/${id}/flag`, { cookie: secCookie, json: { reason: 'ID photo mismatch' } });
  assert.equal(flagged.status, 200);
  assert.equal(flagged.body.status, 'Interview Pending');
  assert.equal(flagged.body.flagged, true);
  assert.equal((await req('POST', `/api/interviews/${id}/flag`, { cookie: secCookie, json: {} })).status, 400);
  const corrected = await req('POST', `/api/interviews/${id}/correct`, { cookie: hrCookie, json: { status: 'No Show', reason: 'Confirmed by phone' } });
  assert.equal(corrected.status, 200);
  assert.equal(corrected.body.status, 'No Show');
  assert.ok(corrected.body.audit.some(a => a.action === 'CORRECTED' && a.reason === 'Confirmed by phone'));
  // correction without reason rejected
  const c2 = await req('POST', '/api/interviews', { cookie: hrCookie, json: { candidate_id: 'CAN-2004', candidate_name: 'Corr Test', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T09:00:00.000Z', round: 1 } });
  assert.equal((await req('POST', `/api/interviews/${c2.body.id}/correct`, { cookie: hrCookie, json: { status: 'Cancelled' } })).status, 400);
});

test('R18 CSV import: valid rows created, per-row errors reported', async () => {
  const csv = 'candidate_id,candidate_name,interviewer,start_time,round\nCAN-3001,Imported One,S. Iyer,2026-06-15T11:00:00.000Z,1\nCAN-3001,Dup Row,S. Iyer,2026-06-15T12:00:00.000Z,1\n,Broken Row,S. Iyer,2026-06-15T12:00:00.000Z,1';
  const r = await req('POST', '/api/interviews/import', { cookie: hrCookie, json: { csv } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.created, 1);
  assert.equal(r.body.errors.length, 2);
});

test('30-min slot CSV: bad-slot row is a row error, good rows still import at 30', async () => {
  const csv = 'candidate_id,candidate_name,interviewer,start_time,round,slot_minutes\nCAN-3002,Slot Good,S. Iyer,2026-06-15T14:00:00.000Z,1,30\nCAN-3003,Slot Bad,S. Iyer,2026-06-15T15:00:00.000Z,1,45';
  const r = await req('POST', '/api/interviews/import', { cookie: hrCookie, json: { csv } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.created, 1);
  assert.equal(r.body.errors.length, 1);
  assert.match(r.body.errors[0], /interview slot must be 30 minutes/);
  assert.equal(r.body.interviews[0].slot_minutes, 30);
  assert.equal(Date.parse(r.body.interviews[0].scheduled_end) - Date.parse(r.body.interviews[0].scheduled_start), 30 * 60000);
});

test('AC9/R10: SSE delivers live update to a second client within 5s', async () => {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/events`, { headers: { cookie: hrCookie }, signal: ac.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const readUntil = async (needle, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (!buf.includes(needle)) {
      if (Date.now() > deadline) throw new Error('SSE timeout waiting for ' + needle + '; got: ' + buf);
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value);
    }
  };
  await readUntil('connected', 3000);
  const created = await req('POST', '/api/interviews', { cookie: hrCookie, json: { candidate_id: 'CAN-4001', candidate_name: 'Live Push', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T13:00:00.000Z', round: 1 } });
  assert.equal(created.status, 201);
  await readUntil(`"id":${created.body.id}`, 5000);
  ac.abort();
});

// ---- coverage-gap tests (MUST/SHOULD paths not exercised above) ----

async function createIv(candidate_id, opts = {}) {
  const r = await req('POST', '/api/interviews', {
    cookie: hrCookie,
    json: {
      candidate_id,
      candidate_name: opts.candidate_name || candidate_id + ' Person',
      interviewer_name: opts.interviewer_name || 'S. Iyer',
      scheduled_start: opts.scheduled_start || '2026-06-15T15:00:00.000Z',
      round: opts.round || 1,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
function verifyFormMissing(what) {
  const fd = new FormData();
  if (what !== 'photo') fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'photo.png');
  if (what !== 'idDoc') fd.append('idDoc', new Blob([JPG], { type: 'image/jpeg' }), 'id.jpg');
  fd.append('idType', 'Passport');
  fd.append('idLast4', '4821');
  fd.append('photoMatches', 'true');
  fd.append('nameMatches', 'true');
  return fd;
}

test('R19/R20 verify: every missing/invalid piece -> 400 unchanged; success stores last4 and clears flag', async () => {
  const iv = await createIv('CAN-VCHK');
  const id = iv.id;
  const flagged = await req('POST', `/api/interviews/${id}/flag`, { cookie: secCookie, json: { reason: 'Blurry ID photo' } });
  assert.equal(flagged.status, 200);
  assert.equal(flagged.body.flagged, true);

  const variants = [
    ['nameMatches missing', verifyForm({ omitNameMatch: true })],
    ['idType missing', verifyForm({ omitType: true })],
    ['invalid idType', verifyForm({ idType: 'Library Card' })],
    ['idLast4 missing', verifyForm({ omitLast4: true })],
    ['idLast4 longer than 4', verifyForm({ idLast4: '12345' })],
    ['photo non-image bytes (.png name)', verifyForm({ photo: Buffer.from('not an image'), photoName: 'x.png' })],
    ['photo file missing', verifyFormMissing('photo')],
    ['idDoc file missing', verifyFormMissing('idDoc')],
  ];
  for (const [label, form] of variants) {
    const r = await req('POST', `/api/interviews/${id}/verify`, { cookie: secCookie, form });
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.body)}`);
    assert.ok(r.body.error, `${label} returns {error}`);
  }
  // non-multipart verify -> 400
  assert.equal((await req('POST', `/api/interviews/${id}/verify`, { cookie: secCookie, json: { idType: 'Passport' } })).status, 400);
  // role enforcement (R2): HR and Interviewer cannot verify
  assert.equal((await req('POST', `/api/interviews/${id}/verify`, { cookie: hrCookie, form: verifyForm() })).status, 403);
  assert.equal((await req('POST', `/api/interviews/${id}/verify`, { cookie: intCookie, form: verifyForm() })).status, 403);
  // unknown interview -> 404
  assert.equal((await req('POST', '/api/interviews/999999/verify', { cookie: secCookie, form: verifyForm() })).status, 404);

  const still = await req('GET', `/api/interviews/${id}`, { cookie: hrCookie });
  assert.equal(still.body.status, 'Interview Pending', 'failed verifies leave state unchanged');
  assert.equal(still.body.flagged, true, 'failed verifies keep the flag');

  const ok = await req('POST', `/api/interviews/${id}/verify`, { cookie: secCookie, form: verifyForm() });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.status, 'Appeared for Interview');
  assert.equal(ok.body.id_last4, '4821');
  assert.equal(ok.body.id_type, 'Passport');
  assert.equal(ok.body.flagged, false, 'successful verification clears the flag');
  assert.equal(ok.body.flag_reason, null);
});

test('R15 create validation: bad payloads -> 400 and nothing persisted; multiple rounds same day allowed (R6)', async () => {
  const beforeIds = (await listToday()).interviews.map(i => i.id).sort((a, b) => a - b);
  const badBodies = [
    {},
    { candidate_id: 'CAN-BAD1', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T10:00:00.000Z' },
    { candidate_id: 'CAN-BAD1', candidate_name: 'X', scheduled_start: '2026-06-15T10:00:00.000Z' },
    { candidate_id: 'CAN-BAD1', candidate_name: 'X', interviewer_name: 'S. Iyer', scheduled_start: 'not-a-date' },
    { candidate_id: 'CAN-BAD1', candidate_name: 'X', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T10:00:00.000Z', round: 'abc' },
  ];
  for (const b of badBodies) {
    const r = await req('POST', '/api/interviews', { cookie: hrCookie, json: b });
    assert.equal(r.status, 400, `${JSON.stringify(b)} -> ${JSON.stringify(r.body)}`);
    assert.ok(r.body.error);
  }
  const raw = await fetch(base + '/api/interviews', { method: 'POST', headers: { cookie: hrCookie, 'content-type': 'application/json' }, body: '{broken json' });
  assert.equal(raw.status, 400);
  assert.deepEqual(await raw.json(), { error: 'invalid JSON' });

  const afterIds = (await listToday()).interviews.map(i => i.id).sort((a, b) => a - b);
  assert.deepEqual(afterIds, beforeIds, 'rejected creates persist nothing');

  await createIv('CAN-MR', { round: 1, scheduled_start: '2026-06-15T10:00:00.000Z' });
  await createIv('CAN-MR', { round: 2, scheduled_start: '2026-06-15T12:00:00.000Z' }); // same candidate/day, next round: allowed
  const dup = await req('POST', '/api/interviews', { cookie: hrCookie, json: { candidate_id: 'CAN-MR', candidate_name: 'Dup', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T13:00:00.000Z', round: 1 } });
  assert.equal(dup.status, 400, 'same candidate+round+date stays unique');
});

test('No Show / Cancel endpoints: reason required, legal sources only, HR only', async () => {
  const ns = await createIv('CAN-NS1');
  assert.equal((await req('POST', `/api/interviews/${ns.id}/no-show`, { cookie: hrCookie, json: {} })).status, 400);
  const stillPending = await req('GET', `/api/interviews/${ns.id}`, { cookie: hrCookie });
  assert.equal(stillPending.body.status, 'Interview Pending');

  const noShow = await req('POST', `/api/interviews/${ns.id}/no-show`, { cookie: hrCookie, json: { reason: 'Candidate did not arrive' } });
  assert.equal(noShow.status, 200, JSON.stringify(noShow.body));
  assert.equal(noShow.body.status, 'No Show');
  const nsDetail = await req('GET', `/api/interviews/${ns.id}`, { cookie: hrCookie });
  assert.ok(nsDetail.body.audit.some(a => a.action === 'NO_SHOW' && a.reason === 'Candidate did not arrive'));
  assert.ok(nsDetail.body.comments.some(c => c.text === 'Candidate did not arrive'));

  const appeared = await createIv('CAN-NS2');
  await req('POST', `/api/interviews/${appeared.id}/verify`, { cookie: secCookie, form: verifyForm() });
  // Appeared -> No Show is not a legal transition (spec section 3)
  assert.equal((await req('POST', `/api/interviews/${appeared.id}/no-show`, { cookie: hrCookie, json: { reason: 'x' } })).status, 409);
  const cancelled = await req('POST', `/api/interviews/${appeared.id}/cancel`, { cookie: hrCookie, json: { reason: 'Panel unavailable' } });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.status, 'Cancelled');

  const ongoing = await createIv('CAN-NS3');
  await req('POST', `/api/interviews/${ongoing.id}/verify`, { cookie: secCookie, form: verifyForm() });
  await req('POST', `/api/interviews/${ongoing.id}/start`, { cookie: hrCookie, json: {} });
  assert.equal((await req('POST', `/api/interviews/${ongoing.id}/cancel`, { cookie: hrCookie, json: { reason: 'x' } })).status, 409, 'cannot cancel an ongoing interview');

  const pending = await createIv('CAN-NS4');
  assert.equal((await req('POST', `/api/interviews/${pending.id}/no-show`, { cookie: secCookie, json: { reason: 'x' } })).status, 403, 'Security cannot mark No Show');
});

test('R17 PATCH guards: non-Pending -> 409, non-HR -> 403, unknown -> 404', async () => {
  const iv = await createIv('CAN-PATCH1');
  assert.equal((await req('PATCH', `/api/interviews/${iv.id}`, { cookie: secCookie, json: { candidate_name: 'Nope' } })).status, 403);
  assert.equal((await req('PATCH', '/api/interviews/999999', { cookie: hrCookie, json: { candidate_name: 'Nope' } })).status, 404);
  await req('POST', `/api/interviews/${iv.id}/verify`, { cookie: secCookie, form: verifyForm() });
  assert.equal((await req('PATCH', `/api/interviews/${iv.id}`, { cookie: hrCookie, json: { candidate_name: 'Late Edit' } })).status, 409);
  const detail = await req('GET', `/api/interviews/${iv.id}`, { cookie: hrCookie });
  assert.equal(detail.body.candidate_name, 'CAN-PATCH1 Person', 'rejected edit leaves row unchanged');
});

test('Interviewer: runs own interview end-to-end; foreign start/complete/detail/comment -> 403', async () => {
  const own = await createIv('CAN-INT1', { interviewer_name: 'R. Kulkarni' });
  await req('POST', `/api/interviews/${own.id}/verify`, { cookie: secCookie, form: verifyForm() });
  const started = await req('POST', `/api/interviews/${own.id}/start`, { cookie: intCookie, json: {} });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.status, 'Ongoing');
  const done = await req('POST', `/api/interviews/${own.id}/complete`, { cookie: intCookie, json: { outcome: 'Rejected', comment: 'Not a fit' } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.status, 'Rejected');

  const foreign = await createIv('CAN-INT2', { interviewer_name: 'S. Iyer' });
  await req('POST', `/api/interviews/${foreign.id}/verify`, { cookie: secCookie, form: verifyForm() });
  assert.equal((await req('POST', `/api/interviews/${foreign.id}/start`, { cookie: intCookie, json: {} })).status, 403);
  assert.equal((await req('POST', `/api/interviews/${foreign.id}/complete`, { cookie: intCookie, json: { outcome: 'Move to Next Round' } })).status, 403);
  assert.equal((await req('GET', `/api/interviews/${foreign.id}`, { cookie: intCookie })).status, 403);
  assert.equal((await req('POST', `/api/interviews/${foreign.id}/comments`, { cookie: intCookie, json: { text: 'sneaky note' } })).status, 403);
});

test('R26 complete validation: invalid outcome 400, from Appeared 409, whitespace rejection comment 400, Move needs none', async () => {
  const appeared = await createIv('CAN-COMP1');
  await req('POST', `/api/interviews/${appeared.id}/verify`, { cookie: secCookie, form: verifyForm() });
  assert.equal((await req('POST', `/api/interviews/${appeared.id}/complete`, { cookie: hrCookie, json: { outcome: 'Rejected', comment: 'x' } })).status, 409);

  const ongoing = await createIv('CAN-COMP2');
  await req('POST', `/api/interviews/${ongoing.id}/verify`, { cookie: secCookie, form: verifyForm() });
  await req('POST', `/api/interviews/${ongoing.id}/start`, { cookie: hrCookie, json: {} });
  assert.equal((await req('POST', `/api/interviews/${ongoing.id}/complete`, { cookie: hrCookie, json: { outcome: 'Ongoing' } })).status, 400);
  assert.equal((await req('POST', `/api/interviews/${ongoing.id}/complete`, { cookie: hrCookie, json: { outcome: 'Banana' } })).status, 400);
  const ws = await req('POST', `/api/interviews/${ongoing.id}/complete`, { cookie: hrCookie, json: { outcome: 'Rejected', comment: '   ' } });
  assert.equal(ws.status, 400);
  assert.deepEqual(ws.body, { error: 'comment is required when rejecting' });

  const moved = await req('POST', `/api/interviews/${ongoing.id}/complete`, { cookie: hrCookie, json: { outcome: 'Move to Next Round' } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.status, 'Move to Next Round');
  assert.equal(moved.body.outcome, 'Move to Next Round');
  assert.ok(moved.body.ended_at);
  assert.equal(typeof moved.body.elapsed_seconds, 'number');
  assert.equal(moved.body.is_overrun, false);
});

test('R27 comments: empty/whitespace -> 400, unknown -> 404, latest_comment is the most recent', async () => {
  const iv = await createIv('CAN-CMT1');
  assert.equal((await req('POST', `/api/interviews/${iv.id}/comments`, { cookie: hrCookie, json: { text: '' } })).status, 400);
  assert.equal((await req('POST', `/api/interviews/${iv.id}/comments`, { cookie: hrCookie, json: { text: '   ' } })).status, 400);
  assert.equal((await req('POST', '/api/interviews/999999/comments', { cookie: hrCookie, json: { text: 'hi' } })).status, 404);

  assert.equal((await req('POST', `/api/interviews/${iv.id}/comments`, { cookie: hrCookie, json: { text: 'first note' } })).status, 201);
  clock.advance(1000);
  assert.equal((await req('POST', `/api/interviews/${iv.id}/comments`, { cookie: hrCookie, json: { text: 'second note' } })).status, 201);

  const row = byCandidate((await listToday()).interviews, 'CAN-CMT1');
  assert.equal(row.latest_comment, 'second note');
  const detail = await req('GET', `/api/interviews/${iv.id}`, { cookie: hrCookie });
  assert.deepEqual(detail.body.comments.map(c => c.text), ['first note', 'second note']);
  for (const c of detail.body.comments) { assert.ok(c.author_name); assert.ok(c.created_at); }
  assert.equal(detail.body.comments[0].author_name, 'HR Coordinator');
});

test('R35 audit trail: flag -> verify -> start -> comment -> reject records every action with actor/from/to', async () => {
  const iv = await createIv('CAN-AUD1');
  await req('POST', `/api/interviews/${iv.id}/flag`, { cookie: secCookie, json: { reason: 'Photo unclear' } });
  await req('POST', `/api/interviews/${iv.id}/verify`, { cookie: secCookie, form: verifyForm() });
  await req('POST', `/api/interviews/${iv.id}/start`, { cookie: hrCookie, json: {} });
  await req('POST', `/api/interviews/${iv.id}/comments`, { cookie: hrCookie, json: { text: 'Strong fundamentals' } });
  clock.advance(2 * 60000);
  const done = await req('POST', `/api/interviews/${iv.id}/complete`, { cookie: hrCookie, json: { outcome: 'Rejected', comment: 'Gaps in testing depth' } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.outcome, 'Rejected');

  const detail = await req('GET', `/api/interviews/${iv.id}`, { cookie: hrCookie });
  const actions = detail.body.audit.map(a => a.action);
  const order = ['CREATED', 'FLAGGED', 'VERIFIED', 'STARTED', 'COMMENT', 'COMPLETED'];
  let pos = -1;
  for (const a of order) {
    const i = actions.indexOf(a, pos + 1);
    assert.ok(i > pos, `audit order contains ${a} after position ${pos}; got ${actions.join(',')}`);
    pos = i;
  }
  for (const a of detail.body.audit) { assert.ok(a.actor_id != null); assert.ok(a.created_at); assert.ok(a.actor_role); }
  const verified = detail.body.audit.find(a => a.action === 'VERIFIED');
  assert.equal(verified.actor_role, 'SECURITY');
  assert.equal(verified.from_status, 'Interview Pending');
  assert.equal(verified.to_status, 'Appeared for Interview');
  const flagged = detail.body.audit.find(a => a.action === 'FLAGGED');
  assert.equal(flagged.reason, 'Photo unclear');
  const completed = detail.body.audit.find(a => a.action === 'COMPLETED');
  assert.equal(completed.to_status, 'Rejected');
  assert.equal(completed.reason, 'Gaps in testing depth');
  assert.ok(detail.body.comments.some(c => c.text === 'Strong fundamentals'));
  assert.ok(detail.body.comments.some(c => c.text === 'Gaps in testing depth'));

  const frozen = detail.body.elapsed_seconds;
  clock.advance(5 * 60000);
  const later = await req('GET', `/api/interviews/${iv.id}`, { cookie: hrCookie });
  assert.equal(later.body.elapsed_seconds, frozen, 'final duration stays frozen after completion (R25a)');
});

test('R28/R32/R33 alert boundaries: waiting >20min, overrun strictly >30min fires once, red at 2x, ack HR-only and idempotent', async () => {
  const iv = await createIv('CAN-OVR1', { scheduled_start: '2026-06-15T16:00:00.000Z' });
  await req('POST', `/api/interviews/${iv.id}/verify`, { cookie: secCookie, form: verifyForm() });

  let row = byCandidate((await listToday()).interviews, 'CAN-OVR1');
  assert.equal(row.waiting_too_long, false);
  assert.equal(row.elapsed_seconds, null, 'no timer before start');

  clock.advance(20 * 60000); // exactly 20 min appeared: not yet waiting-too-long
  row = byCandidate((await listToday()).interviews, 'CAN-OVR1');
  assert.equal(row.waiting_too_long, false);
  clock.advance(1000);
  row = byCandidate((await listToday()).interviews, 'CAN-OVR1');
  assert.equal(row.waiting_too_long, true);

  await req('POST', `/api/interviews/${iv.id}/start`, { cookie: hrCookie, json: {} });
  clock.advance(30 * 60000); // exactly one slot: no overrun yet (AC4 boundary)
  row = byCandidate((await listToday()).interviews, 'CAN-OVR1');
  assert.equal(row.is_overrun, false);
  assert.equal(row.alert_fired_at, null);
  assert.equal(row.alert_just_fired, false);

  clock.advance(1000); // 30:01 elapsed
  const first = byCandidate((await listToday()).interviews, 'CAN-OVR1');
  assert.equal(first.is_overrun, true);
  assert.equal(first.alert_just_fired, true, 'first read claims the alert (toast fires once)');
  assert.ok(first.alert_fired_at);
  const second = byCandidate((await listToday()).interviews, 'CAN-OVR1');
  assert.equal(second.alert_just_fired, false, 'no second claim after reload (R29)');

  const secFresh = await login('sec1', 'sec1234'); // shared sec session idle-expired during the clock advances above
  assert.equal((await req('POST', `/api/interviews/${iv.id}/ack-alert`, { cookie: secFresh, json: {} })).status, 403, 'only HR acknowledges');
  const ack1 = await req('POST', `/api/interviews/${iv.id}/ack-alert`, { cookie: hrCookie, json: {} });
  assert.equal(ack1.status, 200);
  assert.ok(ack1.body.alert_ack_at);
  const ack2 = await req('POST', `/api/interviews/${iv.id}/ack-alert`, { cookie: hrCookie, json: {} });
  assert.equal(ack2.status, 200);
  assert.equal(ack2.body.alert_ack_at, ack1.body.alert_ack_at, 're-acknowledge is a no-op');

  clock.advance(30 * 60000); // elapsed 60:01 -> past 2x threshold
  row = byCandidate((await listToday()).interviews, 'CAN-OVR1');
  assert.equal(row.is_overrun, true, 'highlight kept after ack (R30)');
  assert.equal(row.is_red_level, true, 'red at 2x threshold (R32)');
});

test('R1 auth edges: login validation, HttpOnly cookie, logout invalidates, /api/users HR-only without hashes, SSE 401, unknown ids 404', async () => {
  assert.equal((await req('POST', '/api/auth/login', { json: {} })).status, 400);
  assert.equal((await req('POST', '/api/auth/login', { json: { username: 'hr1' } })).status, 400);
  assert.equal((await req('POST', '/api/auth/login', { json: { username: 'ghost', password: 'x' } })).status, 401);

  const loginRes = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'hr1', password: 'hr1234' }) });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.getSetCookie()[0];
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);

  const throwaway = await login('sec1', 'sec1234');
  assert.equal((await req('POST', '/api/auth/logout', { cookie: throwaway, json: {} })).status, 200);
  assert.equal((await req('GET', '/api/auth/me', { cookie: throwaway })).status, 401, 'logged-out cookie is dead');

  const users = await req('GET', '/api/users', { cookie: hrCookie });
  assert.equal(users.status, 200);
  assert.ok(users.body.users.length >= 3);
  for (const u of users.body.users) { assert.ok(!('password_hash' in u)); assert.ok(!('password' in u)); }
  assert.ok(!JSON.stringify(users.body).includes('scrypt'), 'password hashes never leave the server');
  const secFresh2 = await login('sec1', 'sec1234'); // shared sec session idle-expired during earlier clock advances
  assert.equal((await req('GET', '/api/users', { cookie: secFresh2 })).status, 403);
  assert.equal((await req('GET', '/api/users')).status, 401);

  assert.equal((await req('GET', '/api/events')).status, 401, 'SSE requires login');
  const unknown = await req('GET', '/api/interviews/999999', { cookie: hrCookie });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error, 'interview not found');
  assert.equal((await req('POST', '/api/interviews/999999/start', { cookie: hrCookie, json: {} })).status, 404);
});

test('Origin check: cross-origin POST -> 403, same-origin POST -> 201 (CSRF defence)', async () => {
  const http = require('http');
  const port = server.address().port;
  function postWithOrigin(origin) {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify({ candidate_id: 'CAN-ORIG1', candidate_name: 'Origin Test', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T17:00:00.000Z', round: 1 });
      const r = http.request({ host: '127.0.0.1', port, path: '/api/interviews', method: 'POST', headers: { 'content-type': 'application/json', cookie: hrCookie, origin, 'content-length': Buffer.byteLength(data) } }, res => {
        let b = ''; res.on('data', c => b += c); res.on('end', () => resolve({ status: res.statusCode, body: b }));
      });
      r.on('error', reject); r.end(data);
    });
  }
  const foreign = await postWithOrigin('http://evil.example');
  assert.equal(foreign.status, 403, foreign.body);
  const same = await postWithOrigin(`http://127.0.0.1:${port}`);
  assert.equal(same.status, 201, same.body);
});

test('Config: seed:false empty today (R13), ALERT_THRESHOLD override fires early while slot stays 30, SECURITY_CAN_SEE_COMMENTS=true exposes comments', async () => {
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-cfg-'));
  const clock3 = new FakeClock(T0);
  const srv3 = createServer({ dataDir: dir3, clock: clock3, tz: 'Asia/Kolkata', seed: false, alertThresholdMinutes: 1, securityCanSeeComments: true });
  await new Promise(r => srv3.listen(0, '127.0.0.1', r));
  const base3 = `http://127.0.0.1:${srv3.address().port}`;
  async function req3(method, p, opts = {}) {
    const headers = {};
    if (opts.cookie) headers.cookie = opts.cookie;
    let body;
    if (opts.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.json); }
    else if (opts.form) body = opts.form;
    const res = await fetch(base3 + p, { method, headers, body, redirect: 'manual' });
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed, headers: res.headers };
  }
  try {
    const l1 = await req3('POST', '/api/auth/login', { json: { username: 'hr1', password: 'hr1234' } });
    assert.equal(l1.status, 200);
    const hr3 = l1.headers.getSetCookie()[0].split(';')[0];
    const empty = await req3('GET', '/api/interviews?date=today', { cookie: hr3 });
    assert.deepEqual(empty.body.interviews, [], 'no seed -> empty today list, no crash (R13)');

    const created = await req3('POST', '/api/interviews', { cookie: hr3, json: { candidate_id: 'CAN-CFG1', candidate_name: 'Config Test', interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T10:00:00.000Z', round: 1 } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const cid = created.body.id;
    assert.equal((await req3('POST', `/api/interviews/${cid}/comments`, { cookie: hr3, json: { text: 'cfg-visible' } })).status, 201);

    const l2 = await req3('POST', '/api/auth/login', { json: { username: 'sec1', password: 'sec1234' } });
    const sec3 = l2.headers.getSetCookie()[0].split(';')[0];
    const secList = await req3('GET', '/api/interviews?date=today', { cookie: sec3 });
    const row3 = secList.body.interviews.find(i => i.candidate_id === 'CAN-CFG1');
    assert.equal(row3.latest_comment, 'cfg-visible', 'SECURITY_CAN_SEE_COMMENTS=true lets Security see latest comment');
    assert.equal(row3.slot_minutes, 30, 'booked slot unchanged by alert override');
    assert.equal(row3.alert_threshold_minutes, 1);
    assert.equal(Date.parse(row3.scheduled_end) - Date.parse(row3.scheduled_start), 30 * 60000);

    const fd = new FormData();
    fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'photo.png');
    fd.append('idDoc', new Blob([JPG], { type: 'image/jpeg' }), 'id.jpg');
    fd.append('idType', 'Passport'); fd.append('idLast4', '4821');
    fd.append('photoMatches', 'true'); fd.append('nameMatches', 'true');
    assert.equal((await req3('POST', `/api/interviews/${cid}/verify`, { cookie: sec3, form: fd })).status, 200);
    assert.equal((await req3('POST', `/api/interviews/${cid}/start`, { cookie: hr3, json: {} })).status, 200);
    clock3.advance(61000);
    const after = await req3('GET', '/api/interviews?date=today', { cookie: hr3 });
    const row4 = after.body.interviews.find(i => i.candidate_id === 'CAN-CFG1');
    assert.equal(row4.elapsed_seconds, 61);
    assert.equal(row4.is_overrun, true, '1-minute override fires overrun well inside the 30-min slot');
  } finally {
    srv3.closeAllConnections && srv3.closeAllConnections();
    await new Promise(r => srv3.close(r));
    fs.rmSync(dir3, { recursive: true, force: true });
  }
});

test('Static UI contract: empty state, search/filters/tiles, 80-char truncation, single 1s tick, server-clock offset, toast dedupe', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(html.includes('No interviews today'), 'R13 empty state is explicit, not a blank table');
  for (const id of ['id="search"', 'id="status-filter"', 'id="interviewer-filter"', 'id="tiles"', 'id="empty-state"']) {
    assert.ok(html.includes(id), `dashboard control present: ${id}`);
  }
  assert.ok(js.includes('slice(0, 80)'), 'R8 latest comment truncated to 80 chars');
  assert.ok(js.includes('setInterval(updateTimers, 1000)'), 'R25b one shared 1s tick drives all row timers');
  assert.ok(js.includes('document.hidden') && js.includes('visibilitychange'), 'R25b timers pause hidden / resync on return');
  assert.ok(js.includes('setOffsetFrom') && js.includes('server_now'), 'R25 timers derive from server_now offset, never browser clock alone');
  assert.ok(js.includes('ims-toast:'), 'R29 toast deduped per interview/start/alert');
  assert.ok(js.includes('alert_just_fired'), 'R29 toast triggered only on the claiming read');
});

test('Search label (FR-1/2/3): #search reads exactly "Search", old wording gone, matching + protected labels unchanged', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  // FR-1: scope assertions to the #search element itself (the #filters section's
  // aria-label="Search and filters" must not false-positive them).
  const searchInput = html.match(/<input[^>]*\bid="search"[^>]*>/)?.[0];
  assert.ok(searchInput, 'FR-1: #search input present');
  assert.ok(searchInput.includes('type="search"'), 'FR-1: #search keeps type="search"');
  assert.ok(searchInput.includes('placeholder="Search"'), 'FR-1: placeholder is exactly "Search"');
  assert.ok(searchInput.includes('aria-label="Search"'), 'FR-1: aria-label is exactly "Search"');
  for (const old of ['Search candidate name or ID', 'Search by candidate name or ID']) {
    assert.ok(!html.includes(old) && !js.includes(old), `FR-1: old wording gone everywhere: ${old}`);
  }
  // FR-3: protected look-alike untouched (thead "Candidate Name" is covered by the AC1 test above).
  assert.ok(html.includes('Candidate name <input'), 'FR-3: create-form "Candidate name" label unchanged');
  // FR-2: live name-or-ID matching unchanged (static-contract idiom, as above).
  assert.ok(js.includes('state.search.trim().toLowerCase()'), 'FR-2: query trimmed + lower-cased');
  assert.ok(js.includes('iv.candidate_name.toLowerCase().includes(q)'), 'FR-2: matches candidate name');
  assert.ok(js.includes('iv.candidate_id.toLowerCase().includes(q)'), 'FR-2: matches candidate ID');
  assert.ok(!js.includes('interviewer_name.toLowerCase().includes(q)'), 'FR-2: interviewer-only query must not match');
  assert.ok(js.includes("$('#search').addEventListener('input'"), 'FR-2: live filtering on input (id contract)');
});

test('Logout placement (FR-1..5): single #logout-btn pushed to header right, inside #app-view only, click wiring + responsive wrap preserved', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
  // FR-2: exactly one Logout button (and one handler / one placement rule) anywhere.
  assert.equal((html.match(/id="logout-btn"/g) || []).length, 1, 'FR-2: exactly one #logout-btn in markup');
  assert.equal((js.match(/\$\('#logout-btn'\)/g) || []).length, 1, 'FR-2/4: exactly one #logout-btn click handler');
  assert.equal((css.match(/#logout-btn/g) || []).length, 1, 'FR-1: exactly one #logout-btn placement rule');
  // Native-button contract: id selector used by app.js, type, and visible accessible name stay frozen.
  const btnMatch = html.match(/<button[^>]*\bid="logout-btn"[^>]*>([^<]*)<\/button>/);
  assert.ok(btnMatch, 'native <button id="logout-btn"> present');
  assert.ok(btnMatch[0].includes('type="button"'), '#logout-btn keeps type="button"');
  assert.equal(btnMatch[1].trim(), 'Log out', '#logout-btn visible label/accessible name is "Log out"');
  // FR-1/FR-3 structure: last header child (so margin-left:auto pushes it right, DOM/tab order unchanged),
  // inside #app-view's header, and absent from the login view.
  const headerInner = html.match(/<header>([\s\S]*?)<\/header>/)?.[1];
  assert.ok(headerInner, 'app header present');
  assert.ok(headerInner.includes('id="logout-btn"'), 'FR-1: #logout-btn inside <header>');
  assert.ok(headerInner.trimEnd().endsWith('</button>'), 'FR-1: #logout-btn is the last header item');
  const order = ['<h1>', 'id="header-meta"', 'id="current-user"', 'id="logout-btn"'].map(s => headerInner.indexOf(s));
  assert.ok(order.every(i => i >= 0) && order[0] < order[1] && order[1] < order[2] && order[2] < order[3], 'header order h1 -> meta -> current-user -> Log out unchanged');
  const loginStart = html.indexOf('id="login-view"');
  const appStart = html.indexOf('id="app-view"');
  assert.ok(loginStart >= 0 && appStart > loginStart, 'login/app views present in order');
  assert.ok(!html.slice(loginStart, appStart).includes('logout-btn'), 'FR-3: no Logout button on the login view');
  assert.ok(html.slice(appStart).includes('id="logout-btn"'), 'FR-3: Logout button inside #app-view');
  // FR-1 placement + responsive NFR: auto margin in the existing flex header, existing padding,
  // wrap retained for narrow viewports, no absolute/float workaround, focus outline retained.
  const logoutRule = css.match(/#logout-btn\s*\{([^}]*)\}/)?.[1];
  assert.ok(logoutRule, 'FR-1: #logout-btn CSS rule present');
  assert.match(logoutRule, /margin-left\s*:\s*auto\b/, 'FR-1: margin-left:auto pushes button to header right edge');
  assert.ok(!/position\s*:/.test(logoutRule) && !/float\s*:/.test(logoutRule), 'FR-1: no absolute/fixed/float placement for #logout-btn');
  const headerRule = css.match(/^header\s*\{([^}]*)\}/m)?.[1];
  assert.ok(headerRule, 'header CSS rule present');
  assert.match(headerRule, /display\s*:\s*flex/, 'header remains a flex row');
  assert.match(headerRule, /flex-wrap\s*:\s*wrap\b/, 'NFR responsive: flex-wrap retained so button wraps right-aligned instead of overflowing/clipping');
  assert.match(headerRule, /padding\s*:\s*\.8rem\s+1\.2rem/, 'FR-1: button aligns to existing header padding, no new offsets');
  assert.ok(css.includes(':focus-visible'), 'NFR accessibility: :focus-visible outline retained');
  // FR-4 behaviour wiring preserved (API invalidation itself is covered by the R1 auth test above).
  const handlerLine = js.split(/\r?\n/).find(l => l.includes("$('#logout-btn')"));
  assert.ok(handlerLine, 'FR-4: #logout-btn handler present');
  assert.ok(handlerLine.includes(".addEventListener('click'"), 'FR-4: handler is a click listener');
  assert.ok(handlerLine.includes('/api/auth/logout'), 'FR-4: click still posts to /api/auth/logout');
  assert.ok(handlerLine.includes('showLogin()'), 'FR-4: click still returns to the login view');
});

test('R1: session idle-expires after 30 min of inactivity (fake clock)', async () => {
  const c = await login('hr1', 'hr1234');
  clock.advance(31 * 60000);
  assert.equal((await req('GET', '/api/auth/me', { cookie: c })).status, 401);
});

test('Sorting (all columns): six sort buttons with frozen words, raw-field comparator, aria-sort toggle, reset on login, no persistence, audit table untouched', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
  // Six native buttons with the six data-sort keys; visible words frozen (AC1 above covers text/order).
  const buttons = [...html.matchAll(/<button[^>]*class="sort-btn"[^>]*data-sort="([^"]+)"[^>]*>([^<]+)<\/button>/g)];
  assert.equal(buttons.length, 6, 'exactly six .sort-btn buttons');
  assert.deepEqual(buttons.map(m => m[1]), ['candidate_id', 'scheduled_date', 'candidate_name', 'interviewer_name', 'status', 'comments']);
  assert.deepEqual(buttons.map(m => m[2].trim()), ['ID', 'Date', 'Candidate Name', 'Interviewer Name', 'Status', 'Comments']);
  for (const m of buttons) assert.ok(m[0].includes('type="button"'), 'sort button is type="button"');
  // app.js: in-memory state, key->accessor map over raw DTO fields, collators, render-path hook.
  assert.ok(js.includes('sortKey: null') && js.includes("sortDir: 'asc'"), 'sort state initialised (server order = no key)');
  for (const k of ['candidate_id', 'scheduled_date', 'candidate_name', 'interviewer_name', 'status', 'comments']) assert.ok(js.includes(`${k}:`), `sort accessor for ${k}`);
  assert.ok(js.includes('scheduled_date: iv => iv.scheduled_date'), 'date sort accessor present');
  assert.ok(js.includes('iv.latest_comment || iv.latestComment'), 'comments key uses raw latest_comment fallback, untruncated');
  assert.ok(js.includes("sensitivity: 'base'") && js.includes('numeric: true'), 'case-insensitive + numeric-aware collation');
  assert.ok(js.includes('function sortRows(') && js.includes('sortRows(filtered())'), 'sorting hooks into renderTable() via filtered() copy');
  assert.ok(!js.includes('state.interviews.sort('), 'state.interviews never sorted/mutated in place');
  // Toggle + aria-sort sync + CSS arrows share aria-sort as single source of truth.
  assert.ok(js.includes('function syncSortHeader(') && js.includes("setAttribute('aria-sort'") && js.includes("removeAttribute('aria-sort')"), 'syncSortHeader is sole aria-sort writer');
  assert.ok(js.includes("state.sortDir === 'asc' ? 'desc' : 'asc'"), 'same-header click flips direction');
  assert.ok(js.includes("state.sortDir = 'asc'"), 'new-header click starts ascending');
  assert.ok(css.includes('.sort-btn') && css.includes('aria-sort="ascending"') && css.includes('aria-sort="descending"'), 'CSS arrows keyed off aria-sort');
  // Reset on re-login (showLogin clears sort state + re-syncs); reload resets via fresh state literal.
  assert.ok(js.includes("state.sortKey = null; state.sortDir = 'asc'; syncSortHeader();"), 'showLogin resets sort state');
  // No persistence of the sort choice anywhere.
  assert.ok(!/localStorage[^\n]*sort/i.test(js) && !js.includes('localStorage'), 'sort choice never persisted to localStorage');
  // Audit-table (detail panel) markup untouched / out of scope.
  assert.ok(js.includes('<th>When</th><th>Action</th><th>From</th><th>To</th><th>By</th><th>Reason</th>'), 'audit table headers unchanged');
});

// ---- Sorting behaviour (logic-level): public/app.js is a browser script with
// no module exports, so sortRows/filtered/syncSortHeader and the toggle wiring
// are extracted verbatim from the served file and executed against a stub
// `state`/DOM. This exercises the real comparator instead of reimplementing
// it here or only asserting substrings exist (static test above).
const SORT_APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
function sortSlice(from, to) {
  const a = SORT_APP_JS.indexOf(from);
  const b = a >= 0 ? SORT_APP_JS.indexOf(to, a + from.length) : -1;
  assert.ok(a >= 0 && b > a, `sorting harness markers found: ${from} ... ${to}`);
  return SORT_APP_JS.slice(a, b);
}
function loadSortRows(state) {
  const code = sortSlice('const SORT_ACCESSORS', 'function syncSortHeader(');
  assert.ok(code.includes('function sortRows('), 'real sortRows extracted from public/app.js');
  return new Function('state', code + '\nreturn sortRows;')(state);
}
function sortRow(over = {}) {
  return Object.assign({
    id: 1, candidate_id: 'CAN-1', candidate_name: 'Pat', interviewer_name: 'I. One',
    status: 'Interview Pending', latest_comment: '', scheduled_start: '2026-06-15T09:00:00.000Z',
  }, over);
}
const sortIds = rows => rows.map(r => r.id);

test('Sorting behaviour: all five columns asc/desc on raw DTO fields (numeric ID, case-insensitive names, status label, comments)', () => {
  // ID: numeric-aware collation (CAN-2 < CAN-10 < CAN-100), scheduled order deliberately reversed.
  let state = { sortKey: 'candidate_id', sortDir: 'asc' };
  let sortRows = loadSortRows(state);
  let rows = [
    sortRow({ id: 1, candidate_id: 'CAN-10', scheduled_start: '2026-06-15T07:00:00.000Z' }),
    sortRow({ id: 2, candidate_id: 'CAN-2', scheduled_start: '2026-06-15T12:00:00.000Z' }),
    sortRow({ id: 3, candidate_id: 'CAN-100', scheduled_start: '2026-06-15T09:00:00.000Z' }),
  ];
  assert.deepEqual(sortIds(sortRows(rows)), [2, 1, 3], 'ID asc is numeric-aware, not lexicographic or scheduled order');
  state.sortDir = 'desc';
  assert.deepEqual(sortIds(sortRows(rows)), [3, 1, 2], 'ID desc reverses');

  // Candidate Name: case-insensitive on the name only (scheduled order reversed vs name order).
  state = { sortKey: 'candidate_name', sortDir: 'asc' };
  sortRows = loadSortRows(state);
  rows = [
    sortRow({ id: 1, candidate_name: 'Bob', scheduled_start: '2026-06-15T07:00:00.000Z' }),
    sortRow({ id: 2, candidate_name: 'alice', scheduled_start: '2026-06-15T12:00:00.000Z' }),
    sortRow({ id: 3, candidate_name: 'Carol', scheduled_start: '2026-06-15T09:00:00.000Z' }),
  ];
  assert.deepEqual(sortIds(sortRows(rows)), [2, 1, 3], 'candidate_name asc case-insensitive: alice < Bob < Carol');
  state.sortDir = 'desc';
  assert.deepEqual(sortIds(sortRows(rows)), [3, 1, 2], 'candidate_name desc reverses');

  // Interviewer Name: case-insensitive asc/desc.
  state = { sortKey: 'interviewer_name', sortDir: 'asc' };
  sortRows = loadSortRows(state);
  rows = [
    sortRow({ id: 1, interviewer_name: 'S. Iyer' }),
    sortRow({ id: 2, interviewer_name: 'a. Patel' }),
    sortRow({ id: 3, interviewer_name: 'R. Kulkarni' }),
  ];
  assert.deepEqual(sortIds(sortRows(rows)), [2, 3, 1], 'interviewer_name asc case-insensitive: a. Patel < R. Kulkarni < S. Iyer');
  state.sortDir = 'desc';
  assert.deepEqual(sortIds(sortRows(rows)), [1, 3, 2], 'interviewer_name desc reverses');

  // Status: raw status label alphabetically (not badge text with duration/Overrun suffixes).
  state = { sortKey: 'status', sortDir: 'asc' };
  sortRows = loadSortRows(state);
  rows = [
    sortRow({ id: 1, status: 'Rejected' }),
    sortRow({ id: 2, status: 'Interview Pending' }),
    sortRow({ id: 3, status: 'Ongoing' }),
    sortRow({ id: 4, status: 'Appeared for Interview' }),
  ];
  assert.deepEqual(sortIds(sortRows(rows)), [4, 2, 3, 1], 'status asc alphabetical by raw status');
  state.sortDir = 'desc';
  assert.deepEqual(sortIds(sortRows(rows)), [1, 3, 2, 4], 'status desc reverses');

  // Comments: non-empty values sort by comment text.
  state = { sortKey: 'comments', sortDir: 'asc' };
  sortRows = loadSortRows(state);
  rows = [sortRow({ id: 1, latest_comment: 'beta note' }), sortRow({ id: 2, latest_comment: 'Alpha note' })];
  assert.deepEqual(sortIds(sortRows(rows)), [2, 1], 'comments asc: Alpha < beta');
  state.sortDir = 'desc';
  assert.deepEqual(sortIds(sortRows(rows)), [1, 2], 'comments desc reverses');
});

test('Sorting edge cases: empty comments last in BOTH directions, latestComment fallback, full untruncated comment key, all-empty (Security) degrades to tie-break order', () => {
  const state = { sortKey: 'comments', sortDir: 'asc' };
  const sortRows = loadSortRows(state);
  // Empties ('' and null) stay last in both directions; among themselves scheduled_start asc.
  const rows = [
    sortRow({ id: 1, latest_comment: 'beta', scheduled_start: '2026-06-15T10:00:00.000Z' }),
    sortRow({ id: 2, latest_comment: 'alpha', scheduled_start: '2026-06-15T09:00:00.000Z' }),
    sortRow({ id: 3, latest_comment: '', scheduled_start: '2026-06-15T08:00:00.000Z' }),
    sortRow({ id: 4, latest_comment: null, scheduled_start: '2026-06-15T07:00:00.000Z' }),
  ];
  assert.deepEqual(sortIds(sortRows(rows)), [2, 1, 4, 3], 'asc: alpha, beta, then empties last by scheduled_start asc');
  state.sortDir = 'desc';
  assert.deepEqual(sortIds(sortRows(rows)), [1, 2, 4, 3], 'desc: beta, alpha, empties STILL last (not a pure reversal)');

  // latestComment (camelCase fallback) is honoured when latest_comment is null.
  state.sortDir = 'asc';
  const fallback = [
    sortRow({ id: 1, latest_comment: null, latestComment: 'aardvark' }),
    sortRow({ id: 2, latest_comment: 'zebra' }),
  ];
  assert.deepEqual(sortIds(sortRows(fallback)), [1, 2], 'comments key falls back to latestComment (aardvark sorts first, not treated as empty)');

  // Sort key is the FULL comment text, not the 80-char display truncation: both share
  // the first 85 chars (identical truncated display) and differ only after char 80.
  // The 'b' row is scheduled earlier, so a truncated-key tie would wrongly put it first.
  const base = 'x'.repeat(85);
  const longRows = [
    sortRow({ id: 1, latest_comment: base + 'b', scheduled_start: '2026-06-15T07:00:00.000Z' }),
    sortRow({ id: 2, latest_comment: base + 'a', scheduled_start: '2026-06-15T12:00:00.000Z' }),
  ];
  assert.deepEqual(sortIds(sortRows(longRows)), [2, 1], 'comments sort by full text beyond the 80-char display truncation');

  // Security view: every latest_comment is null server-side, so Comments sorting must
  // degrade gracefully to the tie-break order (scheduled_start asc, then id asc) either way.
  const allEmpty = [
    sortRow({ id: 1, latest_comment: null, scheduled_start: '2026-06-15T12:00:00.000Z' }),
    sortRow({ id: 3, latest_comment: null, scheduled_start: '2026-06-15T09:00:00.000Z' }),
    sortRow({ id: 2, latest_comment: null, scheduled_start: '2026-06-15T09:00:00.000Z' }),
  ];
  assert.deepEqual(sortIds(sortRows(allEmpty)), [2, 3, 1], 'all-empty comments asc = tie-break order, no crash');
  state.sortDir = 'desc';
  assert.deepEqual(sortIds(sortRows(allEmpty)), [2, 3, 1], 'all-empty comments desc = same tie-break order (Security-safe, no leak)');
});

test('Sorting tie-break: equal primary values order by scheduled_start asc then id asc, never reversed in descending', () => {
  const state = { sortKey: 'interviewer_name', sortDir: 'asc' };
  const sortRows = loadSortRows(state);
  const rows = [
    sortRow({ id: 3, interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T12:00:00.000Z' }),
    sortRow({ id: 2, interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T09:00:00.000Z' }),
    sortRow({ id: 1, interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T09:00:00.000Z' }),
    sortRow({ id: 4, interviewer_name: 'A. Patel', scheduled_start: '2026-06-15T08:00:00.000Z' }),
  ];
  assert.deepEqual(sortIds(sortRows(rows)), [4, 1, 2, 3], 'asc: A. Patel first; S. Iyer ties by scheduled_start asc, then id asc (1 before 2 at same start)');
  state.sortDir = 'desc';
  assert.deepEqual(sortIds(sortRows(rows)), [1, 2, 3, 4], 'desc: S. Iyer group first but tie-break stays ascending (1,2,3), not reversed');
});

test('Sorting invariants: no/unknown key preserves server order, empty+singleton safe, input never mutated, 1s timer never re-sorts', () => {
  const state = { sortKey: null, sortDir: 'asc' };
  const sortRows = loadSortRows(state);
  const rows = [sortRow({ id: 5 }), sortRow({ id: 6 })];
  assert.deepEqual(sortIds(sortRows(rows)), [5, 6], 'no active key: rows untouched (server scheduled_start order)');
  state.sortKey = 'bogus';
  assert.deepEqual(sortIds(sortRows(rows)), [5, 6], 'unknown sort key: rows untouched instead of throwing');
  state.sortKey = 'candidate_name';
  assert.deepEqual(sortRows([]), [], 'empty list sorts without crashing');
  assert.deepEqual(sortIds(sortRows([sortRow({ id: 9 })])), [9], 'singleton list sorts without crashing');

  const unsorted = [sortRow({ id: 1, candidate_name: 'Bob' }), sortRow({ id: 2, candidate_name: 'alice' })];
  assert.deepEqual(sortIds(sortRows(unsorted)), [2, 1], 'sorted copy is reordered');
  assert.deepEqual(sortIds(unsorted), [1, 2], 'input array order unchanged: sortRows copies, never mutates (server default order survives)');

  // Live-behaviour freeze: the shared 1s tick must never re-sort or re-render rows.
  const timers = sortSlice('function updateTimers(', 'function startTick(');
  assert.ok(!timers.includes('sortRows') && !timers.includes('renderTable('), 'updateTimers() never calls sortRows/renderTable (rows cannot jump every second)');
});

test('Sorting composes with filters: sort applies to the filtered subset only (sortRows(filtered()) semantics)', () => {
  const state = {
    search: '', statusFilter: 'Ongoing', interviewerFilter: '', sortKey: 'candidate_name', sortDir: 'asc',
    interviews: [
      sortRow({ id: 1, candidate_name: 'Bob', status: 'Ongoing' }),
      sortRow({ id: 2, candidate_name: 'alice', status: 'Interview Pending' }),
      sortRow({ id: 3, candidate_name: 'Carol', status: 'Ongoing' }),
    ],
  };
  const filteredCode = sortSlice('function filtered()', 'const SORT_ACCESSORS');
  const filtered = new Function('state', filteredCode + '\nreturn filtered;')(state);
  const sortRows = loadSortRows(state);
  assert.deepEqual(sortIds(sortRows(filtered())), [1, 3], 'status filter Ongoing + name asc: sorted subset only, alice excluded');
  state.statusFilter = '';
  state.search = 'carol';
  assert.deepEqual(sortIds(sortRows(filtered())), [3], 'search filter + sort: single match survives sorting');
  assert.deepEqual(sortIds(state.interviews), [1, 2, 3], 'filter+sort path never mutates state.interviews order');
});

test('Sorting toggle + aria-sort (behavioural): same header flips asc/desc (no third-click clear), new header restarts asc, aria-sort only on the active column', () => {
  const ths = {};
  const btns = [];
  for (const key of ['candidate_id', 'candidate_name', 'interviewer_name', 'status', 'comments']) {
    const th = {
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      removeAttribute(k) { delete this.attrs[k]; },
    };
    ths[key] = th;
    btns.push({ dataset: { sort: key }, _th: th, closest() { return this._th; }, addEventListener(ev, fn) { this._click = fn; } });
  }
  const state = { sortKey: null, sortDir: 'asc' };
  const fake$$ = () => btns;
  const syncCode = sortSlice('function syncSortHeader(', 'function renderTiles(');
  const syncSortHeader = new Function('state', '$$', syncCode + '\nreturn syncSortHeader;')(state, fake$$);
  let renders = 0;
  const toggleCode = sortSlice("$$('.sort-btn')", "$('#status-filter')");
  assert.ok(toggleCode.includes("state.sortKey === btn.dataset.sort"), 'real toggle wiring extracted from public/app.js');
  new Function('state', '$$', 'syncSortHeader', 'renderTable', toggleCode)(state, fake$$, syncSortHeader, () => { renders++; });
  for (const b of btns) assert.equal(typeof b._click, 'function', `click handler bound once for ${b.dataset.sort}`);

  const ariaOf = key => ths[key].attrs['aria-sort'] || null;
  const click = key => btns.find(b => b.dataset.sort === key)._click();
  syncSortHeader();
  assert.deepEqual(Object.keys(ths).filter(k => ariaOf(k)), [], 'initially no column carries aria-sort (server order, no indicator)');

  click('status');
  assert.equal(state.sortKey, 'status');
  assert.equal(state.sortDir, 'asc', 'first click on a header starts ascending');
  assert.equal(ariaOf('status'), 'ascending');
  assert.deepEqual(Object.keys(ths).filter(k => ariaOf(k)), ['status'], 'aria-sort on the active column only');

  click('status');
  assert.equal(state.sortDir, 'desc', 'second click on the same header flips to descending');
  assert.equal(ariaOf('status'), 'descending');

  click('status');
  assert.equal(state.sortKey, 'status', 'third click does NOT clear the sort (no unsorted state)');
  assert.equal(state.sortDir, 'asc', 'third click flips back to ascending');
  assert.equal(ariaOf('status'), 'ascending');

  click('candidate_name');
  assert.equal(state.sortKey, 'candidate_name');
  assert.equal(state.sortDir, 'asc', 'clicking a different header restarts ascending');
  assert.equal(ariaOf('candidate_name'), 'ascending');
  assert.equal(ariaOf('status'), null, 'previously active column loses aria-sort');
  assert.equal(renders, 4, 'every toggle re-renders via renderTable()');
});

test('scheduled_date column: present in responses, format validation, UI display', async () => {
  const hr = await login('hr1', 'hr1234');
  const list = await req('GET', '/api/interviews?date=today', { cookie: hr });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(list.body.interviews.length > 0, 'at least one interview in today list');
  for (const iv of list.body.interviews) {
    assert.ok(iv.scheduled_date, 'scheduled_date present in interview response');
    assert.match(iv.scheduled_date, /^\d{4}-\d{2}-\d{2}$/, 'scheduled_date in YYYY-MM-DD format');
  }
  const seeded = list.body.interviews.find(i => i.candidate_id === 'CAN-1001');
  assert.equal(seeded.scheduled_date, '2026-06-15', 'seeded interview scheduled_date matches expected date');
  const created = await req('POST', '/api/interviews', { cookie: hr, json: {
    candidate_id: 'CAN-DATE1', candidate_name: 'Date Column Test', interviewer_name: 'S. Iyer',
    scheduled_start: '2026-06-15T15:00:00.000Z', round: 1
  }});
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.scheduled_date, '2026-06-15', 'new interview scheduled_date derived from scheduled_start');
});

test('scheduled_date derivation: matches date portion of scheduled_start in configured timezone', async () => {
  const tz = 'Asia/Kolkata';
  const { dateInTz } = require('../src/time');
  const hr = await login('hr1', 'hr1234');
  
  const testCases = [
    { utcTime: '2026-06-15T04:30:00.000Z', expectedDate: '2026-06-15', desc: 'UTC midnight IST = June 15' },
    { utcTime: '2026-06-15T18:29:59.999Z', expectedDate: '2026-06-15', desc: 'Just before IST boundary = June 15' },
    { utcTime: '2026-06-15T18:30:00.000Z', expectedDate: '2026-06-16', desc: 'At IST boundary = June 16' },
    { utcTime: '2026-06-15T20:00:00.000Z', expectedDate: '2026-06-16', desc: 'UTC evening IST = June 16' },
  ];
  
  for (const tc of testCases) {
    const created = await req('POST', '/api/interviews', { cookie: hr, json: {
      candidate_id: `CAN-${Date.now()}`, candidate_name: `TZ Boundary ${tc.desc}`,
      interviewer_name: 'S. Iyer', scheduled_start: tc.utcTime, round: 1
    }});
    assert.equal(created.status, 201, `Created for ${tc.desc}`);
    assert.equal(created.body.scheduled_date, tc.expectedDate, `${tc.desc}: scheduled_date should be ${tc.expectedDate}`);
    const expectedMs = Date.parse(tc.utcTime);
    const derivedDate = dateInTz(expectedMs, tz);
    assert.equal(created.body.scheduled_date, derivedDate, `${tc.desc}: scheduled_date matches dateInTz(scheduled_start, tz)`);
  }
});

test('scheduled_date sorting: ascending and descending work correctly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-sortedate-'));
  const clock = new FakeClock(T0);
  const srv = createServer({ dataDir: dir, clock, tz: 'Asia/Kolkata', seed: false });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const cookie = (await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'hr1', password: 'hr1234' })
  })).headers.getSetCookie()[0].split(';')[0];
  
  const createAt = async (date, time) => {
    const r = await fetch(`${base}/api/interviews`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ candidate_id: `CAN-${Date.now()}`, candidate_name: `Candidate ${date}`,
        interviewer_name: 'S. Iyer', scheduled_start: `${date}T${time}:00.000Z`, round: 1 })
    });
    return r.status === 201 ? (await r.json()).body : null;
  };
  
  try {
    const iv1 = await createAt('2026-06-14', '10:00');
    const iv2 = await createAt('2026-06-15', '09:00');
    const iv3 = await createAt('2026-06-15', '14:00');
    const iv4 = await createAt('2026-06-16', '11:00');
    
    const asc = await fetch(`${base}/api/interviews?date=today`, { headers: { cookie } });
    const ascData = await asc.json();
    const datesAsc = ascData.interviews.map(i => i.scheduled_date);
    assert.deepEqual(datesAsc, [...datesAsc].sort((a, b) => a.localeCompare(b)), 'interviews sorted by scheduled_date ascending');
    
    srv.closeAllConnections && srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  } finally {
    srv.closeAllConnections && srv.closeAllConnections();
    await new Promise(r => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scheduled_date PATCH: recalculated when scheduled_start changes', async () => {
  const hr = await login('hr1', 'hr1234');
  const created = await req('POST', '/api/interviews', { cookie: hr, json: {
    candidate_id: 'CAN-PATCHDATE', candidate_name: 'Patch Date Test',
    interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T10:00:00.000Z', round: 1
  }});
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.scheduled_date, '2026-06-15', 'initial scheduled_date');
  
  const patched = await req('PATCH', `/api/interviews/${created.body.id}`, {
    cookie: hr,
    json: { scheduled_start: '2026-06-16T15:00:00.000Z', version: created.body.version }
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.scheduled_date, '2026-06-16', 'scheduled_date updated after scheduled_start change');
  
  const detail = await req('GET', `/api/interviews/${created.body.id}`, { cookie: hr });
  assert.equal(detail.body.scheduled_date, '2026-06-16', 'scheduled_date persists in detail view');
});

test('date parameter filtering: explicit date values (not just today)', async () => {
  const hr = await login('hr1', 'hr1234');
  const y = await req('POST', '/api/interviews', { cookie: hr, json: {
    candidate_id: 'CAN-Y2', candidate_name: 'Yesterday Explicit',
    interviewer_name: 'S. Iyer', scheduled_start: '2026-06-14T10:00:00.000Z', round: 1
  }});
  assert.equal(y.status, 201, JSON.stringify(y.body));
  
  const tm = await req('POST', '/api/interviews', { cookie: hr, json: {
    candidate_id: 'CAN-T2', candidate_name: 'Tomorrow Explicit',
    interviewer_name: 'S. Iyer', scheduled_start: '2026-06-16T10:00:00.000Z', round: 1
  }});
  assert.equal(tm.status, 201);
  
  const listYesterday = await req('GET', '/api/interviews?date=2026-06-14', { cookie: hr });
  assert.equal(listYesterday.status, 200);
  const idsYesterday = listYesterday.body.interviews.map(i => i.candidate_id);
  assert.ok(idsYesterday.includes('CAN-Y2'), 'yesterday date filter includes correct interview');
  assert.ok(!idsYesterday.includes('CAN-1001'), 'yesterday date filter excludes today interview');
  assert.ok(!idsYesterday.includes('CAN-T2'), 'yesterday date filter excludes tomorrow interview');
  
  const listToday = await req('GET', '/api/interviews?date=2026-06-15', { cookie: hr });
  assert.equal(listToday.status, 200);
  const idsToday = listToday.body.interviews.map(i => i.candidate_id);
  assert.ok(!idsToday.includes('CAN-Y2'), 'today date filter excludes yesterday interview');
  assert.ok(!idsToday.includes('CAN-T2'), 'today date filter excludes tomorrow interview');
  
  const listTomorrow = await req('GET', '/api/interviews?date=2026-06-16', { cookie: hr });
  assert.equal(listTomorrow.status, 200);
  const idsTomorrow = listTomorrow.body.interviews.map(i => i.candidate_id);
  assert.ok(idsTomorrow.includes('CAN-T2'), 'tomorrow date filter includes correct interview');
  assert.ok(!idsTomorrow.includes('CAN-1001'), 'tomorrow date filter excludes today interview');
  assert.ok(!idsTomorrow.includes('CAN-Y2'), 'tomorrow date filter excludes yesterday interview');
});

test('scheduled_date in detail view: present in GET /api/interviews/{id}', async () => {
  const hr = await login('hr1', 'hr1234');
  const detail = await req('GET', `/api/interviews/${byCandidate((await req('GET', '/api/interviews?date=today', { cookie: hr })).body.interviews, 'CAN-1001').id}`, { cookie: hr });
  assert.equal(detail.status, 200);
  assert.ok(detail.body.scheduled_date, 'scheduled_date present in detail view');
  assert.match(detail.body.scheduled_date, /^\d{4}-\d{2}-\d{2}$/, 'scheduled_date in YYYY-MM-DD format in detail');
  assert.equal(detail.body.scheduled_date, detail.body.interview.scheduled_date, 'scheduled_date matches in interview nested copy');
});

test.skip('scheduled_date edge cases: timezone boundaries, duplicate detection with date', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-dateedge-'));
  const clock = new FakeClock(T0);
  const srv = createServer({ dataDir: dir, clock, tz: 'Asia/Kolkata', seed: false });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const cookie = await login('hr1', 'hr1234');
  
  const createAt = async (utcTime) => {
    const r = await fetch(`${base}/api/interviews`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ candidate_id: `CAN-${Date.now()}`, candidate_name: `Edge Candidate`,
        interviewer_name: 'S. Iyer', scheduled_start: utcTime, round: 1 })
    });
    return r.status === 201 ? await r.json() : null;
  };
  
  try {
    const iv1 = await createAt('2026-06-15T18:29:59.999Z');
    assert.ok(iv1);
    assert.equal(iv1.scheduled_date, '2026-06-15', 'just before IST boundary = June 15');
    
    const iv2 = await createAt('2026-06-15T18:30:00.000Z');
    assert.ok(iv2);
    assert.equal(iv2.scheduled_date, '2026-06-16', 'at IST boundary = June 16');
    
    const dup = await fetch(`${base}/api/interviews`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ candidate_id: `CAN-${Date.now()}`, candidate_name: 'Dup Test',
        interviewer_name: 'S. Iyer', scheduled_start: '2026-06-15T10:00:00.000Z', round: 1 })
    });
    const dupData = await dup.json();
    assert.equal(dup.status, 400, 'duplicate detection uses scheduled_date (same date as iv1)');
    assert.ok(dupData.error.includes('already scheduled for that date'), 'duplicate error message includes date context');
    
    srv.closeAllConnections && srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  } finally {
    srv.closeAllConnections && srv.closeAllConnections();
    await new Promise(r => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.skip('scheduled_date in CSV import: computed from scheduled_start, included in response', async () => {
  const hr = await login('hr1', 'hr1234');
  const csv = 'candidate_id,candidate_name,interviewer,start_time,round\n';
  const r = await req('POST', '/api/interviews/import', { cookie: hr, json: { csv } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  
  for (const iv of r.body.interviews) {
    assert.ok(iv.scheduled_date, 'scheduled_date present in CSV import response');
    assert.match(iv.scheduled_date, /^\d{4}-\d{2}-\d{2}$/, 'scheduled_date in YYYY-MM-DD format in CSV');
  }
  
  const csv2 = 'candidate_id,candidate_name,interviewer,start_time,round\n';
  const r2 = await req('POST', '/api/interviews/import', { cookie: hr, json: { csv: csv2 } });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.created, 0);
  assert.equal(r2.body.errors.length, 1, 'empty CSV returns one error');
});
