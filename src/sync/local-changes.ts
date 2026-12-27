// 每个未同步的基线路径最多一条证据。永远不据此执行文件操作或恢复删除权限。
import type { App } from "obsidian";
import { sha256Hex } from "./content-hash";
import { remoteHash, vaultKeys } from "../crypto/vault-key-store";
import { isExternalPath, nfcPath } from "./path";
import type { Snapshot } from "./types";

const MAX_AGE = 30 * 86400000;
interface Change {
	from: string;
	to: string;
	id: string;
	before: string;
	base: string;
	at: number;
	broken: boolean;
	stamp?: string;
	hash?: string;
}

function anchor(b: Snapshot): string {
	return JSON.stringify([b.base_revision, b.base_root_hash, b.key_epoch ?? "", b.path_mode ?? 0]);
}

function valid(path: string): boolean {
	return typeof path === "string" && nfcPath(path) === path && !isExternalPath(path);
}

export class LocalChanges {
	private records = new Map<string, Change>();
	private timers = new Map<string, number>();
	private writing: Promise<void> = Promise.resolve();
	private generation = 0;
	private stopped = false;

	constructor(private app: App, private file: string, private profile: () => string, private current: () => Snapshot | null) {}

	private scope(b: Snapshot): string {
		return JSON.stringify([this.profile(), b.device_id, b.vault_id]);
	}

	async load(): Promise<string[]> {
		const b = this.current();
		if (!b || this.stopped) return [];
		try {
			const adapter = this.app.vault.adapter;
			if (!await adapter.exists(this.file)) return [];
			const { payload, checksum } = JSON.parse(await adapter.read(this.file)) as { payload: string; checksum: string };
			if (typeof payload !== "string" || await sha256Hex(new TextEncoder().encode(payload)) !== checksum) return [];
			const data = JSON.parse(payload) as { scope: string; rows: Change[] };
			if (this.stopped || b !== this.current() || data.scope !== this.scope(b) || !Array.isArray(data.rows)) return [];
			const rows = new Map<string, Change>();
			for (const c of data.rows) {
				if (!c || !valid(c.from) || !valid(c.to) || typeof c.broken !== "boolean" ||
					!Number.isFinite(c.at) || rows.has(c.from)) return [];
				rows.set(c.from, c);
			}
			this.records = rows;
			return [...rows.keys()];
		} catch {
			return [];
		}
	}

	private save(): void {
		if (this.stopped) return;
		const generation = ++this.generation;
		const b = this.current();
		const scope = b && this.scope(b);
		// 串行合并突发事件。直接替换辅助文件，中断产生的半写无校验值，不能恢复旧证明。
		this.writing = this.writing.then(async () => {
			if (generation !== this.generation) return;
			const adapter = this.app.vault.adapter;
			try {
				if (!scope || !this.records.size) {
					if (await adapter.exists(this.file)) await adapter.remove(this.file);
					return;
				}
				const payload = JSON.stringify({ scope, rows: [...this.records.values()] });
				const checksum = await sha256Hex(new TextEncoder().encode(payload));
				if (generation === this.generation) await adapter.write(this.file, JSON.stringify({ payload, checksum }));
			} catch {
				try { await adapter.remove(this.file); } catch { /* 存储不可用 */ }
			}
		});
	}

	wait(): Promise<void> {
		return this.writing;
	}

	clear(dispose = false): void {
		for (const timer of this.timers.values()) window.clearTimeout(timer);
		this.timers.clear();
		if (!dispose) this.records.clear();
		this.stopped = dispose;
		if (!dispose) this.save();
	}

	private stamp(path: string): string | undefined {
		const stat = this.app.vault.getFileByPath?.(path)?.stat;
		return stat && stat.size <= 4 * 1024 * 1024 && stat.mtime > 0 && stat.ctime > 0 ?
			JSON.stringify([stat.size, stat.mtime, stat.ctime]) : undefined;
	}

	observe(path: string, action: "modify" | "break" | "move", target = path): void {
		if (this.stopped || !valid(path) || !valid(target)) return;
		const b = this.current();
		if (!b) return;
		const prior = b.entries[path] ? undefined : [...this.records.values()].find(c => c.to === path && c.from !== path);
		const from = prior?.from ?? path;
		const entry = b.entries[from];
		if (!entry?.file_id || !entry.content_hash || entry.state !== "active" || entry.out_of_scope) return;
		const old = this.records.get(from);
		const broken = action === "break" || !!old?.broken || (!!old && old.to !== path) ||
			(action === "move" && !!b.entries[target]);
		const c: Change = { from, to: target, id: entry.file_id, before: entry.content_hash,
			base: anchor(b), at: Date.now(), broken };
		window.clearTimeout(this.timers.get(from));
		this.timers.delete(from);
		this.records.set(from, c);
		// 先撤销内存中的旧证明并排队落盘，连续事件只需保留一次待复验标记。
		if (!old || old.hash || old.broken !== broken || old.to !== target || old.base !== c.base) this.save();
		if (broken || !/\.md$/i.test(target) || !/\.md$/i.test(from)) return;
		const stamp = this.stamp(target);
		if (!stamp) return;
		this.timers.set(from, window.setTimeout(() => {
			this.timers.delete(from);
			void this.capture(c, stamp);
		}, 150));
	}

	private async capture(c: Change, stamp: string): Promise<void> {
		try {
			const b = this.current();
			if (!b || c.base !== anchor(b) || vaultKeys.isLocked() || (b.key_epoch ?? "") !== vaultKeys.getEpoch() ||
				this.stamp(c.to) !== stamp) return;
			const hash = await remoteHash(await this.app.vault.adapter.readBinary(c.to));
			if (this.stopped || this.records.get(c.from) !== c || this.stamp(c.to) !== stamp || b !== this.current()) return;
			this.records.set(c.from, { ...c, hash, stamp });
			this.save();
		} catch { /* 未完成取证仅强制重扫 */ }
	}

	prepare(dirty: Set<string>, renamed: Map<string, string>, suppress: boolean) {
		const b = this.current();
		const replaced = new Set<string>();
		const edits = new Map<string, string>();
		const moves = new Map<string, string>();
		const possibleMoves = new Map<string, string>();
		if (b) for (const c of this.records.values()) {
			dirty.add(c.from);
			dirty.add(c.to);
			const e = b.entries[c.from];
			if (!e || !e.file_id || e.file_id !== c.id || e.content_hash !== c.before || e.out_of_scope) continue;
			if (c.from !== c.to) possibleMoves.set(c.from, c.to);
			if (c.broken) {
				replaced.add(c.from);
				continue;
			}
			const age = Date.now() - c.at;
			if (age < 0 || age > MAX_AGE || !c.hash || !c.stamp || c.base !== anchor(b) ||
				(b.key_epoch ?? "") !== vaultKeys.getEpoch() || this.stamp(c.to) !== c.stamp) continue;
			if (c.to === c.from) edits.set(c.from, c.hash);
			else if (!suppress && c.hash === c.before && !b.entries[c.to] &&
				!this.app.vault.getAbstractFileByPath(c.from) && !renamed.has(c.to)) {
				renamed.set(c.to, c.from);
				moves.set(c.to, c.hash);
			}
		}
		return { replaced, edits, moves, possibleMoves };
	}

	acknowledge(next: Set<string>, blocked: readonly string[]): void {
		const b = this.current();
		if (!b) return;
		let changed = false;
		for (const [path, c] of this.records) {
			if (next.has(path) || next.has(c.to) || blocked.includes(path) || blocked.includes(c.to)) continue;
			const e = b.entries[path];
			// 同字节重建不改变 Merkle 根，直到旧身份消失之前保留否决。
			if (c.broken && e?.file_id === c.id && e.content_hash === c.before) continue;
			this.records.delete(path);
			window.clearTimeout(this.timers.get(path));
			this.timers.delete(path);
			changed = true;
		}
		if (changed) this.save();
	}
}
