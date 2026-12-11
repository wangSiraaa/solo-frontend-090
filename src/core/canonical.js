import { createHash } from 'node:crypto';

/**
 * 确定性canonical序列化：对象键按UTF-16码位排序，无多余空白。
 * 签名与验签必须使用同一份字节，避免JSON键序/空白造成的验签歧义。
 */
export function canonicalize(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical payload contains non-finite number');
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
  }
  throw new TypeError(`Unsupported canonical value type: ${typeof value}`);
}

export function canonicalBytes(value) {
  return Buffer.from(canonicalize(value), 'utf8');
}

export function sha256Hex(value) {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return createHash('sha256').update(bytes).digest('hex');
}

export function shortHash(value, length = 12) {
  return sha256Hex(value).slice(0, length);
}

export function byteDifferenceCount(a, b) {
  const len = Math.min(a.length, b.length);
  let differences = Math.abs(a.length - b.length);
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) differences += 1;
  }
  return differences;
}
