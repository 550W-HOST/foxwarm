export const CONCRETE_PROVIDER_TYPES = [
  'openai-completions',
  'openai-responses',
  'openai-ws',
  'openai',
  'anthropic',
] as const

export const VIRTUAL_PROVIDER_TYPES = [
  'session-hash',
  'failover',
] as const

export const KNOWN_PROVIDER_TYPES = [
  ...CONCRETE_PROVIDER_TYPES,
  ...VIRTUAL_PROVIDER_TYPES,
] as const

export type ConcreteProviderType = typeof CONCRETE_PROVIDER_TYPES[number]

export function isConcreteProviderType(value: unknown): value is ConcreteProviderType {
  return typeof value === 'string' && (CONCRETE_PROVIDER_TYPES as readonly string[]).includes(value)
}

const knownProviderType = {
  anyOf: [
    { enum: KNOWN_PROVIDER_TYPES },
    { const: '' },
  ],
  description: 'Provider protocol or virtual routing strategy. Omit or leave empty to use the OpenAI protocol.',
}

export const KNOWN_SERVICE_IDS = [
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'openrouter',
  'xai',
  'kimi',
  'zhipu',
  'qwen',
  'minimax',
  'mistral',
  'groq',
  'ollama',
  'lmstudio',
] as const

const SERVICES_BY_DEFAULT_PROVIDER_TYPE: Record<string, readonly string[]> = {
  'openai-responses': ['openai', 'xai'],
  anthropic: ['anthropic', 'minimax'],
  'openai-completions': ['google', 'deepseek', 'openrouter', 'kimi', 'zhipu', 'qwen', 'mistral', 'groq', 'ollama', 'lmstudio'],
}

const noExplicitProviderType = {
  allOf: [
    {
      anyOf: [
        { not: { required: ['providerType'] } },
        { properties: { providerType: { enum: ['', null, false] } } },
      ],
    },
    {
      anyOf: [
        { not: { required: ['provider'] } },
        { properties: { provider: { enum: ['', null, false] } } },
      ],
    },
  ],
}

const effectiveProviderTypeIs = (providerType: string) => {
  const branches: Record<string, unknown>[] = [
    {
      required: ['providerType'],
      properties: { providerType: { const: providerType } },
    },
    {
      required: ['provider'],
      properties: { provider: { const: providerType } },
      anyOf: [
        { not: { required: ['providerType'] } },
        { properties: { providerType: { enum: ['', null, false] } } },
      ],
    },
  ]
  const defaultServices = SERVICES_BY_DEFAULT_PROVIDER_TYPE[providerType]
  if (defaultServices?.length) {
    branches.push({
      required: ['service'],
      properties: { service: { enum: defaultServices } },
      ...noExplicitProviderType,
    })
  }
  return { anyOf: branches }
}

const positiveInteger = {
  type: 'integer',
  minimum: 1,
}

const openaiWebSearchOptions = {
  type: 'object',
  additionalProperties: true,
  description: 'Hosted web search for Responses and Anthropic Messages. Domain and location settings apply to both protocols.',
  properties: {
    enabled: { type: 'boolean', description: 'Enable hosted web search for eligible conversation and compaction requests.' },
    toolChoice: { enum: ['auto', 'required'], description: 'Responses tool-selection mode when hosted search is enabled.' },
    searchContextSize: { enum: ['low', 'medium', 'high'], description: 'Amount of search context requested from OpenAI.' },
    allowedDomains: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Optional domain filter for web search.' },
    userLocation: {
      type: 'object',
      additionalProperties: true,
      properties: {
        type: { const: 'approximate' },
        country: { type: 'string' },
        city: { type: 'string' },
        region: { type: 'string' },
        timezone: { type: 'string' },
      },
    },
  },
}

const openaiWebSearchConfig = {
  oneOf: [
    { type: 'boolean' },
    openaiWebSearchOptions,
  ],
  description: 'Hosted web search for Responses and Anthropic Messages. Use true/false for defaults or an object for tuning.',
}

const openaiImageGenerationPricing = {
  type: 'object',
  required: ['input', 'imageInput', 'output'],
  additionalProperties: false,
  description: 'Image model prices in USD per million tokens, used with api images. Set all three rates. Without pricing, image requests record no cost. Changing prices doesn\'t recalculate saved costs.',
  properties: {
    input: { type: 'number', minimum: 0, description: 'USD per million text input tokens.' },
    imageInput: { type: 'number', minimum: 0, description: 'USD per million reference-image input tokens.' },
    output: { type: 'number', minimum: 0, description: 'USD per million output tokens.' },
  },
}

const openaiImageGenerationOptions = {
  type: 'object',
  additionalProperties: true,
  description: 'Opt-in OpenAI Responses hosted image generation settings. Ignored by non-Responses providers.',
  properties: {
    enabled: { type: 'boolean', description: 'Enable the hosted image_generation tool for eligible Responses requests.' },
    mode: { enum: ['hosted', 'separate', 'isolated'], description: 'Hosted uses the conversation request. Separate uses generate_image with a reasoning-free request. Isolated is a legacy alias for separate.' },
    api: { enum: ['responses', 'images'], description: 'API used in separate mode. responses (default) sends a Responses request with the image tool; images calls the Images API and requires model.' },
    model: { type: 'string', minLength: 1, description: 'Image model. Required when api is images; for responses, omit it to use the provider default.' },
    action: { enum: ['auto', 'generate', 'edit'], description: 'Hosted image action. Defaults to auto.' },
    size: { type: 'string', minLength: 1, description: 'Requested output size for the hosted image model.' },
    quality: { enum: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], description: 'Requested output quality.' },
    background: { enum: ['auto', 'opaque', 'transparent'], description: 'Requested output background.' },
    outputFormat: { enum: ['png', 'jpeg', 'webp'], description: 'Requested output image format.' },
    outputCompression: { type: 'integer', minimum: 0, maximum: 100, description: 'Output compression percentage where the provider supports it.' },
    pricing: openaiImageGenerationPricing,
  },
}

const openaiImageGenerationConfig = {
  oneOf: [
    { type: 'boolean' },
    openaiImageGenerationOptions,
  ],
  description: 'Opt-in OpenAI Responses hosted image generation settings. Use true/false for defaults or an object for tuning. Ignored by non-Responses providers.',
}

const modelEffortConfig = {
  type: 'object',
  additionalProperties: true,
  description: 'First-class reasoning effort capabilities and default for this provider or model.',
  properties: {
    allowed: {
      type: 'array',
      minItems: 1,
      uniqueItems: true,
      items: { enum: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] },
      description: 'Effort levels accepted for this provider/model. Model-level values replace the provider list.',
    },
    default: {
      enum: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      description: 'Effort used when a request does not select one. Defaults to high.',
    },
  },
}

const textRedaction = {
  description: 'Replace detected private text before sending it to the model and restore known placeholders in ordinary output. Defaults to disabled; options inherit field by field from defaults to provider to model.',
  anyOf: [
    { type: 'boolean' },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        enabled: { type: 'boolean', default: false },
        endpoint: { type: 'string', pattern: '^https?://', description: 'Full URL of the text classification endpoint. Required when enabled.' },
        apiKey: { type: 'string', description: 'Optional Bearer credential for the detection service.' },
        threshold: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
        timeoutMs: { type: 'integer', minimum: 1, maximum: 2147483647, default: 30000 },
        maxConcurrency: { type: 'integer', minimum: 1, maximum: 64, default: 1, description: 'Detection requests sent to this endpoint at once, shared by all Sessions. Use 1 for a service that handles one request at a time without queueing.' },
        batchBytes: { type: 'integer', minimum: 0, maximum: 262144, default: 0, description: 'Combine short texts into detection requests of up to this many bytes. 0 sends each text separately. Combined texts give the detector more context, so results can differ slightly.' },
        keepValues: { type: 'array', items: { type: 'string', pattern: '\\S' }, default: [], description: 'Values never replaced, such as project or product names the detector mistakes for personal data. Matching ignores case. A list replaces the inherited list. Foxwarm\'s own names, such as channel platforms and message tags, are always kept.' },
        excludeLabels: { type: 'array', items: { type: 'string', pattern: '\\S' }, default: ['private_date', 'private_url'], description: 'Detection labels to leave unchanged. A list replaces the inherited one; an empty list redacts every label.' },
      },
    },
  ],
}

const defaultTextRedaction = {
  ...textRedaction,
  anyOf: [textRedaction.anyOf[0], {
    ...textRedaction.anyOf[1],
    properties: {
      ...textRedaction.anyOf[1].properties,
      knownLabels: {
        anyOf: [{ type: 'array', items: { type: 'string', pattern: '\\S' } }, { const: 'all' }],
        default: ['private_email', 'private_phone', 'private_address'],
        description: 'Labels whose detected values are also masked wherever they appear later, in every Session. Use [] to turn this off, or "all" for every label. Only valid under defaults.textRedaction.',
      },
    },
  }],
}

const wsConnectionProperties = {
  wsSteering: { type: 'boolean', default: false, description: 'Steer eligible queued input into the response in progress with `response.steer`, instead of waiting for the next step. Enable only for endpoints that support it; off by default.' },
  wsKeepAliveMs: { type: 'integer', minimum: 0, maximum: 2147483647, default: 30000, description: 'Heartbeat interval in milliseconds for new openai-ws connections. Set to 0 to disable heartbeats.' },
  wsIdleTimeoutMs: { type: 'integer', minimum: 1, maximum: 2147483647, default: 600000, description: 'How long an openai-ws connection can stay idle after release, in milliseconds.' },
  wsMaxAgeMs: { type: 'integer', minimum: 1, maximum: 2147483647, default: 3600000, description: 'Maximum age in milliseconds for reusing an openai-ws connection. OpenAI closes connections after 60 minutes.' },
  wsMaxIdleConnections: { type: 'integer', minimum: 0, maximum: 2147483647, default: 5, description: 'Maximum idle openai-ws connections to keep per concrete model. The least recently used are closed first. Set to 0 to disable reuse.' },
}

const modelDefaultProperties = {
  ...wsConnectionProperties,
  retryIntervalsMs: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 0, maximum: 2147483647 }, default: [2000, 5000, 10000, 20000, 40000, 60000], description: 'Delays in milliseconds for successive LLM retries; later retries reuse the last entry. Model overrides provider, then defaults. Virtual providers use only their own value or defaults; an alias uses those of its model. Saves apply to the next retry wait; an active wait keeps its deadline.' },
  textRedaction,
  contextLimit: { ...positiveInteger, description: 'Context limit in tokens. Known models default to built-in values.' },
  idleCompactMinutes: { type: 'number', minimum: 0, description: 'Compact idle Sessions after this many minutes from their last provider request, before the provider prompt cache expires. Zero or omitted disables idle compaction. Model overrides provider, then defaults.' },
  idleCompactMinContextPercent: { type: 'number', exclusiveMinimum: 0, maximum: 1, description: 'Minimum fraction of the context window the last request must exceed for idle compaction; default 0.5. Model overrides provider, then defaults.' },
  idleCompactSessions: {
    type: 'array',
    items: { type: 'string', pattern: '^(?:\\*(?:/main)?|[a-zA-Z0-9_-]+/\\*|(?=\\s*\\S)(?:[a-zA-Z0-9_-]+/)?[^/*\\u0000]+)$' },
    description: 'Allow idle compaction for any matching Session ID. Use exact IDs, "agent/*" for one Agent, "*/main" for every main Session, or "*" for all. The main Agent uses bare IDs. Each list replaces the inherited list (model, provider, defaults). Default: all Sessions. Use [] for none.',
  },
  maxOutput: { ...positiveInteger, description: 'Maximum output tokens requested from the provider. Known models default to built-in values. Provider-specific extraFields may override this value.' },
  providerImageOutputFormat: { enum: ['webp', 'jpeg'], description: 'Format used for optimized input images: webp, or jpeg with PNG for transparent images.' },
  maxRequestImageBytes: { type: 'integer', minimum: 1, maximum: 2147483647, description: 'Budget in base64 bytes for images in Session history sent to Responses or Chat Completions. Older images become labels in batches. Native generated-image replay takes priority.' },
  maxRequestImages: { type: 'integer', minimum: 1, maximum: 2147483647, description: 'Maximum number of distinct input images from Session history in a Responses or Chat Completions request.' },
  imageInput: { type: 'boolean', default: true, description: 'Whether the model accepts image input. Known models default to built-in values. When false, images stay in the Session but each request to this model sends a short text placeholder instead.' },
  audioInput: { type: 'boolean', default: false, description: 'Whether the model accepts audio input. Known models on supporting official services default to built-in values. When false, audio stays in the Session but each request to this model sends a short text placeholder instead. Only OpenAI Responses providers send audio.' },
}

const tokenRates = {
  cached: { type: 'number', minimum: 0, description: 'USD per million cached input tokens.' },
  input: { type: 'number', minimum: 0, description: 'USD per million uncached input tokens.' },
  output: { type: 'number', minimum: 0, description: 'USD per million output tokens, including reasoning.' },
  cacheWrite: { type: 'number', minimum: 0, description: 'USD per million 30-minute cache-write tokens. Defaults to the input rate.' },
  cacheWrite12h: { type: 'number', minimum: 0, description: 'USD per million 12-hour cache-write tokens. Defaults to the input rate.' },
}

const pricing = {
  type: 'object',
  required: ['cached', 'input', 'output'],
  additionalProperties: false,
  description: 'Estimated USD rates. Token rates, including cache writes and image generation, are per million tokens. Web search is per billable call. Set cached, input and output on each model or on a concrete provider with no models. Known models default to built-in list prices unless disabled by provider listPrices. Price changes apply to new requests.',
  properties: {
    ...tokenRates,
    webSearchPerCall: { type: 'number', minimum: 0, description: 'USD per billable web search request.' },
    imageGeneration: {
      type: 'object', additionalProperties: false,
      required: ['model', 'textInput', 'cachedTextInput', 'imageInput', 'cachedImageInput', 'imageOutput'],
      description: 'Responses image tool prices in USD per million tokens, for the named imageGeneration.model.',
      properties: {
        model: { type: 'string', minLength: 1 }, textInput: { type: 'number', minimum: 0 },
        cachedTextInput: { type: 'number', minimum: 0 }, imageInput: { type: 'number', minimum: 0 },
        cachedImageInput: { type: 'number', minimum: 0 }, imageOutput: { type: 'number', minimum: 0 },
      },
    },
    longContext: {
      type: 'object', additionalProperties: false, required: ['cached', 'input', 'output'],
      oneOf: [{ required: ['above'] }, { required: ['aboveInputTokens'] }],
      properties: { above: positiveInteger, aboveInputTokens: { type: 'integer', minimum: 1, description: 'Apply these rates to the whole request when total reported input exceeds this threshold.' }, ...tokenRates },
    },
  },
}

const listPrices = {
  oneOf: [
    { type: 'boolean' },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        scale: { type: 'number', minimum: 0, description: 'Multiplier applied to built-in list prices for this provider.' },
        longContext: { type: 'boolean', description: 'Whether built-in long-context rates apply on this provider. Default true.' },
      },
    },
  ],
  description: 'Control built-in list prices on this provider: false disables them, or an object with scale and/or longContext. Per-model pricing overrides this.',
}

const modelOverrideProperties = {
  ...modelDefaultProperties,
  pricing,
  asyncCompact: { type: 'boolean', description: 'Whether background compaction may use this provider or model. Model entries override the provider default.' },
  compactPrewarm: { enum: ['off', 'busy', 'always'], description: 'Warm the provider cache with the new history prefix after compaction. off (default) disables it; busy warms only while a turn is running; always also warms after idle compaction. Not allowed in defaults or on virtual routes; model entries override the provider default.' },
  disallowEmptyResponse: { type: 'boolean', description: 'Treat a completed response with no content and no tool calls as a retryable failure. Default false accepts it as a normal turn end. Model entries override the provider default.' },
  streamContentInactivityTimeoutMs: { type: 'integer', minimum: 1, maximum: 2147483647, default: 60000, description: 'Streaming output inactivity timeout in milliseconds. Model overrides provider; default 60000. First-output timeout and explicit caller deadline remain independent. Safety buffering uses at least 600000.' },
  effort: modelEffortConfig,
  historyReasoningField: {
    enum: ['reasoning_content', 'reasoning'],
    description: 'Assistant-history reasoning field used by this Chat Completions provider/model. Known models default to built-in values; otherwise defaults to reasoning_content.',
  },
  messageThreads: { type: 'boolean', description: 'Anthropic Messages: continue Session turns through a server-side message thread, sending only new messages. Needs a provider or relay that passes the message threads beta through. Not eligible for zero data retention. Model entries override the provider default. Default false.' },
  perMessageEffort: { type: 'boolean', description: 'Anthropic Messages and OpenAI Responses: send effort changes within the conversation so they keep the prompt cache. Known models on supporting official services default to built-in values; otherwise default false. Model entries override the provider default.' },
  keepReasoningOnError: { type: 'boolean', description: 'Override the provider default for retaining completed encrypted reasoning after a failed normal Responses stream. False disables retention; this does not resume provider execution.' },
  extraFields: { type: 'object', additionalProperties: true, description: 'Provider-specific request fields.' },
  extraHeaders: { type: 'object', additionalProperties: true, description: 'Provider-specific HTTP headers. Values are passed through to the canonical backend loader.' },
  webSearch: openaiWebSearchConfig,
  imageGeneration: openaiImageGenerationConfig,
}

const modelItem = {
  anyOf: [
    { type: 'string' },
    {
      type: 'object',
      required: ['id'],
      not: { anyOf: ['sameProviderAs', 'service', 'listPrices', 'apiKeyFile'].map((field) => ({ required: [field] })) },
      additionalProperties: true,
      properties: {
        id: { type: 'string', minLength: 1, description: 'Internal model identifier used for selection and history attribution.' },
        baseUrl: { type: 'string', pattern: '^https?://', description: 'Override the API base URL for this model. The provider protocol, key and headers still apply unless the key or headers are overridden.' },
        apiKey: { type: 'string', pattern: '\\S', description: 'Override the provider credential for this model. Accepts a ${secret:NAME} reference.' },
        upstreamModelId: { type: 'string', pattern: '\\S', description: 'Optional model identifier sent to the upstream provider. Omitted uses id; internal selection and history keep id.' },
        knownAs: { type: 'string', pattern: '\\S', description: 'Optional built-in model ID to borrow default limits, capabilities and list prices from.' },
        sameModelAs: { type: 'string', pattern: '\\S', description: 'Compatible native history model: a whole local model ID or provider/model key. Takes precedence over sameProviderAs; keeps model settings and attribution separate.' },
        ...modelOverrideProperties,
      },
    },
  ],
}

function restrictProviderFields(providerType: string, fields: string[]) {
  const present = fields.map(field => ({ required: [field] }))
  const modelList = { type: 'array', contains: { type: 'object', anyOf: present } }
  return {
    if: { not: effectiveProviderTypeIs(providerType) },
    then: { not: { anyOf: [
      ...present,
      { required: ['models'], properties: { models: modelList } },
      { required: ['model'], properties: { model: modelList } },
    ] } },
  }
}

const SERVICE_PROTOCOL_GROUPS: ReadonlyArray<{ services: readonly string[]; protocols: readonly string[] }> = [
  { services: ['openai'], protocols: ['openai', 'openai-responses', 'openai-ws', 'openai-completions'] },
  { services: ['anthropic', 'minimax'], protocols: ['anthropic'] },
  { services: ['deepseek'], protocols: ['openai-completions', 'anthropic'] },
  { services: ['xai'], protocols: ['openai', 'openai-responses', 'openai-completions'] },
  { services: ['google', 'openrouter', 'kimi', 'zhipu', 'qwen', 'mistral', 'groq', 'ollama', 'lmstudio'], protocols: ['openai-completions'] },
]

const serviceProtocolRules = SERVICE_PROTOCOL_GROUPS.map(({ services, protocols }) => {
  const allowedWithEmpty = [...protocols, '']
  return {
    if: {
      required: ['service'],
      properties: { service: { enum: services } },
    },
    then: {
      properties: {
        providerType: { anyOf: [{ enum: allowedWithEmpty }, { type: 'null' }, { const: false }] },
        provider: { anyOf: [{ enum: allowedWithEmpty }, { type: 'null' }, { const: false }] },
      },
    },
  }
})

const providerObjectEntry = {
  type: 'object',
  additionalProperties: true,
  not: { anyOf: ['upstreamModelId', 'sameModelAs', 'knownAs'].map((field) => ({ required: [field] })) },
  properties: {
    service: { enum: KNOWN_SERVICE_IDS, description: 'Built-in service shorthand (for example openai, anthropic, google, deepseek). Supplies baseUrl and default providerType; cannot be combined with baseUrl.' },
    providerType: knownProviderType,
    provider: { ...knownProviderType, deprecated: true, description: 'Legacy spelling for providerType. Prefer providerType.' },
    baseUrl: { type: 'string', description: 'Provider API base URL.' },
    apiKey: { type: 'string', description: 'Provider credential. Keep this file private.' },
    listPrices,
    sameProviderAs: { type: 'string', pattern: '\\S', description: 'Concrete provider whose same internal model IDs have compatible native history. Does not inherit connection settings, tools or prices.' },
    models: { type: 'array', items: modelItem, description: 'Preferred provider model list.' },
    model: {
      deprecated: true,
      description: 'Legacy spelling for models. Prefer models.',
      anyOf: [
        { type: 'string' },
        { type: 'array', items: modelItem },
      ],
    },
    ...modelDefaultProperties,
    pricing,
    streamContentInactivityTimeoutMs: modelOverrideProperties.streamContentInactivityTimeoutMs,
    effort: modelEffortConfig,
    historyReasoningField: modelOverrideProperties.historyReasoningField,
    asyncCompact: modelOverrideProperties.asyncCompact,
    compactPrewarm: modelOverrideProperties.compactPrewarm,
    idleCompactMinutes: modelOverrideProperties.idleCompactMinutes,
    idleCompactMinContextPercent: modelOverrideProperties.idleCompactMinContextPercent,
    requestCompression: { enum: ['gzip', 'br'], description: 'Optional request-body compression.' },
    disallowEmptyResponse: modelOverrideProperties.disallowEmptyResponse,
    messageThreads: modelOverrideProperties.messageThreads,
    perMessageEffort: modelOverrideProperties.perMessageEffort,
    keepReasoningOnError: { type: 'boolean', default: false, description: 'Provider default for retaining completed encrypted reasoning after a failed normal Responses stream. Model entries may override it; this does not resume provider execution.' },
    extraFields: modelOverrideProperties.extraFields,
    extraHeaders: modelOverrideProperties.extraHeaders,
    webSearch: modelOverrideProperties.webSearch,
    imageGeneration: modelOverrideProperties.imageGeneration,
    targets: { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true, description: 'Concrete model keys used by a virtual provider.' },
    failureThreshold: { ...positiveInteger, description: 'Consecutive failures before a non-final failover target cools down.' },
    cooldownMs: { ...positiveInteger, description: 'Failover cooldown duration in milliseconds.' },
  },
  allOf: [
    {
      if: { required: ['service'] },
      then: { not: { required: ['baseUrl'] } },
    },
    ...serviceProtocolRules,
    {
      if: effectiveProviderTypeIs('session-hash'),
      then: {
        required: ['targets'],
        properties: { targets: { minItems: 1 } },
        not: { anyOf: ['models', 'model', 'service', 'listPrices', 'knownAs', 'baseUrl', 'apiKey', 'requestCompression', 'extraFields', 'extraHeaders', 'webSearch', 'imageGeneration', 'contextLimit', 'maxOutput', 'providerImageOutputFormat', 'maxRequestImageBytes', 'maxRequestImages', 'imageInput', 'audioInput', 'textRedaction', 'pricing', 'streamContentInactivityTimeoutMs', 'effort', 'historyReasoningField', 'asyncCompact', 'compactPrewarm', 'idleCompactMinutes', 'idleCompactMinContextPercent', 'idleCompactSessions', 'disallowEmptyResponse', 'keepReasoningOnError', 'perMessageEffort', 'sameProviderAs', 'failureThreshold', 'cooldownMs'].map((field) => ({ required: [field] })) },
      },
    },
    {
      if: effectiveProviderTypeIs('failover'),
      then: {
        required: ['targets'],
        properties: { targets: { minItems: 2 } },
        not: { anyOf: ['models', 'model', 'service', 'listPrices', 'knownAs', 'baseUrl', 'apiKey', 'requestCompression', 'extraFields', 'extraHeaders', 'webSearch', 'imageGeneration', 'contextLimit', 'maxOutput', 'providerImageOutputFormat', 'maxRequestImageBytes', 'maxRequestImages', 'imageInput', 'audioInput', 'textRedaction', 'pricing', 'streamContentInactivityTimeoutMs', 'effort', 'historyReasoningField', 'asyncCompact', 'compactPrewarm', 'idleCompactMinutes', 'idleCompactMinContextPercent', 'idleCompactSessions', 'disallowEmptyResponse', 'keepReasoningOnError', 'perMessageEffort', 'sameProviderAs'].map((field) => ({ required: [field] })) },
      },
    },
    {
      if: { not: { anyOf: [effectiveProviderTypeIs('session-hash'), effectiveProviderTypeIs('failover')] } },
      then: {
        not: { anyOf: ['targets', 'failureThreshold', 'cooldownMs'].map((field) => ({ required: [field] })) },
      },
    },
    restrictProviderFields('anthropic', ['messageThreads']),
    restrictProviderFields('openai-completions', ['historyReasoningField']),
    restrictProviderFields('openai-ws', Object.keys(wsConnectionProperties)),
    {
      if: {
        anyOf: [
          { required: ['models'], properties: { models: { type: 'array', minItems: 1 } } },
          { required: ['model'], properties: { model: { anyOf: [{ type: 'array', minItems: 1 }, { type: 'string', minLength: 1 }] } } },
        ],
      },
      then: { not: { required: ['pricing'] } },
    },
  ],
}

const providerEntry = {
  oneOf: [
    {
      type: 'string',
      pattern: '\\S',
      description: 'Alias for one concrete model, written as its model key. Selecting the alias behaves like selecting that model.',
    },
    providerObjectEntry,
  ],
}

export const MODELS_CONFIG_SCHEMA = {
  $id: 'https://foxwarm.dev/schemas/models-config.json',
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'Foxwarm models configuration',
  type: 'object',
  additionalProperties: true,
  properties: {
    default: { type: 'string', minLength: 1, description: 'Default concrete or virtual model key.' },
    defaultEffort: { enum: modelEffortConfig.properties.default.enum, description: 'Reasoning effort for sessions without an override. Unsupported levels use the model default.' },
    defaultChildModel: { type: 'string', minLength: 1, description: 'Model key for new child sessions when the parent has no child model override.' },
    defaultChildEffort: { enum: modelEffortConfig.properties.default.enum, description: 'Reasoning effort for new child sessions when the parent has no child effort override.' },
    live: {
      type: 'object',
      additionalProperties: false,
      required: ['baseUrl'],
      description: 'Optional independent GPT-Live WebRTC connection. It does not inherit a conversation provider, chat fallback or routing settings; a missing API key makes Live unavailable.',
      properties: {
        baseUrl: { type: 'string', pattern: '^https?://', description: 'Absolute API root URL, without /live/sessions. Must use https except for a loopback address.' },
        apiKey: { type: 'string', description: 'Live API key. Keep this file private or use a ${secret:NAME} reference.' },
        model: { enum: ['gpt-live-1.2'], default: 'gpt-live-1.2', description: 'Supported Live model; defaults to gpt-live-1.2.' },
        iceServers: {
          type: 'array',
          description: 'Optional WebRTC ICE servers. Each entry accepts only urls, username and credential.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['urls'],
            properties: {
              urls: {
                anyOf: [
                  { type: 'string', minLength: 1 },
                  { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
                ],
                description: 'STUN or TURN URL, or a list of them.',
              },
              username: { type: 'string', description: 'Optional TURN username.' },
              credential: { type: 'string', description: 'Optional TURN credential. Accepts a ${secret:NAME} reference.' },
            },
          },
        },
      },
    },
    defaults: {
      type: 'object',
      additionalProperties: false,
      description: 'Default model settings. Concrete providers and model entries may override these values.',
      properties: { ...modelDefaultProperties, textRedaction: defaultTextRedaction },
    },
    providers: {
      type: 'object',
      minProperties: 1,
      additionalProperties: providerEntry,
      description: 'Preferred provider map.',
    },
    models: {
      type: 'object',
      minProperties: 1,
      additionalProperties: providerEntry,
      deprecated: true,
      description: 'Legacy root spelling for providers. Prefer providers.',
    },
  },
  anyOf: [{ required: ['providers'] }, { required: ['models'] }],
}

const guestAgent = {
  type: 'object',
  additionalProperties: true,
  required: ['agentId'],
  properties: {
    agentId: { type: 'string' },
    mode: { enum: ['single', 'inherited'] },
    template: { type: 'string', description: "Agent whose rules apply to this channel's guest Agents." },
    isolated: { type: 'boolean' },
    node: { type: 'string' },
  },
}

const channelCommonProperties = {
  type: {
    anyOf: [
      { enum: ['telegram', 'matrix', 'wework', 'weixin', 'qqbot'] },
      { type: 'string' },
    ],
    description: 'Known managed channel type or a custom channel type.',
  },
  enabled: { type: 'boolean' },
  channelProgress: {
    oneOf: [
      { const: false },
      {
        type: 'object',
        additionalProperties: false,
        required: ['intervalMs'],
        properties: {
          intervalMs: { type: 'integer', minimum: 30000, maximum: 1800000 },
        },
      },
    ],
    description: 'Best-effort ordinary-text tool progress. Omission or false disables it.',
  },
  allowedUsers: { type: 'array', items: { type: 'string' } },
  guestAgent,
}

const channelPropertiesByType = {
  telegram: {
    botToken: { type: 'string' },
    mainAttachUser: { type: 'string' },
  },
  matrix: {
    homeserver: { type: 'string' },
    accessToken: { type: 'string' },
    botUserId: { type: 'string' },
  },
  wework: {
    webhookUrl: { type: 'string' },
    token: { type: 'string' },
    encodingAESKey: { type: 'string' },
    listenPort: { type: 'integer', minimum: 1, maximum: 65535 },
    listenPath: { type: 'string' },
    selfName: { type: 'string' },
    aibot: {
      type: 'object',
      additionalProperties: true,
      properties: {
        stream: { type: 'boolean' },
        streamMaxContentBytes: { type: 'integer', minimum: 1 },
        websocket: {
          type: 'object',
          additionalProperties: true,
          properties: {
            enabled: { type: 'boolean' },
            botId: { type: 'string' },
            secret: { type: 'string' },
            url: { type: 'string' },
            heartbeatMs: { type: 'integer', minimum: 1 },
            reconnectMs: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
  },
  weixin: {
    baseUrl: { type: 'string' },
    token: { type: 'string' },
    routeTag: { type: 'string' },
    allowAllUsers: { type: 'boolean' },
    longPollTimeoutMs: { type: 'integer', minimum: 1 },
    loginBotType: { type: 'string' },
  },
  qqbot: {
    appId: { type: 'string' },
    clientSecret: { type: 'string' },
    requireMention: { type: 'boolean', description: 'Require @mention in QQ groups; defaults to true.' },
    groupContextLimit: { type: 'integer', minimum: 0, maximum: 50, description: 'Prior QQ group messages retained as untrusted context; defaults to 10.' },
    groupBatchWindowMs: {
      anyOf: [
        { const: 0 },
        { type: 'integer', minimum: 250, maximum: 30000 },
      ],
      description: 'Fixed non-sliding ordinary QQ group batch window in milliseconds; defaults to 5000 and 0 disables batching.',
    },
    allowAllUsers: { type: 'boolean' },
    media: {
      type: 'object',
      additionalProperties: true,
      properties: {
        imageMaxBytes: { type: 'integer', minimum: 1, maximum: 20971520, description: 'Safe inline-image threshold; larger images fall back to generic files.' },
        fileMaxBytes: { type: 'integer', minimum: 1, maximum: 209715200, description: 'Bounded inbound/fallback generic-file cap; local QQ sends are additionally capped at 100 MiB.' },
        maxTotalBytes: { type: 'integer', minimum: 1, maximum: 209715200 },
        maxAttachments: { type: 'integer', minimum: 1, maximum: 16 },
      },
    },
  },
} as const

type KnownChannelType = keyof typeof channelPropertiesByType

const channelTypeCondition = (channelType: KnownChannelType) => ({
  required: ['type'],
  properties: {
    type: { type: 'string', pattern: `^\\s*${channelType}\\s*$` },
  },
})

const channelEntry = {
  type: 'object',
  additionalProperties: true,
  properties: channelCommonProperties,
  allOf: (Object.keys(channelPropertiesByType) as KnownChannelType[]).map((channelType) => ({
    if: channelTypeCondition(channelType),
    then: { properties: channelPropertiesByType[channelType] },
  })),
}

const channelEntryWithKeyFallback = (channelType: KnownChannelType) => ({
  ...channelEntry,
  allOf: [
    ...channelEntry.allOf,
    {
      if: {
        anyOf: [
          { not: { required: ['type'] } },
          { required: ['type'], properties: { type: { type: 'string', pattern: '^\\s*$' } } },
        ],
      },
      then: { properties: channelPropertiesByType[channelType] },
    },
  ],
})

export const APP_CONFIG_SCHEMA = {
  $id: 'https://foxwarm.dev/schemas/app-config.json',
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'Foxwarm application configuration',
  type: 'object',
  additionalProperties: true,
  properties: {
    url: { type: 'string', pattern: '^https?://', description: 'Public HTTP(S) base URL used in Node setup instructions. May include a deployment path; requires restart.' },
    previewDomain: {
      type: 'string', maxLength: 189,
      pattern: '^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$',
      description: 'DNS suffix for Node HTTP previews. Use a separate domain with wildcard DNS and a wildcard certificate for HTTPS. Omit to disable previews. Requires restart.',
    },
    access: {
      type: 'object',
      additionalProperties: false,
      properties: {
        identities: {
          type: 'object',
          maxProperties: 64,
          propertyNames: { pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' },
          additionalProperties: {
            type: 'object',
            additionalProperties: false,
            required: ['token', 'surfaces'],
            properties: {
              token: { type: 'string', minLength: 1, maxLength: 4096, pattern: '^[A-Za-z0-9._~+/-]+={0,2}$' },
              surfaces: {
                type: 'object',
                additionalProperties: false,
                minProperties: 1,
                if: { anyOf: [{ required: ['webhook'] }, { required: ['acp'] }] },
                then: { maxProperties: 1 },
                properties: {
                  webui: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['sessions'],
                    properties: {
                      sessions: { type: 'array', minItems: 1, maxItems: 256, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 512 } },
                    },
                  },
                  mcp: { type: 'object', additionalProperties: false, maxProperties: 0 },
                  acp: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['grantId', 'agents'],
                    properties: {
                      grantId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
                      agents: { type: 'array', minItems: 1, maxItems: 256, uniqueItems: true, items: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' } },
                      device: { type: 'string', minLength: 1, maxLength: 80 },
                      modelSelection: { type: 'boolean' },
                      usage: { type: 'boolean' },
                    },
                  },
                  webhook: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['session', 'verify'],
                    allOf: [
                      { if: { not: { properties: { verify: { const: 'github' } } } }, then: { not: { required: ['events'] } } },
                      {
                        if: { required: ['action'], properties: { action: { const: 'toolscript' } } },
                        then: { required: ['script'], not: { required: ['wake'] } },
                        else: { not: { required: ['script'] } },
                      },
                    ],
                    properties: {
                      session: { type: 'string', minLength: 1, maxLength: 512, pattern: '^[^*]+$' },
                      verify: {
                        oneOf: [
                          { type: 'string', enum: ['github', 'bearer'] },
                          {
                            type: 'object',
                            additionalProperties: false,
                            required: ['header'],
                            properties: { header: { type: 'string', pattern: "^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$" } },
                          },
                        ],
                      },
                      events: { type: 'array', minItems: 1, maxItems: 64, uniqueItems: true, items: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' } },
                      action: { type: 'string', enum: ['message', 'toolscript'], default: 'message' },
                      wake: { type: 'boolean', default: true },
                      script: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                          code: { type: 'string', minLength: 1 },
                          filePath: { type: 'string', minLength: 1 },
                          node: { type: 'string', minLength: 1 },
                          args: { type: 'object', not: { required: ['webhook'] } },
                          timeoutSecs: { type: 'number', exclusiveMinimum: 0 },
                        },
                        anyOf: [{ required: ['code'] }, { required: ['filePath'] }],
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      description: 'Declare each access surface explicitly. ACP and webhook identities each require a dedicated token and cannot be combined with other surfaces. Saved identities apply while the HTTP server is running.',
    },
    agentTree: {
      type: 'object', additionalProperties: false,
      properties: {
        maxDepth: { type: 'integer', minimum: 0, maximum: 2147483647, default: 16 },
        maxChildren: { type: 'integer', minimum: 0, maximum: 2147483647, default: 128 },
      },
      description: 'Admission limits for Agent creator trees. Roots have depth zero; children are counted directly.',
    },
    nodeTree: {
      type: 'object', additionalProperties: false,
      properties: {
        maxDepth: { type: 'integer', minimum: 0, maximum: 2147483647, default: 16 },
        maxChildren: { type: 'integer', minimum: 0, maximum: 2147483647, default: 256 },
      },
      description: 'Admission limits for Node authorization forests. Roots have depth zero; children are counted directly.',
    },
    claudeCode: {
      type: 'object', additionalProperties: false,
      properties: {
        adapter: { type: 'string', minLength: 1, default: 'claude-agent-acp', description: 'Trusted claude-agent-acp launcher on master. Defaults to claude-agent-acp on PATH.' },
        executable: { type: 'string', minLength: 1, deprecated: true, description: 'No longer used. A value other than claude keeps Claude Code unavailable until the wrapper is moved to claudeCode.adapter.' },
        credentialLifetimeSeconds: { type: 'integer', minimum: 1, maximum: 86400, default: 3600 },
      },
      description: 'Claude Code runtime: the ACP adapter launcher on master and the renewable tool credential lifetime. Model and login remain managed by Claude Code. Requires restart.',
    },
    acpRuntimes: {
      type: 'object',
      propertyNames: { pattern: '^[a-z][a-z0-9-]{0,31}$', not: { enum: ['foxwarm', 'claude-code', 'acp'] } },
      additionalProperties: {
        type: 'object', additionalProperties: false, required: ['profile'],
        properties: {
          profile: { enum: ['antigravity'], description: 'Built-in ACP agent profile.' },
          label: { type: 'string', minLength: 1, description: 'Name shown in the WebUI.' },
          executable: { type: 'string', minLength: 1, description: 'Trusted agent launcher on master. Defaults to the profile\'s command on PATH.' },
          credentialLifetimeSeconds: { type: 'integer', minimum: 1, maximum: 86400, default: 3600 },
        },
      },
      description: 'ACP agents that Sessions can select as their runtime by name. Model and sign-in remain managed by the agent. Requires restart.',
    },
    nodeProviders: {
      type: 'object',
      propertyNames: { pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' },
      additionalProperties: {
        type: 'object', additionalProperties: false, required: ['type', 'command'],
        properties: {
          type: { const: 'executable', description: 'Trusted one-shot executable Node provider adapter.' },
          command: { type: 'string', minLength: 1, maxLength: 4096, pattern: '^\\S(?:.*\\S)?$' },
          args: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 4096 } },
          timeoutSeconds: { type: 'integer', minimum: 1, maximum: 300, default: 90 },
          parentNode: { type: 'string', pattern: '^(?:[A-Za-z0-9._:-]{1,128}|[A-Za-z0-9][A-Za-z0-9._:-]{0,63}/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})$' },
        },
      },
      description: 'Startup-only trusted Node providers. Requires restart.',
    },
    vector: {
      oneOf: [
        { const: false },
        {
          type: 'object',
          additionalProperties: true,
          properties: {
            enabled: { type: 'boolean' },
            baseUrl: { type: 'string', pattern: '^https?://' },
            lexicalIndex: { type: 'boolean', default: false },
            hybridSearch: { type: 'boolean', default: false },
          },
        },
      ],
      description: 'Optional semantic vector search. Omission or false disables it; an object enables it unless enabled is false and requires an OpenAI-compatible API base URL such as http://host:port/v1. Requires restart.',
    },
    sessionWorkers: {
      oneOf: [
        { type: 'boolean' },
        {
          type: 'object',
          additionalProperties: true,
          properties: {
            enabled: { type: 'boolean' },
            idleSeconds: { type: 'integer', minimum: 1, maximum: 86400 },
          },
        },
      ],
      description: 'Optional per-session process mode. Supplying an object enables it unless enabled is false. Requires restart.',
    },
    dbWorkers: {
      type: 'boolean',
      description: 'Run the LanceDB/vector owner in a child process. Defaults to true and requires restart.',
    },
    otlp: {
      type: 'object',
      additionalProperties: false,
      description: 'Export Foxwarm execution traces via OTLP/HTTP protobuf. Omit this setting to disable export. Changes require restart.',
      if: { not: { properties: { enabled: { const: false } }, required: ['enabled'] } },
      then: { required: ['endpoint'] },
      properties: {
        enabled: { type: 'boolean', default: true },
        endpoint: { type: 'string', pattern: '^https?://', description: 'Full traces URL, including the collector path.' },
        headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Request headers with values supplied through Foxwarm secret references.' },
        captureContent: {
          type: 'object',
          description: 'Select the content to include in traces. Omit these settings to export metadata only.',
          additionalProperties: false,
          properties: {
            systemPrompt: { type: 'boolean', default: false },
            inputMessages: { type: 'boolean', default: false },
            outputMessages: { type: 'boolean', default: false },
            toolDefinitions: { type: 'boolean', default: false },
            toolArguments: { type: 'boolean', default: false, description: 'Include arguments of authorized tool calls.' },
            toolResults: { type: 'boolean', default: false },
            reasoning: { type: 'boolean', default: false, description: 'Include reasoning in the input or output messages selected above.' },
          },
        },
      },
    },
    toolCallConfirmation: {
      type: 'boolean',
      default: false,
      description: 'Require the model to end tool calls that can have side effects with "__confirm": true. External runtimes that reorder arguments may have every such call rejected. Takes effect on restart.',
    },
    sessionAutoTitle: {
      type: 'boolean',
      default: false,
      description: 'Name an unnamed Session automatically from its first message as soon as it is sent, using one short background model request. Defaults to false; new installations enable it during first-run setup. Applies when saved in the Management Center.',
    },
    agentDefaultNode: {
      type: 'string',
      description: 'Default Node for new Sessions of Agents that have no defaultNode of their own. Placement only; it grants no access. Applies when saved in the Management Center.',
    },
    vectorMaintenance: {
      oneOf: [
        { type: 'boolean' },
        {
          type: 'object',
          additionalProperties: true,
          properties: {
            enabled: { type: 'boolean' },
            retentionHours: { type: 'integer', minimum: 1 },
          },
        },
      ],
      description: 'Automatic LanceDB maintenance. Use true/false for default retention or an object to tune retentionHours. Requires restart.',
    },
    bot: {
      type: 'object',
      additionalProperties: true,
      properties: {
        name: { type: 'string' },
        enableWebUI: { type: 'boolean' },
        enableTrigger: { type: 'boolean' },
        httpPort: { type: 'integer', minimum: 1, maximum: 65535 },
        httpHost: {
          type: 'string',
          default: '0.0.0.0',
          description: 'IP address the server listens on, such as 127.0.0.1 for this computer only. Host names are not accepted. Requires restart.',
        },
        enableTUI: { type: 'boolean' },
      },
    },
    llm: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ollamaBaseUrl: { type: 'string', description: 'Legacy vector endpoint root. Prefer top-level vector.baseUrl.' },
        contextLimit: { ...modelDefaultProperties.contextLimit, deprecated: true, description: 'Legacy fallback. Prefer defaults in models.yaml.' },
        compactKeepPercent: { type: 'number', exclusiveMinimum: 0, maximum: 1, default: 0.3 },
        compactThresholdPercent: { type: 'number', exclusiveMinimum: 0, maximum: 1, default: 0.85 },
        memoryWarningThresholdPercent: { type: 'number', exclusiveMinimum: 0, maximum: 1, default: 0.15, description: 'Warn when injected Agent memory exceeds this fraction of the model context window.' },
        compactBlockLevelMinTokens: { type: 'integer', minimum: 1 },
        compactBlockLevelForceTokens: { type: 'integer', minimum: 1 },
        compactBlockCandidateFraction: { type: 'number', minimum: 0, maximum: 1 },
        compactBlockForceCompactFraction: { type: 'number', minimum: 0, maximum: 1 },
        compactMessageForceCompactFraction: { type: 'number', minimum: 0, maximum: 1 },
        maxOutput: { ...modelDefaultProperties.maxOutput, default: 32768, deprecated: true, description: 'Legacy fallback. Prefer defaults in models.yaml.' },
        providerImageOutputFormat: { ...modelDefaultProperties.providerImageOutputFormat, default: 'webp', deprecated: true, description: 'Legacy fallback. Prefer defaults in models.yaml.' },
        openaiBaseUrl: { type: 'string' },
        openaiApiKey: { type: 'string' },
        anthropicBaseUrl: { type: 'string' },
        anthropicApiKey: { type: 'string' },
      },
    },
    paths: {
      type: 'object',
      additionalProperties: true,
      properties: {
        agentsDir: { type: 'string' },
        skillsDir: { type: 'string' },
        mcpConfigPath: { type: 'string' },
      },
    },
    channels: {
      type: 'object',
      patternProperties: Object.fromEntries(
        (Object.keys(channelPropertiesByType) as KnownChannelType[]).map((channelType) => [
          `^${channelType}$`,
          channelEntryWithKeyFallback(channelType),
        ]),
      ),
      additionalProperties: channelEntry,
    },
    asrService: {
      type: 'object',
      additionalProperties: true,
      properties: {
        enabled: { type: 'boolean' },
        url: { type: 'string' },
        key: { type: 'string' },
      },
    },
  },
}

export { TOOL_AUTHORIZATION_OPERATIONS, TOOL_AUTHORIZATION_POLICY_SCHEMA } from './toolAuthorizationPolicySchema'
export { AGENT_RULES_SCHEMA } from './agentRulesSchema'
