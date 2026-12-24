/**
 * Names that `@opentelemetry/genai-util` does not export.
 *
 * OpenTelemetry asks libraries to copy the names that are not stable yet, and the
 * package that has them takes a fifth of a second to load. A test compares the
 * copies with it.
 */

// Copied from `@opentelemetry/semantic-conventions/incubating`.
export const ATTR_DB_RESPONSE_RETURNED_ROWS = 'db.response.returned_rows';
export const ATTR_GEN_AI_AGENT_DESCRIPTION = 'gen_ai.agent.description';
export const ATTR_GEN_AI_AGENT_ID = 'gen_ai.agent.id';
export const ATTR_GEN_AI_AGENT_NAME = 'gen_ai.agent.name';
export const ATTR_GEN_AI_AGENT_VERSION = 'gen_ai.agent.version';
export const ATTR_GEN_AI_CONVERSATION_ID = 'gen_ai.conversation.id';
export const ATTR_GEN_AI_DATA_SOURCE_ID = 'gen_ai.data_source.id';
export const ATTR_GEN_AI_INPUT_MESSAGES = 'gen_ai.input.messages';
export const ATTR_GEN_AI_OPERATION_NAME = 'gen_ai.operation.name';
export const ATTR_GEN_AI_OUTPUT_MESSAGES = 'gen_ai.output.messages';
export const ATTR_GEN_AI_OUTPUT_TYPE = 'gen_ai.output.type';
export const ATTR_GEN_AI_PROVIDER_NAME = 'gen_ai.provider.name';
export const ATTR_GEN_AI_REQUEST_MAX_TOKENS = 'gen_ai.request.max_tokens';
export const ATTR_GEN_AI_REQUEST_MODEL = 'gen_ai.request.model';
export const ATTR_GEN_AI_REQUEST_STREAM = 'gen_ai.request.stream';
export const ATTR_GEN_AI_REQUEST_TEMPERATURE = 'gen_ai.request.temperature';
export const ATTR_GEN_AI_REQUEST_TOP_K = 'gen_ai.request.top_k';
export const ATTR_GEN_AI_REQUEST_TOP_P = 'gen_ai.request.top_p';
export const ATTR_GEN_AI_RESPONSE_FINISH_REASONS = 'gen_ai.response.finish_reasons';
export const ATTR_GEN_AI_RESPONSE_ID = 'gen_ai.response.id';
export const ATTR_GEN_AI_RESPONSE_MODEL = 'gen_ai.response.model';
export const ATTR_GEN_AI_RETRIEVAL_DOCUMENTS = 'gen_ai.retrieval.documents';
export const ATTR_GEN_AI_RETRIEVAL_QUERY_TEXT = 'gen_ai.retrieval.query.text';
export const ATTR_GEN_AI_SYSTEM_INSTRUCTIONS = 'gen_ai.system_instructions';
export const ATTR_GEN_AI_TOOL_CALL_ARGUMENTS = 'gen_ai.tool.call.arguments';
export const ATTR_GEN_AI_TOOL_CALL_RESULT = 'gen_ai.tool.call.result';
export const ATTR_GEN_AI_TOOL_DEFINITIONS = 'gen_ai.tool.definitions';
export const ATTR_GEN_AI_TOOL_NAME = 'gen_ai.tool.name';
export const ATTR_GEN_AI_TOOL_TYPE = 'gen_ai.tool.type';
export const ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS = 'gen_ai.usage.cache_read.input_tokens';
export const ATTR_GEN_AI_USAGE_INPUT_TOKENS = 'gen_ai.usage.input_tokens';
export const ATTR_GEN_AI_USAGE_OUTPUT_TOKENS = 'gen_ai.usage.output_tokens';
export const ATTR_HW_GPU_TASK = 'hw.gpu.task';
export const ATTR_HW_ID = 'hw.id';
export const ATTR_HW_NAME = 'hw.name';
export const ATTR_HW_TYPE = 'hw.type';
export const ATTR_HW_VENDOR = 'hw.vendor';
export const ATTR_MCP_METHOD_NAME = 'mcp.method.name';
export const ATTR_MCP_PROTOCOL_VERSION = 'mcp.protocol.version';
export const ATTR_MCP_RESOURCE_URI = 'mcp.resource.uri';
export const ATTR_MCP_SESSION_ID = 'mcp.session.id';
export const ATTR_GEN_AI_PROMPT_NAME = 'gen_ai.prompt.name';
export const ATTR_OPENAI_API_TYPE = 'openai.api.type';
export const ATTR_OPENAI_RESPONSE_SYSTEM_FINGERPRINT = 'openai.response.system_fingerprint';
export const ATTR_JSONRPC_REQUEST_ID = 'jsonrpc.request.id';
export const ATTR_RPC_STATUS_CODE = 'rpc.status_code';
export const METRIC_GEN_AI_CLIENT_OPERATION_DURATION = 'gen_ai.client.operation.duration';
export const METRIC_HW_FAN_SPEED_RATIO = 'hw.fan.speed_ratio';
export const METRIC_HW_GPU_MEMORY_LIMIT = 'hw.gpu.memory.limit';
export const METRIC_HW_GPU_MEMORY_USAGE = 'hw.gpu.memory.usage';
export const METRIC_HW_GPU_UTILIZATION = 'hw.gpu.utilization';
export const METRIC_HW_POWER = 'hw.power';
export const METRIC_HW_TEMPERATURE = 'hw.temperature';
export const METRIC_MCP_CLIENT_OPERATION_DURATION = 'mcp.client.operation.duration';
export const METRIC_MCP_SERVER_OPERATION_DURATION = 'mcp.server.operation.duration';

// Our own, listed in `sdk/shared/names.json` so that every SDK uses the same.

// Cost. OpenTelemetry has no released convention yet:
// https://github.com/open-telemetry/semantic-conventions-genai/pull/443
export const GEN_AI_USAGE_COST = 'gen_ai.usage.cost';
export const GEN_AI_USAGE_COST_CURRENCY = 'gen_ai.usage.cost.currency';

/** Fingerprint of an agent's prompt, tools, model and sampling settings. */
export const OPENLIT_AGENT_VERSION_HASH = 'openlit.agent.version_hash';

/** Set when the provider gave no token counts, so they and the cost are estimates. */
export const OPENLIT_USAGE_ESTIMATED = 'openlit.usage.estimated';

/** Values recorded by `openlit.trace` and `openlit.startTrace`. */
export const OPENLIT_FUNCTION_ARGS = 'openlit.function.args';
export const OPENLIT_FUNCTION_RESULT = 'openlit.function.result';

// In the GenAI conventions, but not in the package yet.
export const GEN_AI_AGENT_INVOCATION_ROOT = 'gen_ai.agent.invocation.root';
export const GEN_AI_REQUEST_SERVICE_TIER = 'gen_ai.request.service_tier';
export const GEN_AI_RESPONSE_SERVICE_TIER = 'gen_ai.response.service_tier';
export const GEN_AI_REQUEST_PREVIOUS_RESPONSE_ID = 'gen_ai.request.previous_response.id';
export const GEN_AI_REQUEST_STREAM_CURSOR = 'gen_ai.request.stream_cursor';
export const GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK = 'gen_ai.response.time_to_first_chunk';
export const GEN_AI_RESPONSE_STATUS = 'gen_ai.response.status';
export const GEN_AI_RESPONSE_CACHED = 'gen_ai.response.cached';
export const GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS = 'gen_ai.usage.cache_write.input_tokens';
export const GEN_AI_MEMORY_STORE_ID = 'gen_ai.memory.store.id';
export const GEN_AI_MEMORY_RECORD_ID = 'gen_ai.memory.record.id';
export const GEN_AI_MEMORY_RECORD_COUNT = 'gen_ai.memory.record.count';
export const GEN_AI_MEMORY_QUERY_TEXT = 'gen_ai.memory.query.text';
export const GEN_AI_MEMORY_RECORDS = 'gen_ai.memory.records';
export const GEN_AI_RETRIEVAL_TOP_K = 'gen_ai.retrieval.top_k';
export const GEN_AI_RETRIEVAL_DURATION = 'gen_ai.retrieval.duration';
