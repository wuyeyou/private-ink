import type { ServerStats } from "./stats";

// A disposable index of committed writes, never a source of entry values.
// Missing revisions (including path migrations and process restarts) fail closed.
type Write = { vault: bigint; revision: bigint; priorRoot: string; paths: Set<string> };

export class ManifestWindow {
	constructor(private readonly stats?: ServerStats) {}

	private writes: Write[] = [];
	private count = 0;

	record(write: Write) {
		this.writes.push(write);
		this.count += write.paths.size;
		if (write.paths.size > 4096) this.stats?.add("oversized");
		while (this.count > 4096 || this.writes.length > 256) {
			this.count -= this.writes.shift()!.paths.size;
			this.stats?.add("evicted");
		}
	}

	paths(vault: bigint, revision: bigint, from: string) {
		const match = /^([1-9]\d{0,18})\.([a-f0-9]{64})$/.exec(from);
		if (!match) return "mismatch";
		let cursor = BigInt(match[1]);
		const paths = new Set<string>();
		for (const w of this.writes) {
			if (w.vault !== vault || w.revision <= cursor) continue;
			if (w.revision !== cursor + 1n) return paths.size ? "gap" : "outside";
			if (!paths.size && match[2] !== w.priorRoot) return "mismatch";
			for (const path of w.paths) paths.add(path);
			cursor++;
		}
		if (cursor === revision && paths.size) return paths;
		return paths.size ? "gap" : "cold";
	}
}
