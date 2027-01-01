/**
 * @jest-environment node
 */
// Workspaces go under this file's own temp dir, so workspaces that other suites
// create at the same time never show up in listWorkspaces.
let mockTmp: string | undefined;
jest.mock("node:os", () => {
	const actual = jest.requireActual("node:os");
	return { ...actual, tmpdir: () => mockTmp ?? actual.tmpdir() };
});

// Node 20/22 report a stage that throws mid-stream as an AbortError; this makes
// that rejection deterministic on every Node version.
let mockPipelineRejection: (() => Error) | undefined;
jest.mock("node:stream/promises", () => {
	const actual = jest.requireActual("node:stream/promises");
	return {
		...actual,
		pipeline: async (...args: unknown[]) => {
			try {
				return await (actual.pipeline as (...a: unknown[]) => Promise<void>)(...args);
			} catch (error) {
				throw mockPipelineRejection ? mockPipelineRejection() : error;
			}
		},
	};
});

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import {
	checkEnrichArchive,
	createEnrichWorkspace,
	removeEnrichWorkspace,
	resolveInsideWorkspace,
	scannerGithubApiBase,
	ScannerWorkspaceError,
} from "@/lib/platform/connectors/scanner/enrich-workspace";
import {
	SCANNER_ENRICH_CLONE_FAILED,
	SCANNER_ENRICH_GITHUB_API_URL_INVALID,
	SCANNER_ENRICH_PATH_OUTSIDE,
	SCANNER_ENRICH_REPO_TOO_LARGE,
	SCANNER_ENRICH_REPO_TOO_LARGE_UNPACKED,
	SCANNER_REF_INVALID,
	SCANNER_REPO_NOT_FOUND,
} from "@/constants/messages/en";

const SHA = "826b268f0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f";
const TARGET = "https://github.com/Acme/agents";

let fixtureDir: string;
let tarball: Buffer;

beforeAll(() => {
	fixtureDir = mkdtempSync(join(tmpdir(), "enrich-ws-fixture-"));
	mockTmp = fixtureDir;
	const top = join(fixtureDir, "Acme-agents-826b268");
	mkdirSync(join(top, "agent"), { recursive: true });
	writeFileSync(join(top, "agent", "agent.py"), 'tools=["Bash"]\n');
	execFileSync("tar", ["-czf", join(fixtureDir, "repo.tar.gz"), "-C", fixtureDir, "Acme-agents-826b268"]);
	tarball = readFileSync(join(fixtureDir, "repo.tar.gz"));
});

afterAll(() => {
	mockTmp = undefined;
	rmSync(fixtureDir, { recursive: true, force: true });
});

const fetchMock = jest.fn();

// jest.setup installs a minimal Response polyfill, so build fetch responses by hand.
function fakeResponse(
	body: string | Buffer,
	init: { status?: number; headers?: Record<string, string> } = {}
) {
	const status = init.status ?? 200;
	const bytes = typeof body === "string" ? Buffer.from(body) : body;
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: (name: string) => init.headers?.[name.toLowerCase()] ?? null },
		text: async () => bytes.toString("utf8"),
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(bytes));
				controller.close();
			},
		}),
	};
}
const Response = function (
	body: string | Buffer,
	init?: { status?: number; headers?: Record<string, string> }
) {
	return fakeResponse(body, init);
} as unknown as new (
	body: string | Buffer,
	init?: { status?: number; headers?: Record<string, string> }
) => ReturnType<typeof fakeResponse>;

beforeEach(() => {
	fetchMock.mockReset();
	global.fetch = fetchMock as unknown as typeof fetch;
	delete process.env.E2E_GITHUB_API_URL;
});

function githubResponses(tar: Buffer = tarball) {
	fetchMock.mockImplementation(async (url: string) => {
		if (url.includes("/commits/")) return new Response(SHA, { status: 200 });
		if (url.includes("/tarball/")) return new Response(tar, { status: 200 });
		return new Response("", { status: 500 });
	});
}

describe("createEnrichWorkspace", () => {
	it("downloads the commit tarball and extracts the repository", async () => {
		githubResponses();
		const workspace = await createEnrichWorkspace({
			target: TARGET,
			ref: "main",
			signal: new AbortController().signal,
		});
		try {
			expect(workspace.commitSha).toBe(SHA);
			expect(workspace.ref).toBe("main");
			expect(basename(workspace.root).startsWith("openlit-enrich-")).toBe(true);
			expect(readFileSync(join(workspace.repoDir, "agent", "agent.py"), "utf8")).toContain("Bash");
			expect(fetchMock.mock.calls[0][0]).toBe("https://api.github.com/repos/Acme/agents/commits/main");
			expect(fetchMock.mock.calls[1][0]).toBe(`https://api.github.com/repos/Acme/agents/tarball/${SHA}`);
			expect(fetchMock.mock.calls[0][1].headers.Authorization).toBeUndefined();
		} finally {
			await removeEnrichWorkspace(workspace.root);
		}
		expect(existsSync(workspace.root)).toBe(false);
	});

	it("uses the default branch and sends the token when present", async () => {
		githubResponses();
		const workspace = await createEnrichWorkspace({
			target: TARGET,
			token: "ghp_secret",
			signal: new AbortController().signal,
		});
		await removeEnrichWorkspace(workspace.root);
		expect(fetchMock.mock.calls[0][0]).toBe("https://api.github.com/repos/Acme/agents/commits/HEAD");
		expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer ghp_secret");
		expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe("Bearer ghp_secret");
	});

	it("reports a missing repository", async () => {
		fetchMock.mockResolvedValue(new Response("", { status: 404 }));
		await expect(
			createEnrichWorkspace({ target: TARGET, signal: new AbortController().signal })
		).rejects.toThrow(SCANNER_REPO_NOT_FOUND);
		await expect(
			createEnrichWorkspace({ target: TARGET, signal: new AbortController().signal })
		).rejects.toBeInstanceOf(ScannerWorkspaceError);
	});

	it("reports other GitHub errors with the status", async () => {
		fetchMock.mockImplementation(async (url: string) =>
			url.includes("/commits/") ? new Response(SHA) : new Response("", { status: 502 })
		);
		await expect(
			createEnrichWorkspace({ target: TARGET, signal: new AbortController().signal })
		).rejects.toThrow(SCANNER_ENRICH_CLONE_FAILED(502));
	});

	it("refuses an archive over the size limit and cleans up", async () => {
		fetchMock.mockImplementation(async (url: string) =>
			url.includes("/commits/")
				? new Response(SHA)
				: new Response(tarball, { headers: { "content-length": String(300 * 1024 * 1024) } })
		);
		const before = new Set(listWorkspaces());
		await expect(
			createEnrichWorkspace({ target: TARGET, signal: new AbortController().signal })
		).rejects.toThrow(SCANNER_ENRICH_REPO_TOO_LARGE);
		expect(listWorkspaces().filter((name) => !before.has(name))).toEqual([]);
	});

	it("refuses an archive that would expand past the extracted size limit and cleans up", async () => {
		// A header that claims an 8 GiB file compresses to a few bytes.
		const bomb = gzipSync(Buffer.concat([tarHeader("Acme-agents-826b268/huge.bin", 0o77777777777), Buffer.alloc(1024)]));
		githubResponses(bomb);
		const before = new Set(listWorkspaces());
		await expect(
			createEnrichWorkspace({ target: TARGET, signal: new AbortController().signal })
		).rejects.toThrow(SCANNER_ENRICH_REPO_TOO_LARGE_UNPACKED);
		expect(listWorkspaces().filter((name) => !before.has(name))).toEqual([]);
	});

	it("refuses a ref that walks out of the commits path before calling GitHub", async () => {
		for (const ref of ["../../user", "feature/../../../user", "./main"]) {
			await expect(
				createEnrichWorkspace({ target: TARGET, ref, token: "ghp_secret", signal: new AbortController().signal })
			).rejects.toThrow(SCANNER_REF_INVALID);
		}
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("accepts http and https on localhost, 127.0.0.1 and [::1]", () => {
		const base = (value: string) => {
			process.env.E2E_GITHUB_API_URL = value;
			return scannerGithubApiBase();
		};
		expect(base("http://localhost:4010")).toBe("http://localhost:4010");
		expect(base("https://localhost:4010/")).toBe("https://localhost:4010");
		expect(base("http://127.0.0.1:4010")).toBe("http://127.0.0.1:4010");
		expect(base("https://127.0.0.1:3012/")).toBe("https://127.0.0.1:3012");
		expect(base("http://[::1]:4010")).toBe("http://[::1]:4010");
		expect(base("https://[::1]:4010")).toBe("https://[::1]:4010");
	});

	it("uses api.github.com when E2E_GITHUB_API_URL is unset", () => {
		expect(scannerGithubApiBase()).toBe("https://api.github.com");
	});

	it("uses the default API when the override is blank", () => {
		process.env.E2E_GITHUB_API_URL = "   ";
		expect(scannerGithubApiBase()).toBe("https://api.github.com");
	});

	it("rejects a non-loopback https host", async () => {
		process.env.E2E_GITHUB_API_URL = "https://ghe.corp/api";
		expect(() => scannerGithubApiBase()).toThrow(SCANNER_ENRICH_GITHUB_API_URL_INVALID);
		await expect(
			createEnrichWorkspace({ target: TARGET, token: "ghp_secret", signal: new AbortController().signal })
		).rejects.toThrow(SCANNER_ENRICH_GITHUB_API_URL_INVALID);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("ignores E2E_GITHUB_API_URL in production", () => {
		const env = process.env as Record<string, string | undefined>;
		const previous = env.NODE_ENV;
		env.NODE_ENV = "production";
		try {
			process.env.E2E_GITHUB_API_URL = "http://127.0.0.1:9";
			expect(scannerGithubApiBase()).toBe("https://api.github.com");
			process.env.E2E_GITHUB_API_URL = "https://ghe.corp/api";
			expect(scannerGithubApiBase()).toBe("https://api.github.com");
		} finally {
			env.NODE_ENV = previous;
		}
	});

	it.each([
		"http://evil.example",
		"http://ghe.corp/api/v3",
		"http://localhost.evil.com",
		"http://127.0.0.1.evil.com",
		"http://localhost@evil.com",
		"http://[::1]evil",
		"https://",
		"https:///evil.com",
		"ftp://x",
		"file:///etc",
		"not a url",
	])("rejects the override %s instead of falling back", (value) => {
		process.env.E2E_GITHUB_API_URL = value;
		expect(() => scannerGithubApiBase()).toThrow(SCANNER_ENRICH_GITHUB_API_URL_INVALID);
		expect(() => scannerGithubApiBase()).toThrow(ScannerWorkspaceError);
	});

	it("fails a run with an invalid override and never sends the token anywhere", async () => {
		process.env.E2E_GITHUB_API_URL = "http://ghe.corp/api/v3";
		const before = new Set(listWorkspaces());
		await expect(
			createEnrichWorkspace({ target: TARGET, token: "ghp_secret", signal: new AbortController().signal })
		).rejects.toThrow(SCANNER_ENRICH_GITHUB_API_URL_INVALID);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(listWorkspaces().filter((name) => !before.has(name))).toEqual([]);
	});
});

describe("checkEnrichArchive", () => {
	it("accepts an archive within the limits", async () => {
		const file = join(fixtureDir, "repo.tar.gz");
		await expect(checkEnrichArchive(file, new AbortController().signal)).resolves.toBeUndefined();
	});

	it("refuses an archive with too many entries", async () => {
		const file = join(fixtureDir, "repo.tar.gz");
		await expect(
			checkEnrichArchive(file, new AbortController().signal, { maxEntries: 2, maxBytes: 1024 * 1024 })
		).rejects.toThrow(SCANNER_ENRICH_REPO_TOO_LARGE_UNPACKED);
	});

	it("maps the size-limit abort to the too-large error even when the stream reports an AbortError", async () => {
		const file = join(fixtureDir, "repo.tar.gz");
		mockPipelineRejection = () => Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
		try {
			await expect(
				checkEnrichArchive(file, new AbortController().signal, { maxEntries: 2, maxBytes: 1024 * 1024 })
			).rejects.toThrow(SCANNER_ENRICH_REPO_TOO_LARGE_UNPACKED);
		} finally {
			mockPipelineRejection = undefined;
		}
	});

	it("still reports a caller abort without a limit breach as an abort", async () => {
		const file = join(fixtureDir, "repo.tar.gz");
		const controller = new AbortController();
		controller.abort();
		await expect(checkEnrichArchive(file, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
	});

	it("refuses an archive whose files add up past the byte limit", async () => {
		const file = join(fixtureDir, "repo.tar.gz");
		await expect(
			checkEnrichArchive(file, new AbortController().signal, { maxEntries: 100, maxBytes: 4 })
		).rejects.toThrow(SCANNER_ENRICH_REPO_TOO_LARGE_UNPACKED);
	});
});

/** A minimal ustar header for a regular file of the given size. */
function tarHeader(name: string, size: number): Buffer {
	const header = Buffer.alloc(512);
	header.write(name, 0);
	header.write("0000644\0", 100);
	header.write("0000000\0", 108);
	header.write("0000000\0", 116);
	header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
	header.write("00000000000\0", 136);
	header.write("        ", 148);
	header.write("0", 156);
	header.write("ustar\u000000", 257);
	const checksum = header.reduce((sum, byte) => sum + byte, 0);
	header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
	return header;
}

function listWorkspaces(): string[] {
	return require("node:fs")
		.readdirSync(tmpdir())
		.filter((name: string) => name.startsWith("openlit-enrich-"));
}

describe("resolveInsideWorkspace", () => {
	it("allows files in the copy and rejects symlinks out of it", async () => {
		const repo = mkdtempSync(join(tmpdir(), "enrich-ws-paths-"));
		try {
			writeFileSync(join(repo, "ok.py"), "x");
			symlinkSync("/etc/hosts", join(repo, "escape.py"));
			await expect(resolveInsideWorkspace(repo, "ok.py")).resolves.toMatch(/ok\.py$/);
			await expect(resolveInsideWorkspace(repo, "escape.py")).rejects.toThrow(SCANNER_ENRICH_PATH_OUTSIDE);
			await expect(resolveInsideWorkspace(repo, "../x.py")).rejects.toThrow(SCANNER_ENRICH_PATH_OUTSIDE);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
});

describe("removeEnrichWorkspace", () => {
	it("only removes OpenLIT enrich directories", async () => {
		const other = mkdtempSync(join(tmpdir(), "not-enrich-"));
		await removeEnrichWorkspace(other);
		expect(existsSync(other)).toBe(true);
		rmSync(other, { recursive: true, force: true });
	});
});
