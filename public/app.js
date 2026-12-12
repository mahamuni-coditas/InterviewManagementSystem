'use strict';
/* Interview dashboard client.
   Hard parts isolated (plan §7.4/§7.5):
   - server-time offset from server_now (never trust the browser clock alone)
   - ONE shared 1s tick for every row timer; hidden tabs just recompute on return
   - SSE subscribe + debounced refetch, 10s polling fallback if SSE drops
   - overrun toasts deduped in sessionStorage by (id, startedAt, alertFiredAt) */
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

const state = {
  me: null, csrf: null, interviews: [], selectedId: null, detail: null,
  offset: 0, tz: 'Asia/Kolkata', slotMinutes: 30, thresholdMin: 30, redMultiplier: 2,
  statusFilter: '', search: '', interviewerFilter: '',
  sortKey: null, sortDir: 'asc',
  es: null, pollTimer: null, tickTimer: null, refreshTimer: null,
};

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function formatElapsed(ms) {
  if (ms == null || ms < 0 || !Number.isFinite(ms)) ms = 0;
  const totalSec = Math.floor(ms / 1000);
  const sec = totalSec % 60, totalMin = Math.floor(totalSec / 60), pad = n => String(n).padStart(2, '0');
  if (totalMin < 60) return `${pad(totalMin)}:${pad(sec)}`;
  return `${Math.floor(totalMin / 60)}:${pad(totalMin % 60)}:${pad(sec)}`;
}
function serverNow() { return Date.now() + state.offset; }
function setOffsetFrom(serverNowIso) {
  if (!serverNowIso) return;
  const t = Date.parse(serverNowIso);
  if (!Number.isNaN(t)) state.offset = t - Date.now();
}
// Server is source of truth for slot/threshold (defaults-guarded to 30).
function applyMeta(data) {
  if (!data) return;
  if (data.tz) state.tz = data.tz;
  const slot = data.slotMinutes;
  if (slot != null && Number.isFinite(Number(slot))) { state.slotMinutes = Number(slot); const lbl = $('#slot-label'); if (lbl) lbl.textContent = `${state.slotMinutes}-minute slot`; }
  const thr = data.alertThresholdMinutes;
  if (thr != null && Number.isFinite(Number(thr))) state.thresholdMin = Number(thr);
}
// Row -> global -> 30 (plan §7.3).
function effectiveThresholdMin(iv) {
  if (iv && iv.alert_threshold_minutes != null) return Number(iv.alert_threshold_minutes);
  if (iv && iv.slot_minutes != null) return Number(iv.slot_minutes);
  return state.thresholdMin != null ? Number(state.thresholdMin) : 30;
}
function formatTimeHM(ms) {
  try { return new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit', timeZone: state.tz }).format(new Date(ms)); }
  catch { return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
}

async function api(path, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  let body = opts.body;
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
  if (state.csrf && opts.method && opts.method !== 'GET') headers['X-CSRF-Token'] = state.csrf;
  const res = await fetch(path, { method: opts.method || 'GET', headers, body, credentials: 'same-origin' });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (data && data.server_now) setOffsetFrom(data.server_now);
  if (data) applyMeta(data);
  if (!res.ok) {
    const err = new Error((data && data.error) || `request failed (${res.status})`);
    err.status = res.status; throw err;
  }
  return data;
}
function showLogin(msg) {
  state.me = null;
  state.sortKey = null; state.sortDir = 'asc'; syncSortHeader();
  $('#login-view').hidden = false; $('#app-view').hidden = true;
  if (msg) $('#login-error').textContent = msg;
  stopLive();
}
function showApp() { $('#login-view').hidden = true; $('#app-view').hidden = false; }

const STATUS_META = {
  'Interview Pending': { icon: '○', cls: 'st-pending' },
  'Appeared for Interview': { icon: '✓', cls: 'st-appeared' },
  'Ongoing': { icon: '▶', cls: 'st-ongoing' },
  'Rejected': { icon: '✕', cls: 'st-rejected' },
  'Move to Next Round': { icon: '➜', cls: 'st-next' },
  'No Show': { icon: '—', cls: 'st-noshow' },
  'Cancelled': { icon: '—', cls: 'st-cancelled' },
};

function elapsedMs(iv, atMs) {
  const t = atMs == null ? serverNow() : atMs;
  if (iv.status === 'Ongoing' && iv.started_at) return Math.max(0, t - Date.parse(iv.started_at));
  if (iv.started_at && iv.ended_at) return Math.max(0, Date.parse(iv.ended_at) - Date.parse(iv.started_at));
  return null;
}
function badgeHtml(iv) {
  const meta = STATUS_META[iv.status] || { icon: '•', cls: '' };
  const ms = elapsedMs(iv);
  const thresholdMs = effectiveThresholdMin(iv) * 60000;
  const overrun = iv.status === 'Ongoing' && ms != null && ms > thresholdMs;
  const red = iv.status === 'Ongoing' && ms != null && ms > thresholdMs * state.redMultiplier;
  let dur = '';
  if (iv.status === 'Ongoing' && iv.started_at) dur = ` · <span class="elapsed-timer">${formatElapsed(ms)}</span>`;
  else if ((iv.status === 'Rejected' || iv.status === 'Move to Next Round') && ms != null) dur = ` · ${formatElapsed(ms)}`;
  const over = overrun ? ` <span class="overrun-text">⚠ Overrun</span>` : '';
  const flag = iv.flagged ? ` <span class="flagged-marker">⚑ Flagged</span>` : '';
  return `<span class="badge ${meta.cls}${red ? ' red' : overrun ? ' overrun' : ''}"><span aria-hidden="true">${meta.icon}</span> ${esc(iv.status)}${dur}${over}</span>${flag}`;
}
function schedCaption(iv) {
  if (!iv.scheduled_start) return '';
  const startMs = Date.parse(iv.scheduled_start);
  if (Number.isNaN(startMs)) return '';
  const endMs = iv.scheduled_end ? Date.parse(iv.scheduled_end) : startMs + (Number(iv.slot_minutes || state.slotMinutes || 30) * 60000);
  return `${formatTimeHM(startMs)}–${formatTimeHM(endMs)}`;
}
function filtered() {
  const q = state.search.trim().toLowerCase();
  return state.interviews.filter(iv => {
    if (state.statusFilter && iv.status !== state.statusFilter) return false;
    if (state.interviewerFilter && iv.interviewer_name !== state.interviewerFilter) return false;
    if (q && !(iv.candidate_name.toLowerCase().includes(q) || iv.candidate_id.toLowerCase().includes(q))) return false;
    return true;
  });
}

const SORT_ACCESSORS = {
  candidate_id: iv => iv.candidate_id,
  scheduled_date: iv => iv.scheduled_date,
  candidate_name: iv => iv.candidate_name,
  interviewer_name: iv => iv.interviewer_name,
  status: iv => iv.status,
  comments: iv => iv.latest_comment || iv.latestComment || '',
};
const collatorBase = new Intl.Collator(undefined, { sensitivity: 'base' });
const collatorNumeric = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
function sortRows(rows) {
  if (!state.sortKey || !SORT_ACCESSORS[state.sortKey]) return rows;
  const accessor = SORT_ACCESSORS[state.sortKey];
  const collator = state.sortKey === 'candidate_id' ? collatorNumeric : collatorBase;
  const dir = state.sortDir === 'desc' ? -1 : 1;
  const tieBreak = (a, b) => {
    const ta = Date.parse(a.scheduled_start);
    const tb = Date.parse(b.scheduled_start);
    const aNaN = Number.isNaN(ta); const bNaN = Number.isNaN(tb);
    if (!aNaN && !bNaN && ta !== tb) return ta - tb;
    if (aNaN && !bNaN) return 1;
    if (!aNaN && bNaN) return -1;
    return (Number(a.id) || 0) - (Number(b.id) || 0);
  };
  return [...rows].sort((a, b) => {
    const av = accessor(a); const bv = accessor(b);
    const aEmpty = av == null || String(av) === '';
    const bEmpty = bv == null || String(bv) === '';
    if (aEmpty && bEmpty) return tieBreak(a, b);
    if (aEmpty) return 1;
    if (bEmpty) return -1;
    const cmp = collator.compare(String(av), String(bv));
    if (cmp !== 0) return cmp * dir;
    return tieBreak(a, b);
  });
}
function syncSortHeader() {
  $$('#today-table .sort-btn').forEach(btn => {
    const th = btn.closest('th'); if (!th) return;
    if (state.sortKey && btn.dataset.sort === state.sortKey) th.setAttribute('aria-sort', state.sortDir === 'desc' ? 'descending' : 'ascending');
    else th.removeAttribute('aria-sort');
  });
}

function renderTiles() {
  const order = ['Interview Pending', 'Appeared for Interview', 'Ongoing', 'Rejected', 'Move to Next Round', 'No Show', 'Cancelled'];
  const counts = {};
  for (const iv of state.interviews) counts[iv.status] = (counts[iv.status] || 0) + 1;
  const show = order.filter(s => ['Interview Pending', 'Appeared for Interview', 'Ongoing', 'Rejected', 'Move to Next Round'].includes(s) || counts[s]);
  $('#tiles').innerHTML = show.map(s => {
    const label = s === 'Interview Pending' ? 'Pending' : s === 'Move to Next Round' ? 'Next Round' : s === 'Appeared for Interview' ? 'Appeared' : s;
    const active = state.statusFilter === s ? ' active' : '';
    return `<button type="button" class="tile${active}" data-status-filter="${esc(s)}"><strong>${counts[s] || 0}</strong>${esc(label)}</button>`;
  }).join('');
  $$('#tiles .tile').forEach(b => b.addEventListener('click', () => {
    state.statusFilter = state.statusFilter === b.dataset.statusFilter ? '' : b.dataset.statusFilter;
    $('#status-filter').value = state.statusFilter;
    renderTiles(); renderTable();
  }));
}

function renderTable() {
  const rows = sortRows(filtered());
  $('#empty-state').hidden = state.interviews.length !== 0;
  $('#today-table').style.display = state.interviews.length === 0 ? 'none' : '';
  $('#today-body').innerHTML = rows.map(iv => {
    const ms = elapsedMs(iv);
    const thresholdMs = effectiveThresholdMin(iv) * 60000;
    const overrun = iv.status === 'Ongoing' && ms != null && ms > thresholdMs;
    const red = iv.status === 'Ongoing' && ms != null && ms > thresholdMs * state.redMultiplier;
    const latest = iv.latest_comment || iv.latestComment || '';
    const truncated = latest.length > 80 ? latest.slice(0, 80) + '…' : latest;
    return `<tr tabindex="0" data-id="${iv.id}" class="${red ? 'red-row' : overrun ? 'overrun-row' : ''}" aria-label="${esc(iv.candidate_name)}">
      <td>${esc(iv.candidate_id)}</td>
      <td class="sched-date">${esc(iv.scheduled_date)}</td>
      <td>${esc(iv.candidate_name)}<span class="sched-caption">${esc(schedCaption(iv))}${iv.round ? ' · Round ' + esc(iv.round) : ''}</span></td>
      <td>${esc(iv.interviewer_name)}</td>
      <td data-badge>${badgeHtml(iv)}</td>
      <td>${esc(truncated) || '—'}</td></tr>`;
  }).join('');
  $$('#today-body tr').forEach(tr => {
    tr.addEventListener('click', () => openDetail(Number(tr.dataset.id)));
    tr.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(Number(tr.dataset.id)); } });
  });
  updateTimers();
}

// Single shared 1s tick for all rows (R25b). Hidden tab: skip renders;
// on visibility return we recompute from timestamps (no drift).
function updateTimers() {
  if (document.hidden) return;
  const t = serverNow();
  for (const tr of $$('#today-body tr')) {
    const iv = state.interviews.find(x => x.id === Number(tr.dataset.id));
    if (!iv) continue;
    const cell = tr.querySelector('[data-badge]');
    if (cell) cell.innerHTML = badgeHtml(iv);
    const ms = elapsedMs(iv, t);
    const thresholdMs = effectiveThresholdMin(iv) * 60000;
    const overrun = iv.status === 'Ongoing' && ms != null && ms > thresholdMs;
    const red = iv.status === 'Ongoing' && ms != null && ms > thresholdMs * state.redMultiplier;
    tr.classList.toggle('overrun-row', overrun && !red);
    tr.classList.toggle('red-row', red);
  }
}
function startTick() {
  if (state.tickTimer) return;
  state.tickTimer = setInterval(updateTimers, 1000);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.me) { refresh(true); updateTimers(); }
});

function toastFor(iv) {
  if (!state.me || state.me.role !== 'HR') return;
  const key = `ims-toast:${iv.id}:${iv.started_at}:${iv.alert_fired_at}`;
  if (sessionStorage.getItem(key)) return;
  sessionStorage.setItem(key, '1');
  const mins = iv.started_at ? Math.floor((serverNow() - Date.parse(iv.started_at)) / 60000) : '?';
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `⚠ <strong>${esc(iv.candidate_name)}</strong> with ${esc(iv.interviewer_name)} has been in interview for ${mins} min.`;
  if (!iv.alert_ack_at) {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.textContent = 'Acknowledge';
    btn.addEventListener('click', async () => { try { await api(`/api/interviews/${iv.id}/ack-alert`, { method: 'POST', json: {} }); el.remove(); refresh(true); } catch (e) { btn.textContent = e.message; } });
    el.appendChild(btn);
  }
  const close = document.createElement('button');
  close.type = 'button'; close.textContent = 'Dismiss';
  close.addEventListener('click', () => el.remove());
  el.appendChild(close);
  $('#toasts').appendChild(el);
}

async function refresh(fromTickOrVisibility) {
  if (!state.me) return;
  try {
    const data = await api('/api/interviews?date=today');
    applyMeta(data);
    state.interviews = data.interviews || [];
    // populate selects without clobbering selection
    const statuses = Array.from(new Set(state.interviews.map(i => i.status)));
    const all = ['Interview Pending', 'Appeared for Interview', 'Ongoing', 'Rejected', 'Move to Next Round', 'No Show', 'Cancelled'];
    const sopts = all.filter(s => statuses.includes(s) || s === state.statusFilter);
    const sf = $('#status-filter');
    sf.innerHTML = '<option value="">All statuses</option>' + sopts.map(s => `<option ${s === state.statusFilter ? 'selected' : ''} value="${esc(s)}">${esc(s)}</option>`).join('');
    const interviewers = Array.from(new Set(state.interviews.map(i => i.interviewer_name))).sort();
    const inf = $('#interviewer-filter');
    inf.innerHTML = '<option value="">All interviewers</option>' + interviewers.map(s => `<option ${s === state.interviewerFilter ? 'selected' : ''} value="${esc(s)}">${esc(s)}</option>`).join('');
    for (const iv of state.interviews) if (iv.alert_just_fired && iv.alert_fired_at && !iv.alert_ack_at) toastFor(iv);
    renderTiles(); renderTable();
    $('#header-meta').textContent = `TODAY · ${state.tz}`;
    $('#footer-meta').textContent = `Server time ${new Date(serverNow()).toISOString()} · ${state.tz} (timers use server clock)`;
    if (state.selectedId) renderDetailIfFresh();
  } catch (e) {
    if (e.status === 401) showLogin('Session expired. Please log in again.');
  }
}
let detailRenderSeq = 0;
async function renderDetailIfFresh() {
  // Re-render open detail after live refresh unless user is mid-typing in it.
  const panel = $('#detail-panel');
  if (panel.hidden || !state.selectedId) return;
  const active = document.activeElement;
  if (active && panel.contains(active) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) return;
  try { const d = await api(`/api/interviews/${state.selectedId}`); state.detail = d; renderDetail(d); } catch { /* keep stale */ }
}

function startPolling() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(() => refresh(true), 10000);
}
function stopPolling() { if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; } }
function stopLive() {
  if (state.es) { try { state.es.close(); } catch {} state.es = null; }
  stopPolling();
  if (state.tickTimer) { clearInterval(state.tickTimer); state.tickTimer = null; }
  if (state.resyncTimer) { clearInterval(state.resyncTimer); state.resyncTimer = null; }
}
function scheduleRefresh() {
  clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(() => refresh(true), 250);
}
function startLive() {
  stopLive();
  startTick();
  try {
    const es = new EventSource('/api/events', { withCredentials: true });
    state.es = es;
    es.onopen = () => { stopPolling(); refresh(true); };
    es.onerror = () => { startPolling(); };
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        applyMeta(msg);
        if (msg.server_now) setOffsetFrom(msg.server_now);
        if (msg.type === 'interview.alert_fired') {
          const baseIv = state.interviews.find(i => i.id === (msg.id || msg.interview_id));
          if (baseIv) toastFor(Object.assign({}, baseIv, { alert_fired_at: msg.alert_fired_at || baseIv.alert_fired_at }));
          scheduleRefresh();
        } else if (msg.type && msg.type.startsWith('interview.')) scheduleRefresh();
      } catch { scheduleRefresh(); }
    };
  } catch { startPolling(); }
  state.resyncTimer = setInterval(() => { if (state.me) refresh(true); }, 60000); // offset resync (also SSE heartbeat path)
}

/* ---------------- detail panel / forms ---------------- */
async function openDetail(id) {
  state.selectedId = id;
  try {
    const d = await api(`/api/interviews/${id}`);
    state.detail = d; renderDetail(d);
    $('#detail-panel').hidden = false;
    $('#detail-panel').scrollIntoView({ block: 'nearest' });
  } catch (e) { if (e.status === 401) showLogin('Session expired. Please log in again.'); else alert(e.message); }
}
function closeDetail() {
  state.selectedId = null; state.detail = null;
  const v = $('#camera-preview'); if (v && v.srcObject) { try { v.srcObject.getTracks().forEach(t => t.stop()); } catch {} }
  $('#detail-panel').hidden = true; $('#detail-panel').innerHTML = '';
}

function renderDetail(iv) {
  const me = state.me;
  const canSeeComments = me.role !== 'SECURITY';
  const isHR = me.role === 'HR';
  const isOwnInt = me.role === 'INTERVIEWER' && (iv.interviewer_user_id === me.id || iv.interviewer_name === me.display_name);
  const canRun = isHR || isOwnInt;
  const ms = elapsedMs(iv);
  const overrun = iv.status === 'Ongoing' && ms != null && ms > effectiveThresholdMin(iv) * 60000;
  let h = `<button type="button" id="detail-close">Close ✕</button>
    <h2>${esc(iv.candidate_name)} <small>(${esc(iv.candidate_id)})</small></h2>
    <p>Interviewer: ${esc(iv.interviewer_name)} · Round ${esc(iv.round)} · Scheduled ${esc(iv.scheduled_start || '')} ${esc(schedCaption(iv))} (${esc(state.tz)})</p>
    <p>${badgeHtml(iv)}</p>`;
  if (iv.flagged) h += `<p class="flagged-marker">⚑ Flagged: ${esc(iv.flag_reason || '')}</p>`;
  if (iv.verified_at) h += `<p>Gate verification: by user #${esc(iv.verified_by)} at ${esc(iv.verified_at)} · ID type ${esc(iv.id_type || '—')} · ID ending ${esc(iv.id_last4 || '—')}</p>`;
  if (isHR || me.role === 'SECURITY') {
    if (iv.has_photo) h += `<p>Photo: <a href="${esc(iv.photo_path)}" target="_blank" rel="noopener">view</a> · ID document: <a href="${esc(iv.id_doc_path)}" target="_blank" rel="noopener">view</a></p>`;
  }
  if (overrun && isHR && !iv.alert_ack_at) h += `<form id="ack-form"><button type="submit">Acknowledge overrun alert</button></form>`;
  if (overrun && iv.alert_ack_at) h += `<p>Acknowledged by user #${esc(iv.alert_ack_by)} at ${esc(iv.alert_ack_at)}</p>`;

  // Security gate verification (R19/R20)
  if (me.role === 'SECURITY' && iv.status === 'Interview Pending') {
    h += `<form id="verify-form" enctype="multipart/form-data">
      <h3>Gate verification — photo + ID</h3>
      <video id="camera-preview" autoplay playsinline hidden></video><canvas id="camera-canvas" hidden></canvas>
      <p><button type="button" id="camera-start">Use camera for photo</button> <button type="button" id="camera-capture" disabled>Capture photo</button></p>
      <label>Candidate photo <input type="file" name="photo" id="photo-input" accept="image/png,image/jpeg"></label>
      <p id="photo-status" class="hint"></p>
      <label>ID document image <input type="file" name="idDoc" id="iddoc-input" accept="image/png,image/jpeg"></label>
      <label>ID type <select name="idType" id="idtype-input">
        <option value="">Select ID type…</option><option>Government ID</option><option>Passport</option><option>Driving licence</option><option>Company ID</option><option>Other</option></select></label>
      <label>Last 4 characters of ID number <input name="idLast4" id="idlast4-input" maxlength="4" placeholder="4821"></label>
      <label><input type="checkbox" name="photoMatches" id="photo-matches"> Photo matches the candidate</label>
      <label><input type="checkbox" name="nameMatches" id="name-matches"> Name on ID matches the schedule</label>
      <button type="submit" id="verify-confirm" disabled>Confirm verification</button>
      <p class="error form-error"></p></form>
      <form id="flag-form"><h3>Cannot verify? Flag candidate</h3>
      <label>Reason <input name="reason" required placeholder="ID photo does not match"></label>
      <button type="submit">Flag</button><p class="error form-error"></p></form>`;
  }
  if (canRun && iv.status === 'Appeared for Interview') {
    h += `<form id="start-form"><button type="submit">Start interview</button><p class="error form-error"></p></form>`;
  }
  if (canRun && iv.status === 'Ongoing') {
    h += `<form id="complete-form"><h3>Finish interview</h3>
      <label>Outcome <select name="outcome"><option>Rejected</option><option>Move to Next Round</option></select></label>
      <label>Comment ${'<span class="hint">(required when Rejected)</span>'} <textarea name="comment" rows="3"></textarea></label>
      <button type="submit">Record outcome</button><p class="error form-error"></p></form>`;
  }
  if (canSeeComments && (isHR || isOwnInt || iv.status !== 'Interview Pending')) {
    h += `<form id="comment-form"><h3>Add comment</h3><label>Comment <textarea name="text" rows="2" required></textarea></label>
      <button type="submit">Add comment</button><p class="error form-error"></p></form>`;
  }
  if (isHR && (iv.status === 'Interview Pending' || iv.status === 'Appeared for Interview')) {
    h += `<form id="cancel-form"><h3>Cancel / No show</h3>
      <label>Reason <input name="reason" required></label>
      <button type="submit" name="action" value="cancel">Cancel interview</button>
      <button type="submit" name="action" value="no-show">Mark No Show</button><p class="error form-error"></p></form>`;
  }
  if (isHR) {
    h += `<form id="correct-form"><h3>Correct status (HR only, audited)</h3>
      <label>New status <select name="status">${Object.keys(STATUS_META).map(s => `<option ${s === iv.status ? 'disabled' : ''}>${esc(s)}</option>`).join('')}</select></label>
      <label>Reason (required) <input name="reason" required></label>
      <button type="submit">Apply correction</button><p class="error form-error"></p></form>`;
  }
  if (canSeeComments) {
    h += `<h3>Comments</h3><ul>${(iv.comments || []).map(c => `<li><strong>${esc(c.author_name)}</strong> <span class="hint">${esc(c.created_at)}</span><br>${esc(c.text)}</li>`).join('') || '<li>None yet.</li>'}</ul>`;
  }
  if (me.role !== 'SECURITY' && iv.audit) {
    h += `<h3>Audit trail</h3><table class="audit-table"><thead><tr><th>When</th><th>Action</th><th>From</th><th>To</th><th>By</th><th>Reason</th></tr></thead><tbody>
      ${iv.audit.map(a => `<tr><td>${esc(a.created_at)}</td><td>${esc(a.action)}</td><td>${esc(a.from_status || '—')}</td><td>${esc(a.to_status || '—')}</td><td>${esc(a.actor_role)} #${esc(a.actor_id)}</td><td>${esc(a.reason || '')}</td></tr>`).join('')}</tbody></table>`;
  }
  const panel = $('#detail-panel');
  panel.innerHTML = h;
  $('#detail-close').addEventListener('click', closeDetail);
  wireDetail(iv);
}

function formError(form, msg) { const p = form.querySelector('.form-error'); if (p) p.textContent = msg || ''; }
async function submitTo(form, path, opts) {
  try { await api(path, opts); closeDetail(); refresh(true); return true; }
  catch (e) { formError(form, e.message); if (e.status === 401) showLogin('Session expired. Please log in again.'); return false; }
}

function wireDetail(iv) {
  const panel = $('#detail-panel');
  const verifyForm = $('#verify-form', panel);
  if (verifyForm) {
    let capturedBlob = null; let stream = null;
    const confirmBtn = $('#verify-confirm', panel);
    const validate = () => {
      const photoOk = capturedBlob || ($('#photo-input', panel).files && $('#photo-input', panel).files.length);
      const idOk = $('#iddoc-input', panel).files && $('#iddoc-input', panel).files.length;
      const ok = photoOk && idOk && $('#idtype-input', panel).value && $('#idlast4-input', panel).value.trim().length >= 1 && $('#idlast4-input', panel).value.trim().length <= 4 && $('#photo-matches', panel).checked && $('#name-matches', panel).checked;
      confirmBtn.disabled = !ok;
    };
    ['change', 'input'].forEach(ev => verifyForm.addEventListener(ev, validate));
    $('#camera-start', panel).addEventListener('click', async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: true });
        const v = $('#camera-preview', panel); v.srcObject = stream; v.hidden = false;
        $('#camera-capture', panel).disabled = false;
      } catch (e) { $('#photo-status', panel).textContent = 'Camera unavailable — please upload a photo file instead. (' + e.message + ')'; }
    });
    $('#camera-capture', panel).addEventListener('click', () => {
      const v = $('#camera-preview', panel), c = $('#camera-canvas', panel);
      if (!v.videoWidth) return;
      c.width = v.videoWidth; c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      c.toBlob(blob => {
        capturedBlob = blob;
        const dt = new DataTransfer(); dt.items.add(new File([blob], 'photo.jpg', { type: 'image/jpeg' }));
        $('#photo-input', panel).files = dt.files;
        $('#photo-status', panel).textContent = 'Photo captured from camera.';
        validate();
      }, 'image/jpeg');
    });
    verifyForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(verifyForm);
      if (capturedBlob && !fd.get('photo')) fd.set('photo', capturedBlob, 'photo.jpg');
      if (capturedBlob) fd.set('photo', capturedBlob, 'photo.jpg');
      try {
        await api(`/api/interviews/${iv.id}/verify`, { method: 'POST', body: fd });
        if (stream) stream.getTracks().forEach(t => t.stop());
        closeDetail(); refresh(true);
      } catch (err) { formError(verifyForm, err.message); }
    });
    validate();
  }
  const flagForm = $('#flag-form', panel);
  if (flagForm) flagForm.addEventListener('submit', e => { e.preventDefault(); submitTo(flagForm, `/api/interviews/${iv.id}/flag`, { method: 'POST', json: { reason: new FormData(flagForm).get('reason') } }); });
  const startForm = $('#start-form', panel);
  if (startForm) startForm.addEventListener('submit', e => { e.preventDefault(); submitTo(startForm, `/api/interviews/${iv.id}/start`, { method: 'POST', json: { version: iv.version } }); });
  const completeForm = $('#complete-form', panel);
  if (completeForm) completeForm.addEventListener('submit', e => {
    e.preventDefault(); const fd = new FormData(completeForm);
    submitTo(completeForm, `/api/interviews/${iv.id}/complete`, { method: 'POST', json: { outcome: fd.get('outcome'), comment: fd.get('comment'), version: iv.version } });
  });
  const ackForm = $('#ack-form', panel);
  if (ackForm) ackForm.addEventListener('submit', e => { e.preventDefault(); submitTo(ackForm, `/api/interviews/${iv.id}/ack-alert`, { method: 'POST', json: {} }); });
  const commentForm = $('#comment-form', panel);
  if (commentForm) commentForm.addEventListener('submit', e => { e.preventDefault(); submitTo(commentForm, `/api/interviews/${iv.id}/comments`, { method: 'POST', json: { text: new FormData(commentForm).get('text'), version: iv.version } }); });
  const cancelForm = $('#cancel-form', panel);
  if (cancelForm) cancelForm.addEventListener('submit', e => {
    e.preventDefault();
    const action = document.activeElement && document.activeElement.value === 'no-show' ? 'no-show' : 'cancel';
    submitTo(cancelForm, `/api/interviews/${iv.id}/${action}`, { method: 'POST', json: { reason: new FormData(cancelForm).get('reason') } });
  });
  const correctForm = $('#correct-form', panel);
  if (correctForm) correctForm.addEventListener('submit', e => {
    e.preventDefault(); const fd = new FormData(correctForm);
    submitTo(correctForm, `/api/interviews/${iv.id}/correct`, { method: 'POST', json: { status: fd.get('status'), reason: fd.get('reason') } });
  });
}
document.addEventListener('keydown', e => { if (e.key === 'Escape' && state.selectedId) closeDetail(); });

/* ---------------- bootstrap / wiring ---------------- */
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const data = await api('/api/auth/login', { method: 'POST', json: { username: fd.get('username'), password: fd.get('password') } });
    state.me = data.user; state.csrf = data.csrfToken || data.csrf_token;
    $('#current-user').textContent = `${state.me.display_name} (${state.me.role})`;
    $('#create-toggle').hidden = state.me.role !== 'HR';
    $('#csv-toggle').hidden = state.me.role !== 'HR';
    showApp(); await refresh(); startLive();
  } catch (err) { $('#login-error').textContent = err.message; }
});
$('#logout-btn').addEventListener('click', async () => { try { await api('/api/auth/logout', { method: 'POST', json: {} }); } catch {} showLogin(); });
$('#search').addEventListener('input', e => { state.search = e.target.value; renderTable(); });
$$('.sort-btn').forEach(btn => btn.addEventListener('click', () => {
  if (state.sortKey === btn.dataset.sort) state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
  else { state.sortKey = btn.dataset.sort; state.sortDir = 'asc'; }
  syncSortHeader(); renderTable();
}));
$('#status-filter').addEventListener('change', e => { state.statusFilter = e.target.value; renderTiles(); renderTable(); });
$('#interviewer-filter').addEventListener('change', e => { state.interviewerFilter = e.target.value; renderTable(); });
$('#create-toggle').addEventListener('click', () => { const f = $('#create-form'); f.hidden = !f.hidden; });
function updateSlotPreview() {
  const input = $('#create-form input[name="scheduled_start"]');
  const out = $('#slot-preview');
  if (!input || !out) return;
  const lbl = $('#slot-label'); if (lbl) lbl.textContent = `${state.slotMinutes || 30}-minute slot`;
  if (!input.value) { out.textContent = ''; return; }
  const m = String(input.value).match(/T(\d{2}):(\d{2})/);
  const slot = state.slotMinutes || 30;
  if (m) {
    const startMin = (+m[1]) * 60 + (+m[2]);
    const endMin = (startMin + slot) % (24 * 60);
    const pad = n => String(n).padStart(2, '0');
    out.textContent = `(${m[1]}:${m[2]}–${pad(Math.floor(endMin / 60))}:${pad(endMin % 60)})`;
    return;
  }
  const startMs = Date.parse(input.value);
  if (Number.isNaN(startMs)) { out.textContent = ''; return; }
  out.textContent = `(${formatTimeHM(startMs)}–${formatTimeHM(startMs + slot * 60000)})`;
}
const schedInput = $('#create-form input[name="scheduled_start"]');
if (schedInput) schedInput.addEventListener('input', updateSlotPreview);
$('#csv-toggle').addEventListener('click', () => { const f = $('#csv-form'); f.hidden = !f.hidden; });
$('#create-form').addEventListener('submit', async (e) => {
  e.preventDefault(); const fd = new FormData(e.target);
  try { await api('/api/interviews', { method: 'POST', json: { candidate_id: fd.get('candidate_id'), candidate_name: fd.get('candidate_name'), interviewer_name: fd.get('interviewer_name'), scheduled_start: fd.get('scheduled_start'), round: Number(fd.get('round') || 1) } }); e.target.reset(); refresh(true); }
  catch (err) { formError(e.target, err.message); }
});
$('#csv-form').addEventListener('submit', async (e) => {
  e.preventDefault(); const fd = new FormData(e.target);
  try {
    const r = await api('/api/interviews/import', { method: 'POST', json: { csv: fd.get('csv') } });
    $('#csv-errors').innerHTML = (r.errors || []).map(x => `<li>${esc(x)}</li>`).join('');
    refresh(true);
  } catch (err) { formError(e.target, err.message); }
});

(async function init() {
  try {
    const me = await api('/api/auth/me');
    state.me = me.user; state.csrf = me.csrfToken || me.csrf_token;
    setOffsetFrom(me.server_now);
    $('#current-user').textContent = `${state.me.display_name} (${state.me.role})`;
    $('#create-toggle').hidden = state.me.role !== 'HR';
    $('#csv-toggle').hidden = state.me.role !== 'HR';
    showApp(); await refresh(); startLive();
  } catch { showLogin(); }
})();
