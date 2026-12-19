"use client";

import { batchDictationLanguageHint, deepgramListenUrl, DICTATION_MAX_PCM_BYTES, DICTATION_ENGINES, encodeWav } from "@/src/core";
import type { DictationRunConfig } from "./dictation-preference";

export const DICTATION_KEYLESS = "Dictation needs a Deepgram key";
/** No WHISPER_URL configured (the transcribe route's 503). */
export const DICTATION_WHISPER_UNSET = "Dictation needs a Whisper server URL";
export const WARM_TOKEN_TTL_MS = 3 * 60_000;
export type WarmMinter = { mint: () => Promise<string>; refresh: () => void };

export function createWarmMinter(mint: () => Promise<string>, now: () => number = Date.now, ttlMs = WARM_TOKEN_TTL_MS): WarmMinter {
	let warm: { p: Promise<string>; at: number } | null = null;
	const m: WarmMinter = {
		mint: () => {
			if (!warm || now() - warm.at > ttlMs) {
				const p = mint().catch((error: unknown) => {
					if (warm?.p === p) warm = null;
					throw error;
				});
				warm = { p, at: now() };
			}
			return warm.p;
		},
		refresh: () => { warm = null; m.mint().catch(() => {}); },
	};
	return m;
}

export class DictationSetupError extends Error {
	constructor(message: string, readonly row: string) { super(message); }
}

async function mintFreshToken(): Promise<string> {
	const res = await fetch("/api/stt/token");
	const data = await res.json() as { token?: string; message?: string };
	if (!res.ok || !data.token) {
		if (res.status === 503) throw new DictationSetupError(DICTATION_KEYLESS, "DEEPGRAM_API_KEY");
		throw new Error(data.message ?? `Deepgram token route ${res.status}`);
	}
	return data.token;
}
const warmTokens = createWarmMinter(mintFreshToken);
export const warmDeepgram = () => warmTokens.refresh();

/** One transport for one immutable recording. Only the recorder delivers text.
 * A transport that ends itself settles the same promise as an explicit Stop. */
export interface DictationSession {
	connect(): void;
	push(frame: Int16Array): void;
	finish(): void;
	cancel(): void;
	result: Promise<string>;
}
interface SessionEvents { ready(): void; limit(): void }

/** A terminal streaming failure can still carry finalized speech. Unlike
 * cancel, transport failure must deliver these words before rejecting Finish. */
export class DictationTransportError extends Error {
	constructor(readonly transcript: string, cause: unknown) {
		super(cause instanceof Error ? cause.message : "Deepgram connection lost", { cause });
	}
}

function completion() {
	let resolve!: (text: string) => void;
	let reject!: (error: unknown) => void;
	const result = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
	return { result, resolve, reject };
}

/** Deepgram wire protocol, token cache, reconnect and completion live here.
 * Socket opens only after the mic graph is live; startup speech is queued. */
function deepgramSession(config: DictationRunConfig, token: Promise<string>, events: SessionEvents): DictationSession {
	const done = completion();
	let socket: WebSocket | null = null;
	let pending: Int16Array[] = [];
	const finals: string[] = [];
	let ended = false;
	let stopping = false;
	let reconnects = 0;
	let safety: ReturnType<typeof setTimeout> | undefined;
	function close() {
		clearTimeout(safety);
		const ws = socket;
		socket = null;
		pending = [];
		try { ws?.close(); } catch {}
	}
	function settle(error?: unknown) {
		if (ended) return;
		ended = true;
		close();
		const text = finals.join(" ");
		if (error) done.reject(text ? new DictationTransportError(text, error) : error);
		else done.resolve(text);
	}
	function closeStream() {
		if (!socket || socket.readyState !== WebSocket.OPEN) return;
		try { socket.send(JSON.stringify({ type: "CloseStream" })); }
		catch { settle(new Error("Deepgram connection lost")); return; }
		clearTimeout(safety);
		safety = setTimeout(() => settle(), 3000);
	}
	function open(jwt: string) {
		if (ended) return;
		let ws: WebSocket;
		try { ws = new WebSocket(deepgramListenUrl(config.language), ["bearer", jwt]); }
		catch { settle(new Error("Could not connect to Deepgram")); return; }
		socket = ws;
		const live = () => !ended && socket === ws;
		ws.addEventListener("open", () => {
			if (!live()) return;
			try { for (const frame of pending) ws.send(frame); }
			catch { settle(new Error("Deepgram connection lost")); return; }
			pending = [];
			if (stopping) closeStream(); else events.ready();
		});
		ws.addEventListener("message", event => {
			if (!live()) return;
			try {
				const msg = JSON.parse(event.data as string);
				const text: unknown = msg.channel?.alternatives?.[0]?.transcript;
				if (msg.type === "Results" && msg.is_final && typeof text === "string" && text) finals.push(text);
			} catch { /* ignore non-transcript events */ }
		});
		ws.addEventListener("close", event => {
			if (!live()) return;
			if (event.code === 1000) { settle(); return; }
			socket = null;
			if (!stopping && reconnects++ < 1) {
				mintFreshToken().then(open).catch(() => settle(new Error("Deepgram reconnect failed")));
			} else settle(new Error(`Deepgram connection lost (${event.code})`));
		});
	}
	return {
		result: done.result,
		connect: () => { void token.then(open, settle); },
		push(frame) {
			if (ended || stopping) return;
			if (socket?.readyState === WebSocket.OPEN) {
				try { socket.send(frame); } catch { settle(new Error("Deepgram connection lost")); }
			} else { pending.push(frame); if (pending.length > 256) pending.shift(); }
		},
		finish() {
			if (ended || stopping) return;
			stopping = true;
			if (socket?.readyState === WebSocket.OPEN) closeStream();
			else if (!pending.length) settle();
			else safety = setTimeout(() => settle(new Error("Deepgram connection timed out")), 10_000);
		},
		cancel() { if (!ended) { ended = true; close(); done.resolve(""); } },
	};
}

function batchSession(config: DictationRunConfig, events: SessionEvents): DictationSession {
	const done = completion();
	const controller = new AbortController();
	let frames: Int16Array[] = [];
	let bytes = 0;
	let finishing = false;
	const label = DICTATION_ENGINES.find(engine => engine.id === config.engine)!.label;
	return {
		result: done.result,
		connect: events.ready,
		push(frame) {
			if (finishing || controller.signal.aborted) return;
			const remaining = DICTATION_MAX_PCM_BYTES - bytes;
			if (frame.byteLength > remaining) frame = frame.slice(0, remaining / 2);
			if (frame.length) { frames.push(frame); bytes += frame.byteLength; }
			if (bytes >= DICTATION_MAX_PCM_BYTES) events.limit();
		},
		finish() {
			if (finishing || controller.signal.aborted) return;
			finishing = true;
			const pcm = new Uint8Array(bytes);
			let offset = 0;
			for (const frame of frames) {
				pcm.set(new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength), offset);
				offset += frame.byteLength;
			}
			frames = [];
			if (!pcm.length) { done.resolve(""); return; }
			void (async () => {
				try {
					const response = await fetch(`/api/stt/transcribe/${config.engine}`, {
						method: "POST", headers: { "Content-Type": "application/octet-stream", "x-dictation-config": encodeURIComponent(JSON.stringify(config)) },
						body: pcm, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]),
					});
					const body = await response.json() as { text?: unknown; message?: unknown };
					if (!response.ok || typeof body.text !== "string") throw new Error(typeof body.message === "string" ? body.message : `${label} transcription failed`);
					done.resolve(body.text);
				} catch (error) { done.reject(error); }
			})();
		},
		cancel() { frames = []; controller.abort(); done.resolve(""); },
	};
}

/** Peak RMS below this (-50 dB, the meter's floor) = nothing was said. */
const WHISPER_SILENCE_RMS = 10 ** (-50 / 20);
/** Samples per level reading: one audio render quantum, like the meter. */
const WHISPER_LEVEL_SAMPLES = 128;
/** Client backstop over the route's own 120s upstream timeout. */
const WHISPER_TIMEOUT_MS = 130_000;

function peakRms(frame: Int16Array): number {
	let peak = 0;
	for (let start = 0; start < frame.length; start += WHISPER_LEVEL_SAMPLES) {
		const part = frame.subarray(start, start + WHISPER_LEVEL_SAMPLES);
		let sum = 0;
		for (const sample of part) sum += (sample / 0x8000) ** 2;
		peak = Math.max(peak, Math.sqrt(sum / part.length));
	}
	return peak;
}

async function whisperRequest(url: string, init: RequestInit): Promise<{ text?: string }> {
	const response = await fetch(url, init);
	const body = await response.json().catch(() => ({})) as { text?: string; message?: string };
	if (response.status === 503) throw new DictationSetupError(DICTATION_WHISPER_UNSET, "dictation");
	if (!response.ok) throw new Error(body.message ?? `Whisper ${response.status}`);
	return body;
}

/** Local Whisper (fork addition): the user's own server, through
 * /api/stt/transcribe. The preflight runs while the mic opens, so a stopped
 * container fails before the learner speaks. A silent run is never sent:
 * Whisper invents text on silence. */
function whisperSession(config: DictationRunConfig, events: SessionEvents): DictationSession {
	const done = completion();
	const controller = new AbortController();
	let frames: Int16Array[] = [];
	let bytes = 0;
	let peak = 0;
	let reachable = false;
	let connected = false;
	let finishing = false;
	const ready = () => { if (reachable && connected) events.ready(); };
	whisperRequest("/api/stt/transcribe", { signal: controller.signal }).then(() => { reachable = true; ready(); }, done.reject);
	return {
		result: done.result,
		connect() { connected = true; ready(); },
		push(frame) {
			if (finishing || controller.signal.aborted) return;
			const remaining = DICTATION_MAX_PCM_BYTES - bytes;
			if (frame.byteLength > remaining) frame = frame.slice(0, remaining / 2);
			if (frame.length) { frames.push(frame); bytes += frame.byteLength; peak = Math.max(peak, peakRms(frame)); }
			if (bytes >= DICTATION_MAX_PCM_BYTES) events.limit();
		},
		finish() {
			if (finishing || controller.signal.aborted) return;
			finishing = true;
			const recorded = frames;
			frames = [];
			// Stopped before the server answered, or nothing was said.
			if (!reachable || peak < WHISPER_SILENCE_RMS) { done.resolve(""); return; }
			const language = batchDictationLanguageHint(config.language);
			const timeout = AbortSignal.timeout(WHISPER_TIMEOUT_MS);
			whisperRequest("/api/stt/transcribe" + (language ? `?language=${encodeURIComponent(language)}` : ""), {
				method: "POST", headers: { "Content-Type": "audio/wav" }, body: encodeWav(recorded),
				signal: AbortSignal.any([controller.signal, timeout]),
			}).then(body => done.resolve(body.text ?? ""), (error: unknown) => {
				if (timeout.aborted) done.reject(new Error("Whisper transcription timed out"));
				else done.reject(error instanceof TypeError ? new Error("Whisper server unreachable") : error);
			});
		},
		cancel() { frames = []; controller.abort(); done.resolve(""); },
	};
}

/** Refuse missing setup before opening the mic. No other engine is tried. */
export async function startDictationSession(config: DictationRunConfig, events: SessionEvents, signal: AbortSignal): Promise<DictationSession> {
	if (config.engine === "deepgram") {
		// Mint concurrently with mic initialization; the socket remains mic-gated.
		const token = warmTokens.mint();
		void token.catch(() => {});
		return deepgramSession(config, token, events);
	}
	if (config.engine === "whisper") return whisperSession(config, events);
	if (config.engine === "parakeet") {
		const response = await fetch("/api/stt/local", { signal });
		const status = await response.json() as { model?: { state?: string } };
		if (!response.ok || status.model?.state !== "ready") throw new DictationSetupError("Download the Parakeet speech model", "dictation");
	} else if (config.engine === "custom") {
		if (!config.customBaseUrl || !config.customModel) throw new DictationSetupError("Set up the transcription server", "dictation");
	} else {
		const keyId = config.engine === "openai" ? "OPENAI_API_KEY" : "GROQ_API_KEY";
		const response = await fetch("/api/keys", { signal });
		const body = await response.json() as { keys?: { id: string; present: boolean }[] };
		if (!response.ok || !Array.isArray(body.keys)) throw new Error("Could not check dictation credentials");
		if (!body.keys.some(key => key.id === keyId && key.present)) throw new DictationSetupError(`Dictation needs ${config.engine === "openai" ? "an OpenAI" : "a Groq"} API key`, "dictation");
	}
	return batchSession(config, events);
}
