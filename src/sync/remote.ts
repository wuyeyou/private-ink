import type { RoundStats } from "./diagnostics";
// Snapshot Fetcher（spec §7.6/§11）：Head / 完整 Manifest / Blob / Commit unary RPC。
// - GetManifest 收到 gzip 压缩的 manifest_json，解压后重建 Merkle Tree 校验
//   root hash == 响应 root hash，不符拒绝本轮同步（spec §7.6）
// - int64 全程 bigint，禁止 Number() 转换

import { create } from "@bufbuild/protobuf";
import {
	DeleteMutationSchema,
	EntryKind,
	MutationSchema,
	PutMutationSchema,
	SyncSource,
	type DeletedFile,
	type FileVersionInfo,
	type SyncChange,
	type SyncHistoryRecord,
} from "../gen/proto/sync/sync.ext_pb";
import { isSnapshotChanged, type RemoteClient } from "../remote-connect";
import { transferUrl } from "../private-server";
import { httpGetBytes, httpPutBytes } from "./direct-transfer";
import { buildTree, type Entry } from "./merkle";
import { decodeManifestEntries, encodeEntries, PATH_MODE_ENCRYPTED } from "./path-codec";
import { KIND_DIR } from "./types";
import { MANIFEST_HEADER, manifestProof } from "./manifest-proof";
import type { Snapshot, PutMutation } from "./types";

// RemoteSnapshotConfig SnapshotRemote 只读客户端配置（鉴权头由 RemoteClient 内部拦截器注入）
interface RemoteSnapshotConfig {
	baseUrl: string;
	accessToken: string;
	vaultId: string;
}

// ManifestJson：GetManifest 解压后的 JSON 结构（字段可缺失，逐项校验后才使用）
interface ManifestJson {
	schema_version?: number;
	from?: string | null;
	proof?: string;
	vault_id?: string;
	revision?: string;
	root_hash?: string;
	entries?: Record<string, Entry>;
}

export interface RemoteHead {
	/** 该响应所属仓库（服务端回显请求的 vault_id）：换绑期间据此丢弃在途的旧仓库响应 */
	vaultId: string;
	revision: bigint;
	rootHash: string;
	unchanged: boolean;
	/** 服务端建议的同步轮询间隔（ms）；0 = 未下发，沿用本地默认 */
	syncIntervalMs: bigint;
	maxFileSizeBytes: bigint;
	/** 服务端建议的本地变更防抖窗口（ms）；0 = 客户端使用默认值 */
	localDebounceMs: bigint;
	/** 仓库是否端到端加密（true 时未解锁必须暂停同步） */
	encrypted: boolean;
	/** 密钥版本：与解锁时记录的不一致 = 口令已在别处变更，须重新解锁并重建本地基线 */
	keyVersion: bigint;
	/** 路径加密版本：0 = 仅内容加密，1 = 路径与文件名加密 */
	pathEncryptionVersion: number;
}

export interface RemoteManifest {
	revision: bigint;
	rootHash: string;
	vaultId: string;
	entries: Record<string, Entry>;
	/** 远端 enc_path 与本地确定性值不一致的明文路径（可强制 put 修复） */
	repairs: string[];
}

export class SnapshotRemote {
	constructor(
		private readonly client: RemoteClient,
		private readonly getConfig: () => RemoteSnapshotConfig,
		private readonly onHead?: (head: RemoteHead) => void,
	) {}

	private get vaultId(): bigint {
		return BigInt(this.getConfig().vaultId);
	}

	/** 空轮询（spec §10）：只读 Head */
	async getHead(): Promise<RemoteHead | null> {
		const cfg = this.getConfig();
		if (!cfg.accessToken || !cfg.vaultId) return null;
		const resp = await this.client.syncClient.getVaultHead({
			vaultId: this.vaultId,
			knownRevision: 0n,
			knownRootHash: "",
		});
		const head = {
			vaultId: String(resp.vaultId),
			revision: resp.revision,
			rootHash: resp.rootHash,
			unchanged: resp.unchanged,
			syncIntervalMs: resp.syncIntervalMs,
			maxFileSizeBytes: resp.maxFileSizeBytes,
			localDebounceMs: resp.localDebounceMs,
			encrypted: resp.encrypted,
			keyVersion: resp.keyVersion,
			pathEncryptionVersion: resp.pathEncryptionVersion,
		};
		this.onHead?.(head);
		return head;
	}

	/** 轮询：携带 known Head，未变时不请求 Manifest */
	async pollHead(knownRevision: bigint, knownRootHash: string): Promise<RemoteHead | null> {
		const cfg = this.getConfig();
		if (!cfg.accessToken || !cfg.vaultId) return null;
		const resp = await this.client.syncClient.getVaultHead({
			vaultId: this.vaultId,
			knownRevision,
			knownRootHash,
		});
		const head = {
			vaultId: String(resp.vaultId),
			revision: resp.revision,
			rootHash: resp.rootHash,
			unchanged: resp.unchanged,
			syncIntervalMs: resp.syncIntervalMs,
			maxFileSizeBytes: resp.maxFileSizeBytes,
			localDebounceMs: resp.localDebounceMs,
			encrypted: resp.encrypted,
			keyVersion: resp.keyVersion,
			pathEncryptionVersion: resp.pathEncryptionVersion,
		};
		this.onHead?.(head);
		return head;
	}

	/** Only retry reconstruction errors. Network and CAS failures belong to Session. */
	async getManifest(
		expectedRevision: bigint, expectedRootHash: string, pathMode: number,
		base?: Snapshot, checkActive?: () => void, stats?: RoundStats,
	): Promise<RemoteManifest> {
		const vaultId = this.vaultId;
		const eligible = base && base.vault_id === String(vaultId) && (base.path_mode ?? 0) === pathMode &&
			/^[1-9]\d{0,18}$/.test(base.base_revision) && BigInt(base.base_revision) < expectedRevision;
		let retry = false;
		let offer = eligible ? base.base_revision + "." + base.base_root_hash : "full";
		for (;;) {
			checkActive?.();
			if (vaultId !== this.vaultId) throw new Error("仓库绑定已变化");
			const resp = await this.client.syncClient.getManifest({
				vaultId, expectedRevision, expectedRootHash,
			}, { headers: { [MANIFEST_HEADER]: offer } });
			checkActive?.();
			stats?.bytes(resp.manifestJson.byteLength);
			if (resp.revision !== expectedRevision || resp.rootHash !== expectedRootHash || vaultId !== this.vaultId) {
				stats?.failed("scope", offer === "full");
				throw new Error("清单与请求的快照不一致");
			}
			let kind: "unknown" | "delta" | "full" = "unknown";
			try {
				const raw = await gunzip(resp.manifestJson);
				const parsed = JSON.parse(new TextDecoder().decode(raw)) as ManifestJson;
				if (parsed?.schema_version === 3 && typeof parsed.from === "string") kind = "delta";
				else if (parsed?.schema_version === 2 || (parsed?.schema_version === 3 && parsed.from === null)) kind = "full";
				if (kind !== "unknown") stats?.received(parsed.schema_version === 2 ? "legacy" : kind, offer !== "full", retry, !!base && !eligible);
				if (parsed.vault_id !== String(vaultId) || parsed.revision !== String(expectedRevision) ||
					parsed.root_hash !== expectedRootHash || !parsed.entries || typeof parsed.entries !== "object" ||
					Array.isArray(parsed.entries)) throw new Error("清单范围无效");
				let entries = parsed.entries;
				if (parsed.schema_version === 3) {
					if (parsed.from !== null) {
						if (!base || offer === "full" || parsed.from !== offer) throw new Error("清单基线不匹配");
						const clean = Object.create(null) as Record<string, Entry>;
						for (const [path, entry] of Object.entries(base.entries)) {
							const { local_mtime: _m, local_size: _s, out_of_scope: _o, ...wire } = entry;
							// Match JSON omission of undefined fields even before Base has been reloaded.
							for (const key of Object.keys(wire) as (keyof typeof wire)[]) {
								if (wire[key] === undefined) delete wire[key];
							}
							clean[path] = wire;
						}
						entries = Object.assign(await encodeEntries(clean, pathMode), entries);
					}
					const proof = await manifestProof(parsed.vault_id, parsed.revision, expectedRootHash, pathMode, entries);
					if (parsed.proof !== proof) throw new Error("清单完整性校验失败");
				} else if (parsed.schema_version !== 2 || parsed.from !== undefined || parsed.proof !== undefined) {
					throw new Error("清单格式不支持");
				}
				if (await buildTree(entries, pathMode === PATH_MODE_ENCRYPTED).rootHash !== expectedRootHash)
					throw new Error("清单根摘要不匹配");
				// Feed the planner and repair list in identical order on both paths.
				const ordered = Object.create(null) as Record<string, Entry>;
				for (const path of Object.keys(entries).sort()) ordered[path] = entries[path];
				const decoded = await decodeManifestEntries(ordered, pathMode);
				return { revision: expectedRevision, rootHash: expectedRootHash, vaultId: parsed.vault_id, ...decoded };
			} catch (error) {
				stats?.failed(kind, offer === "full");
				if (offer === "full") throw error;
				retry = true;
				offer = "full";
			}
		}
	}

	/** 批量确认 Blob 存在性 */
	async hasBlobs(hashes: string[]): Promise<Set<string>> {
		if (hashes.length === 0) return new Set();
		const resp = await this.client.syncClient.hasBlobs({ vaultId: this.vaultId, hashes });
		return new Set(resp.existing);
	}

	/** 预上传 Blob（同 hash 幂等）：服务端签发短时效直传地址，字节直接送达远端存储，
	 * 不经应用服务端中转；地址签发失败或存储侧拒绝即本轮失败，由既有重试语义恢复。 */
	async putBlob(hash: string, content: Uint8Array): Promise<void> {
		const prep = await this.client.syncClient.prepareBlobUpload({
			vaultId: this.vaultId,
			hash,
			size: BigInt(content.length),
		});
		if (prep.existing) return; // 服务端已有同 hash 内容，无需上传
		await httpPutBytes(transferUrl(prep.url, this.getConfig().baseUrl), content);
	}

	/** 下载 Blob：服务端鉴权后签发短时效直传地址，字节由本端直接取回，不经应用服务端中转。
	 * 须携带 expected Head，服务端校验引用集（12012 = GC 竞态可恢复）；
	 * historyFileId 非空 = 读该 file_id 的历史版本（免 expected Head 校验）。 */
	async getBlob(
		hash: string,
		expectedRevision: bigint,
		expectedRootHash: string,
		historyFileId = "",
	): Promise<Uint8Array> {
		const resp = await this.client.syncClient.getBlobURL({
			vaultId: this.vaultId,
			hash,
			expectedRevision,
			expectedRootHash,
			historyFileId,
		});
		// size 只是移动端回退判定的体积提示（Number 精度足够），不影响内容校验
		return await httpGetBytes(transferUrl(resp.url, this.getConfig().baseUrl), Number(resp.size));
	}

	/** 查询文件历史版本（created_at 倒序 keyset 分页；供历史查看 UI） */
	async listFileVersions(
		fileId: string,
		pageSize = 50,
		pageToken = "",
	): Promise<{ versions: FileVersionInfo[]; nextPageToken: string; hasMore: boolean }> {
		const resp = await this.client.syncClient.listFileVersions({
			vaultId: this.vaultId,
			fileId,
			pageSize: BigInt(pageSize),
			pageToken,
		});
		return { versions: resp.versions, nextPageToken: resp.nextPageToken, hasMore: resp.hasMore };
	}

	/** 查询已删除的文件（删除时间倒序 keyset 分页；供「已删除的文件」UI） */
	async listDeletedFiles(
		pageSize = 50,
		pageToken = "",
	): Promise<{ files: DeletedFile[]; nextPageToken: string; hasMore: boolean }> {
		const resp = await this.client.syncClient.listDeletedFiles({
			vaultId: this.vaultId,
			pageSize: BigInt(pageSize),
			pageToken,
		});
		return { files: resp.files, nextPageToken: resp.nextPageToken, hasMore: resp.hasMore };
	}

	/** 查询同步历史（提交时间倒序 keyset 分页；供「同步历史」UI） */
	async listSyncHistory(
		pageSize = 50,
		pageToken = "",
	): Promise<{ records: SyncHistoryRecord[]; nextPageToken: string; hasMore: boolean }> {
		const resp = await this.client.syncClient.listSyncHistory({
			vaultId: this.vaultId,
			pageSize: BigInt(pageSize),
			pageToken,
		});
		return { records: resp.records, nextPageToken: resp.nextPageToken, hasMore: resp.hasMore };
	}

	/** 查询某次同步的变更明细（提交时间倒序 keyset 分页；供「同步历史」UI） */
	async listSyncChanges(
		syncId: bigint,
		pageSize = 500,
		pageToken = "",
	): Promise<{ changes: SyncChange[]; nextPageToken: string; hasMore: boolean }> {
		const resp = await this.client.syncClient.listSyncChanges({
			vaultId: this.vaultId,
			syncId,
			pageSize: BigInt(pageSize),
			pageToken,
		});
		return { changes: resp.changes, nextPageToken: resp.nextPageToken, hasMore: resp.hasMore };
	}

	/**
	 * CAS 提交（spec §11.3）。12015 → 返回 null（调用方从新 Head 重试）；
	 * 12016（file/dir 冲突）→ 抛出供 session 标记 blocked；12017 → 抛出（预上传遗漏，防御）；
	 * 12023（file_id 身份冲突）→ 抛出供 session 特判（退避重对账 + hint 抑制）。
	 */
	async commitSnapshot(args: {
		expectedRevision: bigint;
		expectedRootHash: string;
		targetRootHash: string;
		puts: PutMutation[];
		deletes: { path: string; enc_path: string }[];
		message: string;
		messageEncrypted: boolean;
		source: SyncSource;
	}): Promise<{ revision: bigint; rootHash: string; changed: boolean } | null> {
		try {
			const resp = await this.client.syncClient.commitSnapshot({
				vaultId: this.vaultId,
				expectedRevision: args.expectedRevision,
				expectedRootHash: args.expectedRootHash,
				targetRootHash: args.targetRootHash,
				message: args.message,
				messageEncrypted: args.messageEncrypted,
				source: args.source,
				mutations: [
					...args.puts.map((p) =>
						create(MutationSchema, {
							op: {
								case: "put",
								value: create(PutMutationSchema, {
									path: p.path,
									contentHash: p.content_hash,
									size: BigInt(p.size),
									fileId: p.file_id,
									kind: p.kind === KIND_DIR ? EntryKind.DIR : EntryKind.FILE,
									encPath: p.enc_path ?? "",
								}),
							},
						}),
					),
					...args.deletes.map((p) =>
						create(MutationSchema, {
							op: {
								case: "delete",
								value: create(DeleteMutationSchema, { path: p.path, encPath: p.enc_path }),
							},
						}),
					),
				],
			});
			return { revision: resp.revision, rootHash: resp.rootHash, changed: resp.changed };
		} catch (err) {
			if (isSnapshotChanged(err)) return null;
			throw err;
		}
	}
}

/** 当前运行环境缺少同步所需的 Web API（如老系统 WebView 没有 DecompressionStream）。
 * 属于确定性环境限制，不是异常：调用方直接暂停同步。 */
export class UnsupportedEnvironmentError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UnsupportedEnvironmentError";
	}
}

/** gzip 解压（DecompressionStream，桌面 Chromium / 移动端 WKWebView ≥ Safari 16.4） */
async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
	if (typeof DecompressionStream !== "function") {
		throw new UnsupportedEnvironmentError("当前环境不支持 gzip 解压（DecompressionStream）");
	}
	// 注意：bytes 可能是 protobuf 解码的 subarray 视图，必须传视图本身（Blob 取视图内容），
	// 传 bytes.buffer 会把帧头/trailer 等垃圾字节混入 gzip 流导致解压失败。
	// TS6 泛型 cast：运行时始终是真实 ArrayBuffer（同 content-hash.ts 注释）
	const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"));
	const buf = await new Response(stream).arrayBuffer();
	return new Uint8Array(buf);
}
