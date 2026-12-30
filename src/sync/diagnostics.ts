import type { App } from "obsidian";

// One local aggregate per Obsidian vault, independent of account and sync state.
const key = "private-ink-sync-stats-v1";
export const modes = ["暂无", "无变化", "本地对账", "增量", "首次全量", "主动全量", "恢复全量", "服务端全量", "旧协议全量", "重试全量", "基线不可用全量"] as const;
export const reasons = ["无", "服务端未提供增量", "对端未协商新版清单", "增量校验失败", "清单无法解析", "全量校验失败", "快照范围不符"] as const;
const initial = () => ({
	since: Date.now(), mode: 0, ms: 0, reason: 0, bytes: 0, polls: 0, idle: 0, local: 0,
	delta: 0, applied: 0, full: 0, fullApplied: 0, first: 0, explicit: 0, recovery: 0,
	unavailable: 0, badFull: 0, server: 0, legacy: 0, retry: 0, invalid: 0, fullFailed: 0, unknown: 0, scope: 0,
});
type Totals = ReturnType<typeof initial>;
type Method = "idle" | "local" | "delta" | "first" | "explicit" | "recovery" | "server" | "legacy" | "retry" | "unavailable";
const order: Method[] = ["idle", "local", "delta", "first", "explicit", "recovery", "server", "legacy", "retry", "unavailable"];

export class SyncDiagnostics {
	private totals = initial();
	private timer?: number;
	private closed = false;
	constructor(private readonly app: Pick<App, "loadLocalStorage" | "saveLocalStorage">) {
		try {
			const raw = app.loadLocalStorage(key) as Totals | null;
			if (!raw || raw.mode >= modes.length || raw.reason >= reasons.length) return;
			const clean = initial();
			for (const k of Object.keys(clean) as (keyof Totals)[]) {
				if (!Number.isSafeInteger(raw[k]) || raw[k] < 0) return;
				clean[k] = raw[k];
			}
			this.totals = clean;
		} catch { /* Local storage can be disabled. */ }
	}

	snapshot() { return { ...this.totals }; }

	private save() {
		try {
			this.app.saveLocalStorage(key, this.snapshot());
		} catch { /* Keep the in-memory counters. */ }
	}

	reset() {
		this.totals = initial();
		this.save();
	}

	dispose() {
		this.closed = true;
		if (this.timer !== undefined) {
			window.clearTimeout(this.timer);
			this.save();
			this.timer = undefined;
		}
	}

	private update(target: Totals, change: (s: Totals) => void) {
		if (this.closed || target !== this.totals) return;
		try {
			change(target);
			if (this.timer === undefined && typeof this.app.saveLocalStorage === "function") {
				this.timer = window.setTimeout(() => {
					this.timer = undefined;
					this.save();
				}, 60000);
			}
		} catch { /* Diagnostics must not participate in sync error handling. */ }
	}

	poll() { this.update(this.totals, s => s.polls++); }

	round(intent: "first" | "explicit" | "recovery") {
		const target = this.totals;
		const start = performance.now();
		let method: Method = "local";
		let confirmed = false;
		return {
			bytes: (n: number) => this.update(target, s => s.bytes += n),
			received: (kind: "delta" | "full" | "legacy", offered: boolean, retry: boolean, unavailable = false) =>
				this.update(target, s => {
					method = kind === "delta" ? "delta" : retry ? "retry" : offered ?
						(kind === "legacy" ? "legacy" : "server") : unavailable ? "unavailable" : intent;
					s[method]++;
					if (method !== "delta") s.full++;
					if (method === "server") s.reason = 1;
					if (method === "legacy") s.reason = 2;
				}),
			failed: (kind: "delta" | "full" | "unknown" | "scope", final: boolean) =>
				this.update(target, s => {
					if (kind === "delta") { s.invalid++; s.reason = 3; }
					if (kind === "unknown") { s.unknown++; s.reason = 4; }
					if (kind === "scope") { s.scope++; s.reason = 6; }
					if (kind === "full") { s.badFull++; s.reason = 5; }
					if (final) s.fullFailed++;
				}),
			// Receipt alone cannot confirm a pull: wait for durable Base and Pending clearance.
			complete: (idle = false) => this.update(target, s => {
				if (confirmed) return;
				confirmed = true;
				if (idle) method = "idle";
				if (method === "idle" || method === "local") s[method]++;
				else if (method === "delta") s.applied++;
				else s.fullApplied++;
				s.mode = order.indexOf(method) + 1;
				s.ms = Math.round(performance.now() - start);
			}),
		};
	}
}

export type RoundStats = ReturnType<SyncDiagnostics["round"]>;
