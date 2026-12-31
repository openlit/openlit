/** Local brand assets for connector catalog and connected-instance views. */
const CONNECTOR_ICONS: Record<string, string> = {
	clickhouse: "/images/connectors/clickhouse.svg",
	tempo: "/images/connectors/grafana.svg",
	loki: "/images/connectors/grafana.svg",
	prometheus: "/images/connectors/grafana.svg",
	jaeger: "/images/connectors/jaeger.svg",
	"otlp-http": "/images/connectors/otlp-http.svg",
	claude: "/images/connectors/claude.svg",
	letta: "/images/connectors/letta.svg",
	mem0: "/images/connectors/mem0.svg",
	memcode: "/images/connectors/memcode.png",
	zep: "/images/connectors/zep.svg",
	langgraph: "/images/connectors/langgraph.svg",
	cognee: "/images/connectors/cognee.svg",
	supermemory: "/images/connectors/supermemory.svg",
	trustabl: "/images/connectors/trustabl.svg",
};

export function connectorIconPath(type: string): string | undefined {
	return CONNECTOR_ICONS[type.toLowerCase()];
}
