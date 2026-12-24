"""The attributes OpenLIT adds on top of the OpenTelemetry semantic conventions.

Everything else comes from ``opentelemetry.semconv`` or is set by
``opentelemetry.util.genai``. Add a name here only when neither has it.
"""

from typing import Final

# Cost. OTel has no released convention yet:
# https://github.com/open-telemetry/semantic-conventions-genai/pull/443
GEN_AI_USAGE_COST: Final = "gen_ai.usage.cost"
GEN_AI_USAGE_COST_CURRENCY: Final = "gen_ai.usage.cost.currency"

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
GEN_AI_CLIENT_INFERENCE_DURATION = "gen_ai.client.inference.duration"
# Renamed from "mistral_ai", which is what the package still has.
GEN_AI_PROVIDER_MISTRAL: Final = "mistral"
GEN_AI_RESPONSE_CACHED: Final = "gen_ai.response.cached"
# Replaces rpc.response.status_code.
RPC_STATUS_CODE: Final = "rpc.status_code"
