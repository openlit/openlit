/**
 * Download and tar helpers shared by every scanner code path that fetches an
 * archive and unpacks it: the CLI installer and the Enrich workspace. Callers
 * keep their own URL rules, limits and error messages and pass them in; this
 * module only enforces the size cap while the body streams in and runs the
 * system `tar` without a shell.
 */

import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** The parts of a fetch `Response` the download helpers read. */
export interface ArchiveResponse {
	headers: { get(name: string): string | null };
	body: ReadableStream<Uint8Array> | null;
}

export interface DownloadLimit {
	maxBytes: number;
	/** Builds the error thrown when the body is larger than `maxBytes`. */
	tooLarge: () => Error;
}

/**
 * Reads the body chunk by chunk and stops as soon as it passes the cap, rather
 * than after the whole payload is in memory or on disk. A declared
 * `content-length` over the cap is refused before any byte is read.
 */
export async function readBodyWithLimit(
	response: ArchiveResponse,
	limit: DownloadLimit,
	onChunk: (chunk: Uint8Array) => void | Promise<void>
): Promise<number> {
	if (!response.body) throw new Error("archive response has no body");
	const reader = response.body.getReader();
	// Whatever stops the read early, release the connection instead of leaving the stream open.
	const stop = async (error: unknown): Promise<never> => {
		await reader.cancel().catch(() => undefined);
		throw error;
	};
	if (Number(response.headers.get("content-length") || 0) > limit.maxBytes) await stop(limit.tooLarge());
	let bytes = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		bytes += value.byteLength;
		if (bytes > limit.maxBytes) await stop(limit.tooLarge());
		try {
			await onChunk(value);
		} catch (error) {
			await stop(error);
		}
	}
	return bytes;
}

/** Downloads the body into memory, within the cap. */
export async function downloadToBuffer(response: ArchiveResponse, limit: DownloadLimit): Promise<Buffer> {
	const chunks: Buffer[] = [];
	await readBodyWithLimit(response, limit, (chunk) => {
		chunks.push(Buffer.from(chunk));
	});
	return Buffer.concat(chunks);
}

/** Downloads the body into `file`, within the cap, honouring write back-pressure. */
export async function downloadToFile(
	response: ArchiveResponse,
	file: string,
	limit: DownloadLimit
): Promise<void> {
	const out = createWriteStream(file);
	try {
		await readBodyWithLimit(response, limit, async (chunk) => {
			if (!out.write(chunk)) await new Promise((done) => out.once("drain", done));
		});
	} finally {
		await new Promise((done) => out.end(done));
	}
}

export interface ExtractTarOptions {
	timeoutMs: number;
	/** Archive is gzip-compressed; without it `tar` detects the format itself. */
	gzip?: boolean;
	/** Leading path components to drop from every entry. */
	stripComponents?: number;
	signal?: AbortSignal;
}

/**
 * Extracts a tar archive with the system `tar`, never through a shell and never
 * restoring file ownership. Rejects with the underlying error so each caller
 * can map it to its own message.
 */
export async function extractTar(archive: string, destDir: string, options: ExtractTarOptions): Promise<void> {
	const args = [options.gzip ? "-xzf" : "-xf", resolve(archive), "-C", resolve(destDir)];
	if (options.stripComponents) args.push(`--strip-components=${options.stripComponents}`);
	args.push("--no-same-owner");
	await execFileAsync("tar", args, {
		shell: false,
		signal: options.signal,
		timeout: options.timeoutMs,
		windowsHide: true,
	});
}
