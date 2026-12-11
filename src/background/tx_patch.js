/**
 * Правка полей готовой транзакции (raw_data / raw_data_hex) без участия ноды.
 *
 * Нода строит транзакцию с короткими сроками и стандартными параметрами. Для мультиподписи,
 * выбора лимита комиссии в окне подтверждения, memo и permission_id поля меняются прямо
 * в protobuf (raw_data_hex), после чего txID пересчитывается: txID = sha256(raw_data_hex).
 *
 * Все функции при любой проблеме возвращают транзакцию нетронутой —
 * безопасный откат к тому, что построила нода.
 *
 * Поля Transaction.raw (protobuf):
 *   8  expiration   (varint)
 *   10 data / memo  (bytes)
 *   11 contract     (message; внутри поле 5 — Permission_id)
 *   18 fee_limit    (varint)
 */

'use strict';

export function varintBytes(v) {
  const out = [];
  let x = BigInt(v);
  while (x >= 128n) {
    out.push(Number(x & 127n) | 128);
    x >>= 7n;
  }
  out.push(Number(x));
  return out;
}

export function hexToBytes(hex) {
  const b = new Uint8Array(hex.length / 2);
  for (let i = 0; i < b.length; i++) b[i] = parseInt(hex.substr(i * 2, 2), 16);
  return b;
}

export function bytesToHex(arr) {
  let s = '';
  for (let i = 0; i < arr.length; i++) s += arr[i].toString(16).padStart(2, '0');
  return s;
}

export async function sha256Hex(hex) {
  const d = await crypto.subtle.digest('SHA-256', hexToBytes(hex));
  return bytesToHex(new Uint8Array(d));
}

/** memo → значение extra_data для ноды (пустое → null) */
export function memoExtraData(memo) {
  const text = memo == null ? '' : String(memo).trim();
  return text || null;
}

/** Разбор protobuf верхнего уровня: [{ field, wire, tagStart, dataStart, end }] или null. */
function pbWalk(b) {
  const out = [];
  let i = 0;
  while (i < b.length) {
    const tagStart = i;
    let tag = 0, sh = 0;
    while (i < b.length) {
      const c = b[i++];
      tag |= (c & 127) << sh;
      sh += 7;
      if (!(c & 128)) break;
    }
    const field = tag >>> 3, wire = tag & 7;
    let dataStart = i;
    if (wire === 0) {
      while (i < b.length && (b[i] & 128)) i++;
      i++;
    } else if (wire === 2) {
      let len = 0, s2 = 0;
      while (i < b.length) {
        const c = b[i++];
        len |= (c & 127) << s2;
        s2 += 7;
        if (!(c & 128)) break;
      }
      dataStart = i;
      i += len;
    } else if (wire === 5) i += 4;
    else if (wire === 1) i += 8;
    else return null;                       // неизвестный wire type — не трогаем
    if (i > b.length) return null;          // повреждённые данные
    out.push({ field, wire, tagStart, dataStart, end: i });
  }
  return out;
}

/** Заменяет первое varint-поле field верхнего уровня на newVal. Возвращает новый hex или null. */
function patchVarintField(hex, field, newVal) {
  try {
    const b = hexToBytes(hex);
    const fields = pbWalk(b);
    if (!fields) return null;
    const f = fields.find(x => x.field === field && x.wire === 0);
    if (!f) return null;
    const out = [...b.slice(0, f.dataStart), ...varintBytes(newVal), ...b.slice(f.end)];
    return bytesToHex(out);
  } catch (e) {
    return null;
  }
}

async function applyHex(tx, patched) {
  tx.raw_data_hex = patched;
  tx.txID = await sha256Hex(patched);
  return tx;
}

/** Срок жизни транзакции: timestamp + minutes (1…1440). Только продлевает. */
export async function setTxExpiration(tx, minutes) {
  try {
    const m = Math.max(1, Math.min(1440, Math.round(Number(minutes) || 10)));
    const hex = tx?.raw_data_hex;
    if (!hex || !tx?.raw_data) return tx;
    const base = Number(tx.raw_data.timestamp) || Date.now();
    const newExp = base + m * 60000;
    if (Number(tx.raw_data.expiration) >= newExp) return tx;   // уже дольше — не трогаем
    const patched = patchVarintField(hex, 8, newExp);
    if (!patched) {
      console.warn('[expiration] patch skipped (field not found)');
      return tx;
    }
    tx.raw_data.expiration = newExp;
    await applyHex(tx, patched);
    console.log('[expiration] set', m, 'min → txID', tx.txID.slice(0, 12) + '…');
    return tx;
  } catch (e) {
    console.warn('[expiration] patch failed:', e.message);
    return tx;
  }
}

/** Лимит комиссии (SUN), выбранный пользователем в окне подтверждения. */
export async function setTxFeeLimit(tx, feeLimitSun) {
  try {
    const fl = Math.max(0, Math.round(Number(feeLimitSun) || 0));
    const hex = tx && tx.raw_data_hex;
    if (!hex || !tx.raw_data) return tx;
    if (Number(tx.raw_data.fee_limit) === fl) return tx;
    const patched = patchVarintField(hex, 18, fl);
    if (patched == null) {
      console.warn('[feeLimit] field 18 absent, skip');
      return tx;
    }
    tx.raw_data.fee_limit = fl;
    return applyHex(tx, patched);
  } catch (e) {
    console.warn('[feeLimit] patch failed:', e.message);
    return tx;
  }
}

/** Memo (поле data). Не трогает транзакцию, если memo уже есть. */
export async function setTxMemo(tx, memo) {
  try {
    const text = memo == null ? '' : String(memo).trim();
    if (!text) return tx;
    if (!tx || !tx.raw_data_hex || !tx.raw_data) return tx;
    if (tx.raw_data.data && String(tx.raw_data.data).length > 0) return tx;
    const bytes = new TextEncoder().encode(text);
    const field10 = [82, ...varintBytes(bytes.length), ...bytes];   // tag 10, wire 2
    const b = hexToBytes(tx.raw_data_hex);
    const fields = pbWalk(b);
    if (!fields) return tx;
    const out = [];
    let inserted = false;
    for (const f of fields) {
      if (!inserted && f.field >= 11) { out.push(...field10); inserted = true; }   // поля идут по возрастанию номера
      for (let k = f.tagStart; k < f.end; k++) out.push(b[k]);
    }
    if (!inserted) out.push(...field10);
    tx.raw_data.data = bytesToHex(bytes);
    return applyHex(tx, bytesToHex(out));
  } catch (e) {
    console.warn('[memo] patch failed:', e.message);
    return tx;
  }
}

/** Permission_id внутри contract[0] (для подписи по active-разрешению мультиподписного аккаунта). */
export async function setTxPermissionId(tx, pid) {
  try {
    const P = Math.max(0, Math.round(Number(pid) || 0));
    const hex = tx && tx.raw_data_hex;
    if (!hex || !tx.raw_data) return tx;
    const b = hexToBytes(hex);
    const top = pbWalk(b);
    if (!top) return tx;
    const c = top.find(f => f.field === 11 && f.wire === 2);
    if (!c) return tx;
    const sub = b.slice(c.dataStart, c.end);
    const subf = pbWalk(sub);
    if (!subf) return tx;
    const pf = subf.find(f => f.field === 5 && f.wire === 0);
    const newSub = pf
      ? new Uint8Array([...sub.slice(0, pf.tagStart), 40, ...varintBytes(P), ...sub.slice(pf.end)])
      : new Uint8Array([...sub, 40, ...varintBytes(P)]);
    const field11 = [90, ...varintBytes(newSub.length), ...newSub];
    const out = new Uint8Array([...b.slice(0, c.tagStart), ...field11, ...b.slice(c.end)]);
    tx.raw_data.contract || (tx.raw_data.contract = [{}]);
    tx.raw_data.contract[0] || (tx.raw_data.contract[0] = {});
    tx.raw_data.contract[0].Permission_id = P;
    return applyHex(tx, bytesToHex(out));
  } catch (e) {
    console.warn('[perm] patch failed:', e.message);
    return tx;
  }
}
