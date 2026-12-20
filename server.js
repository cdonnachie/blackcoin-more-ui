'use strict';
// Dashboard for a Blackcoin More node. Serves the page in public/ and a small JSON API. The
// browser never talks to the node: only the calls below are made. The ones that change
// something (settings, and the wallet: create, receive, send, key export and import, encryption,
// unlock, staking, backup and restore) take requests from the app's own page alone.
//
// Blackcoin is proof of stake: blocks come from wallets holding coins, not from mining. The node's
// own wallet stakes while it is loaded, holds mature coins and, when encrypted, is unlocked for
// staking. Most of what the page adds over a plain node view is about that.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const geo = require('./geo');
const keys = require('./keys');

const PORT = Number(process.env.PORT || 3000);
const RPC_BASE = `http://${process.env.RPC_HOST || '127.0.0.1'}:${process.env.RPC_PORT || 15715}`;
const RPC_USER = process.env.RPC_USER || '';
const RPC_PASS = process.env.RPC_PASS || '';
const RPC_AUTH = 'Basic ' + Buffer.from(`${RPC_USER}:${RPC_PASS}`).toString('base64');
// The wallet this page creates, and the one it prefers when the node has several loaded
const WALLET_NAME = process.env.WALLET_NAME || 'main';

// Shown on the Connect tab, including the RPC credentials: an app configured by hand needs them,
// and Umbrel's own Bitcoin app shows them for the same reason. The app's "Require Umbrel login"
// setting is what keeps a browser on the home network out, so leaving it on matters. Other
// containers on the Umbrel's Docker network reach this server directly, without that proxy.
const CONNECT = {
  p2pPort: Number(process.env.P2P_PORT || 15714),
  rpcHost: process.env.RPC_HOST || '127.0.0.1',
  rpcPort: Number(process.env.RPC_PORT || 15715),
  rpcUser: RPC_USER,
  rpcPass: RPC_PASS,
};

// A node verifying blocks holds cs_main for long stretches and does not answer while it does;
// that is a busy node, not an absent one, and the two are told apart.
const RPC_TIMEOUT = 15000;

const BLOCKS_SHOWN = 8;

class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// AbortSignal.timeout rejects with a TimeoutError, which undici may hand over directly or wrap
// as the cause of its own error. Anything else is a node that is not listening at all.
function classifyFetchError(e) {
  const timedOut = (e && e.name === 'TimeoutError') || (e && e.cause && e.cause.name === 'TimeoutError');
  return timedOut
    ? new RpcError('busy', `The node did not answer within ${Math.round(RPC_TIMEOUT / 1000)} seconds. It is most likely busy verifying blocks.`)
    : new RpcError('unreachable', 'The node is not answering yet.');
}

const RPC_IN_WARMUP = -28;
const RPC_WALLET_NOT_FOUND = -18;
const RPC_WALLET_NOT_SPECIFIED = -19;

// One JSON-RPC batch: [[method, params], ...] -> replies in the same order. `wallet` sends it to
// that wallet's endpoint.
async function rpcRaw(calls, timeoutMs = RPC_TIMEOUT, wallet = null) {
  const body = JSON.stringify(calls.map(([method, params = []], id) => ({ jsonrpc: '1.0', id, method, params })));
  const url = wallet == null ? `${RPC_BASE}/` : `${RPC_BASE}/wallet/${encodeURIComponent(wallet)}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: RPC_AUTH },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw classifyFetchError(e);
  }
  if (res.status === 401) throw new RpcError('auth', 'The node refused the RPC credentials.');
  const text = await res.text();
  let replies;
  try { replies = JSON.parse(text); } catch { throw new RpcError('http', `RPC answered with HTTP ${res.status}.`); }
  if (!Array.isArray(replies)) {
    const err = replies && replies.error;
    throw new RpcError(err ? err.code : 'http', err ? err.message : `RPC answered with HTTP ${res.status}.`);
  }
  replies.sort((a, b) => a.id - b.id);
  return replies;
}

async function rpcBatch(calls, timeoutMs, wallet) {
  return (await rpcRaw(calls, timeoutMs, wallet)).map((r) => {
    if (r.error) throw new RpcError(r.error.code, r.error.message);
    return r.result;
  });
}

async function rpcSettled(calls, wallet) {
  return (await rpcRaw(calls, RPC_TIMEOUT, wallet)).map((r) =>
    (r.error
      ? { ok: false, code: r.error.code, message: String(r.error.message || '') }
      : { ok: true, value: r.result }));
}

function throwIfWarmingUp(replies) {
  const warming = replies.find((r) => !r.ok && r.code === RPC_IN_WARMUP);
  if (warming) throw new RpcError(RPC_IN_WARMUP, warming.message);
}

function peerNetwork(peer) {
  if (peer.network) return peer.network;
  const addr = String(peer.addr || '');
  if (/\.onion:/.test(addr)) return 'onion';
  return addr.startsWith('[') ? 'ipv6' : 'ipv4';
}

// The wallet the page works with: WALLET_NAME when loaded, else the first one loaded. With none
// loaded, one in the wallet folder is loaded (the node loads its own at start; this covers a
// wallet that was unloaded). Returns null when there is no wallet at all.
let walletLoading = null;
async function currentWallet() {
  const [loaded] = await rpcBatch([['listwallets']]);
  if (loaded.includes(WALLET_NAME)) return WALLET_NAME;
  if (loaded.length) return loaded[0];
  // A wallet being restored is in the folder but cannot be loaded until the node has finished
  if (restoreRunning) return null;
  const [dir] = await rpcBatch([['listwalletdir']]);
  const names = (dir.wallets || []).map((w) => w.name);
  if (!names.length) return null;
  const name = names.includes(WALLET_NAME) ? WALLET_NAME : names[0];
  if (!walletLoading) {
    walletLoading = rpcBatch([['loadwallet', [name, true]]], 120000).finally(() => { walletLoading = null; });
  }
  await walletLoading;
  return name;
}

const walletRpc = (calls, timeoutMs, name) => rpcBatch(calls, timeoutMs, name);

// The separate Blackcoin 30.x chain left at this block, with a block current releases reject. Its
// branch has more work than the real chain, so every node that has seen it warns that it "does
// not agree with its peers" and that the chain state may be corrupt. Neither is true of a node
// holding the right block here, and "you may need to upgrade" would point at the wrong client.
const FORK_HEIGHT = 6131636;
const FORK_RIGHT = '6c4cf9de86d9791779f6be345b0679b55e5482c6a10151aaff08b534b7d30352';
const PEERS_DISAGREE = /do not appear to fully agree with our peers/i;
const FORK_EXPLAINED = 'The node knows of a chain with more work than its own that it refuses to follow: the separate '
  + `Blackcoin 30.x chain, which broke from Blackcoin at block ${FORK_HEIGHT.toLocaleString('en')} with a block the `
  + 'rules reject. The node holds the right block there and is on the Blackcoin More chain, so its warning that it '
  + 'disagrees with its peers needs no action. Do not install another client because of it.';
let onRightChain = false;

function explainWarnings(warnings, rightChain) {
  return [...new Set(warnings.filter(Boolean))]
    .map((w) => (rightChain && PEERS_DISAGREE.test(w) ? FORK_EXPLAINED : w));
}

async function status() {
  const [chain, net, peers, mempool, totals] = await rpcBatch([
    ['getblockchaininfo'], ['getnetworkinfo'], ['getpeerinfo'], ['getmempoolinfo'], ['getnettotals'],
  ]);
  const [tip] = await rpcSettled([['getblockheader', [chain.bestblockhash]]]);
  const tipTime = tip.ok ? tip.value.time : (chain.mediantime ?? null);
  if (!onRightChain && chain.chain === 'main' && chain.blocks >= FORK_HEIGHT) {
    const [h] = await rpcSettled([['getblockhash', [FORK_HEIGHT]]]);
    onRightChain = h.ok && h.value === FORK_RIGHT;
  }
  const warnings = explainWarnings([].concat(chain.warnings || [], net.warnings || []), onRightChain);
  const inbound = net.connections_in ?? peers.filter((p) => p.inbound).length;
  // Where this node is: the public address most peers say they see it at
  const seen = new Map();
  for (const p of peers) if (p.addrlocal) seen.set(p.addrlocal, (seen.get(p.addrlocal) || 0) + 1);
  const candidates = [...seen.entries()].sort((a, b) => b[1] - a[1]).map(([a]) => a)
    .concat((net.localaddresses || []).map((a) => (a.address.includes(':') ? `[${a.address}]` : a.address)));
  let home = null;
  for (const a of candidates) if ((home = geo.placeOf(a))) break;
  return {
    state: 'running',
    chain: {
      network: chain.chain,
      blocks: chain.blocks,
      headers: chain.headers,
      progress: chain.verificationprogress,
      ibd: chain.initialblockdownload ?? null,
      pruned: chain.pruned,
      sizeOnDisk: chain.size_on_disk ?? null,
      tipTime,
    },
    node: {
      version: net.subversion,
      protocol: net.protocolversion,
      connections: net.connections,
      inbound,
      outbound: net.connections_out ?? Math.max(0, (net.connections ?? peers.length) - inbound),
      active: net.networkactive ?? true,
      localAddresses: (net.localaddresses || []).map((a) => `${a.address}:${a.port}`),
      bytesSent: totals.totalbytessent,
      bytesRecv: totals.totalbytesrecv,
      home,
    },
    mempool: { txs: mempool.size, bytes: mempool.bytes, usage: mempool.usage, maxUsage: mempool.maxmempool ?? null },
    peers: peers.map((p) => ({
      id: p.id,
      addr: p.addr,
      network: peerNetwork(p),
      inbound: p.inbound,
      version: p.subver,
      height: p.synced_blocks ?? p.startingheight ?? null,
      ping: p.pingtime ?? null,
      since: p.conntime,
      sent: p.bytessent,
      recv: p.bytesrecv,
      place: geo.placeOf(p.addr),
    })),
    warnings,
  };
}

// Headers from `to` down to `from`, newest first
async function readRange(from, to, timeoutMs) {
  const heights = [];
  for (let h = to; h >= from; h--) heights.push(h);
  const hashes = await rpcBatch(heights.map((h) => ['getblockhash', [h]]), timeoutMs);
  const headers = await rpcBatch(hashes.map((hash) => ['getblockheader', [hash]]), timeoutMs);
  return headers.map((b) => ({ height: b.height, hash: b.hash, time: b.time, diff: b.difficulty, pos: b.flags !== 'proof-of-work' }));
}

async function latestBlocks() {
  const [height] = await rpcBatch([['getblockcount']]);
  const blocks = await readRange(Math.max(0, height - BLOCKS_SHOWN + 1), height);
  return blocks.map((b) => ({ height: b.height, hash: b.hash, time: b.time, difficulty: b.diff, pos: b.pos }));
}

// Network stake weight from block difficulties, as the node works it out for getstakinginfo
// (GetPoSKernelPS): each block stands for difficulty x 2^32 kernel hashes, the staker tries one
// timestamp in 16, and the node scales the rate by 1.1429. In satoshis.
const STAKE_TIMESTAMPS = 16;
const NET_WEIGHT_SCALE = 1.1429;
function stakeWeight(sumDifficulty, seconds) {
  return seconds > 0 ? (sumDifficulty * 2 ** 32 / seconds) * STAKE_TIMESTAMPS * NET_WEIGHT_SCALE : 0;
}

function blockStats(points, start, end) {
  let blocks = 0;
  let pos = 0;
  let diff = 0;
  for (const p of points) {
    if (p.time < start || p.time >= end) continue;
    blocks++;
    if (p.pos) { pos++; diff += p.diff; }
  }
  return { blocks, pos, seconds: end - start, weight: stakeWeight(diff, end - start) };
}

// The wallet: what it holds and its addresses. The changes the page can make are in walletPost.
const ADDRESSES_SHOWN = 100;

// "none" for a wallet that was never encrypted; unlocked_until is only reported for one that was.
// Blackcoin adds unlocked_staking_only: unlocked, but only to stake, not to send.
function encryptionOf(info) {
  if (!info || !('unlocked_until' in info)) return { encryption: 'none', unlockedUntil: null };
  const until = Number(info.unlocked_until) || 0;
  if (until > Date.now() / 1000) {
    return { encryption: info.unlocked_staking_only ? 'staking' : 'unlocked', unlockedUntil: until };
  }
  return { encryption: 'locked', unlockedUntil: null };
}

// Addresses handed out by getnewaddress are in the address book, held or not; change addresses
// show up only while they hold something. BLK held now, from the unspent outputs; stake rewards
// still maturing, from listtransactions, which reports them as "immature" by address.
function addressList(received, unspent, transactions) {
  const byAddress = new Map();
  const entry = (address) => {
    if (!byAddress.has(address)) byAddress.set(address, { address, blk: 0, maturing: 0 });
    return byAddress.get(address);
  };
  for (const r of received) entry(r.address);
  for (const u of unspent) entry(u.address).blk += u.amount || 0;
  for (const t of transactions) {
    if (t.category === 'immature' && t.address) entry(t.address).maturing += t.amount || 0;
  }
  const total = (a) => a.blk + a.maturing;
  return [...byAddress.values()].sort((a, b) => total(b) - total(a) || a.address.localeCompare(b.address));
}

// A staking wallet adds a transaction for every reward, so more are read than on a mining node
const TRANSACTIONS_READ = 5000;

async function wallet() {
  let name;
  try {
    name = await currentWallet();
  } catch (e) {
    if (e instanceof RpcError && /method not found/i.test(e.message)) return { enabled: false };
    throw e;
  }
  if (name == null) return { enabled: true, exists: false, restoring: restoreRunning ? restoreRunning.since : null, restoreError };
  const [balances, info, unspent, received, transactions] = await rpcSettled([
    ['getbalances'], ['getwalletinfo'], ['listunspent', [0]], ['listreceivedbyaddress', [0, true]],
    ['listtransactions', ['*', TRANSACTIONS_READ, 0, true]],
  ], name);
  throwIfWarmingUp([balances, info]);
  const mine = balances.ok ? balances.value.mine : null;
  const addresses = addressList(received.ok ? received.value : [], unspent.ok ? unspent.value : [],
    transactions.ok && Array.isArray(transactions.value) ? transactions.value : []);
  return {
    enabled: true,
    exists: true,
    name,
    blk: mine ? mine.trusted : null,
    blkError: balances.ok ? null : balances.message,
    maturing: mine ? (mine.stake || 0) + (mine.immature || 0) : null,
    unconfirmed: mine ? mine.untrusted_pending : null,
    scanning: info.ok && info.value.scanning ? info.value.scanning : null,
    privateKeys: info.ok ? info.value.private_keys_enabled !== false : null,
    addresses: addresses.slice(0, ADDRESSES_SHOWN),
    addressesTotal: addresses.length,
    ...encryptionOf(info.ok ? info.value : null),
  };
}

// Stake rewards from the wallet's transactions. The node condenses each coinstake into one entry
// whose amount is the reward, as "immature" until it matures and "generate" after; "orphan" is a
// reward whose block lost a race and is gone.
const DAY = 86400;
function stakeRewards(transactions, now = Math.floor(Date.now() / 1000)) {
  const seen = new Set();
  const out = { total: 0, count: 0, maturing: 0, orphaned: 0, day: 0, week: 0, month: 0, first: null, recent: [] };
  for (const t of transactions) {
    if (!['generate', 'immature', 'orphan'].includes(t.category)) continue;
    const key = `${t.txid}:${t.vout}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const time = t.blocktime || t.time;
    if (t.category === 'orphan') { out.orphaned++; continue; }
    const amount = t.amount || 0;
    out.count++;
    out.total += amount;
    if (t.category === 'immature') out.maturing += amount;
    if (time >= now - DAY) out.day += amount;
    if (time >= now - 7 * DAY) out.week += amount;
    if (time >= now - 30 * DAY) out.month += amount;
    if (out.first == null || time < out.first) out.first = time;
    out.recent.push({ txid: t.txid, height: t.blockheight ?? null, time, amount, maturing: t.category === 'immature', confirmations: t.confirmations ?? null });
  }
  out.recent.sort((a, b) => b.time - a.time);
  out.recent = out.recent.slice(0, 20);
  return out;
}

// Coins become stakeable 500 blocks after they arrive (nCoinbaseMaturity on mainnet)
const STAKE_DEPTH = { main: 500 };

// When the coins still short of the stake depth get there: the first ones (the most confirmed) and
// the last. Blocks left, not seconds: the page turns them into time.
function maturity(utxos, depth) {
  const waiting = utxos.filter((u) => (u.confirmations || 0) < depth);
  if (!waiting.length) return null;
  const confs = waiting.map((u) => Math.max(0, u.confirmations || 0));
  const top = Math.max(...confs);
  const amountAt = (c) => coin(waiting.filter((u) => Math.max(0, u.confirmations || 0) === c).reduce((a, u) => a + (u.amount || 0), 0));
  return {
    nextBlocks: depth - top,
    nextAmount: amountAt(top),
    lastBlocks: depth - Math.min(...confs),
    amount: coin(waiting.reduce((a, u) => a + (u.amount || 0), 0)),
  };
}

// Where the current wait for a reward starts: the last reward, or when the wallet's current coins
// first reached the stake depth if that is later (a reward spends the coins that staked, and they
// mature again). Null with nothing mature. From the chain, so it survives restarts.
function stakeStart(matured, lastReward) {
  if (matured == null) return null;
  return lastReward != null && lastReward > matured ? { from: lastReward, reward: true } : { from: matured, reward: false };
}

// The height at which the longest-held of the coins reached the stake depth, or null if none has
function maturedHeight(utxos, depth, tip) {
  const oldest = Math.max(-1, ...utxos.map((u) => u.confirmations || 0).filter((c) => c >= depth));
  return oldest < 0 ? null : tip - oldest + depth;
}

const blockTimes = new Map(); // height -> block time, for stakeStart
async function blockTime(height) {
  if (blockTimes.has(height)) return blockTimes.get(height);
  const [hash] = await rpcBatch([['getblockhash', [height]]]);
  const [header] = await rpcBatch([['getblockheader', [hash]]]);
  if (blockTimes.size > 100) blockTimes.clear();
  blockTimes.set(height, header.time);
  return header.time;
}

// How much of the wait the wallet actually spent staking, sampled every minute in the background
// so it is counted without the page open, and kept in the settings folder across restarts. A
// minute counts when it starts and ends staking; a longer gap between samples (the dashboard was
// down too) does not. tracked is when counting began for this wait, which can be after it started.
// A function: SETTINGS_DIR is declared further down
const trackFile = () => SETTINGS_DIR && path.join(SETTINGS_DIR, 'staking-time.json');
const SAMPLE_MS = 60000;
const MAX_SAMPLE_GAP = 150;
let stakeTrack = null;

function nextTrack(prev, wallet, from, staking, now) {
  if (wallet == null || from == null) return null;
  if (!prev || prev.wallet !== wallet || prev.from !== from) {
    return { wallet, from, staked: 0, tracked: Math.max(now, from), last: now, staking };
  }
  const gap = now - prev.last;
  const add = staking && prev.staking && gap > 0 && gap <= MAX_SAMPLE_GAP ? gap : 0;
  return { ...prev, staked: prev.staked + add, last: now, staking };
}

function loadTrack() {
  try {
    const v = JSON.parse(fs.readFileSync(trackFile(), 'utf8'));
    if (typeof v.wallet === 'string' && ['from', 'staked', 'tracked', 'last'].every((k) => Number.isFinite(v[k]))) return v;
  } catch { /* none yet */ }
  return null;
}

async function trackStaking() {
  stakeTrack = loadTrack();
  // Left by 1.0.4, which counted from the last restart
  try { if (SETTINGS_DIR) fs.rmSync(path.join(SETTINGS_DIR, 'staking-since.json'), { force: true }); } catch { /* not ours to remove */ }
  for (;;) {
    try {
      const s = await cachedStaking();
      if (s.state === 'running') {
        const now = Math.floor(Date.now() / 1000);
        stakeTrack = s.wallet ? nextTrack(stakeTrack, s.name, s.start && s.start.from, s.staking, now) : null;
        if (trackFile()) {
          try {
            if (stakeTrack) fs.writeFileSync(trackFile(), JSON.stringify(stakeTrack));
            else fs.rmSync(trackFile(), { force: true });
          } catch { /* the folder is not writable: kept in memory only */ }
        }
      }
    } catch { /* node not up yet: keep what we had */ }
    await sleep(SAMPLE_MS);
  }
}

async function staking() {
  const name = await currentWallet();
  if (name == null) return { state: 'running', wallet: false };
  const [[info, winfo, balances, reserve, transactions, unspent], [chain]] = await Promise.all([
    rpcSettled([
      ['getstakinginfo'], ['getwalletinfo'], ['getbalances'], ['reservebalance'],
      ['listtransactions', ['*', TRANSACTIONS_READ, 0, true]],
      // Every coin, stake rewards still maturing included
      ['listunspent', [0, 9999999, [], true, { include_immature_coinbase: true }]],
    ], name),
    // Not in the wallet's batch: there the node answers it "Node context not found"
    rpcSettled([['getblockchaininfo']]),
  ]);
  throwIfWarmingUp([info, winfo]);
  if (!info.ok) throw new RpcError(info.code, info.message);
  const s = info.value;
  const mine = balances.ok ? balances.value.mine : {};
  const settings = readSettings().values;
  const net = chain.ok ? chain.value.chain : s.chain;
  const stakeDepth = STAKE_DEPTH[net] ?? 10;
  const utxos = unspent.ok && Array.isArray(unspent.value) ? unspent.value : [];
  const rewards = stakeRewards(transactions.ok && Array.isArray(transactions.value) ? transactions.value : []);
  let start = null;
  const height = chain.ok ? maturedHeight(utxos, stakeDepth, chain.value.blocks) : null;
  if (height != null) {
    start = stakeStart(await blockTime(height).catch(() => null), rewards.recent.length ? rewards.recent[0].time : null);
  }
  const track = stakeTrack && start && stakeTrack.wallet === name && stakeTrack.from === start.from ? stakeTrack : null;
  return {
    state: 'running',
    wallet: true,
    name,
    enabled: Boolean(s.enabled),
    staking: Boolean(s.staking),
    weight: s.weight ?? 0,
    netWeight: s.netstakeweight ?? 0,
    expectedTime: s.expectedtime ?? 0,
    difficulty: s.difficulty ?? null,
    searchInterval: s['search-interval'] ?? null,
    synced: chain.ok ? !chain.value.initialblockdownload : null,
    balance: mine.trusted ?? null,
    maturing: (mine.stake || 0) + (mine.immature || 0),
    reserve: reserve.ok ? Number(reserve.value.amount) || 0 : null,
    donation: settings.donatetodevfund,
    stakeDepth,
    start,
    staked: track ? { seconds: track.staked, tracked: track.tracked } : null,
    maturity: unspent.ok ? maturity(utxos, stakeDepth) : null,
    ...encryptionOf(winfo.ok ? winfo.value : null),
    rewards,
  };
}

// How long an unlock lasts. The last is "until the node restarts": the node forgets the unlock at
// every start in any case.
const UNLOCK_SECONDS = [600, 3600, 86400, 100_000_000];
const UNTIL_RESTART = 100_000_000;
const MIN_PASSPHRASE = 8;
const RPC_PASSPHRASE_INCORRECT = -14;

const isText = (v, max = 1024) => typeof v === 'string' && v.length > 0 && v.length <= max;

// BLK as typed: up to 8 decimals. Kept as a string to the node, so no float rounding on the way.
const AMOUNT = /^(?:0|[1-9]\d{0,10})(?:\.\d{1,8})?$/;
const RPC_INSUFFICIENT_FUNDS = -6;
const coin = (n) => Math.round(n * 1e8) / 1e8;

async function checkAddress(name, address) {
  if (!isText(address, 100)) return null;
  const [v] = await walletRpc([['getaddressinfo', [address.trim()]]], undefined, name).catch((e) => {
    if (e instanceof RpcError && e.code === -5) return [null];
    throw e;
  });
  return v && v.address ? v : null;
}

// Runs fn with the wallet able to sign, and leaves it as it was. A locked wallet is unlocked for
// the call and locked after it. One unlocked for staking only cannot sign, so it is unlocked fully
// for the call and then unlocked for staking again, or it would stop staking.
async function withSigning(name, passphrase, fn) {
  const [info] = await walletRpc([['getwalletinfo']], undefined, name);
  const { encryption } = encryptionOf(info);
  if (encryption === 'none' || encryption === 'unlocked') return fn();
  if (!isText(passphrase)) return [400, { error: 'Enter the wallet passphrase.' }];
  await walletRpc([['walletpassphrase', [passphrase, 120]]], undefined, name);
  try {
    return await fn();
  } finally {
    const restore = encryption === 'staking' ? ['walletpassphrase', [passphrase, UNTIL_RESTART, true]] : ['walletlock'];
    await walletRpc([restore], undefined, name).catch(() => {});
  }
}

// What a send costs, without signing or sending anything. fundrawtransaction picks the coins and
// the fee as sendtoaddress would. "Everything" has the node take the fee out of the amount.
async function sendQuote(name, address, amount, all) {
  if (all) {
    const [balances] = await walletRpc([['getbalances']], undefined, name);
    const balance = balances.mine.trusted;
    if (!(balance > 0)) return { error: 'The wallet has nothing it can spend yet.' };
    const [raw] = await walletRpc([['createrawtransaction', [[], { [address]: balance.toFixed(8) }]]], undefined, name);
    const [funded] = await walletRpc([['fundrawtransaction', [raw, { subtractFeeFromOutputs: [0] }]]], undefined, name);
    return { amount: balance, fee: funded.fee, receives: coin(balance - funded.fee), estimate: false };
  }
  const [raw] = await walletRpc([['createrawtransaction', [[], { [address]: amount }]]], undefined, name);
  const [funded] = await walletRpc([['fundrawtransaction', [raw]]], undefined, name);
  return { amount: Number(amount), fee: funded.fee, receives: Number(amount), estimate: false };
}

async function sendInput({ address, amount, all }) {
  if (!isText(address, 100)) return { error: 'That is not a Blackcoin address.' };
  const [v] = await rpcBatch([['validateaddress', [address.trim()]]]);
  if (!v || !v.isvalid) return { error: 'That is not a Blackcoin address.' };
  if (all) return { address: v.address, all: true };
  const text = typeof amount === 'string' ? amount.trim() : '';
  if (!AMOUNT.test(text) || !(Number(text) > 0)) return { error: 'Enter an amount in BLK, up to 8 decimal places.' };
  return { address: v.address, amount: text, all: false };
}

// The private key of one of the wallet's addresses, derived from the wallet's private
// descriptors: the one whose path leads to the address's hdkeypath and gives the public key the
// node holds for the address. A key that matches nothing is never shown.
async function addressKey(name, info) {
  if (!info.hdkeypath || !info.pubkey) {
    return { error: 'This address has no key of its own to show (it is not a single-key address from this wallet\'s seed).' };
  }
  const [list] = await walletRpc([['listdescriptors', [true]]], undefined, name);
  for (const d of (list.descriptors || []).filter((x) => x.range)) {
    let key;
    try { key = keys.deriveFromDescriptor(d.desc, info.hdkeypath); } catch { continue; }
    if (keys.publicKey(key).toString('hex') !== info.pubkey) continue;
    const [chain] = await rpcBatch([['getblockchaininfo']]);
    return { key: keys.wif(key, keys.WIF_PREFIX[chain.chain] ?? 239) };
  }
  return { error: 'The key of that address was not found among the wallet\'s keys.' };
}

// A key typed in, such as one from dumpprivkey in an older Blackcoin wallet: added as combo(),
// which covers every address the key has, then the chain is rescanned for its coins. A rescan of
// the whole chain takes a long time; it runs on in the node after the request returns.
const WIF = /^[1-9A-HJ-NP-Za-km-z]{51,52}$/;
let importRunning = null;

async function importKey(name, wif) {
  const [info] = await rpcBatch([['getdescriptorinfo', [`combo(${wif})`]]]);
  const desc = `combo(${wif})#${info.checksum}`;
  importRunning = walletRpc([['importdescriptors', [[{ desc, timestamp: 0, label: 'Imported' }]]]], 24 * 3600 * 1000, name)
    .then(([r]) => { if (r && r[0] && !r[0].success) console.error('import:', r[0].error && r[0].error.message); })
    .catch((e) => console.error(`import: ${e.message}`))
    .finally(() => { importRunning = null; });
  // The key is added before the rescan starts; once the wallet reports scanning, it has taken
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    if (!importRunning) break;
    const [w] = await walletRpc([['getwalletinfo']], undefined, name).catch(() => [null]);
    if (w && w.scanning) break;
  }
  return { ok: true };
}

// Each returns [status, body]. A passphrase or key is passed to the node and dropped: never
// logged, stored or sent back.
const WALLET_ACTIONS = {
  // A descriptor wallet, loaded at every start. With a passphrase it is encrypted from the start.
  async create({ passphrase }) {
    if (passphrase != null && passphrase !== '' && (!isText(passphrase) || passphrase.length < MIN_PASSPHRASE)) {
      return [400, { error: `The passphrase needs at least ${MIN_PASSPHRASE} characters.` }];
    }
    if (restoreRunning) return [409, { error: 'A wallet is being restored.' }];
    if ((await currentWallet()) != null) return [400, { error: 'This node already has a wallet.' }];
    await rpcBatch([['createwallet', [WALLET_NAME, false, false, passphrase || '', false, true, true]]], 60000);
    return [200, { ok: true }];
  },

  async address(_, name) {
    const [address] = await walletRpc([['getnewaddress']], undefined, name);
    return [200, { address }];
  },

  // staking: unlock only to stake. That is what a staking node wants to stay in: the wallet
  // keeps staking, and nothing can send from it without the passphrase.
  async unlock({ passphrase, seconds, staking: forStaking }, name) {
    if (!isText(passphrase)) return [400, { error: 'Enter the wallet passphrase.' }];
    if (forStaking === true) {
      await walletRpc([['walletpassphrase', [passphrase, UNTIL_RESTART, true]]], undefined, name);
      return [200, { ok: true }];
    }
    if (!UNLOCK_SECONDS.includes(seconds)) return [400, { error: 'Choose how long to keep it unlocked.' }];
    await walletRpc([['walletpassphrase', [passphrase, seconds, false]]], undefined, name);
    return [200, { ok: true }];
  },

  async lock(_, name) {
    await walletRpc([['walletlock']], undefined, name);
    return [200, { ok: true }];
  },

  // A descriptor wallet is encrypted in place, with no restart, and ends up locked. It keeps its
  // keys but gets a new seed for new addresses, so earlier backups do not cover those.
  async encrypt({ passphrase }, name) {
    if (!isText(passphrase) || passphrase.length < MIN_PASSPHRASE) {
      return [400, { error: `The passphrase needs at least ${MIN_PASSPHRASE} characters.` }];
    }
    await walletRpc([['encryptwallet', [passphrase]]], 120000, name);
    return [200, { ok: true }];
  },

  async passphrase({ old, passphrase }, name) {
    if (!isText(old)) return [400, { error: 'Enter the current passphrase.' }];
    if (!isText(passphrase) || passphrase.length < MIN_PASSPHRASE) {
      return [400, { error: `The new passphrase needs at least ${MIN_PASSPHRASE} characters.` }];
    }
    await walletRpc([['walletpassphrasechange', [old, passphrase]]], 120000, name);
    return [200, { ok: true }];
  },

  async quote(body, name) {
    const input = await sendInput(body);
    if (input.error) return [400, input];
    const q = await sendQuote(name, input.address, input.amount, input.all);
    return q.error ? [400, q] : [200, { address: input.address, ...q }];
  },

  // "Everything" subtracts the fee from the amount, so the wallet ends up empty
  async send({ passphrase, ...body }, name) {
    const input = await sendInput(body);
    if (input.error) return [400, input];
    return withSigning(name, passphrase, async () => {
      const amount = input.all ? (await walletRpc([['getbalances']], undefined, name))[0].mine.trusted : input.amount;
      if (!(Number(amount) > 0)) return [400, { error: 'The wallet has nothing it can spend yet.' }];
      const value = typeof amount === 'number' ? amount.toFixed(8) : amount;
      const [txid] = await walletRpc([['sendtoaddress', [input.address, value, '', '', input.all]]], undefined, name);
      const [tx] = await walletRpc([['gettransaction', [txid]]], undefined, name);
      return [200, { txid, fee: tx && tx.fee != null ? -tx.fee : null }];
    });
  },

  // One address's private key, for importprivkey or Electrum. Sent back once and kept nowhere.
  async key({ address, passphrase }, name) {
    const info = await checkAddress(name, address);
    if (!info) return [400, { error: 'That is not a Blackcoin address.' }];
    if (!info.ismine) return [400, { error: 'This wallet does not hold the key to that address.' }];
    return withSigning(name, passphrase, async () => {
      const r = await addressKey(name, info);
      return r.error ? [400, r] : [200, { address: info.address, key: r.key }];
    });
  },

  async import({ key, passphrase }, name) {
    const wif = typeof key === 'string' ? key.trim() : '';
    if (!WIF.test(wif)) return [400, { error: 'That does not look like a private key (WIF, 51 or 52 characters).' }];
    if (importRunning) return [409, { error: 'An import is still scanning the chain. Wait for it to finish.' }];
    return withSigning(name, passphrase, async () => [200, await importKey(name, wif)]);
  },

  // Staking on or off now; the Settings page's value is kept in step for later starts
  async staking({ on }, name) {
    if (typeof on !== 'boolean') return [400, { error: 'Expected on or off.' }];
    const [r] = await walletRpc([['staking', [on]]], undefined, name);
    if (r && r.error) return [400, { error: r.error }];
    return [200, { staking: r ? r.staking : on }];
  },
};

// Actions that work without a wallet
const NO_WALLET = new Set(['create']);

function walletError(e) {
  if (e.code === RPC_PASSPHRASE_INCORRECT) return 'That is not the wallet\'s passphrase.';
  if (e.code === -12) return 'The wallet has run out of new addresses while locked. Unlock it, and it makes more.';
  if (e.code === RPC_INSUFFICIENT_FUNDS || /insufficient funds/i.test(e.message)) return 'The wallet cannot spend that much with the fee on top. Stake rewards count once they have matured.';
  if (e.code === -13) return 'The wallet is locked. Enter its passphrase.';
  if (/staking only/i.test(e.message)) return 'The wallet is unlocked for staking only. Enter its passphrase.';
  if (e.code === RPC_WALLET_NOT_FOUND || e.code === RPC_WALLET_NOT_SPECIFIED) return 'The node has no wallet loaded.';
  return e.message;
}

// Charts: the headers of the last 7 days, read once and then extended as blocks arrive
const SPACING = 64;
const KEEP = 7 * DAY;
const RANGES = { '24h': { span: DAY, bucket: 1800 }, '7d': { span: 7 * DAY, bucket: 7200 } };
const CHUNK = 1000;
let history = []; // [{height, hash, time, diff, pos}] by height
let syncing = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readHeaders(from, to) {
  return (await readRange(from, to, 60000)).reverse();
}

async function syncHistory() {
  const [tip] = await rpcBatch([['getblockcount']]);
  // A reorg replaced the newest blocks: drop them and read them again
  while (history.length) {
    const last = history[history.length - 1];
    const [hash] = last.height <= tip ? await rpcBatch([['getblockhash', [last.height]]]) : [null];
    if (hash === last.hash) break;
    history.splice(Math.max(0, history.length - 100));
  }
  const next = history.length ? history[history.length - 1].height + 1 : tip + 1;
  if (tip - next > 2 * KEEP / SPACING) history = [];
  for (let h = history.length ? next : tip + 1; h <= tip; h += CHUNK) {
    history.push(...await readHeaders(h, Math.min(tip, h + CHUNK - 1)));
  }
  const keepFrom = () => (history.length ? history[history.length - 1].time - KEEP - RANGES['7d'].bucket : 0);
  if (!history.length) history = await readHeaders(Math.max(0, tip - CHUNK + 1), tip);
  while (history[0].height > 0 && history[0].time > keepFrom()) {
    const to = history[0].height - 1;
    history.unshift(...await readHeaders(Math.max(0, to - CHUNK + 1), to));
  }
  const cut = history.findIndex((p) => p.time >= keepFrom() - 3600);
  if (cut > 0) history.splice(0, cut);
}

function refreshHistory() {
  if (!syncing) syncing = syncHistory().finally(() => { syncing = null; });
  return syncing;
}

async function historyFor(span, end) {
  const [chain] = await rpcBatch([['getblockchaininfo']]);
  if (chain.initialblockdownload || chain.blocks < chain.headers - 1) return { state: 'syncing' };
  const done = await Promise.race([refreshHistory().then(() => true, () => false), sleep(4000).then(() => false)]);
  const covered = history.length > 0 && (done || history[0].time <= end - span || history[0].height === 0);
  if (covered) return null;
  const reached = history.length ? end - history[0].time : 0;
  return { state: 'loading', progress: Math.max(0, Math.min(0.99, reached / span)) };
}

async function charts(rangeName) {
  const { span, bucket } = RANGES[rangeName];
  const end = Math.floor(Date.now() / 1000 / bucket) * bucket;
  const start = end - span;
  const pending = await historyFor(span, end);
  if (pending) return pending;
  const buckets = [];
  for (let t = start; t < end; t += bucket) buckets.push({ t, blocks: 0, pos: 0, diff: 0 });
  for (const p of history) {
    if (p.time < start || p.time >= end) continue;
    const b = buckets[Math.floor((p.time - start) / bucket)];
    b.blocks++;
    if (p.pos) { b.pos++; b.diff += p.diff; }
  }
  return {
    state: 'running',
    range: rangeName,
    bucket,
    targetSpacing: SPACING,
    stats: blockStats(history, start, end),
    buckets: buckets.map((b) => ({
      t: b.t,
      blocks: b.blocks,
      weight: stakeWeight(b.diff, bucket),
      difficulty: b.pos ? b.diff / b.pos : null,
    })),
  };
}

// The network tile: the staking difficulty, which works while syncing, and block counts and
// stake weight over 24 hours and 7 days, which need the chart history
async function network() {
  const [diff] = await rpcBatch([['getdifficulty']]);
  const now = Math.floor(Date.now() / 1000);
  const pending = await historyFor(KEEP, now);
  const result = { state: 'running', difficulty: typeof diff === 'object' ? diff['proof-of-stake'] : diff };
  if (pending) return { ...result, windows: null, windowsState: pending.state, progress: pending.progress ?? null };
  return { ...result, windows: { '24h': blockStats(history, now - DAY, now + 1), '7d': blockStats(history, now - KEEP, now + 1) } };
}

// Settings page: writes SETTINGS_DIR/settings.conf, which the node image reads at each start,
// then stops the node over RPC; its entrypoint starts it again with the new settings.
const SETTINGS_DIR = process.env.SETTINGS_DIR || '';
const SETTINGS_FILE = SETTINGS_DIR && path.join(SETTINGS_DIR, 'settings.conf');
// Only requests from these may change settings: comma-separated host names, or `gateway` for the
// container's default gateway. On umbrelOS the proxy with the login runs on the host, so its
// requests arrive from the gateway; other containers connect from their own addresses.
const TRUSTED_PROXY = (process.env.TRUSTED_PROXY || '').split(',').map((s) => s.trim()).filter(Boolean);
const MEMORY_MIB = Math.floor(os.totalmem() / 2 ** 20);
const SETTINGS = [
  { key: 'staking', bool: true, def: 1 },
  // The node's own default gives 20% of stake rewards to the Blackcoin development fund
  { key: 'donatetodevfund', min: 0, max: 95, def: 20 },
  { key: 'reservebalance', min: 0, max: 100_000_000, def: 0 },
  { key: 'listen', bool: true, def: 1 },
  { key: 'maxconnections', min: 8, max: 1000, def: 125 },
  { key: 'maxuploadtarget', min: 0, max: 10_000_000, def: 0 },
  { key: 'blocksonly', bool: true, def: 0 },
  { key: 'dbcache', min: 100, max: Math.max(1000, Math.floor(MEMORY_MIB / 2)), def: 1000 },
  { key: 'maxmempool', min: 5, max: 2000, def: 300 },
];

function readSettings() {
  const values = Object.fromEntries(SETTINGS.map((s) => [s.key, s.def]));
  let saved = false;
  try {
    for (const line of fs.readFileSync(SETTINGS_FILE, 'utf8').split('\n')) {
      const m = /^([a-z]+)=(\d+)$/.exec(line.trim());
      if (m && m[1] in values) values[m[1]] = Number(m[2]);
    }
    saved = true;
  } catch { /* not saved yet: the defaults apply */ }
  return { values, saved };
}

function settingsInfo() {
  if (!SETTINGS_FILE) return { enabled: false };
  const { values, saved } = readSettings();
  return {
    enabled: true,
    saved,
    values,
    limits: Object.fromEntries(SETTINGS.map((s) => [s.key, s.bool ? { bool: true, def: s.def } : { min: s.min, max: s.max, def: s.def }])),
    memoryMib: MEMORY_MIB,
  };
}

function writeSettings(values) {
  const lines = ['# Written by the dashboard\'s Settings page. Read by the node at each start.'];
  for (const s of SETTINGS) lines.push(`${s.key}=${values[s.key]}`);
  const tmp = `${SETTINGS_FILE}.tmp`;
  fs.writeFileSync(tmp, lines.join('\n') + '\n', { mode: 0o644 });
  fs.renameSync(tmp, SETTINGS_FILE);
}

async function saveSettings(input) {
  if (!input || typeof input !== 'object') return 'Expected the settings as JSON.';
  const values = {};
  for (const s of SETTINGS) {
    const v = input[s.key];
    if (s.bool ? v !== 0 && v !== 1 : !Number.isInteger(v) || v < s.min || v > s.max) {
      return s.bool ? `${s.key} must be on or off.` : `${s.key} must be a whole number from ${s.min} to ${s.max}.`;
    }
    values[s.key] = v;
  }
  try {
    writeSettings(values);
  } catch (e) {
    if (e.code === 'EACCES' || e.code === 'EPERM') return `The settings folder cannot be written (${SETTINGS_DIR}). Restarting the app fixes this.`;
    throw e;
  }
  await rpcBatch([['stop']]);
  return null;
}

// The staking switch on the Staking tab also keeps the setting, so a restart does not undo it
function keepStakingSetting(on) {
  if (!SETTINGS_FILE) return;
  try {
    writeSettings({ ...readSettings().values, staking: on ? 1 : 0 });
  } catch (e) {
    console.error(`settings: ${e.code || e.message}`);
  }
}

function defaultGateway() {
  try {
    for (const line of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const [, dest, gw] = line.trim().split(/\s+/);
      if (dest === '00000000' && gw && gw !== '00000000') {
        const n = parseInt(gw, 16);
        return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24].join('.');
      }
    }
  } catch { /* not Linux */ }
  return null;
}

async function trustedClient(req) {
  if (!TRUSTED_PROXY.length) return true;
  const peer = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  for (const name of TRUSTED_PROXY) {
    if (name === 'gateway') {
      if (peer === defaultGateway()) return true;
      continue;
    }
    try {
      const addrs = await dns.lookup(name, { all: true });
      if (addrs.some((a) => a.address.replace(/^::ffff:/, '') === peer)) return true;
    } catch { /* not on this network */ }
  }
  return false;
}

// The body of a POST that changes something, or undefined once a refusal has been sent. A form
// on another site cannot send JSON, and a script there is stopped by the Origin check; other
// containers on the Umbrel's network are stopped by the trusted-proxy check.
async function trustedJson(req, res, what) {
  const origin = req.headers.origin;
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')
      || (origin && (() => { try { return new URL(origin).host !== req.headers.host; } catch { return true; } })())) {
    sendJson(res, 403, { error: 'Refused.' });
    return undefined;
  }
  if (!await trustedClient(req)) {
    sendJson(res, 403, { error: `${what} only through the app's own page.` });
    return undefined;
  }
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 4096) {
      sendJson(res, 413, { error: 'Too large.' });
      return undefined;
    }
  }
  try { return JSON.parse(body); } catch { return null; }
}

async function settingsPost(req, res) {
  if (!SETTINGS_FILE) return sendJson(res, 404, { error: 'Settings are not enabled.' });
  const input = await trustedJson(req, res, 'Settings can be changed');
  if (input === undefined) return;
  try {
    const error = await saveSettings(input);
    sendJson(res, error ? 400 : 200, error ? { error } : { ok: true });
  } catch (e) {
    console.error(e);
    sendJson(res, 500, { error: e instanceof RpcError ? `Saved, but the node could not be restarted: ${e.message}` : 'The settings could not be saved.' });
  }
}

// One wallet change at a time: two at once (an unlock while a lock runs, say) could leave the
// wallet locked or unlocked other than as asked.
let walletBusy = false;

async function walletPost(req, res, action) {
  const fn = Object.hasOwn(WALLET_ACTIONS, action) ? WALLET_ACTIONS[action] : null;
  if (!fn) return sendJson(res, 404, { error: 'Not found.' });
  const input = await trustedJson(req, res, 'The wallet can be changed');
  if (input === undefined) return;
  if (walletBusy) return sendJson(res, 409, { error: 'Another wallet change is still running. Try again in a moment.' });
  walletBusy = true;
  try {
    const name = NO_WALLET.has(action) ? null : await currentWallet();
    if (!NO_WALLET.has(action) && name == null) return sendJson(res, 400, { error: 'The node has no wallet yet. Create one first.' });
    const [code, body] = await fn(input && typeof input === 'object' ? input : {}, name);
    if (action === 'staking' && code === 200) keepStakingSetting(body.staking);
    sendJson(res, code, body);
  } catch (e) {
    if (e instanceof RpcError) {
      // Each wrong guess costs a second, on top of the node's own key stretching
      if (e.code === RPC_PASSPHRASE_INCORRECT) await sleep(1000);
      sendJson(res, 400, { error: walletError(e) });
    } else {
      console.error(`wallet ${action}: ${e && e.name}`);
      sendJson(res, 500, { error: 'Internal error.' });
    }
  } finally {
    walletBusy = false;
    cachedWallet.invalidate();
    cachedStaking.invalidate();
  }
}

// Backup and restore pass the wallet file through a folder both containers mount: the node
// writes a backup there for the page to send, and restores from a file the page put there. Files
// are removed once used, and any left over are removed at the next start.
const TRANSFER_DIR = process.env.TRANSFER_DIR || '';
// The same folder as the node sees it, if it mounts it elsewhere
const NODE_TRANSFER_DIR = process.env.NODE_TRANSFER_DIR || TRANSFER_DIR;
const MAX_RESTORE_BYTES = 1024 * 2 ** 20;
const transferName = () => `wallet-${crypto.randomBytes(12).toString('hex')}.dat`;
let restoreRunning = null; // { since } while the node restores
let restoreError = null; // why the last restore failed, until the next attempt

function clearTransfers() {
  if (!TRANSFER_DIR) return;
  try {
    for (const f of fs.readdirSync(TRANSFER_DIR)) if (/^wallet-[0-9a-f]+\.dat$/.test(f)) fs.rmSync(path.join(TRANSFER_DIR, f), { force: true });
  } catch { /* not there yet */ }
}

// The whole wallet as the node's backupwallet writes it: every key and address, with labels and
// history. An encrypted wallet's backup is encrypted with the same passphrase; an unencrypted
// one is sent only when the page confirms that is understood.
async function walletBackup(req, res) {
  if (!TRANSFER_DIR) return sendJson(res, 404, { error: 'Backups are not enabled.' });
  const input = await trustedJson(req, res, 'The wallet can be backed up');
  if (input === undefined) return;
  if (walletBusy) return sendJson(res, 409, { error: 'Another wallet change is still running. Try again in a moment.' });
  walletBusy = true;
  const file = transferName();
  try {
    const name = await currentWallet();
    if (name == null) return sendJson(res, 400, { error: 'The node has no wallet yet.' });
    const [info] = await walletRpc([['getwalletinfo']], undefined, name);
    if (encryptionOf(info).encryption === 'none' && !(input && input.unencrypted === true)) {
      return sendJson(res, 400, { error: 'The wallet is not encrypted: confirm that the backup holds its keys as they are.' });
    }
    await walletRpc([['backupwallet', [path.posix.join(NODE_TRANSFER_DIR, file)]]], 300000, name);
    const data = fs.readFileSync(path.join(TRANSFER_DIR, file));
    const day = new Date().toISOString().slice(0, 10);
    send(res, 200, 'application/octet-stream', data, {
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="blackcoin-wallet-${day}.dat"`,
    });
  } catch (e) {
    if (e instanceof RpcError) sendJson(res, 400, { error: walletError(e) });
    else {
      console.error(`wallet backup: ${e.code || e.name}`);
      sendJson(res, 500, { error: e.code === 'ENOENT' || e.code === 'EACCES' ? 'The node wrote the backup where the dashboard cannot read it. Restarting the app fixes this.' : 'Internal error.' });
    }
  } finally {
    fs.rmSync(path.join(TRANSFER_DIR, file), { force: true });
    walletBusy = false;
  }
}

// A backup uploaded from the page, restored as the node's wallet with restorewallet. Only while
// the node has none. The node then reads the chain from where the backup left off, which can take
// hours for an old one; the page shows that it is restoring until then.
async function walletRestore(req, res) {
  if (!TRANSFER_DIR) return sendJson(res, 404, { error: 'Restoring is not enabled.' });
  // A form on another site cannot send this type, and a script there is stopped by the Origin check
  const origin = req.headers.origin;
  if (!/^application\/octet-stream\b/.test(req.headers['content-type'] || '')
      || (origin && (() => { try { return new URL(origin).host !== req.headers.host; } catch { return true; } })())) {
    return sendJson(res, 403, { error: 'Refused.' });
  }
  if (!await trustedClient(req)) return sendJson(res, 403, { error: 'The wallet can be restored only through the app\'s own page.' });
  if (walletBusy || restoreRunning) return sendJson(res, 409, { error: 'Another wallet change is still running. Try again in a moment.' });
  walletBusy = true;
  const file = transferName();
  const local = path.join(TRANSFER_DIR, file);
  let started = false;
  try {
    if ((await currentWallet()) != null) return sendJson(res, 400, { error: 'This node already has a wallet.' });
    let size = 0;
    const out = await fs.promises.open(local, 'w', 0o600);
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_RESTORE_BYTES) return sendJson(res, 413, { error: 'That file is too large to be a wallet backup.' });
        await out.write(chunk);
      }
    } finally {
      await out.close();
    }
    if (!size) return sendJson(res, 400, { error: 'Choose the backup file first.' });
    restoreError = null;
    restoreRunning = { since: Date.now() };
    started = true;
    const done = rpcBatch([['restorewallet', [WALLET_NAME, path.posix.join(NODE_TRANSFER_DIR, file), true]]], 7 * 24 * 3600 * 1000)
      // The node's own words: why a file is not a wallet it can use
      .then(() => null, (e) => e.message)
      .then((error) => {
        if (error) console.error(`wallet restore: ${error}`);
        restoreError = error;
        restoreRunning = null;
        fs.rmSync(local, { force: true });
        cachedWallet.invalidate();
        cachedStaking.invalidate();
        return error;
      });
    // A file that is not a wallet fails at once; a good one is copied in and then catches up
    const early = await Promise.race([done, sleep(5000).then(() => undefined)]);
    if (early) return sendJson(res, 400, { error: early });
    sendJson(res, 200, { ok: true, restoring: early === undefined });
  } catch (e) {
    console.error(`wallet restore: ${e.code || e.name}`);
    sendJson(res, 500, { error: 'The backup could not be saved for the node to read. Restarting the app fixes this.' });
  } finally {
    if (!started) fs.rmSync(local, { force: true });
    walletBusy = false;
    cachedWallet.invalidate();
  }
}

// Peers running the Blackcoin 30.x daemon, which follows a separate chain, are banned. Its
// operator runs many nodes in neighbouring addresses, so the ban covers the /24 (IPv6: /48). A
// banned address is never dialled again and is refused inbound, and the ban list outlives
// restarts. Onion and I2P peers have no IP to ban, so they are only disconnected.
const REFUSED_AGENT = /^\/Blackcoin:30\./;
const REFUSE_MS = 5000;
const BAN_SECONDS = 365 * 86400;

function peersToRefuse(peers) {
  return peers.filter((p) => REFUSED_AGENT.test(String(p.subver || ''))).map((p) => {
    const addr = String(p.addr || '');
    const v6 = /^\[([0-9a-f:]+)\]/i.exec(addr);
    const v4 = /^(\d+)\.(\d+)\.(\d+)\.\d+:\d+$/.exec(addr);
    let subnet = null;
    if (v4) subnet = `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
    else if (v6 && peerNetwork(p) === 'ipv6') subnet = `${v6[1]}/48`;
    return { id: p.id, subnet, agent: p.subver };
  });
}

async function refusePeers() {
  for (;;) {
    try {
      const [peers] = await rpcBatch([['getpeerinfo']]);
      for (const p of peersToRefuse(peers)) {
        // setban disconnects the peer too; disconnecting by id covers onion peers and a ban that
        // already existed (it fails with "already banned" then)
        const calls = [['disconnectnode', ['', p.id]]];
        if (p.subnet) calls.unshift(['setban', [p.subnet, 'add', BAN_SECONDS]]);
        await rpcSettled(calls);
        console.log(`Refused peer ${p.subnet || `#${p.id}`} running ${p.agent}`);
      }
    } catch { /* node not up yet */ }
    await sleep(REFUSE_MS);
  }
}

// Live updates: one watcher on the node for every open page, passed on as server-sent events
const clients = new Set();
const MAX_CLIENTS = 64;

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

let liveTip = null;
const WATCH_MS = 3000;

async function watchBlocks() {
  let tip = null;
  for (;;) {
    try {
      const [height, hash] = await rpcBatch([['getblockcount'], ['getbestblockhash']]);
      liveTip = { height, hash, at: Date.now() };
      if (tip && hash !== tip) {
        cachedStatus.invalidate();
        cachedBlocks.invalidate();
        cachedNetwork.invalidate();
        cachedStaking.invalidate();
        for (const c of Object.values(cachedCharts)) c.invalidate();
        broadcast('block', { height, hash });
      }
      tip = hash;
      await sleep(WATCH_MS);
    } catch {
      tip = null;
      await sleep(5000);
    }
  }
}

function events(req, res) {
  if (clients.size >= MAX_CLIENTS) return send(res, 503, 'text/plain', 'Too many open pages');
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
    ...SECURITY_HEADERS,
  });
  res.write('retry: 5000\n\n');
  clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
}

// Repeated page loads and several open tabs share one RPC round per interval. A thrown error is
// never kept.
function cached(fn, ms) {
  const lifetime = typeof ms === 'function' ? ms : () => ms;
  let at = 0;
  let live = 0;
  let pending = null;
  const get = () => {
    if (pending && Date.now() - at < live) return pending;
    at = Date.now();
    live = Infinity;
    pending = fn().then(
      (value) => { live = lifetime(value); return value; },
      (e) => { at = 0; live = 0; throw e; },
    );
    return pending;
  };
  get.invalidate = () => { at = 0; live = 0; };
  return get;
}
const cachedStatus = cached(status, 2000);

let lastStatus = null;
const STATUS_PATIENCE = 3000;

// /api/status. Once a reading is in hand, a busy node's page gets that one (marked busy, with the
// live height) after a few seconds instead of a blank page.
async function statusApi() {
  const round = cachedStatus().then((s) => { lastStatus = { status: s, at: Date.now() }; return s; });
  if (!lastStatus) return round;
  const timer = sleep(STATUS_PATIENCE).then(() => null);
  const s = await Promise.race([round, timer]);
  round.catch(() => {});
  if (s) return s;
  throw new RpcError('busy', 'The node is busy verifying blocks and has not answered yet.');
}

async function widgetStatus() {
  try {
    return await statusApi();
  } catch (e) {
    if (!(e instanceof RpcError && e.code === 'busy' && lastStatus)) throw e;
    const s = lastStatus.status;
    return liveTip ? { ...s, chain: { ...s.chain, blocks: Math.max(s.chain.blocks, liveTip.height) } } : s;
  }
}
const cachedBlocks = cached(latestBlocks, 5000);
const cachedWallet = cached(wallet, 5000);
const cachedStaking = cached(staking, 5000);
const cachedNetwork = cached(network, 15000);
const cachedCharts = Object.fromEntries(Object.keys(RANGES).map((r) => [r, cached(() => charts(r), 5000)]));

// Widgets for the umbrelOS home screen. Node facts and whether it stakes, not the balance: a
// balance on the home screen is more exposure than this page needs to create.
function splitUnits(n, units, step) {
  let i = 0;
  while (n >= step && i < units.length - 1) { n /= step; i++; }
  return { text: i === 0 || n >= 100 ? String(Math.round(n)) : n.toFixed(1), subtext: units[i] };
}
const bytesItem = (n) => splitUnits(n || 0, ['B', 'kB', 'MB', 'GB', 'TB'], 1000);

function stakingWidgetItem(st) {
  if (!st || st.state !== 'running') return { text: '–', subtext: '' };
  if (!st.wallet) return { text: 'No', subtext: 'wallet' };
  if (st.staking) return { text: 'Yes', subtext: 'staking' };
  return { text: 'No', subtext: !st.enabled ? 'switched off' : st.encryption === 'locked' ? 'locked' : 'not staking' };
}

async function widgetStats() {
  let s;
  try { s = await widgetStatus(); } catch { s = null; }
  const ok = s && s.state === 'running';
  let st = null;
  if (ok) {
    try { st = await Promise.race([cachedStaking(), sleep(3000).then(() => null)]); } catch { st = null; }
  }
  const dash = { text: '–', subtext: '' };
  return {
    type: 'four-stats',
    refresh: '5s',
    link: '',
    items: [
      { title: 'Connections', ...(ok ? { text: String(s.node.connections), subtext: 'peers' } : dash) },
      { title: 'Mempool', ...(ok ? bytesItem(s.mempool.bytes) : dash) },
      { title: 'Staking', ...stakingWidgetItem(st) },
      { title: 'Block', ...(ok ? { text: String(s.chain.blocks), subtext: s.chain.network } : dash) },
    ],
  };
}

async function widgetSync() {
  const widget = (text, progress, progressLabel) =>
    ({ type: 'text-with-progress', refresh: '2s', link: '', title: 'Blockchain sync', text, progress, progressLabel });
  let s;
  try { s = await widgetStatus(); } catch (e) {
    s = e instanceof RpcError ? { state: e.code === -28 || e.code === 'unreachable' ? 'starting' : e.code === 'busy' ? 'busy' : 'error', message: e.message } : null;
  }
  if (s && s.state === 'busy') return widget('Syncing', 0, liveTip ? `Block ${liveTip.height.toLocaleString('en-US')}` : 'Busy verifying blocks');
  if (!s || s.state === 'error') return widget('Error', 0, s ? s.message : 'Internal error.');
  if (s.state === 'starting') {
    const m = /(\d+)%\s*$/.exec(s.message || '');
    return widget('Starting', m ? Number(m[1]) / 100 : 0, (s.message || '').replace(/\s*\d+%\s*$/, ''));
  }
  const { blocks, headers, ibd, progress } = s.chain;
  if (ibd === false && blocks >= headers - 1) return widget('100%', 1, 'Synced');
  const pct = Math.floor((progress || 0) * 10000) / 100;
  return widget(`${pct}%`, pct / 100, `Block ${blocks.toLocaleString('en-US')} of ${headers.toLocaleString('en-US')}`);
}

const PUBLIC = path.join(__dirname, 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ttf': 'font/ttf', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
};
// Only the files present at start are served; nothing outside public/ can be named in a URL
const FILES = new Map();
(function collect(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collect(full);
    else FILES.set('/' + path.relative(PUBLIC, full).split(path.sep).join('/'), full);
  }
})(PUBLIC);

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function send(res, code, type, body, extra = {}) {
  res.writeHead(code, { 'Content-Type': type, ...SECURITY_HEADERS, ...extra });
  res.end(body);
}

function sendJson(res, code, value) {
  send(res, code, 'application/json; charset=utf-8', JSON.stringify(value), { 'Cache-Control': 'no-store' });
}

async function api(res, fn) {
  try {
    sendJson(res, 200, await fn());
  } catch (e) {
    if (e instanceof RpcError) {
      // A node that has not finished starting, one too busy to answer, and a real failure
      const state = e.code === RPC_IN_WARMUP || e.code === 'unreachable' ? 'starting'
        : e.code === 'busy' ? 'busy'
          : 'error';
      const busy = state === 'busy';
      const tip = busy && liveTip ? { height: liveTip.height, at: liveTip.at } : undefined;
      const last = busy && fn === statusApi && lastStatus ? lastStatus : undefined;
      sendJson(res, 200, { state, message: e.message, tip, last: last && last.status, lastAt: last && last.at });
    } else {
      console.error(e);
      sendJson(res, 500, { state: 'error', message: 'Internal error.' });
    }
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' && url.pathname === '/api/settings') return settingsPost(req, res);
  if (req.method === 'POST' && url.pathname === '/api/wallet-backup') return walletBackup(req, res);
  if (req.method === 'POST' && url.pathname === '/api/wallet-restore') return walletRestore(req, res);
  if (req.method === 'POST' && url.pathname.startsWith('/api/wallet/')) return walletPost(req, res, url.pathname.slice(12));
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', 'Method not allowed');
  if (url.pathname === '/api/settings') return sendJson(res, 200, settingsInfo());
  if (url.pathname === '/api/events') return events(req, res);
  if (url.pathname === '/api/charts') return api(res, cachedCharts[url.searchParams.get('range')] || cachedCharts['24h']);
  if (url.pathname === '/api/status') return api(res, statusApi);
  if (url.pathname === '/api/blocks') return api(res, cachedBlocks);
  if (url.pathname === '/api/network') return api(res, cachedNetwork);
  if (url.pathname === '/api/wallet') return api(res, cachedWallet);
  if (url.pathname === '/api/staking') return api(res, cachedStaking);
  if (url.pathname === '/api/connect') return sendJson(res, 200, CONNECT);
  if (url.pathname === '/api/widget/stats') return widgetStats().then((w) => sendJson(res, 200, w));
  if (url.pathname === '/api/widget/sync') return widgetSync().then((w) => sendJson(res, 200, w));
  const file = FILES.get(url.pathname === '/' ? '/index.html' : url.pathname);
  if (!file) return send(res, 404, 'text/plain', 'Not found');
  const type = TYPES[path.extname(file)] || 'application/octet-stream';
  // Page code is revalidated so an updated image takes effect at once; fonts and logos rarely change
  const cache = /\.(ttf|svg|png)$|globe-land\.json$/.test(file) ? 'public, max-age=86400' : 'no-cache';
  send(res, 200, type, fs.readFileSync(file), { 'Cache-Control': cache });
});

if (require.main === module) {
  // Started as root (the Umbrel app does this), only to hand the settings folder to the user the
  // server runs as: an app update has Docker create a new folder, owned by root. Then drops to it.
  if (process.getuid && process.getuid() === 0) {
    const [uid, gid] = (process.env.RUN_AS || '1000:1000').split(':').map(Number);
    if (SETTINGS_DIR) {
      fs.mkdirSync(SETTINGS_DIR, { recursive: true });
      fs.chownSync(SETTINGS_DIR, uid, gid);
      for (const f of [SETTINGS_FILE, trackFile()]) {
        try { fs.chownSync(f, uid, gid); } catch { /* not saved yet */ }
      }
    }
    if (TRANSFER_DIR) {
      fs.mkdirSync(TRANSFER_DIR, { recursive: true });
      fs.chownSync(TRANSFER_DIR, uid, gid);
    }
    process.setgroups([]);
    process.setgid(gid);
    process.setuid(uid);
  }
  clearTransfers();
  server.listen(PORT, () => console.log(`Blackcoin More dashboard on port ${PORT}, node RPC at ${RPC_BASE}`));
  watchBlocks();
  refusePeers();
  trackStaking();
  // Node as PID 1 ignores SIGTERM unless told otherwise; nothing here needs flushing
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
}

module.exports = {
  throwIfWarmingUp, cached, classifyFetchError, peerNetwork, splitUnits, server,
  encryptionOf, addressList, stakeRewards, stakeWeight, blockStats, stakingWidgetItem, peersToRefuse,
  explainWarnings, maturity, stakeStart, maturedHeight, nextTrack,
};
