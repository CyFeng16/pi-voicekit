import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import * as os from "node:os";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as local from "../extensions/voice/local";
import * as previewWorker from "../extensions/voice/preview-worker-client";
import voiceExtension, { resetCaptureToolProbeCache, resetHostUiNotice } from "../extensions/voice";

async function extensionHarness(
	previewEnabled = false,
	uiOverrides: Record<string, unknown> = {},
	voice: Record<string, unknown> = {},
	projectSettings?: string
) {
	const home = mkdtempSync(join(os.tmpdir(), "voice-recording-extension-"));
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(home, "agent");
	mkdirSync(join(home, "agent"));
	writeFileSync(
		join(home, "agent", "settings.json"),
		JSON.stringify({
			voice: {
				enabled: true,
				localModel: "paraformer-zh",
				previewEnabled,
				punctuationEnabled: false,
				punctuationNoticeShown: true,
				audioFeedback: false,
				onboarding: { completed: true },
				...voice,
			},
		})
	);
	if (projectSettings !== undefined) {
		mkdirSync(join(home, ".pi"));
		writeFileSync(join(home, ".pi", "settings.json"), projectSettings);
	}
	const homeSpy = spyOn(os, "homedir").mockReturnValue(home);
	const probes = spyOn(childProcess, "spawnSync").mockReturnValue({
		status: 0,
		pid: 1,
		output: [],
		stdout: Buffer.alloc(0),
		stderr: Buffer.alloc(0),
		signal: null,
	});
	// The probe memo is process-wide, so clear it once the spy is in place; otherwise a preceding
	// test file fixes the answer and this harness observes the real machine instead of the spy.
	resetCaptureToolProbeCache();
	// Same reason: the capability notice is once per process and this harness owns the UI it sees.
	resetHostUiNotice();
	let kills = 0;
	const captures: Array<EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean }> = [];
	const spawn = spyOn(childProcess, "spawn").mockImplementation((() => {
		const capture = Object.assign(new EventEmitter(), {
			stdout: new EventEmitter(),
			stderr: new EventEmitter(),
			kill: () => {
				kills++;
				return true;
			},
		});
		captures.push(capture);
		return capture;
	}) as unknown as typeof childProcess.spawn);
	const realStop = local.stopLocalSession;
	let finish!: (value: { text: string; hadSpeech: boolean }) => void;
	let entered!: () => void;
	const finalEntered = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const final = new Promise<{ text: string; hadSpeech: boolean }>((resolve) => {
		finish = resolve;
	});
	let passes = 0;
	const stop = spyOn(local, "stopLocalSession").mockImplementation((session, config) =>
		realStop(session, config, async () => {
			passes++;
			entered();
			return final;
		})
	);
	const notices: string[] = [],
		writes: string[] = [],
		sends: unknown[] = [],
		widgetKeys: string[] = [],
		published: Array<{ channel: string; data: unknown }> = [];
	let buffer = "typed|suffix";
	const handlers = new Map<string, (event: any, ctx: any) => Promise<void>>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const shortcuts: Array<{ handler: (ctx: any) => Promise<void> }> = [];
	let input!: (data: string) => unknown;
	const ctx = {
		cwd: home,
		hasUI: true,
		ui: {
			notify: (text: string) => notices.push(text),
			setStatus() {},
			// Records mounts only; a clear (undefined widget) is not something the user sees.
			setWidget: (key: string, widget: unknown) => {
				if (widget !== undefined) widgetKeys.push(key);
			},
			getEditorText: () => buffer,
			pasteToEditor: (text: string) => {
				writes.push(text);
				buffer = buffer.replace("|", text + "|");
			},
			setEditorText: () => {
				throw new Error("must not replace editor");
			},
			onTerminalInput: (handler: (data: string) => unknown) => {
				input = handler;
				return () => {};
			},
		},
	};
	// Lets a test pose as an older Pi: `{ pasteToEditor: undefined }` is a host without that verb.
	Object.assign(ctx.ui, uiOverrides);
	voiceExtension({
		on: (name: string, handler: any) => handlers.set(name, handler),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		registerShortcut: (_key: string, shortcut: any) => shortcuts.push(shortcut),
		sendUserMessage: (...args: unknown[]) => sends.push(args),
		events: {
			emit: (channel: string, data: unknown) => published.push({ channel, data }),
			on: () => () => {},
		},
	} as unknown as ExtensionAPI);
	const shutdown = () => handlers.get("session_shutdown")!({}, ctx);
	const dispose = async () => {
		try {
			await shutdown();
		} finally {
			resetCaptureToolProbeCache();
			stop.mockRestore();
			spawn.mockRestore();
			probes.mockRestore();
			homeSpy.mockRestore();
			if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgent;
			rmSync(home, { recursive: true, force: true });
		}
	};
	try {
		await handlers.get("session_start")!({ reason: "startup" }, ctx);
	} catch (error) {
		await dispose();
		throw error;
	}
	// session_start notices are cleared for the body of a test, but the capability probe fires there.
	const startupNotices = [...notices];
	notices.length = 0;
	return {
		notices,
		startupNotices,
		writes,
		sends,
		widgetKeys,
		published,
		captures,
		finalEntered,
		shutdown,
		dispose,
		run: (args: string) => commands.get("voice")!.handler(args, ctx),
		toggle: () => shortcuts[0]!.handler(ctx),
		cancel: () => input("\x1b"),
		press: (data: string) => input(data),
		feed: () => captures.at(-1)!.stdout.emit("data", Buffer.from([1, 0])),
		finish: () => finish({ text: "final", hadSpeech: true }),
		get passes() {
			return passes;
		},
		get kills() {
			return kills;
		},
		get buffer() {
			return buffer;
		},
	};
}

// Kitty keyboard protocol: SPACE press, and SPACE release (event type 3).
const SPACE_PRESS = "\x1b[32u";
const SPACE_RELEASE = "\x1b[32;1:3u";

test("a tapped SPACE inserts at the cursor", async () => {
	const h = await extensionHarness();
	try {
		h.press(SPACE_RELEASE); // any release event marks the Kitty protocol as available
		h.press(SPACE_PRESS); // press → warmup
		h.press(SPACE_RELEASE); // release inside 300 ms → tap
		expect(h.writes).toEqual([" "]);
		expect(h.buffer).toBe("typed |suffix");
	} finally {
		await h.dispose();
	}
});

test("a SPACE press does not mount the warmup widget until the key is held", async () => {
	const h = await extensionHarness();
	try {
		h.press(SPACE_RELEASE);
		h.press(SPACE_PRESS);
		expect(h.widgetKeys).toEqual([]);
		// Still held past the show delay → the countdown appears, so the counter really observes mounts.
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(h.widgetKeys).toContain("voice-recording");
		h.press(SPACE_RELEASE);
	} finally {
		await h.dispose();
	}
});

test("a short hold threshold still shows the warmup widget before recording starts", async () => {
	// At 200 ms a fixed 250 ms delay would never show the countdown; half the threshold (100 ms) does.
	const h = await extensionHarness(false, {}, { holdThresholdMs: 200 });
	try {
		h.press(SPACE_RELEASE);
		h.press(SPACE_PRESS);
		expect(h.widgetKeys).toEqual([]);
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(h.widgetKeys).toContain("voice-recording");
		expect(h.captures).toHaveLength(0); // still warming up: recording has not started
		h.press(SPACE_RELEASE);
	} finally {
		await h.dispose();
	}
});

for (const superseded of [false, true]) {
	test(`real dictate start ${superseded ? "superseded publishes nothing and leaves dictation off" : "publishes one notice and enables dictation"}`, async () => {
		const h = await extensionHarness();
		try {
			const pending = h.run("dictate");
			// The lifecycle has started synchronously, but the command has not resumed its await.
			if (superseded) h.cancel();
			await pending;
			expect(h.notices).toHaveLength(superseded ? 0 : 1);
			if (!superseded) expect(h.notices[0]).toContain("Continuous dictation mode active.");
			h.notices.length = 0;
			await h.run("dictate");
			expect(h.notices).toHaveLength(1);
			expect(h.notices[0]).toContain(superseded ? "Continuous dictation mode active." : "Already in dictation mode.");
			expect(h.writes).toEqual([]);
			expect(h.sends).toEqual([]);
		} finally {
			await h.dispose();
		}
	});
}

test("session cleanup cancels an in-flight guarded start and delivers nothing", async () => {
	const h = await extensionHarness();
	try {
		await h.toggle();
		const pending = h.run("dictate");
		await h.shutdown();
		await pending;
		expect(h.captures).toHaveLength(1);
		expect(h.kills).toBeGreaterThan(0);
		expect(h.notices).toEqual([]);
		expect(h.writes).toEqual([]);
		expect(h.sends).toEqual([]);
	} finally {
		await h.dispose();
	}
});

test("session cleanup destroys live and retired preview clients, cancels retirement and ignores late drain", async () => {
	const realCreate = previewWorker.createPreviewClient;
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const retirementTimers = new Set<ReturnType<typeof setTimeout>>();
	const workers: Array<EventEmitter & { terminations: number }> = [];
	const clients: previewWorker.PreviewClient[] = [];
	const destroys: number[] = [];
	const schedule = spyOn(globalThis, "setTimeout").mockImplementation(
		Object.assign((...args: Parameters<typeof setTimeout>) => {
			const timer = realSetTimeout(...args);
			if (args[1] === 60_250) retirementTimers.add(timer);
			return timer;
		}, realSetTimeout)
	);
	const clear = spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
		retirementTimers.delete(timer as ReturnType<typeof setTimeout>);
		realClearTimeout(timer as ReturnType<typeof setTimeout>);
	});
	// Keep the client, entry, lifecycle and retirement real; replace only the model worker boundary.
	const create = spyOn(previewWorker, "createPreviewClient").mockImplementation((options) => {
		const index = clients.length;
		const client = realCreate({
			...options,
			previewModelDir: "/test-preview-model",
			flushTimeoutMs: 60_000,
			spawnWorker: () => {
				const worker = Object.assign(new EventEmitter(), {
					terminations: 0,
					postMessage() {},
					terminate() {
						worker.terminations++;
					},
				});
				workers.push(worker);
				return worker;
			},
		});
		const destroy = client.destroy;
		destroys.push(0);
		client.destroy = () => {
			destroys[index] = destroys[index]! + 1;
			return destroy();
		};
		clients.push(client);
		return client;
	});
	let h: Awaited<ReturnType<typeof extensionHarness>> | undefined;
	try {
		h = await extensionHarness(true);
		await h.toggle();
		h.feed();
		workers[0]!.emit("message", { type: "ready" });
		h.cancel();
		const drain = clients[0]!.pendingDrain;
		expect(drain).not.toBeNull();
		let drained = false;
		void drain!.then(() => {
			drained = true;
		});
		await h.toggle();
		h.feed();
		workers[1]!.emit("message", { type: "ready" });
		expect(clients).toHaveLength(2);
		expect(drained).toBe(false);
		expect(retirementTimers.size).toBe(1);
		expect(destroys).toEqual([0, 0]);
		const shutdown = h.shutdown();
		expect(destroys).toEqual([1, 1]);
		expect(retirementTimers.size).toBe(0);
		await shutdown;
		await drain;
		workers[0]!.emit("message", { type: "flushed", requestId: 1 });
		await h.shutdown();
		expect(drained).toBe(true);
		expect(destroys).toEqual([1, 1]);
		expect(workers.map((worker) => worker.terminations)).toEqual([1, 1]);
	} finally {
		try {
			await h?.dispose();
			for (const client of clients) await client.destroy();
			for (const timer of retirementTimers) realClearTimeout(timer);
		} finally {
			create.mockRestore();
			clear.mockRestore();
			schedule.mockRestore();
		}
	}
});

for (const phase of ["capture", "finalizing"] as const) {
	test(`real Escape cancels ${phase} without editor delivery or history`, async () => {
		const h = await extensionHarness();
		try {
			await h.toggle();
			h.feed();
			const stopping = phase === "finalizing" ? h.toggle() : Promise.resolve();
			if (phase === "finalizing") await h.finalEntered;
			h.cancel();
			h.finish();
			await stopping;
			expect(h.published).toEqual([]);
			expect(h.writes).toEqual([]);
			expect(h.sends).toEqual([]);
			h.notices.length = 0;
			await h.run("history");
			expect(h.notices).toEqual(["No recording history yet."]);
			// Only idle lets the real shortcut start a fresh capture; finalizing ignores it.
			const passes = h.passes;
			await h.toggle();
			expect(h.captures).toHaveLength(2);
			expect(h.passes).toBe(passes);
			h.feed();
			await h.run("stop");
			expect(h.captures).toHaveLength(2);
			expect(h.passes).toBe(passes + 1);
			expect(h.writes).toEqual(["final"]);
		} finally {
			await h.dispose();
		}
	});
}

test("real command final inserts once at the cursor and enters history without auto-send", async () => {
	const h = await extensionHarness();
	try {
		await h.run("dictate");
		h.feed();
		const stopping = h.run("stop");
		await h.finalEntered;
		h.finish();
		await stopping;
		expect(h.writes).toEqual(["final"]);
		expect(h.buffer).toBe("typedfinal|suffix");
		expect(h.sends).toEqual([]);
		expect(h.passes).toBe(1);
		h.notices.length = 0;
		await h.run("history");
		expect(h.notices.join("\n")).toContain("final");
	} finally {
		await h.dispose();
	}
});

test("a second real start while finalizing cancels the first before capture replacement", async () => {
	const h = await extensionHarness();
	try {
		await h.toggle();
		h.feed();
		const stopping = h.toggle();
		await h.finalEntered;
		const starting = h.run("dictate");
		expect(h.captures).toHaveLength(1);
		expect(h.kills).toBeGreaterThan(0);
		await starting;
		expect(h.captures).toHaveLength(2);
		h.finish();
		await stopping;
		expect(h.published).toEqual([]);
		expect(h.writes).toEqual([]);
		expect(h.sends).toEqual([]);
		h.notices.length = 0;
		await h.run("history");
		expect(h.notices).toEqual(["No recording history yet."]);
		// A stale completion must not set the newer recording to idle: stop must consume it.
		h.feed();
		await h.run("stop");
		expect(h.captures).toHaveLength(2);
		expect(h.passes).toBe(2);
		expect(h.published).toHaveLength(1);
		expect(h.published[0]?.channel).toBe("voicekit:transcript");
		expect(h.published[0]?.data).toMatchObject({ version: 1, kind: "final", mode: "paste", written: 5 });
		expect(h.writes).toEqual(["final"]);
		expect(h.sends).toEqual([]);
	} finally {
		await h.dispose();
	}
});

for (const { name, optIn, projectSettings, withText } of [
	{ name: "without opt-in", optIn: false, withText: false },
	{ name: "with global opt-in", optIn: true, withText: true },
	{
		name: "with a project veto",
		optIn: true,
		projectSettings: '{"voice":{"transcriptEventText":false}}',
		withText: false,
	},
	{ name: "with malformed project settings", optIn: true, projectSettings: '{"voice":', withText: false },
]) {
	test(`final delivery writes to the editor and respects transcript privacy ${name}`, async () => {
		const h = await extensionHarness(false, {}, { transcriptEventText: optIn }, projectSettings);
		try {
			await h.run("dictate");
			h.feed();
			const stopping = h.run("stop");
			await h.finalEntered;
			h.finish();
			await stopping;
			expect(h.published).toHaveLength(1);
			const [{ channel, data }] = h.published;
			expect(channel).toBe("voicekit:transcript");
			expect(data).toMatchObject({ version: 1, kind: "final", mode: "paste", written: 5 });
			expect(h.writes).toEqual(["final"]);
			if (withText) expect((data as { text?: string }).text).toBe("final");
			else expect("text" in (data as Record<string, unknown>)).toBe(false);
		} finally {
			await h.dispose();
		}
	});
}

// `peerDependencies` are `"*"`, so an older Pi can load this code. The startup probe is the only
// thing that turns that into a sentence the user can act on.
test("a host missing a UI verb gets one startup warning naming it", async () => {
	const h = await extensionHarness(false, { pasteToEditor: undefined });
	try {
		const warnings = h.startupNotices.filter((notice) => notice.includes("pasteToEditor"));
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("pi update");
	} finally {
		await h.dispose();
	}
});

test("a complete host gets no capability warning", async () => {
	const h = await extensionHarness();
	try {
		expect(h.startupNotices.filter((notice) => notice.includes("this one is missing"))).toEqual([]);
	} finally {
		await h.dispose();
	}
});
