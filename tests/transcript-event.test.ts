import { describe, expect, mock, test } from "bun:test";
import {
	buildTranscriptEvent,
	createTranscriptPublisher,
	TRANSCRIPT_EVENT_CHANNEL,
	type TranscriptReadyEvent,
} from "../extensions/voice/transcript-event";

describe("buildTranscriptEvent", () => {
	test("builds metadata and omits text by default, on fallback, and rejects no-ui", () => {
		const text = '第一行\n第二行 "quoted"';
		const base = { text, result: { mode: "paste" as const, written: text.length }, now: 1_700_000_000_000 };
		const metadata: TranscriptReadyEvent = buildTranscriptEvent({ ...base, includeText: false });
		expect(metadata).toEqual({ version: 1, kind: "final", mode: "paste", written: text.length, at: 1_700_000_000_000 });
		expect("text" in metadata).toBe(false);
		const withText = buildTranscriptEvent({ ...base, includeText: true });
		expect(withText).toEqual({
			version: 1,
			kind: "final",
			mode: "paste",
			written: text.length,
			at: 1_700_000_000_000,
			text,
		});
		const fallback = buildTranscriptEvent({ ...base, includeText: true, result: { mode: "fallback", written: 3 } });
		expect(fallback.mode).toBe("fallback");
		expect("text" in fallback).toBe(false);
		expect(() =>
			buildTranscriptEvent({ text: "x", result: { mode: "no-ui", written: 0 }, includeText: false, now: 1 })
		).toThrow("no-ui is not publishable");
	});

	test("remainder is complete and carries exact multiline text when opted in", () => {
		const text = '第一行\n第二行 "quoted"';
		const event = buildTranscriptEvent({
			text,
			result: { mode: "remainder", written: text.length },
			includeText: true,
			now: 5,
		});
		expect(event.mode).toBe("remainder");
		expect(event.text).toBe(text);
	});
});

describe("createTranscriptPublisher", () => {
	test("emits on voicekit:transcript and reads includeText at publish time", () => {
		const emit = mock((_channel: string, _data: unknown) => {});
		let includeText = false;
		const publisher = createTranscriptPublisher({
			emit,
			includeText: () => includeText,
			now: () => 11,
			onFailure: () => {},
		});
		publisher("hello", { mode: "paste", written: 5 });
		includeText = true;
		publisher("hello", { mode: "paste", written: 5 });
		expect(emit).toHaveBeenCalledTimes(2);
		expect(emit.mock.calls[0]).toEqual([
			TRANSCRIPT_EVENT_CHANNEL,
			{ version: 1, kind: "final", mode: "paste", written: 5, at: 11 },
		]);
		expect(emit.mock.calls[1]?.[1]).toEqual({
			version: 1,
			kind: "final",
			mode: "paste",
			written: 5,
			at: 11,
			text: "hello",
		});
	});

	test("missing or throwing bus never throws and reports only the fixed message", () => {
		const failures: string[] = [];
		const missing = createTranscriptPublisher({
			includeText: () => true,
			now: () => 1,
			onFailure: (message) => failures.push(message),
		});
		expect(() => missing("secret text", { mode: "paste", written: 11 })).not.toThrow();
		const throwing = createTranscriptPublisher({
			emit: () => {
				throw new Error("secret text");
			},
			includeText: () => true,
			now: () => 1,
			onFailure: (message) => failures.push(message),
		});
		expect(() => throwing("secret text", { mode: "paste", written: 11 })).not.toThrow();
		expect(failures).toEqual(["transcript event publish failed", "transcript event publish failed"]);
	});

	test("no-ui never emits and reports one fixed diagnostic without throwing", () => {
		const emit = mock(() => {});
		const onFailure = mock((_message: string) => {});
		const publish = createTranscriptPublisher({ emit, includeText: () => true, now: () => 1, onFailure });
		expect(() => publish("secret text", { mode: "no-ui", written: 0 })).not.toThrow();
		expect(emit).not.toHaveBeenCalled();
		expect(onFailure.mock.calls).toEqual([["transcript event publish failed"]]);
	});

	test("a throwing diagnostic cannot escape or trigger a second report", () => {
		for (const emit of [
			undefined,
			() => {
				throw new Error("bus failed");
			},
		]) {
			const onFailure = mock((_message: string) => {
				throw new Error("diagnostic failed");
			});
			const publish = createTranscriptPublisher({ emit, includeText: () => true, now: () => 1, onFailure });
			expect(() => publish("secret text", { mode: "paste", written: 11 })).not.toThrow();
			expect(onFailure.mock.calls).toEqual([["transcript event publish failed"]]);
		}
	});

	test("publisher instances keep independent config and emit state", () => {
		const emittedA: unknown[] = [];
		const emittedB: unknown[] = [];
		const a = createTranscriptPublisher({
			emit: (_channel, data) => emittedA.push(data),
			includeText: () => true,
			now: () => 1,
			onFailure: () => {},
		});
		const b = createTranscriptPublisher({
			emit: (_channel, data) => emittedB.push(data),
			includeText: () => false,
			now: () => 2,
			onFailure: () => {},
		});
		a("a", { mode: "paste", written: 1 });
		b("b", { mode: "paste", written: 1 });
		expect((emittedA[0] as { text?: string }).text).toBe("a");
		expect("text" in (emittedB[0] as Record<string, unknown>)).toBe(false);
	});
});
