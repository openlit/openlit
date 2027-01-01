jest.mock("@/lib/prisma", () => ({
	__esModule: true,
	default: {
		$transaction: jest.fn(async (queries: Promise<unknown>[]) => Promise.all(queries)),
		project: { findUnique: jest.fn() },
		projectEnvironment: { findUnique: jest.fn() },
		realtimeRule: { findMany: jest.fn(async () => []), findUnique: jest.fn(), update: jest.fn() },
		realtimeFinding: {
			findUnique: jest.fn(),
			create: jest.fn(),
			update: jest.fn(),
			findMany: jest.fn(),
			count: jest.fn(async () => 0),
			deleteMany: jest.fn(async () => ({ count: 0 })),
		},
	},
}));
jest.mock("@/lib/organisation", () => ({
	getCurrentOrganisation: jest.fn(),
	getCurrentProjectForOrganisation: jest.fn(),
}));
jest.mock("@/lib/platform/realtime/extension", () => ({
	getExtensionRealtimeRules: jest.fn(async () => []),
	onRealtimeFinding: jest.fn(async () => undefined),
}));

import prisma from "@/lib/prisma";
import { getCurrentOrganisation, getCurrentProjectForOrganisation } from "@/lib/organisation";
import { getExtensionRealtimeRules, onRealtimeFinding } from "@/lib/platform/realtime/extension";
import { resetRealtimeRuleCache } from "@/lib/platform/realtime/rule-source";
import {
	RealtimeFindingError,
	listRealtimeFindings,
	parseRealtimeFindingInput,
	pruneRealtimeFindings,
	recordRealtimeFinding,
	resetRealtimeFindingPruneClock,
} from "@/lib/platform/realtime/findings";

const now = new Date("2026-10-02T10:00:00.000Z");
const notFound = Object.assign(new Error("Record to update not found."), { code: "P2025" });

// A stored threshold alert, as the engine sees it: `alert.<id>`, scoped to org1/proj1/production.
function storedRule(overrides: Record<string, unknown> = {}) {
	return {
		id: "r1",
		organisationId: "org1",
		projectId: "proj1",
		environment: "production",
		owner: "alert",
		name: "Error rate spike",
		description: "",
		kind: "threshold",
		mode: "window",
		severity: "warning",
		enabled: true,
		definition: JSON.stringify({ match: [], groupBy: ["service"], metric: "error_rate", operator: "gt", threshold: 0.25, windowSec: 300, minSamples: 20, cooldownSec: 900 }),
		createdByUserId: "u1",
		updatedByUserId: "u1",
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function payload(overrides: Record<string, unknown> = {}) {
	return {
		ruleId: "alert.r1",
		ruleName: "ignored from payload",
		kind: "security",
		severity: "info",
		state: "firing",
		organisationId: "org1",
		projectId: "proj1",
		environment: "production",
		group: { service: "svc" },
		metric: "error_rate",
		operator: "gt",
		value: 0.9,
		threshold: 0.25,
		windowSec: 300,
		sampleCount: 40,
		dedupeKey: "0123456789abcdef0123456789abcdef",
		observedAt: now.toISOString(),
		sample: { traceId: "t", spanId: "s" },
		...overrides,
	};
}

function row(overrides: Record<string, unknown> = {}) {
	return {
		id: "f1",
		organisationId: "org1",
		projectId: "proj1",
		environment: "production",
		ruleId: "alert.r1",
		ruleName: "Error rate spike",
		kind: "threshold",
		mode: "window",
		severity: "warning",
		state: "firing",
		dedupeKey: "0123456789abcdef0123456789abcdef",
		metric: "error_rate",
		operator: "gt",
		value: 0.9,
		threshold: 0.25,
		windowSec: 300,
		sampleCount: 40,
		group: '{"service":"svc"}',
		sample: "{}",
		occurrences: 1,
		firstSeenAt: now,
		lastSeenAt: now,
		resolvedAt: null,
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

// A reset also drops queued "once" values that a failed test did not use.
beforeEach(() => {
	jest.resetAllMocks();
	(prisma.$transaction as jest.Mock).mockImplementation(async (queries) => Promise.all(queries));
	(prisma.realtimeRule.findMany as jest.Mock).mockResolvedValue([storedRule()]);
	(prisma.realtimeFinding.count as jest.Mock).mockResolvedValue(0);
	(prisma.realtimeFinding.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
	(getExtensionRealtimeRules as jest.Mock).mockResolvedValue([]);
	(onRealtimeFinding as jest.Mock).mockResolvedValue(undefined);
});

describe("parseRealtimeFindingInput", () => {
	it("keeps engine-supplied group keys off Object.prototype", () => {
		const input = parseRealtimeFindingInput(payload({ group: { constructor: "x", toString: "y" } }));
		expect(Object.getPrototypeOf(input.group)).toBeNull();
		expect(input.group.constructor).toBe("x");
		expect(({} as Record<string, unknown>).constructor).toBe(Object);
	});

	it("accepts a valid payload", () => {
		const input = parseRealtimeFindingInput(payload({ group: { service: "svc", "user.id": "user-1" } }));
		expect(input.projectId).toBe("proj1");
		expect(input.group["user.id"]).toBe("user-1");
		expect(input.observedAt.toISOString()).toBe(now.toISOString());
	});

	it.each([
		["non-object", "x"],
		["bad state", payload({ state: "open" })],
		["bad org id", payload({ organisationId: "org.1" })],
		["bad environment", payload({ environment: "Prod Env" })],
		["non-finite value", payload({ value: "NaN" })],
		["bad dedupe key", payload({ dedupeKey: "zz" })],
		["bad date", payload({ observedAt: "yesterday" })],
		["nested group", payload({ group: { service: { x: 1 } } })],
		["prompt group key", payload({ group: { "gen_ai.prompt": "secret" } })],
	])("rejects %s", (_label, body) => {
		expect(() => parseRealtimeFindingInput(body)).toThrow(RealtimeFindingError);
	});
});

describe("recordRealtimeFinding", () => {
	beforeEach(() => {
		jest.clearAllMocks();
		resetRealtimeRuleCache();
		(getExtensionRealtimeRules as jest.Mock).mockResolvedValue([]);
		(prisma.realtimeRule.findMany as jest.Mock).mockResolvedValue([storedRule()]);
		(prisma.project.findUnique as jest.Mock).mockResolvedValue({ organisationId: "org1" });
		(prisma.projectEnvironment.findUnique as jest.Mock).mockResolvedValue({ id: "env1" });
		(prisma.realtimeFinding.findUnique as jest.Mock).mockResolvedValue(null);
		(prisma.realtimeFinding.create as jest.Mock).mockImplementation(async ({ data }) => row(data));
		(prisma.realtimeFinding.update as jest.Mock).mockImplementation(async ({ data }) => row(data));
	});

	it("opens a finding with server-side rule metadata and notifies the extension", async () => {
		const result = await recordRealtimeFinding(parseRealtimeFindingInput(payload()));
		expect(result.transition).toBe("opened");
		const data = (prisma.realtimeFinding.create as jest.Mock).mock.calls[0][0].data;
		expect(data.kind).toBe("threshold");
		expect(data.severity).toBe("warning");
		expect(data.ruleName).toBe("Error rate spike");
		expect(onRealtimeFinding).toHaveBeenCalledWith(expect.objectContaining({ projectId: "proj1" }), "opened");
	});

	it("rejects unknown rules", async () => {
		await expect(
			recordRealtimeFinding(parseRealtimeFindingInput(payload({ ruleId: "alert.nope" })))
		).rejects.toMatchObject({ status: 404 });
	});

	it("rejects extension rules scoped to another tenant", async () => {
		(getExtensionRealtimeRules as jest.Mock).mockResolvedValue([
			{ id: "custom.1", name: "c", kind: "security", mode: "instant", severity: "critical", scope: { organisationId: "org2" }, threshold: 0, match: [{ field: "status", op: "eq", values: ["error"] }] },
		]);
		await expect(
			recordRealtimeFinding(parseRealtimeFindingInput(payload({ ruleId: "custom.1" })))
		).rejects.toMatchObject({ status: 404 });
	});

	it("rejects a finding for a stored alert that belongs to another project", async () => {
		(prisma.realtimeRule.findMany as jest.Mock).mockResolvedValue([storedRule({ projectId: "proj-other" })]);
		await expect(recordRealtimeFinding(parseRealtimeFindingInput(payload()))).rejects.toMatchObject({ status: 404 });
		expect(prisma.realtimeFinding.create).not.toHaveBeenCalled();
	});

	it("ignores disabled alerts", async () => {
		(prisma.realtimeRule.findMany as jest.Mock).mockResolvedValue([]);
		await expect(recordRealtimeFinding(parseRealtimeFindingInput(payload()))).rejects.toMatchObject({ status: 404 });
		expect((prisma.realtimeRule.findMany as jest.Mock).mock.calls[0][0].where).toEqual({ enabled: true });
	});

	describe("with the revision the engine evaluated", () => {
		const stored = (revision: number, overrides = {}) =>
			storedRule({ definition: JSON.stringify({ ...JSON.parse(storedRule().definition), revision }), ...overrides });
		const record = (overrides: Record<string, unknown>) =>
			recordRealtimeFinding(parseRealtimeFindingInput(payload(overrides)));

		it.each([
			["firing", "an older revision", stored(3), 2],
			["resolved", "an older revision", stored(3), 2],
			["firing", "a disabled rule", stored(3, { enabled: false }), 3],
			["firing", "a deleted rule", null, 3],
		])("refuses a %s finding of %s, whatever the cache says", async (state, _label, rule, revision) => {
			(prisma.realtimeRule.findMany as jest.Mock).mockResolvedValue([stored(revision)]);
			(prisma.realtimeRule.findUnique as jest.Mock).mockResolvedValue(rule);
			(prisma.realtimeFinding.findUnique as jest.Mock).mockResolvedValue(row());
			await expect(record({ state, revision })).rejects.toMatchObject({ status: 404 });
			expect(prisma.realtimeFinding.create).not.toHaveBeenCalled();
			expect(prisma.realtimeFinding.update).not.toHaveBeenCalled();
			expect(onRealtimeFinding).not.toHaveBeenCalled();
		});

		it("stores a finding only together with an unchanged rule", async () => {
			const rule = stored(3);
			(prisma.realtimeRule.findUnique as jest.Mock).mockResolvedValue(rule);
			expect((await record({ revision: 3 })).transition).toBe("opened");
			expect(prisma.$transaction).toHaveBeenCalledTimes(1);
			expect(prisma.realtimeRule.update).toHaveBeenCalledWith({
				where: { id: "r1", enabled: true, definition: rule.definition, updatedAt: rule.updatedAt },
				data: { updatedAt: rule.updatedAt },
			});
			expect(onRealtimeFinding).toHaveBeenCalledTimes(1);
		});

		it.each([
			["refuses the finding when the save replaced its revision", stored(4), 404],
			["refuses the finding when the save disabled the rule", stored(4, { enabled: false }), 404],
			["stores the finding under the new name after a rename", stored(3, { name: "Renamed" }), null],
		])("starts again when the rule was saved since it was read: %s", async (_label, saved, status) => {
			(prisma.realtimeRule.findUnique as jest.Mock).mockResolvedValueOnce(stored(3)).mockResolvedValue(saved);
			(prisma.$transaction as jest.Mock).mockRejectedValueOnce(notFound);
			const result = record({ revision: 3 });
			if (status) await expect(result).rejects.toMatchObject({ status });
			else await expect(result).resolves.toMatchObject({ transition: "opened" });
			const names = (prisma.realtimeFinding.create as jest.Mock).mock.calls.map(([args]) => args.data.ruleName);
			expect(names).toEqual(status ? ["Error rate spike"] : ["Error rate spike", "Renamed"]);
			expect(onRealtimeFinding).toHaveBeenCalledTimes(status ? 0 : 1);
		});

		it("gives up with the database error when the rule keeps changing", async () => {
			(prisma.realtimeRule.findUnique as jest.Mock).mockResolvedValue(stored(3));
			for (let i = 0; i < 20; i++) (prisma.$transaction as jest.Mock).mockRejectedValueOnce(notFound);
			await expect(record({ revision: 3 })).rejects.toBe(notFound);
			expect(prisma.$transaction).toHaveBeenCalledTimes(20);
			expect(onRealtimeFinding).not.toHaveBeenCalled();
		});

		it("accepts the stored revision while the cache still has no such rule", async () => {
			(prisma.realtimeRule.findMany as jest.Mock).mockResolvedValue([]);
			(prisma.realtimeRule.findUnique as jest.Mock).mockResolvedValue(stored(3));
			expect((await record({ revision: 3 })).transition).toBe("opened");
			expect(onRealtimeFinding).toHaveBeenCalledTimes(1);
		});

		it("treats a rule stored without a revision as revision 1", async () => {
			(prisma.realtimeRule.findUnique as jest.Mock).mockResolvedValue(storedRule());
			expect((await record({ revision: 1 })).transition).toBe("opened");
			await expect(record({ revision: 2 })).rejects.toMatchObject({ status: 404 });
		});

		it("does not look up a stored rule for an extension rule", async () => {
			(getExtensionRealtimeRules as jest.Mock).mockResolvedValue([
				{ id: "custom.1", name: "c", kind: "security", mode: "instant", severity: "critical", scope: {}, threshold: 0, match: [{ field: "status", op: "eq", values: ["error"] }] },
			]);
			expect((await record({ ruleId: "custom.1", revision: 5 })).transition).toBe("opened");
			expect(prisma.realtimeRule.findUnique).not.toHaveBeenCalled();
		});
	});

	it("stores a finding without a revision, as of an instant rule, under the cached rule", async () => {
		(prisma.realtimeRule.findMany as jest.Mock).mockResolvedValue([
			storedRule({
				mode: "instant",
				definition: JSON.stringify({ match: [{ field: "status", op: "eq", values: ["error"] }], groupBy: ["service"], threshold: 0, cooldownSec: 900 }),
			}),
		]);
		const result = await recordRealtimeFinding(
			parseRealtimeFindingInput(payload({ metric: undefined, windowSec: undefined }))
		);
		expect(result.transition).toBe("opened");
		expect(prisma.realtimeRule.findUnique).not.toHaveBeenCalled();
		expect(prisma.$transaction).not.toHaveBeenCalled();
	});

	it("ignores a recovery when saving the rule resolved the finding first", async () => {
		(prisma.realtimeFinding.findUnique as jest.Mock)
			.mockResolvedValueOnce(row())
			.mockResolvedValueOnce(row({ state: "resolved", resolvedAt: now }));
		(prisma.realtimeFinding.update as jest.Mock).mockRejectedValueOnce(notFound);
		const result = await recordRealtimeFinding(parseRealtimeFindingInput(payload({ state: "resolved" })));
		expect(result.transition).toBe("ignored");
		expect(onRealtimeFinding).not.toHaveBeenCalled();
	});

	it("rejects a project that belongs to another organisation", async () => {
		(prisma.project.findUnique as jest.Mock).mockResolvedValue({ organisationId: "org2" });
		await expect(recordRealtimeFinding(parseRealtimeFindingInput(payload()))).rejects.toMatchObject({ status: 404 });
		expect(prisma.realtimeFinding.create).not.toHaveBeenCalled();
	});

	it("rejects an unknown environment", async () => {
		(prisma.projectEnvironment.findUnique as jest.Mock).mockResolvedValue(null);
		await expect(recordRealtimeFinding(parseRealtimeFindingInput(payload()))).rejects.toMatchObject({ status: 404 });
	});

	it("refuses to move a dedupe key to another tenant", async () => {
		(prisma.realtimeFinding.findUnique as jest.Mock).mockResolvedValue(row({ projectId: "projX" }));
		await expect(recordRealtimeFinding(parseRealtimeFindingInput(payload()))).rejects.toMatchObject({ status: 409 });
	});

	it("updates an open finding without notifying again", async () => {
		(prisma.realtimeFinding.findUnique as jest.Mock).mockResolvedValue(row());
		const result = await recordRealtimeFinding(parseRealtimeFindingInput(payload()));
		expect(result.transition).toBe("updated");
		expect(onRealtimeFinding).not.toHaveBeenCalled();
	});

	it("reopens a resolved finding", async () => {
		(prisma.realtimeFinding.findUnique as jest.Mock).mockResolvedValue(row({ state: "resolved", resolvedAt: now }));
		const result = await recordRealtimeFinding(parseRealtimeFindingInput(payload()));
		expect(result.transition).toBe("reopened");
		const data = (prisma.realtimeFinding.update as jest.Mock).mock.calls[0][0].data;
		expect(data.occurrences).toEqual({ increment: 1 });
		expect(data.resolvedAt).toBeNull();
	});

	it("resolves an open finding and ignores resolving unknown ones", async () => {
		(prisma.realtimeFinding.findUnique as jest.Mock).mockResolvedValueOnce(row());
		const resolved = await recordRealtimeFinding(
			parseRealtimeFindingInput(payload({ state: "resolved", value: 0, sampleCount: 0 }))
		);
		expect(resolved.transition).toBe("resolved");
		const { data } = (prisma.realtimeFinding.update as jest.Mock).mock.calls.at(-1)[0];
		expect(data).toEqual({ state: "resolved", resolvedAt: expect.any(Date) });
		(prisma.realtimeFinding.findUnique as jest.Mock).mockResolvedValueOnce(null);
		const ignored = await recordRealtimeFinding(parseRealtimeFindingInput(payload({ state: "resolved" })));
		expect(ignored.transition).toBe("ignored");
	});
});

describe("listRealtimeFindings", () => {
	beforeEach(() => {
		jest.clearAllMocks();
		(getCurrentOrganisation as jest.Mock).mockResolvedValue({ id: "org1" });
		(getCurrentProjectForOrganisation as jest.Mock).mockResolvedValue({ id: "proj1" });
		(prisma.realtimeFinding.findMany as jest.Mock).mockResolvedValue([row()]);
	});

	it("always scopes by the current organisation, project, and requested environment", async () => {
		const findings = await listRealtimeFindings({ environment: "Staging", state: "firing" });
		expect(findings[0].group).toEqual({ service: "svc" });
		expect((prisma.realtimeFinding.findMany as jest.Mock).mock.calls[0][0].where).toEqual({
			organisationId: "org1",
			projectId: "proj1",
			environment: "staging",
			state: "firing",
		});
	});

	it("requires a current project", async () => {
		(getCurrentProjectForOrganisation as jest.Mock).mockResolvedValue(null);
		await expect(listRealtimeFindings({ environment: "production" })).rejects.toMatchObject({ status: 400 });
	});
});

describe("realtime finding limits", () => {
	beforeEach(() => {
		jest.clearAllMocks();
		(prisma.project.findUnique as jest.Mock).mockResolvedValue({ organisationId: "org1" });
		(prisma.projectEnvironment.findUnique as jest.Mock).mockResolvedValue({ id: "env1" });
		(prisma.realtimeFinding.findUnique as jest.Mock).mockResolvedValue(null);
	});

	it("drops new findings once an environment hits the open-finding cap", async () => {
		(prisma.realtimeFinding.count as jest.Mock).mockResolvedValueOnce(1000);
		const result = await recordRealtimeFinding(parseRealtimeFindingInput(payload()));
		expect(result).toEqual({ transition: "ignored", finding: null });
		expect(prisma.realtimeFinding.create).not.toHaveBeenCalled();
		expect(onRealtimeFinding).not.toHaveBeenCalled();
	});

	it("prunes only resolved findings past retention, at most hourly", async () => {
		resetRealtimeFindingPruneClock();
		(prisma.realtimeFinding.deleteMany as jest.Mock).mockResolvedValueOnce({ count: 3 });
		expect(await pruneRealtimeFindings(now)).toBe(3);
		const where = (prisma.realtimeFinding.deleteMany as jest.Mock).mock.calls[0][0].where;
		expect(where.state).toBe("resolved");
		expect(where.resolvedAt.lt.toISOString()).toBe("2026-09-02T10:00:00.000Z");
		expect(await pruneRealtimeFindings(new Date(now.getTime() + 60_000))).toBe(0);
		expect(prisma.realtimeFinding.deleteMany).toHaveBeenCalledTimes(1);
	});
});
