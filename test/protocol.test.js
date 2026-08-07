import test from 'node:test';
import assert from 'node:assert/strict';
import {
  descriptorCoordinate,
  normalizeDescriptor,
  operationMapFromOpenApi,
  safePublicHttpsUrl,
} from '../web/protocol.js';

const descriptor = {
  version: 1,
  escrow_type: 'custodial_escrow',
  networks: ['lightning'],
  funding_rules: {},
  release_rules: {},
  dispute_rules: {},
  reference_format: 'bolt11',
  updated_at: 1,
  service: {
    transport: ['https'],
    interface: 'pontmore_escrow_http_v1',
    endpoint: 'https://escrow.example/v1',
    auth: ['nostr_http_auth'],
    operations: ['create', 'funding_instructions', 'fund_status', 'release', 'refund', 'cancel'],
    funding_model: ['single_funder'],
    release_decisions: ['mutual_consent'],
    schema_url: 'https://escrow.example/schema/v1.json',
  },
};

test('normalizes a standalone descriptor', () => {
  const normalized = normalizeDescriptor(descriptor);
  assert.equal(normalized.standalone, true);
  assert.equal(normalized.service.fundingModel, 'single_funder');
});

test('rejects a service without single_funder', () => {
  const unsupported = structuredClone(descriptor);
  unsupported.service.funding_model = ['unsupported_model'];
  assert.throws(() => normalizeDescriptor(unsupported), /does not support single_funder/);
});

test('keeps a descriptor without service discovery-only', () => {
  const { service, ...content } = descriptor;
  assert.equal(normalizeDescriptor(content).standalone, false);
});

test('rejects unsafe schema destinations', () => {
  assert.throws(() => safePublicHttpsUrl('http://example.com/schema.json'), /HTTPS/);
  assert.throws(() => safePublicHttpsUrl('https://127.0.0.1/schema.json'), /disallowed/);
});

test('uses the addressable event coordinate', () => {
  assert.equal(descriptorCoordinate({ pubkey: 'abc', tags: [['d', 'default']] }), 'abc:default');
  assert.throws(() => descriptorCoordinate({ pubkey: 'abc', tags: [] }), /d tag/);
});

test('derives canonical operation paths from OpenAPI', () => {
  const paths = Object.fromEntries(descriptor.service.operations.map((name) => [`/${name}`, { post: { summary: name } }]));
  const result = operationMapFromOpenApi({
    openapi: '3.1.0',
    paths,
    'x-pontmore-state-machine': { operations_by_state: { active: ['release'] }, terminal_states: ['released'] },
    'x-pontmore-funding-model': { single_funder: {} },
  }, descriptor.service.operations);
  assert.deepEqual(result.operationMap.release, { method: 'POST', path: '/release' });
});
