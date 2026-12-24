"""The attributes OpenLIT adds on top of the OpenTelemetry semantic conventions.

Everything else comes from ``opentelemetry.semconv`` or is set by
``opentelemetry.util.genai``. Add a name here only when neither has it.
"""

from typing import Final

from opentelemetry.semconv._incubating.attributes import gen_ai_attributes as GenAI

# Cost. OTel has no released convention yet:
# https://github.com/open-telemetry/semantic-conventions-genai/pull/443
GEN_AI_USAGE_COST: Final = "gen_ai.usage.cost"
GEN_AI_USAGE_COST_CURRENCY: Final = "gen_ai.usage.cost.currency"

# Set when the provider gave no token counts, so they and the cost are estimates.
OPENLIT_USAGE_ESTIMATED: Final = "openlit.usage.estimated"

# Fingerprint of an agent's prompt, tools, model and sampling settings.
OPENLIT_AGENT_VERSION_HASH: Final = "openlit.agent.version_hash"

# In the GenAI registry, but not in opentelemetry-semantic-conventions yet.
GEN_AI_MEMORY_STORE_ID: Final = "gen_ai.memory.store.id"
GEN_AI_MEMORY_RECORD_ID: Final = "gen_ai.memory.record.id"
GEN_AI_MEMORY_RECORD_COUNT: Final = "gen_ai.memory.record.count"
GEN_AI_MEMORY_QUERY_TEXT: Final = "gen_ai.memory.query.text"
GEN_AI_MEMORY_RECORDS: Final = "gen_ai.memory.records"

# Values recorded by ``@openlit.trace`` and ``openlit.start_trace``.
OPENLIT_FUNCTION_ARGS: Final = "openlit.function.args"
OPENLIT_FUNCTION_KWARGS: Final = "openlit.function.kwargs"
OPENLIT_FUNCTION_RESULT: Final = "openlit.function.result"

# In the conventions, but not in opentelemetry-semantic-conventions yet.
GEN_AI_AGENT_INVOCATION_ROOT: Final = "gen_ai.agent.invocation.root"
GEN_AI_RESPONSE_SERVICE_TIER: Final = "gen_ai.response.service_tier"
GEN_AI_TOKEN_MODALITY: Final = "gen_ai.token.modality"
GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS: Final = "gen_ai.usage.cache_write.input_tokens"
# Renamed from "mistral_ai", which is what the package still has.
GEN_AI_PROVIDER_MISTRAL: Final = "mistral"
GEN_AI_RESPONSE_CACHED: Final = "gen_ai.response.cached"
# Replaces rpc.response.status_code.
RPC_STATUS_CODE: Final = "rpc.status_code"

_Operation = GenAI.GenAiOperationNameValues
# Only spans that are themselves a model call. Agent and workflow spans carry the
# totals of the calls beneath them, so pricing those would count the cost twice.
MODEL_CALLS = frozenset(
    {
        _Operation.CHAT.value,
        _Operation.TEXT_COMPLETION.value,
        _Operation.GENERATE_CONTENT.value,
        "realtime_inference",
    }
)
