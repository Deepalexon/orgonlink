/**
 * ABI-кодирование параметров вызова контракта для ноды Orgon.
 * Готовая hex-строка передаётся как есть, массив {type, value} кодируется здесь.
 * Без зависимостей: работает в service worker (SHA-256 для проверки адресов — своя реализация).
 */
// ── ABI-энкодер параметров вызова контракта (triggersmartcontract / triggerconstantcontract / estimateenergy) ──
// Принимает:
//   • готовую hex-строку параметров ('0x…' или без префикса) — передаётся ноде как есть;
//   • пусто / [] — вызов без параметров;
//   • массив {type, value} — кодируется здесь.
// Типы: address, bool, uint<N>/int<N>, bytes<N>, bytes, string, trcToken, а также T[] и T[k] из статических типов.
// Неизвестный тип или неверное значение — ошибка (а не транзакция без параметров).
const __ABI_B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const __ABI_K = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
function __abiSha256(msg) {
  const len = msg.length, total = ((len + 9 + 63) >> 6) << 6, buf = new Uint8Array(total);
  buf.set(msg); buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, Math.floor(len / 0x20000000)); dv.setUint32(total - 4, (len * 8) >>> 0);
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19], W = new Uint32Array(64);
  const rot = (x, n) => (x >>> n) | (x << (32 - n));
  for (let o = 0; o < total; o += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(o + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rot(W[i - 15], 7) ^ rot(W[i - 15], 18) ^ (W[i - 15] >>> 3), s1 = rot(W[i - 2], 17) ^ rot(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + __ABI_K[i] + W[i]) | 0;
      const t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  const out = new Uint8Array(32), odv = new DataView(out.buffer);
  H.forEach((x, i) => odv.setUint32(i * 4, x >>> 0));
  return out;
}
const __abiHex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
const __abiBytes = h => new Uint8Array((h.match(/../g) || []).map(x => parseInt(x, 16)));
/** Адрес Orgon в любой форме (base58 «o…», hex 73…/41…, 0x + 20 байт) → 20 байт hex. Контрольная сумма base58 проверяется. */
function __addrToEvmHex(v) {
  const s = v == null ? '' : String(v).trim(), h = s.replace(/^0x/i, '');
  if (/^(41|73)[0-9a-fA-F]{40}$/.test(h)) return h.slice(2).toLowerCase();
  if (/^0x[0-9a-fA-F]{40}$/i.test(s)) return h.toLowerCase();
  if (!s) throw new Error('Пустой адрес в параметрах вызова');
  let n = 0n;
  for (const ch of s) { const i = __ABI_B58.indexOf(ch); if (i < 0) throw new Error('Неверный адрес в параметрах: ' + s); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex;
  for (const ch of s) { if (ch === '1') hex = '00' + hex; else break; }
  if (hex.length !== 50) throw new Error('Неверная длина адреса в параметрах: ' + s);
  const body = hex.slice(0, 42);
  if (__abiHex(__abiSha256(__abiSha256(__abiBytes(body)))).slice(0, 8) !== hex.slice(42)) throw new Error('Неверная контрольная сумма адреса в параметрах: ' + s);
  if (!/^(41|73)/.test(body)) throw new Error('Адрес не из сети Orgon: ' + s);
  return body.slice(2);
}
function __abiWord(v) { return v.toString(16).padStart(64, '0'); }
function __abiInt(type, val) {
  const m = /^(u?)int(\d*)$/.exec(type), bits = Number(m[2] || 256);
  if (!bits || bits > 256 || bits % 8) throw new Error('Неверный тип ' + type);
  let bn;
  try { bn = typeof val === 'bigint' ? val : BigInt(typeof val === 'number' ? (Number.isSafeInteger(val) ? val : NaN) : String(val).trim()); }
  catch (e) { throw new Error('Неверное число для ' + type + ': ' + val); }
  const lim = 1n << BigInt(bits);
  if (m[1] ? (bn < 0n || bn >= lim) : (bn < -(lim >> 1n) || bn >= (lim >> 1n))) throw new Error('Число вне диапазона ' + type + ': ' + val);
  return __abiWord(bn < 0n ? (1n << 256n) + bn : bn);
}
function __abiHexValue(val, what) {
  const h = String(val == null ? '' : val).trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]*$/.test(h) || h.length % 2) throw new Error('Ожидается hex для ' + what + ': ' + val);
  return h.toLowerCase();
}
function __abiStatic(type, val) {
  if (type === 'address') return __addrToEvmHex(val).padStart(64, '0');
  if (type === 'bool') {
    const t = val === true || val === 1 || val === '1' || val === 'true', f = val === false || val === 0 || val === '0' || val === 'false';
    if (!t && !f) throw new Error('Неверное значение bool: ' + val);
    return __abiWord(t ? 1n : 0n);
  }
  if (type === 'trctoken') return __abiInt('uint256', val);
  if (/^u?int\d*$/.test(type)) return __abiInt(type, val);
  const bm = /^bytes(\d+)$/.exec(type);
  if (bm) {
    const n = Number(bm[1]); if (n < 1 || n > 32) throw new Error('Неверный тип ' + type);
    const h = __abiHexValue(val, type); if (h.length > n * 2) throw new Error('Значение длиннее ' + type + ': ' + val);
    return h.padEnd(64, '0');
  }
  return null;
}
function __abiDyn(type, val) {
  if (type === 'string' || type === 'bytes') {
    const h = type === 'string' ? __abiHex(new TextEncoder().encode(String(val == null ? '' : val))) : __abiHexValue(val, 'bytes');
    return __abiWord(BigInt(h.length / 2)) + h.padEnd(Math.ceil(h.length / 64) * 64, '0');
  }
  const am = /^(.+)\[(\d*)\]$/.exec(type);
  if (am && !am[2]) {
    if (!Array.isArray(val)) throw new Error('Ожидается массив для ' + type);
    return __abiWord(BigInt(val.length)) + val.map(x => __abiElem(am[1], x)).join('');
  }
  throw new Error('Неподдерживаемый тип параметра: ' + type);
}
function __abiElem(type, val) {
  const s = __abiStatic(type, val);
  if (s == null) throw new Error('Неподдерживаемый тип элемента массива: ' + type);
  return s;
}
function __encodeAbiParams(params) {
  if (params == null || params === '') return '';
  if (typeof params === 'string') return __abiHexValue(params, 'параметров вызова');   // уже закодировано
  if (!Array.isArray(params)) throw new Error('Параметры вызова: ожидается hex-строка или массив {type, value}');
  const head = [], tails = [];
  let tailLen = params.length * 32;
  for (const p of params) {
    const type = String(p && p.type != null ? p.type : '').trim().toLowerCase(), val = p ? p.value : undefined;
    const fixed = /^(.+)\[(\d+)\]$/.exec(type);
    const st = fixed ? null : __abiStatic(type, val);
    if (st != null) { head.push(st); continue; }
    if (fixed) {
      if (!Array.isArray(val) || val.length !== Number(fixed[2])) throw new Error('Ожидается массив из ' + fixed[2] + ' элементов для ' + type);
      head.push(val.map(x => __abiElem(fixed[1], x)).join('')); tailLen += (val.length - 1) * 32; continue;
    }
    const enc = __abiDyn(type, val);
    head.push(null); tails.push(enc);
  }
  let off = tailLen, ti = 0, out = '';
  for (const h of head) {
    if (h != null) { out += h; continue; }
    out += __abiWord(BigInt(off)); off += tails[ti++].length / 2;
  }
  return out + tails.join('');
}

export { __encodeAbiParams as encodeAbiParams, __addrToEvmHex as addrToEvmHex };
