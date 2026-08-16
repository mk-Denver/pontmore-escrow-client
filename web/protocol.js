export const REQUIRED_OPERATIONS = [
  'create',
  'funding_instructions',
  'fund_status',
  'release',
  'refund',
  'cancel',
];

export const SUPPORTED_MODELS = ['1_of_2', '2_of_2'];

const SUPPORTED_SCHEMA_TYPES = ['openapi'];

const CANONICAL_ESCROW_TYPES = new Set([
  'lightning_hold_invoice',
  'custodial_escrow',
  'cashu_escrow',
]);

const REQUIRED_DESCRIPTOR_FIELDS = [
  'version',
  'escrow_type',
  'networks',
  'funding_rules',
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

function validateFundingRules(rules) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw new Error('funding_rules must be an object');
  const { funding_threshold, participant_count } = rules;
  if (!Number.isInteger(funding_threshold) || funding_threshold < 1) throw new Error('funding_rules.funding_threshold must be an integer >= 1');
  if (!Number.isInteger(participant_count) || participant_count < funding_threshold) throw new Error('funding_rules.participant_count must be an integer >= funding_threshold');
}

function validateEscrowTypeNetworks(escrowType, networks) {
  if (!CANONICAL_ESCROW_TYPES.has(escrowType)) return;
  if (escrowType === 'lightning_hold_invoice' && !networks.includes('lightning')) {
    throw new Error('lightning_hold_invoice descriptor must include lightning in networks');
  }
  if (escrowType === 'cashu_escrow' && !networks.includes('cashu')) {
    throw new Error('cashu_escrow descriptor must include cashu in networks');
  }
}

function validateServiceSchema(service) {
  if (!service || typeof service !== 'object' || Array.isArray(service)) throw new Error('service must be an object');
  const schema = service.schema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('service.schema must be an object');
  if (!SUPPORTED_SCHEMA_TYPES.includes(schema.type)) throw new Error(`Unsupported service.schema.type: ${schema.type || 'missing'}`);
  if (typeof schema.url !== 'string' || !schema.url) throw new Error('service.schema.url must be a string');
  const schemaUrl = safePublicHttpsUrl(schema.url, 'service.schema.url').href;
  return { type: schema.type, url: schemaUrl };
}

export function normalizeDescriptor(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw new Error('Descriptor content must be an object');
  for (const field of REQUIRED_DESCRIPTOR_FIELDS) {
    if (content[field] === undefined || content[field] === null) throw new Error(`Descriptor is missing ${field}`);
  }
  if (content.version !== 1) throw new Error(`Unsupported descriptor version: ${content.version}`);
  if (typeof content.escrow_type !== 'string' || !content.escrow_type) throw new Error('escrow_type must be a string');
  if (typeof content.funding_rules !== 'object' || Array.isArray(content.funding_rules)) throw new Error('funding_rules must be an object');
  if (typeof content.dispute_rules !== 'object' || Array.isArray(content.dispute_rules)) throw new Error('dispute_rules must be an object');
  if (typeof content.reference_format !== 'string' || !content.reference_format) throw new Error('reference_format must be a string');
  if (!Number.isInteger(content.updated_at) || content.updated_at < 1) throw new Error('updated_at must be a Unix timestamp');

  const networks = stringArray(content.networks, 'networks');
  if (networks.some((network) => network !== network.toLowerCase())) throw new Error('networks must use lowercase identifiers');

  if (!content.service) return { content, standalone: false, reason: 'Descriptor has no service schema block' };

  const schema = validateServiceSchema(content.service);
  return {
    content,
    standalone: true,
    schemaType: schema.type,
    schemaUrl: schema.url,
  };
}

export function validateDescriptorForSelection(normalized) {
  const { content } = normalized;
  validateFundingRules(content.funding_rules);
  validateEscrowTypeNetworks(content.escrow_type, content.networks);
}

export function operationMapFromOpenApi(schema, schemaUrl) {
  if (!schema || typeof schema !== 'object' || !String(schema.openapi || '').startsWith('3.')) {
    throw new Error('service.schema.url did not return an OpenAPI 3 schema');
  }

  const servers = schema.servers;
  if (!Array.isArray(servers) || servers.length === 0 || typeof servers[0].url !== 'string' || !servers[0].url) {
    throw new Error('Schema must define at least one server URL');
  }
  if (servers[0].url.includes('{')) {
    throw new Error('Templated server URLs are not supported');
  }
  const serverUrl = safePublicHttpsUrl(servers[0].url, 'schema server URL');
  if (schemaUrl && serverUrl.hostname !== new URL(schemaUrl).hostname) {
    throw new Error('Schema server URL must match the schema URL origin');
  }
  const endpoint = serverUrl.href.replace(/\/$/, '');

  const securitySchemes = schema.components?.securitySchemes || {};
  const authSchemes = Object.keys(securitySchemes);
  if (!authSchemes.includes('nostr_http_auth')) throw new Error('Client requires nostr_http_auth');

  const operationMap = {};
  const operations = [];
  for (const [path, pathItem] of Object.entries(schema.paths || {})) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const operation = pathItem?.[method];
      if (!operation) continue;
      const name = operation.operationId || operation.summary;
      if (name && !operationMap[name]) {
        operationMap[name] = { method: method.toUpperCase(), path };
        operations.push(name);
      }
    }
  }
  for (const operation of REQUIRED_OPERATIONS) {
    if (!operationMap[operation]) throw new Error(`Schema does not define required operation ${operation}`);
  }

  const stateMachine = schema['x-pontmore-state-machine'];
  if (!stateMachine?.operations_by_state || !Array.isArray(stateMachine.terminal_states)) {
    throw new Error('Schema does not define the escrow state machine');
  }

  const modelRules = schema['x-pontmore-funding-model'];
  if (!modelRules || typeof modelRules !== 'object' || Array.isArray(modelRules)) throw new Error('Schema does not define funding model rules');
  // The schema exposes models either as a `models` map (current shape) or as a
  // flat map of model names (legacy). Accept both for resilience.
  const modelMap = modelRules.models && typeof modelRules.models === 'object' && !Array.isArray(modelRules.models)
    ? modelRules.models
    : modelRules;
  const fundingModels = Object.keys(modelMap).filter((key) => key !== 'description');
  const supportedModels = fundingModels.filter((model) => SUPPORTED_MODELS.includes(model));
  if (supportedModels.length === 0) throw new Error(`Schema supports none of the required funding models (${SUPPORTED_MODELS.join(', ')})`);

  const releaseDecisionSpec = schema['x-pontmore-release-decisions'];
  const releaseDecisions = releaseDecisionSpec?.formats ? Object.keys(releaseDecisionSpec.formats) : [];
  if (!releaseDecisions.includes('mutual_consent')) throw new Error('Client requires mutual_consent settlement');

  return {
    endpoint,
    operations,
    operationMap,
    operationsByState: stateMachine.operations_by_state,
    terminalStates: stateMachine.terminal_states,
    modelRules,
    fundingModels,
    supportedModels,
    releaseDecisions,
    auth: authSchemes,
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
