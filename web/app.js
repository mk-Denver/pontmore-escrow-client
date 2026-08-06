// Pontmore Escrow Client — browser UI logic
// All crypto, Nostr relay queries, and escrow API calls run client-side.

import { secp256k1, schnorr } from 'https://esm.sh/@noble/curves@1.6.0/secp256k1';
import { sha256 } from 'https://esm.sh/@noble/hashes@1.5.0/sha256';
import { bech32 } from 'https://esm.sh/@scure/base@1.1.9';
import QRCode from 'https://esm.sh/qrcode@1.5.3';

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

const hx = (b) => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b)).map((x) => x.toString(16).padStart(2, '0')).join('');
const bx = (h) => { const u = new Uint8Array(h.length / 2); for (let i = 0; i < u.length; i++) u[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16); return u; };

function genKeypair() {
  const priv = secp256k1.utils.randomPrivateKey();
  return { priv: hx(priv), pub: hx(schnorr.getPublicKey(priv)) };
}

// ─────────────────────────────────────────────────────────────────────────────
// NIP-98 auth
// ─────────────────────────────────────────────────────────────────────────────

function nip98Header(privHex, method, url, bodyStr) {
  const tags = [['u', url], ['method', method.toUpperCase()]];
  let content = '';
  if (bodyStr) { tags.push(['payload', hx(sha256(new TextEncoder().encode(bodyStr)))]); content = bodyStr; }
  const event = { kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content, pubkey: hx(schnorr.getPublicKey(bx(privHex))) };
  const canonical = JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]);
  event.id = hx(sha256(new TextEncoder().encode(canonical)));
  event.sig = hx(schnorr.sign(bx(event.id), bx(privHex)));
  return 'Nostr ' + btoa(JSON.stringify(event));
}

async function apiRequest(endpoint, method, path, body, privHex) {
  const url = endpoint.replace(/\/$/, '') + path;
  const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
  const headers = { Authorization: nip98Header(privHex, method, url, bodyStr) };
  if (bodyStr) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: bodyStr });
  let data;
  try { data = await res.json(); } catch { data = await res.text(); }
  if (!res.ok) {
    const serverMessage = typeof data === 'string' ? data : data?.error;
    const detail = serverMessage || `HTTP ${res.status}`;
    if (res.status >= 500 && (path === '/create' || path === '/funding_instructions')) {
      throw new Error(`${method} ${path} failed (${res.status}): ${detail}. Multi-party models require the escrow service database schema, including escrow_funders, to be applied.`);
    }
    throw new Error(`${method} ${path} failed (${res.status}): ${detail}`);
  }
  return data;
}

// ─────────────────────────────────────────────────────────────────────────────
// Nostr discovery (kind 30361)
// ─────────────────────────────────────────────────────────────────────────────

async function discoverEscrows(relays, timeoutMs = 8000) {
  const seen = new Map();
  await Promise.all(relays.map((r) => queryRelay(r, timeoutMs, seen)));
  return Array.from(seen.values()).sort((a, b) => b.createdAt - a.createdAt);
}

function queryRelay(relay, timeoutMs, seen) {
  return new Promise((resolve) => {
    let ws, settled = false;
    const subId = 'disc-' + Math.random().toString(36).slice(2, 8);
    const finish = () => { if (settled) return; settled = true; try { ws?.close(); } catch {} resolve(); };
    try { ws = new WebSocket(relay); } catch { return resolve(); }
    const timer = setTimeout(finish, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify(['REQ', subId, { kinds: [30361] }]));
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg[0] === 'EVENT' && msg[2]?.kind === 30361) {
          const e = msg[2];
          if (seen.has(e.id)) return;
          const d = JSON.parse(e.content);
          if (d?.service?.endpoint) {
            seen.set(e.id, {
              pubkey: e.pubkey, eventId: e.id, createdAt: e.created_at,
              endpoint: d.service.endpoint,
              fundingModels: d.service.funding_model || [],
            });
          }
        }
      } catch {}
    };
    ws.onerror = () => finish();
    ws.onclose = () => { clearTimeout(timer); finish(); };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Release decision (mutual_consent)
// ─────────────────────────────────────────────────────────────────────────────

// Canonical message per x-pontmore-release-decisions:
// pontmore-escrow:v1:<escrow_id>:<action>:<recipient>:<result_hash>:<nonce>:<timestamp>
// For mutual_consent there is no verifiable result, so result_hash is empty.
function canonicalMsg(escrowId, action, recipient, nonce, ts, resultHash = '') {
  return `pontmore-escrow:v1:${escrowId}:${action}:${recipient}:${resultHash}:${nonce}:${ts}`;
}

function mutualConsent(escrowId, action, recipient, participants) {
  const nonce = 'n-' + Math.random().toString(36).slice(2) + '-' + Date.now();
  const ts = Math.floor(Date.now() / 1000);
  const canonical = canonicalMsg(escrowId, action, recipient, nonce, ts, '');
  const signatures = participants.map((p) => ({
    pubkey: p.pub,
    signature: hx(schnorr.sign(sha256(new TextEncoder().encode(canonical)), bx(p.priv))),
  }));
  const decision = { release_decision: 'mutual_consent', recipient, nonce, timestamp: ts, signatures };
  return { escrow_id: escrowId, decision };
}

// ─────────────────────────────────────────────────────────────────────────────
// State
// ─────────────────────────────────────────────────────────────────────────────

let state = {
  endpoint: '',
  model: '',
  amountSats: 0,
  creator: null,
  participants: [],
  escrowId: '',
  funders: [],
  participantCount: null,
  fundingThreshold: null,
  dispute: null,
};

// ─────────────────────────────────────────────────────────────────────────────
// UI helpers
// ─────────────────────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

function showStep(id) {
  document.querySelectorAll('.step').forEach((s) => s.classList.remove('active'));
  $(id).classList.add('active');
}

function toast(msg, ok = true) {
  const t = $('toast');
  t.textContent = msg;
  t.className = ok ? 'show ok' : 'show err';
  setTimeout(() => t.className = '', 3000);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function getNumberInput(id, label) {
  const value = parseInt($(id).value, 10);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
  return value;
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 1: Discover
// ─────────────────────────────────────────────────────────────────────────────

$('btn-discover').addEventListener('click', async () => {
  const endpoint = $('endpoint-input').value.trim();
  if (endpoint) {
    state.endpoint = endpoint;
    selectServiceDirect(endpoint);
    return;
  }
  const relays = $('relays-input').value.split(',').map((s) => s.trim()).filter(Boolean);
  const btn = $('btn-discover');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Querying relays…';
  const results = $('discover-results');
  results.innerHTML = '';
  try {
    const services = await discoverEscrows(relays, 8000);
    if (services.length === 0) {
      results.innerHTML = '<p style="color:var(--muted)">No escrow services found. Publish a descriptor first, or enter an endpoint directly above.</p>';
      return;
    }
    services.forEach((s, i) => {
      const card = document.createElement('div');
      card.className = 'service-card';
      card.innerHTML = `
        <div class="endpoint">${s.endpoint}</div>
        <div class="meta">operator: ${s.pubkey.slice(0, 20)}… · models: ${s.fundingModels.join(', ')}</div>
      `;
      card.addEventListener('click', () => {
        document.querySelectorAll('.service-card').forEach((c) => c.classList.remove('selected'));
        card.classList.add('selected');
        state.endpoint = s.endpoint;
        setTimeout(() => selectServiceDirect(s.endpoint), 200);
      });
      results.appendChild(card);
    });
  } catch (err) {
    toast('Discovery failed: ' + err.message, false);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Discover Escrows';
  }
});

function selectServiceDirect(endpoint) {
  state.endpoint = endpoint;
  $('selected-service').innerHTML = `<span class="label">Service:</span> ${endpoint}`;
  showStep('step-config');
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 2: Configure & Create
// ─────────────────────────────────────────────────────────────────────────────

$('btn-create').addEventListener('click', async () => {
  const btn = $('btn-create');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Creating…';
  try {
    state.model = 'single_funder';
    state.amountSats = getNumberInput('amount-input', 'Amount');
    state.fundingThreshold = null;
    state.participantCount = 2;
    const refundAddr = $('refund-addr-input').value.trim();
    const counterpartyAddr = $('counterparty-addr-input').value.trim();
    if (!refundAddr) throw new Error('Creator refund Lightning address is required');
    if (!counterpartyAddr) throw new Error('Counterparty Lightning address is required');

    // Generate the creator plus one counterparty up front so the counterparty's
    // pubkey can be declared in participant_pubkeys on the create request.
    const creator = genKeypair();
    state.creator = creator;
    const counterparty = genKeypair();
    state.participants = [creator, counterparty];

    const createBody = {
      amount_sats: state.amountSats,
      description: 'UI test: single_funder',
      refund_ln_address: refundAddr,
      funding_model: 'single_funder',
      participant_pubkeys: [counterparty.pub],
      idempotency_key: 'idem-' + Math.random().toString(36).slice(2) + '-' + Date.now(),
    };

    const created = await apiRequest(state.endpoint, 'POST', '/create', createBody, creator.priv);
    state.escrowId = created.escrow_id;

    // The response issues one signer-bound, single-use enrollment token for the
    // declared counterparty. The counterparty joins with its own token, signed
    // by its own key.
    const enrollments = Array.isArray(created.enrollments) ? created.enrollments : [];
    const enrollment = enrollments[0];
    if (!enrollment || !enrollment.enrollment_token) {
      throw new Error('No enrollment token returned for the counterparty');
    }
    await apiRequest(state.endpoint, 'POST', '/create', {
      enrollment_token: enrollment.enrollment_token,
      refund_ln_address: counterpartyAddr,
    }, counterparty.priv);

    // Show escrow info & get funding instructions
    $('escrow-info').innerHTML = `
      <div><span class="label">Escrow ID:</span> ${state.escrowId}</div>
      <div><span class="label">Model:</span> single_funder</div>
      <div><span class="label">Amount:</span> ${state.amountSats} sats</div>
      <div><span class="label">Participants:</span> 2</div>
      ${created.funding_deadline ? `<div><span class="label">Funding deadline:</span> ${created.funding_deadline}</div>` : ''}
    `;

    await showFundingInstructions();
    showStep('step-fund');
    pollFundingStatus();
  } catch (err) {
    $('selected-service').innerHTML = `<span class="label">Service:</span> ${state.endpoint}<br><span class="error-detail">${escapeHtml(err.message)}</span>`;
    toast(err.message, false);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Create Escrow & Start';
  }
});

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;',
  }[char]));
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 3: Funding instructions + QR
// ─────────────────────────────────────────────────────────────────────────────

async function showFundingInstructions() {
  const area = $('invoices-area');
  area.innerHTML = '';
  state.funders = [];

  // single_funder: only the creator receives a funding invoice.
  const fi = await apiRequest(state.endpoint, 'POST', '/funding_instructions', { escrow_id: state.escrowId }, state.creator.priv);
  state.funders.push(fi);

  const card = document.createElement('div');
  card.className = 'invoice-card';
  card.innerHTML = `
    <div class="inv-label">Creator — pay ${fi.amount_sats} sats</div>
    <canvas id="qr-0"></canvas>
    <div class="inv-amount">Amount: ${fi.amount_sats} sats</div>
    <div class="inv-bolt11">${fi.payment_request}</div>
  `;
  area.appendChild(card);

  await QRCode.toCanvas($('qr-0'), fi.payment_request, { width: 260, margin: 1, color: { dark: '#000', light: '#fff' } });
}

async function pollFundingStatus() {
  const statusEl = $('funding-status');
  statusEl.innerHTML = '<span class="spinner"></span> Waiting for payment…';
  for (let i = 0; i < 100; i++) {
    try {
      const status = await apiRequest(state.endpoint, 'POST', '/fund_status', { escrow_id: state.escrowId }, state.creator.priv);
      if (status.funded || status.state === 'active') {
        statusEl.innerHTML = `<span class="paid-badge">✓ Funded!</span> State: ${status.state}`;
        populateDisputeBySelect();
        showStep('step-release');
        return;
      }
      if (status.state === 'canceled') {
        statusEl.innerHTML = '<span class="state-cancelled">✗ Escrow was cancelled.</span>';
        return;
      }
      if (status.state === 'released' || status.state === 'refunded') {
        statusEl.innerHTML = `<span class="state-settled">Escrow already settled (${status.state}).</span>`;
        return;
      }
    } catch {}
    await sleep(3000);
  }
  statusEl.innerHTML = '<span class="pending-badge">Timed out waiting for payment.</span>';
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 4: Release / Refund / Dispute
// ─────────────────────────────────────────────────────────────────────────────

function populateDisputeBySelect() {
  const sel = $('dispute-by-select');
  if (!sel) return;
  sel.innerHTML = state.participants.map((p, i) =>
    `<option value="${i}">Participant ${i + 1} — ${p.pub.slice(0, 16)}…</option>`).join('');
}

$('btn-release').addEventListener('click', async () => {
  const btn = $('btn-release');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Releasing…';
  try {
    const body = mutualConsent(state.escrowId, 'release', 'counterparty', state.participants);
    const result = await apiRequest(state.endpoint, 'POST', '/release', body, state.creator.priv);
    $('release-result').innerHTML = `<span class="state-settled">✓ Released!</span> State: ${result.state}<br>Payout: ${JSON.stringify(result.payout)}`;
    showDone('release', result);
  } catch (err) {
    $('release-result').innerHTML = `<span class="state-cancelled">✗ ${err.message}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Release via mutual_consent';
  }
});

$('btn-refund').addEventListener('click', async () => {
  const btn = $('btn-refund');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Refunding…';
  try {
    const body = mutualConsent(state.escrowId, 'refund', 'creator', state.participants);
    const result = await apiRequest(state.endpoint, 'POST', '/refund', body, state.creator.priv);
    $('release-result').innerHTML = `<span class="state-cancelled">✓ Refunded!</span> State: ${result.state}`;
    showDone('refund', result);
  } catch (err) {
    $('release-result').innerHTML = `<span class="state-cancelled">✗ ${err.message}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refund to creator';
  }
});

$('btn-cancel').addEventListener('click', async () => {
  const btn = $('btn-cancel');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Cancelling…';
  try {
    const result = await apiRequest(state.endpoint, 'POST', '/cancel', { escrow_id: state.escrowId }, state.creator.priv);
    $('funding-status').innerHTML = `<span class="state-cancelled">✓ Cancelled. State: ${result.state}</span>`;
    showDone('cancel', result);
  } catch (err) {
    toast(err.message, false);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Cancel Escrow';
  }
});

$('btn-dispute').addEventListener('click', async () => {
  const btn = $('btn-dispute');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Raising dispute…';
  try {
    const disputeClass = $('dispute-class-select').value;
    const summary = $('dispute-summary-input').value.trim();
    const byIndex = parseInt($('dispute-by-select').value, 10);
    const raiser = state.participants[byIndex] || state.creator;
    const body = { escrow_id: state.escrowId, dispute_class: disputeClass };
    if (summary) body.summary = summary;
    const result = await apiRequest(state.endpoint, 'POST', '/disputes', body, raiser.priv);
    const openedBy = result.dispute_opened_by ? result.dispute_opened_by.slice(0, 20) + '…' : 'n/a';
    state.dispute = {
      class: result.dispute_class || disputeClass,
      openedBy: result.dispute_opened_by || raiser.pub,
      openedAt: result.dispute_opened_at || 'n/a',
      raisedByLabel: byIndex === 0 ? 'creator' : 'counterparty',
    };
    $('release-result').innerHTML = `<span class="state-disputed">⚠ Dispute raised!</span> State: ${result.state}<br>Class: ${escapeHtml(state.dispute.class)}<br>Opened by: ${escapeHtml(openedBy)} (${state.dispute.raisedByLabel})<br>At: ${escapeHtml(state.dispute.openedAt)}<br><br><span class="spinner"></span> Waiting for operator resolution…`;
    pollDisputeResolution();
  } catch (err) {
    $('release-result').innerHTML = `<span class="state-cancelled">✗ ${err.message}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Raise Dispute';
  }
});

// The escrow service resolves a dispute server-side via the operator
// /operator/disputes/:id/resolve endpoint (PIP-03). The client cannot call that
// endpoint, so it polls fund_status until the instance leaves the disputed
// state. The FundStatusResponse does not expose the operator's decision payload,
// payout recipient, or amounts, so the outcome is inferred from the terminal
// state for single_funder: released → counterparty paid, refunded → creator
// refunded.
async function pollDisputeResolution() {
  const el = $('release-result');
  for (let i = 0; i < 200; i++) {
    await sleep(3000);
    try {
      const status = await apiRequest(state.endpoint, 'POST', '/fund_status', { escrow_id: state.escrowId }, state.creator.priv);
      if (status.state !== 'disputed') {
        showDisputeResolution(status);
        return;
      }
    } catch {}
  }
  el.innerHTML += '<br><span class="pending-badge">Timed out waiting for operator resolution.</span>';
}

function showDisputeResolution(status) {
  const terminal = status.state;
  const observedAt = new Date().toISOString();
  // single_funder outcome inference
  let recipient, outcome;
  if (terminal === 'released') {
    recipient = 'counterparty';
    outcome = 'funds released to the counterparty';
  } else if (terminal === 'refunded') {
    recipient = 'creator';
    outcome = 'funds refunded to the creator';
  } else {
    recipient = 'n/a';
    outcome = `transitioned to ${terminal}`;
  }

  $('release-result').innerHTML = `
    <span class="state-settled">✓ Dispute resolved by operator</span>
    <div class="resolution-panel">
      <div><span class="label">Dispute class:</span> ${escapeHtml(state.dispute.class)}</div>
      <div><span class="label">Raised by:</span> ${escapeHtml(state.dispute.raisedByLabel)} (${state.dispute.openedBy.slice(0, 20)}…)</div>
      <div><span class="label">Dispute opened at:</span> ${escapeHtml(state.dispute.openedAt)}</div>
      <div><span class="label">Operator decision:</span> ${terminal === 'released' ? 'release' : 'refund'} → ${escapeHtml(outcome)}</div>
      <div><span class="label">Recipient:</span> ${recipient}</div>
      <div><span class="label">Final state:</span> ${terminal}</div>
      <div><span class="label">Resolved (observed) at:</span> ${observedAt}</div>
    </div>
    <p class="field-help">The service does not expose the operator's decision payload, payout amount, or exact resolution time. Recipient and outcome are inferred from the terminal state for single_funder; the timestamp is when this client detected the transition.</p>
  `;
  showDone('dispute', { state: terminal, payout: null, _resolution: { recipient, outcome, observedAt } });
}

function showDone(action, result) {
  let extra = '';
  if (action === 'dispute' && state.dispute) {
    const r = result._resolution || {};
    extra = `
      <div><span class="label">Dispute class:</span> ${escapeHtml(state.dispute.class)}</div>
      <div><span class="label">Raised by:</span> ${escapeHtml(state.dispute.raisedByLabel)}</div>
      <div><span class="label">Operator decision:</span> ${escapeHtml(r.outcome || result.state)}</div>
      <div><span class="label">Recipient:</span> ${escapeHtml(r.recipient || 'n/a')}</div>
      <div><span class="label">Resolved (observed) at:</span> ${escapeHtml(r.observedAt || 'n/a')}</div>
    `;
  }
  $('done-result').innerHTML = `
    <div><span class="label">Escrow:</span> ${state.escrowId}</div>
    <div><span class="label">Model:</span> ${state.model}</div>
    <div><span class="label">Action:</span> ${action}</div>
    <div><span class="label">Final state:</span> ${result.state}</div>
    <div><span class="label">Payout:</span> ${JSON.stringify(result.payout || result.refunds || 'n/a')}</div>
    ${extra}
  `;
  showStep('step-done');
}

$('btn-restart').addEventListener('click', () => {
  state = { endpoint: '', model: '', amountSats: 0, creator: null, participants: [], escrowId: '', funders: [], participantCount: null, fundingThreshold: null, dispute: null };
  showStep('step-discover');
});
