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

test('AC1: dashboard HTML has exactly the five headers in order', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const thead = html.match(/<thead><tr>(.*?)<\/tr><\/thead>/s)[1];
  const headers = [...thead.matchAll(/<th>([^<]+)<\/th>/g)].map(m => m[1]);
  assert.deepEqual(headers, ['ID', 'Candidate Name', 'Interviewer Name', 'Status', 'Comments']);
});

test('R1/R2: unauthenticated 401, bad login 401, health ok', async () => {
  assert.equal((await req('GET', '/api/interviews?date=today')).status, 401);
  assert.equal((await req('POST', '/api/auth/login', { json: { username: 'hr1', password: 'wrong' } })).status, 401);
  assert.equal((await req('GET', '/api/health')).status, 200);
  assert.equal((await req('GET', '/api/interviews?date=today', { cookie: intCookie })).status, 200);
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

test('R1: session idle-expires after 30 min of inactivity (fake clock)', async () => {
  const c = await login('hr1', 'hr1234');
  clock.advance(31 * 60000);
  assert.equal((await req('GET', '/api/auth/me', { cookie: c })).status, 401);
});
