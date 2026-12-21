/*
 * memory-log — one line a minute in userData/logs/main.log saying what holds
 * memory, so a slowdown can be traced after the fact:
 *
 *   memory: windows 412 MB · gpu 180 MB · main 95 MB · other 60 MB ·
 *   server 350 MB · wsl 1290 MB · free 5400 of 32000 MB
 *
 * "windows" are Electron's renderers. "server" is the Next child, which
 * Electron's own metrics don't cover. "wsl" (Windows only) is the Linux VM
 * that Docker, and so local Whisper, runs in. It is shared with any other WSL
 * use. Best effort: a value that can't be read is left out.
 */
const os = require("node:os");
const { execFile } = require("node:child_process");

const INTERVAL_MS = 60_000;

/** `tasklist /FO CSV /NH` → working sets in KB. Digits only: the thousands
 *  separator depends on the Windows locale.
 *  @param {string} csv
 *  @param {number | undefined} serverPid */
function parseTasklist(csv, serverPid) {
	/** @type {{ server?: number, wsl?: number }} */
	const found = {};
	for (const line of csv.split(/\r?\n/)) {
		const cells = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
		if (cells.length < 5) continue;
		const kb = Number(cells[4].replace(/\D/g, ""));
		if (serverPid && Number(cells[1]) === serverPid) found.server = kb;
		if (/^vmmem/i.test(cells[0])) found.wsl = (found.wsl ?? 0) + kb;
	}
	return found;
}

function run(bin, args) {
	return new Promise((resolve) => {
		execFile(bin, args, { timeout: 10_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => resolve(error ? "" : stdout));
	});
}

/** @param {number | undefined} serverPid
 *  @returns {Promise<{ server?: number, wsl?: number }>} */
async function outsideElectron(serverPid, platform = process.platform, exec = run) {
	if (platform === "win32") return parseTasklist(await exec("tasklist", ["/FO", "CSV", "/NH"]), serverPid);
	if (!serverPid) return {};
	const kb = Number.parseInt(await exec("ps", ["-o", "rss=", "-p", String(serverPid)]), 10);
	return Number.isFinite(kb) ? { server: kb } : {};
}

/** @param {{ type: string, memory: { workingSetSize: number } }[]} metrics app.getAppMetrics(), in KB
 *  @param {{ server?: number, wsl?: number }} outside KB
 *  @param {{ free: number, total: number }} system bytes */
function memoryLine(metrics, outside, system) {
	const sums = { windows: 0, gpu: 0, main: 0, other: 0 };
	for (const { type, memory } of metrics) {
		const group = type === "Tab" ? "windows" : type === "GPU" ? "gpu" : type === "Browser" ? "main" : "other";
		sums[group] += memory.workingSetSize;
	}
	const parts = Object.entries({ ...sums, ...outside }).map(([name, kb]) => `${name} ${Math.round(kb / 1024)} MB`);
	const mb = (bytes) => Math.round(bytes / 1024 / 1024);
	return `memory: ${parts.join(" · ")} · free ${mb(system.free)} of ${mb(system.total)} MB`;
}

/** Log now and then every minute. Returns a function that stops it.
 *  @param {{ getMetrics: () => any[], serverPid: () => number | undefined, log: (line: string) => void, intervalMs?: number, read?: typeof outsideElectron }} opts */
function startMemoryLog({ getMetrics, serverPid, log, intervalMs = INTERVAL_MS, read = outsideElectron }) {
	let stopped = false;
	let busy = false;
	const sample = async () => {
		if (busy) return; // a struggling machine must not collect a backlog
		busy = true;
		try {
			const outside = await read(serverPid());
			if (!stopped) log(memoryLine(getMetrics(), outside, { free: os.freemem(), total: os.totalmem() }));
		} catch {
			/* diagnostics never interrupt the app */
		} finally {
			busy = false;
		}
	};
	void sample();
	const timer = setInterval(sample, intervalMs);
	timer.unref(); // never the reason a process stays alive
	return () => { stopped = true; clearInterval(timer); };
}

module.exports = { startMemoryLog, memoryLine, parseTasklist, outsideElectron };
