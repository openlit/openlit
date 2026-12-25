const CONNECTOR_DESCRIPTIONS: Record<string, string> = {
	clickhouse: "ClickHouse telemetry and platform data store.",
	tempo: "Distributed traces from Grafana Tempo.",
	loki: "Logs from Grafana Loki.",
	prometheus: "Metrics from Prometheus or a compatible query API.",
	jaeger: "Distributed traces from a Jaeger endpoint.",
	"otlp-http": "Telemetry from any backend exposing OTLP JSON over HTTP.",
	claude: "Agent memory from Claude memory stores.",
	letta: "Agent archival memory from Letta.",
	mem0: "Long-term agent memory from Mem0.",
	memcode: "Long-term agent memory from MemCode.",
	zep: "Session and graph memory from Zep.",
	langgraph: "Long-term agent memory from a LangGraph Store.",
	cognee: "Documents and knowledge-graph memory from Cognee.",
	supermemory: "Long-term agent memory from Supermemory.",
	trustabl: "Agent SDK and MCP reliability scans from Trustabl.",
};

export function connectorDescription(type: string, displayName?: string): string {
	return CONNECTOR_DESCRIPTIONS[type.toLowerCase()] ||
		`${displayName || type} telemetry connector for OpenLIT.`;
}
