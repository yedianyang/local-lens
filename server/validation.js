import { ServiceError } from './errors.js';

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const string = (value, max, empty = false) => typeof value === 'string' && value.length <= max && (empty || value.trim().length > 0);
export function validate(condition) { if (!condition) throw new ServiceError(400, '请求参数无效。'); }
export function keys(value, allowed) { validate(isObject(value) && Object.keys(value).every(key => allowed.includes(key))); }
export function httpUrl(value) {
  let url;
  try { url = new URL(value); } catch { validate(false); }
  validate(url.protocol === 'http:' || url.protocol === 'https:');
  return url;
}
