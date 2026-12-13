'use strict';
// A clock for the timers of a JSDOM window. After install(window), window.setTimeout only queues the
// callback; advance(ms) first lets pending microtasks and observer callbacks run, then runs every
// timer due within ms in time order. Timers set before install() keep running in real time, and
// clearTimeout() with one of their ids still reaches the real clearTimeout().
const turn = () => new Promise(resolve => setTimeout(resolve, 0));

function install(window) {
  const timers = new Map();
  const clear = window.clearTimeout.bind(window);
  let now = 0;
  // Far above the ids JSDOM gives, so a real id never cancels a queued timer.
  let next = 1e9;
  window.setTimeout = (fn, ms = 0) => {
    timers.set(++next, {fn, at: now + Math.max(0, Number(ms) || 0)});
    return next;
  };
  window.clearTimeout = id => {
    if (!timers.delete(id)) clear(id);
  };
  return {
    pending: () => timers.size,
    async advance(ms) {
      const end = now + ms;
      await turn();
      for (;;) {
        let due = null;
        for (const entry of timers) if (entry[1].at <= end && (!due || entry[1].at < due[1].at)) due = entry;
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await turn();
      }
      now = end;
    },
  };
}

module.exports = {install};
