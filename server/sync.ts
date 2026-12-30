import type { ManifestKind, ServerStats } from "./stats";
import { ManifestWindow } from "./manifest-window";
import { MANIFEST_HEADER, manifestProof } from "../src/sync/manifest-proof";
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { ServiceImpl } from "@connectrpc/connect";
import {
	EntryKind, FileVersionState, SyncChangeAction, type SyncService,
	type CommitSnapshotRequest, type GetBlobURLRequest, type VaultKeyParams,
} from "../src/gen/proto/sync/sync.ext_pb";
import { buildTree, emptyRootHashHex, SCHEMA_VERSION, type Entry } from "../src/sync/merkle";
import { nfcPath, isExternalPath } from "../src/sync/path";
import { BLOB_OVERHEAD_BYTES, E2EE_VERSION, KDF_ITERATIONS, KDF_PBKDF2 } from "../src/crypto/vault-crypto";
import { PATH_ENC_MAGIC, PATH_ENC_VERSION, PATH_ENC_HEADER_BYTES, PATH_PAD_BLOCK } from "../src/crypto/path-crypto";

const compress = promisify(gzip);

type Fail = (code: number, message: string) => never;
type Expected = { vaultId: bigint; expectedRevision: bigint; expectedRootHash: string };
type Entries = Record<string, Entry>;

// The manifest is mutable. History is append-only until explicit vault deletion.
// In particular a rename is two changes but one active file version.
const schema = `
	PRAGMA foreign_keys = ON;
	CREATE TABLE IF NOT EXISTS vaults (
		id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL,
		revision INTEGER NOT NULL DEFAULT 0, root TEXT NOT NULL,
		keyVersion INTEGER NOT NULL DEFAULT 0, params TEXT, pathMode INTEGER NOT NULL DEFAULT 0
	) STRICT;
	CREATE TABLE IF NOT EXISTS entries (
		vault INTEGER NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
		path TEXT NOT NULL, data TEXT NOT NULL,
		hash TEXT GENERATED ALWAYS AS (coalesce(json_extract(data,'$.content_hash'),'')) STORED,
		PRIMARY KEY(vault,path)
	) STRICT;
	CREATE INDEX IF NOT EXISTS entry_hash ON entries(vault,hash);
	CREATE TABLE IF NOT EXISTS commits (
		id INTEGER PRIMARY KEY AUTOINCREMENT, vault INTEGER NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
		revision INTEGER NOT NULL, createdAt INTEGER NOT NULL, source INTEGER NOT NULL,
		message TEXT NOT NULL, messageEncrypted INTEGER NOT NULL, fileCount INTEGER NOT NULL,
		UNIQUE(vault,revision)
	) STRICT;
	CREATE INDEX IF NOT EXISTS vault_history ON commits(vault,id);
	CREATE TABLE IF NOT EXISTS changes (
		id INTEGER PRIMARY KEY AUTOINCREMENT, syncId INTEGER NOT NULL REFERENCES commits(id) ON DELETE CASCADE,
		vault INTEGER NOT NULL, path TEXT NOT NULL, encPath TEXT NOT NULL, fileId TEXT NOT NULL,
		kind INTEGER NOT NULL, action INTEGER NOT NULL, hash TEXT NOT NULL, size INTEGER NOT NULL,
		moved INTEGER NOT NULL
	) STRICT;
	CREATE INDEX IF NOT EXISTS commit_changes ON changes(syncId,id);
	CREATE INDEX IF NOT EXISTS versions ON changes(vault,fileId,id);
	CREATE INDEX IF NOT EXISTS deleted ON changes(vault,action,id);
	CREATE INDEX IF NOT EXISTS history_hash ON changes(vault,fileId,hash);
`;

function query(db: DatabaseSync, sql: string) {
	const stmt = db.prepare(sql);
	stmt.setReadBigInts(true);
	return stmt;
}

// Never await inside a transaction. Recheck the snapshot *after* WebCrypto yields.
function atomic<T>(db: DatabaseSync, write: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const reply = write();
		db.exec("COMMIT");
		return reply;
	} catch (err) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw err;
	}
}

function info(row: Record<string, unknown>) {
	return {
		vaultId: row.id as bigint, name: String(row.name), revision: row.revision as bigint,
		rootHash: String(row.root), encrypted: !!row.params, keyVersion: row.keyVersion as bigint,
		keyParams: row.params ? JSON.parse(row.params as string) as VaultKeyParams : undefined,
		pathEncryptionVersion: Number(row.pathMode), requiredE2eeVersion: row.pathMode ? 2 : row.params ? 1 : 0,
	};
}

export function requireVault(db: DatabaseSync, id: bigint, fail: Fail) {
	if (id <= 0n) fail(12001, "Invalid vault");
	const row = query(db, "SELECT * FROM vaults WHERE id=?").get(id);
	if (!row) return fail(12004, "Vault not found");
	return info(row);
}

function expected(db: DatabaseSync, req: Expected, fail: Fail) {
	const v = requireVault(db, req.vaultId, fail);
	if (v.revision !== req.expectedRevision || v.rootHash !== req.expectedRootHash) fail(12015, "Snapshot changed");
	return v;
}

export function requireReference(db: DatabaseSync, req: GetBlobURLRequest, fail: Fail) {
	const { vaultId, hash, historyFileId } = req;
	if (historyFileId) {
		requireVault(db, vaultId, fail);
		if (db.prepare("SELECT 1 FROM changes WHERE vault=? AND fileId=? AND hash=? AND hash<>''").get(vaultId, historyFileId, hash)) return;
	} else {
		expected(db, req, fail);
		if (db.prepare("SELECT 1 FROM entries WHERE vault=? AND hash=? AND hash<>''").get(vaultId, hash)) return;
	}
	fail(12021, "Blob not referenced");
}

function readEntries(db: DatabaseSync, id: bigint): Entries {
	const entries = Object.create(null) as Entries;
	for (const row of db.prepare("SELECT path,data FROM entries WHERE vault=?").iterate(id)) {
		entries[String(row.path)] = JSON.parse(String(row.data)) as Entry;
	}
	return entries;
}

function validateKey(p: VaultKeyParams | undefined, fail: Fail) {
	if (!p || p.version !== E2EE_VERSION || p.kdf !== KDF_PBKDF2 || p.kdfIterations !== KDF_ITERATIONS ||
		!/^[0-9a-f]{32}$/.test(p.kdfSalt) || !/^[0-9a-f]{24}$/.test(p.wrapNonce) || !/^[0-9a-f]{96}$/.test(p.wrappedKey)) {
		fail(12009, "Invalid vault key parameters");
	}
	return JSON.stringify(p);
}

function validatePath(path: string, encPath: string, encrypted: boolean, fail: Fail) {
	if (nfcPath(path) !== path || isExternalPath(path)) fail(12002, "Invalid path");
	if (!encrypted) {
		if (encPath) fail(12027, "Unexpected encrypted path");
		return;
	}
	const raw = Buffer.from(encPath, "base64url");
	const padded = raw.length - PATH_ENC_HEADER_BYTES - 16;
	if (!/^[\w-]{16}(\/[\w-]{16}){0,29}$/.test(path) || raw.toString("base64url") !== encPath ||
		raw[0] !== PATH_ENC_MAGIC || raw[1] !== PATH_ENC_VERSION ||
		padded <= 0 || padded > 544 || padded % PATH_PAD_BLOCK !== 0) {
		fail(12026, "Invalid encrypted path");
	}
}

async function verifyTree(entries: Entries, encryptedPaths: boolean, target: string, fail: Fail) {
	let root: string;
	try {
		root = await buildTree(entries, encryptedPaths).rootHash;
	} catch {
		return fail(12016, "Invalid file/directory tree");
	}
	if (root !== target) fail(12018, "Manifest root mismatch");
}

type Change = { path: string; entry: Entry; action: SyncChangeAction };
function applyMutations(req: CommitSnapshotRequest, entries: Entries, pathMode: number, fail: Fail) {
	const touched = new Set<string>();
	const changes: Change[] = [];
	for (const { op } of req.mutations) {
		if (!op.case) return fail(12020, "Missing mutation");
		const { path, encPath } = op.value;
		validatePath(path, encPath, !!pathMode, fail);
		if (touched.has(path)) fail(12020, "Duplicate path");
		touched.add(path);
		const old = entries[path];
		const encoded = encPath ? { enc_path: encPath } : {};
		if (op.case === "delete") {
			if (!old) return fail(12020, "Unknown delete");
			entries[path] = { state: "deleted", kind: old.kind, ...encoded };
			if (old.state === "active") changes.push({ path, entry: { ...old, ...encoded }, action: SyncChangeAction.DELETE });
			continue;
		}
		const { fileId, size, contentHash } = op.value;
		const kind = op.value.kind || EntryKind.FILE;
		if (!fileId || fileId.length > 128 || fileId.includes("\0")) fail(12020, "Invalid file identity");
		const entry: Entry = { state: "active", file_id: fileId, kind, ...encoded };
		if (kind === EntryKind.FILE) {
			if (!/^[0-9a-f]{64}$/.test(contentHash)) fail(12006, "Invalid content hash");
			if (size < 0n) fail(12007, "Invalid file size");
			entry.content_hash = contentHash;
			entry.size = String(size);
		} else if (kind !== EntryKind.DIR || contentHash || size !== 0n) {
			fail(12020, "Invalid directory");
		}
		entries[path] = entry;
		changes.push({ path, entry, action: old?.state === "active" ? SyncChangeAction.MODIFY : SyncChangeAction.ADD });
	}
	const owners = new Set<string>();
	for (const entry of Object.values(entries)) {
		if (!entry.file_id) continue;
		if (owners.has(entry.file_id)) fail(12023, "File identity already active");
		owners.add(entry.file_id);
	}
	return { touched, changes, owners };
}

export function syncService(db: DatabaseSync, blobSize: (hash: string) => bigint | undefined, fail: Fail, maxFileSizeBytes: bigint, stats?: ServerStats) {
	db.exec(schema);
	const vault = (id: bigint) => requireVault(db, id, fail);
	// Keep at most one serialized manifest in compression. No cache survives completion.
	const window = new ManifestWindow(stats);
	let pending: { kind: ManifestKind; offer: string; vaultId: bigint; revision: bigint; rootHash: string; bytes: Promise<Buffer> } | undefined;
	const entries = (id: bigint) => readEntries(db, id);
	const save = db.prepare("INSERT OR REPLACE INTO entries(vault,path,data) VALUES (?,?,?)");
	function uniqueName(raw: string, id = 0n) {
		const name = raw.trim().normalize("NFC");
		if (!name || name.length > 256 || /[\0\r\n]/.test(name)) fail(12003, "Invalid vault name");
		if (db.prepare("SELECT 1 FROM vaults WHERE name=? AND id<>?").get(name, id)) fail(12005, "Vault name exists");
		return name;
	}
	function changeKey(id: bigint, params: VaultKeyParams | undefined, rotate: boolean) {
		const v = vault(id);
		if (rotate && !v.encrypted) fail(12010, "Vault not encrypted");
		if (!rotate && v.encrypted) fail(12011, "Vault already encrypted");
		db.prepare("UPDATE vaults SET params=?,keyVersion=keyVersion+1 WHERE id=?").run(validateKey(params, fail), id);
		return { vault: vault(id) };
	}

	type Page = { vaultId: bigint; pageSize: bigint; pageToken: string };
	function page(req: Page, details: boolean, sql: string, ...params: SQLInputValue[]) {
		vault(req.vaultId);
		if (!/^\d{0,19}$/.test(req.pageToken) || BigInt(req.pageToken) > 0x7fffffffffffffffn) fail(12020, "Invalid page token");
		const size = req.pageSize > 0n ? Math.min(Number(req.pageSize), details ? 1000 : 200) : details ? 500 : 50;
		const cursor = req.pageToken ? BigInt(req.pageToken) : 0x7fffffffffffffffn;
		const rows = query(db, sql + " AND c.id < ? ORDER BY c.id DESC LIMIT ?").all(req.vaultId, ...params, cursor, size + 1);
		const hasMore = rows.length > size;
		if (hasMore) rows.pop();
		return { rows, paging: { hasMore, nextPageToken: hasMore ? String(rows[size - 1].id) : "" } };
	}

	const history = "SELECT c.*, h.createdAt, h.revision, h.message, h.messageEncrypted, h.source FROM changes c JOIN commits h ON h.id=c.syncId WHERE c.vault=?";
	type Row = Record<string, unknown>;
	const pathInfo = (r: Row) => ({
		fileId: String(r.fileId), path: String(r.path), encPath: String(r.encPath),
		pathEncrypted: !!r.encPath, size: r.size as bigint,
	});
	const commitInfo = (r: Row) => ({
		revision: r.revision as bigint, createdAt: r.createdAt as bigint, source: Number(r.source),
		message: String(r.message), messageEncrypted: !!r.messageEncrypted,
	});

	return {
		listVaults() {
			return { vaults: query(db, "SELECT * FROM vaults ORDER BY name").all().map(info), serverE2eeVersion: 2 };
		},
		async createVault(req) {
			const root = await emptyRootHashHex();
			if (req.pathEncrypted && !req.keyParams) fail(12009, "Path encryption requires a vault key");
			const params = req.keyParams ? validateKey(req.keyParams, fail) : null;
			// Random nonzero int64 also avoids reusing bindings after a fresh installation.
			const id = (randomBytes(8).readBigUInt64BE() >> 1n) || 1n;
			db.prepare("INSERT INTO vaults(id,name,root,keyVersion,params,pathMode) VALUES(?,?,?,?,?,?)")
				.run(id, uniqueName(req.name), root, params ? 1 : 0, params, Number(req.pathEncrypted));
			return { vault: vault(id) };
		},
		updateVault({ vaultId, newName }) {
			vault(vaultId);
			db.prepare("UPDATE vaults SET name=? WHERE id=?").run(uniqueName(newName, vaultId), vaultId);
			return { vault: vault(vaultId) };
		},
		deleteVault({ vaultId }) {
			const v = vault(vaultId);
			db.prepare("DELETE FROM vaults WHERE id=?").run(vaultId);
			return { vault: v };
		},
		enableVaultEncryption: req => changeKey(req.vaultId, req.keyParams, false),
		updateVaultKey: req => changeKey(req.vaultId, req.keyParams, true),
		async enableVaultPathEncryption(req) {
			const v = expected(db, req, fail);
			if (!v.encrypted || v.pathEncryptionVersion) fail(12027, "Cannot migrate paths");
			const before = entries(req.vaultId);
			const after = Object.create(null) as Entries;
			for (const { oldPath, fileId, newPath, encPath } of req.rekeys) {
				const old = before[oldPath];
				if (!old || (old.file_id ?? "") !== fileId || after[newPath]) fail(12028, "Invalid rekey");
				validatePath(newPath, encPath, true, fail);
				after[newPath] = { ...old, enc_path: encPath };
				delete before[oldPath];
			}
			if (Object.keys(before).length) fail(12028, "Incomplete rekey");
			await verifyTree(after, true, req.targetRootHash, () => fail(12028, "Invalid migration root"));
			return atomic(db, () => {
				if (expected(db, req, fail).keyVersion !== v.keyVersion) fail(12015, "Vault key changed");
				db.prepare("DELETE FROM entries WHERE vault=?").run(req.vaultId);
				for (const [path, entry] of Object.entries(after)) save.run(req.vaultId, path, JSON.stringify(entry));
				db.prepare("UPDATE vaults SET pathMode=1, root=?, revision=revision+1 WHERE id=?").run(req.targetRootHash, req.vaultId);
				return { vault: vault(req.vaultId) };
			});
		},
		getVaultHead(req) {
			const { vaultId, revision, rootHash, encrypted, keyVersion, pathEncryptionVersion } = vault(req.vaultId);
			stats?.add("heads");
			if (req.knownRevision === revision && req.knownRootHash === rootHash) stats?.add("unchanged");
			return { vaultId, revision, rootHash, encrypted, keyVersion, pathEncryptionVersion, maxFileSizeBytes,
				unchanged: req.knownRevision === revision && req.knownRootHash === rootHash };
		},
		async getManifest(req, ctx?: { requestHeader: Headers; responseHeader?: Headers }) {
			const offer = ctx?.requestHeader.get(MANIFEST_HEADER) ?? "";
			const { vaultId } = req;
			const { revision, rootHash, pathEncryptionVersion } = expected(db, req, fail);
			const reply = async (job: NonNullable<typeof pending>, shared = false) => {
				const manifestJson = await job.bytes;
				const delta = job.kind === "delta";
				ctx?.responseHeader?.set("x-ink-manifest-kind", delta ? "delta" : "full");
				if (shared) stats?.add("shared");
				stats?.add(job.kind);
				stats?.add(delta ? "deltaBytes" : "fullBytes", manifestJson.byteLength);
				return { revision, rootHash, manifestJson };
			};
			while (pending) {
				if (pending.offer === offer && pending.vaultId === vaultId && pending.revision === revision && pending.rootHash === rootHash) {
					return reply(pending, true);
				}
				await pending.bytes.catch(() => undefined);
				expected(db, req, fail); // A different snapshot may have committed while waiting.
			}
			// Capture the rows and Head in the same synchronous turn, before yielding to zlib.
			const started = performance.now();
			const all = entries(vaultId);
			const paths = window.paths(vaultId, revision, offer);
			const kind: ManifestKind = !offer ? "legacy" : offer === "full" ? "explicit" :
				typeof paths === "string" ? paths : paths.size >= Object.keys(all).length ? "all" :
				[...paths].every(p => Object.hasOwn(all, p)) ? "delta" : "missing";
			const partial = kind === "delta" && typeof paths !== "string";
			const bytes = (async () => {
				const scope = { vault_id: String(vaultId), revision: String(revision), root_hash: rootHash };
				if (!offer) return compress(JSON.stringify({ schema_version: SCHEMA_VERSION, ...scope, entries: all }));
				const proof = await manifestProof(scope.vault_id, scope.revision, rootHash, pathEncryptionVersion, all);
				return compress(JSON.stringify({
					schema_version: 3, ...scope, proof, from: partial ? offer : null,
					entries: partial ? Object.fromEntries([...paths].map(p => [p, all[p]])) : all,
				}));
			})();
			pending = { kind, offer, vaultId, revision, rootHash, bytes };
			try {
				const result = await reply(pending);
				stats?.add("builds");
				stats?.add("buildMs", Math.round(performance.now() - started));
				return result;
			} finally {
				pending = undefined;
			}
		},
		async commitSnapshot(req) {
			const { vaultId, targetRootHash, source, message, messageEncrypted } = req;
			const v = expected(db, req, fail);
			if (message.length > 2048 || (message && messageEncrypted !== v.encrypted)) fail(12020, "Invalid commit message");
			// A pull-only acknowledgement has nothing to apply. The checked Head is
			// authoritative here; no await separates its CAS check from this return.
			if (!req.mutations.length && targetRootHash === v.rootHash)
				return { revision: v.revision, rootHash: v.rootHash, changed: false };
			const next = entries(vaultId);
			const { touched, changes, owners } = applyMutations(req, next, v.pathEncryptionVersion, fail);
			await verifyTree(next, !!v.pathEncryptionVersion, targetRootHash, fail);
			const result = atomic(db, () => {
				const head = expected(db, req, fail);
				if (head.keyVersion !== v.keyVersion) fail(12015, "Vault key changed");
				for (const { entry, action } of changes) {
					if (action === SyncChangeAction.DELETE || !entry.content_hash) continue;
					const actual = blobSize(entry.content_hash);
					if (actual === undefined) return fail(12017, "Missing blob");
					if (BigInt(entry.size!) > maxFileSizeBytes) fail(12019, "Blob too large");
					if (actual !== BigInt(entry.size!) + (v.encrypted ? BigInt(BLOB_OVERHEAD_BYTES) : 0n)) fail(12007, "Blob size mismatch");
				}
				if (head.rootHash === targetRootHash) return { revision: head.revision, rootHash: head.rootHash, changed: false };
				const revision = head.revision + 1n;
				for (const path of touched) save.run(vaultId, path, JSON.stringify(next[path]));
				const { lastInsertRowid } = query(db, "INSERT INTO commits(vault,revision,createdAt,source,message,messageEncrypted,fileCount) VALUES(?,?,?,?,?,?,?)")
					.run(vaultId, revision, Date.now(), source, message, Number(messageEncrypted), changes.length);
				const append = db.prepare("INSERT INTO changes(syncId,vault,path,encPath,fileId,kind,action,hash,size,moved) VALUES(?,?,?,?,?,?,?,?,?,?)");
				for (const { path, entry, action } of changes) {
					const moved = action === SyncChangeAction.DELETE && owners.has(entry.file_id!);
					append.run(lastInsertRowid, vaultId, path, entry.enc_path ?? "", entry.file_id!, entry.kind!, action,
						entry.content_hash ?? "", BigInt(entry.size ?? "0"), Number(moved));
				}
				db.prepare("UPDATE vaults SET revision=?,root=? WHERE id=?").run(revision, targetRootHash, vaultId);
				return { revision, rootHash: targetRootHash, changed: true };
			});
			// Publish only after COMMIT. Repeated deletes may repair enc_path without a history row.
			if (result.changed) window.record({ vault: vaultId, revision: result.revision, priorRoot: v.rootHash, paths: touched });
			return result;
		},
		listFileVersions(req) {
			const { rows, paging } = page(req, false, history + " AND c.fileId=? AND c.moved=0", req.fileId);
			return { ...paging, versions: rows.map(r => ({
				...pathInfo(r), ...commitInfo(r), contentHash: String(r.hash),
				state: Number(r.action) === Number(SyncChangeAction.DELETE) ? FileVersionState.FILE_VERSION_DELETED : FileVersionState.FILE_VERSION_ACTIVE,
			})) };
		},
		listDeletedFiles(req) {
			const { rows, paging } = page(req, false, history + " AND c.action=? AND c.kind=? AND c.moved=0", SyncChangeAction.DELETE, EntryKind.FILE);
			return { ...paging, files: rows.map(r => ({ ...pathInfo(r), revision: r.revision as bigint, deletedAt: r.createdAt as bigint })) };
		},
		listSyncHistory(req) {
			const { rows, paging } = page(req, false, "SELECT * FROM commits c WHERE c.vault=?");
			return { ...paging, records: rows.map(r => ({ ...commitInfo(r), id: r.id as bigint, fileCount: Number(r.fileCount) })) };
		},
		listSyncChanges(req) {
			const { rows, paging } = page(req, true, "SELECT * FROM changes c WHERE c.vault=? AND c.syncId=?", req.syncId);
			return { ...paging, changes: rows.map(r => ({ ...pathInfo(r), kind: Number(r.kind), action: Number(r.action), contentHash: String(r.hash) })) };
		},
	} satisfies Partial<ServiceImpl<typeof SyncService>>;
}
