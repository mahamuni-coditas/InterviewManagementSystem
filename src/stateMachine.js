'use strict';
// Domain enums + state machine (plan §6). Display status strings are the
// spec's §3 texts; inputs in enum/alias form are normalised to them.

const STATUS = {
  PENDING: 'Interview Pending',
  APPEARED: 'Appeared for Interview',
  ONGOING: 'Ongoing',
  REJECTED: 'Rejected',
  NEXT_ROUND: 'Move to Next Round',
  NO_SHOW: 'No Show',
  CANCELLED: 'Cancelled',
};

const TERMINAL = new Set([STATUS.REJECTED, STATUS.NEXT_ROUND, STATUS.NO_SHOW, STATUS.CANCELLED]);

const STATUS_ALIASES = {
  'interview pending': STATUS.PENDING, pending: STATUS.PENDING, interview_pending: STATUS.PENDING,
  'appeared for interview': STATUS.APPEARED, appeared: STATUS.APPEARED, appeared_for_interview: STATUS.APPEARED,
  ongoing: STATUS.ONGOING,
  rejected: STATUS.REJECTED, reject: STATUS.REJECTED,
  'move to next round': STATUS.NEXT_ROUND, next_round: STATUS.NEXT_ROUND, movetonextround: STATUS.NEXT_ROUND,
  'next round': STATUS.NEXT_ROUND, move_to_next_round: STATUS.NEXT_ROUND,
  'no show': STATUS.NO_SHOW, no_show: STATUS.NO_SHOW, noshow: STATUS.NO_SHOW,
  cancelled: STATUS.CANCELLED, canceled: STATUS.CANCELLED, cancel: STATUS.CANCELLED,
};

function normalizeStatus(v) {
  if (v == null) return null;
  const key = String(v).trim().toLowerCase();
  return STATUS_ALIASES[key] || null;
}

function normalizeOutcome(v) {
  const s = normalizeStatus(v);
  if (s === STATUS.REJECTED) return STATUS.REJECTED;
  if (s === STATUS.NEXT_ROUND) return STATUS.NEXT_ROUND;
  return null;
}

const ID_TYPES = ['Government ID', 'Passport', 'Driving licence', 'Company ID', 'Other'];
function normalizeIdType(v) {
  if (v == null) return null;
  const key = String(v).trim().toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ');
  const map = {
    'government id': 'Government ID', govt: 'Government ID', 'govt id': 'Government ID', government: 'Government ID',
    passport: 'Passport',
    'driving licence': 'Driving licence', 'driving license': 'Driving licence', licence: 'Driving licence', license: 'Driving licence',
    'company id': 'Company ID', company: 'Company ID',
    other: 'Other',
  };
  return map[key] || null;
}

// Legal non-correction transitions (plan §6 table). HR correction is separate.
const TRANSITIONS = {
  [STATUS.PENDING]: [STATUS.APPEARED, STATUS.NO_SHOW, STATUS.CANCELLED],
  [STATUS.APPEARED]: [STATUS.ONGOING, STATUS.CANCELLED],
  [STATUS.ONGOING]: [STATUS.REJECTED, STATUS.NEXT_ROUND],
  [STATUS.REJECTED]: [], [STATUS.NEXT_ROUND]: [], [STATUS.NO_SHOW]: [], [STATUS.CANCELLED]: [],
};

function canTransition(from, to) {
  return (TRANSITIONS[from] || []).includes(to);
}

module.exports = { STATUS, TERMINAL, normalizeStatus, normalizeOutcome, ID_TYPES, normalizeIdType, TRANSITIONS, canTransition };
