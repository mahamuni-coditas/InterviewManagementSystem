'use strict';
// Timezone / formatting helpers. Server stores UTC epoch-ms;
// "today" is resolved in the configured zone (plan §7.2), never host TZ.

function dateInTz(ms, tz) {
  // en-CA yields YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ms));
}

function partsInTz(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const o = {};
  for (const p of parts) o[p.type] = p.value;
  return { year: +o.year, month: +o.month, day: +o.day, hour: +o.hour, minute: +o.minute, second: +o.second };
}

// Offset (ms) of tz wall-clock relative to UTC at instant ms.
function tzOffsetMs(ms, tz) {
  const p = partsInTz(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

// UTC ms for a wall-clock time in tz.
function wallToUtc(year, month, day, hour, minute, second, tz) {
  const guess = Date.UTC(year, month - 1, day, hour || 0, minute || 0, second || 0);
  return guess - tzOffsetMs(guess, tz);
}

// Parse an ISO-ish scheduled_start. Naive datetimes (no Z/offset) are
// interpreted as wall time in the configured tz.
function parseScheduled(value, tz) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return value;
  const s = String(value).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (m) return wallToUtc(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0), tz);
  const d = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (d) return wallToUtc(+d[1], +d[2], +d[3], 9, 0, 0, tz);
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

// 30-minute booked slot end (plan v1.1 §7.6): pure epoch-ms addition.
function slotEndMs(startMs, slotMinutes = 30) {
  const mins = Number(slotMinutes);
  if (startMs == null || !Number.isFinite(startMs) || !Number.isFinite(mins)) return null;
  return startMs + mins * 60000;
}

function formatTimeInTz(ms, tz) {
  try {
    return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz }).format(new Date(ms));
  } catch { return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
}

// "10:00–10:30" caption for a slot (no extra table column).
function slotRangeLabel(startMs, slotMinutes = 30, tz = 'Asia/Kolkata', endMs) {
  if (startMs == null) return '';
  const end = endMs != null ? endMs : slotEndMs(startMs, slotMinutes);
  return `${formatTimeInTz(startMs, tz)}–${formatTimeInTz(end, tz)}`;
}

// Pure elapsed formatter (R25): mm:ss under 60 min, h:mm:ss at/after.
function formatElapsed(ms) {
  if (ms == null || ms < 0 || !Number.isFinite(ms)) ms = 0;
  const totalSec = Math.floor(ms / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const pad = (n) => String(n).padStart(2, '0');
  if (totalMin < 60) return `${pad(totalMin)}:${pad(sec)}`;
  const h = Math.floor(totalMin / 60);
  return `${h}:${pad(totalMin % 60)}:${pad(sec)}`;
}

module.exports = { dateInTz, partsInTz, tzOffsetMs, wallToUtc, parseScheduled, formatElapsed, slotEndMs, slotRangeLabel, formatTimeInTz };
