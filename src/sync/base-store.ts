// Base Snapshot Store（spec §6.4）：sync-base.json，schema_version 2。
// - 位置不变：插件自身目录（.obsidian/plugins/<id>/），经 vault.adapter 读写
// - device_id/schema_version/vault_id 三重校验；不匹配或损坏 → 安全 Bootstrap，
//   绝不把空 Base 当成「远端全部删除」（spec §6.4）
// - 增量保存可沿用未涉及文件的已验证缓存，其余文件核对实际落盘 mtime/size（远端下载文件
//   写盘后的 mtime 是下载时间，不能沿用旧值，否则下一轮快路径误判脏）
// - 原子写：临时文件 + rename，防半写损坏

import { App, normalizePath, Plugin } from "obsidian";

import { debugLog } from "../debug-log";
import { remoteHash, vaultKeys } from "../crypto/vault-key-store";
import type { Entry, Snapshot } from "./types";

export type BaseLoadResult = "ok" | "no-base" | "corrupt";

export type ObservedFiles = Map<string, { hash: string; mtime: number; size: number }>;

export interface BaseSaveOptions {
	/** 仅普通增量轮次可证明没有参与本轮读写的路径。 */
	untouched?: (path: string) => boolean;
	observed?: ObservedFiles;
	dirty?: ReadonlySet<string>;
	onMismatch?: (path: string) => void;
	/**
	 * 本轮**没有**校验过磁盘内容的路径（被选择性同步排除、被阻塞等）。
	 * 它们的 content_hash 来自远端/旧基线而非实测，绝不能记 local_*——否则下一轮快路径
	 * 会拿这份 stat 冒充「磁盘与 Base 一致」，把此期间的本地改动永久漏掉。
	 */
	unverified?: (path: string) => boolean;
	/**
	 * 上传竞态暂缓的路径：本轮无法确认磁盘内容与远端一致。
	 * 不记 local_*（否则下一轮快路径会漏掉用户改动），也不标 out_of_scope
	 * （否则解除暂缓后本地修改会被 Bootstrap 判成冲突副本，而不是正常上传）。
	 */
	deferred?: (path: string) => boolean;
	/**
	 * 本轮**不在同步范围内**的路径（被选择性同步排除）：条目内容只是远端回声，
	 * 标记 out_of_scope 交给 planner 按 Bootstrap 裁决。
	 * 缺省（如卸载时的 flush）沿用条目上已有的标记，不把「不在范围内」这个事实丢掉。
	 */
	outOfScope?: (path: string) => boolean;
}

export class BaseStore {
	private readonly app: App;
	private readonly deviceId: string;
	private readonly baseFilePath: string;
	private base: Snapshot | null = null;
	private dirty = false;

	constructor(plugin: Plugin, deviceId: string) {
		this.app = plugin.app;
		this.deviceId = deviceId;
		this.baseFilePath = normalizePath(`${plugin.manifest.dir}/sync-base.json`);
	}

	getBase(): Snapshot | null {
		return this.base;
	}

	/** 换绑仓库时调用：旧 Base 对新仓库无效（且会触发「远端已删 → trash」批量删本地） */
	reset(): void {
		this.base = null;
		this.dirty = true;
	}

	/** 启动时加载；损坏/device/vault 不匹配返回 corrupt（触发安全 Bootstrap 与 force_audit） */
	async load(expectedVaultId: string): Promise<BaseLoadResult> {
		this.base = null;
		// 未绑定仓库：不读取旧文件（否则重启后会把上一个仓库的 Base 当作当前仓库的）
		if (!expectedVaultId) return "no-base";
		let raw: string;
		try {
			raw = await this.app.vault.adapter.read(this.baseFilePath);
		} catch {
			return "no-base"; // 文件不存在：首次绑定
		}
		let parsed: Snapshot;
		try {
			parsed = JSON.parse(raw) as Snapshot;
		} catch {
			return "corrupt";
		}
		if (
			parsed.schema_version !== 2 ||
			parsed.device_id !== this.deviceId ||
			typeof parsed.vault_id !== "string" ||
			typeof parsed.base_revision !== "string" ||
			typeof parsed.base_root_hash !== "string" ||
			!parsed.entries
		) {
			debugLog.warn("[pickpen] sync-base.json 结构异常或 device 不匹配，进入安全 Bootstrap");
			return "corrupt";
		}
		// 换绑后旧 Base 对新仓库无效：不校验会让旧路径在新仓库 Manifest 里缺失，
		// 触发「远端已删」误判。不匹配时按损坏处理，走安全 Bootstrap。
		if (parsed.vault_id !== expectedVaultId) {
			debugLog.warn(`[pickpen] sync-base.json 属于其他仓库（${parsed.vault_id}≠${expectedVaultId}），进入安全 Bootstrap`);
			try {
				await this.app.vault.adapter.remove(this.baseFilePath); // 自愈：下次启动不再命中
			} catch {
				// 文件不存在则无需移除
			}
			return "corrupt";
		}
		// 老基线（写它时还没有 out_of_scope 口径）一次性迁移：active 条目缺 local_* 说明
		// 写基线时本设备没校验过它的本地内容（被选择性同步排除，或当时被阻塞），content_hash
		// 只是远端回声。不补标记的话，升级后首次打开某个同步分类，本地旧内容仍会被当成
		// 「仅本地修改」传上去覆盖远端。标记随下一次 saveBase 归一（被阻塞的路径随之清掉）。
		if (!parsed.scope_marked) {
			for (const e of Object.values(parsed.entries)) {
				if (e.state === "active" && !e.local_mtime) e.out_of_scope = true;
			}
			parsed.scope_marked = true;
		}
		this.base = parsed;
		debugLog.info(`[pickpen] Base Snapshot 已加载（${Object.keys(parsed.entries).length} 条）`);
		return "ok";
	}

	get needsStatAudit(): boolean {
		return !!this.base && this.base.stats_verified !== true;
	}

	/**
	 * 仅更新 Head 口径（路径加密迁移专用）：保留 entries 与 local_* 快路径，绝不重写 stat。
	 * 迁移只改变路径/root 口径，内容与上次扫描时一致；若期间本地被改动，旧 local_mtime/size
	 * 仍然不等于磁盘值，下一轮完整审计会正常重算——不能用 saveBase 重新 stat，否则会把
	 * 「未校验的新 stat」写进基线，让下一次快路径漏掉改动。
	 */
	async updateHead(revision: string, rootHash: string, pathMode: number): Promise<void> {
		if (!this.base) return;
		this.base = {
			...this.base,
			base_revision: revision,
			base_root_hash: rootHash,
			path_mode: pathMode,
		};
		await this.atomicWrite(JSON.stringify(this.base));
		this.dirty = false;
	}

	/** 下载等自写事件也会推迟缓存。后续审计已读过对应文件时补齐，不重复读大附件。 */
	async cacheObserved(observed: ObservedFiles, dirty: ReadonlySet<string>): Promise<void> {
		const b = this.base;
		if (!b || b.key_epoch !== vaultKeys.getEpoch()) return;
		let entries: Snapshot["entries"] | undefined;
		for (const [path, stat] of observed) {
			const e = b.entries[path];
			if (!e || e.out_of_scope || e.state !== "active" || dirty.has(path) ||
				e.content_hash !== stat.hash || e.size !== String(stat.size) ||
				(e.local_mtime === String(stat.mtime) && e.local_size === e.size)) continue;
			entries ??= { ...b.entries };
			entries[path] = { ...e, local_mtime: String(stat.mtime), local_size: e.size };
		}
		if (!entries) return;
		const snapshot = { ...b, entries };
		await this.atomicWrite(JSON.stringify(snapshot));
		this.base = snapshot;
	}

	async saveBase(snapshot: Snapshot, opts: BaseSaveOptions = {}): Promise<void> {
		// 把「写这份基线时用的内容密钥代次」一并落盘：它是判断内容寻址口径是否变化的唯一可靠依据，
		// 只放在内存里的话，转换中途失败/关闭 Obsidian 后重开就会误判成「没有工作可做」
		snapshot = { ...snapshot, key_epoch: vaultKeys.getEpoch(), scope_marked: true, stats_verified: true };
		const entries: Record<string, Entry> = {};
		for (const [path, e] of Object.entries(snapshot.entries)) {
			const { local_mtime: _m, local_size: _s, out_of_scope: _o, ...rest } = e;
			if (opts.outOfScope ? opts.outOfScope(path) : e.out_of_scope) {
				entries[path] = { ...rest, out_of_scope: true };
				continue;
			}
			if (e.state !== "active") {
				entries[path] = rest;
				continue;
			}
			if (opts.deferred?.(path)) {
				// 竞态暂缓：只保留远端内容与身份，不写 local_*，也不标 out_of_scope
				entries[path] = rest;
				continue;
			}
			if (opts.unverified?.(path)) {
				// 未校验的 active 条目（本地阻塞/远端超限未下载等）不能落成“已达成的基线”：
				// 否则下一轮会把「本地没有文件」误判成用户删除，恢复原上限时删掉远端唯一副本。
				// 用 out_of_scope 让 planner 按 Bootstrap 裁决（本地缺失 → 下载；远端超限 → 保持远端）。
				entries[path] = { ...rest, out_of_scope: true };
				continue;
			}
			if (opts.dirty?.has(path)) {
				entries[path] = rest;
				continue;
			}
			// 只沿用旧证明，不把当前未经核验的 stat 配给旧哈希。外部漏报仍由完整审计发现。
			const prev = this.base?.entries[path];
			const observed = opts.observed?.get(path);
			if (!observed && opts.untouched?.(path) && !this.needsStatAudit &&
				this.base?.key_epoch === snapshot.key_epoch && this.base?.device_id === snapshot.device_id &&
				this.base?.vault_id === snapshot.vault_id && this.base?.path_mode === snapshot.path_mode &&
				prev?.state === "active" && !prev.out_of_scope && prev.file_id && prev.file_id === e.file_id &&
				prev.content_hash && prev.content_hash === e.content_hash && prev.size === e.size &&
				prev.local_mtime && prev.local_size === e.size) {
				entries[path] = { ...rest, local_mtime: prev.local_mtime, local_size: prev.local_size };
				continue;
			}
			let stat: { mtime: number; size: number } | null = null;
			try {
				stat = await this.app.vault.adapter.stat(path);
			} catch {
				// 视为不存在
			}
			entries[path] = rest;
			if (!stat || !e.content_hash || opts.dirty?.has(path)) continue;
			// 不能把提交后的新 stat 贴到旧内容上。未变化的文件沿用原证明，其余只缓存读前
			// stat 与实测内容一致的结果。读失败仍保留远端基线，下次审计必须重算。
			const mtime = String(stat.mtime), size = String(stat.size);
			if (e.size !== size) {
				opts.onMismatch?.(path);
				continue;
			}
			// 同时间戳、同长度的覆盖无法由 stat 区分，保留提交后的内容复验。
			const ambiguous = prev?.local_mtime === mtime && prev.local_size === size && prev.content_hash !== e.content_hash;
			const verified = observed ? !ambiguous && observed.hash === e.content_hash && observed.mtime === stat.mtime &&
				observed.size === stat.size : !this.needsStatAudit && prev?.content_hash === e.content_hash &&
				prev.local_mtime === mtime && prev.local_size === size && this.base?.key_epoch === snapshot.key_epoch;
			if (!verified) {
				try {
					const bytes = await this.app.vault.adapter.readBinary(path);
					if (bytes.byteLength !== stat.size || await remoteHash(bytes) !== e.content_hash) {
						opts.onMismatch?.(path);
						continue;
					}
				} catch {
					continue;
				}
			}
			if (!opts.dirty?.has(path)) entries[path] = { ...rest, local_mtime: mtime, local_size: size };
		}
		const payload = JSON.stringify({ ...snapshot, entries });
		await this.atomicWrite(payload);
		this.base = { ...snapshot, entries };
		this.dirty = false;
	}

	/** 原子写：临时文件 → rename（目标已存在时先移除，窗口内崩溃最多退化为 no-base，安全） */
	private async atomicWrite(payload: string): Promise<void> {
		const tmpPath = `${this.baseFilePath}.tmp`;
		await this.app.vault.adapter.write(tmpPath, payload);
		try {
			await this.app.vault.adapter.rename(tmpPath, this.baseFilePath);
		} catch {
			try {
				await this.app.vault.adapter.remove(this.baseFilePath);
			} catch {
				// 目标不存在则无需移除
			}
			await this.app.vault.adapter.rename(tmpPath, this.baseFilePath);
		}
	}

	/** 立即落盘（卸载/换绑时调用）。换绑后 base 为空：删除旧文件，避免下次启动被当成当前仓库的基线 */
	async flush(): Promise<void> {
		if (!this.dirty) return;
		if (!this.base) {
			try {
				await this.app.vault.adapter.remove(this.baseFilePath);
			} catch {
				// 文件不存在则无需移除
			}
			this.dirty = false;
			return;
		}
		await this.saveBase(this.base);
	}
}
