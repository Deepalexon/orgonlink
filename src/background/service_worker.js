/**
 * service_worker.js — Background Service Worker (MV3)
 *
 * Центральный обработчик всей логики кошелька: аккаунты, подпись, переводы, стейкинг,
 * делегирование, голосование, мультиподпись, запросы dApp, уведомления.
 */

'use strict';

import './log_filter.js';
import { KeyringController, hexToBase58, base58ToCleanHex } from './keyring.js';
import { OrgonRPC } from './rpc.js';
import { PermissionController } from './permissions.js';
import { TxQueue } from './tx_queue.js';
import { encodeAbiParams } from './abi.js';
import { memoExtraData, setTxExpiration, setTxFeeLimit, setTxPermissionId } from './tx_patch.js';
import { startPriceRefresh } from './prices.js';
import { NETWORKS } from '../shared/constants.js';

// ─── Глобальное состояние ─────────────────────────────────────────────────

const state = {
  isUnlocked: false,
  selectedAddress: null,  // { base58, hex }
  network: { ...NETWORKS.mainnet },
};

const keyring = new KeyringController();
const rpc = new OrgonRPC(
  state.network.fullNode,
  state.network.solidityNode,
  null,                        // apiKey (опционально)
  state.network.apiGate        // gate: история транзакций, отправка
);
rpc.getOwnerHint = () => state.selectedAddress?.base58;
const permissions = new PermissionController();
const txQueue = new TxQueue();

/** Минимальный лимит комиссии для вызова контракта: 15 000 ORGON (в SUN). */
const MIN_CONTRACT_FEE_LIMIT = 15_000_000_000;

function requireUnlocked() {
  if (!state.isUnlocked) throw providerError(4100, 'Wallet locked');
}

/** Подписать транзакцию активным аккаунтом и отправить. */
async function signAndBroadcast(tx) {
  const signed = await keyring.signTransaction(state.selectedAddress.hex, tx);
  return rpc.broadcastTransaction(signed);
}

/** Адреса ключей в разрешениях аккаунта — в base58. */
function permissionWithBase58(perm) {
  if (!perm) return perm;
  return {
    ...perm,
    keys: (perm.keys || []).map(k => ({
      address: k.address && typeof k.address === 'string'
        ? (k.address.startsWith('o') ? k.address : hexToBase58(k.address) || k.address)
        : k.address,
      weight: k.weight,
    })),
  };
}

const isMultisigOwner = owner => !!owner && ((owner.threshold ?? 1) > 1 || (owner.keys?.length ?? 1) > 1);

// ─── Маршрутизатор запросов ───────────────────────────────────────────────

const handlers = {

  async getState() {
    return {
      isUnlocked: state.isUnlocked,
      selectedAddress: state.selectedAddress,
      network: state.network,
      version: chrome.runtime.getManifest().version,
    };
  },

  async requestAccess({ origin }) {
    if (!state.isUnlocked) {
      await openPopup('unlock');
      throw providerError(4001, 'User must unlock wallet first');
    }
    const existing = await permissions.getPermission(origin);
    if (existing?.connected) return state.selectedAddress;

    const decision = await openApprovalPopup('connect', { origin });
    if (!decision?.approved) throw providerError(4001, 'User rejected connection');

    await permissions.grantPermission(origin, state.selectedAddress.base58);
    return state.selectedAddress;
  },

  async getCurrentAddress({ origin } = {}) {
    if (!state.isUnlocked) return null;
    if (origin) {
      const perm = await permissions.getPermission(origin);
      if (!perm?.connected) return null;
    }
    return state.selectedAddress;
  },

  /**
   * Список сайтов, которым выдан доступ (для вкладки DAPPS в popup).
   * Возвращает массив { origin, address, grantedAt }, новые сверху.
   * Примечание: параметр target не используется — origin в роутере
   * перетирается origin'ом самого popup, поэтому ревок идёт по полю site.
   */
  async ['dapp.listConnections']() {
    const all = await permissions.getAllPermissions();
    return Object.entries(all)
      .filter(([, p]) => p && p.connected)
      .map(([origin, p]) => ({ origin, address: p.address ?? null, grantedAt: p.grantedAt ?? null }))
      .sort((a, b) => (b.grantedAt ?? 0) - (a.grantedAt ?? 0));
  },

  /** Отозвать доступ у сайта. Цель передаётся как site (не origin — см. выше). */
  async ['dapp.revokeConnection']({ site }) {
    if (!site) throw new Error('site required');
    await permissions.revokePermission(site);
    return { ok: true };
  },

  /** Подпись транзакции dApp: окно подтверждения, при желании пользователь меняет лимит комиссии. */
  async signTransaction({ transaction, origin }) {
    requireUnlocked();
    const txId = await txQueue.add(transaction);
    const decision = await openApprovalPopup('transaction', {
      txId,
      transaction,
      from: state.selectedAddress.base58,
      origin,
    });
    if (!decision?.approved) {
      txQueue.reject(txId);
      throw providerError(4001, 'User rejected transaction');
    }
    if (decision.feeLimit != null) await setTxFeeLimit(transaction, decision.feeLimit);
    const signed = await keyring.signTransaction(state.selectedAddress.hex, transaction);
    txQueue.resolve(txId, signed);
    return signed;
  },

  async signTransactionWithKey({ transaction, privateKey }) {
    return keyring.signTransactionWithKey(transaction, privateKey);
  },

  async broadcastTransaction({ transaction }) {
    return rpc.broadcastTransaction(transaction);
  },

  async signMessageV2({ message }) {
    requireUnlocked();
    return keyring.signMessageV2(state.selectedAddress.hex, message);
  },

  async verifyMessageV2({ message, signature }) {
    return keyring.verifyMessageV2(message, signature);
  },

  async verifyMessage({ message, signature, address }) {
    return keyring.verifyMessage(message, signature, address);
  },

  async rpcCall({ method, params, node }) {
    return rpc.call(method, params, node);
  },

  // ─── trx: чтение ──────────────────────────────────────────────────────

  async ['trx.getBalance']({ address }) {
    return rpc.getBalance(address);
  },

  async ['trx.getAccountFull']({ address }) {
    const addr = address ?? state.selectedAddress?.base58;
    const data = await rpc.getAccount(addr);
    console.log('[AccountFull] keys:', Object.keys(data ?? {}).join(', '));
    console.log('[AccountFull] trc20:', JSON.stringify(data?.trc20 ?? []));
    console.log('[AccountFull] assetV2:', JSON.stringify(data?.assetV2 ?? []));
    console.log('[AccountFull] balance:', data?.balance);
    return data;
  },

  async ['trx.getTransactions']({ address, limit = 20 }) {
    // gate принимает только base58
    const base58 = state.selectedAddress?.base58 ?? address;
    const hex = state.selectedAddress?.hex ?? null;
    return rpc.getTransactions(base58, hex, limit);
  },

  async ['trx.getAccountResource']({ address }) {
    return rpc.getAccountResource(address ?? state.selectedAddress?.base58);
  },

  // ─── Стейкинг ─────────────────────────────────────────────────────────

  async ['wallet.freezeBalanceV2']({ amount, resource }) {
    requireUnlocked();
    const tx = await rpc.freezeBalanceV2(state.selectedAddress?.base58, amount, resource);
    if (!tx?.txID) throw new Error(tx?.Error ?? 'Ошибка создания транзакции freeze');
    return signAndBroadcast(tx);
  },

  async ['wallet.unfreezeBalanceV2']({ amount, resource }) {
    requireUnlocked();
    const tx = await rpc.unfreezeBalanceV2(state.selectedAddress?.base58, amount, resource);
    if (!tx?.txID) throw new Error(tx?.Error ?? 'Ошибка создания транзакции unfreeze');
    return signAndBroadcast(tx);
  },

  async ['wallet.withdrawExpireUnfreeze']() {
    requireUnlocked();
    const tx = await rpc.withdrawExpireUnfreeze(state.selectedAddress?.base58);
    if (!tx?.txID) throw new Error(tx?.Error ?? 'Нет средств для вывода');
    return signAndBroadcast(tx);
  },

  // ─── Делегирование ресурсов ───────────────────────────────────────────

  async ['wallet.delegateResource']({ receiver, amount, resource, lock = false, lockPeriod }) {
    requireUnlocked();
    const owner = state.selectedAddress?.base58;
    if (!receiver) throw new Error('Не указан адрес получателя');
    if (receiver === owner) throw new Error('Нельзя делегировать самому себе');
    const tx = await rpc.delegateResource(owner, receiver, amount, resource, lock, lockPeriod);
    if (!tx?.txID) throw new Error(tx?.result?.message ?? tx?.Error ?? 'Ошибка создания транзакции делегирования');
    return signAndBroadcast(tx);
  },

  async ['wallet.undelegateResource']({ receiver, amount, resource }) {
    requireUnlocked();
    const owner = state.selectedAddress?.base58;
    if (!receiver) throw new Error('Не указан адрес получателя');
    const tx = await rpc.unDelegateResource(owner, receiver, amount, resource);
    if (!tx?.txID) throw new Error(tx?.result?.message ?? tx?.Error ?? 'Ошибка создания транзакции отзыва');
    return signAndBroadcast(tx);
  },

  async ['wallet.getCanDelegatedMaxSize']({ resource }) {
    const res = await rpc.getCanDelegatedMaxSize(state.selectedAddress?.base58, resource === 'ENERGY' ? 1 : 0);
    return { max_size: res?.max_size ?? 0 };
  },

  async ['wallet.getDelegations']({ to } = {}) {
    const from = state.selectedAddress?.base58;
    if (to) {
      const res = await rpc.getDelegatedResourceV2(from, to);
      return (res?.delegatedResource ?? []).map(d => ({ ...d, to }));
    }
    const index = await rpc.getDelegatedResourceAccountIndexV2(from);
    const receivers = (index?.toAccounts ?? []).map(a => (/^(41|73)/.test(a) ? hexToBase58(a) : a));
    const out = [];
    for (const receiver of receivers) {
      const res = await rpc.getDelegatedResourceV2(from, receiver);
      (res?.delegatedResource ?? []).forEach(d => out.push({ ...d, to: receiver }));
    }
    return out;
  },

  // ─── Права аккаунта и мультиподпись ───────────────────────────────────

  async ['wallet.getAccountPermissions']() {
    const address = state.selectedAddress?.base58;
    if (!address) throw new Error('Нет активного аккаунта');
    const acc = await rpc.getAccount(address);
    const owner = permissionWithBase58(acc?.owner_permission || null);
    return {
      address,
      owner,
      actives: (acc?.active_permission || []).map(permissionWithBase58),
      witness: permissionWithBase58(acc?.witness_permission || null),
      isMultisig: isMultisigOwner(owner),
    };
  },

  /** Права любого адреса (для dApp: wallet_getPermissions). */
  async ['wallet.getPermissionsOf']({ address }) {
    if (!address) throw new Error('Не указан адрес');
    const acc = await rpc.call('wallet/getaccount', { address, visible: true }, 'gate');
    const owner = permissionWithBase58(acc?.owner_permission || null);
    return {
      address,
      owner,
      actives: (acc?.active_permission || []).map(permissionWithBase58),
      isMultisig: isMultisigOwner(owner),
    };
  },

  /** Сделать аккаунт мультиподписным: owner и active с одним набором подписантов. */
  async ['wallet.updateAccountPermissions']({ threshold, activeThreshold, signers, operationIds } = {}) {
    requireUnlocked();
    const me = state.selectedAddress?.base58;
    if (!me) throw new Error('Нет активного аккаунта');
    if (!Array.isArray(signers) || signers.length < 1) throw new Error('Нужен хотя бы один подписант');
    const keys = signers.map(s => ({ address: String(s.address || '').trim(), weight: Number(s.weight) || 0 }));
    const seen = new Set();
    for (const k of keys) {
      if (!k.address.startsWith('o') || k.address.length < 30) throw new Error('Неверный адрес подписанта: ' + k.address);
      if (k.weight < 1) throw new Error('Вес каждого ключа должен быть ≥ 1');
      if (seen.has(k.address)) throw new Error('Повторяющийся адрес подписанта: ' + k.address);
      seen.add(k.address);
    }
    if (!keys.some(k => k.address === me)) throw new Error('Ваш собственный адрес обязан быть среди подписантов (иначе потеряете доступ)');
    const totalWeight = keys.reduce((sum, k) => sum + k.weight, 0);
    const ownerThreshold = Number(threshold) || 0;
    const activeThr = Number(activeThreshold) || ownerThreshold;
    if (ownerThreshold < 1 || ownerThreshold > totalWeight) throw new Error(`Порог owner (${ownerThreshold}) должен быть от 1 до суммы весов (${totalWeight})`);
    if (activeThr < 1 || activeThr > totalWeight) throw new Error(`Порог active (${activeThr}) должен быть от 1 до суммы весов (${totalWeight})`);
    const acc = await rpc.getAccount(me);
    if (isMultisigOwner(acc?.owner_permission)) throw new Error('Аккаунт уже мультиподписной — изменение прав требует мультиподписи');
    const owner = { type: 0, permission_name: 'owner', threshold: ownerThreshold, keys };
    const actives = [{
      type: 2,
      id: 2,
      permission_name: 'active',
      threshold: activeThr,
      operations: operationsBitmap(Array.isArray(operationIds) && operationIds.length ? operationIds : [1]),
      keys,
    }];
    const tx = await rpc.accountPermissionUpdate(me, owner, actives);
    if (!tx?.txID) throw new Error(tx?.result?.message ?? tx?.Error ?? 'Ошибка создания транзакции изменения прав');
    return signAndBroadcast(tx);
  },

  /** Перевод ORGON с мультиподписного аккаунта: транзакция публикуется в обозревателе на сбор подписей. */
  async ['wallet.multisigCreateTransfer']({ to, amount, memo, expirationMinutes } = {}) {
    requireUnlocked();
    const from = state.selectedAddress?.base58;
    if (!to) throw new Error('Нет адреса получателя');
    if (to === from) throw new Error('Нельзя отправить самому себе');
    const body = { owner_address: from, to_address: to, amount, visible: true };
    const extra = memoExtraData(memo);
    if (extra) body.extra_data = extra;
    const tx = await rpc.call('wallet/createtransaction', body);
    if (!tx?.txID) throw new Error('Ошибка создания транзакции: ' + (tx?.Error ?? JSON.stringify(tx)));
    await setTxExpiration(tx, expirationMinutes);
    const created = await explorerPost('/api/transactions/multisig/create', { rawData: tx });
    return created?.data ?? created;
  },

  async ['wallet.multisigCreateTokenTransfer']({ contractAddress, to, amount, memo, feeLimit, expirationMinutes } = {}) {
    requireUnlocked();
    const from = state.selectedAddress?.base58;
    if (!contractAddress) throw new Error('Не указан токен');
    if (!to) throw new Error('Нет адреса получателя');
    const toHex = base58ToCleanHex(to);
    if (!toHex || toHex.length < 30) throw new Error('Неверный адрес получателя');
    const res = await rpc.transferORC20(contractAddress, from, toHex, amount, memo, feeLimit);
    const tx = res?.transaction ?? res;
    if (!tx?.txID) throw new Error(res?.result?.message ?? res?.Error ?? 'Ошибка создания транзакции токена');
    await setTxExpiration(tx, expirationMinutes);
    const created = await explorerPost('/api/transactions/multisig/create', { rawData: tx });
    return created?.data ?? created;
  },

  async ['wallet.multisigList']() {
    const address = state.selectedAddress?.base58;
    if (!address) throw new Error('Нет активного аккаунта');
    const res = await explorerPost('/api/transactions/multisig', { address });
    const list = Array.isArray(res) ? res : res?.data ?? [];
    return Array.isArray(list) ? list : [];
  },

  /** Подпись мультиподписной транзакции по её hash (txID). */
  async ['wallet.multisigSign']({ hash } = {}) {
    requireUnlocked();
    if (!hash || !/^[0-9a-fA-F]{64}$/.test(hash)) throw new Error('Неверный hash транзакции');
    const { signature } = await keyring.signTransaction(state.selectedAddress.hex, { txID: hash });
    return explorerPost(`/api/transactions/multisig/v2/${hash}`, { signature: signature[0] });
  },

  /**
   * Мультиподписной вызов контракта от dApp (contract().sendMultisig / wallet_multisigContractCall):
   * транзакция от ownerAddress с permissionId → окно подтверждения → публикация в обозревателе
   * → первая подпись текущим аккаунтом.
   */
  async ['contract.sendMultisig']({ address, functionSelector, parameters, options, ownerAddress, permissionId, expirationMinutes, origin }) {
    requireUnlocked();
    const owner = ownerAddress || state.selectedAddress?.base58;
    if (!owner) throw new Error('Не указан адрес владельца');
    if (!address || !functionSelector) throw new Error('Не указан контракт или метод');
    const pid = Number(permissionId) || 2;
    const built = await rpc.call('wallet/triggersmartcontract', {
      owner_address: owner,
      contract_address: address,
      function_selector: functionSelector,
      parameter: encodeAbiParams(parameters),
      fee_limit: Math.max(Number(options?.feeLimit) || 0, MIN_CONTRACT_FEE_LIMIT),
      call_value: options?.callValue ?? 0,
      Permission_id: pid,
      visible: true,
    }, 'gate');
    const tx = built?.transaction;
    if (!tx || !tx.raw_data) throw new Error('Не удалось построить транзакцию: ' + JSON.stringify(built?.result ?? built).slice(0, 180));
    const decision = await openApprovalPopup('transaction', {
      transaction: tx,
      from: state.selectedAddress?.base58,
      owner,
      multisig: true,
      permissionId: pid,
      origin,
    });
    if (!decision?.approved) throw providerError(4001, 'User rejected transaction');
    if (decision.feeLimit != null) await setTxFeeLimit(tx, decision.feeLimit);
    await setTxPermissionId(tx, pid);
    await setTxExpiration(tx, expirationMinutes || 60);
    const created = await explorerPost('/api/transactions/multisig/create', { rawData: tx });
    const data = created?.data ?? created;
    const hash = data?.hash;
    if (hash) {
      try {
        const { signature } = await keyring.signTransaction(state.selectedAddress.hex, { txID: hash });
        await explorerPost('/api/transactions/multisig/v2/' + hash, { signature: signature[0] });
      } catch (_) {}
    }
    return { pending: true, hash, threshold: data?.threshold, requiredSignatures: data?.requiredSignatures, signed: !!hash };
  },

  // ─── Голосование ──────────────────────────────────────────────────────

  async ['wallet.listWitnesses']() {
    const list = await rpc.listWitnesses();
    return (list ?? []).map(w => ({ ...w, address: w.address ? hexToBase58(w.address) : w.address }));
  },

  /** Имена валидаторов с orgonscan.org: { base58: name }, кеш 10 минут. */
  async ['wallet.getWitnessNames']() {
    const KEY = 'orgonlink_witness_names';
    const TKEY = 'orgonlink_witness_names_ts';
    try {
      const c = await chrome.storage.local.get([KEY, TKEY]);
      if (c[KEY] && c[TKEY] && Date.now() - c[TKEY] < 600_000) return c[KEY];
    } catch (_) {}
    try {
      const r = await fetch('https://orgonscan.org/api/list/witnesses', { headers: { Accept: 'application/json' } });
      if (r.ok) {
        const j = await r.json();
        const arr = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : Array.isArray(j?.witnesses) ? j.witnesses : [];
        const map = {};
        for (const w of arr) {
          const name = ((w && w.name) || '').toString().trim();
          if (!name) continue;
          if (w.address58) map[w.address58] = name;
          if (w.address) {
            try { map[hexToBase58(w.address)] = name; } catch (_) {}
          }
        }
        if (Object.keys(map).length) {
          try { await chrome.storage.local.set({ [KEY]: map, [TKEY]: Date.now() }); } catch (_) {}
          return map;
        }
      }
    } catch (_) {}
    try {
      return (await chrome.storage.local.get(KEY))[KEY] || {};
    } catch (_) {
      return {};
    }
  },

  async ['wallet.getAccountVotes']({ address }) {
    const votes = await rpc.getAccountVotes(address ?? state.selectedAddress?.base58);
    return (votes ?? []).map(v => ({ ...v, vote_address: v.vote_address ? hexToBase58(v.vote_address) : v.vote_address }));
  },

  async ['wallet.getReward']({ address }) {
    return rpc.getReward(address ?? state.selectedAddress?.base58);
  },

  async ['wallet.voteWitness']({ votes }) {
    requireUnlocked();
    const tx = await rpc.voteWitness(state.selectedAddress?.base58, votes);
    if (!tx?.txID) throw new Error(tx?.Error ?? 'Ошибка создания транзакции голосования');
    return signAndBroadcast(tx);
  },

  async ['wallet.withdrawVotingRewards']() {
    requireUnlocked();
    const tx = await rpc.withdrawVotingRewards(state.selectedAddress?.base58);
    if (!tx?.txID) throw new Error(tx?.Error ?? 'Нет наград для вывода');
    return signAndBroadcast(tx);
  },

  // ─── oRC-20 ─────────────────────────────────────────────────────────────

  async ['trx.getORC20Balance']({ contractAddress, address }) {
    const addr = address ?? state.selectedAddress?.base58;
    const hex = (state.selectedAddress?.hex ?? '').replace(/^(73|41)/, '');
    console.log('[SW] getORC20Balance addr:', addr?.slice(0, 12), 'hex:', hex.slice(0, 12) + '...');
    const bal = await rpc.getORC20Balance(contractAddress, addr, hex);
    const result = bal?.toString() ?? '0';
    console.log('[SW] getORC20Balance result:', result);
    return result;
  },

  async ['orc20.getTokens']({ address }) {
    return rpc.getORC20Tokens(address ?? state.selectedAddress?.base58);
  },

  async ['orc20.getInfo']({ contractAddress }) {
    const info = await rpc.getORC20Info(contractAddress);
    const hex = base58ToCleanHex(contractAddress);
    return { ...info, contractHex: hex ? '73' + hex : null };
  },

  async ['orc20.transfer']({ contractAddress, to, amount, memo, feeLimit }) {
    requireUnlocked();
    const owner = state.selectedAddress?.base58;
    const ownerHex = state.selectedAddress?.hex;
    const toHex = base58ToCleanHex(to);
    console.log('[ORC20 transfer] to:', to.slice(0, 12), '→ hex:', toHex?.slice(0, 12) + '...');
    if (!toHex || toHex.length < 30) throw new Error('Неверный адрес получателя');
    console.log('[ORC20 transfer] contract:', contractAddress.slice(0, 12), 'owner:', owner.slice(0, 12), 'amount:', amount);
    const res = await rpc.transferORC20(contractAddress, owner, toHex, amount, memo, feeLimit);
    console.log('[ORC20 transfer] result:', JSON.stringify(res).slice(0, 150));
    if (!res?.transaction?.txID && !res?.txID) throw new Error(res?.result?.message ?? res?.Error ?? JSON.stringify(res).slice(0, 100));
    const signed = await keyring.signTransaction(ownerHex, res.transaction ?? res);
    return rpc.broadcastTransaction(signed);
  },

  async ['wallet.getCanWithdrawUnfreeze']() {
    return rpc.getCanWithdrawUnfreezeAmount(state.selectedAddress?.base58);
  },

  async ['trx.getAccount']({ address }) {
    const data = await rpc.getAccount(address);
    console.log('[Account] keys:', Object.keys(data ?? {}));
    console.log('[Account] trc20:', JSON.stringify(data?.trc20));
    console.log('[Account] assetV2:', JSON.stringify(data?.assetV2));
    console.log('[Account] balance:', data?.balance);
    return data;
  },

  async ['trx.getORC20Tokens']({ address }) {
    const data = await rpc.getAccount(address ?? state.selectedAddress?.base58);
    console.log('[ORC20] raw trc20:', JSON.stringify(data?.trc20));
    console.log('[ORC20] all keys:', Object.keys(data ?? {}));
    return { trc20: data?.trc20 ?? [], assetV2: data?.assetV2 ?? [], allKeys: Object.keys(data ?? {}) };
  },

  async ['trx.getTransaction']({ txid }) {
    return rpc.getTransactionById(txid);
  },

  async ['trx.getTransactionInfo']({ txid }) {
    return rpc.getTransactionInfo(txid);
  },

  async ['trx.getCurrentBlock']() {
    return rpc.getCurrentBlock();
  },

  async ['trx.getBlockByNumber']({ num }) {
    return rpc.getBlockByNumber(num);
  },

  // ─── Переводы ORGON ───────────────────────────────────────────────────

  async ['wallet.sendOrgon']({ to, amount, from, memo }) {
    requireUnlocked();
    const owner = from ?? state.selectedAddress?.base58;
    if (!owner) throw new Error('Нет адреса отправителя');
    if (!to) throw new Error('Нет адреса получателя');
    if (owner === to) throw new Error('Нельзя отправить самому себе');
    const body = { owner_address: owner, to_address: to, amount, visible: true };
    const extra = memoExtraData(memo);
    if (extra) body.extra_data = extra;
    const tx = await rpc.call('wallet/createtransaction', body);
    if (!tx || !tx.txID) throw new Error('Ошибка создания транзакции: ' + (tx?.Error ?? tx?.error ?? JSON.stringify(tx)));
    return await signAndBroadcast(tx);
  },

  // ─── transactionBuilder (TronWeb-совместимый, для dApp) ───────────────

  async ['transactionBuilder.sendTrx']({ to, amount, from }) {
    const owner = from ?? state.selectedAddress?.base58 ?? state.selectedAddress?.hex;
    return await rpc.call('wallet/createtransaction', { owner_address: owner, to_address: to, amount, visible: true });
  },

  async ['transactionBuilder.sendToken']({ to, amount, tokenId, from }) {
    const owner = from ?? state.selectedAddress?.base58 ?? state.selectedAddress?.hex;
    return rpc.call('wallet/transferasset', { owner_address: owner, to_address: to, asset_name: tokenId, amount, visible: true });
  },

  // parameters: готовая hex-строка или [{type, value}] — кодирование в rpc (abi.js)
  async ['transactionBuilder.triggerSmartContract']({ contractAddress, functionSelector, options, parameters, ownerAddress }) {
    return rpc.triggerSmartContract(ownerAddress ?? state.selectedAddress.base58, contractAddress, functionSelector, parameters, options);
  },

  async ['transactionBuilder.triggerConstantContract']({ contractAddress, functionSelector, options, parameters, ownerAddress }) {
    return rpc.triggerConstantContract(ownerAddress ?? state.selectedAddress?.hex ?? '01', contractAddress, functionSelector, parameters, options);
  },

  async ['transactionBuilder.estimateEnergy']({ contractAddress, functionSelector, options, parameters, ownerAddress }) {
    return rpc.estimateEnergy(ownerAddress ?? state.selectedAddress?.hex ?? '01', contractAddress, functionSelector, parameters, options);
  },

  async ['transactionBuilder.createSmartContract']({ options }) {
    return rpc.call('wallet/deploycontract', options);
  },

  // ─── contract подмодуль ───────────────────────────────────────────────

  async ['contract.call']({ address, functionSelector, parameters, options }) {
    return rpc.triggerConstantContract(state.selectedAddress?.hex ?? '01', address, functionSelector, parameters, options);
  },

  /** Write-вызов контракта: подпись через окно подтверждения и отправка. */
  async ['contract.send']({ address, functionSelector, parameters, options, origin }) {
    const built = await rpc.triggerSmartContract(state.selectedAddress.base58, address, functionSelector, parameters, options);
    const tx = built?.transaction;
    if (!tx || !tx.raw_data) throw new Error('Не удалось построить транзакцию: ' + JSON.stringify(built?.result ?? built).slice(0, 180));
    const signed = await handlers.signTransaction({ transaction: tx, origin });
    return rpc.broadcastTransaction(signed);
  },

  // ─── Внутренние методы (popup) ────────────────────────────────────────

  async ['__internal.unlock']({ password }) {
    const address = await keyring.unlock(password);
    state.isUnlocked = true;
    state.selectedAddress = address;
    broadcastEvent('unlocked', { state: await handlers.getState() });
    return true;
  },

  async ['__internal.lock']() {
    await keyring.lock();
    state.isUnlocked = false;
    state.selectedAddress = null;
    broadcastEvent('locked');
    return true;
  },

  async ['__internal.createWallet']({ mnemonic, password }) {
    const address = await keyring.createFromMnemonic(mnemonic, password);
    state.isUnlocked = true;
    state.selectedAddress = address;
    broadcastEvent('unlocked', { state: await handlers.getState() });
    return { address };
  },

  async ['__internal.importWallet']({ privateKey, password }) {
    const address = await keyring.importPrivateKey(privateKey, password);
    state.isUnlocked = true;
    state.selectedAddress = address;
    broadcastEvent('unlocked', { state: await handlers.getState() });
    return { address };
  },

  /** Ответ из окна подтверждения; feeLimit — лимит комиссии (SUN), если пользователь его изменил. */
  async ['__internal.approveRequest']({ requestId, approved, feeLimit }) {
    txQueue.setApproval(requestId, approved, feeLimit);
    return true;
  },

  async ['__internal.getPendingRequest']({ requestId }) {
    return txQueue.get(requestId);
  },

  async ['__internal.exportPrivateKey']({ password, accountId }) {
    if (!state.isUnlocked) throw new Error('Кошелёк заблокирован');
    return keyring.exportPrivateKey(password, accountId);
  },

  async ['__internal.exportMnemonic']({ password, accountId }) {
    if (!state.isUnlocked) throw new Error('Кошелёк заблокирован');
    return keyring.exportMnemonic(password, accountId);
  },

  // ─── Аккаунты ─────────────────────────────────────────────────────────

  async ['wallet.listAccounts']() {
    return state.isUnlocked ? keyring.listAccounts() : [];
  },

  async ['wallet.addAccount']({ name } = {}) {
    requireUnlocked();
    return keyring.addAccount(name);
  },

  async ['wallet.importAccountKey']({ privateKey, name } = {}) {
    requireUnlocked();
    return keyring.importAccountKey(privateKey, name);
  },

  async ['wallet.importAccountSeed']({ mnemonic, name } = {}) {
    requireUnlocked();
    return keyring.importAccountSeed(mnemonic, name);
  },

  /** Новый независимый кошелёк: новая seed-фраза (показывается пользователю один раз). */
  async ['wallet.createNewWallet']({ name } = {}) {
    requireUnlocked();
    const mnemonic = KeyringController.generateMnemonic();
    const account = await keyring.importAccountSeed(mnemonic, name);
    return { account, mnemonic };
  },

  async ['wallet.switchAccount']({ id } = {}) {
    requireUnlocked();
    const address = await keyring.setActiveAccount(id);
    state.selectedAddress = address;
    broadcastEvent('accountChanged', { address, state: await handlers.getState() });
    return address;
  },

  async ['wallet.renameAccount']({ id, name } = {}) {
    requireUnlocked();
    return keyring.renameAccount(id, name);
  },

  async ['wallet.removeAccount']({ id } = {}) {
    requireUnlocked();
    const res = await keyring.removeAccount(id);
    state.selectedAddress = res.activeAddress;
    broadcastEvent('accountChanged', { address: res.activeAddress, state: await handlers.getState() });
    return res;
  },

  async ['__internal.generateMnemonic']() {
    return KeyringController.generateMnemonic();
  },

  async ['__internal.getState']() {
    return handlers.getState();
  },

  async ['__internal.switchNetwork']({ network }) {
    if (!NETWORKS[network]) throw providerError(4200, `Unknown network: ${network}`);
    Object.assign(state.network, NETWORKS[network]);
    rpc.fullNodeUrl = state.network.fullNode;
    rpc.solidityNodeUrl = state.network.solidityNode;
    rpc.apiGateUrl = state.network.apiGate;
    broadcastEvent('networkChanged', { network: state.network });
    return state.network;
  },
};

// ─── Обработчик сообщений ─────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type !== 'PROVIDER_REQUEST' && message.type !== 'INTERNAL_REQUEST') return false;

  const { id, method, params, origin } = message;
  const resolvedOrigin = origin ?? (sender.url ? new URL(sender.url).origin : 'unknown');

  const handler = handlers[method];
  if (!handler) {
    sendResponse({ id, error: { code: 4200, message: `Unknown method: ${method}` } });
    return true;
  }

  handler({ ...(params ?? {}), origin: resolvedOrigin })
    .then(result => sendResponse({ id, result }))
    .catch(err => sendResponse({ id, error: { code: err.code ?? 4000, message: err.message ?? 'Unknown error' } }));

  return true;
});

// ─── Helpers ────────────────────────────────────────────────────────────────

function providerError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

async function broadcastEvent(type, payload = {}) {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    chrome.tabs.sendMessage(tab.id, {
      target: 'content_script',
      type: 'EXTENSION_EVENT',
      payload: { type, ...payload },
    }).catch(() => {});
  }
}

/** Окно подтверждения. Resolve: { approved, feeLimit }. */
function openApprovalPopup(type, data) {
  return new Promise(resolve => {
    const requestId = `approval_${Date.now()}`;
    txQueue.addApproval(requestId, resolve);

    // Сохраняем в storage.session — переживает засыпание SW
    chrome.storage.session?.set({
      [`pending_approval_${requestId}`]: { type, data, requestId, ts: Date.now() },
    }).catch(() => {});

    keepSwAlive();

    const params = new URLSearchParams({ type, requestId, data: JSON.stringify(data) });
    chrome.windows.create({
      url: `src/popup/popup.html?${params}`,
      type: 'popup',
      width: 380,
      height: 620,
      focused: true,
    });
  });
}

// Держим SW живым, пока есть ожидающие подтверждения
let keepAliveInterval = null;
function keepSwAlive() {
  if (keepAliveInterval) return;
  keepAliveInterval = setInterval(() => {
    if (txQueue._approvals.size === 0) {
      clearInterval(keepAliveInterval);
      keepAliveInterval = null;
      return;
    }
    try { chrome.runtime.getPlatformInfo(() => {}); } catch (e) {}
    chrome.storage.local.set({ __sw_keepalive: Date.now() }).catch(() => {});
  }, 5000);
}

// Окно подтверждения держит порт открытым — SW не засыпает, пока пользователь решает
chrome.runtime.onConnect.addListener(port => {
  if (port && port.name === 'approval-keepalive') {
    const iv = setInterval(() => {
      try { port.postMessage({ t: Date.now() }); } catch (e) {}
    }, 20_000);
    port.onDisconnect.addListener(() => clearInterval(iv));
  }
});

function openPopup(view) {
  return chrome.windows.create({
    url: `src/popup/popup.html?view=${view}`,
    type: 'popup',
    width: 380,
    height: 620,
  });
}

/** POST к API обозревателя текущей сети (мультиподпись). */
async function explorerPost(path, body) {
  const base = state.network?.explorer;
  if (!base) throw new Error('Нет explorer URL для текущей сети');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body || {}),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = new Error(data?.message || data?.error || `HTTP ${res.status}`);
      e.status = res.status;
      throw e;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** Список id операций → 32-байтная битовая маска operations для active-разрешения. */
function operationsBitmap(ids) {
  const bits = new Uint8Array(32);
  for (const raw of ids) {
    const id = Number(raw);
    if (Number.isInteger(id) && id >= 0 && id <= 255) bits[id >> 3] |= 1 << (id & 7);
  }
  return [...bits].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Адрес (base58 или hex) → 20 байт hex в нижнем регистре, для сравнения. */
function addrKey(addr) {
  if (!addr) return '';
  return /^o[1-9A-HJ-NP-Za-km-z]{25,}$/.test(addr)
    ? (base58ToCleanHex(addr) || '').toLowerCase()
    : addr.replace(/^0x/, '').toLowerCase().slice(-40);
}

// ─── Фоновые задачи ───────────────────────────────────────────────────────

// MV3 SW засыпает через ~30 с; checkIncoming — уведомления о входящих и о мультиподписи
chrome.alarms.create('keepAlive', { periodInMinutes: 0.4 });
chrome.alarms.create('checkIncoming', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'keepAlive') {
    chrome.storage.local.get('__ping').catch(() => {});
  } else if (alarm.name === 'checkIncoming') {
    checkIncomingTransfers().catch(e => console.warn('[notify] check failed', e));
    checkPendingMultisig().catch(e => console.warn('[multisig] check failed', e));
  }
});

/** Уведомления о входящих переводах ORGON на адреса всех аккаунтов. */
async function checkIncomingTransfers() {
  const st = await chrome.storage.local.get(['orgonlink_watch', 'orgonlink_notify', 'orgonlink_seen']);
  if (st.orgonlink_notify === false) return;
  const watch = Array.isArray(st.orgonlink_watch) ? st.orgonlink_watch : [];
  if (!watch.length) return;
  const seen = st.orgonlink_seen || {};   // адрес → время последнего учтённого входящего
  for (const address of watch) {
    try {
      const txs = await rpc.getTransactions(address, null, 10);
      const me = addrKey(address);
      const last = address in seen ? seen[address] : null;
      let newest = last ?? 0;
      const incoming = [];
      for (const tx of txs || []) {
        const c = tx.raw_data?.contract?.[0];
        if (!c || c.type !== 'TransferContract') continue;
        const v = c.parameter?.value || {};
        if (addrKey(v.to_address) !== me || addrKey(v.owner_address) === me) continue;
        const ts = Number(tx.block_timestamp ?? tx.raw_data?.timestamp ?? 0);
        if (ts > newest) newest = ts;
        if (last != null && ts > last) incoming.push({ amount: Number(v.amount || 0), ts, txID: tx.txID });
      }
      if (last == null) {   // первый проход — только запоминаем, без уведомлений
        seen[address] = newest;
        continue;
      }
      if (incoming.length) {
        notifyIncoming(address, incoming);
        seen[address] = newest;
      }
    } catch (e) {
      console.warn('[notify]', address.slice(0, 10), e.message);
    }
  }
  await chrome.storage.local.set({ orgonlink_seen: seen });
}

/** Уведомления о мультиподписных транзакциях, ожидающих подписи наших аккаунтов. */
async function checkPendingMultisig() {
  const st = await chrome.storage.local.get(['orgonlink_watch', 'orgonlink_notify', 'orgonlink_ms_seen', 'orgonlink_lang']);
  if (st.orgonlink_notify === false) return;
  const watch = Array.isArray(st.orgonlink_watch) ? st.orgonlink_watch : [];
  if (!watch.length || !state.network?.explorer) return;
  const seen = st.orgonlink_ms_seen || {};
  const pending = new Set();
  const fresh = [];
  for (const address of watch) {
    let res;
    try {
      res = await explorerPost('/api/transactions/multisig', { address });
    } catch {
      continue;
    }
    const list = Array.isArray(res) ? res : res?.data ?? [];
    for (const tx of list || []) {
      if (String(tx.status || 'pending') !== 'pending') continue;
      const mustSign = (tx.requiredSignatures || []).some(s => s.address === address);
      const signed = (tx.signatures || []).some(s => s.address === address);
      if (mustSign && !signed) {
        pending.add(tx.hash);
        if (!seen[tx.hash]) fresh.push(tx.hash);
      }
    }
  }
  const nextSeen = {};
  for (const hash of pending) nextSeen[hash] = true;
  await chrome.storage.local.set({ orgonlink_ms_seen: nextSeen });
  if (fresh.length) {
    const lang = st.orgonlink_lang || 'ru';
    chrome.notifications.create('orgon_sign_' + fresh[0], {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: t('Требуется ваша подпись', lang),
      message: fresh.length === 1
        ? t('Мультиподписная транзакция ждёт вашей подписи', lang)
        : t('{n} транзакций ждут вашей подписи', lang, { n: fresh.length }),
      priority: 2,
    });
  }
}

// ─── Переводы текстов уведомлений (язык — orgonlink_lang, как в popup) ────

const NOTIFY_I18N = {
  en: {
    'Получено ORGON': 'ORGON received',
    'Получено переводов: {n}': 'Transfers received: {n}',
    'Требуется ваша подпись': 'Signature required',
    'Мультиподписная транзакция ждёт вашей подписи': 'A multisig transaction is awaiting your signature',
    '{n} транзакций ждут вашей подписи': '{n} transactions are awaiting your signature',
  },
  fr: {
    'Получено ORGON': 'ORGON reçus',
    'Получено переводов: {n}': 'Transferts reçus : {n}',
    'Требуется ваша подпись': 'Signature requise',
    'Мультиподписная транзакция ждёт вашей подписи': 'Une transaction multisig attend votre signature',
    '{n} транзакций ждут вашей подписи': '{n} transactions attendent votre signature',
  },
  es: {
    'Получено ORGON': 'ORGON recibidos',
    'Получено переводов: {n}': 'Transferencias recibidas: {n}',
    'Требуется ваша подпись': 'Se requiere tu firma',
    'Мультиподписная транзакция ждёт вашей подписи': 'Una transacción multifirma espera tu firma',
    '{n} транзакций ждут вашей подписи': '{n} transacciones esperan tu firma',
  },
  pt: {
    'Получено ORGON': 'ORGON recebidos',
    'Получено переводов: {n}': 'Transferências recebidas: {n}',
    'Требуется ваша подпись': 'Sua assinatura é necessária',
    'Мультиподписная транзакция ждёт вашей подписи': 'Uma transação multiassinatura aguarda sua assinatura',
    '{n} транзакций ждут вашей подписи': '{n} transações aguardam sua assinatura',
  },
  it: {
    'Получено ORGON': 'ORGON ricevuti',
    'Получено переводов: {n}': 'Trasferimenti ricevuti: {n}',
    'Требуется ваша подпись': 'È richiesta la tua firma',
    'Мультиподписная транзакция ждёт вашей подписи': 'Una transazione multifirma attende la tua firma',
    '{n} транзакций ждут вашей подписи': '{n} transazioni attendono la tua firma',
  },
  zh: {
    'Получено ORGON': '已收到 ORGON',
    'Получено переводов: {n}': '已收到转账：{n}',
    'Требуется ваша подпись': '需要你的签名',
    'Мультиподписная транзакция ждёт вашей подписи': '一笔多签交易正在等待你的签名',
    '{n} транзакций ждут вашей подписи': '{n} 笔交易正在等待你的签名',
  },
  ja: {
    'Получено ORGON': 'ORGON を受信しました',
    'Получено переводов: {n}': '受信した送金：{n} 件',
    'Требуется ваша подпись': 'あなたの署名が必要です',
    'Мультиподписная транзакция ждёт вашей подписи': 'マルチシグ取引があなたの署名を待っています',
    '{n} транзакций ждут вашей подписи': '{n} 件の取引があなたの署名を待っています',
  },
  vi: {
    'Получено ORGON': 'Đã nhận ORGON',
    'Получено переводов: {n}': 'Đã nhận chuyển khoản: {n}',
    'Требуется ваша подпись': 'Cần chữ ký của bạn',
    'Мультиподписная транзакция ждёт вашей подписи': 'Một giao dịch đa chữ ký đang chờ chữ ký của bạn',
    '{n} транзакций ждут вашей подписи': '{n} giao dịch đang chờ chữ ký của bạn',
  },
  ko: {
    'Получено ORGON': 'ORGON 수신',
    'Получено переводов: {n}': '수신한 전송: {n}건',
    'Требуется ваша подпись': '서명이 필요합니다',
    'Мультиподписная транзакция ждёт вашей подписи': '다중 서명 거래가 서명을 기다리고 있습니다',
    '{n} транзакций ждут вашей подписи': '{n}건의 거래가 서명을 기다리고 있습니다',
  },
  hi: {
    'Получено ORGON': 'ORGON प्राप्त हुआ',
    'Получено переводов: {n}': 'प्राप्त स्थानांतरण: {n}',
    'Требуется ваша подпись': 'आपके हस्ताक्षर की आवश्यकता है',
    'Мультиподписная транзакция ждёт вашей подписи': 'एक मल्टीसिग लेन-देन आपके हस्ताक्षर की प्रतीक्षा कर रहा है',
    '{n} транзакций ждут вашей подписи': '{n} लेन-देन आपके हस्ताक्षर की प्रतीक्षा कर रहे हैं',
  },
};

function t(text, lang, vars) {
  let out = text;
  if (lang && lang !== 'ru') {
    const dict = NOTIFY_I18N[lang] || NOTIFY_I18N.en || {};
    out = text in dict ? dict[text] : NOTIFY_I18N.en && text in NOTIFY_I18N.en ? NOTIFY_I18N.en[text] : text;
  }
  if (vars) out = out.replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? vars[k] : '{' + k + '}'));
  return out;
}

async function notifyIncoming(address, incoming) {
  let lang = 'ru';
  try {
    lang = (await chrome.storage.local.get('orgonlink_lang')).orgonlink_lang || 'ru';
  } catch {}
  const total = incoming.reduce((sum, x) => sum + x.amount, 0) / 1e6;
  const short = address.slice(0, 6) + '…' + address.slice(-4);
  const title = incoming.length === 1 ? t('Получено ORGON', lang) : t('Получено переводов: {n}', lang, { n: incoming.length });
  chrome.notifications.create('orgon_in_' + incoming[0].txID, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title,
    message: `+${total.toFixed(6)} ORGON → ${short}`,
    priority: 2,
  });
}

chrome.notifications?.onClicked.addListener(id => {
  if (id.startsWith('orgon_in_') || id.startsWith('orgon_sign_')) {
    chrome.notifications.clear(id);
    chrome.windows.create({
      url: chrome.runtime.getURL('src/popup/popup.html'),
      type: 'popup',
      width: 380,
      height: 620,
    }).catch(() => {});
  }
});

startPriceRefresh();

console.debug('[OrgonLink] Service Worker started, network:', state.network.name);
