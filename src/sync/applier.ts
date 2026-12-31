// 本地应用（spec §9.1 步骤 8/12/13）：临时下载、逐文件安全写入、trash、冲突副本。
// - 「逐文件安全写入」：写插件私有临时文件 → 校验 hash → 替换目标；不承诺跨文件原子
// - 覆盖前比对 Session 开始记录的目标 hash：期间被用户再次修改的文件不覆盖/不删除，
//   重新标记 dirty 由下一轮 planner 处理（spec §9.1 步骤 12）
// - 冲突副本必须**先于** actions 取材：副本源与原路径的 write 动作是同一个文件，
//   顺序颠倒会读到已被远端内容覆盖的源（配置副本因此退化为注定 12021 的 GetBlob）
// - 批量应用分批（25 文件或 50ms）checkpoint pending 并让出事件循环（§10.1）

import { App, normalizePath, Platform } from "obsidian";

import { isTooBig } from "../excludes";
import { openForLocal, remoteHash } from "../crypto/vault-key-store";
import { debugLog } from "../debug-log";
import { fsErrnoOf, isBusyPathError, isMissingPathError, withPathContext, writeErrnoOf } from "./fs-errors";
import { ProgressTracker, type ProgressCallback } from "./progress";
import { beginTransfer, endTransfer } from "./transfer-journal";
import { sha256Hex } from "./content-hash";
import type { SnapshotRemote } from "./remote";
import type { ApplyAction, ConflictCopy, DownloadItem } from "./types";
import {
	CONTENT_BUDGET,
	createYieldControl,
	newUUID,
	mapConcurrent,
	UNKNOWN_SIZE_BYTES,
	type YieldControl,
} from "./utils";
import { ensureParentDirs, writeLocalFile, writeLocalFileWithRetry } from "./vault-io";

/** 单个文件被系统拒绝写入（权限/只读/占用），已隔离但本轮无法落地。 */
export interface ApplyBusyFailure {
	path: string;
	errno: string;
}

/**
 * 本轮有文件因系统拒绝写入而未能落地：其他动作已经执行完，失败动作保留在 pending 中。
 * message 只含 errno，不采集用户路径。
 */
export class ApplyBlockedError extends Error {
	readonly errnos: string[];
	readonly paths: string[];

	constructor(failures: ApplyBusyFailure[]) {
		const errnos = [...new Set(failures.map((f) => f.errno || "UNKNOWN"))];
		super(`本地文件暂时无法写入（${errnos.join("/")}）`);
		this.name = "ApplyBlockedError";
		this.errnos = errnos;
		this.paths = [...new Set(failures.map((f) => f.path))];
	}
}

const DOWNLOAD_CONCURRENCY = { desktop: 4, mobile: 2 } as const;
const APPLY_BATCH = 25;

export class Applier {
	constructor(
		private readonly app: App,
		private readonly remote: SnapshotRemote,
		/** 插件目录：大文件传输痕迹落在这里（与临时区同源） */
		private readonly pluginDir: string,
		private readonly checkActive?: () => void,
	) {}

	// Android 上新建文件偶尔会成功返回却只写入前缀。只在私有临时区
	// 创建明文，核对后再发布到空路径，避免下一轮把短写当作用户编辑。
	private async createVerified(path: string, content: Uint8Array): Promise<void> {
		const adapter = this.app.vault.adapter;
		const stage = normalizePath(`${this.pluginDir}/tmp/create-${newUUID()}.tmp`);
		await ensureParentDirs(this.app, path);
		let published = false;
		try {
			await writeLocalFileWithRetry(this.app, stage, content);
			const actual = new Uint8Array(await adapter.readBinary(stage));
			if (actual.length !== content.length) throw new Error("临时文件写入长度不符，已停止应用");
			for (let i = 0; i < actual.length; i++) {
				if (actual[i] !== content[i]) throw new Error("临时文件写入内容不符，已停止应用");
			}
			if (await adapter.exists(path)) throw new Error("写入期间目标已出现，已停止应用");
			this.checkActive?.();
			await adapter.rename(stage, path);
			published = true;
		} finally {
			if (!published) {
				try { await adapter.remove(stage); } catch { /* 后续 cleanupTemp 继续清理 */ }
			}
		}
	}

	/** 磁盘上是否存在（覆盖 vault 索引之外的路径；exists 抛错按不存在处理） */
	private async existsOnDisk(path: string): Promise<boolean> {
		try {
			return await this.app.vault.adapter.exists(path);
		} catch {
			return false;
		}
	}

	/**
	 * 删除 vault 索引之外的路径（配置目录里的文件）：优先系统回收站，平台不支持时直接移除。
	 * 这类文件的内容可由版本历史恢复，移动端退化为 remove 是可接受的。
	 */
	private async trashUnindexed(path: string): Promise<void> {
		const adapter = this.app.vault.adapter;
		if (typeof adapter.trashSystem === "function") {
			try {
				if (await adapter.trashSystem(path)) return;
			} catch (err) {
				// 源文件已不存在：删除意图已达成
				if (isMissingPathError(err)) return;
				// 系统回收站不可用/被占用：落到 remove 再试
			}
		}
		try {
			await adapter.remove(path);
		} catch (err) {
			// remove 才发现不存在，同样是幂等成功
			if (!isMissingPathError(err)) throw err;
		}
	}

	/**
	 * 下载需要的 Remote Blob（最大值由服务器决定）。返回 hash → 内容。
	 * 指定 tmpDir 时逐项写入插件私有临时区并返回空 Map（内容用完即释放，不整轮驻留内存）：
	 * 「下载 + 校验 + 写临时区」是同一个被追踪单元，计数到齐即临时区就绪。
	 * 移动端串行（DOWNLOAD_CONCURRENCY.mobile=2）。
	 */
	async fetchBlobs(
		downloads: DownloadItem[],
		expectedRevision: bigint,
		expectedRootHash: string,
		isMobile: boolean,
		yieldCtl?: YieldControl,
		onProgress?: ProgressCallback,
		tmpDir?: string,
	): Promise<Map<string, Uint8Array>> {
		const out = new Map<string, Uint8Array>();
		const yc = yieldCtl ?? createYieldControl();
		const concurrency = DOWNLOAD_CONCURRENCY[isMobile ? "mobile" : "desktop"];
		// 去重 hash（同一内容多路径只下载一次）
		const byHash = new Map<string, DownloadItem>();
		for (const d of downloads) byHash.set(d.content_hash, d);
		const tracker = new ProgressTracker(byHash.size, onProgress);
		// 内容体积按在途字节限流：大文件独占通道，不与其他下载叠加内存
		await mapConcurrent(
			[...byHash.values()],
			concurrency,
			async (d) => {
				await yc.tick(100, 50);
				await tracker.track(d.path, async () => {
					// 大文件先留痕：进程若在此被系统杀掉（闪退/OOM），下次启动能指出中断位置
					await beginTransfer(this.app, this.pluginDir, {
						kind: "download",
						path: d.path,
						bytes: Number(d.size) || 0,
					});
					try {
						this.checkActive?.();
						const content = await this.remote.getBlob(
							d.content_hash,
							expectedRevision,
							expectedRootHash,
						);
						// 校验下载内容 hash（传输完整性）；content 可能是 protobuf subarray 视图，直接传视图本身。
						// 加密仓库下这里是密文，校验对象就是密文本身；解密统一放在写盘边界（loadWriteContent）。
						const actual = await sha256Hex(content);
						if (actual !== d.content_hash) {
							throw new Error(`下载内容校验失败：${d.path}`);
						}
						if (tmpDir) {
							await this.writeTemp(this.app, normalizePath(`${tmpDir}/${d.content_hash}`), content);
							return; // 已落盘：不再驻留内存
						}
						out.set(d.content_hash, content);
					} finally {
						await endTransfer(this.app, this.pluginDir);
					}
				});
			},
			{
				sizeOf: (d) => Number(d.size) || UNKNOWN_SIZE_BYTES,
				budgetBytes: CONTENT_BUDGET[isMobile ? "mobile" : "desktop"],
			},
		);
		return out;
	}

	/** 写插件私有临时文件（跨文件崩溃由 pending 恢复：temp 缺失 → 重新 GetBlob，§9.4） */
	async writeTemp(app: App, tmpPath: string, content: Uint8Array): Promise<void> {
		await writeLocalFile(app, tmpPath, content);
	}

	/**
	 * 应用本地动作（幂等可重复，spec §9.4）：
	 * - write：temp 存在且 hash 匹配 → 写目标；temp 缺失 → GetBlob 重新下载；
	 *   目标已存在且 hash == 目标 hash → 幂等跳过
	 * - trash：文件不存在 → 幂等成功；存在但已被用户改动 → 跳过并标脏
	 * - 冲突副本：源文件 hash 匹配 → 本地复制；否则 GetBlob 下载
	 * 返回被跳过（重新标脏）的路径。
	 */
	async applyPlan(args: {
		actions: ApplyAction[];
		conflicts: ConflictCopy[];
		expectedHashes: Map<string, string>;
		/** 计划时确认目标不存在的 write 路径：重放时若已出现，说明用户新建，不能覆盖 */
		expectedAbsent?: ReadonlySet<string>;
		expectedRevision: bigint;
		expectedRootHash: string;
		isMobile: boolean;
		/** 服务器单文件上限（明文字节口径）：write 目标超过即拒绝落下（pending 重放的兜底） */
		maxFileSizeBytes?: number;
		yieldControl?: YieldControl;
		onSkipped?: (path: string) => void;
		onProgress?: ProgressCallback;
	}): Promise<string[]> {
		const { actions, conflicts, expectedHashes, expectedRevision, expectedRootHash } = args;
		const yc = args.yieldControl ?? createYieldControl();
		const skipped = new Set<string>();
		// 只记录本次实际写入或已核实幂等的文件。重放时动作可能被平台过滤，
		// 不能仅凭目标路径存在就认为它已安全保存了源文件。
		const written = new Map<string, string>();
		/** 系统拒绝写入的 write/mkdir：其他动作照常执行，最后统一抛 ApplyBlockedError */
		const busyFailures: ApplyBusyFailure[] = [];
		// 冲突副本取材失败（配置路径）时不得覆盖的原路径：见下方 conflicts 循环
		const protectedPaths = new Set<string>();
		let batchCount = 0;
		const tracker = new ProgressTracker(actions.length + conflicts.length, args.onProgress);

		const maybeYield = async (): Promise<void> => {
			batchCount++;
			if (batchCount >= APPLY_BATCH) {
				batchCount = 0;
				await yc.tick(1, 50);
			} else {
				await yc.tick(100, 50);
			}
		};

		// 冲突副本：优先从本地源复制（内容即源文件 hash），源失效再走远端下载。
		// **必须早于 actions 循环**：配置冲突的原路径同时有一条「写回远端内容」的 write 动作，
		// 先跑 actions 会把源文件覆盖掉，此后 hash 必然对不上；配置副本又只落本地、从不上传
		// （local_only），其 hash 不在服务端引用集内 → 退化成一次注定 12021 的 GetBlob
		// （整轮失败且副本丢失、本地配置改动被静默丢弃，线上实测缺陷）。
		for (const cc of conflicts) {
			this.checkActive?.();
			const finishProgress = tracker.start(cc.path);
			let processed = true;
			try {
				await maybeYield();
				// 存在性判定一并覆盖索引之外的路径（配置目录里的冲突副本没有 TFile）
				if (
					this.app.vault.getFileByPath(cc.path) !== null ||
					(await this.existsOnDisk(cc.path))
				) {
					const disk = await this.app.vault.adapter.readBinary(cc.path);
					if ((await remoteHash(disk)) === cc.content_hash) continue; // 幂等
				}
				// 本地明文优先（内容即 cc.content_hash），源已失效再走远端下载（可能是密文）
				let content: Uint8Array | null = null;
				try {
					const src = await this.app.vault.adapter.readBinary(cc.source_path);
					if ((await remoteHash(src)) === cc.content_hash) {
						content = new Uint8Array(src);
					}
				} catch {
					// 源已消失 → 走 GetBlob
				}
				if (!content) {
					if (cc.local_only) {
						// 配置副本从不上传，GetBlob 只会换回 12021。取不到本地内容就保住原路径
						// （本轮不覆盖）并标脏等下轮，绝不静默丢用户的配置改动
						protectedPaths.add(cc.source_path);
						skipped.add(cc.source_path);
						continue;
					}
					const blob = await this.remote.getBlob(cc.content_hash, expectedRevision, expectedRootHash);
					content = await openForLocal(blob);
				}
				if (Platform.isAndroidApp) await this.createVerified(cc.path, content);
				else await writeLocalFile(this.app, cc.path, content);

			} catch (err) {
				processed = false;
				throw err;
			} finally {
				finishProgress(processed);
			}
		}

		for (const action of actions) {
			this.checkActive?.();
			const finishProgress = tracker.start(action.path);
			let processed = true;
			try {
				await maybeYield();
				if (action.kind === "mkdir") {
					// 幂等创建目录（先逐级建父目录）；权限/占用错误隔离，不拖垮同轮其他文件
					try {
						await ensureParentDirs(this.app, action.path);
						if (!(await this.app.vault.adapter.exists(action.path))) {
							await this.app.vault.adapter.mkdir(action.path);
						}
					} catch (err) {
						if (isBusyPathError(err)) {
							busyFailures.push({ path: action.path, errno: fsErrnoOf(err) || "UNKNOWN" });
							processed = false;
							continue;
						}
						// 仅本地日志：方便从用户调试日志定位具体路径，不上报、不进错误消息
						debugLog.warn(
							`[pickpen] 创建目录 ${action.path} 失败（${writeErrnoOf(err) || (err as Error)?.message || String(err)}）`,
						);
						throw err;
					}
					continue;
				}
				if (action.kind === "rmdir") {
					// 删除空目录；非空/失败 → 跳过（下一轮对账重试）。
					// Obsidian 1.13 的 adapter.rmdir(path, false) 对空目录也报 EISDIR（内部走 rm），
					// 须先确认目录为空再用 recursive 删除；非空说明期间有新内容，跳过
					if (!(await this.app.vault.adapter.exists(action.path))) continue; // 幂等成功
					try {
						const listing = await this.app.vault.adapter.list(action.path);
						if (listing.files.length === 0 && listing.folders.length === 0) {
							await this.app.vault.adapter.rmdir(action.path, true);
						} else {
							skipped.add(action.path);
						}
					} catch {
						skipped.add(action.path);
					}
					continue;
				}
				if (action.kind === "trash") {
					const target = action.require_written;
					if (target !== undefined) {
						const expected = action.expected_hash;
						if (
							!expected || expectedHashes.get(action.path) !== expected ||
							!target || written.get(target) !== expected || skipped.has(target) ||
							busyFailures.some((failure) => failure.path === target) ||
							normalizePath(target).normalize().toLowerCase() === normalizePath(action.path).normalize().toLowerCase()
						) {
							skipped.add(action.path);
							continue;
						}
						// 写入返回成功后仍可能被修改、删除或未真正落盘，删除源之前重新读盘。
						let verified = false;
						try {
							verified = await remoteHash(await this.app.vault.adapter.readBinary(target)) === expected;
						} catch {
							// 目标不可读时也保留源文件，两个路径都需要重新对账。
						}
						if (!verified) {
							skipped.add(target);
							skipped.add(action.path);
							continue;
						}
					}
					// 配置目录等 vault 索引之外的路径没有 TFile：不能把「索引里没有」当成
					// 「文件不存在」，否则远端删除被静默跳过，下一轮又按新增把本地文件传回去
					const file = this.app.vault.getFileByPath(action.path);
					if (target === undefined && !file && !(await this.existsOnDisk(action.path))) continue; // 幂等成功
					// 用户在此期间改动过文件（hash 与 Session 开始时记录不符）→ 不删
					if (expectedHashes.has(action.path)) {
						try {
							const content = await this.app.vault.adapter.readBinary(action.path);
							// 本地文件是明文，比较对象是远端寻址哈希：加密仓库须按密文口径重算
							const hash = await remoteHash(content);
							if (hash !== expectedHashes.get(action.path)) {
								skipped.add(action.path);
								continue;
							}
						} catch (err) {
							if (isMissingPathError(err)) continue; // 真不存在：幂等成功
							if (target !== undefined) {
								skipped.add(action.path);
								continue;
							}
							// 权限/占用不是「已删除」：本轮失败并保留 pending，避免误落 tombstone 后
							// 下一轮把远端删除复活
							throw withPathContext(err, action.path);
						}
					}
					// 读盘期间宿主可能已将同一 TFile 移到其他路径。
					if (target !== undefined && (!file || file.path !== action.path)) {
						skipped.add(action.path);
						continue;
					}
					try {
						if (target !== undefined && file) {
							// 系统回收站不可用时，宿主可能正常返回却未移走源文件。归并只用可恢复的库内回收站。
							await this.app.vault.trash(file, false);
							if (await this.app.vault.adapter.exists(action.path)) {
								throw new Error("归并后旧路径仍存在，已保留待重试");
							}
						} else if (file) {
							// 走宿主的删除流程（尊重用户的「系统回收站 / 本地 .trash」偏好）
							await this.app.fileManager.trashFile(file);
						} else {
							await this.trashUnindexed(action.path);
						}
					} catch (err) {
						// 源文件已被用户/其他设备删除（Obsidian trashLocal 内部 rename 才会发现）：
						// 删除意图已达成，幂等成功；其他错误照常上抛
						if (isMissingPathError(err)) continue;
						throw err;
					}
					continue;
				}

				// 旧版本或损坏的 pending 可能含未知动作，不能把它当成 write。
				if (action.kind !== "write") {
					skipped.add(action.path);
					continue;
				}
				written.delete(action.path);
				// write：远端内容超过服务器单文件上限（下调上限后的存量文件）→ 不下载不落地。
				// 正常轮次由 planner 提前拦下；这里是 pending 重放的兜底（重放不经对账）
				if (
					args.maxFileSizeBytes !== undefined &&
					isTooBig(Number(action.size || "0"), args.maxFileSizeBytes)
				) {
					skipped.add(action.path);
					continue;
				}
				if (protectedPaths.has(action.path)) {
					// 该路径的配置冲突副本没能就地取材（见上方 conflicts 循环）：本轮不得写回远端内容
					// 覆盖本地，标脏等下轮重新对账
					skipped.add(action.path);
					continue;
				}
				const content = await this.loadWriteContent(action, expectedRevision, expectedRootHash);
				if (!content) {
					skipped.add(action.path);
					continue;
				}
				// 目标已存在且已是目标内容 → 幂等跳过；存在性判定一并覆盖索引之外的路径
				const indexed = this.app.vault.getFileByPath(action.path) !== null;
				const existing = indexed || (await this.existsOnDisk(action.path));
				if (existing) {
					const disk = await this.app.vault.adapter.readBinary(action.path);
					const diskHash = await remoteHash(disk); // 明文 → 远端寻址哈希（与 action.content_hash 同口径）
					if (diskHash === action.content_hash) {
						written.set(action.path, diskHash);
						continue;
					}
					// 目标存在但内容不同：Session 开始后用户改过 → 不覆盖，重新标脏
					if (expectedHashes.has(action.path) && diskHash !== expectedHashes.get(action.path)) {
						skipped.add(action.path);
						continue;
					}
					// 计划时目标不存在、现在出现：用户在重放窗口内新建，不能覆盖
					if (args.expectedAbsent?.has(action.path)) {
						skipped.add(action.path);
						continue;
					}
				} else if (expectedHashes.has(action.path)) {
					// 计划时目标存在、现在消失：用户在重放窗口内删除，不能重建
					skipped.add(action.path);
					continue;
				}
				try {
					if (Platform.isAndroidApp && !existing) await this.createVerified(action.path, content);
					else await writeLocalFileWithRetry(this.app, action.path, content);
					written.set(action.path, action.content_hash);
				} catch (err) {
					if (isBusyPathError(err)) {
						// 该文件被系统拒绝写入：记下来继续后面的动作，本轮结束时统一抛出；
						// pending 保留，下一轮重放该文件
						busyFailures.push({ path: action.path, errno: fsErrnoOf(err) || "UNKNOWN" });
						processed = false;
						continue;
					}
					// 仅本地日志：方便从用户调试日志定位具体路径，不上报、不进错误消息
					debugLog.warn(
						`[pickpen] 写入 ${action.path} 失败（${writeErrnoOf(err) || (err as Error)?.message || String(err)}）`,
					);
					throw err;
				}

			} catch (err) {
				processed = false;
				throw err;
			} finally {
				finishProgress(processed);
			}
		}

		if (args.onSkipped) {
			for (const p of skipped) args.onSkipped(p);
		}
		if (busyFailures.length > 0) throw new ApplyBlockedError(busyFailures);
		return [...skipped];
	}

	/**
	 * write 动作取内容：temp 文件（hash 校验）→ 失败则 GetBlob 重新下载（§9.4）。
	 * 这里是写盘边界：临时区与远端拿到的都是远端字节（加密仓库即密文），
	 * 校验通过后统一解密成本地明文再返回——解密失败会抛出（内容损坏/密钥不符，
	 * 绝不能把密文当明文写进 vault）。
	 */
	private async loadWriteContent(
		action: ApplyAction,
		expectedRevision: bigint,
		expectedRootHash: string,
	): Promise<Uint8Array | null> {
		// 读临时文件失败只降级为「重新下载」；解密失败必须向上抛，不能被吞成静默跳过
		if (action.temp_path) {
			let raw: ArrayBuffer | null = null;
			try {
				raw = await this.app.vault.adapter.readBinary(normalizePath(action.temp_path));
			} catch {
				raw = null; // temp 缺失/损坏 → 重新下载
			}
			if (raw && (await sha256Hex(raw)) === action.content_hash) {
				return await openForLocal(new Uint8Array(raw));
			}
		}
		let blob: Uint8Array | null = null;
		try {
			blob = await this.remote.getBlob(action.content_hash, expectedRevision, expectedRootHash);
		} catch {
			blob = null; // 下载失败：跳过（下一轮重试）
		}
		if (blob && (await sha256Hex(blob)) === action.content_hash) {
			return await openForLocal(blob);
		}
		return null;
	}

	/** 清理临时区（spec §9.1 步骤 14） */
	async cleanupTemp(tmpDir: string): Promise<void> {
		const adapter = this.app.vault.adapter;
		if (!(await adapter.exists(tmpDir))) return;
		try {
			const files = await adapter.list(tmpDir);
			for (const f of files.files) {
				try {
					await adapter.remove(f);
				} catch {
					// 尽力而为
				}
			}
			for (const d of files.folders) {
				try {
					await adapter.rmdir(d, true);
				} catch {
					// 尽力而为
				}
			}
		} catch {
			// 尽力而为
		}
	}
}
