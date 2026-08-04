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

function canonicalMsg(escrowId, action, recipient, nonce, ts, disputeReason = 'none') {
  return `pontmore-escrow:v1:${escrowId}:${action}:${recipient}:${disputeReason}:${nonce}:${ts}`;
}

function mutualConsent(escrowId, action, recipient, participants, disputeReason) {
  const nonce = 'n-' + Math.random().toString(36).slice(2) + '-' + Date.now();
  const ts = Math.floor(Date.now() / 1000);
  const canonical = canonicalMsg(escrowId, action, recipient, nonce, ts, disputeReason);
  const signatures = participants.map((p) => ({
    pubkey: p.pub,
    signature: hx(schnorr.sign(sha256(new TextEncoder().encode(canonical)), bx(p.priv))),
  }));
  const body = { escrow_id: escrowId, release_decision: action === 'dispute' ? 'dispute' : 'mutual_consent', recipient, nonce, timestamp: ts, signatures };
  if (disputeReason) body.dispute_reason = disputeReason;
  return body;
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
  invitationToken: '',
  funders: [],
  participantCount: null,
  fundingThreshold: null,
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

$('model-select').addEventListener('change', (e) => {
  $('threshold-row').style.display = e.target.value === 'n_of_m' ? '' : 'none';
  $('model-help').textContent = e.target.value === 'single_funder'
    ? 'A counterparty joins, but only the creator pays an invoice.'
    : e.target.value === 'two_party'
      ? 'The creator and one counterparty each pay an invoice.'
      : 'The creator and N−1 joiners receive invoices. The escrow funds after M invoices are paid.';
  renderParticipantRefundInputs();
});

$('participants-input').addEventListener('input', renderParticipantRefundInputs);

function renderParticipantRefundInputs() {
  const area = $('participant-refunds');
  const model = $('model-select').value;
  if (model === 'single_funder') {
    area.innerHTML = '';
    return;
  }

  const participantCount = model === 'two_party'
    ? 2
    : Math.max(parseInt($('participants-input').value, 10) || 2, 2);
  const previous = Array.from(area.querySelectorAll('input')).map((input) => input.value);
  area.innerHTML = Array.from({ length: participantCount - 1 }, (_, i) => `
    <div class="form-row">
      <label>Participant ${i + 2} refund Lightning address</label>
      <input type="text" class="participant-refund-input" value="${escapeHtml(previous[i] || '')}" placeholder="participant${i + 2}@blink.sv">
    </div>
  `).join('');
}

$('btn-create').addEventListener('click', async () => {
  const btn = $('btn-create');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Creating…';
  try {
    state.model = $('model-select').value;
    state.amountSats = getNumberInput('amount-input', 'Amount');
    const refundAddr = $('refund-addr-input').value.trim();
    const payoutAddr = $('payout-addr-input').value.trim();
    if (!refundAddr || !payoutAddr) throw new Error('Lightning addresses are required');
    const participantRefundAddrs = Array.from(document.querySelectorAll('.participant-refund-input'))
      .map((input) => input.value.trim());

    const creator = genKeypair();
    state.creator = creator;
    state.participants = [creator];

    // Build create body
    const createBody = {
      amount_sats: state.amountSats,
      description: `UI test: ${state.model}`,
      refund_ln_address: refundAddr,
    };
    createBody.funding_model = state.model;
    if (state.model === 'n_of_m') {
      createBody.funding_threshold = getNumberInput('threshold-input', 'Funding threshold');
      createBody.participant_count = getNumberInput('participants-input', 'Participant count');
      if (createBody.funding_threshold > createBody.participant_count) {
        throw new Error('Funding threshold cannot exceed participant count');
      }
    }
    state.fundingThreshold = createBody.funding_threshold ?? null;
    state.participantCount = createBody.participant_count ?? 2;
    if (state.model !== 'single_funder') {
      if (participantRefundAddrs.length !== state.participantCount - 1 || participantRefundAddrs.some((address) => !address)) {
        throw new Error('A refund Lightning address is required for every funding participant');
      }
    }

    const created = await apiRequest(state.endpoint, 'POST', '/create', createBody, creator.priv);
    state.escrowId = created.escrow_id;
    state.invitationToken = created.invitation_token;

    // Every escrow binds a counterparty; n_of_m binds N−1 joiners in total.
    const joinersNeeded = state.participantCount - 1;

    for (let i = 0; i < joinersNeeded; i++) {
      const j = genKeypair();
      await apiRequest(state.endpoint, 'POST', '/create', {
        amount_sats: state.amountSats,
        invitation_token: state.invitationToken,
        refund_ln_address: participantRefundAddrs[i] || payoutAddr,
        payout_ln_address: payoutAddr,
        description: `UI test participant ${i + 1}`,
      }, j.priv);
      state.participants.push(j);
    }

    // Show escrow info & get funding instructions
    $('escrow-info').innerHTML = `
      <div><span class="label">Escrow ID:</span> ${state.escrowId}</div>
      <div><span class="label">Model:</span> ${state.model}${state.model !== 'single_funder' ? ` (${state.fundingThreshold ?? 2}/${state.participantCount})` : ''}</div>
      <div><span class="label">Amount:</span> ${state.amountSats} sats</div>
      <div><span class="label">Participants:</span> ${state.participants.length}</div>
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

  // single_funder has one invoice; multi-party models have one per participant.
  const funders = state.model === 'single_funder' ? [state.creator] : state.participants;
  for (let i = 0; i < funders.length; i++) {
    const fi = await apiRequest(state.endpoint, 'POST', '/funding_instructions', { escrow_id: state.escrowId }, funders[i].priv);
    state.funders.push(fi);

    const card = document.createElement('div');
    card.className = 'invoice-card';
    const label = i === 0 ? 'creator' : `joiner ${i}`;
    card.innerHTML = `
      <div class="inv-label">Funder ${i + 1} (${label}) — pay ${fi.amount_sats} sats</div>
      <canvas id="qr-${i}"></canvas>
      <div class="inv-amount">Amount: ${fi.amount_sats} sats</div>
      <div class="inv-bolt11">${fi.payment_request}</div>
    `;
    area.appendChild(card);

    const canvas = $(`qr-${i}`);
    await QRCode.toCanvas(canvas, fi.payment_request, { width: 260, margin: 1, color: { dark: '#000', light: '#fff' } });
  }
}

async function pollFundingStatus() {
  const statusEl = $('funding-status');
  statusEl.innerHTML = '<span class="spinner"></span> Waiting for payment…';
  for (let i = 0; i < 100; i++) {
    try {
      // Multi-party payment state is updated per caller, so every funder must
      // report status before the aggregate can reach its funding threshold.
      const funders = state.model === 'single_funder' ? [state.creator] : state.participants;
      let status;
      for (const funder of funders) {
        status = await apiRequest(state.endpoint, 'POST', '/fund_status', { escrow_id: state.escrowId }, funder.priv);
        if (status.funded || status.state === 'FUNDED' || status.state === 'CANCELLED') break;
      }
      if (status.funded || status.state === 'FUNDED') {
        statusEl.innerHTML = `<span class="paid-badge">✓ Funded!</span> State: ${status.state}` +
          (status.funded_count != null ? ` (${status.funded_count}/${status.total_funders})` : '');
        showStep('step-release');
        return;
      }
      if (status.state === 'CANCELLED') {
        statusEl.innerHTML = '<span class="state-cancelled">✗ Escrow was cancelled.</span>';
        return;
      }
    } catch {}
    await sleep(3000);
  }
  statusEl.innerHTML = '<span class="pending-badge">Timed out waiting for payment.</span>';
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 4: Release / Refund
// ─────────────────────────────────────────────────────────────────────────────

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
    btn.textContent = 'Refund funded participants';
  }
});

$('btn-dispute').addEventListener('click', async () => {
  const btn = $('btn-dispute');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Raising dispute…';
  try {
    const reason = $('dispute-reason-input').value.trim() || 'unresolved disagreement';
    const body = mutualConsent(state.escrowId, 'dispute', 'none', state.participants, reason);
    const result = await apiRequest(state.endpoint, 'POST', '/dispute', body, state.creator.priv);
    $('release-result').innerHTML = `<span class="state-disputed">⚠ Dispute raised!</span> State: ${result.state}`;
    showDone('dispute', result);
  } catch (err) {
    $('release-result').innerHTML = `<span class="state-cancelled">✗ ${err.message}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Raise Dispute';
  }
});

function showDone(action, result) {
  $('done-result').innerHTML = `
    <div><span class="label">Escrow:</span> ${state.escrowId}</div>
    <div><span class="label">Model:</span> ${state.model}</div>
    <div><span class="label">Action:</span> ${action}</div>
    <div><span class="label">Final state:</span> ${result.state}</div>
    <div><span class="label">Payout:</span> ${JSON.stringify(result.payout || result.refunds || 'n/a')}</div>
  `;
  showStep('step-done');
}

$('btn-restart').addEventListener('click', () => {
  state = { endpoint: '', model: '', amountSats: 0, creator: null, participants: [], escrowId: '', invitationToken: '', funders: [], participantCount: null, fundingThreshold: null };
  showStep('step-discover');
});

renderParticipantRefundInputs();
