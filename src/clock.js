'use strict';
// Injectable clock (plan §7.3/R34). All server timing goes through clock.now().
class SystemClock {
  now() { return Date.now(); }
}
class FakeClock {
  constructor(startMs) { this.t = startMs; }
  now() { return this.t; }
  set(ms) { this.t = ms; }
  advance(ms) { this.t += ms; }
}
module.exports = { SystemClock, FakeClock };
