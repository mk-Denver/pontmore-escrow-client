export const REQUIRED_OPERATIONS = [
  'create',
  'funding_instructions',
  'fund_status',
  'release',
  'refund',
  'cancel',
];

export const SUPPORTED_MODELS = ['single_funder', 'two_party', 'm_of_n'];

const REQUIRED_DESCRIPTOR_FIELDS = [
  'version',
  'escrow_type',
  'networks',
  'funding_rules',
  'release_rules',
  'dispute_rules',
  'reference_format',
  'updated_at',
];

function stringArray(value, field) {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== 'string' || !item)) {
    throw new Error(`${field} must be a non-empty string array`);
  }
  return [...new Set(value)];
}

export function safePublicHttpsUrl(value, field = 'URL') {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${field} must be an absolute URL`); }
  if (url.protocol !== 'https:') throw new Error(`${field} must use HTTPS`);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)?.slice(1).map(Number);
  const disallowedName = host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local');
  const disallowedV4 = ipv4 && (
    ipv4.some((part) => part > 255) || ipv4[0] === 0 || ipv4[0] === 10 || ipv4[0] === 127 ||
    (ipv4[0] === 169 && ipv4[1] === 254) || (ipv4[0] === 172 && ipv4[1] >= 16 && ipv4[1] <= 31) ||
    (ipv4[0] === 192 && ipv4[1] === 168) || ipv4[0] >= 224
  );
  const disallowedV6 = host === '::' || host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb');
  if (disallowedName || disallowedV4 || disallowedV6) throw new Error(`${field} targets a disallowed network destination`);
  url.hash = '';
  return url;
}

export function normalizeDescriptor(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw new Error('Descriptor content must be an object');
  for (const field of REQUIRED_DESCRIPTOR_FIELDS) {
    if (content[field] === undefined || content[field] === null) throw new Error(`Descriptor is missing ${field}`);
  }
  if (content.version !== 1) throw new Error(`Unsupported descriptor version: ${content.version}`);
  if (typeof content.escrow_type !== 'string' || !content.escrow_type) throw new Error('escrow_type must be a string');
  if (typeof content.funding_rules !== 'object' || typeof content.release_rules !== 'object' || typeof content.dispute_rules !== 'object') {
    throw new Error('Descriptor rules must be objects');
  }
  if (typeof content.reference_format !== 'string' || !content.reference_format) throw new Error('reference_format must be a string');
  if (!Number.isInteger(content.updated_at) || content.updated_at < 1) throw new Error('updated_at must be a Unix timestamp');

  const networks = stringArray(content.networks, 'networks');
  if (networks.some((network) => network !== network.toLowerCase())) throw new Error('networks must use lowercase identifiers');
  if (!content.service) return { content, standalone: false, reason: 'Descriptor has no service block' };

  const service = content.service;
  if (!service || typeof service !== 'object') throw new Error('service must be an object');
  const transports = stringArray(service.transport, 'service.transport');
  const auth = stringArray(service.auth, 'service.auth');
  const operations = stringArray(service.operations, 'service.operations');
  const models = stringArray(service.funding_model, 'service.funding_model');
  const releaseDecisions = stringArray(service.release_decisions, 'service.release_decisions');
  if (transports[0] !== 'https' || !transports.includes('https')) throw new Error('Client requires HTTPS as the canonical transport');
  if (service.interface !== 'pontmore_escrow_http_v1') throw new Error(`Unsupported service interface: ${service.interface || 'missing'}`);
  if (!auth.includes('nostr_http_auth')) throw new Error('Client requires nostr_http_auth');
  for (const operation of REQUIRED_OPERATIONS) {
    if (!operations.includes(operation)) throw new Error(`Service is missing ${operation}`);
  }
  if (operations.includes('split') !== releaseDecisions.includes('split_decision')) {
    throw new Error('split and split_decision must be advertised together');
  }
  const supportedModels = models.filter((model) => SUPPORTED_MODELS.includes(model));
  if (supportedModels.length === 0) throw new Error('Service has no supported funding model');
  if (!releaseDecisions.includes('mutual_consent')) throw new Error('Client requires mutual_consent settlement');

  return {
    content,
    standalone: true,
    service: {
      ...service,
      endpoint: safePublicHttpsUrl(service.endpoint, 'service.endpoint').href.replace(/\/$/, ''),
      schemaUrl: safePublicHttpsUrl(service.schema_url, 'service.schema_url').href,
      transports,
      auth,
      operations,
      fundingModels: supportedModels,
      releaseDecisions,
    },
  };
}

export function operationMapFromOpenApi(schema, advertisedOperations) {
  if (!schema || typeof schema !== 'object' || !String(schema.openapi || '').startsWith('3.')) {
    throw new Error('schema_url did not return an OpenAPI 3 schema');
  }
  const operationMap = {};
  for (const [path, pathItem] of Object.entries(schema.paths || {})) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const operation = pathItem?.[method];
      if (!operation) continue;
      const name = operation.operationId || operation.summary;
      if (advertisedOperations.includes(name) && !operationMap[name]) operationMap[name] = { method: method.toUpperCase(), path };
    }
  }
  for (const operation of REQUIRED_OPERATIONS) {
    if (!operationMap[operation]) throw new Error(`Schema does not define advertised operation ${operation}`);
  }
  const stateMachine = schema['x-pontmore-state-machine'];
  if (!stateMachine?.operations_by_state || !Array.isArray(stateMachine.terminal_states)) {
    throw new Error('Schema does not define the escrow state machine');
  }
  const modelRules = schema['x-pontmore-funding-model'];
  if (!modelRules || typeof modelRules !== 'object') throw new Error('Schema does not define funding model rules');
  return {
    operationMap,
    operationsByState: stateMachine.operations_by_state,
    terminalStates: stateMachine.terminal_states,
    modelRules,
    createProperties: schema.components?.schemas?.CreateRequest?.properties || {},
  };
}

export function descriptorCoordinate(event) {
  const dTags = event.tags?.filter((tag) => Array.isArray(tag) && tag[0] === 'd' && typeof tag[1] === 'string') || [];
  if (dTags.length !== 1 || !dTags[0][1]) throw new Error('Descriptor event requires exactly one non-empty d tag');
  return `${event.pubkey}:${dTags[0][1]}`;
}

export function validateNetworkTags(event, networks) {
  const tags = event.tags?.filter((tag) => Array.isArray(tag) && tag[0] === 'network').map((tag) => tag[1]) || [];
  if (tags.some((network) => !networks.includes(network))) throw new Error('network tag is not declared in content.networks');
}
