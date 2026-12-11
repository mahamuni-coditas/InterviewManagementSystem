# Interview Management System

Single-process Node dashboard (no dependencies, Node >= 18) for HR and
Security to track today's candidate interviews from gate verification to
outcome, with server-clock live timers and overrun alerts.

## Run

```bash
npm run seed   # seed demo users + today's sample interviews into data/
npm start      # http://localhost:3000
npm test       # node:test API + domain tests
```

Demo logins (demo only): `hr1 / hr1234` (HR), `sec1 / sec1234` (Security),
`int1 / int1234` (Interviewer, R. Kulkarni).

## Key behaviour (30-minute slot, plan v1.1)

- Every interview is booked as a server-assigned **30-minute slot**:
  `scheduled_end = scheduled_start + 30 min`. Clients cannot set a different
  slot — a create/edit/import payload with another `slot_minutes` is a `400`
  (`interview slot must be 30 minutes`).
- The overrun (amber) alert fires when an ongoing interview runs **longer
  than its slot** — 30 minutes by default; red at 2x (60 minutes). Timers and
  the exactly-once alert claim use the server clock, so they survive reloads
  and skewed browser clocks.
- Seed demo: CAN-1003 started 35 minutes ago, so it shows the overrun alert
  on first load; CAN-1004 (5 minutes) is normal.

## Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Listen port |
| `TZ` | `Asia/Kolkata` | "Today" / naive-datetime zone |
| `INTERVIEW_SLOT_MINUTES` | `30` | Booked slot for newly created interviews (positive integer; startup/seed fails otherwise) |
| `ALERT_THRESHOLD_MINUTES` | *(unset)* = each interview's slot (30) | Explicit overrun override, e.g. `1` for a fast demo; does not change booked slots |
| `ALERT_RED_MULTIPLIER` | `2` | Red level at this multiple |
| `WAITING_ALERT_MINUTES` | `20` | Appeared-too-long alert |
| `SESSION_IDLE_MINUTES` | `30` | Session idle expiry |
| `SECURITY_CAN_SEE_COMMENTS` | `false` | Let Security see comments |
| `UPLOAD_MAX_MB` | `5` | Per-image cap (JPEG/PNG, magic-byte checked) |
| `DATA_DIR` | `<repo>/data` | JSON store + uploads |

## Assumptions / defaulted open questions

Single office/time zone; one interview per candidate per round per day;
server clock is truth; the 15→30-minute revision counts the threshold from
actual start (`started_at`), not wall-clock slot end; Security cannot see
comments; only the last 4 ID characters are stored; Rejected requires a
comment; HR alone can correct a status (mandatory reason, audited);
English UI; no SSO. See `SF_PLAN_interview-management-system-problem-stat-2779bb.md`
v1.1 for the full contract.

## Known limitations

Single-process JSON-file store (`data/ims.json`, atomic rename) — not for
multi-instance deployment (port `src/store.js` to SQLite/Postgres then);
hand-rolled multipart parser; no image-retention purge in MVP (30 days
intended); legacy data files are backfilled to the 30-minute slot on load —
reseed into a fresh `DATA_DIR` for the canned demo after changing defaults.
