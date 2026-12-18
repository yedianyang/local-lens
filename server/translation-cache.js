// Translation cache kept in translations.json inside the data directory.
// Changes are written to disk at most once per flush window (2 seconds by default).
// server/listen.js flushes on Ctrl+C, quit and closed terminal (SIGINT, SIGTERM, SIGHUP). A crash can still
// lose the last window; they are only a cache.
import { readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeJsonAtomic } from './storage/fs-atomic.js';

const FILE = 'translations.json';
export const MAX_ENTRIES = 20000;
export const FLUSH_MS = 2000;

// JSON encoding keeps the five fields apart whatever characters they contain.
const keyOf = ({ provider, model, language, text }) =>
  createHash('sha256').update(JSON.stringify([provider, model, language, text])).digest('hex');

export function createTranslationCache(dataDir, { maxEntries = MAX_ENTRIES, flushMs = FLUSH_MS, now = Date.now } = {}) {
  let generation = 0;
  const path = join(dataDir, FILE);
  // Map order is use order: the first entry is the one unused for longest.
  const entries = new Map();
  let timer = null;
  let dirty = false;

  function load() {
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    let data;
    try {
      data = JSON.parse(text);
      if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('shape');
    } catch {
      try { renameSync(path, `${path}.corrupt-${new Date(now()).toISOString().replace(/[:.]/g, '-')}`); } catch {}
      return;
    }
    const valid = Object.entries(data)
      .filter(([, value]) => value && typeof value.text === 'string' && Number.isFinite(value.lastUsed))
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed)
      .slice(-maxEntries);
    for (const [key, value] of valid) entries.set(key, { text: value.text, lastUsed: value.lastUsed });
  }

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!dirty) return;
    writeJsonAtomic(path, Object.fromEntries(entries));
    dirty = false;
    api.writes++;
  }

  function touch() {
    dirty = true;
    if (flushMs <= 0 || timer) return;
    timer = setTimeout(() => {
      timer = null;
      // A failed write keeps the entries in memory and is retried with the next change.
      try { flush(); } catch {}
    }, flushMs);
    timer.unref();
  }

  load();
  const api = {
    writes: 0,
    get size() { return entries.size; },
    get(request) {
      const key = keyOf(request);
      const found = entries.get(key);
      if (!found) return undefined;
      // A hit only moves the entry to the newest end in memory. The file is rewritten by set() and
      // clear(); the order on disk catches up with the next write.
      entries.delete(key);
      found.lastUsed = now();
      entries.set(key, found);
      return found.text;
    },
    // generation is the value read before the model call. A clear in between makes the write a no-op,
    // so a request sent before "clear" cannot put its result back.
    get generation() { return generation; },
    set(request, text, since = generation) {
      if (since !== generation) return;
      const key = keyOf(request);
      entries.delete(key);
      entries.set(key, { text, lastUsed: now() });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      touch();
    },
    // Writes the empty file first, so memory is only cleared after the disk change succeeded.
    clear() {
      const previous = new Map(entries);
      generation++;
      entries.clear();
      try { dirty = true; flush(); } catch (error) {
        for (const [key, value] of previous) entries.set(key, value);
        throw error;
      }
    },
    // Read-only paging in key order. Hits and inserts reorder the Map, so the cursor is the last key
    // returned, not a position. Nothing here changes lastUsed, the use order or the file.
    exportPage({ after = null, limit }) {
      const keys = [...entries.keys()]
        .filter(key => after === null || key > after)
        .sort();
      const items = keys.slice(0, limit).map(key => {
        const { text, lastUsed } = entries.get(key);
        return { key, text, lastUsed };
      });
      return { items, next: keys.length > limit ? items.at(-1).key : null };
    },
    flush,
    close() { flush(); }
  };
  return api;
}
