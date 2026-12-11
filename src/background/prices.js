/**
 * Цены для popup: ORGON — Coinstore, токены — Blazarex.
 * Фоновое обновление кеша в chrome.storage.local раз в минуту:
 *   orgonlink_price_orgon   — цена ORGON в USDT
 *   orgonlink_price_tokens  — { [адрес контракта]: цена }
 */

'use strict';

const TOKEN_SOURCES = [
  { contract: 'oRsQdRyQ8Vxkm5rR3DwMy4Db4YibVW33dQ', pair: 'F2CST_LUSD' },
];

export async function fetchPrices() {
  const set = {};
  try {
    const r = await fetch('https://api.coinstore.com/api/v1/ticker/price;symbol=ORGONUSDT', { headers: { Accept: 'application/json' } });
    if (r.ok) {
      const j = await r.json();
      const d = j && j.data != null ? j.data : j;
      let p = 0;
      if (Array.isArray(d)) {
        const it = d.find(x => (x.symbol || x.symbolCode) === 'ORGONUSDT') || d[0];
        p = it ? parseFloat(it.price ?? it.p ?? it.close) : 0;
      } else if (d && (d.price != null || d.p != null || d.close != null)) {
        p = parseFloat(d.price ?? d.p ?? d.close);
      }
      if (p > 0) set.orgonlink_price_orgon = p;
    }
  } catch (_) {}

  const toks = {};
  for (const src of TOKEN_SOURCES) {
    try {
      const r = await fetch('https://public-api.blazarex.com/api/tickers?currencyPairCode=' + src.pair, { headers: { Accept: 'application/json' } });
      if (r.ok) {
        const d = await r.json();
        const p = parseFloat(d.askPrice > 0 ? d.askPrice : d.price) || 0;
        if (p > 0) toks[src.contract] = p;
      }
    } catch (_) {}
  }
  if (Object.keys(toks).length) {
    try {
      const ex = await chrome.storage.local.get('orgonlink_price_tokens');
      set.orgonlink_price_tokens = Object.assign({}, ex.orgonlink_price_tokens || {}, toks);
    } catch (_) {
      set.orgonlink_price_tokens = toks;
    }
  }
  if (Object.keys(set).length) {
    try { await chrome.storage.local.set(set); } catch (_) {}
  }
}

export function startPriceRefresh() {
  try { chrome.alarms.create('priceRefresh', { periodInMinutes: 1 }); } catch (_) {}
  chrome.alarms.onAlarm.addListener(e => { if (e && e.name === 'priceRefresh') fetchPrices(); });
  fetchPrices();
}
