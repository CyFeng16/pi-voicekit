import type { SinkResult } from "./editor-sink";

export const TRANSCRIPT_EVENT_CHANNEL = "voicekit:transcript" as const;

export type TranscriptEventMode = "paste" | "remainder" | "fallback";

export interface TranscriptReadyEvent {
	version: 1;
	kind: "final";
	mode: TranscriptEventMode;
	written: number;
	at: number;
	text?: string;
}

export type TranscriptEventInput = {
	text: string;
	result: SinkResult;
	includeText: boolean;
	now: number;
};

export type TranscriptPublisherDeps = {
	emit?: (channel: string, data: unknown) => void;
	includeText: () => boolean;
	now: () => number;
	onFailure: (message: string) => void;
};

export type TranscriptPublisher = (text: string, result: SinkResult) => void;

const PUBLISH_FAILED_MESSAGE = "transcript event publish failed";

export function buildTranscriptEvent(input: TranscriptEventInput): TranscriptReadyEvent {
	const { mode, written } = input.result;
	if (mode === "no-ui") {
		throw new Error("no-ui is not publishable");
	}
	const event: TranscriptReadyEvent = {
		version: 1,
		kind: "final",
		mode,
		written,
		at: input.now,
	};
	if (input.includeText && mode !== "fallback") {
		event.text = input.text;
	}
	return event;
}

export function createTranscriptPublisher(deps: TranscriptPublisherDeps): TranscriptPublisher {
	return (text, result) => {
		const { emit } = deps;
		if (!emit) {
			deps.onFailure(PUBLISH_FAILED_MESSAGE);
			return;
		}
		try {
			const event = buildTranscriptEvent({
				text,
				result,
				includeText: deps.includeText(),
				now: deps.now(),
			});
			emit(TRANSCRIPT_EVENT_CHANNEL, event);
		} catch {
			deps.onFailure(PUBLISH_FAILED_MESSAGE);
		}
	};
}
