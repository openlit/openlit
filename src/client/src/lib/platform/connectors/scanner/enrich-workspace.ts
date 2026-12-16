/**
 * Server-side working copy of a GitHub repository for one Enrich run.
 *
 * The OpenLIT image has no `git`, and the scanner does not keep its own clone, so
 * Enrich downloads the commit tarball through the GitHub REST API and extracts
 * it with the system `tar` into a fresh temp directory. The archive's tar
 * headers are read first so a highly compressible repository cannot fill the
 * disk or its inodes. Only directories this module created are ever removed.
 */

import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import {
	SCANNER_ENRICH_CLONE_FAILED,
	SCANNER_ENRICH_GITHUB_API_URL_INVALID,
	SCANNER_ENRICH_PATH_OUTSIDE,
	SCANNER_ENRICH_REPO_TOO_LARGE,
	SCANNER_ENRICH_REPO_TOO_LARGE_UNPACKED,
	SCANNER_REF_INVALID,
	SCANNER_REPO_NOT_FOUND,
	SCANNER_TARGET_INVALID,
} from "@/constants/messages/en";
import { downloadToFile, extractTar } from "./archive";
import { scannerCloneTarget } from "./target";

/** An error whose message is fixed and safe to show users, unlike raw tar or fetch errors. */
export class ScannerWorkspaceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ScannerWorkspaceError";
	}
}

const DEFAULT_GITHUB_API = "https://api.github.com";
const WORKSPACE_PREFIX = "openlit-enrich-";
const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;
const EXTRACT_TIMEOUT_MS = 2 * 60 * 1000;
const TAR_BLOCK = 512;

export const ENRICH_ARCHIVE_LIMITS = { maxEntries: 100_000, maxBytes: 1024 * 1024 * 1024 };
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const GITHUB_REPO = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;

export interface EnrichWorkspace {
	root: string;
	repoDir: string;
	commitSha: string;
	ref: string;
	durationMs: number;
}

/**
 * GitHub API base: `https://api.github.com`. `E2E_GITHUB_API_URL` is a test-only override for hermetic
 * test servers: it is ignored when `NODE_ENV` is `production`, and otherwise must be `http` or `https` on
 * loopback, because the connector's GitHub token is sent to this host. Enrich supports `github.com`
 * repositories only (no GitHub Enterprise). An invalid override is an error, never a fallback.
 */
export function scannerGithubApiBase(): string {
	if (process.env.NODE_ENV === "production") return DEFAULT_GITHUB_API;
	const override = String(process.env.E2E_GITHUB_API_URL || "").trim();
	if (!override) return DEFAULT_GITHUB_API;
	if (!isLoopbackGithubApiOverride(override)) throw new ScannerWorkspaceError(SCANNER_ENRICH_GITHUB_API_URL_INVALID);
	return override.replace(/\/+$/, "");
}

function isLoopbackGithubApiOverride(value: string): boolean {
	// URL parsing ignores extra slashes after the scheme (`https:///evil.com`), so require the host right after `//`.
	if (!/^https?:\/\/[^\s/\\]/i.test(value)) return false;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	return (url.protocol === "https:" || url.protocol === "http:") && LOOPBACK_HOSTS.has(url.hostname);
}

function githubHeaders(token: string | undefined, accept: string): Record<string, string> {
	const headers: Record<string, string> = {
		Accept: accept,
		"User-Agent": "openlit-scanner",
		"X-GitHub-Api-Version": "2022-11-28",
	};
	if (token) headers.Authorization = `Bearer ${token}`;
	return headers;
}

function githubError(status: number): Error {
	return new ScannerWorkspaceError(status === 404 ? SCANNER_REPO_NOT_FOUND : SCANNER_ENRICH_CLONE_FAILED(status));
}

async function resolveCommit(
	api: string,
	repo: string,
	ref: string,
	token: string | undefined,
	signal: AbortSignal
): Promise<string> {
	const response = await fetch(`${api}/repos/${repo}/commits/${ref}`, {
		headers: githubHeaders(token, "application/vnd.github.sha"),
		signal,
	});
	if (!response.ok) throw githubError(response.status);
	const sha = (await response.text()).trim();
	if (!COMMIT_SHA.test(sha)) throw new ScannerWorkspaceError(SCANNER_ENRICH_CLONE_FAILED(response.status));
	return sha;
}

async function downloadArchive(
	url: string,
	file: string,
	token: string | undefined,
	signal: AbortSignal
): Promise<void> {
	const response = await fetch(url, {
		headers: githubHeaders(token, "application/vnd.github+json"),
		signal,
	});
	if (!response.ok || !response.body) throw githubError(response.status);
	await downloadToFile(response, file, {
		maxBytes: MAX_ARCHIVE_BYTES,
		tooLarge: () => new ScannerWorkspaceError(SCANNER_ENRICH_REPO_TOO_LARGE),
	});
}

/** Size field of a ustar header: octal, or base-256 when the high bit is set. */
function tarEntrySize(header: Buffer): number {
	const field = header.subarray(124, 136);
	if (field[0] & 0x80) {
		let size = field[0] & 0x7f;
		for (let index = 1; index < field.length; index += 1) size = size * 256 + field[index];
		return size;
	}
	return parseInt(field.toString("ascii").replace(/[\0 ]+/g, ""), 8) || 0;
}

/**
 * Reads the tar headers of a gzipped archive without extracting it and refuses
 * it once its entries or their total size pass the limits. GitHub builds the
 * tarball with git archive, so sizes are in the ustar headers themselves.
 */
export async function checkEnrichArchive(
	archive: string,
	signal: AbortSignal,
	limits = ENRICH_ARCHIVE_LIMITS
): Promise<void> {
	let header = Buffer.alloc(0);
	let skip = 0;
	let entries = 0;
	let bytes = 0;
	let tooLarge = false;
	await pipeline(
		createReadStream(archive),
		createGunzip(),
		async function (source: AsyncIterable<Buffer>) {
			for await (const chunk of source) {
				let offset = 0;
				while (offset < chunk.length) {
					if (skip > 0) {
						const skipped = Math.min(skip, chunk.length - offset);
						skip -= skipped;
						offset += skipped;
						continue;
					}
					const part = chunk.subarray(offset, offset + TAR_BLOCK - header.length);
					header = header.length ? Buffer.concat([header, part]) : part;
					offset += part.length;
					if (header.length < TAR_BLOCK) break;
					if (header.some((byte) => byte !== 0)) {
						const size = tarEntrySize(header);
						entries += 1;
						bytes += size;
						if (entries > limits.maxEntries || bytes > limits.maxBytes) {
							tooLarge = true;
							throw new ScannerWorkspaceError(SCANNER_ENRICH_REPO_TOO_LARGE_UNPACKED);
						}
						skip = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
					}
					header = Buffer.alloc(0);
				}
			}
		},
		{ signal }
	).catch((error: unknown) => {
		// Throwing from the last stage destroys the streams before it, and Node 20
		// and 22 can report that as an AbortError instead of the thrown error. A
		// recorded breach decides the outcome; any other failure passes through.
		if (tooLarge) throw new ScannerWorkspaceError(SCANNER_ENRICH_REPO_TOO_LARGE_UNPACKED);
		throw error;
	});
}

export async function createEnrichWorkspace(input: {
	target: string;
	ref?: string;
	token?: string;
	signal: AbortSignal;
}): Promise<EnrichWorkspace> {
	const started = Date.now();
	const match = scannerCloneTarget(input.target).match(GITHUB_REPO);
	if (!match) throw new ScannerWorkspaceError(SCANNER_TARGET_INVALID);
	const repo = `${match[1]}/${match[2]}`;
	const ref = input.ref || "HEAD";
	// The ref is part of a token-bearing API path; git refs never contain these segments.
	if (ref.includes("..") || ref.split("/").includes(".")) {
		throw new ScannerWorkspaceError(SCANNER_REF_INVALID);
	}
	const api = scannerGithubApiBase();
	const root = await mkdtemp(join(tmpdir(), WORKSPACE_PREFIX));
	try {
		const commitSha = await resolveCommit(api, repo, ref, input.token, input.signal);
		const archive = join(root, "source.tar.gz");
		await downloadArchive(`${api}/repos/${repo}/tarball/${commitSha}`, archive, input.token, input.signal);
		await checkEnrichArchive(archive, input.signal);
		const repoDir = join(root, "repo");
		await mkdir(repoDir);
		await extractTar(archive, repoDir, {
			gzip: true,
			stripComponents: 1,
			signal: input.signal,
			timeoutMs: EXTRACT_TIMEOUT_MS,
		});
		await rm(archive, { force: true });
		return { root, repoDir, commitSha, ref, durationMs: Date.now() - started };
	} catch (error) {
		await removeEnrichWorkspace(root);
		throw error;
	}
}

export async function removeEnrichWorkspace(root: string): Promise<void> {
	if (!root || !basename(root).startsWith(WORKSPACE_PREFIX)) return;
	await rm(root, { recursive: true, force: true });
}

/** Real path of a repo-relative file, refusing anything that escapes the copy. */
export async function resolveInsideWorkspace(repoDir: string, relPath: string): Promise<string> {
	try {
		const base = await realpath(repoDir);
		const resolved = await realpath(join(base, relPath));
		if (resolved.startsWith(`${base}${sep}`)) return resolved;
	} catch {
		/* missing files are rejected below */
	}
	throw new ScannerWorkspaceError(SCANNER_ENRICH_PATH_OUTSIDE);
}
