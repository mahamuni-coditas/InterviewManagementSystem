'use strict';
// Seed CLI: `npm run seed` (idempotent; see src/seed.js).
const path = require('path');
const { Store } = require('./store');
const { seedDemo } = require('./seed');
const { SystemClock } = require('./clock');

if (require.main === module) {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  const tz = process.env.TZ || 'Asia/Kolkata';
  const store = new Store(dataDir);
  seedDemo(store, new SystemClock(), tz);
  console.log(`Seeded demo users and today's sample interviews in ${dataDir}`);
}
module.exports = {};
