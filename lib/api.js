'use strict';

const { schnorr } = require('@noble/curves/secp256k1');
const { sha256 } = require('@noble/hashes/sha256');
const { nip98Header } = require('./nip98');
const { hx, bx, getPubkey } = require('./keys');

async function request(endpoint, method, path, body, privHex) {
  const url = endpoint.replace(/\/$/, '') + path;
  const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
  const headers = { Authorization: nip98Header(privHex, method, url, bodyStr) };
  if (bodyStr) headers['Content-Type'] = 'application/json';

  const res = await fetch(url, { method, headers, body: bodyStr });
  let data;
  try { data = await res.json(); } catch { data = await res.text(); }
  if (!res.ok) {
    const msg = data?.error || res.statusText || `HTTP ${res.status}`;
    throw new Error(`${method} ${path} → ${res.status}: ${msg}`);
  }
  return data;
}

async function create(endpoint, privHex, body) {
  return request(endpoint, 'POST', '/create', body, privHex);
}

async function fundingInstructions(endpoint, privHex, escrowId) {
  return request(endpoint, 'POST', '/funding_instructions', { escrow_id: escrowId }, privHex);
}

async function fundStatus(endpoint, privHex, escrowId) {
  return request(endpoint, 'POST', '/fund_status', { escrow_id: escrowId }, privHex);
}

async function release(endpoint, privHex, body) {
  return request(endpoint, 'POST', '/release', body, privHex);
}

async function refund(endpoint, privHex, body) {
  return request(endpoint, 'POST', '/refund', body, privHex);
}

async function cancel(endpoint, privHex, escrowId) {
  return request(endpoint, 'POST', '/cancel', { escrow_id: escrowId }, privHex);
}

// ─────────────────────────────────────────────────────────────────────────────
// Release-decision signing (mutual_consent)
// ─────────────────────────────────────────────────────────────────────────────

function canonicalMessage(escrowId, action, recipient, nonce, timestamp) {
  return `pontmore-escrow:v1:${escrowId}:${action}:${recipient}:none:${nonce}:${timestamp}`;
}

function schnorrSign(privHex, message) {
  return hx(schnorr.sign(sha256(message), bx(privHex)));
}

/**
 * Build a mutual_consent release request body signed by all participants.
 * @param {string} escrowId
 * @param {string} recipient     — 'creator' | 'counterparty'
 * @param {{priv:string,pub:string}[]} participants — all bound participants
 */
function mutualConsentRelease(escrowId, recipient, participants) {
  const nonce = 'nonce-' + Math.random().toString(36).slice(2) + '-' + Date.now();
  const timestamp = Math.floor(Date.now() / 1000);
  const canonical = canonicalMessage(escrowId, 'release', recipient, nonce, timestamp);
  const signatures = participants.map((p) => ({
    pubkey: p.pub,
    signature: schnorrSign(p.priv, canonical),
  }));
  return {
    escrow_id: escrowId,
    release_decision: 'mutual_consent',
    recipient,
    nonce,
    timestamp,
    signatures,
  };
}

function mutualConsentRefund(escrowId, participants) {
  const nonce = 'nonce-' + Math.random().toString(36).slice(2) + '-' + Date.now();
  const timestamp = Math.floor(Date.now() / 1000);
  const canonical = canonicalMessage(escrowId, 'refund', 'creator', nonce, timestamp);
  const signatures = participants.map((p) => ({
    pubkey: p.pub,
    signature: schnorrSign(p.priv, canonical),
  }));
  return {
    escrow_id: escrowId,
    release_decision: 'mutual_consent',
    recipient: 'creator',
    nonce,
    timestamp,
    signatures,
  };
}

module.exports = {
  create, fundingInstructions, fundStatus, release, refund, cancel,
  mutualConsentRelease, mutualConsentRefund,
};
