'use strict';
// Interview Management System server (plan §3-§7, reduced to a single
// dependency-free Node process: JSON-file store + fs uploads + SSE).
// Server clock + derived alerts + server-side RBAC/state machine are the
// load-bearing choices from the plan; see README "Known limitations" for
// the storage-engine deviation (no native SQLite driver needed).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { SystemClock } = require('./clock');
const { Store } = require('./store');
const { dateInTz, parseScheduled, formatElapsed, slotEndMs } = require('./time');
const SM = require('./stateMachine');
const { alertState, effectiveThresholdMinutes } = require('./alertLogic');
const { verifyPassword, seedDemo, ensureUsers, audit, addComment } = require('./seed');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json' };

function loadDotEnv() {
  try {
    const txt = fs.readFileSync(path.join(process.cwd(), '.env'), 'utf8');
    for (const line of txt.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* optional */ }
}
function envInt(name, dflt) { const v = parseInt(process.env[name] || '', 10); return Number.isFinite(v) ? v : dflt; }
function envIntOrNull(name) {
  const raw = process.env[name];
  if (raw == null || raw === '') return null;
  const v = Number(raw);
  return Number.isFinite(v) ? v : null;
}
function parseSlotMinutes(raw, source) {
  if (raw == null) return 30;
  const v = Number(raw);
  if (!Number.isInteger(v) || v <= 0) throw new Error(`${source} must be a positive integer (minutes)`);
  return v;
}
function envBool(name, dflt) { const v = process.env[name]; return v == null ? dflt : !['0', 'false', 'no', ''].includes(v.toLowerCase()); }

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function fail(status, message) { throw new ApiError(status, message); }
function iso(ms) { return ms == null ? null : new Date(ms).toISOString(); }
function truthy(v) {
  if (v === true) return true;
  if (typeof v === 'string') return ['true', '1', 'on', 'yes'].includes(v.trim().toLowerCase());
  return v === 1;
}
function pick(obj, ...names) {
  for (const n of names) if (obj && obj[n] !== undefined && obj[n] !== null && obj[n] !== '') return obj[n];
  return undefined;
}

// ---- multipart parsing (manual; files kept in memory, validated before disk) ----
function parseMultipart(buf, contentType) {
  const m = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!m) fail(400, 'multipart boundary missing');
  const boundary = Buffer.from('--' + (m[1] || m[2]).trim());
  const fields = {}; const files = {};
  let start = buf.indexOf(boundary);
  if (start < 0) fail(400, 'invalid multipart body');
  start += boundary.length;
  while (start < buf.length) {
    // skip CRLF after boundary; "--" ends the body
    if (buf[start] === 45 && buf[start + 1] === 45) break;
    if (buf[start] === 13 && buf[start + 1] === 10) start += 2;
    else if (buf[start] === 10) start += 1;
    const headerEnd = buf.indexOf('\r\n\r\n', start);
    const headerEndLF = buf.indexOf('\n\n', start);
    let hEnd, hLen;
    if (headerEnd >= 0 && (headerEndLF < 0 || headerEnd < headerEndLF)) { hEnd = headerEnd; hLen = 4; }
    else if (headerEndLF >= 0) { hEnd = headerEndLF; hLen = 2; }
    else fail(400, 'invalid multipart part');
    const headers = buf.slice(start, hEnd).toString('utf8');
    const dataStart = hEnd + hLen;
    const next = buf.indexOf(boundary, dataStart);
    if (next < 0) fail(400, 'invalid multipart body');
    let dataEnd = next;
    if (buf[dataEnd - 2] === 13 && buf[dataEnd - 1] === 10) dataEnd -= 2;
    else if (buf[dataEnd - 1] === 10) dataEnd -= 1;
    const data = buf.slice(dataStart, dataEnd);
    const nameM = headers.match(/name="([^"]+)"/);
    const fileM = headers.match(/filename="([^"]*)"/);
    if (nameM) {
      const name = nameM[1];
      if (fileM && fileM[1] !== '') files[name] = { filename: fileM[1], data };
      else fields[name] = data.toString('utf8');
    }
    start = next + boundary.length;
  }
  return { fields, files };
}

function sniffImage(data) {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { ext: 'jpg', type: 'image/jpeg' };
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return { ext: 'png', type: 'image/png' };
  return null;
}
function validateImageFile(file, label, maxBytes) {
  if (!file || !file.data || file.data.length === 0) fail(400, `${label} image is required`);
  if (file.data.length > maxBytes) fail(400, `${label} image exceeds ${Math.round(maxBytes / 1048576)} MB limit`);
  if (file.filename) {
    const ext = (file.filename.toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1];
    if (ext && !['jpg', 'jpeg', 'png'].includes(ext)) fail(400, `${label} image must be JPEG or PNG`);
  }
  const sniff = sniffImage(file.data);
  if (!sniff) fail(400, `${label} image must be JPEG or PNG`);
  return sniff;
}

function createServer(options = {}) {
  // v1.1: booked slot defaults to 30 min, server-assigned; unset
  // ALERT_THRESHOLD_MINUTES means "one full slot" per interview.
  const slotMinutes = parseSlotMinutes(
    options.slotMinutes != null ? options.slotMinutes : (process.env.INTERVIEW_SLOT_MINUTES || null),
    'INTERVIEW_SLOT_MINUTES');
  const alertOverride = options.alertThresholdMinutes != null ? Number(options.alertThresholdMinutes)
    : envIntOrNull('ALERT_THRESHOLD_MINUTES');
  const cfg = {
    dataDir: options.dataDir || process.env.DATA_DIR || path.join(__dirname, '..', 'data'),
    tz: options.tz || process.env.TZ || 'Asia/Kolkata',
    slotMinutes,
    alertThresholdMinutes: alertOverride != null && Number.isFinite(alertOverride) ? alertOverride : null,
    redMultiplier: options.redMultiplier != null ? options.redMultiplier : envInt('ALERT_RED_MULTIPLIER', 2),
    waitingMinutes: options.waitingMinutes != null ? options.waitingMinutes : envInt('WAITING_ALERT_MINUTES', 20),
    sessionIdleMinutes: options.sessionIdleMinutes != null ? options.sessionIdleMinutes : envInt('SESSION_IDLE_MINUTES', 30),
    securityCanSeeComments: options.securityCanSeeComments != null ? options.securityCanSeeComments : envBool('SECURITY_CAN_SEE_COMMENTS', false),
    uploadMaxBytes: options.uploadMaxBytes != null ? options.uploadMaxBytes : envInt('UPLOAD_MAX_MB', 5) * 1048576,
    clock: options.clock || new SystemClock(),
  };
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.mkdirSync(path.join(cfg.dataDir, 'uploads'), { recursive: true });
  const store = new Store(cfg.dataDir, cfg.slotMinutes);
  const clock = cfg.clock;
  const now = () => clock.now();
  // Effective global threshold for responses: explicit override, else the slot.
  const globalThresholdMinutes = () => cfg.alertThresholdMinutes != null ? cfg.alertThresholdMinutes : cfg.slotMinutes;
  const thresholdFor = (iv) => effectiveThresholdMinutes(iv, cfg.alertThresholdMinutes);
  if (options.seed !== false) seedDemo(store, clock, cfg.tz, cfg.slotMinutes);
  else { ensureUsers(store); store.persist(); }

  const sseClients = new Set();
  function publish(event) {
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const c of sseClients) { try { c.res.write(payload); } catch { /* dead client */ } }
  }
  function publishUpsert(iv, type = 'interview.upserted') {
    publish({ type, id: iv.id, interview_id: iv.id, version: iv.version, status: iv.status, server_now: iso(now()) });
  }

  // ---------- DTO helpers ----------
  function canSeeComments(user) { return user.role !== 'SECURITY' || cfg.securityCanSeeComments; }
  function isOwn(iv, user) { return iv.interviewer_user_id === user.id || iv.interviewer_name === user.display_name; }
  function latestComment(ivId) {
    const list = store.data.comments.filter(c => c.interview_id === ivId).sort((a, b) => b.created_at - a.created_at);
    return list[0] || null;
  }
  function toDto(iv, user, { detail = false, justFired = false } = {}) {
    const t = now();
    const effThreshold = thresholdFor(iv);
    const alert = alertState(iv, t, effThreshold, cfg.redMultiplier, cfg.waitingMinutes);
    const lc = canSeeComments(user) ? latestComment(iv.id) : null;
    let elapsedSeconds = null;
    if (iv.status === SM.STATUS.ONGOING && iv.started_at != null) elapsedSeconds = Math.max(0, Math.floor((t - iv.started_at) / 1000));
    else if (iv.started_at != null && iv.ended_at != null) elapsedSeconds = Math.max(0, Math.floor((iv.ended_at - iv.started_at) / 1000));
    const dto = {
      id: iv.id,
      candidate_id: iv.candidate_id, candidate_name: iv.candidate_name,
      interviewer_name: iv.interviewer_name, interviewer_user_id: iv.interviewer_user_id || null,
      round: iv.round, scheduled_date: iv.scheduled_date, scheduled_start: iso(iv.scheduled_start),
      slot_minutes: iv.slot_minutes != null ? iv.slot_minutes : cfg.slotMinutes,
      scheduled_end: iso(iv.scheduled_end != null ? iv.scheduled_end : slotEndMs(iv.scheduled_start, iv.slot_minutes != null ? iv.slot_minutes : cfg.slotMinutes)),
      alert_threshold_minutes: effThreshold,
      status: iv.status, outcome: iv.outcome || null,
      started_at: iso(iv.started_at), ended_at: iso(iv.ended_at), appeared_at: iso(iv.appeared_at),
      verified_by: iv.verified_by || null, verified_at: iso(iv.verified_at),
      id_type: iv.id_type || null, id_last4: iv.id_last4 || null,
      has_photo: !!iv.photo_path, has_id_doc: !!iv.id_doc_path,
      photo_path: iv.photo_path ? `/api/interviews/${iv.id}/images/photo` : null,
      id_doc_path: iv.id_doc_path ? `/api/interviews/${iv.id}/images/id-doc` : null,
      flagged: !!iv.flagged, flag_reason: iv.flagged ? iv.flag_reason : null,
      flagged_by: iv.flagged_by || null, flagged_at: iso(iv.flagged_at),
      alert_fired_at: iso(iv.alert_fired_at), alert_ack_by: iv.alert_ack_by || null, alert_ack_at: iso(iv.alert_ack_at),
      alert_just_fired: !!justFired,
      is_overrun: alert.overrun, overrun: alert.overrun, is_red_level: alert.red, red_level: alert.red,
      waiting_too_long: alert.waitingTooLong,
      elapsed_seconds: elapsedSeconds,
      version: iv.version, created_at: iso(iv.created_at), updated_at: iso(iv.updated_at),
      latest_comment: lc ? lc.text : null, latestComment: lc ? lc.text : null,
      latest_comment_at: lc ? iso(lc.created_at) : null,
      latest_comment_author: lc ? lc.author_name : null,
    };
    if (detail && canSeeComments(user)) {
      dto.comments = store.data.comments.filter(c => c.interview_id === iv.id).sort((a, b) => a.created_at - b.created_at)
        .map(c => ({ id: c.id, interview_id: c.interview_id, author_id: c.author_id, author_name: c.author_name, text: c.text, comment: c.text, created_at: iso(c.created_at) }));
      dto.audit = store.data.audit.filter(a => a.interview_id === iv.id && user.role !== 'SECURITY').sort((a, b) => a.created_at - b.created_at)
        .map(a => ({ id: a.id, interview_id: a.interview_id, actor_id: a.actor_id, actor_role: a.actor_role, action: a.action, from_status: a.from_status, to_status: a.to_status, reason: a.reason, created_at: iso(a.created_at) }));
      dto.flag_reason_detail = iv.flag_reason || null;
    } else if (detail) {
      dto.comments = []; dto.audit = [];
    }
    return dto;
  }

  // Lazy transactional alert claim (plan §7.3): first reader after the
  // threshold stamps alert_fired_at; SQLite/JSON sync critical section
  // makes double-claims impossible in this single process.
  function sweepAlerts(actor) {
    const t = now(); const just = new Set();
    for (const iv of store.data.interviews) {
      if (iv.status === SM.STATUS.ONGOING && iv.alert_fired_at == null && iv.started_at != null) {
        const a = alertState(iv, t, thresholdFor(iv), cfg.redMultiplier, cfg.waitingMinutes);
        if (a.overrun) {
          iv.alert_fired_at = t; iv.updated_at = t; just.add(iv.id);
          audit(store, iv.id, actor, 'ALERT_FIRED', SM.STATUS.ONGOING, SM.STATUS.ONGOING, null, t);
        }
      }
    }
    if (just.size) {
      store.persist();
      for (const id of just) { const iv = store.data.interviews.find(x => x.id === id); if (iv) publish({ type: 'interview.alert_fired', id, interview_id: id, alert_fired_at: iso(t), server_now: iso(t), candidate_name: iv.candidate_name, interviewer_name: iv.interviewer_name }); }
    }
    return just;
  }

  // ---------- auth / session ----------
  function parseCookies(req) {
    const out = {};
    for (const part of (req.headers.cookie || '').split(';')) {
      const i = part.indexOf('='); if (i < 0) continue;
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
  }
  function getSession(req) {
    const cookies = parseCookies(req);
    const sid = cookies.sid || cookies['ims.sid'] || cookies['connect.sid'];
    if (!sid) return null;
    const idx = store.data.sessions.findIndex(s => s.id === sid);
    if (idx < 0) return null;
    const s = store.data.sessions[idx];
    const t = now();
    if (t > s.expires_at) { store.data.sessions.splice(idx, 1); store.persist(); return null; }
    s.expires_at = t + cfg.sessionIdleMinutes * 60000; // idle touch (R1)
    const user = store.data.users.find(u => u.id === s.user_id);
    if (!user) return null;
    return { session: s, user };
  }
  function requireAuth(req) { const a = getSession(req); if (!a) fail(401, 'not logged in'); return a; }
  function requireRole(auth, ...roles) { if (!roles.includes(auth.user.role)) fail(403, 'forbidden'); }
  function publicUser(u) { return { id: u.id, username: u.username, display_name: u.display_name, role: u.role }; }

  function sendJson(res, status, obj) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  }
  function readBody(req, limit = 15 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = []; let total = 0;
      req.on('data', c => {
        total += c.length;
        if (total > limit) { reject(new ApiError(400, 'payload too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }
  async function readJson(req) {
    const ct = req.headers['content-type'] || '';
    const buf = await readBody(req, 1024 * 1024);
    if (!buf.length) return {};
    if (ct.includes('application/x-www-form-urlencoded')) {
      const out = {}; for (const [k, v] of new URLSearchParams(buf.toString('utf8'))) out[k] = v; return out;
    }
    try { return JSON.parse(buf.toString('utf8')); } catch { fail(400, 'invalid JSON'); }
  }
  function checkOrigin(req, method) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return;
    const origin = req.headers.origin;
    if (origin) {
      try { if (new URL(origin).host !== req.headers.host) fail(403, 'forbidden origin'); } catch (e) { if (e instanceof ApiError) throw e; }
    }
  }
  function checkVersion(iv, body) {
    if (body && body.version !== undefined && body.version !== null && Number(body.version) !== iv.version) {
      fail(409, 'version conflict: this interview was changed by someone else');
    }
  }

  function findInterview(idRaw) {
    const id = Number(idRaw);
    const iv = store.data.interviews.find(x => x.id === id);
    if (!iv) fail(404, 'interview not found');
    return iv;
  }
  function visibleTo(iv, user) {
    if (user.role === 'INTERVIEWER') return isOwn(iv, user);
    return true;
  }
  function mutation(iv, user, action, toStatus, reason, extra) {
    if (extra) extra();
    const from = iv.status;
    if (toStatus) iv.status = toStatus;
    iv.version += 1; iv.updated_at = now();
    audit(store, iv.id, user, action, from, iv.status, reason || null, now());
    store.persist();
    publishUpsert(iv);
  }

  async function handleApi(req, res, url, pathname) {
    const method = req.method;
    checkOrigin(req, method);
    const t = now();

    // --- health ---
    if (pathname === '/api/health' && method === 'GET') return sendJson(res, 200, { ok: true, status: 'ok', server_now: iso(t), tz: cfg.tz, slotMinutes: cfg.slotMinutes, slot_minutes: cfg.slotMinutes, alertThresholdMinutes: globalThresholdMinutes(), alert_threshold_minutes: globalThresholdMinutes() });

    // --- auth ---
    if (pathname === '/api/auth/login' && method === 'POST') {
      const body = await readJson(req);
      const username = pick(body, 'username'); const password = pick(body, 'password');
      if (!username || !password) fail(400, 'username and password are required');
      const user = store.data.users.find(u => u.username === String(username));
      if (!user || !verifyPassword(password, user.password_hash)) fail(401, 'invalid credentials');
      // rotate any existing session (fixation defense)
      const old = getSession(req);
      if (old) store.data.sessions = store.data.sessions.filter(s => s.id !== old.session.id);
      const sid = crypto.randomBytes(24).toString('hex');
      const csrf = crypto.randomBytes(16).toString('hex');
      store.data.sessions.push({ id: sid, user_id: user.id, csrf, created_at: t, expires_at: t + cfg.sessionIdleMinutes * 60000 });
      store.persist();
      const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      res.setHeader('Set-Cookie', `sid=${sid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${cfg.sessionIdleMinutes * 60}${secure}`);
      return sendJson(res, 200, { user: publicUser(user), csrfToken: csrf, csrf_token: csrf, server_now: iso(t), tz: cfg.tz, slotMinutes: cfg.slotMinutes, slot_minutes: cfg.slotMinutes, alertThresholdMinutes: globalThresholdMinutes(), alert_threshold_minutes: globalThresholdMinutes() });
    }
    if (pathname === '/api/auth/logout' && method === 'POST') {
      const a = requireAuth(req);
      store.data.sessions = store.data.sessions.filter(s => s.id !== a.session.id);
      store.persist();
      res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/auth/me' && method === 'GET') {
      const a = requireAuth(req);
      return sendJson(res, 200, { user: publicUser(a.user), csrfToken: a.session.csrf, csrf_token: a.session.csrf, server_now: iso(t), tz: cfg.tz, slotMinutes: cfg.slotMinutes, slot_minutes: cfg.slotMinutes, alertThresholdMinutes: globalThresholdMinutes(), alert_threshold_minutes: globalThresholdMinutes() });
    }
    if (pathname === '/api/auth/csrf' && method === 'GET') {
      const a = requireAuth(req);
      return sendJson(res, 200, { csrfToken: a.session.csrf, csrf_token: a.session.csrf });
    }
    if (pathname === '/api/users' && method === 'GET') {
      const a = requireAuth(req); requireRole(a, 'HR');
      return sendJson(res, 200, { users: store.data.users.map(publicUser) });
    }

    // --- SSE ---
    if (pathname === '/api/events' && method === 'GET') {
      const a = requireAuth(req);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      const client = { res, user: a.user };
      sseClients.add(client);
      res.write(`event: connected\ndata: ${JSON.stringify({ type: 'connected', server_now: iso(t), tz: cfg.tz, slotMinutes: cfg.slotMinutes, slot_minutes: cfg.slotMinutes, alertThresholdMinutes: globalThresholdMinutes(), alert_threshold_minutes: globalThresholdMinutes() })}\n\n`);
      const hb = setInterval(() => { try { res.write(': heartbeat\n\n'); } catch { /* closed */ } }, 15000);
      req.on('close', () => { clearInterval(hb); sseClients.delete(client); });
      return;
    }

    // --- interviews collection ---
    if (pathname === '/api/interviews' && method === 'GET') {
      const a = requireAuth(req);
      const just = sweepAlerts(a.user);
      const dateParam = url.searchParams.get('date') || 'today';
      const date = dateParam === 'today' ? dateInTz(now(), cfg.tz) : dateParam;
      let rows = store.data.interviews.filter(iv => iv.scheduled_date === date);
      if (a.user.role === 'INTERVIEWER') rows = rows.filter(iv => visibleTo(iv, a.user));
      rows.sort((x, y) => x.scheduled_start - y.scheduled_start || x.id - y.id);
      const interviews = rows.map(iv => toDto(iv, a.user, { justFired: just.has(iv.id) }));
      return sendJson(res, 200, {
        server_now: iso(now()), serverNow: iso(now()), tz: cfg.tz,
        slotMinutes: cfg.slotMinutes, slot_minutes: cfg.slotMinutes,
        alertThresholdMinutes: globalThresholdMinutes(), alert_threshold_minutes: globalThresholdMinutes(),
        date, interviews, data: interviews, items: interviews,
      });
    }

    if (pathname === '/api/interviews' && method === 'POST') {
      const a = requireAuth(req); requireRole(a, 'HR');
      const body = await readJson(req);
      const iv = buildInterviewFromBody(body, null);
      store.data.interviews.push(iv);
      audit(store, iv.id, a.user, 'CREATED', null, SM.STATUS.PENDING, null, now());
      store.persist(); publishUpsert(iv);
      return sendJson(res, 201, Object.assign(toDto(iv, a.user), { interview: toDto(iv, a.user) }));
    }

    // CSV import (COULD R18 — cheap, keeps HR demo complete)
    if (pathname === '/api/interviews/import' && method === 'POST') {
      const a = requireAuth(req); requireRole(a, 'HR');
      let csvText = '';
      const ct = req.headers['content-type'] || '';
      if (ct.includes('multipart/form-data')) {
        const parsed = parseMultipart(await readBody(req), ct);
        csvText = parsed.fields.csv || (parsed.files.csv ? parsed.files.csv.data.toString('utf8') : parsed.files.file ? parsed.files.file.data.toString('utf8') : '');
      } else {
        const body = await readJson(req);
        csvText = body.csv || body.text || '';
      }
      const result = importCsv(csvText, a.user);
      return sendJson(res, 200, result);
    }

    // --- interview item routes ---
    const itemM = pathname.match(/^\/api\/interviews\/(\d+)(?:\/(.+))?$/);
    if (itemM) {
      const id = itemM[1]; const sub = (itemM[2] || '').replace(/\/$/, '');

      if (sub === '' && method === 'GET') {
        const a = requireAuth(req);
        const iv = findInterview(id);
        if (!visibleTo(iv, a.user)) fail(403, 'forbidden');
        const just = sweepAlerts(a.user);
        const dto = toDto(iv, a.user, { detail: true, justFired: just.has(iv.id) });
        dto.server_now = iso(now());
        // nested copy for clients that expect {interview: {...}}
        const copy = JSON.parse(JSON.stringify(dto));
        dto.interview = copy;
        return sendJson(res, 200, dto);
      }

      if (sub === '' && method === 'PATCH') {
        const a = requireAuth(req); requireRole(a, 'HR');
        const iv = findInterview(id);
        const body = await readJson(req);
        checkVersion(iv, body);
        if (iv.status !== SM.STATUS.PENDING) fail(409, `cannot edit an interview in status ${iv.status}`);
        const updated = buildInterviewFromBody(body, iv);
        Object.assign(iv, { candidate_id: updated.candidate_id, candidate_name: updated.candidate_name, interviewer_name: updated.interviewer_name, interviewer_user_id: updated.interviewer_user_id, round: updated.round, scheduled_start: updated.scheduled_start, scheduled_date: updated.scheduled_date, slot_minutes: updated.slot_minutes, scheduled_end: updated.scheduled_end, updated_at: now() });
        iv.version += 1;
        audit(store, iv.id, a.user, 'EDITED', iv.status, iv.status, null, now());
        store.persist(); publishUpsert(iv);
        return sendJson(res, 200, toDto(iv, a.user, { detail: true }));
      }

      if (sub === 'images/photo' || sub === 'images/id-doc' || sub === 'images/idDoc' || sub === 'images/id_doc' || sub === 'images/document') {
        if (method !== 'GET') fail(404, 'not found');
        const a = requireAuth(req); requireRole(a, 'HR', 'SECURITY');
        const iv = findInterview(id);
        const kind = sub.includes('photo') ? 'photo' : 'id-doc';
        const fname = kind === 'photo' ? iv.photo_path : iv.id_doc_path;
        if (!fname) fail(404, 'image not found');
        const filePath = path.join(cfg.dataDir, 'uploads', String(iv.id), fname);
        if (!fs.existsSync(filePath)) fail(404, 'image not found');
        const buf = fs.readFileSync(filePath);
        const sniff = sniffImage(buf);
        res.writeHead(200, { 'Content-Type': sniff ? sniff.type : 'application/octet-stream', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Length': buf.length });
        return res.end(buf);
      }

      if (sub === 'verify' && method === 'POST') {
        const a = requireAuth(req); requireRole(a, 'SECURITY');
        const iv = findInterview(id);
        const ct = req.headers['content-type'] || '';
        if (!ct.includes('multipart/form-data')) fail(400, 'verification requires multipart form data');
        const parsed = parseMultipart(await readBody(req), ct);
        if (iv.status !== SM.STATUS.PENDING) fail(409, `cannot verify an interview in status ${iv.status}`);
        const f = parsed.fields;
        const photo = parsed.files.photo || parsed.files.candidatePhoto || parsed.files.candidate_photo;
        const idDoc = parsed.files.idDoc || parsed.files.id_doc || parsed.files.idDocument || parsed.files.id_image || parsed.files.idImage || parsed.files.document;
        const photoSniff = validateImageFile(photo, 'photo', cfg.uploadMaxBytes);
        const idSniff = validateImageFile(idDoc, 'ID document', cfg.uploadMaxBytes);
        const idTypeRaw = pick(f, 'idType', 'id_type', 'type');
        const idType = SM.normalizeIdType(idTypeRaw);
        if (!idType) fail(400, 'idType is required and must be one of: ' + SM.ID_TYPES.join(', '));
        const idLast4 = String(pick(f, 'idLast4', 'id_last4', 'last4') || '').trim();
        if (!idLast4) fail(400, 'idLast4 is required (last 4 characters of the ID)');
        if (idLast4.length > 4) fail(400, 'only the last 4 characters of the ID number may be submitted');
        if (!truthy(pick(f, 'photoMatches', 'photo_matches', 'photoMatch'))) fail(400, 'photoMatches confirmation is required');
        if (!truthy(pick(f, 'nameMatches', 'name_matches', 'nameMatch'))) fail(400, 'nameMatches confirmation is required');
        const dir = path.join(cfg.dataDir, 'uploads', String(iv.id));
        fs.mkdirSync(dir, { recursive: true });
        const photoName = `photo.${photoSniff.ext}`;
        const idName = `id-doc.${idSniff.ext}`;
        fs.writeFileSync(path.join(dir, photoName), photo.data);
        fs.writeFileSync(path.join(dir, idName), idDoc.data);
        mutation(iv, a.user, 'VERIFIED', SM.STATUS.APPEARED, null, () => {
          iv.verified_by = a.user.id; iv.verified_at = now(); iv.appeared_at = now();
          iv.id_type = idType; iv.id_last4 = idLast4;
          iv.photo_path = photoName; iv.id_doc_path = idName;
          iv.flagged = 0; iv.flag_reason = null; iv.flagged_by = null; iv.flagged_at = null;
        });
        return sendJson(res, 200, toDto(iv, a.user));
      }

      if (sub === 'flag' && method === 'POST') {
        const a = requireAuth(req); requireRole(a, 'SECURITY');
        const iv = findInterview(id);
        const body = await readJson(req);
        checkVersion(iv, body);
        if (iv.status !== SM.STATUS.PENDING) fail(409, `cannot flag an interview in status ${iv.status}`);
        const reason = String(pick(body, 'reason', 'comment') || '').trim();
        if (!reason) fail(400, 'flag reason is required');
        mutation(iv, a.user, 'FLAGGED', null, reason, () => { iv.flagged = 1; iv.flag_reason = reason; iv.flagged_by = a.user.id; iv.flagged_at = now(); });
        publish({ type: 'interview.flagged', id: iv.id, interview_id: iv.id, server_now: iso(now()) });
        return sendJson(res, 200, toDto(iv, a.user));
      }

      if (sub === 'start' && method === 'POST') {
        const a = requireAuth(req); requireRole(a, 'HR', 'INTERVIEWER');
        const iv = findInterview(id);
        if (a.user.role === 'INTERVIEWER' && !isOwn(iv, a.user)) fail(403, 'forbidden');
        const body = await readJson(req).catch(() => ({}));
        checkVersion(iv, body);
        if (iv.status !== SM.STATUS.APPEARED) fail(409, `cannot start an interview in status ${iv.status}`);
        mutation(iv, a.user, 'STARTED', SM.STATUS.ONGOING, null, () => { iv.started_at = now(); });
        return sendJson(res, 200, toDto(iv, a.user));
      }

      if (sub === 'complete' && method === 'POST') {
        const a = requireAuth(req); requireRole(a, 'HR', 'INTERVIEWER');
        const iv = findInterview(id);
        if (a.user.role === 'INTERVIEWER' && !isOwn(iv, a.user)) fail(403, 'forbidden');
        const body = await readJson(req);
        checkVersion(iv, body);
        if (iv.status !== SM.STATUS.ONGOING) fail(409, `cannot complete an interview in status ${iv.status}`);
        const outcome = SM.normalizeOutcome(pick(body, 'outcome', 'status', 'result'));
        if (!outcome) fail(400, 'outcome must be Rejected or Move to Next Round');
        const comment = String(pick(body, 'comment', 'text') || '').trim();
        if (outcome === SM.STATUS.REJECTED && !comment) fail(400, 'comment is required when rejecting');
        mutation(iv, a.user, 'COMPLETED', outcome, comment || null, () => {
          iv.ended_at = now(); iv.outcome = outcome;
          if (comment) addComment(store, iv.id, a.user, comment, now());
        });
        return sendJson(res, 200, toDto(iv, a.user, { detail: true }));
      }

      if ((sub === 'no-show' || sub === 'cancel' || sub === 'cancelled') && method === 'POST') {
        const a = requireAuth(req); requireRole(a, 'HR');
        const iv = findInterview(id);
        const body = await readJson(req);
        checkVersion(iv, body);
        const to = sub === 'no-show' ? SM.STATUS.NO_SHOW : SM.STATUS.CANCELLED;
        if (!SM.canTransition(iv.status, to)) fail(409, `cannot move from ${iv.status} to ${to}`);
        const reason = String(pick(body, 'reason', 'comment') || '').trim();
        if (!reason) fail(400, 'reason is required');
        mutation(iv, a.user, to === SM.STATUS.NO_SHOW ? 'NO_SHOW' : 'CANCELLED', to, reason, () => {
          if (reason) addComment(store, iv.id, a.user, reason, now());
        });
        return sendJson(res, 200, toDto(iv, a.user));
      }

      if (sub === 'comments' && method === 'POST') {
        const a = requireAuth(req);
        if (a.user.role === 'SECURITY' && !cfg.securityCanSeeComments) fail(403, 'forbidden');
        const iv = findInterview(id);
        if (a.user.role === 'INTERVIEWER' && !isOwn(iv, a.user)) fail(403, 'forbidden');
        const body = await readJson(req);
        const text = String(pick(body, 'text', 'comment', 'body') || '').trim();
        if (!text) fail(400, 'comment text is required');
        const c = addComment(store, iv.id, a.user, text, now());
        iv.version += 1; iv.updated_at = now();
        audit(store, iv.id, a.user, 'COMMENT', iv.status, iv.status, text, now());
        store.persist(); publishUpsert(iv);
        return sendJson(res, 201, { id: c.id, interview_id: c.interview_id, author_id: c.author_id, author_name: c.author_name, text: c.text, comment: c.text, created_at: iso(c.created_at), interview: toDto(iv, a.user) });
      }

      if (sub === 'ack-alert' && method === 'POST') {
        const a = requireAuth(req); requireRole(a, 'HR');
        const iv = findInterview(id);
        const body = await readJson(req).catch(() => ({}));
        checkVersion(iv, body);
        if (!iv.alert_ack_at) {
          mutation(iv, a.user, 'ACK_ALERT', null, null, () => { iv.alert_ack_by = a.user.id; iv.alert_ack_at = now(); });
          publish({ type: 'interview.alert_acked', id: iv.id, interview_id: iv.id, server_now: iso(now()) });
        }
        return sendJson(res, 200, toDto(iv, a.user));
      }

      if (sub === 'correct' && method === 'POST') {
        const a = requireAuth(req); requireRole(a, 'HR');
        const iv = findInterview(id);
        const body = await readJson(req);
        checkVersion(iv, body);
        const target = SM.normalizeStatus(pick(body, 'status', 'to', 'to_status', 'new_status'));
        if (!target) fail(400, 'valid status is required');
        const reason = String(pick(body, 'reason', 'comment') || '').trim();
        if (!reason) fail(400, 'reason is required for a correction');
        if (target === iv.status) fail(400, 'status is already ' + target);
        mutation(iv, a.user, 'CORRECTED', target, reason, () => {
          iv.outcome = (target === SM.STATUS.REJECTED || target === SM.STATUS.NEXT_ROUND) ? target : null;
          if (target === SM.STATUS.ONGOING && iv.started_at == null) iv.started_at = now();
          if (target === SM.STATUS.APPEARED && iv.appeared_at == null) iv.appeared_at = now();
          if ([SM.STATUS.REJECTED, SM.STATUS.NEXT_ROUND, SM.STATUS.NO_SHOW, SM.STATUS.CANCELLED].includes(target) && iv.ended_at == null && iv.started_at != null) iv.ended_at = now();
          if (target !== SM.STATUS.ONGOING) { iv.alert_fired_at = iv.alert_fired_at; }
          if (target !== SM.STATUS.APPEARED && target !== SM.STATUS.ONGOING) { /* keep appeared_at for audit */ }
        });
        return sendJson(res, 200, toDto(iv, a.user, { detail: true }));
      }

      fail(404, 'not found');
    }

    if (pathname.startsWith('/api/')) fail(404, 'not found');
    return null; // fall through to static
  }

  // Single slot-assignment point (plan §7.6): server assigns the configured
  // slot (30 by default); a client-supplied different slot is a 400.
  function withSlot(body, existing, scheduled_start) {
    const supplied = pick(body || {}, 'slot_minutes', 'slotMinutes', 'slot');
    if (supplied !== undefined && Number(supplied) !== cfg.slotMinutes) {
      fail(400, `interview slot must be ${cfg.slotMinutes} minutes`);
    }
    const slot_minutes = existing && existing.slot_minutes != null ? Number(existing.slot_minutes) : cfg.slotMinutes;
    return { slot_minutes, scheduled_end: slotEndMs(scheduled_start, slot_minutes) };
  }

  function buildInterviewFromBody(body, existing) {
    const candidate_id = String(pick(body, 'candidate_id', 'candidateId') || (existing && existing.candidate_id) || '').trim();
    const candidate_name = String(pick(body, 'candidate_name', 'candidateName', 'name') || (existing && existing.candidate_name) || '').trim();
    const interviewer_name = String(pick(body, 'interviewer_name', 'interviewerName', 'interviewer') || (existing && existing.interviewer_name) || '').trim();
    if (!candidate_id) fail(400, 'candidate_id is required');
    if (!candidate_name) fail(400, 'candidate_name is required');
    if (!interviewer_name) fail(400, 'interviewer_name is required');
    const schedRaw = pick(body, 'scheduled_start', 'scheduledStart', 'start_time', 'startTime', 'scheduled_at');
    const scheduled_start = schedRaw !== undefined ? parseScheduled(schedRaw, cfg.tz) : existing ? existing.scheduled_start : null;
    if (scheduled_start == null) fail(400, 'scheduled_start is required and must be a valid date/time');
    let round = parseInt(pick(body, 'round') || (existing && existing.round) || 1, 10);
    if (!Number.isFinite(round) || round < 1) fail(400, 'round must be a positive integer');
    let interviewer_user_id = pick(body, 'interviewer_user_id', 'interviewerUserId');
    interviewer_user_id = interviewer_user_id != null ? Number(interviewer_user_id) : existing ? existing.interviewer_user_id : null;
    if (!Number.isFinite(interviewer_user_id)) interviewer_user_id = null;
    const scheduled_date = dateInTz(scheduled_start, cfg.tz);
    const { slot_minutes, scheduled_end } = withSlot(body, existing, scheduled_start);
    const dup = store.data.interviews.some(x => x.id !== (existing && existing.id) && x.candidate_id === candidate_id && x.round === round && x.scheduled_date === scheduled_date);
    if (dup) fail(400, 'an interview for this candidate and round is already scheduled for that date');
    return {
      id: existing ? existing.id : store.nextId(),
      candidate_id, candidate_name, interviewer_name, interviewer_user_id, round,
      scheduled_date, scheduled_start, slot_minutes, scheduled_end,
      status: existing ? existing.status : SM.STATUS.PENDING, outcome: null,
      started_at: null, ended_at: null, appeared_at: null,
      verified_by: null, verified_at: null, id_type: null, id_last4: null,
      photo_path: null, id_doc_path: null,
      flagged: 0, flag_reason: null, flagged_by: null, flagged_at: null,
      alert_fired_at: null, alert_ack_by: null, alert_ack_at: null,
      version: 1, created_at: now(), updated_at: now(),
    };
  }

  function importCsv(csvText, user) {
    const lines = String(csvText || '').split(/\r?\n/).filter(l => l.trim());
    const errors = []; const created = [];
    if (!lines.length) return { created: 0, errors: ['csv is empty'], interviews: [] };
    const split = (line) => {
      const out = []; let cur = ''; let q = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
        else if (ch === '"') q = true;
        else if (ch === ',') { out.push(cur.trim()); cur = ''; }
        else cur += ch;
      }
      out.push(cur.trim()); return out;
    };
    const header = split(lines[0]).map(h => h.toLowerCase());
    const idx = (names) => header.findIndex(h => names.includes(h));
    const ci = { candidate_id: idx(['candidate_id', 'candidateid', 'id']), candidate_name: idx(['candidate_name', 'candidatename', 'name']), interviewer: idx(['interviewer', 'interviewer_name', 'interviewername']), start_time: idx(['start_time', 'scheduled_start', 'scheduledstart', 'start']), round: idx(['round']), slot_minutes: idx(['slot_minutes', 'slotminutes', 'slot']) };
    const startRow = (ci.candidate_id >= 0 && ci.candidate_name >= 0) ? 1 : 0;
    for (let r = startRow; r < lines.length; r++) {
      const cols = split(lines[r]);
      try {
        const body = {
          candidate_id: ci.candidate_id >= 0 ? cols[ci.candidate_id] : cols[0],
          candidate_name: ci.candidate_name >= 0 ? cols[ci.candidate_name] : cols[1],
          interviewer_name: ci.interviewer >= 0 ? cols[ci.interviewer] : cols[2],
          scheduled_start: ci.start_time >= 0 ? cols[ci.start_time] : cols[3],
          round: ci.round >= 0 ? cols[ci.round] : cols[4] || 1,
          // Optional trailing slot column: validated against the configured
          // slot (30 by default) in buildInterviewFromBody -> row error if !=.
          slot_minutes: ci.slot_minutes >= 0 ? cols[ci.slot_minutes] : (cols.length > 5 ? cols[5] : undefined),
        };
        const iv = buildInterviewFromBody(body, null);
        store.data.interviews.push(iv);
        audit(store, iv.id, user, 'CREATED', null, SM.STATUS.PENDING, 'CSV import', now());
        created.push(iv);
      } catch (e) { errors.push(`row ${r + 1}: ${e.message}`); }
    }
    if (created.length) { store.persist(); for (const iv of created) publishUpsert(iv); }
    return { created: created.length, errors, interviews: created.map(iv => toDto(iv, user)) };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    try {
      if (pathname.startsWith('/api/')) {
        await handleApi(req, res, url, pathname);
        return;
      }
      // static frontend (non-/api GET fallback to index.html)
      if (req.method === 'GET' || req.method === 'HEAD') {
        let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '');
        if (rel.includes('..')) rel = 'index.html';
        let file = path.join(PUBLIC_DIR, rel);
        if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC_DIR, 'index.html');
        const ext = path.extname(file);
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(file).pipe(res);
      }
      sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof ApiError) { if (!res.headersSent) sendJson(res, e.status, { error: e.message }); else res.end(); }
      else { console.error(e); if (!res.headersSent) sendJson(res, 500, { error: 'internal server error' }); else res.end(); }
    }
  });

  server.store = store; server.config = cfg; server.clock = clock;
  server.formatElapsed = formatElapsed;
  return server;
}

if (require.main === module) {
  loadDotEnv();
  const port = envInt('PORT', 3000);
  const app = createServer();
  app.listen(port, () => {
    console.log(`Interview Management System listening on http://localhost:${port} (tz=${app.config.tz}, slotMinutes=${app.config.slotMinutes}, alertThresholdMinutes=${app.config.alertThresholdMinutes != null ? app.config.alertThresholdMinutes : app.config.slotMinutes})`);
  });
}

module.exports = { createServer, formatElapsed, parseMultipart, sniffImage };
