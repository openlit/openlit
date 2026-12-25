import { NextRequest, NextResponse } from "next/server";
import { SERVER_EVENTS } from "@/constants/events";
import { getCurrentUser } from "@/lib/session";
import { getRuleById } from "@/lib/platform/rule-engine";
import { listRecentRuleTraces, getRuleTraceFieldValue } from "@/lib/platform/rule-engine/telemetry";
import PostHogServer from "@/lib/posthog";
import { getRequestEnvironment } from "@/constants/openlit-context";
import { resolveRuleEngineDatabaseConfigId } from "@/lib/platform/rule-engine/source";
import { safeRegexTestBatch } from "@/lib/platform/rule-engine/safe-regex";

type Condition = {
	field: string;
	operator: string;
	value: string;
	data_type: string;
};

type ConditionGroup = {
	condition_operator: "AND" | "OR";
	conditions: Condition[];
};

// Regex conditions are resolved up front (off the main thread, with a hard
// timeout) and looked up here by (pattern, input), so this stays synchronous
// and no user-supplied regex ever runs on the request's event loop.
const regexKey = (pattern: string, input: string) => `${pattern}\u0000${input}`;

function evalCondition(
	cond: Condition,
	traceValue: string,
	regexResults: Map<string, boolean>
): boolean {
	const { operator, value, data_type } = cond;

	if (data_type === "number") {
		const tv = parseFloat(traceValue);
		const cv = parseFloat(value);
		if (isNaN(tv)) return false;
		switch (operator) {
			case "equals": return tv === cv;
			case "not_equals": return tv !== cv;
			case "gt": return tv > cv;
			case "gte": return tv >= cv;
			case "lt": return tv < cv;
			case "lte": return tv <= cv;
			case "between": {
				const [lo, hi] = value.split(",").map(parseFloat);
				return tv >= lo && tv <= hi;
			}
		}
		return false;
	}

	switch (operator) {
		case "equals": return traceValue === value;
		case "not_equals": return traceValue !== value;
		case "contains": return traceValue.includes(value);
		case "not_contains": return !traceValue.includes(value);
		case "starts_with": return traceValue.startsWith(value);
		case "ends_with": return traceValue.endsWith(value);
		case "regex": {
			// Resolved in a worker with a hard timeout (see the preview handler
			// and safeRegexTestBatch); default to no-match if not precomputed.
			return regexResults.get(regexKey(value, traceValue)) ?? false;
		}
		case "in": return value.split(",").map((v) => v.trim()).includes(traceValue);
		case "not_in": return !value.split(",").map((v) => v.trim()).includes(traceValue);
	}
	return false;
}

function evaluateRule(
	groups: ConditionGroup[],
	groupOperator: "AND" | "OR",
	trace: Record<string, any>,
	regexResults: Map<string, boolean>
): boolean {
	if (groups.length === 0) return false;
	const groupResults = groups.map((group) => {
		if (group.conditions.length === 0) return false;
		const condResults = group.conditions.map((cond) =>
			 evalCondition(cond, getRuleTraceFieldValue(trace, cond.field), regexResults)
		);
		return group.condition_operator === "AND"
			? condResults.every(Boolean)
			: condResults.some(Boolean);
	});
	return groupOperator === "AND"
		? groupResults.every(Boolean)
		: groupResults.some(Boolean);
}

export async function POST(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
	const params = await props.params;
	const startTimestamp = Date.now();
	try {
		const user = await getCurrentUser();
		if (!user) {
			return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
		}

		const ruleId = params.id;
		const databaseConfigId = await resolveRuleEngineDatabaseConfigId(_req);

		// getRuleById returns { data: ruleObject } (not an array)
		const ruleResult = await getRuleById(ruleId, databaseConfigId);
		if ((ruleResult as any).err || !ruleResult.data) {
			return NextResponse.json({ error: "Rule not found" }, { status: 404 });
		}
		const rule = ruleResult.data as any;
		if (!rule?.id) {
			return NextResponse.json({ error: "Rule not found" }, { status: 404 });
		}

		// Fetch through the active traces connector; this is intentionally not a
		// direct ClickHouse query because rules must preview external telemetry.
		const traces = await listRecentRuleTraces(100, getRequestEnvironment(_req));

		// Build condition groups from the saved rule data
		const groups: ConditionGroup[] = (rule.condition_groups || []).map((g: any) => ({
			condition_operator: g.condition_operator || "AND",
			conditions: (g.conditions || []).map((c: any) => ({
				field: c.field,
				operator: c.operator,
				value: c.value,
				data_type: c.data_type || "string",
			})),
		}));

		// Resolve every regex condition against every trace off the main thread
		// with a hard timeout, so an author-supplied catastrophic pattern can't
		// block the event loop (ReDoS). Everything else is matched synchronously.
		const regexPairs: Array<{ pattern: string; input: string }> = [];
		for (const trace of traces) {
			for (const group of groups) {
				for (const cond of group.conditions) {
					if (cond.operator === "regex" && cond.data_type !== "number") {
						regexPairs.push({ pattern: cond.value, input: getRuleTraceFieldValue(trace, cond.field) });
					}
				}
			}
		}
		const regexBools = await safeRegexTestBatch(regexPairs);
		const regexResults = new Map<string, boolean>();
		regexPairs.forEach((p, i) => regexResults.set(regexKey(p.pattern, p.input), regexBools[i]));

		// Return only the top 5 matched traces
		const results = traces
			.filter((trace: any) =>
				evaluateRule(groups, rule.group_operator || "AND", trace, regexResults)
			)
			.slice(0, 5)
			.map((trace: any) => ({
				TraceId: trace.TraceId,
				SpanId: trace.SpanId,
				ServiceName: trace.ServiceName,
				SpanName: trace.SpanName,
				matched: true,
			}));

		PostHogServer.fireEvent({
			event: SERVER_EVENTS.RULE_PREVIEW_SUCCESS,
			startTimestamp,
		});
		return NextResponse.json({ results });
	} catch (err: any) {
		PostHogServer.fireEvent({
			event: SERVER_EVENTS.RULE_PREVIEW_FAILURE,
			startTimestamp,
		});
		const message = err?.message || "Internal server error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}
