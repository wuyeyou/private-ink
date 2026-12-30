// Fixed counters only. Never retain requests, paths, headers or exception text.
export type ManifestKind = "legacy" | "explicit" | "delta" | "cold" | "outside" | "gap" | "mismatch" | "missing" | "all";
type Metric = ManifestKind | "evicted" | "oversized" | "heads" | "unchanged" | "deltaBytes" | "fullBytes" |
	"builds" | "buildMs" | "shared" | "manifestErrors" | "uploadBytes" | "downloadBytes" | "transferErrors";

export class ServerStats {
	private counts: Partial<Record<Metric, number>> = {};
	private since = performance.now();

	constructor(private readonly emit: (line: string) => void = () => undefined) {}

	add(key: Metric, value = 1) {
		this.counts[key] = (this.counts[key] ?? 0) + value;
	}

	flush() {
		const now = performance.now();
		const counts = this.counts;
		const periodMs = Math.round(now - this.since);
		this.since = now;
		this.counts = {};
		if (!Object.keys(counts).length) return;
		try {
			this.emit(JSON.stringify({ event: "ink_stats_v1", periodMs, ...counts }));
		} catch { /* Journal failures must not affect requests or shutdown. */ }
	}
}
