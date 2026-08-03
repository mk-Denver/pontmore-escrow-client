'use strict';

const { schnorr } = require('@noble/curves/secp256k1');
const { sha256 } = require('@noble/hashes/sha256');
const { hx, bx, getPubkey } = require('./keys');

const NIP98_KIND = 27235;

function computeEventId(event) {
  const canonical = JSON.stringify([
    0, event.pubkey, event.created_at, event.kind, event.tags, event.content,
  ]);
  return hx(sha256(canonical));
}

function signEvent(event, privHex) {
  event.pubkey = getPubkey(privHex);
  event.id = computeEventId(event);
  event.sig = hx(schnorr.sign(bx(event.id), bx(privHex)));
  return event;
}

function nip98Header(privHex, method, url, bodyStr) {
  const tags = [['u', url], ['method', method.toUpperCase()]];
  let content = '';
  if (bodyStr) {
    tags.push(['payload', hx(sha256(bodyStr))]);
    content = bodyStr;
  }
  const event = signEvent({
    kind: NIP98_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content,
  }, privHex);
  return 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64');
}

module.exports = { nip98Header, NIP98_KIND };
