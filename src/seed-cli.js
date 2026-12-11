'use strict';
// Seed CLI: `npm run seed` (idempotent; see src/seed.js).
const path = require('path');
const { Store } = require('./store');
const { seedDemo } = require('./seed');
const { SystemClock } = require('./clock');

if (require.main === module) {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  const tz = process.env.TZ || 'Asia/Kolkata';
  const slotRaw = process.env.INTERVIEW_SLOT_MINUTES;
  const slotMinutes = slotRaw == null || slotRaw === '' ? 30 : Number(slotRaw);
  if (!Number.isInteger(slotMinutes) || slotMinutes <= 0) throw new Error('INTERVIEW_SLOT_MINUTES must be a positive integer');
  const store = new Store(dataDir, slotMinutes);
  seedDemo(store, new SystemClock(), tz, slotMinutes);
  console.log(`Seeded demo users and today's sample interviews in ${dataDir}`);
}
module.exports = {};
