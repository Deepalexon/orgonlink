/**
 * OrgonRPC — HTTP клиент для нод Orgon.
 *
 * Публичные ноды:
 *   Full Node:     https://tr80.orgon.space
 *   Solidity Node: https://tr81.orgon.space
 *   OrgonGate:     https://gate.orgon.space  (REST API истории, отправка и построение транзакций)
 *
 * call(endpoint, body, node): node = 'full' | 'solidity' | 'gate'.
 * Запросы к gate при ошибке повторяются на full node.
 *
 * API совместимо с Tron HTTP API (форк), но заголовок ключа другой:
 *   Tron:  'TRON-PRO-API-KEY'
 *   Orgon: 'ORGON-PRO-API-KEY'
 */

'use strict';

import bs58checkPkg from 'bs58check';
import { API_KEY_HEADER } from '../shared/constants.js';
import { encodeAbiParams } from './abi.js';
import { memoExtraData, setTxMemo } from './tx_patch.js';

const bs58check = bs58checkPkg.default || bs58checkPkg;

/** Минимальный лимит комиссии для вызова контракта: 15 000 ORGON (в SUN). */
const MIN_CONTRACT_FEE_LIMIT = 15_000_000_000;

export class OrgonRPC {
  /**
   * @param {string} fullNodeUrl      — URL Full Node
   * @param {string} solidityNodeUrl  — URL Solidity Node
   * @param {string} apiKey           — API ключ OrgonGate (опционально)
   * @param {string} apiGateUrl       — URL OrgonGate
   */
  constructor(
    fullNodeUrl = 'https://tr80.orgon.space',
    solidityNodeUrl = 'https://tr81.orgon.space',
    apiKey = null,
    apiGateUrl = 'https://gate.orgon.space'
  ) {
    this.fullNodeUrl = fullNodeUrl.replace(/\/$/, '');
    this.solidityNodeUrl = solidityNodeUrl.replace(/\/$/, '');
    this.apiGateUrl = apiGateUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
    this._timeout = 15_000;
    /** Адрес активного аккаунта для read-only вызовов (задаёт service worker). */
    this.getOwnerHint = () => null;
  }

  /**
   * POST запрос к ноде. Ошибка через gate повторяется на full node.
   * @param {string} endpoint  — напр. 'wallet/getaccount'
   * @param {object} body
   * @param {'full'|'solidity'|'gate'} node
   */
  async call(endpoint, body = {}, node = 'full') {
    try {
      return await this._call1(endpoint, body, node);
    } catch (err) {
      if (node === 'gate') {
        console.warn('[call] gate→fullNode fallback:', endpoint, err.message);
        return this._call1(endpoint, body, 'full');
      }
      throw err;
    }
  }

  async _call1(endpoint, body = {}, node = 'full') {
    const base = node === 'gate' ? this.apiGateUrl : node === 'solidity' ? this.solidityNodeUrl : this.fullNodeUrl;
    const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
    if (this.apiKey) headers[API_KEY_HEADER] = this.apiKey;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this._timeout);
    try {
      const response = await fetch(`${base}/${endpoint}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!response.ok) throw new RPCError(response.status, `HTTP ${response.status}: ${response.statusText}`);
      const data = await response.json();
      // Tron/Orgon API возвращает { Error: "..." } при ошибках
      if (data?.Error) throw new RPCError(-32000, data.Error);
      if (data?.result === false && data?.message) throw new RPCError(-32000, data.message);
      return data;
    } catch (err) {
      clearTimeout(timer);
      if (err.name === 'AbortError') throw new RPCError(-32603, 'RPC request timeout');
      throw err;
    }
  }

  /** Отправить подписанную транзакцию. */
  async broadcastTransaction(signedTx) {
    const result = await this.call('wallet/broadcasttransaction', signedTx, 'gate');
    if (!result.result) throw new RPCError(-32000, result.message ?? 'Broadcast failed');
    return { txid: result.txid ?? signedTx.txID, result: true };
  }

  // ─── Удобные обёртки ──────────────────────────────────────────────────────

  getAccount(address) {
    // visible:true — принимать base58 адрес (начинается с 'o' для Orgon)
    return this.call('wallet/getaccount', { address, visible: true });
  }

  /** Баланс ORGON (SUN): gate, затем full node; если оба недоступны — 0. */
  async getBalance(address) {
    const fetchFrom = async base => {
      const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
      if (this.apiKey) headers[API_KEY_HEADER] = this.apiKey;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const r = await fetch(`${base}/wallet/getaccount`, {
          method: 'POST', headers, body: JSON.stringify({ address, visible: true }), signal: controller.signal,
        });
        clearTimeout(timer);
        if (r.ok) {
          const d = await r.json();
          if (d && d.balance != null) return Number(d.balance) || 0;
        }
      } catch (e) {
        clearTimeout(timer);
        console.warn('[getBalance]', base, e.message);
      }
      return null;
    };
    let b = await fetchFrom(this.apiGateUrl);
    if (b != null) return b;
    b = await fetchFrom(this.fullNodeUrl);
    if (b != null) return b;
    console.warn('[getBalance] all sources failed → 0');
    return 0;
  }

  getCurrentBlock() {
    return this.call('wallet/getnowblock');
  }

  getBlockByNumber(num) {
    return this.call('wallet/getblockbynum', { num });
  }

  getTransactionById(txid) {
    return this.call('wallet/gettransactionbyid', { value: txid });
  }

  getTransactionInfo(txid) {
    return this.call('wallet/gettransactioninfobyid', { value: txid });
  }

  // ─── Контракты ────────────────────────────────────────────────────────────
  // parameters: готовая hex-строка (передаётся как есть) или [{type, value}] — кодируется в abi.js

  /** triggerConstantContract — read-only вызов контракта (view/pure). */
  triggerConstantContract(ownerAddress, contractAddress, functionSelector, parameters = [], options = {}) {
    return this.call('wallet/triggerconstantcontract', {
      owner_address: ownerAddress,
      contract_address: contractAddress,
      function_selector: functionSelector,
      parameter: encodeAbiParams(parameters),
      visible: true,
      ...options,
    });
  }

  /** triggerSmartContract — write вызов (создаёт неподписанную транзакцию). */
  triggerSmartContract(ownerAddress, contractAddress, functionSelector, parameters = [], options = {}) {
    return this.call('wallet/triggersmartcontract', {
      owner_address: ownerAddress,
      contract_address: contractAddress,
      function_selector: functionSelector,
      parameter: encodeAbiParams(parameters),
      fee_limit: Math.max(Number(options.feeLimit) || 0, MIN_CONTRACT_FEE_LIMIT),
      call_value: options.callValue ?? 0,
      visible: true,
    }, 'gate');
  }

  /** estimateEnergy — оценка стоимости вызова контракта. */
  estimateEnergy(ownerAddress, contractAddress, functionSelector, parameters = [], options = {}) {
    return this.call('wallet/estimateenergy', {
      owner_address: ownerAddress,
      contract_address: contractAddress,
      function_selector: functionSelector,
      parameter: encodeAbiParams(parameters),
      ...options,
    });
  }

  /** createTransaction — создать перевод ORGON. */
  createTransaction(ownerAddress, toAddress, amount) {
    return this.call('wallet/createtransaction', {
      owner_address: ownerAddress,
      to_address: toAddress,
      amount,
    });
  }

  /** oRC20 баланс (вызов balanceOf через triggerconstantcontract). */
  async getORC20Balance(contractAddress, ownerAddress, ownerHex) {
    // ownerHex — 40-символьный hex без префикса 73 (передаётся из SW)
    let cleanHex = ownerHex ?? null;
    if (!cleanHex || cleanHex.length < 30) {
      try {
        const acc = await this.getAccount(ownerAddress);
        cleanHex = (acc?.address ?? '').replace(/^(73|41)/, '');
      } catch {}
    }
    if (!cleanHex || cleanHex.length < 30) {
      console.warn('[ORC20Bal] no hex addr, skip. ownerHex was:', ownerHex);
      return BigInt(0);
    }
    const param = cleanHex.slice(-40).padStart(64, '0');
    console.log('[ORC20Bal] contract:', contractAddress.slice(0, 12), 'hex:', cleanHex.slice(0, 12) + '...', 'param:', param.slice(24));
    try {
      const result = await this.call('wallet/triggerconstantcontract', {
        owner_address: ownerAddress,
        contract_address: contractAddress,
        function_selector: 'balanceOf(address)',
        parameter: param,
        visible: true,
      }, 'gate');
      const hex = result?.constant_result?.[0] ?? '';
      console.log('[ORC20Bal] constant_result:', hex.slice(0, 20), 'energy_used:', result?.energy_used);
      return hex && hex.replace(/0+/g, '') ? BigInt('0x' + hex) : BigInt(0);
    } catch (e) {
      console.warn('[ORC20Bal] error:', e.message);
      return BigInt(0);
    }
  }

  async getTransactions(base58Address, hexAddress, limit = 20) {
    // gate.orgon.space принимает ТОЛЬКО base58 адрес (начинается с 'o')
    const headers = { 'Accept': 'application/json' };
    if (this.apiKey) headers[API_KEY_HEADER] = this.apiKey;
    const url = `${this.apiGateUrl}/v1/accounts/${base58Address}/transactions?limit=${limit}`;
    console.log('[RPC] getTransactions:', base58Address.slice(0, 12) + '...');
    const res = await fetch(url, { headers });
    const text = await res.text();
    console.log('[RPC] gate', res.status, text.slice(0, 120));
    if (!res.ok) throw new Error('gate HTTP ' + res.status + ': ' + text.slice(0, 60));
    const data = JSON.parse(text);
    // data:null + success:true = аккаунт найден, но транзакций нет
    const txs = Array.isArray(data.data) ? data.data : [];
    console.log('[RPC] getTransactions count:', txs.length);
    return txs;
  }

  // ═══════════════════════════════════════════════════
  //  РЕСУРСЫ: Energy, Bandwidth, Staking, Delegation
  // ═══════════════════════════════════════════════════

  /** Ресурсы аккаунта: Energy, Bandwidth, замороженные ORGON, Tron Power. */
  async getAccountResource(address) {
    const [account, resource] = await Promise.all([
      this.call('wallet/getaccount', { address, visible: true }),
      this.call('wallet/getaccountresource', { address, visible: true }, 'gate'),
    ]);

    // Stake 2.0 (frozenV2): {amount} — Bandwidth, {type:'ENERGY', amount} — Energy, {type:'TRON_POWER'} — игнорируем
    let frozenEnergy = 0;
    let frozenBandwidth = 0;
    for (const f of account?.frozen_v2 ?? account?.frozenV2 ?? []) {
      const fType = (f.type ?? '').toUpperCase();
      const amt = Number(f.amount ?? 0);
      if (fType === 'ENERGY') frozenEnergy += amt;
      else if (fType === '' || fType === 'BANDWIDTH') frozenBandwidth += amt;
    }
    // Stake 1.0
    const acRes = account?.account_resource ?? {};
    if (acRes.frozen_balance_for_energy?.frozen_balance) frozenEnergy += Number(acRes.frozen_balance_for_energy.frozen_balance);

    const tronPower = frozenEnergy + frozenBandwidth;
    const bwLimit = resource?.NetLimit ?? 0;
    const bwUsed = resource?.NetUsed ?? 0;
    const bwFree = resource?.freeNetLimit ?? 1500;
    const bwFreeUsed = resource?.freeNetUsed ?? 0;
    const energyLimit = resource?.EnergyLimit ?? 0;
    const energyUsed = resource?.EnergyUsed ?? 0;

    return {
      energyLimit,
      energyUsed,
      energyAvail: Math.max(0, energyLimit - energyUsed),
      frozenEnergy,
      frozenEnergyOrgon: frozenEnergy / 1e6,
      bwLimit, bwUsed, bwFree, bwFreeUsed,
      bwTotal: bwLimit + bwFree,
      bwAvail: Math.max(0, bwLimit - bwUsed) + Math.max(0, bwFree - bwFreeUsed),
      frozenBandwidth,
      frozenBandwidthOrgon: frozenBandwidth / 1e6,
      tronPower,
      tronPowerOrgon: tronPower / 1e6,
      unfreezingV2: account?.unfreezing_v2 ?? [],
      _account: account,
      _resource: resource,
    };
  }

  /** Заморозить ORGON (SUN) для Energy или Bandwidth. resource: 'ENERGY' | 'BANDWIDTH' */
  freezeBalanceV2(ownerAddress, amount, resource) {
    return this.call('wallet/freezebalancev2', { owner_address: ownerAddress, frozen_balance: amount, resource, visible: true }, 'gate');
  }

  /** Права аккаунта (мультиподпись): owner и actives — в формате ноды. */
  accountPermissionUpdate(ownerAddress, owner, actives) {
    return this.call('wallet/accountpermissionupdate', { owner_address: ownerAddress, owner, actives, visible: true });
  }

  /** Разморозить ORGON (средства придут через 14 дней). */
  unfreezeBalanceV2(ownerAddress, amount, resource) {
    return this.call('wallet/unfreezebalancev2', { owner_address: ownerAddress, unfreeze_balance: amount, resource, visible: true }, 'gate');
  }

  /** Забрать разморозившиеся ORGON. */
  withdrawExpireUnfreeze(ownerAddress) {
    return this.call('wallet/withdrawexpireunfreeze', { owner_address: ownerAddress, visible: true });
  }

  /** Сколько ORGON можно забрать прямо сейчас. */
  getCanWithdrawUnfreezeAmount(ownerAddress) {
    return this.call('wallet/getcanwithdrawunfreezeamount', { owner_address: ownerAddress, timestamp: Date.now(), visible: true });
  }

  /** Делегировать ресурс другому адресу (с блокировкой lockPeriod, если lock). */
  delegateResource(ownerAddress, receiverAddress, balance, resource, lock = false, lockPeriod) {
    const body = { owner_address: ownerAddress, receiver_address: receiverAddress, balance, resource, lock, visible: true };
    if (lock && lockPeriod) body.lock_period = lockPeriod;
    return this.call('wallet/delegateresource', body, 'gate');
  }

  unDelegateResource(ownerAddress, receiverAddress, balance, resource) {
    return this.call('wallet/undelegateresource', { owner_address: ownerAddress, receiver_address: receiverAddress, balance, resource, visible: true }, 'gate');
  }

  /** type: 0 — Bandwidth, 1 — Energy */
  getCanDelegatedMaxSize(ownerAddress, type) {
    return this.call('wallet/getcandelegatedmaxsize', { owner_address: ownerAddress, type, visible: true });
  }

  getDelegatedResourceV2(fromAddress, toAddress) {
    return this.call('wallet/getdelegatedresourcev2', { fromAddress, toAddress, visible: true });
  }

  getDelegatedResourceAccountIndexV2(address) {
    return this.call('wallet/getdelegatedresourceaccountindexv2', { value: address, visible: true });
  }

  // ═══════════════════════════════════════════════════
  //  ГОЛОСОВАНИЕ за валидаторов
  // ═══════════════════════════════════════════════════

  /** Валидаторы, отсортированные по голосам (gate, затем full node). */
  async listWitnesses() {
    const tryNodes = async (method, params) => {
      for (const node of ['gate', 'full']) {
        try {
          const data = await this.call(method, params, node);
          const list = data?.witnesses ?? data?.data ?? [];
          if (list && list.length > 0) return list;
        } catch (_) {}
      }
      return [];
    };
    let list = await tryNodes('wallet/getpaginatednowwitnesslist', { offset: 0, limit: 100, visible: true });
    if (!list || !list.length) list = await tryNodes('wallet/listwitnesses', { visible: true });
    return (list || []).sort((a, b) => (b.voteCount ?? 0) - (a.voteCount ?? 0));
  }

  async getAccountVotes(address) {
    const account = await this.call('wallet/getaccount', { address, visible: true }, 'gate');
    return account?.votes ?? [];
  }

  async getReward(address) {
    const data = await this.call('wallet/getReward', { address, visible: true }, 'gate');
    return data?.reward ?? 0;
  }

  /** votes: [{ vote_address: 'oXxx...', vote_count: 10 }, ...] */
  voteWitness(ownerAddress, votes) {
    return this.call('wallet/votewitnessaccount', { owner_address: ownerAddress, votes, visible: true }, 'gate');
  }

  withdrawVotingRewards(ownerAddress) {
    return this.call('wallet/withdrawbalance', { owner_address: ownerAddress, visible: true }, 'gate');
  }

  // ═══════════════════════════════════════════════════
  //  oRC-20 ТОКЕНЫ
  // ═══════════════════════════════════════════════════

  /** Список oRC-20 токенов аккаунта через gate REST API. */
  async getORC20Tokens(address) {
    const url = `${this.apiGateUrl}/v1/accounts/${address}/tokens?limit=50&token_id=orc20`;
    const headers = { 'Accept': 'application/json' };
    if (this.apiKey) headers[API_KEY_HEADER] = this.apiKey;
    try {
      const res = await fetch(url, { headers });
      const text = await res.text();
      console.log('[ORC20] tokens status:', res.status, 'preview:', text.slice(0, 150));
      if (res.ok) {
        const tokens = JSON.parse(text).data ?? [];
        console.log('[ORC20] tokens count:', tokens.length);
        return tokens;
      }
    } catch (e) {
      console.warn('[ORC20] tokens via gate failed:', e.message);
    }
    // Фолбэк: trc20 из данных аккаунта на gate
    try {
      const res2 = await fetch(`${this.apiGateUrl}/v1/accounts/${address}`, { headers });
      if (res2.ok) {
        const data2 = await res2.json();
        console.log('[ORC20] account via gate keys:', Object.keys(data2 ?? {}).join(', '));
        console.log('[ORC20] trc20 from gate:', JSON.stringify(data2?.trc20 ?? []));
        // gate возвращает trc20 как массив {contractAddr: amount}
        return (data2?.trc20 ?? []).map(item => ({ tokenId: Object.keys(item)[0], balance: Object.values(item)[0], tokenType: 'trc20' }));
      }
    } catch (e) {
      console.warn('[ORC20] account via gate failed:', e.message);
    }
    return [];
  }

  /** Метаданные oRC-20 контракта (name, symbol, decimals). */
  async getORC20Info(contractAddress) {
    const call = async fn => {
      try {
        const res = await this.call('wallet/triggerconstantcontract', {
          owner_address: this.getOwnerHint() || contractAddress,
          contract_address: contractAddress,
          function_selector: fn,
          parameter: '',
          visible: true,
        }, 'gate');
        const hex = res?.constant_result?.[0] ?? '';
        console.log('[ORC20Info]', fn, '->', hex.slice(0, 60));
        return hex;
      } catch (e) {
        console.warn('[ORC20Info]', fn, 'error:', e.message);
        return '';
      }
    };
    const decodeABIString = hex => {
      try {
        if (!hex || hex.length < 128) return null;
        const offset = parseInt(hex.slice(0, 64), 16) * 2;
        const len = parseInt(hex.slice(offset, offset + 64), 16);
        if (!len || len > 512) return null;
        const strHex = hex.slice(offset + 64, offset + 64 + len * 2);
        return new TextDecoder('utf-8').decode(new Uint8Array(strHex.match(/.{2}/g).map(b => parseInt(b, 16)))).trim();
      } catch {
        return null;
      }
    };
    // Важно: сохранять decimals === 0 (ценные бумаги oRC-200R имеют 0 знаков).
    // Прежнее `|| 6` превращало 0 в 6 → баланс показывался делённым на 10^6.
    const decodeUint = hex => { if (!hex) return 6; const v = parseInt(hex.slice(-64), 16); return Number.isFinite(v) ? v : 6; };
    const [nameHex, symbolHex, decimalsHex] = await Promise.all([call('name()'), call('symbol()'), call('decimals()')]);
    return {
      name: decodeABIString(nameHex) ?? 'Unknown',
      symbol: decodeABIString(symbolHex) ?? '???',
      decimals: decodeUint(decimalsHex),
    };
  }

  /**
   * Перевод oRC-20 токена: transfer(address _to, uint256 _value).
   * toCleanHex — hex адрес получателя без префикса (40 символов); feeLimit — SUN (по умолчанию 15 000 ORGON).
   */
  async transferORC20(contractAddress, ownerAddress, toCleanHex, amount, memo, feeLimit) {
    const addrParam = toCleanHex.slice(-40).padStart(64, '0');
    const amountHex = BigInt(amount).toString(16).padStart(64, '0');
    console.log('[transferORC20] to param:', addrParam.slice(24), 'amount param:', amountHex.slice(-8));
    const body = {
      owner_address: ownerAddress,
      contract_address: contractAddress,
      function_selector: 'transfer(address,uint256)',
      parameter: addrParam + amountHex,
      fee_limit: Number(feeLimit) > 0 ? Number(feeLimit) : MIN_CONTRACT_FEE_LIMIT,
      call_value: 0,
      visible: true,
    };
    const extra = memoExtraData(memo);
    if (extra) body.extra_data = extra;
    const res = await this.call('wallet/triggersmartcontract', body);
    const text = memo == null ? '' : String(memo).trim();
    if (text && res?.transaction) await setTxMemo(res.transaction, text);
    return res;
  }

  /** base58 / hex → hex с префиксом 73 (42 символа). */
  _base58ToHex(address) {
    if (!address) return address;
    const h = String(address).replace(/^0x/, '');
    if (/^[0-9a-fA-F]{42}$/.test(h)) return h;
    if (/^[0-9a-fA-F]{40}$/.test(h)) return '73' + h;
    try {
      return Array.from(bs58check.decode(address)).map(b => b.toString(16).padStart(2, '0')).join('');
    } catch (_) {
      return address;
    }
  }
}

class RPCError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = 'RPCError';
  }
}
