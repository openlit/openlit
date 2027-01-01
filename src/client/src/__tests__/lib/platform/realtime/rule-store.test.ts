jest.mock("@/lib/session", () => ({ getCurrentUser: jest.fn() }));
jest.mock("@/lib/organisation", () => ({
	getCurrentOrganisation: jest.fn(),
	getCurrentProjectForOrganisation: jest.fn(),
}));
jest.mock("@/lib/platform/realtime/extension", () => ({
	getExtensionRealtimeRules: jest.fn(async () => []),
	onRealtimeFinding: jest.fn(async () => undefined),
}));
jest.mock("@/lib/prisma", () => ({
	__esModule: true,
	default: {
		$transaction: jest.fn(async (queries: Promise<unknown>[]) => Promise.all(queries)),
		projectEnvironment: { findUnique: jest.fn() },
		realtimeFinding: { findMany: jest.fn(), updateMany: jest.fn() },
		realtimeRule: {
			findMany: jest.fn(),
			findFirst: jest.fn(),
			count: jest.fn(),
			create: jest.fn(),
			update: jest.fn(),
			delete: jest.fn(),
		},
	},
}));

import prisma from "@/lib/prisma";
import { getCurrentUser } from "@/lib/session";
import { getExtensionRealtimeRules, onRealtimeFinding } from "@/lib/platform/realtime/extension";
import { getCurrentOrganisation, getCurrentProjectForOrganisation } from "@/lib/organisation";
import {
	RealtimeRuleError,
	createRealtimeRule,
	deleteRealtimeRule,
	listEngineRealtimeRules,
	parseEngineRuleId,
	parseRealtimeRuleInput,
	resetRealtimeRuleCache,
	resolveRealtimeRuleScope,
	setRealtimeRuleEnabled,
	updateRealtimeRule,
} from "@/lib/platform/realtime/rule-store";

const scope = { organisationId: "org1", projectId: "proj1", environment: "production", userId: "u1" };

function body(overrides: Record<string, unknown> = {}, definition: Record<string, unknown> = {}) {
	return {
		name: "Error spike",
		mode: "window",
		severity: "critical",
		definition: {
			metric: "error_rate",
			operator: "gt",
			threshold: 0.2,
			windowSec: 300,
			minSamples: 10,
			groupBy: ["service"],
			match: [{ field: "model", op: "eq", values: ["gpt-4o"] }],
			...definition,
		},
		...overrides,
	};
}

function row(overrides: Record<string, unknown> = {}) {
	return {
		id: "r1",
		organisationId: "org1",
		projectId: "proj1",
		environment: "production",
		name: "Error spike",
		owner: "alert",
		description: "",
		kind: "threshold",
		mode: "window",
		severity: "critical",
		enabled: true,
		definition: JSON.stringify(parseRealtimeRuleInput(body()).definition),
		createdByUserId: "u1",
		updatedByUserId: "u1",
		createdAt: new Date("2026-10-01T00:00:00Z"),
		updatedAt: new Date("2026-10-01T00:00:00Z"),
		...overrides,
	};
}

// A reset also drops queued "once" values that a failed test did not use.
beforeEach(() => {
	jest.resetAllMocks();
	(prisma.$transaction as jest.Mock).mockImplementation(async (queries) => Promise.all(queries));
	(getExtensionRealtimeRules as jest.Mock).mockResolvedValue([]);
	(onRealtimeFinding as jest.Mock).mockResolvedValue(undefined);
});

describe("parseRealtimeRuleInput", () => {
	it("treats a value list on = and != as one-of, and rejects lists on single-value operators", () => {
		const match = (op: string, values: string[]) =>
			parseRealtimeRuleInput(body({}, { match: [{ field: "model", op, values }] })).definition.match;
		expect(match("eq", ["gpt-4o", "gpt-4o-mini"])).toEqual([{ field: "model", op: "in", values: ["gpt-4o", "gpt-4o-mini"] }]);
		expect(match("neq", ["a", "b"])).toEqual([{ field: "model", op: "not_in", values: ["a", "b"] }]);
		expect(match("eq", ["gpt-4o"])).toEqual([{ field: "model", op: "eq", values: ["gpt-4o"] }]);
		expect(() => match("contains", ["a", "b"])).toThrow();
		expect(() =>
			parseRealtimeRuleInput(body({}, { match: [{ field: "duration_ms", op: "gt", values: ["1", "2"] }] }))
		).toThrow();
	});

	it("accepts a valid window rule and ignores any scope in the body", () => {
		const input = parseRealtimeRuleInput(
			body({ scope: { organisationId: "other", projectId: "other" }, organisationId: "other" })
		);
		expect(input).not.toHaveProperty("scope");
		expect(input).not.toHaveProperty("organisationId");
		expect(input.definition.metric).toBe("error_rate");
	});

	it.each([
		["unknown metric", body({}, { metric: "rm -rf" })],
		["window too long", body({}, { windowSec: 7200 })],
		["window too short", body({}, { windowSec: 5 })],
		["negative threshold", body({}, { threshold: -1 })],
		["prompt attribute", body({}, { match: [{ field: "gen_ai.prompt", op: "exists" }] })],
		["unknown op", body({}, { match: [{ field: "model", op: "regex", values: [".*"] }] })],
		["too many groupBy", body({}, { groupBy: ["service", "model", "provider", "operation"] })],
		["non-numeric numeric op", body({}, { match: [{ field: "duration_ms", op: "gt", values: ["x"] }] })],
		["empty name", body({ name: "  " })],
		["oversized name", body({ name: "x".repeat(121) })],
		["instant without match", body({ mode: "instant" }, { match: [] })],
		["oversized value", body({}, { match: [{ field: "model", op: "eq", values: ["x".repeat(257)] }] })],
	])("rejects %s", (_label, input) => {
		expect(() => parseRealtimeRuleInput(input)).toThrow(RealtimeRuleError);
	});
});

describe("resolveRealtimeRuleScope", () => {
	beforeEach(() => {
		(getCurrentUser as jest.Mock).mockResolvedValue({ id: "u1" });
		(getCurrentOrganisation as jest.Mock).mockResolvedValue({ id: "org1" });
		(getCurrentProjectForOrganisation as jest.Mock).mockResolvedValue({ id: "proj1" });
		(prisma.projectEnvironment.findUnique as jest.Mock).mockResolvedValue({ id: "env1" });
	});

	it("derives the tenant from the session and normalises the environment", async () => {
		await expect(resolveRealtimeRuleScope("Staging")).resolves.toEqual({
			organisationId: "org1",
			projectId: "proj1",
			environment: "staging",
			userId: "u1",
		});
		expect(prisma.projectEnvironment.findUnique).toHaveBeenCalledWith(
			expect.objectContaining({ where: { projectId_name: { projectId: "proj1", name: "staging" } } })
		);
	});

	it("rejects environments that do not exist in the current project", async () => {
		(prisma.projectEnvironment.findUnique as jest.Mock).mockResolvedValue(null);
		await expect(resolveRealtimeRuleScope("prod")).rejects.toMatchObject({ status: 404 });
	});

	it("requires project access", async () => {
		(getCurrentProjectForOrganisation as jest.Mock).mockResolvedValue(null);
		await expect(resolveRealtimeRuleScope(undefined)).rejects.toMatchObject({ status: 403 });
	});

	it("requires a session", async () => {
		(getCurrentUser as jest.Mock).mockResolvedValue(null);
		await expect(resolveRealtimeRuleScope(undefined)).rejects.toMatchObject({ status: 401 });
	});
});

describe("rule CRUD scoping", () => {
	it("creates rules in the session scope and enforces the project cap", async () => {
		(prisma.realtimeRule.count as jest.Mock).mockResolvedValueOnce(0);
		(prisma.realtimeRule.create as jest.Mock).mockResolvedValueOnce(row());
		await createRealtimeRule(scope, "alert", parseRealtimeRuleInput(body()));
		expect((prisma.realtimeRule.create as jest.Mock).mock.calls[0][0].data).toMatchObject({
			organisationId: "org1",
			projectId: "proj1",
			environment: "production",
			owner: "alert",
			createdByUserId: "u1",
		});

		(prisma.realtimeRule.count as jest.Mock).mockResolvedValueOnce(50);
		await expect(createRealtimeRule(scope, "alert", parseRealtimeRuleInput(body()))).rejects.toMatchObject({
			status: 409,
		});
	});

	it("never updates or deletes a rule from another project or environment", async () => {
		(prisma.realtimeRule.findFirst as jest.Mock).mockResolvedValue(null);
		await expect(updateRealtimeRule(scope, "alert", "r-other", parseRealtimeRuleInput(body()))).rejects.toMatchObject({
			status: 404,
		});
		await expect(deleteRealtimeRule(scope, "alert", "r-other")).rejects.toMatchObject({ status: 404 });
		expect((prisma.realtimeRule.findFirst as jest.Mock).mock.calls[0][0].where).toEqual({
			id: "r-other",
			owner: "alert",
			organisationId: "org1",
			projectId: "proj1",
			environment: "production",
		});
		expect(prisma.realtimeRule.update).not.toHaveBeenCalled();
		expect(prisma.realtimeRule.delete).not.toHaveBeenCalled();
	});

	it("rejects malformed rule ids before querying", async () => {
		await expect(deleteRealtimeRule(scope, "alert", "../../x")).rejects.toMatchObject({ status: 404 });
		expect(prisma.realtimeRule.findFirst).not.toHaveBeenCalled();
	});
});

describe("findings of a saved rule", () => {
	const finding = {
		id: "f1", organisationId: "org1", projectId: "proj1", environment: "production", ruleId: "alert.r1",
		state: "firing", group: '{"service":"svc"}', sample: "{}", occurrences: 1, windowSec: 300,
		firstSeenAt: new Date("2026-10-02T00:00:00Z"), lastSeenAt: new Date("2026-10-02T00:00:00Z"), resolvedAt: null,
	};
	const firingRows = {
		organisationId: "org1", projectId: "proj1", environment: "production", ruleId: "alert.r1", state: "firing",
		windowSec: { not: null },
	};

	const notFound = Object.assign(new Error("Record to update not found."), { code: "P2025" });

	const mockStoredRule = (stored: ReturnType<typeof row>) =>
		(prisma.realtimeRule.findFirst as jest.Mock).mockResolvedValue(stored);
	const savedRevision = () =>
		JSON.parse((prisma.realtimeRule.update as jest.Mock).mock.calls.at(-1)[0].data.definition).revision;

	beforeEach(() => {
		mockStoredRule(row());
		(prisma.realtimeRule.update as jest.Mock).mockImplementation(async ({ data }) => row(data));
		(prisma.realtimeFinding.findMany as jest.Mock).mockResolvedValue([finding]);
	});

	const expectResolved = () => {
		expect(savedRevision()).toBe(2);
		expect(prisma.$transaction).toHaveBeenCalledTimes(1);
		expect(prisma.realtimeFinding.updateMany).toHaveBeenCalledWith({
			where: firingRows,
			data: { state: "resolved", resolvedAt: expect.any(Date) },
		});
		expect(onRealtimeFinding).toHaveBeenCalledTimes(1);
		expect(onRealtimeFinding).toHaveBeenCalledWith(
			expect.objectContaining({ id: "f1", state: "resolved", resolvedAt: expect.any(String) }),
			"resolved"
		);
	};
	const expectUntouched = (revision = 1) => {
		expect(prisma.realtimeFinding.updateMany).not.toHaveBeenCalled();
		expect(onRealtimeFinding).not.toHaveBeenCalled();
		expect(savedRevision()).toBe(revision);
	};

	it("resolves them when the rule is disabled", async () => {
		await setRealtimeRuleEnabled(scope, "alert", "r1", false);
		expectResolved();
	});

	it("resolves leftovers when a disabled rule is enabled", async () => {
		mockStoredRule(row({ enabled: false }));
		await setRealtimeRuleEnabled(scope, "alert", "r1", true);
		expectResolved();
	});

	it("starts again when another request saved the rule since it was read", async () => {
		const edited = row({ definition: JSON.stringify({ ...JSON.parse(row().definition), windowSec: 600, revision: 2 }) });
		(prisma.realtimeRule.findFirst as jest.Mock).mockResolvedValueOnce(row()).mockResolvedValueOnce(edited);
		(prisma.realtimeRule.update as jest.Mock).mockRejectedValueOnce(notFound);
		await updateRealtimeRule(scope, "alert", "r1", parseRealtimeRuleInput(body()));
		const saves = (prisma.realtimeRule.update as jest.Mock).mock.calls.map(([args]) => args.where);
		expect(saves).toEqual([
			{ id: "r1", definition: row().definition },
			{ id: "r1", definition: edited.definition },
		]);
		expect(savedRevision()).toBe(3);
		expect(onRealtimeFinding).toHaveBeenCalledTimes(1);
	});

	it("gives up with the database error when other requests keep saving the rule", async () => {
		for (let i = 0; i < 20; i++) (prisma.realtimeRule.update as jest.Mock).mockRejectedValueOnce(notFound);
		await expect(setRealtimeRuleEnabled(scope, "alert", "r1", false)).rejects.toBe(notFound);
		expect(prisma.realtimeRule.update).toHaveBeenCalledTimes(20);
		expect(onRealtimeFinding).not.toHaveBeenCalled();
	});

	it("fails when another request deleted the rule since it was read", async () => {
		(prisma.realtimeRule.findFirst as jest.Mock).mockResolvedValueOnce(row()).mockResolvedValueOnce(null);
		(prisma.realtimeRule.update as jest.Mock).mockRejectedValueOnce(notFound);
		await expect(setRealtimeRuleEnabled(scope, "alert", "r1", true)).rejects.toMatchObject({ status: 404 });
		expect(onRealtimeFinding).not.toHaveBeenCalled();
	});

	it("keeps the revision out of the saved view and ignores one sent by a client", async () => {
		mockStoredRule(row({ definition: JSON.stringify({ ...JSON.parse(row().definition), revision: 7 }) }));
		const view = await updateRealtimeRule(scope, "alert", "r1", parseRealtimeRuleInput(body({ revision: 99 }, { revision: 99 })));
		expect(savedRevision()).toBe(7);
		expect(view).not.toHaveProperty("revision");
		expect(view.definition).toEqual(parseRealtimeRuleInput(body()).definition);
	});

	it.each([
		["disabled in a full save", body({ enabled: false })],
		["metric", body({}, { metric: "error_count" })],
		["window", body({}, { windowSec: 600 })],
		["group by", body({}, { groupBy: ["model"] })],
		["additional group by field", body({}, { groupBy: ["service", "model"] })],
	])("resolves them when the edit changes: %s", async (_label, edit) => {
		await updateRealtimeRule(scope, "alert", "r1", parseRealtimeRuleInput(edit));
		expectResolved();
	});

	it("keeps them when the engine keeps evaluating the same windows", async () => {
		await updateRealtimeRule(
			scope,
			"alert",
			"r1",
			parseRealtimeRuleInput(body({ name: "Renamed", severity: "info" }, { threshold: 0.5, operator: "gte", minSamples: 1, match: [] }))
		);
		await setRealtimeRuleEnabled(scope, "alert", "r1", true);
		expectUntouched();
	});

	it("keeps them when group by fields are only reordered", async () => {
		const definition = (groupBy: string[]) => parseRealtimeRuleInput(body({}, { groupBy }));
		mockStoredRule(row({ definition: JSON.stringify(definition(["service", "model"]).definition) }));
		await updateRealtimeRule(scope, "alert", "r1", definition(["model", "service"]));
		expectUntouched();
	});

	const stored = (input: unknown) => {
		const { mode, enabled, definition } = parseRealtimeRuleInput(input);
		return row({ mode, enabled, definition: JSON.stringify({ ...definition, revision: 3 }) });
	};
	const instant = (overrides = {}, definition = {}) => body({ mode: "instant", ...overrides }, definition);

	it.each([
		["an instant rule is disabled", instant(), instant({ enabled: false })],
		["an instant rule is enabled", instant({ enabled: false }), instant()],
		["an instant rule is grouped differently", instant(), instant({}, { groupBy: ["model"] })],
		["an instant rule becomes a window rule", instant(), body()],
		["a window rule becomes an instant rule", body(), instant()],
	])("leaves them and the revision alone when %s", async (_label, before, after) => {
		mockStoredRule(stored(before));
		await updateRealtimeRule(scope, "alert", "r1", parseRealtimeRuleInput(after));
		expectUntouched(3);
	});

	it("does not notify when the save fails", async () => {
		(prisma.realtimeFinding.updateMany as jest.Mock).mockRejectedValueOnce(new Error("database is locked"));
		await expect(setRealtimeRuleEnabled(scope, "alert", "r1", false)).rejects.toThrow("database is locked");
		expect(onRealtimeFinding).not.toHaveBeenCalled();
	});

	it("saves the rule even if the extension fails", async () => {
		const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
		(onRealtimeFinding as jest.Mock).mockRejectedValueOnce(new Error("webhook down"));
		await expect(setRealtimeRuleEnabled(scope, "alert", "r1", false)).resolves.toMatchObject({ enabled: false });
		expect(onRealtimeFinding).toHaveBeenCalledTimes(1);
		log.mockRestore();
	});
});

describe("listEngineRealtimeRules", () => {
	beforeEach(() => resetRealtimeRuleCache());

	it("scopes every engine rule to its stored tenant and skips unparseable definitions", async () => {
		(prisma.realtimeRule.findMany as jest.Mock).mockResolvedValue([
			row(),
			row({ id: "r2", definition: JSON.stringify({ ...JSON.parse(row().definition), revision: 4 }) }),
			row({ id: "r3", definition: "not json" }),
		]);
		const rules = await listEngineRealtimeRules();
		expect(rules.map((rule) => rule.revision)).toEqual([1, 4]);
		expect(rules[0]).toMatchObject({
			id: "alert.r1",
			scope: { organisationId: "org1", projectId: "proj1", environment: "production" },
		});
		expect((prisma.realtimeRule.findMany as jest.Mock).mock.calls[0][0].where).toEqual({ enabled: true });
	});

	it("caches the active set briefly", async () => {
		(prisma.realtimeRule.findMany as jest.Mock).mockResolvedValue([row()]);
		await listEngineRealtimeRules();
		await listEngineRealtimeRules();
		expect(prisma.realtimeRule.findMany).toHaveBeenCalledTimes(1);
	});

	it("does not cache rules read before a save, nor drop the query that follows it", async () => {
		const revision = (value: number) =>
			row({ definition: JSON.stringify({ ...JSON.parse(row().definition), revision: value }) });
		const finish: ((rows: unknown[]) => void)[] = [];
		(prisma.realtimeRule.findMany as jest.Mock).mockImplementation(
			() => new Promise((resolve) => finish.push(resolve))
		);
		const beforeSave = listEngineRealtimeRules();
		resetRealtimeRuleCache();
		const afterSave = listEngineRealtimeRules();
		finish[0]([revision(1)]);
		await beforeSave;
		const next = listEngineRealtimeRules();
		expect(prisma.realtimeRule.findMany).toHaveBeenCalledTimes(2);
		finish[1]([revision(3)]);
		expect((await afterSave)[0].revision).toBe(3);
		expect((await next)[0].revision).toBe(3);
		expect((await listEngineRealtimeRules())[0].revision).toBe(3);
	});
});

describe("parseEngineRuleId", () => {
	it("accepts owner-prefixed ids and rejects anything else", () => {
		expect(parseEngineRuleId("alert.cmv1")).toEqual({ owner: "alert", id: "cmv1" });
		expect(parseEngineRuleId("builtin.error_rate")).toBeNull();
		expect(parseEngineRuleId("alert.../x")).toBeNull();
		expect(parseEngineRuleId("alert")).toBeNull();
	});
});
