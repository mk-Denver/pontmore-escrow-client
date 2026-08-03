'use strict';

const WebSocket = require('ws');

/**
 * Query Nostr relays for kind 30361 escrow descriptor events (Pontmore protocol),
 * parse their content as the PIP-01 descriptor, and return discoverable services.
 *
 * @param {string[]} relays
 * @param {number} timeoutMs  — how long to collect events (default 8s)
 * @returns {Promise<Array<{pubkey, eventId, createdAt, endpoint, fundingModels, descriptor}>>}
 */
async function discoverEscrows(relays, timeoutMs = 8000) {
  const seen = new Map(); // eventId -> result

  await Promise.all(relays.map((relay) => queryRelay(relay, timeoutMs, seen)));

  return Array.from(seen.values()).sort((a, b) => b.createdAt - a.createdAt);
}

function queryRelay(relay, timeoutMs, seen) {
  return new Promise((resolve) => {
    let ws;
    let settled = false;
    const subId = 'disc-' + Math.random().toString(36).slice(2, 10);

    const finish = () => {
      if (settled) return;
      settled = true;
      try { ws?.close(); } catch {}
      resolve();
    };

    try {
      ws = new WebSocket(relay);
    } catch {
      return resolve();
    }

    const timer = setTimeout(finish, timeoutMs);

    ws.on('open', () => {
      ws.send(JSON.stringify(['REQ', subId, { kinds: [30361] }]));
    });

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg[0] === 'EVENT' && msg[2]?.kind === 30361) {
          const event = msg[2];
          if (seen.has(event.id)) return;
          const parsed = parseDescriptor(event);
          if (parsed) seen.set(event.id, parsed);
        }
      } catch {}
    });

    ws.on('error', () => finish());
    ws.on('close', () => {
      clearTimeout(timer);
      finish();
    });
  });
}

function parseDescriptor(event) {
  try {
    const descriptor = JSON.parse(event.content);
    const svc = descriptor.service;
    if (!svc || !svc.endpoint) return null;
    return {
      pubkey: event.pubkey,
      eventId: event.id,
      createdAt: event.created_at,
      endpoint: svc.endpoint,
      fundingModels: Array.isArray(svc.funding_model) ? svc.funding_model : [],
      releaseDecisions: svc.release_decisions || [],
      descriptor,
    };
  } catch {
    return null;
  }
}

module.exports = { discoverEscrows };
