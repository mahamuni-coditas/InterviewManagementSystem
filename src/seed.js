'use strict';
const crypto = require('crypto');
const { STATUS } = require('./stateMachine');
const { dateInTz, wallToUtc, partsInTz } = require('./time');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}
function verifyPassword(pw, stored) {
  try {
    const [scheme, salt, hash] = String(stored).split(':');
    if (scheme !== 'scrypt') return false;
    const a = Buffer.from(hash, 'hex');
    const b = crypto.scryptSync(String(pw), salt, 64);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}

// Demo users (spec §9). Passwords documented in README.
const DEMO_USERS = [
  { username: 'hr1', display_name: 'HR Coordinator', role: 'HR', password: 'hr1234' },
  { username: 'sec1', display_name: 'Security Officer', role: 'SECURITY', password: 'sec1234' },
  { username: 'int1', display_name: 'R. Kulkarni', role: 'INTERVIEWER', password: 'int1234' },
];

function ensureUsers(store) {
  const byName = {};
  for (const u of store.data.users) byName[u.username] = u;
  for (const d of DEMO_USERS) {
    if (!byName[d.username]) {
      const user = { id: store.nextId(), username: d.username, display_name: d.display_name, role: d.role, password_hash: hashPassword(d.password), created_at: Date.now() };
      store.data.users.push(user); byName[d.username] = user;
    }
  }
  return byName;
}

function audit(store, interviewId, actor, action, from, to, reason, now) {
  store.data.audit.push({
    id: store.nextId(), interview_id: interviewId,
    actor_id: actor ? actor.id : null, actor_role: actor ? actor.role : 'SYSTEM',
    action, from_status: from || null, to_status: to || null, reason: reason || null, created_at: now,
  });
}

function addComment(store, interviewId, author, text, now) {
  const c = { id: store.nextId(), interview_id: interviewId, author_id: author.id, author_name: author.display_name || author.username, text: String(text), created_at: now };
  store.data.comments.push(c);
  return c;
}

// Idempotent demo seed relative to clock.now() (spec §9 / R16, plan v1.1).
// Every row gets the configured 30-minute slot; CAN-1003 started 35 min ago
// so it is already past its slot (amber overrun) on first load.
function seedDemo(store, clock, tz, slotMinutes = 30) {
  const slot = Number.isFinite(Number(slotMinutes)) && Number(slotMinutes) > 0 ? Number(slotMinutes) : 30;
  const users = ensureUsers(store);
  const now = clock.now();
  const today = dateInTz(now, tz);
  const p = partsInTz(now, tz);
  const at = (h, m) => wallToUtc(p.year, p.month, p.day, h, m, 0, tz);
  const int1 = users.int1;
  const rows = [
    { candidate_id: 'CAN-1001', candidate_name: 'Asha Verma', interviewer_name: 'R. Kulkarni', interviewer_user_id: int1.id, round: 1, scheduled_start: at(10, 0), status: STATUS.PENDING },
    { candidate_id: 'CAN-1002', candidate_name: 'Rahul Nair', interviewer_name: 'S. Iyer', interviewer_user_id: null, round: 1, scheduled_start: at(10, 30), status: STATUS.APPEARED, appearedMsAgo: 12 * 60000 },
    { candidate_id: 'CAN-1003', candidate_name: 'Meera Shah', interviewer_name: 'R. Kulkarni', interviewer_user_id: int1.id, round: 1, scheduled_start: at(11, 0), status: STATUS.ONGOING, startedMsAgo: 35 * 60000 },
    { candidate_id: 'CAN-1004', candidate_name: 'Vikram Rao', interviewer_name: 'P. Menon', interviewer_user_id: null, round: 1, scheduled_start: at(11, 30), status: STATUS.ONGOING, startedMsAgo: 5 * 60000 },
    { candidate_id: 'CAN-1005', candidate_name: 'Sneha Joshi', interviewer_name: 'S. Iyer', interviewer_user_id: null, round: 1, scheduled_start: at(9, 0), status: STATUS.REJECTED, startedMsAgo: 95 * 60000, endedMsAgo: 45 * 60000, comment: 'Weak on system design' },
    { candidate_id: 'CAN-1006', candidate_name: 'Imran Sheikh', interviewer_name: 'P. Menon', interviewer_user_id: null, round: 1, scheduled_start: at(9, 30), status: STATUS.NEXT_ROUND, startedMsAgo: 80 * 60000, endedMsAgo: 30 * 60000, comment: 'Strong problem solving; moving to next round' },
  ];
  for (const r of rows) {
    const exists = store.data.interviews.some(i => i.candidate_id === r.candidate_id && i.round === r.round && i.scheduled_date === today);
    if (exists) continue;
    const iv = {
      id: store.nextId(), candidate_id: r.candidate_id, candidate_name: r.candidate_name,
      interviewer_name: r.interviewer_name, interviewer_user_id: r.interviewer_user_id || null,
      round: r.round, scheduled_date: today, scheduled_start: r.scheduled_start,
      slot_minutes: slot, scheduled_end: r.scheduled_start + slot * 60000, status: r.status,
      outcome: r.status === STATUS.REJECTED ? STATUS.REJECTED : r.status === STATUS.NEXT_ROUND ? STATUS.NEXT_ROUND : null,
      started_at: r.startedMsAgo != null ? now - r.startedMsAgo : null,
      ended_at: r.endedMsAgo != null ? now - r.endedMsAgo : null,
      appeared_at: r.appearedMsAgo != null ? now - r.appearedMsAgo : (r.startedMsAgo != null ? now - r.startedMsAgo - 60000 : null),
      verified_by: r.appearedMsAgo != null ? users.sec1.id : null, verified_at: r.appearedMsAgo != null ? now - r.appearedMsAgo : null,
      id_type: null, id_last4: null, photo_path: null, id_doc_path: null,
      flagged: 0, flag_reason: null, flagged_by: null, flagged_at: null,
      alert_fired_at: null, alert_ack_by: null, alert_ack_at: null,
      version: 1, created_at: now, updated_at: now,
    };
    store.data.interviews.push(iv);
    audit(store, iv.id, users.hr1, 'CREATED', null, STATUS.PENDING, 'Seed', now);
    if (iv.status !== STATUS.PENDING) audit(store, iv.id, users.sec1, 'VERIFIED', STATUS.PENDING, STATUS.APPEARED, null, iv.appeared_at || now);
    if (iv.started_at) audit(store, iv.id, users.hr1, 'STARTED', STATUS.APPEARED, STATUS.ONGOING, null, iv.started_at);
    if (iv.ended_at) audit(store, iv.id, users.hr1, 'COMPLETED', STATUS.ONGOING, iv.status, r.comment || null, iv.ended_at);
    if (r.comment) addComment(store, iv.id, users.hr1, r.comment, iv.ended_at || now);
  }
  store.persist();
}

module.exports = { hashPassword, verifyPassword, DEMO_USERS, ensureUsers, audit, addComment, seedDemo };
