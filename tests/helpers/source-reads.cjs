'use strict';
// Counts the sourceOf calls of LocalLensDomExtract in a JSDOM window. Every scan reads the source
// of each block in range, so the count shows whether a change caused a scan.
//
// install(window) puts the counter on the window and returns it:
//   total()      sourceOf calls since install().
//   of(element)  sourceOf calls for that element since install().
//
// install() works before and after dom-extract.js runs: it wraps the LocalLensDomExtract on the
// window now and the one dom-extract.js sets later. page-translator.js takes sourceOf when it loads,
// so install() must run before page-translator.js.
function install(window) {
  let total = 0;
  const byElement = new Map();
  const wrap = value => {
    if (!value) return value;
    const {sourceOf} = value;
    return {...value, sourceOf: (el, ...rest) => {
      total++;
      byElement.set(el, (byElement.get(el) || 0) + 1);
      return sourceOf(el, ...rest);
    }};
  };
  let extract = wrap(window.LocalLensDomExtract);
  Object.defineProperty(window, 'LocalLensDomExtract', {
    configurable: true,
    get: () => extract,
    set(value) { extract = wrap(value); },
  });
  return {
    total: () => total,
    of: el => byElement.get(el) || 0,
  };
}

module.exports = {install};
