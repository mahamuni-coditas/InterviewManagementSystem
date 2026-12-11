'use strict';
// Tiny JSON-file store. Single-process deployment (plan §13): all mutations
// are synchronous in-process critical sections, so a check-and-set (e.g.
// alert claim) is atomic without locks. Persisted after every mutation.
const fs = require('fs');
const path = require('path');

function emptyStore() {
  return { users: [], interviews: [], comments: [], audit: [], sessions: [], nextId: 1 };
}

class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'ims.json');
    this.data = emptyStore();
    this.load();
  }
  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = Object.assign(emptyStore(), parsed);
    } catch (e) {
      if (e.code !== 'ENOENT') { /* corrupt file: start empty rather than crash-loop; surfaced in README limitations */ }
    }
  }
  persist() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }
  nextId() { return this.data.nextId++; }
}

module.exports = { Store, emptyStore };
