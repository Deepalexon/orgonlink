/**
 * Глушит шумные диагностические логи фоновых запросов ([RPC], [ORC20Bal], [ORC20Info], [AccountFull]),
 * которые popup вызывает постоянно. Остальные логи и все ошибки выводятся как обычно.
 * Импортируется первым в service_worker.js.
 */

'use strict';

const NOISY = /^\[(RPC|ORC20Bal|ORC20Info|AccountFull)\]/;
const origLog = console.log;
const origWarn = console.warn;

console.log = function (...args) {
  if (typeof args[0] === 'string' && NOISY.test(args[0])) return;
  return origLog.apply(console, args);
};

console.warn = function (...args) {
  if (typeof args[0] === 'string' && NOISY.test(args[0])) return;
  return origWarn.apply(console, args);
};
