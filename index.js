#!/usr/bin/env node
'use strict';

require('dotenv').config();
const readline = require('readline/promises');
const qr = require('qrcode-terminal');
const { genKeypair, npubFromHex } = require('./lib/keys');
const { discoverEscrows } = require('./lib/nostr');
const api = require('./lib/api');

const RELAYS = (process.env.NOSTR_RELAYS || 'wss://nos.lol,wss://relay.damus.io')
  .split(',').map((s) => s.trim()).filter(Boolean);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

// ─────────────────────────────────────────────────────────────────────────────
// Terminal helpers
// ─────────────────────────────────────────────────────────────────────────────

const c = {
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

function log(m) { console.log(m); }
function ok(m) { console.log(c.green('  ✓ ') + m); }
function fail(m) { console.log(c.red('  ✗ ') + m); }
function info(m) { console.log(c.cyan('  ℹ ') + m); }
function header(m) { console.log('\n' + c.bold(c.cyan(`══ ${m} ══`))); }

async function prompt(question, def) {
  const suffix = def ? c.dim(` [${def}]`) : '';
  const answer = (await rl.question(`  ? ${question}${suffix}: `)).trim();
  return answer || def || '';
}

function showQr(text, label) {
  return new Promise((resolve) => {
    console.log();
    if (label) console.log(c.bold(`  ${label}`));
    qr.generate(text, { small: true }, (code) => {
      console.log(code.split('\n').map((l) => '  ' + l).join('\n'));
      resolve();
    });
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ─────────────────────────────────────────────────────────────────────────────
// Discover escrow services on Nostr
// ─────────────────────────────────────────────────────────────────────────────

async function discover() {
  log(c.dim(`  Querying ${RELAYS.length} relays for kind 30361 escrow descriptors…`));
  const services = await discoverEscrows(RELAYS, 8000);

  if (services.length === 0) {
    fail('No escrow services found on Nostr.');
    log(c.dim('  Tip: publish a descriptor first (operator dashboard → Publish to Nostr).'));
    return null;
  }

  log(c.green(`\n  Found ${services.length} escrow service(s):\n`));
  services.forEach((s, i) => {
    log(`  [${i + 1}] ${c.bold(s.endpoint)}`);
    log(c.dim(`      operator: ${s.pubkey.slice(0, 16)}…  models: ${(s.fundingModels || []).join(', ')}`));
  });
  return services;
}

async function selectService(services) {
  const choice = await prompt('Select service number', '1');
  const idx = parseInt(choice, 10) - 1;
  if (isNaN(idx) || idx < 0 || idx >= services.length) {
    fail('Invalid selection');
    return null;
  }
  return services[idx];
}

// ─────────────────────────────────────────────────────────────────────────────
// Wait for funding by polling fund_status
// ─────────────────────────────────────────────────────────────────────────────

async function waitForFunded(endpoint, escrowId, privHex, maxWaitMs = 300000) {
  const start = Date.now();
  process.stdout.write(c.dim('  Waiting for payment'));
  while (Date.now() - start < maxWaitMs) {
    process.stdout.write('.');
    try {
      const status = await api.fundStatus(endpoint, privHex, escrowId);
      if (status.funded || status.state === 'FUNDED') {
        process.stdout.write('\n');
        return status;
      }
      if (status.state === 'CANCELLED') {
        process.stdout.write('\n');
        return status;
      }
    } catch {}
    await sleep(3000);
  }
  process.stdout.write('\n');
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Funding models
// ─────────────────────────────────────────────────────────────────────────────

async function runSingleFunder(endpoint, amountSats, myLnAddress) {
  header('single_funder');
  const creator = genKeypair();
  const counterparty = genKeypair();
  const participants = [creator, counterparty];

  // 1. Create
  const payoutAddr = await prompt('Counterparty payout LN address', myLnAddress);
  const created = await api.create(endpoint, creator.priv, {
    amount_sats: amountSats,
    description: 'client test: single_funder',
    refund_ln_address: myLnAddress,
  });
  ok(`Escrow created: ${created.escrow_id}`);
  info(`Invitation token: ${created.invitation_token}`);

  // 2. Counterparty joins
  await api.create(endpoint, counterparty.priv, {
    amount_sats: amountSats,
    invitation_token: created.invitation_token,
    refund_ln_address: payoutAddr,
  });
  ok('Counterparty joined');

  // 3. Funding instructions
  const fi = await api.fundingInstructions(endpoint, creator.priv, created.escrow_id);
  await showQr(fi.payment_request, `Pay ${fi.amount_sats} sats (single_funder)`);
  log(c.dim(`  Invoice: ${fi.payment_request.slice(0, 48)}…`));

  // 4. Wait for payment
  const status = await waitForFunded(endpoint, created.escrow_id, creator.priv);
  if (!status || !status.funded) return fail('Funding timed out or cancelled');
  ok(`Funded! State: ${status.state}`);

  // 5. Release
  const releaseBody = api.mutualConsentRelease(created.escrow_id, 'counterparty', participants);
  const released = await api.release(endpoint, creator.priv, releaseBody);
  ok(`Released to counterparty — state: ${released.state}`);
  log(c.dim(`  Payout: ${JSON.stringify(released.payout)}`));
  return released;
}

async function runTwoParty(endpoint, amountSats, myLnAddress) {
  header('two_party');
  const creator = genKeypair();
  const counterparty = genKeypair();
  const participants = [creator, counterparty];

  const payoutAddr = await prompt('Counterparty payout LN address', myLnAddress);

  const created = await api.create(endpoint, creator.priv, {
    amount_sats: amountSats,
    description: 'client test: two_party',
    refund_ln_address: myLnAddress,
    funding_model: 'two_party',
  });
  ok(`Escrow created: ${created.escrow_id}`);

  await api.create(endpoint, counterparty.priv, {
    amount_sats: amountSats,
    invitation_token: created.invitation_token,
    refund_ln_address: payoutAddr,
  });
  ok('Counterparty joined');

  // Both funders get invoices
  const fi1 = await api.fundingInstructions(endpoint, creator.priv, created.escrow_id);
  await showQr(fi1.payment_request, `Funder 1 (creator): pay ${fi1.amount_sats} sats`);
  const fi2 = await api.fundingInstructions(endpoint, counterparty.priv, created.escrow_id);
  await showQr(fi2.payment_request, `Funder 2 (counterparty): pay ${fi2.amount_sats} sats`);
  log(c.dim('  Pay both invoices, then wait…'));

  const status = await waitForFunded(endpoint, created.escrow_id, creator.priv);
  if (!status || !status.funded) return fail('Funding timed out or cancelled');
  ok(`Funded! State: ${status.state} (${status.funded_count}/${status.total_funders})`);

  const releaseBody = api.mutualConsentRelease(created.escrow_id, 'counterparty', participants);
  const released = await api.release(endpoint, creator.priv, releaseBody);
  ok(`Released to counterparty — state: ${released.state}`);
  log(c.dim(`  Payout: ${JSON.stringify(released.payout)}`));
  return released;
}

async function runNOfM(endpoint, amountSats, myLnAddress) {
  header('n_of_m');
  const threshold = parseInt(await prompt('Funding threshold (M)', '2'), 10);
  const participantCount = parseInt(await prompt('Participant count (N)', '3'), 10);
  if (threshold < 1 || threshold > participantCount) {
    return fail('Threshold must be 1..N');
  }

  const creator = genKeypair();
  const joiners = [];
  for (let i = 0; i < participantCount - 1; i++) joiners.push(genKeypair());
  const participants = [creator, ...joiners];

  const payoutAddr = await prompt(`Payout LN address (for recipient, last joiner)`, myLnAddress);

  const created = await api.create(endpoint, creator.priv, {
    amount_sats: amountSats,
    description: `client test: n_of_m ${threshold}/${participantCount}`,
    refund_ln_address: myLnAddress,
    funding_model: 'n_of_m',
    funding_threshold: threshold,
    participant_count: participantCount,
  });
  ok(`Escrow created: ${created.escrow_id} (${threshold}/${participantCount})`);

  // Join counterparties
  for (let i = 0; i < joiners.length; i++) {
    await api.create(endpoint, joiners[i].priv, {
      amount_sats: amountSats,
      invitation_token: created.invitation_token,
      refund_ln_address: payoutAddr,
    });
    ok(`Joiner ${i + 1}/${joiners.length} joined`);
  }

  // Each funder gets an invoice
  for (let i = 0; i < participants.length; i++) {
    const fi = await api.fundingInstructions(endpoint, participants[i].priv, created.escrow_id);
    const label = i === 0 ? 'creator' : `joiner ${i}`;
    await showQr(fi.payment_request, `Funder ${i + 1} (${label}): pay ${fi.amount_sats} sats`);
  }
  log(c.dim(`  Pay at least ${threshold} of ${participantCount} invoices, then wait…`));

  const status = await waitForFunded(endpoint, created.escrow_id, creator.priv);
  if (!status || !status.funded) return fail('Funding timed out or cancelled');
  ok(`Funded! State: ${status.state} (${status.funded_count}/${status.total_funders}, threshold ${status.funding_threshold})`);

  const releaseBody = api.mutualConsentRelease(created.escrow_id, 'counterparty', participants);
  const released = await api.release(endpoint, creator.priv, releaseBody);
  ok(`Released to counterparty — state: ${released.state}`);
  log(c.dim(`  Payout: ${JSON.stringify(released.payout)}`));
  return released;
}

// ─────────────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  console.log(c.bold(c.cyan('\n⚡ Pontmore Escrow Test Client\n')));

  const cmd = process.argv[2];

  // Discover services
  let endpoint = process.env.SERVICE_ENDPOINT || '';
  let services = [];

  if (cmd === 'discover') {
    services = await discover();
    rl.close();
    return;
  }

  if (!endpoint) {
    services = await discover();
    if (!services || services.length === 0) {
      fail('No services discovered. Set SERVICE_ENDPOINT in .env to skip discovery.');
      rl.close();
      return;
    }
    const selected = await selectService(services);
    if (!selected) { rl.close(); return; }
    endpoint = selected.endpoint;
  }
  ok(`Using service: ${endpoint}`);

  // Choose funding model
  log('');
  const model = await prompt('Funding model (single_funder / two_party / n_of_m)', 'single_funder');
  const amountSats = parseInt(await prompt('Amount in sats', '1000'), 10);
  const myLnAddress = process.env.MY_LN_ADDRESS || await prompt('Your refund LN address (e.g. you@blink.sv)');

  try {
    let result;
    if (model === 'single_funder') {
      result = await runSingleFunder(endpoint, amountSats, myLnAddress);
    } else if (model === 'two_party') {
      result = await runTwoParty(endpoint, amountSats, myLnAddress);
    } else if (model === 'n_of_m') {
      result = await runNOfM(endpoint, amountSats, myLnAddress);
    } else {
      fail(`Unknown model: ${model}`);
    }

    if (result) {
      header('Done');
      ok(c.green('Scenario completed successfully.'));
    }
  } catch (err) {
    fail(err.message);
    console.error(c.dim(err.stack || ''));
  }

  rl.close();
}

main();
