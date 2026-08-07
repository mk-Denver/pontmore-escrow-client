import { secp256k1, schnorr } from 'https://esm.sh/@noble/curves@1.6.0/secp256k1';
import { sha256 } from 'https://esm.sh/@noble/hashes@1.5.0/sha256';
import QRCode from 'https://esm.sh/qrcode@1.5.3';
import {
  descriptorCoordinate,
  normalizeDescriptor,
  operationMapFromOpenApi,
  safePublicHttpsUrl,
  validateNetworkTags,
} from './protocol.js';

const hx = (bytes) => Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
  .map((value) => value.toString(16).padStart(2, '0')).join('');
const bx = (hex) => Uint8Array.from(hex.match(/.{2}/g) || [], (value) => parseInt(value, 16));
const $ = (id) => document.getElementById(id);
const text = (parent, value, className) => {
  const element = document.createElement('div');
  if (className) element.className = className;
  element.textContent = value;
  parent.appendChild(element);
  return element;
};

function genKeypair() {
  const priv = secp256k1.utils.randomPrivateKey();
  return { priv: hx(priv), pub: hx(schnorr.getPublicKey(priv)) };
}

function utf8Base64(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary);
}

function eventId(event) {
  return hx(sha256(new TextEncoder().encode(JSON.stringify([
    0, event.pubkey, event.created_at, event.kind, event.tags, event.content,
  ]))));
}

function verifyNostrEvent(event) {
  if (!event || event.kind !== 30361 || !/^[0-9a-f]{64}$/.test(event.pubkey || '') ||
      !/^[0-9a-f]{64}$/.test(event.id || '') || !/^[0-9a-f]{128}$/.test(event.sig || '') ||
      !Number.isInteger(event.created_at) || !Array.isArray(event.tags) || typeof event.content !== 'string') return false;
  return event.id === eventId(event) && schnorr.verify(bx(event.sig), bx(event.id), bx(event.pubkey));
}

function nip98Header(privHex, method, url, bodyStr) {
  const tags = [['u', url], ['method', method.toUpperCase()]];
  if (bodyStr) tags.push(['payload', hx(sha256(new TextEncoder().encode(bodyStr)))]);
  const event = {
    kind: 27235,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: '',
    pubkey: hx(schnorr.getPublicKey(bx(privHex))),
  };
  event.id = eventId(event);
  event.sig = hx(schnorr.sign(bx(event.id), bx(privHex)));
  return `Nostr ${utf8Base64(JSON.stringify(event))}`;
}

function defaultState() {
  return {
    descriptor: null,
    contract: null,
    endpoint: '',
    model: '',
    amountSats: 0,
    creator: null,
    participants: [],
    escrowId: '',
    participantCount: null,
    fundingThreshold: null,
    fundingDeadline: null,
    payoutAddress: '',
    lifecycleState: '',
    pollGeneration: 0,
    dispute: null,
  };
}

let state = defaultState();

async function fetchSchema(schemaUrl) {
  const url = safePublicHttpsUrl(schemaUrl, 'service.schema_url');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal, redirect: 'follow' });
    if (!response.ok) throw new Error(`Schema fetch failed (${response.status})`);
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('json')) throw new Error('Schema response must be JSON');
    const raw = await response.text();
    if (raw.length > 1024 * 1024) throw new Error('Schema response exceeds 1 MiB');
    return JSON.parse(raw);
  } finally {
    clearTimeout(timer);
  }
}

async function apiRequest(operation, body, participant = state.creator) {
  const route = state.contract?.operationMap?.[operation];
  if (!route) throw new Error(`Selected service does not define ${operation}`);
  const url = new URL(route.path, `${state.endpoint}/`).href;
  const bodyStr = body === undefined ? undefined : JSON.stringify(body);
  const headers = { Authorization: nip98Header(participant.priv, route.method, url, bodyStr) };
  if (bodyStr) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, { method: route.method, headers, body: bodyStr });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = raw; }
  if (!response.ok) {
    const detail = typeof data === 'string' ? data : data?.error || data?.message;
    throw new Error(`${operation} failed (${response.status}): ${detail || response.statusText}`);
  }
  return data;
}

async function discoverEscrows(relays, timeoutMs = 8000) {
  const seen = new Map();
  await Promise.allSettled(relays.map((relay) => queryRelay(relay, timeoutMs, seen)));
  return Array.from(seen.values()).sort((a, b) => b.createdAt - a.createdAt);
}

function queryRelay(relay, timeoutMs, seen) {
  return new Promise((resolve) => {
    let socket;
    let settled = false;
    const subId = `disc-${crypto.randomUUID()}`;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.send(JSON.stringify(['CLOSE', subId])); socket?.close(); } catch {}
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    try { socket = new WebSocket(relay); } catch { finish(); return; }
    socket.onopen = () => socket.send(JSON.stringify(['REQ', subId, { kinds: [30361], limit: 100 }]));
    socket.onmessage = (message) => {
      try {
        const frame = JSON.parse(message.data);
        if (frame[0] === 'EOSE' && frame[1] === subId) { finish(); return; }
        if (frame[0] !== 'EVENT' || frame[1] !== subId || !verifyNostrEvent(frame[2])) return;
        const event = frame[2];
        const normalized = normalizeDescriptor(JSON.parse(event.content));
        validateNetworkTags(event, normalized.content.networks);
        const coordinate = descriptorCoordinate(event);
        const existing = seen.get(coordinate);
        if (!existing || event.created_at > existing.createdAt ||
            (event.created_at === existing.createdAt && event.id > existing.eventId)) {
          seen.set(coordinate, { normalized, coordinate, pubkey: event.pubkey, eventId: event.id, createdAt: event.created_at });
        }
      } catch {}
    };
    socket.onerror = finish;
    socket.onclose = finish;
  });
}

function showStep(id) {
  document.querySelectorAll('.step').forEach((step) => step.classList.remove('active'));
  const step = $(id);
  step.classList.add('active');
  step.querySelector('h2')?.focus({ preventScroll: true });
}

function toast(message, ok = true) {
  const toastElement = $('toast');
  toastElement.textContent = message;
  toastElement.className = ok ? 'show ok' : 'show err';
  setTimeout(() => { toastElement.className = ''; }, 4000);
}

function setStatus(element, message, className = '') {
  element.replaceChildren();
  text(element, message, className);
}

function getNumberInput(id, label) {
  const value = parseInt($(id).value, 10);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
  return value;
}

function renderServiceCard(service, results) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'service-card';
  const normalized = service.normalized;
  text(card, normalized.standalone ? normalized.service.endpoint : `${normalized.content.escrow_type} (discovery only)`, 'endpoint');
  const details = normalized.standalone
    ? `operator: ${service.pubkey.slice(0, 20)}... | networks: ${normalized.content.networks.join(', ')} | models: ${normalized.service.fundingModels.join(', ')}`
    : `operator: ${service.pubkey.slice(0, 20)}... | ${normalized.reason}`;
  text(card, details, 'meta');
  card.disabled = !normalized.standalone;
  card.addEventListener('click', () => selectDescriptor(normalized));
  results.appendChild(card);
}

$('btn-discover').addEventListener('click', async () => {
  const endpointInput = $('endpoint-input').value.trim();
  const button = $('btn-discover');
  button.disabled = true;
  button.textContent = endpointInput ? 'Loading descriptor...' : 'Querying relays...';
  $('discover-results').replaceChildren();
  try {
    if (endpointInput) {
      const endpoint = safePublicHttpsUrl(endpointInput, 'Service endpoint').href.replace(/\/$/, '');
      const response = await fetch(`${endpoint}/descriptor`, { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`Descriptor fetch failed (${response.status})`);
      await selectDescriptor(normalizeDescriptor(await response.json()));
      return;
    }
    const relays = $('relays-input').value.split(',').map((value) => value.trim()).filter(Boolean);
    if (relays.length === 0 || relays.some((relay) => !/^wss:\/\//i.test(relay))) throw new Error('Use one or more secure wss:// relays');
    const services = await discoverEscrows(relays);
    if (services.length === 0) text($('discover-results'), 'No valid PIP-01 descriptors found.', 'empty-result');
    services.forEach((service) => renderServiceCard(service, $('discover-results')));
  } catch (error) {
    toast(error.message, false);
  } finally {
    button.disabled = false;
    button.textContent = 'Discover Escrows';
  }
});

async function selectDescriptor(normalized) {
  if (!normalized.standalone) throw new Error(normalized.reason);
  const schema = await fetchSchema(normalized.service.schemaUrl);
  state.descriptor = normalized;
  state.contract = operationMapFromOpenApi(schema, normalized.service.operations);
  state.endpoint = normalized.service.endpoint;
  renderSelectedService();
  renderModelOptions();
  showStep('step-config');
}

function renderSelectedService() {
  const box = $('selected-service');
  box.replaceChildren();
  text(box, `Service: ${state.endpoint}`);
  text(box, `Interface: ${state.descriptor.service.interface}`);
  text(box, `Networks: ${state.descriptor.content.networks.join(', ')}`);
  text(box, `Schema: ${state.descriptor.service.schemaUrl}`);
}

function renderModelOptions() {
  const select = $('model-select');
  select.replaceChildren();
  state.descriptor.service.fundingModels.forEach((model) => {
    const option = document.createElement('option');
    option.value = model;
    option.textContent = model;
    select.appendChild(option);
  });
  renderModelFields();
}

function renderModelFields() {
  const model = $('model-select').value;
  $('threshold-row').hidden = model !== 'm_of_n';
  $('model-help').textContent = model === 'single_funder'
    ? 'The creator funds the escrow; one counterparty participates in settlement.'
    : model === 'two_party'
      ? 'The creator and one counterparty each fund one contribution.'
      : 'M of N declared participants must fund one contribution each.';
  renderParticipantRefundInputs();
}

function renderParticipantRefundInputs() {
  const area = $('participant-refunds');
  const previous = Array.from(area.querySelectorAll('input'), (input) => input.value);
  const model = $('model-select').value;
  const count = model === 'm_of_n' ? Math.max(parseInt($('participants-input').value, 10) || 2, 2) : 2;
  area.replaceChildren();
  for (let index = 1; index < count; index++) {
    const row = document.createElement('div');
    row.className = 'form-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.id = `participant-refund-${index}`;
    input.className = 'participant-refund-input';
    input.value = previous[index - 1] || '';
    input.placeholder = `participant${index + 1}@blink.sv`;
    const label = document.createElement('label');
    label.htmlFor = input.id;
    label.textContent = `Participant ${index + 1} refund Lightning address`;
    row.append(label, input);
    area.appendChild(row);
  }
}

$('model-select').addEventListener('change', renderModelFields);
$('participants-input').addEventListener('input', renderParticipantRefundInputs);

$('btn-create').addEventListener('click', async () => {
  const button = $('btn-create');
  button.disabled = true;
  button.textContent = 'Creating...';
  try {
    state.pollGeneration++;
    state.model = $('model-select').value;
    state.amountSats = getNumberInput('amount-input', 'Amount');
    state.participantCount = state.model === 'm_of_n' ? getNumberInput('participants-input', 'Participant count') : 2;
    state.fundingThreshold = state.model === 'm_of_n' ? getNumberInput('threshold-input', 'Funding threshold') : state.model === 'two_party' ? 2 : 1;
    if (state.model === 'm_of_n' && (state.fundingThreshold > state.participantCount || state.participantCount < 2)) {
      throw new Error('m_of_n requires 1 <= M <= N and N >= 2');
    }
    const creatorRefund = $('refund-addr-input').value.trim();
    const refundAddresses = [creatorRefund, ...Array.from(document.querySelectorAll('.participant-refund-input'), (input) => input.value.trim())];
    state.payoutAddress = $('payout-addr-input').value.trim();
    if (!state.payoutAddress || refundAddresses.length !== state.participantCount || refundAddresses.some((address) => !address)) {
      throw new Error('A payout address and one refund address per participant are required');
    }
    if (new Set(refundAddresses).size !== refundAddresses.length) throw new Error('Participant refund addresses must be distinct');
    state.creator = genKeypair();
    state.participants = [state.creator];
    const createBody = {
      amount_sats: state.amountSats,
      description: `Pontmore client: ${state.model}`,
      refund_ln_address: creatorRefund,
      funding_model: state.model,
      idempotency_key: `client-${crypto.randomUUID()}`,
    };
    if (state.model === 'm_of_n') {
      createBody.funding_threshold = state.fundingThreshold;
      createBody.participant_count = state.participantCount;
    }
    const created = await apiRequest('create', createBody, state.creator);
    if (!created?.escrow_id || !Array.isArray(created.enrollments)) throw new Error('Create response is missing escrow_id or enrollments');
    if (created.enrollments.length !== state.participantCount - 1) throw new Error('Service returned an unexpected enrollment count');
    state.escrowId = created.escrow_id;
    state.fundingDeadline = created.funding_deadline || null;
    for (let index = 0; index < created.enrollments.length; index++) {
      const enrollment = created.enrollments[index];
      if (!enrollment?.enrollment_token) throw new Error(`Enrollment ${index + 1} has no token`);
      const participant = genKeypair();
      await apiRequest('create', {
        enrollment_token: enrollment.enrollment_token,
        refund_ln_address: refundAddresses[index + 1],
        payout_ln_address: state.payoutAddress,
      }, participant);
      state.participants.push(participant);
    }
    renderEscrowInfo();
    await showFundingInstructions();
    showStep('step-fund');
    void pollFundingStatus(++state.pollGeneration);
  } catch (error) {
    toast(error.message, false);
  } finally {
    button.disabled = false;
    button.textContent = 'Create Escrow & Start';
  }
});

function renderEscrowInfo() {
  const box = $('escrow-info');
  box.replaceChildren();
  text(box, `Escrow ID: ${state.escrowId}`);
  text(box, `Model: ${state.model}${state.model === 'm_of_n' ? ` (${state.fundingThreshold} of ${state.participantCount})` : ''}`);
  text(box, `Contribution: ${state.amountSats} sats per funder`);
  text(box, `Participants: ${state.participants.length}`);
  if (state.fundingDeadline) text(box, `Funding deadline: ${state.fundingDeadline}`);
}

async function showFundingInstructions() {
  const area = $('invoices-area');
  area.replaceChildren();
  const funders = state.model === 'single_funder' ? [state.creator] : state.participants;
  for (let index = 0; index < funders.length; index++) {
    const instruction = await apiRequest('funding_instructions', { escrow_id: state.escrowId }, funders[index]);
    if (instruction.escrow_id !== state.escrowId || typeof instruction.payment_request !== 'string' || !Number.isInteger(instruction.amount_sats)) {
      throw new Error(`Invalid funding instructions for participant ${index + 1}`);
    }
    const card = document.createElement('div');
    card.className = 'invoice-card';
    text(card, `Funder ${index + 1} | pay ${instruction.amount_sats} sats`, 'inv-label');
    const canvas = document.createElement('canvas');
    card.appendChild(canvas);
    text(card, instruction.payment_request, 'inv-bolt11');
    const actions = document.createElement('div');
    actions.className = 'invoice-actions';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn';
    copy.textContent = 'Copy invoice';
    copy.addEventListener('click', async () => { await navigator.clipboard.writeText(instruction.payment_request); toast('Invoice copied'); });
    const open = document.createElement('a');
    open.className = 'btn';
    open.href = `lightning:${instruction.payment_request}`;
    open.textContent = 'Open wallet';
    actions.append(copy, open);
    card.appendChild(actions);
    area.appendChild(card);
    await QRCode.toCanvas(canvas, instruction.payment_request, { width: 240, margin: 1, color: { dark: '#000', light: '#fff' } });
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pollFundingStatus(generation) {
  const statusElement = $('funding-status');
  setStatus(statusElement, 'Waiting for funding...', 'pending-badge');
  let consecutiveErrors = 0;
  for (let attempt = 0; attempt < 100 && generation === state.pollGeneration; attempt++) {
    try {
      let aggregate;
      const funders = state.model === 'single_funder' ? [state.creator] : state.participants;
      for (const funder of funders) aggregate = await apiRequest('fund_status', { escrow_id: state.escrowId }, funder);
      if (!aggregate || aggregate.escrow_id !== state.escrowId) throw new Error('Status response does not match this escrow');
      consecutiveErrors = 0;
      state.lifecycleState = String(aggregate.state || '').toLowerCase();
      const progress = aggregate.funded_count != null ? ` (${aggregate.funded_count}/${aggregate.funding_threshold || aggregate.total_funders})` : '';
      setStatus(statusElement, `State: ${state.lifecycleState}${progress}`, state.lifecycleState === 'active' ? 'paid-badge' : 'pending-badge');
      if (state.lifecycleState === 'active' || state.lifecycleState === 'release_pending') {
        renderLifecycleControls();
        showStep('step-release');
        return;
      }
      if (state.contract.terminalStates.includes(state.lifecycleState)) return;
    } catch (error) {
      consecutiveErrors++;
      if (consecutiveErrors >= 3) setStatus(statusElement, `Status polling failed: ${error.message}`, 'state-cancelled');
    }
    await sleep(3000);
  }
  if (generation === state.pollGeneration) setStatus(statusElement, 'Timed out waiting for funding.', 'pending-badge');
}

function operationAllowed(operation) {
  const allowed = state.contract.operationsByState[state.lifecycleState];
  return Array.isArray(allowed) ? allowed.includes(operation) : state.descriptor.service.operations.includes(operation);
}

function renderLifecycleControls() {
  $('btn-release').hidden = !operationAllowed('release');
  $('btn-refund').hidden = !operationAllowed('refund');
  $('btn-cancel').hidden = !operationAllowed('cancel');
  $('btn-dispute').hidden = !state.descriptor.service.operations.includes('disputes') && !state.contract.operationMap.disputes;
  const recipient = state.model === 'm_of_n' ? state.participants[1]?.pub : 'counterparty';
  $('release-help').textContent = `State: ${state.lifecycleState}. Release payout recipient: ${recipient || 'unavailable'}.`;
  populateDisputeParticipants();
}

function canonicalMessage(escrowId, action, recipient, nonce, timestamp, resultHash = '') {
  return `pontmore-escrow:v1:${escrowId}:${action}:${recipient}:${resultHash}:${nonce}:${timestamp}`;
}

function mutualConsent(action, recipient) {
  const nonce = `decision-${crypto.randomUUID()}`;
  const timestamp = Math.floor(Date.now() / 1000);
  const message = canonicalMessage(state.escrowId, action, recipient, nonce, timestamp);
  const digest = sha256(new TextEncoder().encode(message));
  return {
    escrow_id: state.escrowId,
    decision: {
      release_decision: 'mutual_consent',
      recipient,
      nonce,
      timestamp,
      signatures: state.participants.map((participant) => ({
        pubkey: participant.pub,
        signature: hx(schnorr.sign(digest, bx(participant.priv))),
      })),
    },
  };
}

async function settle(operation) {
  setMutationControls(true);
  try {
    const recipient = operation === 'refund' ? 'creator' : state.model === 'm_of_n' ? state.participants[1].pub : 'counterparty';
    const result = await apiRequest(operation, mutualConsent(operation, recipient));
    if (result.escrow_id !== state.escrowId || !state.contract.terminalStates.includes(String(result.state).toLowerCase())) {
      throw new Error(`${operation} response did not contain a matching terminal state`);
    }
    state.pollGeneration++;
    showDone(operation, result);
  } catch (error) {
    setStatus($('release-result'), error.message, 'state-cancelled');
  } finally {
    setMutationControls(false);
  }
}

function setMutationControls(disabled) {
  ['btn-release', 'btn-refund', 'btn-cancel', 'btn-dispute'].forEach((id) => { $(id).disabled = disabled; });
}

$('btn-release').addEventListener('click', () => settle('release'));
$('btn-refund').addEventListener('click', () => settle('refund'));
$('btn-cancel').addEventListener('click', async () => {
  setMutationControls(true);
  try {
    const result = await apiRequest('cancel', { escrow_id: state.escrowId });
    if (result.escrow_id !== state.escrowId || String(result.state).toLowerCase() !== 'canceled') throw new Error('Cancel response is not terminal');
    state.pollGeneration++;
    showDone('cancel', result);
  } catch (error) {
    setStatus($('release-result'), error.message, 'state-cancelled');
  } finally { setMutationControls(false); }
});

$('btn-dispute').addEventListener('click', async () => {
  const operation = state.contract.operationMap.disputes ? 'disputes' : 'dispute';
  if (!state.contract.operationMap[operation]) { toast('Selected schema does not define disputes', false); return; }
  const selected = state.participants[parseInt($('dispute-by-select').value, 10)] || state.creator;
  try {
    const result = await apiRequest(operation, {
      escrow_id: state.escrowId,
      dispute_class: $('dispute-class-select').value,
      summary: $('dispute-summary-input').value.trim() || undefined,
    }, selected);
    setStatus($('release-result'), `Dispute opened: ${result.state}`, 'state-disputed');
  } catch (error) { setStatus($('release-result'), error.message, 'state-cancelled'); }
});

function populateDisputeParticipants() {
  const select = $('dispute-by-select');
  select.replaceChildren();
  state.participants.forEach((participant, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = `Participant ${index + 1} | ${participant.pub.slice(0, 16)}...`;
    select.appendChild(option);
  });
}

function showDone(action, result) {
  const box = $('done-result');
  box.replaceChildren();
  text(box, `Escrow: ${state.escrowId}`);
  text(box, `Model: ${state.model}`);
  text(box, `Action: ${action}`);
  text(box, `Final state: ${result.state}`);
  text(box, `Result: ${JSON.stringify(result.payout || result.refunds || 'n/a')}`);
  showStep('step-done');
}

$('btn-restart').addEventListener('click', () => {
  state.pollGeneration++;
  state = defaultState();
  ['invoices-area', 'funding-status', 'release-result', 'done-result'].forEach((id) => $(id).replaceChildren());
  showStep('step-discover');
});
