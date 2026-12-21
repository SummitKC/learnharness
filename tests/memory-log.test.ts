import assert from "node:assert/strict";
import { it } from "node:test";
import { memoryLine, outsideElectron, parseTasklist, startMemoryLog } from "../electron/memory-log.cjs";

const MB = 1024 * 1024;

it("reads the server and the WSL VM from tasklist, whatever the thousands separator", () => {
	const csv = '"node.exe","42","Console","1","204,800 K"\r\n"node.exe","43","Console","1","9 K"\r\n"vmmemWSL","7","Services","0","1.048.576 K"\r\n';
	assert.deepEqual(parseTasklist(csv, 42), { server: 204800, wsl: 1048576 });
	assert.deepEqual(parseTasklist("", 42), {});
});

it("reads the server with ps elsewhere, and leaves out what it can't read", async () => {
	assert.deepEqual(await outsideElectron(42, "darwin", async () => " 2048\n"), { server: 2048 });
	assert.deepEqual(await outsideElectron(42, "linux", async () => ""), {});
	assert.deepEqual(await outsideElectron(undefined, "linux", async () => "1"), {});
});

it("sums Electron's processes into one line", () => {
	const p = (type: string, mb: number) => ({ type, memory: { workingSetSize: mb * 1024 } });
	assert.equal(
		memoryLine([p("Browser", 90), p("Tab", 300), p("Tab", 100), p("GPU", 50), p("Utility", 10)], { server: 200 * 1024 }, { free: 5 * MB, total: 32 * MB }),
		"memory: windows 400 MB · gpu 50 MB · main 90 MB · other 10 MB · server 200 MB · free 5 of 32 MB",
	);
});

it("samples at once, never overlaps, survives failures, and stops", async () => {
	const lines: string[] = [];
	let reads = 0;
	let release!: () => void;
	const stop = startMemoryLog({
		getMetrics: () => [], serverPid: () => 1, log: (l: string) => { lines.push(l); }, intervalMs: 5,
		read: async () => { if (++reads === 1) throw new Error("no tasklist"); await new Promise<void>((r) => { release = r; }); return {}; },
	});
	await new Promise((r) => setTimeout(r, 60));
	assert.equal(reads, 2, "the second read is still pending, so no third one started");
	stop();
	release();
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual([lines, reads], [[], 2]);
});
