'use strict';
// Pure alert logic (plan §7.3). Overrun is strictly greater than the
// threshold: at exactly 15:00 nothing fires (AC4).
const { STATUS } = require('./stateMachine');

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

module.exports = { alertState };
