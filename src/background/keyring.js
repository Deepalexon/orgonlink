/**
 * KeyringController — управление ключами OrgonLink.
 *
 * Реализация БЕЗ orgonweb (orgonweb тянет Google Closure Protobuf,
 * который несовместим с Chrome Extension Service Worker).
 *
 * Используем чистые библиотеки:
 *   @noble/curves    — secp256k1 подпись
 *   @noble/hashes    — keccak256, sha256
 *   @scure/bip32     — HD деривация
 *   @scure/bip39     — мнемоника BIP39
 *   bs58check        — base58check кодирование
 *
 * Подтверждённые параметры Orgon:
 *   ADDRESS_PREFIX  = 0x73  (адреса начинаются с 'o')
 *   DERIVATION_PATH = m/44'/195'/0'/0/{index}  (несколько аккаунтов из одной seed-фразы)
 *   signMessageV2   = "\x19TRON Signed Message:\n" + len + msg (TIP-191)
 *   signTransaction = secp256k1.sign(txID, privKey, {lowS:true})
 *                     recovery byte = v + 27 (как у Tron)
 */

'use strict';

import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { mnemonicToSeed, generateMnemonic, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { HDKey } from '@scure/bip32';
import bs58checkPkg from 'bs58check';

const bs58check = bs58checkPkg.default || bs58checkPkg;

const ADDRESS_PREFIX  = 0x73;
const SIGN_MSG_PREFIX = '\x19TRON Signed Message:\n';
const PBKDF2_ITERATIONS = 600_000;
const derivationPath = index => `m/44'/195'/0'/0/${index}`;
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : 'acc_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8));

/**
 * Несколько аккаунтов в одном vault (версия 2):
 *   { version: 2, mnemonic, seeds: [{ id, mnemonic }], accounts: [{ id, name, type, seedId, hdIndex, privateKey, address }] }
 *   type 'hd'  — из seed-фразы: seedId 'primary' (основная) или id дополнительной, hdIndex — индекс деривации;
 *   type 'key' — импорт по приватному ключу.
 * Vault версии 1 ({ mnemonic, privateKey }) переводится в версию 2 при первой разблокировке.
 *
 * chrome.storage.local:
 *   orgonlink_vault   — зашифрованный vault
 *   orgonlink_active  — id активного аккаунта
 *   orgonlink_watch   — base58-адреса всех аккаунтов (для уведомлений о входящих, без ключей)
 */
export class KeyringController {
  constructor() {
    this._unlocked = false;
    this._password = null;          // нужен, чтобы пересохранять vault при изменении списка аккаунтов
    this._mnemonic = null;          // основная seed-фраза
    this._seeds = [];               // дополнительные seed-фразы
    this._accounts = [];            // без приватных ключей
    this._keys = new Map();         // id → Uint8Array приватного ключа (только в памяти)
    this._activeId = null;
    this._privateKeyBytes = null;   // ключ активного аккаунта
  }

  // ─── Создание / Импорт ────────────────────────────────────────────────

  async createFromMnemonic(mnemonic, password) {
    const clean = mnemonic.trim();
    if (!validateMnemonic(clean, wordlist)) throw new Error('Неверная seed-фраза (BIP39 validation failed)');
    this._password = password;
    this._mnemonic = clean;
    this._seeds = [];
    this._accounts = [];
    this._keys = new Map();
    const key = await this._deriveKey('primary', 0);
    const acc = { id: newId(), name: 'Аккаунт 1', type: 'hd', seedId: 'primary', hdIndex: 0, address: privKeyToAddress(key) };
    this._accounts.push(acc);
    this._keys.set(acc.id, key);
    this._setActive(acc.id);
    this._unlocked = true;
    await this._persist();
    await this._persistActive();
    return acc.address;
  }

  async importPrivateKey(privateKeyHex, password) {
    const key = parsePrivateKey(privateKeyHex);
    this._password = password;
    this._mnemonic = null;
    this._seeds = [];
    this._accounts = [];
    this._keys = new Map();
    const acc = { id: newId(), name: 'Аккаунт 1', type: 'key', seedId: null, hdIndex: null, address: privKeyToAddress(key) };
    this._accounts.push(acc);
    this._keys.set(acc.id, key);
    this._setActive(acc.id);
    this._unlocked = true;
    await this._persist();
    await this._persistActive();
    return acc.address;
  }

  // ─── Аккаунты ─────────────────────────────────────────────────────────

  /** Следующий HD-аккаунт из seed-фразы активного аккаунта (или основной). */
  async addAccount(name) {
    this._assertUnlocked();
    const active = this._byId(this._activeId);
    const seedId = active && active.type === 'hd' ? active.seedId : 'primary';
    if (!this._seedMnemonic(seedId)) throw new Error('Для этого аккаунта нет seed-фразы — добавьте независимый кошелёк');
    const used = this._accounts.filter(a => a.type === 'hd' && a.seedId === seedId).map(a => a.hdIndex);
    let index = 0;
    while (used.includes(index)) index++;
    const key = await this._deriveKey(seedId, index);
    const address = privKeyToAddress(key);
    if (this._accounts.some(a => a.address.base58 === address.base58)) throw new Error('Такой аккаунт уже существует');
    const acc = { id: newId(), name: name?.trim() || this._nextName('Аккаунт'), type: 'hd', seedId, hdIndex: index, address };
    this._accounts.push(acc);
    this._keys.set(acc.id, key);
    await this._persist();
    return this._pub(acc);
  }

  async importAccountKey(privateKeyHex, name) {
    this._assertUnlocked();
    const key = parsePrivateKey(privateKeyHex);
    const address = privKeyToAddress(key);
    if (this._accounts.some(a => a.address.base58 === address.base58)) throw new Error('Этот аккаунт уже добавлен');
    const acc = { id: newId(), name: name?.trim() || this._nextName('Импорт'), type: 'key', seedId: null, hdIndex: null, address };
    this._accounts.push(acc);
    this._keys.set(acc.id, key);
    await this._persist();
    return this._pub(acc);
  }

  /** Независимый кошелёк: новая seed-фраза, её первый аккаунт. */
  async importAccountSeed(mnemonic, name) {
    this._assertUnlocked();
    const clean = mnemonic.trim();
    if (!validateMnemonic(clean, wordlist)) throw new Error('Неверная seed-фраза (BIP39 validation failed)');
    if (clean === this._mnemonic || this._seeds.some(s => s.mnemonic === clean)) throw new Error('Эта seed-фраза уже добавлена');
    const seedId = newId();
    this._seeds.push({ id: seedId, mnemonic: clean });
    const key = await this._deriveKey(seedId, 0);
    const address = privKeyToAddress(key);
    if (this._accounts.some(a => a.address.base58 === address.base58)) {
      this._seeds = this._seeds.filter(s => s.id !== seedId);
      throw new Error('Аккаунт из этой seed-фразы уже существует');
    }
    const acc = { id: newId(), name: name?.trim() || this._nextName('Кошелёк'), type: 'hd', seedId, hdIndex: 0, address };
    this._accounts.push(acc);
    this._keys.set(acc.id, key);
    await this._persist();
    return this._pub(acc);
  }

  async setActiveAccount(id) {
    this._assertUnlocked();
    const acc = this._byId(id);
    if (!acc) throw new Error('Аккаунт не найден');
    this._setActive(id);
    await this._persistActive();
    return acc.address;
  }

  async renameAccount(id, name) {
    this._assertUnlocked();
    const acc = this._byId(id);
    if (!acc) throw new Error('Аккаунт не найден');
    acc.name = (name || '').trim() || acc.name;
    await this._persist();
    return this._pub(acc);
  }

  async removeAccount(id) {
    this._assertUnlocked();
    if (this._accounts.length <= 1) throw new Error('Нельзя удалить единственный аккаунт');
    const idx = this._accounts.findIndex(a => a.id === id);
    if (idx < 0) throw new Error('Аккаунт не найден');
    const acc = this._accounts[idx];
    this._accounts.splice(idx, 1);
    this._keys.delete(id);
    // дополнительная seed-фраза удаляется вместе с последним её аккаунтом
    if (acc.type === 'hd' && acc.seedId && acc.seedId !== 'primary' && !this._accounts.some(a => a.seedId === acc.seedId)) {
      this._seeds = this._seeds.filter(s => s.id !== acc.seedId);
    }
    if (this._activeId === id) {
      this._setActive(this._accounts[0].id);
      await this._persistActive();
    }
    await this._persist();
    const active = this._byId(this._activeId);
    return { activeId: this._activeId, activeAddress: active.address, accounts: this.listAccounts() };
  }

  listAccounts() {
    return this._accounts.map(a => ({ ...this._pub(a), active: a.id === this._activeId }));
  }

  getActiveAddress() {
    const acc = this._byId(this._activeId);
    return acc ? acc.address : null;
  }

  // ─── Блокировка ───────────────────────────────────────────────────────

  async unlock(password) {
    const vault = await this._loadVault();
    if (!vault) throw new Error('Кошелёк не найден. Создайте новый.');
    const data = await this._decrypt(vault, password);
    this._password = password;
    const isV2 = data.version >= 2 && Array.isArray(data.accounts);
    const v2 = isV2 ? data : migrateVaultV1(data);
    this._mnemonic = v2.mnemonic ?? null;
    this._seeds = Array.isArray(v2.seeds) ? v2.seeds : [];
    this._accounts = v2.accounts.map(a => ({
      id: a.id, name: a.name, type: a.type, seedId: a.seedId ?? null, hdIndex: a.hdIndex ?? null, address: a.address,
    }));
    this._keys = new Map();
    for (const a of v2.accounts) this._keys.set(a.id, hexToBytes(a.privateKey));
    const saved = await this._loadActivePtr();
    this._setActive(saved && this._byId(saved) ? saved : this._accounts[0].id);
    this._unlocked = true;
    if (!isV2) {
      await this._persist();
      await this._persistActive();
    }
    await this._persistWatch();
    return this.getActiveAddress();
  }

  async lock() {
    for (const key of this._keys.values()) {
      try { key.fill(0); } catch {}
    }
    if (this._privateKeyBytes) {
      try { this._privateKeyBytes.fill(0); } catch {}
    }
    this._keys = new Map();
    this._privateKeyBytes = null;
    this._mnemonic = null;
    this._seeds = [];
    this._accounts = [];
    this._activeId = null;
    this._password = null;
    this._unlocked = false;
  }

  async hasVault() {
    return !!(await this._loadVault());
  }

  // ─── Экспорт (с проверкой пароля) ─────────────────────────────────────

  async exportPrivateKey(password, accountId) {
    await this._decrypt(await this._loadVault(), password);
    const key = this._keys.get(accountId || this._activeId);
    if (!key) throw new Error('Аккаунт заблокирован или не найден');
    return bytesToHex(key);
  }

  async exportMnemonic(password, accountId) {
    await this._decrypt(await this._loadVault(), password);
    const acc = this._byId(accountId || this._activeId);
    if (!acc) throw new Error('Аккаунт не найден');
    if (acc.type !== 'hd') throw new Error('Seed-фраза недоступна (аккаунт импортирован по приватному ключу)');
    const mnemonic = this._seedMnemonic(acc.seedId);
    if (!mnemonic) throw new Error('Seed-фраза недоступна');
    return mnemonic;
  }

  // ─── Подпись транзакции ───────────────────────────────────────────────

  /**
   * Подписывает Tron/Orgon транзакцию ключом активного аккаунта.
   * txID — hex-строка, 32 байта. Возвращает транзакцию с полем signature[].
   * Формат подписи: r(32) + s(32) + v(1), v = recovery + 27.
   */
  async signTransaction(_address, transaction) {
    if (!this._privateKeyBytes) throw new Error('Кошелёк заблокирован');
    const txIdHex = transaction.txID;
    if (!txIdHex || !/^[0-9a-fA-F]{64}$/.test(txIdHex)) throw new Error('Неверный txID: ' + txIdHex);
    const sig = secp256k1.sign(hexToBytes(txIdHex), this._privateKeyBytes, { lowS: true });
    const v = sig.recovery + 27;
    return { ...transaction, signature: [bytesToHex(sig.toCompactRawBytes()) + v.toString(16).padStart(2, '0')] };
  }

  // ─── signMessageV2 (TIP-191) ──────────────────────────────────────────

  async signMessageV2(_address, message) {
    if (!this._privateKeyBytes) throw new Error('Кошелёк заблокирован');
    const msgStr = typeof message === 'string' ? message : bytesToHex(message);
    const msgHash = keccak_256(new TextEncoder().encode(SIGN_MSG_PREFIX + msgStr.length + msgStr));
    const sig = secp256k1.sign(msgHash, this._privateKeyBytes, { lowS: true });
    const v = sig.recovery + 27;
    return '0x' + bytesToHex(sig.toCompactRawBytes()) + v.toString(16).padStart(2, '0');
  }

  /** Восстанавливает адрес из подписи сообщения. */
  async verifyMessageV2(message, signatureHex) {
    const msgStr = typeof message === 'string' ? message : bytesToHex(message);
    const msgHash = keccak_256(new TextEncoder().encode(SIGN_MSG_PREFIX + msgStr.length + msgStr));
    const sigHex = signatureHex.replace(/^0x/, '');
    const v = parseInt(sigHex.slice(128, 130), 16);
    const sig = secp256k1.Signature.fromCompact(hexToBytes(sigHex.slice(0, 128))).addRecoveryBit(v >= 27 ? v - 27 : v);
    return pubKeyToAddress(sig.recoverPublicKey(msgHash).toRawBytes(false));
  }

  static generateMnemonic() {
    return generateMnemonic(wordlist, 128); // 12 слов
  }

  // ─── Внутреннее ───────────────────────────────────────────────────────

  _assertUnlocked() {
    if (!this._unlocked || !this._password) throw new Error('Кошелёк заблокирован');
  }

  _byId(id) {
    return this._accounts.find(a => a.id === id) || null;
  }

  _setActive(id) {
    this._activeId = id;
    this._privateKeyBytes = this._keys.get(id) || null;
  }

  _seedMnemonic(seedId) {
    if (!seedId) return null;
    if (seedId === 'primary') return this._mnemonic;
    const seed = this._seeds.find(s => s.id === seedId);
    return seed ? seed.mnemonic : null;
  }

  async _deriveKey(seedId, index) {
    const mnemonic = this._seedMnemonic(seedId);
    if (!mnemonic) throw new Error('Seed недоступен для деривации');
    const seed = await mnemonicToSeed(mnemonic);
    return HDKey.fromMasterSeed(seed).derive(derivationPath(index)).privateKey;
  }

  _nextName(prefix) {
    return `${prefix} ${this._accounts.length + 1}`;
  }

  /** Публичные данные аккаунта (без ключей). */
  _pub(acc) {
    return { id: acc.id, name: acc.name, type: acc.type, seedId: acc.seedId ?? null, hasSeed: acc.type === 'hd', address: acc.address };
  }

  async _persist() {
    if (!this._password) throw new Error('Кошелёк заблокирован');
    const accounts = this._accounts.map(a => ({
      id: a.id, name: a.name, type: a.type, seedId: a.seedId ?? null, hdIndex: a.hdIndex ?? null,
      privateKey: bytesToHex(this._keys.get(a.id)), address: a.address,
    }));
    await this._saveEncrypted({ version: 2, mnemonic: this._mnemonic, seeds: this._seeds, accounts }, this._password);
    await this._persistWatch();
  }

  async _persistWatch() {
    const addresses = this._accounts.map(a => a.address?.base58).filter(Boolean);
    await chrome.storage.local.set({ orgonlink_watch: addresses });
  }

  async _persistActive() {
    await chrome.storage.local.set({ orgonlink_active: this._activeId });
  }

  async _loadActivePtr() {
    return (await chrome.storage.local.get('orgonlink_active')).orgonlink_active ?? null;
  }

  // ─── Шифрование vault (AES-256-GCM + PBKDF2) ─────────────────────────

  async _saveEncrypted(data, password) {
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const iv   = crypto.getRandomValues(new Uint8Array(12));
    const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
    const aesKey = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
      keyMaterial, { name: 'AES-GCM', length: 256 }, false, ['encrypt']
    );
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, new TextEncoder().encode(JSON.stringify(data)));
    await chrome.storage.local.set({
      orgonlink_vault: { encrypted: bytesToHex(new Uint8Array(encrypted)), salt: bytesToHex(salt), iv: bytesToHex(iv), version: 2 },
    });
  }

  async _loadVault() {
    return (await chrome.storage.local.get('orgonlink_vault')).orgonlink_vault ?? null;
  }

  async _decrypt(vault, password) {
    const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
    const aesKey = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: hexToBytes(vault.salt), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
      keyMaterial, { name: 'AES-GCM', length: 256 }, false, ['decrypt']
    );
    let decrypted;
    try {
      decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: hexToBytes(vault.iv) }, aesKey, hexToBytes(vault.encrypted));
    } catch {
      throw new Error('Неверный пароль');
    }
    return JSON.parse(new TextDecoder().decode(decrypted));
  }
}

/** Vault версии 1 ({ mnemonic, privateKey }) → версия 2 с одним аккаунтом. */
function migrateVaultV1(data) {
  const key = hexToBytes(data.privateKey);
  const base = { id: newId(), name: 'Аккаунт 1', privateKey: data.privateKey, address: privKeyToAddress(key) };
  const acc = data.mnemonic
    ? { ...base, type: 'hd', seedId: 'primary', hdIndex: 0 }
    : { ...base, type: 'key', seedId: null, hdIndex: null };
  return { version: 2, mnemonic: data.mnemonic ?? null, seeds: [], accounts: [acc] };
}

function parsePrivateKey(privateKeyHex) {
  const clean = (privateKeyHex || '').trim().replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) throw new Error('Неверный формат приватного ключа (ожидается 64 hex символа)');
  return hexToBytes(clean);
}

// ─── Адресный алгоритм Orgon/Tron ─────────────────────────────────────

/**
 * privKey (Uint8Array 32) → { base58, hex }
 * Алгоритм: secp256k1 uncompressed pubkey → keccak256 → last 20 bytes → prefix 0x73 → base58check
 */
function privKeyToAddress(privKeyBytes) {
  const pubKey = secp256k1.getPublicKey(privKeyBytes, false); // 65 bytes, uncompressed
  return pubKeyToAddress(pubKey);
}

function pubKeyToAddress(pubKeyUncompressed) {
  // pubkey без первого байта (0x04)
  const body = pubKeyUncompressed.length === 65 ? pubKeyUncompressed.slice(1) : pubKeyUncompressed;
  const keccakHash = keccak_256(body);              // 32 bytes
  const addressBody = keccakHash.slice(-20);         // last 20 bytes
  const prefixed = new Uint8Array([ADDRESS_PREFIX, ...addressBody]); // 21 bytes
  const base58 = bs58check.encode(prefixed);
  const hex = ADDRESS_PREFIX.toString(16).padStart(2, '0') + bytesToHex(addressBody);
  return { base58, hex };
}

// ─── Утилиты ──────────────────────────────────────────────────────────────

function hexToBytes(hex) {
  const clean = (hex || '').replace(/^0x/, '');
  if (clean.length % 2 !== 0) throw new Error('Invalid hex: ' + clean.slice(0, 20));
  return new Uint8Array(clean.match(/.{1,2}/g).map(b => parseInt(b, 16)));
}

function bytesToHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Конвертировать hex адрес (73xxxx...) в base58 (oXxx...)
 * Использует тот же bs58check что и _addressFromPrivKey
 */
/**
 * Конвертировать base58 адрес (oXxx...) в hex без префикса (40 chars)
 */
export function base58ToCleanHex(b58addr) {
  if (!b58addr) return null;
  // Если уже hex — убираем префикс и возвращаем
  if (/^[0-9a-fA-F]{42}$/.test(b58addr)) return b58addr.slice(2); // 73xxxx → xxxx
  if (/^[0-9a-fA-F]{40}$/.test(b58addr)) return b58addr;
  try {
    // bs58check.decode возвращает Uint8Array: [prefix_byte, ...20_bytes]
    const decoded = bs58check.decode(b58addr);
    // decoded[0] = 0x73 (Orgon prefix), decoded[1..20] = address bytes
    const addrBytes = decoded.slice(1); // убираем префикс
    return Array.from(addrBytes).map(b => b.toString(16).padStart(2, '0')).join('');
  } catch (e) {
    console.warn('[base58ToCleanHex] failed:', e.message);
    return null;
  }
}

export function hexToBase58(hexAddr) {
  if (!hexAddr) return hexAddr;
  // Уже base58 если начинается с 'o' (Orgon) или не является hex строкой
  if (!/^[0-9a-fA-F]{40,42}$/.test(hexAddr.replace(/^0x/, ''))) return hexAddr;
  const clean = hexAddr.replace(/^0x/, '');
  const bytes = new Uint8Array(clean.match(/.{1,2}/g).map(b => parseInt(b, 16)));
  return bs58check.encode(bytes);
}
