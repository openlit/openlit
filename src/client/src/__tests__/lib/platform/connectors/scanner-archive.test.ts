/**
 * @jest-environment node
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	downloadToBuffer,
	downloadToFile,
	extractTar,
	readBodyWithLimit,
	type ArchiveResponse,
} from "@/lib/platform/connectors/scanner/archive";

const tooLarge = () => new Error("too-large");

function response(chunks: Uint8Array[], headers: Record<string, string> = {}): ArchiveResponse & { cancelled: () => boolean } {
	let cancelled = false;
	const queue = [...chunks];
	return {
		headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
		body: new ReadableStream<Uint8Array>({
			pull(controller) {
				const next = queue.shift();
				if (next) controller.enqueue(next);
				else controller.close();
			},
			cancel() {
				cancelled = true;
			},
		}),
		cancelled: () => cancelled,
	};
}

describe("readBodyWithLimit", () => {
	it("passes every chunk to the callback and returns the byte count", async () => {
		const seen: number[] = [];
		const total = await readBodyWithLimit(
			response([new Uint8Array(3), new Uint8Array(4)]),
			{ maxBytes: 10, tooLarge },
			(chunk) => {
				seen.push(chunk.byteLength);
			}
		);
		expect(total).toBe(7);
		expect(seen).toEqual([3, 4]);
	});

	it("refuses a declared content-length over the cap before reading", async () => {
		const res = response([new Uint8Array(1)], { "content-length": "11" });
		const onChunk = jest.fn();
		await expect(readBodyWithLimit(res, { maxBytes: 10, tooLarge }, onChunk)).rejects.toThrow("too-large");
		expect(onChunk).not.toHaveBeenCalled();
	});

	it("cancels the stream when a declared content-length is over the cap", async () => {
		const res = response([new Uint8Array(1)], { "content-length": "11" });
		await expect(readBodyWithLimit(res, { maxBytes: 10, tooLarge }, jest.fn())).rejects.toThrow("too-large");
		expect(res.cancelled()).toBe(true);
	});

	it("cancels the stream when the chunk callback throws", async () => {
		const res = response([new Uint8Array(3), new Uint8Array(3)]);
		await expect(
			readBodyWithLimit(res, { maxBytes: 10, tooLarge }, () => {
				throw new Error("disk full");
			})
		).rejects.toThrow("disk full");
		expect(res.cancelled()).toBe(true);
	});

	it("stops and cancels the stream once the body passes the cap", async () => {
		const res = response([new Uint8Array(6), new Uint8Array(6), new Uint8Array(6)]);
		const onChunk = jest.fn();
		await expect(readBodyWithLimit(res, { maxBytes: 10, tooLarge }, onChunk)).rejects.toThrow("too-large");
		expect(onChunk).toHaveBeenCalledTimes(1);
		expect(res.cancelled()).toBe(true);
	});

	it("accepts a body exactly at the cap", async () => {
		await expect(
			readBodyWithLimit(response([new Uint8Array(10)]), { maxBytes: 10, tooLarge }, () => undefined)
		).resolves.toBe(10);
	});

	it("rejects a response without a body", async () => {
		await expect(
			readBodyWithLimit({ headers: { get: () => null }, body: null }, { maxBytes: 10, tooLarge }, () => undefined)
		).rejects.toThrow("no body");
	});
});

describe("downloadToBuffer", () => {
	it("returns the whole body", async () => {
		const out = await downloadToBuffer(
			response([Buffer.from("hello "), Buffer.from("world")]),
			{ maxBytes: 100, tooLarge }
		);
		expect(out.toString()).toBe("hello world");
	});

	it("throws the caller's error over the cap", async () => {
		await expect(
			downloadToBuffer(response([Buffer.from("0123456789ab")]), { maxBytes: 5, tooLarge })
		).rejects.toThrow("too-large");
	});
});

describe("tar and file helpers", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "openlit-archive-test-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	function makeArchive(flags: string): string {
		const top = join(dir, "pkg");
		mkdirSync(top);
		writeFileSync(join(top, "a.txt"), "alpha");
		const archive = join(dir, "pkg.tar");
		execFileSync("tar", [flags, archive, "-C", dir, "pkg"]);
		return archive;
	}

	it("downloadToFile writes the body to disk", async () => {
		const file = join(dir, "out.bin");
		await downloadToFile(response([Buffer.from("abc"), Buffer.from("def")]), file, { maxBytes: 100, tooLarge });
		expect(readFileSync(file, "utf8")).toBe("abcdef");
	});

	it("downloadToFile throws over the cap and still closes the file", async () => {
		const file = join(dir, "out.bin");
		await expect(
			downloadToFile(response([Buffer.from("0123456789")]), file, { maxBytes: 4, tooLarge })
		).rejects.toThrow("too-large");
		expect(existsSync(file)).toBe(true);
	});

	it("extractTar unpacks a gzipped archive and strips leading components", async () => {
		const archive = makeArchive("-czf");
		const dest = join(dir, "dest");
		mkdirSync(dest);
		await extractTar(archive, dest, { gzip: true, stripComponents: 1, timeoutMs: 30_000 });
		expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("alpha");
	});

	it("extractTar lets tar detect an uncompressed archive", async () => {
		const archive = makeArchive("-cf");
		const dest = join(dir, "dest");
		mkdirSync(dest);
		await extractTar(archive, dest, { timeoutMs: 30_000 });
		expect(readFileSync(join(dest, "pkg", "a.txt"), "utf8")).toBe("alpha");
	});

	it("extractTar rejects on a corrupt archive", async () => {
		const archive = join(dir, "bad.tar.gz");
		writeFileSync(archive, "not an archive");
		const dest = join(dir, "dest");
		mkdirSync(dest);
		await expect(extractTar(archive, dest, { gzip: true, timeoutMs: 30_000 })).rejects.toThrow();
	});

	it("extractTar stops when the signal is already aborted", async () => {
		const archive = makeArchive("-czf");
		const dest = join(dir, "dest");
		mkdirSync(dest);
		const controller = new AbortController();
		controller.abort();
		await expect(
			extractTar(archive, dest, { gzip: true, signal: controller.signal, timeoutMs: 30_000 })
		).rejects.toThrow();
		expect(existsSync(join(dest, "pkg"))).toBe(false);
	});
});
