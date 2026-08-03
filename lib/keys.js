'use strict';

const { secp256k1, schnorr } = require('@noble/curves/secp256k1');
const { bech32 } = require('@scure/base');

function hx(bytes) {
  return Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, '0')).join('');
}

function bx(hex) {
  const u = new Uint8Array(hex.length / 2);
  for (let i = 0; i < u.length; i++) u[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return u;
}

function genKeypair() {
  const priv = secp256k1.utils.randomPrivateKey();
  const pub = schnorr.getPublicKey(priv);
  return { priv: hx(priv), pub: hx(pub) };
}

function getPubkey(privHex) {
  return hx(schnorr.getPublicKey(bx(privHex)));
}

function decodeNsec(nsec) {
  if (!nsec) throw new Error('nsec is required');
  if (/^[0-9a-f]{64}$/i.test(nsec)) return nsec.toLowerCase();
  if (nsec.startsWith('nsec1')) {
    const decoded = bech32.decodeToBytes(nsec);
    if (decoded.prefix !== 'nsec') throw new Error('Invalid nsec prefix');
    if (decoded.bytes.length !== 32) throw new Error('nsec must decode to 32 bytes');
    return hx(decoded.bytes);
  }
  throw new Error('nsec must be nsec1... or 64-char hex');
}

function npubFromHex(hex) {
  return bech32.encodeFromBytes('npub', bx(hex));
}

module.exports = { hx, bx, genKeypair, getPubkey, decodeNsec, npubFromHex };
