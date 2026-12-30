import { expect, it, vi } from "vitest";
import { ServerStats } from "../server/stats";
import { SyncDiagnostics } from "../src/sync/diagnostics";

it("rotates only active periods and isolates journal failure", () => {
	const lines: string[] = [];
	const stats = new ServerStats(line => lines.push(line));
	stats.flush();
	expect(lines).toHaveLength(0);
	stats.add("delta");
	stats.add("deltaBytes", 123);
	stats.flush();
	stats.add("cold");
	stats.flush();
	expect(JSON.parse(lines[0])).toEqual({ event: "ink_stats_v1", periodMs: expect.any(Number), delta: 1, deltaBytes: 123 });
	expect(JSON.parse(lines[1])).toEqual({ event: "ink_stats_v1", periodMs: expect.any(Number), cold: 1 });
	const broken = new ServerStats(() => { throw Error("journal unavailable"); });
	broken.add("fullBytes", 42);
	expect(() => broken.flush()).not.toThrow();
});

it("batches local writes, drops unknown storage keys, persists across restart and isolates reset", () => {
	vi.useFakeTimers();
	try {
		let saved: unknown;
		const saveLocalStorage = vi.fn((_key: string, value: unknown) => { saved = value; });
		const app = { loadLocalStorage: () => saved, saveLocalStorage };
		const stats = new SyncDiagnostics(app);
		for (let i = 0; i < 20; i++) stats.poll();
		expect(saveLocalStorage).not.toHaveBeenCalled();
		vi.advanceTimersByTime(60000);
		expect(saveLocalStorage).toHaveBeenCalledTimes(1);
		const round = stats.round("first");
		round.received("full", false, false);
		round.complete();
		round.complete();
		stats.dispose();
		expect(saveLocalStorage).toHaveBeenCalledTimes(2);
		saved = { ...stats.snapshot(), credential: "secret" };
		const next = new SyncDiagnostics(app);
		expect(next.snapshot()).toMatchObject({ first: 1, fullApplied: 1, polls: 20 });
		expect(JSON.stringify(next.snapshot())).not.toContain("secret");
		const old = next.round("explicit");
		old.received("delta", true, false);
		next.reset();
		old.complete();
		expect(next.snapshot()).toMatchObject({ delta: 0, applied: 0, polls: 0 });
		next.dispose();
	} finally { vi.useRealTimers(); }
});

it("separates receipt from durable application, server fallbacks and explicit requests without storage", () => {
	const broken = () => { throw Error("storage disabled"); };
	const stats = new SyncDiagnostics({ loadLocalStorage: broken, saveLocalStorage: broken });
	stats.round("explicit").received("delta", true, false);
	for (const intent of ["recovery", "explicit"] as const) {
		const round = stats.round(intent);
		round.received("full", false, false);
		round.complete();
	}
	for (const kind of ["legacy", "full"] as const) {
		const round = stats.round("explicit");
		round.received(kind, true, false);
		round.complete();
	}
	expect(stats.snapshot()).toMatchObject({ delta: 1, applied: 0, full: 4, fullApplied: 4,
		legacy: 1, server: 1, explicit: 1, recovery: 1, invalid: 0 });
	stats.reset();
	stats.dispose();
});

it("separates unavailable bases, failed full offers and final failures", () => {
	const stats = new SyncDiagnostics({ loadLocalStorage: () => null, saveLocalStorage: () => undefined });
	const round = stats.round("explicit");
	round.received("full", false, false, true);
	round.complete();
	const retry = stats.round("explicit");
	retry.received("full", true, false);
	retry.failed("full", false);
	retry.failed("unknown", true);
	expect(stats.snapshot()).toMatchObject({ unavailable: 1, explicit: 0, server: 1, badFull: 1,
		fullFailed: 1, unknown: 1, invalid: 0, fullApplied: 1 });
	stats.dispose();
});
