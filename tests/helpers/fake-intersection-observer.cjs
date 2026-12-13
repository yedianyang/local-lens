'use strict';
// A controllable IntersectionObserver for JSDOM, which has none.
//
// install(window) puts the fake on the window and returns a controller:
//   observed()                  elements that a connected observer watches now.
//   enter(elements, overrides)  marks the elements in range and reports them at once. overrides may
//                               set intersectionRatio and intersectionRect; isIntersecting stays true.
//                               boundingClientRect may be set too, for a block with no size.
//   leave(elements)             marks the elements out of range and reports them at once.
//   set(elements, inRange, overrides)  marks the elements like enter() or leave() and reports
//                               nothing, as the browser does when a block inside the range only
//                               changes its size. A later observe() reports the new state.
//   setDefault(inRange)         state of elements that enter() and leave() did not mark. Default true.
//   options()                   options given to the most recent constructor, or null.
//   supportsScrollMargin(flag)  whether 'scrollMargin' in IntersectionObserver.prototype. Default true.
//
// observe() reports the element once, in the next microtask, together with every other element
// observed in the same task. As in the browser, an element out of range is reported too, and a
// disconnected observer still delivers the entries it queued before disconnect(). Every element has
// a 100 x 20 box unless enter() says otherwise; JSDOM itself lays nothing out.
//
// install() also replaces requestAnimationFrame: the frame runs in the next task, through
// window.setTimeout at the time of the call. JSDOM's own frames run on the real clock, so a window
// clock (window-clock.cjs) could not control them.
const FULL = {x: 0, y: 0, top: 0, left: 0, right: 100, bottom: 20, width: 100, height: 20};
const NONE = {x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0};

function install(window) {
  const states = new WeakMap();
  const observers = new Set();
  let fallback = true;
  let lastOptions = null;

  function entryFor(target) {
    const {inRange, overrides} = states.get(target) || {inRange: fallback, overrides: {}};
    return {
      target,
      time: Date.now(),
      rootBounds: null,
      isIntersecting: inRange,
      intersectionRatio: inRange ? overrides.intersectionRatio ?? 1 : 0,
      intersectionRect: inRange ? {...FULL, ...overrides.intersectionRect} : {...NONE},
      boundingClientRect: {...FULL, ...overrides.boundingClientRect},
    };
  }

  class IntersectionObserver {
    #callback;
    #options;
    #targets = new Set();
    #queue = [];
    #scheduled = false;

    constructor(callback, options = {}) {
      if (typeof callback !== 'function') throw new TypeError('IntersectionObserver needs a callback');
      this.#callback = callback;
      this.#options = {...options};
      lastOptions = {...options};
      observers.add(this);
    }

    get root() { return this.#options.root ?? null; }
    get rootMargin() { return this.#options.rootMargin ?? '0px 0px 0px 0px'; }
    get thresholds() { return [].concat(this.#options.threshold ?? 0); }

    observe(target) {
      if (this.#targets.has(target)) return;
      this.#targets.add(target);
      this.#queue.push(entryFor(target));
      if (this.#scheduled) return;
      this.#scheduled = true;
      queueMicrotask(() => {
        this.#scheduled = false;
        this.deliver();
      });
    }

    unobserve(target) {
      this.#targets.delete(target);
      this.#queue = this.#queue.filter(entry => entry.target !== target);
    }

    disconnect() {
      this.#targets.clear();
    }

    takeRecords() {
      const queue = this.#queue;
      this.#queue = [];
      return queue;
    }

    // Controller use only.
    watches(target) {
      return this.#targets.has(target);
    }

    targets() {
      return [...this.#targets];
    }

    report(target) {
      this.#queue = this.#queue.filter(entry => entry.target !== target);
      this.#queue.push(entryFor(target));
    }

    deliver() {
      const queue = this.takeRecords();
      if (queue.length) this.#callback(queue, this);
    }
  }

  window.IntersectionObserver = IntersectionObserver;
  window.requestAnimationFrame = callback => window.setTimeout(() => callback(window.performance.now()), 0);
  window.cancelAnimationFrame = id => window.clearTimeout(id);

  const list = elements => elements == null ? [] : typeof elements[Symbol.iterator] === 'function' ? [...elements] : [elements];
  function mark(elements, inRange, overrides = {}) {
    const touched = new Set();
    for (const element of list(elements)) {
      states.set(element, {inRange, overrides});
      for (const observer of observers) {
        if (!observer.watches(element)) continue;
        observer.report(element);
        touched.add(observer);
      }
    }
    for (const observer of touched) observer.deliver();
  }

  function supportsScrollMargin(flag) {
    if (flag) {
      Object.defineProperty(IntersectionObserver.prototype, 'scrollMargin', {
        configurable: true,
        get() { return '0px 0px 0px 0px'; },
      });
    } else {
      delete IntersectionObserver.prototype.scrollMargin;
    }
  }
  supportsScrollMargin(true);

  return {
    observed: () => [...new Set([...observers].flatMap(observer => observer.targets()))],
    enter: (elements, overrides) => mark(elements, true, overrides),
    leave: elements => mark(elements, false),
    set: (elements, inRange, overrides = {}) => {
      for (const element of list(elements)) states.set(element, {inRange: Boolean(inRange), overrides});
    },
    setDefault: inRange => { fallback = Boolean(inRange); },
    options: () => lastOptions && {...lastOptions},
    supportsScrollMargin,
  };
}

module.exports = {install};
