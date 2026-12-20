'use strict';
// Run with: node --test
//
// The server's pure parts. Everything that talks to the node is left to a real node; what is
// worth testing here is the judgement calls and the key derivation.
const test = require('node:test');
const assert = require('node:assert');
const {
  throwIfWarmingUp, cached, classifyFetchError, peerNetwork, splitUnits,
  encryptionOf, addressList, stakeRewards, stakeWeight, blockStats, stakingWidgetItem, peersToRefuse,
  explainWarnings, maturity, stakeStart, maturedHeight, nextTrack,
} = require('./server.js');
const keys = require('./keys.js');
const { qrMatrix } = require('./public/qr.js');

test('stake weight: difficulty x 2^32 per second, x16 timestamps, x1.1429 as the node does', () => {
  assert.equal(stakeWeight(64, 64), 2 ** 32 * 16 * 1.1429);
  assert.equal(stakeWeight(10, 0), 0, 'no time, no rate');
});

test('block stats: counts in the window, weight from proof-of-stake blocks only', () => {
  const points = [
    { time: 99, diff: 5, pos: true }, // before the window
    { time: 100, diff: 2, pos: true },
    { time: 150, diff: 9, pos: false },
    { time: 170, diff: 4, pos: true },
    { time: 200, diff: 5, pos: true }, // at the end, which is exclusive
  ];
  const s = blockStats(points, 100, 200);
  assert.deepEqual({ ...s, weight: undefined }, { blocks: 3, pos: 2, seconds: 100, weight: undefined });
  assert.equal(s.weight, stakeWeight(6, 100));
});

test('encryption state: none, locked, fully unlocked, unlocked for staking only, run out', () => {
  assert.deepEqual(encryptionOf({ walletversion: 169900 }), { encryption: 'none', unlockedUntil: null });
  assert.deepEqual(encryptionOf({ unlocked_until: 0 }), { encryption: 'locked', unlockedUntil: null });
  const later = Math.floor(Date.now() / 1000) + 600;
  assert.deepEqual(encryptionOf({ unlocked_until: later }), { encryption: 'unlocked', unlockedUntil: later });
  assert.deepEqual(encryptionOf({ unlocked_until: later, unlocked_staking_only: true }), { encryption: 'staking', unlockedUntil: later });
  // A staking-only flag left over on a wallet that has locked again is still locked
  assert.equal(encryptionOf({ unlocked_until: 0, unlocked_staking_only: true }).encryption, 'locked');
  assert.equal(encryptionOf({ unlocked_until: Math.floor(Date.now() / 1000) - 5 }).encryption, 'locked');
});

test('addresses: given out ones held or not, change only while it holds, most held first', () => {
  const list = addressList(
    [{ address: 'A', amount: 0 }, { address: 'B', amount: 5 }],
    [{ address: 'B', amount: 2 }, { address: 'B', amount: 1.5 }, { address: 'C', amount: 10 }],
    [{ category: 'immature', address: 'M', amount: 1.5 }, { category: 'generate', address: 'M', amount: 1.5 }],
  );
  assert.deepEqual(list, [
    { address: 'C', blk: 10, maturing: 0 }, { address: 'B', blk: 3.5, maturing: 0 },
    { address: 'M', blk: 0, maturing: 1.5 }, { address: 'A', blk: 0, maturing: 0 },
  ]);
});

test('stake rewards: each coinstake once, by age, maturing and orphaned apart', () => {
  const now = 1_000_000;
  const r = stakeRewards([
    { category: 'immature', txid: 'a', vout: 1, amount: 1.2, blocktime: now - 100, blockheight: 9, confirmations: 3 },
    { category: 'immature', txid: 'a', vout: 1, amount: 1.2, blocktime: now - 100 }, // the same entry again
    { category: 'generate', txid: 'b', vout: 1, amount: 1.5, blocktime: now - 3 * 86400, blockheight: 5 },
    { category: 'generate', txid: 'c', vout: 1, amount: 2, blocktime: now - 20 * 86400 },
    { category: 'generate', txid: 'd', vout: 1, amount: 4, blocktime: now - 60 * 86400 },
    { category: 'orphan', txid: 'e', vout: 1, amount: 1.5, time: now - 50 },
    { category: 'receive', txid: 'f', vout: 0, amount: 100, blocktime: now - 10 },
    { category: 'send', txid: 'g', vout: 0, amount: -3, blocktime: now - 10 },
  ], now);
  assert.equal(r.count, 4);
  assert.equal(r.orphaned, 1);
  assert.equal(r.day, 1.2);
  assert.equal(r.week, 2.7);
  assert.equal(r.month, 4.7);
  assert.equal(r.total, 8.7);
  assert.equal(r.maturing, 1.2);
  assert.equal(r.first, now - 60 * 86400);
  assert.deepEqual(r.recent.map((x) => x.txid), ['a', 'b', 'c', 'd']);
  assert.deepEqual(r.recent[0], { txid: 'a', height: 9, time: now - 100, amount: 1.2, maturing: true, confirmations: 3 });
});

test('the home screen says why a wallet is not staking', () => {
  assert.deepEqual(stakingWidgetItem(null), { text: '–', subtext: '' });
  assert.deepEqual(stakingWidgetItem({ state: 'running', wallet: false }), { text: 'No', subtext: 'wallet' });
  assert.deepEqual(stakingWidgetItem({ state: 'running', wallet: true, staking: true }), { text: 'Yes', subtext: 'staking' });
  assert.equal(stakingWidgetItem({ state: 'running', wallet: true, enabled: false }).subtext, 'switched off');
  assert.equal(stakingWidgetItem({ state: 'running', wallet: true, enabled: true, encryption: 'locked' }).subtext, 'locked');
});

test('keys: BIP32 test vector 1, through the descriptor forms the wallet lists', () => {
  const m = 'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi';
  const m0h = 'xprv9uHRZZhk6KAJC1avXpDAp4MDc3sQKNxDiPvvkX8Br5ngLNv1TxvUxt4cV1rGL5hj6KCesnDYUhd7oWgT11eZG7XnxHrnYeSvkzY7d2bhkJ7';
  const m0h1 = 'xprv9wTYmMFdV23N2TdNG573QoEsfRrWKQgWeibmLntzniatZvR9BmLnvSxqu53Kw1UmYPxLgboyZQaXwTCg8MSY3H2EU4pWcQDnRnrVA1xe8fs';
  const want = keys.parseXprv(m0h1).key;
  // The master key with the path after it (as listdescriptors gives a wallet's own), and a key
  // with an origin above it, ' or h
  assert.ok(keys.deriveFromDescriptor(`wpkh(${m}/0h/*)#abcdefgh`, 'm/0h/1').equals(want));
  assert.ok(keys.deriveFromDescriptor(`wpkh([3442193e]${m}/0h/*)`, 'm/0h/1').equals(want));
  assert.ok(keys.deriveFromDescriptor(`wpkh([3442193e/0']${m0h}/*)`, "m/0'/1").equals(want));
  assert.equal(keys.publicKey(want).toString('hex'), '03501e454bf00751f24b1b489aa925215d66af2234e3891c3b21a52bedb3cd711c');
  assert.throws(() => keys.deriveFromDescriptor(`wpkh([3442193e/0h]${m0h}/*)`, 'm/1h/1'), /not under this descriptor/);
  assert.throws(() => keys.deriveFromDescriptor('wpkh(xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8/0/*)', 'm/0/1'));
});

test('keys: WIF with the compressed flag, prefix 153 on mainnet', () => {
  const key = Buffer.alloc(32, 7);
  const w = keys.wif(key, keys.WIF_PREFIX.main);
  const back = keys.unbase58check(w);
  assert.equal(back[0], 153);
  assert.ok(back.subarray(1, 33).equals(key));
  assert.equal(back[33], 1);
  assert.equal(w.length, 52);
  assert.throws(() => keys.unbase58check(w.slice(0, -1) + (w.endsWith('a') ? 'b' : 'a')), /checksum/);
});

test('QR: a bech32 address fits version 4, and the function patterns are where they belong', () => {
  const m = qrMatrix('blk1qw508d6qejxtdg4y5r3zarvary0c5xw7kj9wkd7');
  assert.equal(m.length, 33);
  for (const [x, y] of [[0, 0], [32, 0], [0, 32]]) assert.equal(m[y][x], true);
  assert.equal(m[1][1], false);
  assert.equal(m[m.length - 8][8], true);
  assert.throws(() => qrMatrix('w'.repeat(181)));
});

test('a peer’s network is derived when the node does not report it', () => {
  assert.equal(peerNetwork({ network: 'cjdns', addr: '1.2.3.4:15714' }), 'cjdns', 'what the node says wins');
  assert.equal(peerNetwork({ addr: 'abcdefghij234567.onion:15714' }), 'onion');
  assert.equal(peerNetwork({ addr: '[2a01:4f8::1]:15714' }), 'ipv6');
  assert.equal(peerNetwork({ addr: '203.0.113.9:15714' }), 'ipv4');
  assert.equal(peerNetwork({}), 'ipv4', 'no address at all does not throw');
});

test('Blackcoin 30.x peers are refused, by subnet where there is an IP', () => {
  const refused = peersToRefuse([
    { id: 1, addr: '209.200.239.108:35639', subver: '/Blackcoin:30.1.7/' },
    { id: 2, addr: '[2a01:4f8::1]:41000', subver: '/Blackcoin:30.0.0/' },
    { id: 3, addr: 'abcdefghij234567.onion:15714', network: 'onion', subver: '/Blackcoin:30.2.1/' },
    { id: 4, addr: '45.157.179.179:15714', subver: '/Blackcoin More:28.4.2/' },
    { id: 5, addr: '64.31.61.150:15714', subver: '/Blackcoin More:26.2.0/' },
    { id: 6, addr: '198.51.100.7:15714', subver: '/Blackcoin:3.0.1/' },
    { id: 7, addr: '198.51.100.8:15714', subver: '' },
  ]);
  assert.deepEqual(refused.map((p) => [p.id, p.subnet]), [[1, '209.200.239.0/24'], [2, '2a01:4f8::1/48'], [3, null]]);
});

test('warnings show once, and the fork warning is explained only on the right chain', () => {
  const fork = 'Warning: We do not appear to fully agree with our peers! You may need to upgrade, or other nodes may need to upgrade.';
  const other = 'This is a pre-release test build';
  const right = explainWarnings([fork, other, fork, ''], true);
  assert.equal(right.length, 2);
  assert.match(right[0], /Blackcoin 30\.x chain/);
  assert.equal(right[1], other);
  assert.deepEqual(explainWarnings([fork, fork], false), [fork], 'unexplained off the right chain');
});

test('widget numbers carry their own unit', () => {
  assert.deepEqual(splitUnits(0, ['B', 'kB'], 1000), { text: '0', subtext: 'B' });
  assert.deepEqual(splitUnits(999, ['B', 'kB'], 1000), { text: '999', subtext: 'B' });
  assert.deepEqual(splitUnits(1500, ['B', 'kB', 'MB'], 1000), { text: '1.5', subtext: 'kB' });
  assert.deepEqual(splitUnits(250_000, ['B', 'kB', 'MB'], 1000), { text: '250', subtext: 'kB' });
});

test('a node still starting is raised, not read as an answer', () => {
  const warming = { ok: false, code: -28, message: 'Loading block index...' };
  assert.throws(
    () => throwIfWarmingUp([{ ok: true, value: 1 }, warming]),
    (e) => e.code === -28 && /Loading block index/.test(e.message),
  );
  assert.doesNotThrow(() => throwIfWarmingUp([{ ok: false, code: -32601, message: 'Method not found' }]));
});

test('a cache round is shared, and its lifetime can depend on the result', async () => {
  let calls = 0;
  const once = cached(async () => ({ n: ++calls, ttl: 0 }), (v) => v.ttl);
  const [a, b] = await Promise.all([once(), once()]);
  assert.equal(calls, 1, 'two callers in the same round share one call');
  assert.equal(a.n, b.n);
  await once();
  assert.equal(calls, 2, 'a zero lifetime is asked again');

  let fails = 0;
  const failing = cached(async () => { fails++; throw new Error('nope'); }, () => 300000);
  await assert.rejects(failing());
  await assert.rejects(failing());
  assert.equal(fails, 2, 'a failure is never kept');
});

test('a node too busy to answer is not called absent', () => {
  const direct = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  assert.equal(classifyFetchError(direct).code, 'busy');
  const wrapped = Object.assign(new TypeError('fetch failed'), { cause: direct });
  assert.equal(classifyFetchError(wrapped).code, 'busy');
  assert.match(classifyFetchError(direct).message, /verifying blocks/);
  const refused = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED'), { name: 'Error' }),
  });
  assert.equal(classifyFetchError(refused).code, 'unreachable');
  assert.equal(classifyFetchError(undefined).code, 'unreachable');
});

test('maturity counts down from the most and least confirmed coins short of the depth', () => {
  assert.equal(maturity([], 500), null);
  assert.equal(maturity([{ confirmations: 500, amount: 1 }], 500), null);
  // The screenshot case: one coin at 323 confirmations
  assert.deepEqual(maturity([{ confirmations: 323, amount: 919.5074511 }], 500),
    { nextBlocks: 177, nextAmount: 919.5074511, lastBlocks: 177, amount: 919.5074511 });
  // Mature coins are left out; an unconfirmed one (0 or -1) waits the full depth
  assert.deepEqual(maturity([
    { confirmations: 600, amount: 5 }, { confirmations: 498, amount: 1 }, { confirmations: 498, amount: 2 },
    { confirmations: 10, amount: 3 }, { confirmations: -1, amount: 4 },
  ], 500), { nextBlocks: 2, nextAmount: 3, lastBlocks: 500, amount: 10 });
});

test('wait start: the later of the last reward and when the coins matured', () => {
  // Confirmations 600 at tip 1000: in block 401, at depth 500 from block 900
  assert.equal(maturedHeight([{ confirmations: 600 }, { confirmations: 520 }, { confirmations: 3 }], 500, 1000), 900);
  assert.equal(maturedHeight([{ confirmations: 499 }], 500, 1000), null, 'nothing mature');
  assert.equal(stakeStart(null, 50), null);
  assert.deepEqual(stakeStart(100, null), { from: 100, reward: false }, 'no reward yet');
  assert.deepEqual(stakeStart(100, 300), { from: 300, reward: true }, 'other coins kept staking after the reward');
  assert.deepEqual(stakeStart(400, 300), { from: 400, reward: false }, 'the reward used every coin, which matured again');
});

test('staking time: counts minutes staking at both ends, not gaps or other waits', () => {
  assert.equal(nextTrack(null, null, 100, true, 200), null);
  assert.equal(nextTrack(null, 'w', null, true, 200), null);
  let t = nextTrack(null, 'w', 100, true, 200);
  assert.deepEqual(t, { wallet: 'w', from: 100, staked: 0, tracked: 200, last: 200, staking: true });
  t = nextTrack(t, 'w', 100, true, 260);
  assert.equal(t.staked, 60);
  t = nextTrack(t, 'w', 100, false, 320); // stopped staking during this minute: not counted
  assert.equal(t.staked, 60);
  t = nextTrack(t, 'w', 100, true, 380); // started again: the minute before was not staking
  assert.equal(t.staked, 60);
  t = nextTrack(t, 'w', 100, true, 440);
  assert.equal(t.staked, 120);
  t = nextTrack(t, 'w', 100, true, 3000); // dashboard and node were down
  assert.equal(t.staked, 120);
  assert.equal(t.tracked, 200);
  const r = nextTrack(t, 'w', 2500, true, 3060); // a reward: a new wait
  assert.deepEqual([r.staked, r.from, r.tracked], [0, 2500, 3060]);
  assert.equal(nextTrack(t, 'other', 100, true, 3060).staked, 0, 'another wallet');
});
