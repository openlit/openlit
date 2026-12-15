/**
 * Fresh SQLite database and runtime cache for the e2e dev server.
 * Runs before `next dev` so the server never sees a half-migrated database.
 */
const { execSync } = require("child_process");
const { mkdirSync, readFileSync, rmSync, writeFileSync } = require("fs");
const { join } = require("path");

const state = process.env.E2E_STATE_DIR;
if (!state) throw new Error("E2E_STATE_DIR is required");

function isAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code === "EPERM";
	}
}

/**
 * One run per state directory. The holder is the shell that goes on to run
 * `next dev`, so the lock is held for the life of the server; a lock left by
 * a run that has ended is taken over.
 */
function lock() {
	const file = `${state}.lock`;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			writeFileSync(file, String(process.ppid), { flag: "wx" });
			return;
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
		}
		const holder = Number(readFileSync(file, "utf8"));
		if (holder && holder !== process.ppid && isAlive(holder)) {
			throw new Error(`Another e2e run (pid ${holder}) is using ${state}. Wait for it to finish.`);
		}
		rmSync(file, { force: true });
	}
	throw new Error(`Could not lock ${state}.`);
}

lock();
rmSync(state, { recursive: true, force: true });
mkdirSync(join(state, "cache"), { recursive: true });

const options = { cwd: join(__dirname, ".."), stdio: "inherit", env: process.env };
execSync("npx prisma migrate deploy", options);
execSync("node prisma/seed.js", options);
