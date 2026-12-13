// services/queue.js - limits how many video conversions run at the same time; the rest wait in line (first in, first out).
const os = require('os');

class Queue {
  constructor(limit) {
    this.limit = Math.max(1, limit | 0);
    this.active = 0;
    this.waiting = []; // { start, onPosition }
  }

  // fn: async job. onPosition(n): called with how many jobs are ahead while this one waits (0 = about to start).
  run(fn, onPosition) {
    return new Promise((resolve, reject) => {
      const start = () => {
        this.active += 1;
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => { this.active -= 1; this._drain(); });
      };
      if (this.active < this.limit) return start();
      this.waiting.push({ start, onPosition });
      if (onPosition) onPosition(this.waiting.length);
      return undefined;
    });
  }

  _drain() {
    while (this.active < this.limit && this.waiting.length) this.waiting.shift().start();
    this.waiting.forEach((w, i) => { if (w.onPosition) w.onPosition(i + 1); });
  }

  // CPU threads for a job that is just starting: share the cores between everything running right now.
  threadsFor(cpus = os.cpus().length) {
    return Math.max(1, Math.min(4, Math.floor(cpus / Math.max(1, this.active))));
  }

  get stats() { return { active: this.active, waiting: this.waiting.length, limit: this.limit }; }
}

// Default: about 10-12 at once on a big server (16 cores -> 12), fewer on small ones. Override with MAX_CONCURRENT_CONVERSIONS.
function defaultLimit() {
  const env = parseInt(process.env.MAX_CONCURRENT_CONVERSIONS, 10);
  if (Number.isFinite(env) && env > 0) return env;
  return Math.min(12, Math.max(1, os.cpus().length - 2));
}

// Two lanes so one party can never starve the other: subadmins (who may upload in big batches) get their own share of the
// conversion slots, regular publishers and editors keep the rest. Total = MAX_CONCURRENT_CONVERSIONS (default as above);
// the subadmin share = MAX_SUBADMIN_CONVERSIONS (default: one third of the total, at least 1).
const total = defaultLimit();
const subShare = (() => {
  const env = parseInt(process.env.MAX_SUBADMIN_CONVERSIONS, 10);
  const n = Number.isFinite(env) && env > 0 ? env : Math.max(1, Math.floor(total / 3));
  return Math.min(n, Math.max(1, total - 1));
})();
const conversions = new Queue(Math.max(1, total - subShare));   // regular publishers + editors
const subConversions = new Queue(subShare);                     // subadmins
// CPU threads for a conversion that is just starting: split the cores between everything running in either lane.
// A lone job gets up to 12 threads (it used to be capped at 4), many jobs get fewer each, so the server is always fully used.
function threadsNow(cpus = os.cpus().length) {
  const running = Math.max(1, conversions.active + subConversions.active);
  return Math.max(1, Math.min(12, Math.floor(cpus / running)));
}

module.exports = { Queue, conversions, subConversions, defaultLimit, threadsNow };
