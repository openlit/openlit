import type { Prisma, RealtimeFinding, RealtimeRule as RealtimeRuleRow } from "@prisma/client";
import prisma from "@/lib/prisma";
import getMessage from "@/constants/messages";
import { getCurrentOrganisation, getCurrentProjectForOrganisation } from "@/lib/organisation";
import { onRealtimeFinding } from "@/lib/platform/realtime/extension";
import { findActiveRealtimeRule, isWithinRuleScope } from "./rules";
import { parseEngineRuleId, retryIfChanged, toEngineRule } from "./rule-source";
import { isRealtimeMapKey } from "./attributes";
import {
	REALTIME_FINDING_STATES,
	type RealtimeFindingInput,
	type RealtimeFindingState,
	type RealtimeFindingTransition,
	type RealtimeFindingView,
} from "./types";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const RULE_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const ENVIRONMENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const DEDUPE_PATTERN = /^[a-f0-9]{16,64}$/;
const MAX_MAP_ENTRIES = 16;
const MAX_MAP_VALUE = 256;
const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_MAX_OPEN_PER_ENVIRONMENT = 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

let lastPrunedAt = 0;

function positiveIntEnv(name: string, fallback: number): number {
	const value = Number(process.env[name]);
	return Number.isInteger(value) && value > 0 ? value : fallback;
}

export class RealtimeFindingError extends Error {
	constructor(message: string, readonly status: number) {
		super(message);
	}
}

function invalid(): never {
	throw new RealtimeFindingError(getMessage().REALTIME_FINDING_INVALID, 400);
}

function stringMap(value: unknown): Record<string, string> {
	if (value === undefined || value === null) return {};
	if (typeof value !== "object" || Array.isArray(value)) invalid();
	const entries = Object.entries(value as Record<string, unknown>);
	if (entries.length > MAX_MAP_ENTRIES) invalid();
	// Keys come from the engine: collect in a Map and build a null-prototype
	// object, so no key can reach Object.prototype.
	const out = new Map<string, string>();
	for (const [key, raw] of entries) {
		if (!isRealtimeMapKey(key) || typeof raw !== "string") invalid();
		out.set(key, raw.slice(0, MAX_MAP_VALUE));
	}
	return Object.assign(Object.create(null) as Record<string, string>, Object.fromEntries(out));
}

function finiteNumber(value: unknown, { optional = false } = {}): number | undefined {
	if (value === undefined || value === null) {
		if (optional) return undefined;
		invalid();
	}
	if (typeof value !== "number" || !Number.isFinite(value)) invalid();
	return value;
}

function optionalShortString(value: unknown): string | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value !== "string" || value.length > 64) invalid();
	return value;
}

/** Strictly parse an engine finding payload; throws a 400 error on any mismatch. */
export function parseRealtimeFindingInput(body: unknown): RealtimeFindingInput {
	if (!body || typeof body !== "object" || Array.isArray(body)) invalid();
	const b = body as Record<string, unknown>;
	const str = (v: unknown, pattern: RegExp) => {
		if (typeof v !== "string" || !pattern.test(v)) invalid();
		return v;
	};
	const state = b.state;
	if (!REALTIME_FINDING_STATES.includes(state as RealtimeFindingState)) invalid();
	const observedAt = new Date(typeof b.observedAt === "string" ? b.observedAt : NaN);
	if (Number.isNaN(observedAt.getTime())) invalid();

	return {
		ruleId: str(b.ruleId, RULE_ID_PATTERN),
		revision: finiteNumber(b.revision, { optional: true }),
		state: state as RealtimeFindingState,
		organisationId: str(b.organisationId, ID_PATTERN),
		projectId: str(b.projectId, ID_PATTERN),
		environment: str(b.environment, ENVIRONMENT_PATTERN),
		group: stringMap(b.group),
		metric: optionalShortString(b.metric),
		operator: optionalShortString(b.operator),
		value: finiteNumber(b.value) as number,
		threshold: finiteNumber(b.threshold) as number,
		windowSec: finiteNumber(b.windowSec, { optional: true }),
		sampleCount: Math.max(0, Math.floor(finiteNumber(b.sampleCount, { optional: true }) ?? 0)),
		dedupeKey: str(b.dedupeKey, DEDUPE_PATTERN),
		observedAt,
		sample: stringMap(b.sample),
	};
}

export function toRealtimeFindingView(row: RealtimeFinding): RealtimeFindingView {
	const parse = (raw: string) => {
		try {
			const value = JSON.parse(raw);
			return value && typeof value === "object" && !Array.isArray(value)
				? (value as Record<string, string>)
				: {};
		} catch {
			return {};
		}
	};
	return {
		id: row.id,
		organisationId: row.organisationId,
		projectId: row.projectId,
		environment: row.environment,
		ruleId: row.ruleId,
		ruleName: row.ruleName,
		kind: row.kind,
		mode: row.mode,
		severity: row.severity,
		state: row.state,
		metric: row.metric,
		operator: row.operator,
		value: row.value,
		threshold: row.threshold,
		windowSec: row.windowSec,
		sampleCount: row.sampleCount,
		group: parse(row.group),
		sample: parse(row.sample),
		occurrences: row.occurrences,
		firstSeenAt: row.firstSeenAt.toISOString(),
		lastSeenAt: row.lastSeenAt.toISOString(),
		resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
	};
}

async function assertTenant(input: RealtimeFindingInput) {
	const messages = getMessage();
	const project = await prisma.project.findUnique({
		where: { id: input.projectId },
		select: { organisationId: true },
	});
	if (!project || project.organisationId !== input.organisationId) {
		throw new RealtimeFindingError(messages.REALTIME_FINDING_TENANT_UNKNOWN, 404);
	}
	const environment = await prisma.projectEnvironment.findUnique({
		where: { projectId_name: { projectId: input.projectId, name: input.environment } },
		select: { id: true },
	});
	if (!environment) {
		throw new RealtimeFindingError(messages.REALTIME_FINDING_TENANT_UNKNOWN, 404);
	}
}

export async function notifyRealtimeFinding(
	view: RealtimeFindingView,
	transition: RealtimeFindingTransition
) {
	try {
		await onRealtimeFinding(view, transition);
	} catch (error) {
		console.error("[realtime] finding extension failed", error);
	}
}

/**
 * The active rule a finding belongs to, with its row if it is a stored rule
 * and the finding carries a revision.
 * The engine refreshes rules on an interval, so it can still report on a
 * revision that a save has replaced. A revision is compared with the stored
 * rule, not with the cache.
 */
async function findEvaluatedRule(input: RealtimeFindingInput) {
	const stored = input.revision === undefined ? null : parseEngineRuleId(input.ruleId);
	if (!stored) return { rule: await findActiveRealtimeRule(input.ruleId), row: null };
	const row = await prisma.realtimeRule.findUnique({ where: { id: stored.id } });
	const rule = row?.enabled ? toEngineRule(row) : null;
	const valid = rule?.id === input.ruleId && rule.revision === input.revision;
	return { rule: valid ? rule : null, row };
}

/**
 * Write a finding only if its stored rule is still the one that was read, so
 * that a save closes every finding written before it and none is written after
 * it for the old rule. Otherwise fails like an update of a missing row.
 */
async function writeFinding(
	rule: RealtimeRuleRow | null,
	query: Prisma.PrismaPromise<RealtimeFinding>
): Promise<RealtimeFinding> {
	if (!rule) return query;
	const { id, definition, updatedAt } = rule;
	const unchanged = prisma.realtimeRule.update({
		where: { id, enabled: true, definition, updatedAt },
		data: { updatedAt },
	});
	return (await prisma.$transaction([unchanged, query]))[1];
}

/**
 * Record an engine finding. The rule must be active and its scope must cover
 * the finding's tenant; rule metadata comes from the server-side definition,
 * never from the payload.
 */
export function recordRealtimeFinding(input: RealtimeFindingInput) {
	return retryIfChanged(() => recordFinding(input));
}

async function recordFinding(
	input: RealtimeFindingInput
): Promise<{ transition: RealtimeFindingTransition; finding: RealtimeFindingView | null }> {
	const messages = getMessage();
	const { rule, row: ruleRow } = await findEvaluatedRule(input);
	if (!rule || !isWithinRuleScope(rule, input)) {
		throw new RealtimeFindingError(messages.REALTIME_FINDING_RULE_UNKNOWN, 404);
	}
	await assertTenant(input);

	const existing = await prisma.realtimeFinding.findUnique({
		where: { dedupeKey: input.dedupeKey },
	});
	if (
		existing &&
		(existing.organisationId !== input.organisationId ||
			existing.projectId !== input.projectId ||
			existing.environment !== input.environment ||
			existing.ruleId !== input.ruleId)
	) {
		throw new RealtimeFindingError(messages.REALTIME_FINDING_TENANT_CONFLICT, 409);
	}

	const measurement = {
		ruleName: rule.name,
		kind: rule.kind,
		mode: rule.mode,
		severity: rule.severity,
		metric: input.metric ?? null,
		operator: input.operator ?? null,
		value: input.value,
		threshold: input.threshold,
		windowSec: input.windowSec ?? null,
		sampleCount: input.sampleCount,
		group: JSON.stringify(input.group),
		sample: JSON.stringify(input.sample),
	};

	let query: Prisma.PrismaPromise<RealtimeFinding>;
	let transition: RealtimeFindingTransition;
	if (input.state === "resolved") {
		if (!existing || existing.state === "resolved") {
			return { transition: "ignored", finding: existing ? toRealtimeFindingView(existing) : null };
		}
		// Keep the breach measurement; the resolving window is often empty.
		query = prisma.realtimeFinding.update({
			where: { id: existing.id, state: "firing" },
			data: {
				state: "resolved",
				resolvedAt: input.observedAt,
			},
		});
		transition = "resolved";
	} else if (!existing) {
		// A noisy or hostile tenant cannot grow the table without bound: once an
		// environment has this many firing findings, new groups are dropped.
		const open = await prisma.realtimeFinding.count({
			where: {
				projectId: input.projectId,
				environment: input.environment,
				state: "firing",
			},
		});
		if (open >= positiveIntEnv("OPENLIT_REALTIME_MAX_OPEN_FINDINGS", DEFAULT_MAX_OPEN_PER_ENVIRONMENT)) {
			return { transition: "ignored", finding: null };
		}
		query = prisma.realtimeFinding.create({
			data: {
				...measurement,
				organisationId: input.organisationId,
				projectId: input.projectId,
				environment: input.environment,
				ruleId: input.ruleId,
				dedupeKey: input.dedupeKey,
				state: "firing",
				firstSeenAt: input.observedAt,
				lastSeenAt: input.observedAt,
			},
		});
		transition = "opened";
	} else {
		const reopened = existing.state === "resolved";
		query = prisma.realtimeFinding.update({
			where: { id: existing.id },
			data: {
				...measurement,
				state: "firing",
				lastSeenAt: input.observedAt,
				...(reopened ? { resolvedAt: null, occurrences: { increment: 1 } } : {}),
			},
		});
		transition = reopened ? "reopened" : "updated";
	}

	const row = await writeFinding(ruleRow, query);
	const view = toRealtimeFindingView(row);
	if (transition !== "updated") await notifyRealtimeFinding(view, transition);
	return { transition, finding: view };
}

/**
 * Delete resolved findings older than OPENLIT_REALTIME_FINDING_RETENTION_DAYS
 * (default 30). Runs at most once an hour per server process; the engine's
 * finding posts drive it, so no separate cron entry is needed.
 */
export async function pruneRealtimeFindings(now = new Date()): Promise<number> {
	if (now.getTime() - lastPrunedAt < PRUNE_INTERVAL_MS) return 0;
	lastPrunedAt = now.getTime();
	const days = positiveIntEnv("OPENLIT_REALTIME_FINDING_RETENTION_DAYS", DEFAULT_RETENTION_DAYS);
	const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
	const { count } = await prisma.realtimeFinding.deleteMany({
		where: { state: "resolved", resolvedAt: { lt: cutoff } },
	});
	return count;
}

/** Test hook: forget the last prune time. */
export function resetRealtimeFindingPruneClock() {
	lastPrunedAt = 0;
}

/** Findings for the caller's current project, scoped to one environment. */
export async function listRealtimeFindings(options: {
	environment: string;
	state?: string | null;
	limit?: number;
}): Promise<RealtimeFindingView[]> {
	const messages = getMessage();
	const organisation = await getCurrentOrganisation();
	if (!organisation?.id) throw new RealtimeFindingError(messages.NO_ORGANISATION_SELECTED, 400);
	const project = await getCurrentProjectForOrganisation(organisation.id);
	if (!project?.id) throw new RealtimeFindingError(messages.REALTIME_FINDING_NO_PROJECT, 400);
	const environment = String(options.environment || "").trim().toLowerCase();
	if (!ENVIRONMENT_PATTERN.test(environment)) invalid();
	const state =
		options.state && REALTIME_FINDING_STATES.includes(options.state as RealtimeFindingState)
			? options.state
			: undefined;
	const limit = Math.min(Math.max(Math.floor(options.limit || 100), 1), 500);

	const rows = await prisma.realtimeFinding.findMany({
		where: {
			organisationId: organisation.id,
			projectId: project.id,
			environment,
			...(state ? { state } : {}),
		},
		orderBy: [{ state: "asc" }, { lastSeenAt: "desc" }],
		take: limit,
	});
	return rows.map(toRealtimeFindingView);
}
