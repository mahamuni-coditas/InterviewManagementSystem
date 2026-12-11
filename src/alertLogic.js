'use strict';
// Pure alert logic (plan §7.3, v1.1 30-min slot). Overrun is strictly
// greater than the effective threshold: at exactly 30:00 (one full slot)
// nothing fires (AC4 revised). Effective threshold resolution:
// explicit override -> interview slot_minutes -> 30.
const { STATUS } = require('./stateMachine');

const DEFAULT_SLOT_MINUTES = 30;

function effectiveThresholdMinutes(interview, configuredOverride) {
  if (configuredOverride != null && Number.isFinite(Number(configuredOverride))) return Number(configuredOverride);
  if (interview && interview.slot_minutes != null && Number.isFinite(Number(interview.slot_minutes)) && Number(interview.slot_minutes) > 0) return Number(interview.slot_minutes);
  return DEFAULT_SLOT_MINUTES;
}

function alertState(interview, nowMs, thresholdMinutes, redMultiplier = 2, waitingMinutes = 20) {
  const thresholdMs = Number(thresholdMinutes) * 60000;
  let overrun = false, red = false, waitingTooLong = false;
  if (interview.status === STATUS.ONGOING && interview.started_at != null) {
    const elapsed = nowMs - interview.started_at;
    overrun = elapsed > thresholdMs;
    red = elapsed > thresholdMs * Number(redMultiplier || 2);
  }
  if (interview.status === STATUS.APPEARED && interview.appeared_at != null) {
    waitingTooLong = nowMs - interview.appeared_at > Number(waitingMinutes) * 60000;
  }
  return { overrun, red, waitingTooLong };
}

module.exports = { alertState, effectiveThresholdMinutes, DEFAULT_SLOT_MINUTES };
