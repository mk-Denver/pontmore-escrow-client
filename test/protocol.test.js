import test from 'node:test';
import assert from 'node:assert/strict';
import {
  descriptorCoordinate,
  normalizeDescriptor,
  operationMapFromOpenApi,
  safePublicHttpsUrl,
  validateDescriptorForSelection,
} from '../web/protocol.js';

const descriptor = {
  version: 1,
  escrow_type: 'custodial_escrow',
  networks: ['lightning'],
  funding_rules: { funding_threshold: 1, participant_count: 1 },
  dispute_rules: { policy: 'operator_resolved', timeout_fallback: 'operator_decision' },
  reference_format: 'bolt11_or_custodial_escrow_reference',
  updated_at: 1,
  service: {
    schema: {
      type: 'openapi',
      url: 'https://escrow.example/schema/v1.json',
    },
  },
};

const openapiSchema = {
  openapi: '3.1.0',
  servers: [{ url: 'https://escrow.example/v1' }],
  components: {
    securitySchemes: { nostr_http_auth: { type: 'http', scheme: 'bearer', bearerFormat: 'Nostr' } },
  },
  paths: Object.fromEntries(
    ['create', 'funding_instructions', 'fund_status', 'release', 'refund', 'cancel'].map((name) => [
      `/${name}`,
      { post: { operationId: name } },
    ]),
  ),
  'x-pontmore-state-machine': {
    operations_by_state: { active: ['release'] },
    terminal_states: ['released'],
  },
  'x-pontmore-funding-model': { models: { '1_of_2': {}, '2_of_2': {} } },
  'x-pontmore-release-decisions': { formats: { mutual_consent: {} } },
};

test('normalizes a standalone descriptor', () => {
  const normalized = normalizeDescriptor(descriptor);
  assert.equal(normalized.standalone, true);
  assert.equal(normalized.schemaType, 'openapi');
  assert.equal(normalized.schemaUrl, 'https://escrow.example/schema/v1.json');
});

test('derives endpoint, operations, and capabilities from OpenAPI', () => {
  const contract = operationMapFromOpenApi(openapiSchema, descriptor.service.schema.url);
  assert.equal(contract.endpoint, 'https://escrow.example/v1');
  assert.deepEqual(contract.operationMap.release, { method: 'POST', path: '/release' });
  assert.ok(contract.fundingModels.includes('1_of_2'));
  assert.ok(contract.fundingModels.includes('2_of_2'));
  assert.ok(contract.releaseDecisions.includes('mutual_consent'));
  assert.ok(contract.auth.includes('nostr_http_auth'));
});

test('rejects schema server URL that does not match schema URL origin', () => {
  const crossOrigin = structuredClone(openapiSchema);
  crossOrigin.servers[0].url = 'https://attacker.example/v1';
  assert.throws(() => operationMapFromOpenApi(crossOrigin, descriptor.service.schema.url), /origin/);
});

test('rejects templated server URLs', () => {
  const templated = structuredClone(openapiSchema);
  templated.servers[0].url = 'https://{host}/v1';
  assert.throws(() => operationMapFromOpenApi(templated, descriptor.service.schema.url), /Templated/);
});

test('rejects a schema without nostr_http_auth', () => {
  const noAuth = structuredClone(openapiSchema);
  noAuth.components.securitySchemes = {};
  assert.throws(() => operationMapFromOpenApi(noAuth), /nostr_http_auth/);
});

test('rejects a schema without a supported funding model', () => {
  const noModel = structuredClone(openapiSchema);
  noModel['x-pontmore-funding-model'] = { models: { '3_of_3': {} } };
  assert.throws(() => operationMapFromOpenApi(noModel), /funding model/);
});

test('rejects a schema without mutual_consent', () => {
  const noConsent = structuredClone(openapiSchema);
  noConsent['x-pontmore-release-decisions'] = { formats: { operator_decision: {} } };
  assert.throws(() => operationMapFromOpenApi(noConsent), /mutual_consent/);
});

test('rejects a schema missing a required operation', () => {
  const missingOp = structuredClone(openapiSchema);
  delete missingOp.paths['/release'];
  assert.throws(() => operationMapFromOpenApi(missingOp), /release/);
});

test('keeps a descriptor without service schema discovery-only', () => {
  const { service, ...content } = descriptor;
  assert.equal(normalizeDescriptor(content).standalone, false);
});

test('rejects unsupported service.schema.type', () => {
  const badType = structuredClone(descriptor);
  badType.service.schema.type = 'smithy';
  assert.throws(() => normalizeDescriptor(badType), /Unsupported service.schema.type/);
});

test('validates funding_rules cardinality at selection', () => {
  const badThreshold = structuredClone(descriptor);
  badThreshold.funding_rules = { funding_threshold: 0, participant_count: 1 };
  assert.throws(() => validateDescriptorForSelection(normalizeDescriptor(badThreshold)), /funding_threshold/);
  const badCount = structuredClone(descriptor);
  badCount.funding_rules = { funding_threshold: 2, participant_count: 1 };
  assert.throws(() => validateDescriptorForSelection(normalizeDescriptor(badCount)), /participant_count/);
});

test('validates escrow_type network requirements at selection', () => {
  const cashuNoCashu = structuredClone(descriptor);
  cashuNoCashu.escrow_type = 'cashu_escrow';
  cashuNoCashu.networks = ['lightning'];
  assert.throws(() => validateDescriptorForSelection(normalizeDescriptor(cashuNoCashu)), /cashu/);
  const lnNoLightning = structuredClone(descriptor);
  lnNoLightning.escrow_type = 'lightning_hold_invoice';
  lnNoLightning.networks = ['bitcoin'];
  assert.throws(() => validateDescriptorForSelection(normalizeDescriptor(lnNoLightning)), /lightning/);
});

test('discovers descriptors with incomplete funding_rules as discovery-only', () => {
  const { service, ...content } = descriptor;
  content.funding_rules = {};
  const normalized = normalizeDescriptor(content);
  assert.equal(normalized.standalone, false);
  assert.throws(() => validateDescriptorForSelection(normalized), /funding_threshold/);
});

test('rejects unsafe schema destinations', () => {
  assert.throws(() => safePublicHttpsUrl('http://example.com/schema.json'), /HTTPS/);
  assert.throws(() => safePublicHttpsUrl('https://127.0.0.1/schema.json'), /disallowed/);
});

test('uses the addressable event coordinate', () => {
  assert.equal(descriptorCoordinate({ pubkey: 'abc', tags: [['d', 'default']] }), 'abc:default');
  assert.throws(() => descriptorCoordinate({ pubkey: 'abc', tags: [] }), /d tag/);
});
