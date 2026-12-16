'use strict';
// One address's private key from a descriptor wallet. Blackcoin More 28 has no dumpprivkey for
// these wallets, so the key is derived here (BIP32) from the private descriptor the address came
// from. The caller checks the result against the public key the node reports for the address.
const crypto = require('node:crypto');

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HARDENED = 0x80000000;

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const sha256d = (b) => sha256(sha256(b));

function base58Encode(buf) {
  let n = BigInt('0x' + (buf.toString('hex') || '0'));
  let out = '';
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  for (const byte of buf) { if (byte !== 0) break; out = '1' + out; }
  return out;
}

function base58Decode(s) {
  let n = 0n;
  for (const c of s) {
    const i = ALPHABET.indexOf(c);
    if (i < 0) throw new Error('not base58');
    n = n * 58n + BigInt(i);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const lead = s.match(/^1*/)[0].length;
  return Buffer.concat([Buffer.alloc(lead), n ? Buffer.from(hex, 'hex') : Buffer.alloc(0)]);
}

const base58check = (payload) => base58Encode(Buffer.concat([payload, sha256d(payload).subarray(0, 4)]));

function unbase58check(s) {
  const b = base58Decode(s);
  const payload = b.subarray(0, -4);
  if (!sha256d(payload).subarray(0, 4).equals(b.subarray(-4))) throw new Error('bad checksum');
  return payload;
}

function publicKey(key) {
  const ecdh = crypto.createECDH('secp256k1');
  ecdh.setPrivateKey(key);
  return ecdh.getPublicKey(null, 'compressed');
}

// An extended private key: { key, chain }
function parseXprv(s) {
  const b = unbase58check(s);
  if (b.length !== 78 || b[45] !== 0) throw new Error('not an extended private key');
  return { chain: b.subarray(13, 45), key: b.subarray(46, 78) };
}

const toBig = (b) => BigInt('0x' + b.toString('hex'));
const to32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');

function child({ key, chain }, index) {
  const data = index >= HARDENED ? Buffer.concat([Buffer.alloc(1), key]) : publicKey(key);
  const i = Buffer.alloc(4);
  i.writeUInt32BE(index);
  const I = crypto.createHmac('sha512', chain).update(Buffer.concat([data, i])).digest();
  const il = toBig(I.subarray(0, 32));
  const k = (il + toBig(key)) % N;
  // Odds of 1 in 2^127; BIP32 says to skip to the next index, which the wallet would have done
  if (il >= N || k === 0n) throw new Error('invalid child key');
  return { key: to32(k), chain: I.subarray(32) };
}

// "84h/10h/0h/0/5" or with ' for hardened -> [indexes]
function parsePath(p) {
  return p.split('/').filter(Boolean).map((part) => {
    const m = /^(\d+)(['h]?)$/.exec(part);
    if (!m) throw new Error(`bad path step ${part}`);
    return Number(m[1]) + (m[2] ? HARDENED : 0);
  });
}

// The key of `hdkeypath` (m/...) under a ranged private descriptor: the master key with the
// whole path after it, as listdescriptors gives a wallet's own, wpkh(xprv.../84h/10h/0h/0/*),
// or a key with its origin, wpkh([fingerprint/84h/10h/0h]xprv.../0/*). Returns a 32-byte key,
// or throws.
function deriveFromDescriptor(desc, hdkeypath) {
  const m = /(?:\[([0-9a-f]{8})((?:\/\d+['h]?)*)\])?((?:xprv|tprv)[1-9A-HJ-NP-Za-km-z]+)((?:\/\d+['h]?)*)\/\*/.exec(desc);
  if (!m) throw new Error('not a ranged private descriptor');
  const origin = parsePath(m[2] || '');
  const below = parsePath(m[4]);
  const full = parsePath(hdkeypath.replace(/^m\/?/, ''));
  const prefix = [...origin, ...below];
  if (full.length !== prefix.length + 1 || prefix.some((v, i) => v !== full[i])) {
    throw new Error('the address is not under this descriptor');
  }
  let node = parseXprv(m[3]);
  for (const index of [...below, full[full.length - 1]]) node = child(node, index);
  return node.key;
}

// Compressed-key WIF, as importprivkey and Electrum take it
const wif = (key, prefix) => base58check(Buffer.concat([Buffer.from([prefix]), key, Buffer.from([1])]));

// WIF prefixes (base58Prefixes[SECRET_KEY]) by chain name
const WIF_PREFIX = { main: 153, test: 239, testnet4: 239, signet: 239, regtest: 239 };

module.exports = { deriveFromDescriptor, publicKey, wif, WIF_PREFIX, parseXprv, child, parsePath, base58check, unbase58check };
