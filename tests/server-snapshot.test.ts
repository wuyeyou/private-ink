import { ServerStats } from "../server/stats";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { requireReference, syncService } from "../server/sync";
import {
	CommitSnapshotRequestSchema, CreateVaultRequestSchema, DeleteVaultRequestSchema,
	EnableVaultEncryptionRequestSchema, EnableVaultPathEncryptionRequestSchema,
	GetBlobURLRequestSchema, GetManifestRequestSchema, ListSyncHistoryRequestSchema,
	UpdateVaultRequestSchema, UpdateVaultKeyRequestSchema,
} from "../src/gen/proto/sync/sync.ext_pb";
import { buildTree, type Entry } from "../src/sync/merkle";
import { sha256Hex } from "../src/sync/content-hash";
import { PathCrypto } from "../src/crypto/path-crypto";
import { createVaultKey, sealBlob, wrapDekWithPassword } from "../src/crypto/vault-crypto";

let db: DatabaseSync;
let api: ReturnType<typeof syncService>;
let vaultId: bigint;
const blobs = new Map<string, bigint>();
const fail = (code: number, message: string): never => { throw new Error(code + ": " + message); };

beforeEach(async () => {
	db = new DatabaseSync(":memory:");
	api = syncService(db, hash => blobs.get(hash), fail, 1024n);
	vaultId = (await api.createVault(create(CreateVaultRequestSchema, { name: "test" }))).vault.vaultId;
});
afterEach(() => { db.close(); blobs.clear(); });

function head() {
	const vault = api.listVaults().vaults.find(v => v.vaultId === vaultId)!;
	return { vaultId, expectedRevision: vault.revision, expectedRootHash: vault.rootHash };
}

async function manifest(): Promise<Record<string, Entry>> {
	const reply = await api.getManifest(create(GetManifestRequestSchema, head()));
	return JSON.parse(gunzipSync(reply.manifestJson).toString()).entries;
}

const id = crypto.randomUUID();
const sample = new TextEncoder().encode("a");
async function put(path: string, data: Uint8Array = sample, size = data.length) {
	const contentHash = await sha256Hex(data);
	blobs.set(contentHash, BigInt(data.length));
	const entry: Entry = { state: "active", file_id: id, size: String(size), kind: 1, content_hash: contentHash };
	const targetRootHash = await buildTree({ ...await manifest(), [path]: entry }).rootHash;
	return create(CommitSnapshotRequestSchema, {
		...head(), targetRootHash, mutations: [
			{ op: { case: "put", value: { path, fileId: id, kind: 1, contentHash, size: BigInt(size) } } },
		],
	});
}

it("checks CAS again after async Merkle computation and rejects stale manifests and references", async () => {
	const prior = head();
	const requests = await Promise.all([put("1"), put("2")]);
	const outcomes = await Promise.allSettled(requests.map(r => api.commitSnapshot(r)));
	expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(1);
	expect(outcomes.find(o => o.status === "rejected")?.reason.message).toContain("12015");
	expect(head().expectedRevision).toBe(1n);
	await expect(api.getManifest(create(GetManifestRequestSchema, prior))).rejects.toThrow("12015");
	expect(() => requireReference(db, create(GetBlobURLRequestSchema, prior), fail)).toThrow("12015");
	const retry = requests.find(r => r.targetRootHash === head().expectedRootHash)!;
	await expect(api.commitSnapshot(retry)).rejects.toThrow("12015");
	const same = await api.commitSnapshot(create(CommitSnapshotRequestSchema, { ...head(), targetRootHash: retry.targetRootHash }));
	expect(same.changed).toBe(false);
	expect(api.listSyncHistory(create(ListSyncHistoryRequestSchema, { vaultId })).records).toHaveLength(1);
});

it("aborts the entire commit on a late SQLite error and accepts a retry", async () => {
	const req = await put("__proto__");
	db.exec("CREATE TRIGGER reject_history BEFORE INSERT ON changes BEGIN SELECT RAISE(ABORT, 'write failed'); END");
	await expect(api.commitSnapshot(req)).rejects.toThrow("write failed");
	expect(db.isTransaction).toBe(false);
	expect(head().expectedRevision).toBe(0n);
	expect(Object.keys(await manifest())).toEqual([]);
	expect(api.listSyncHistory(create(ListSyncHistoryRequestSchema, { vaultId })).records).toEqual([]);
	db.exec("DROP TRIGGER reject_history");
	expect((await api.commitSnapshot(req)).changed).toBe(true);
	expect(Object.keys(await manifest())).toEqual(["__proto__"]);
});

it("handles real SQLite SQLITE_FULL auto-rollback without advancing history or Head", async () => {
	const req = await put("test.md");
	db.exec("CREATE TABLE padding (value BLOB); CREATE TRIGGER fill BEFORE INSERT ON changes BEGIN INSERT INTO padding VALUES(zeroblob(1048576)); END");
	const count = db.prepare("PRAGMA page_count").get()!.page_count;
	db.exec("PRAGMA max_page_count=" + count);
	await expect(api.commitSnapshot(req)).rejects.toThrow(/database or disk is full/i);
	expect(db.isTransaction).toBe(false);
	expect(head().expectedRevision).toBe(0n);
	expect(Object.keys(await manifest())).toEqual([]);
	db.exec("PRAGMA max_page_count=10000; DROP TRIGGER fill");
	expect((await api.commitSnapshot(req)).changed).toBe(true);
});

it("validates blob existence, sizes, hashes, normalized paths, tree and file identities", async () => {
	const req = await put("a");
	blobs.clear();
	await expect(api.commitSnapshot(req)).rejects.toThrow("12017");
	await expect(api.commitSnapshot(await put("a", sample, 2))).rejects.toThrow("12007");
	await expect(api.commitSnapshot(await put("a", new Uint8Array(1025)))).rejects.toThrow("12019");
	await expect(api.commitSnapshot(await put("e\u0301"))).rejects.toThrow("12002");
	await expect(api.commitSnapshot({ ...req, targetRootHash: "0".repeat(64) })).rejects.toThrow("12018");
	await api.commitSnapshot(req);
	await expect(api.commitSnapshot(await put("b"))).rejects.toThrow("12023");
	const child = await put("b");
	const op = child.mutations[0].op;
	if (op.case !== "put") throw new Error("missing put");
	op.value.fileId = crypto.randomUUID();
	op.value.path = "a/b";
	await expect(api.commitSnapshot(child)).rejects.toThrow("12016");
	op.value.contentHash = "invalid";
	await expect(api.commitSnapshot(child)).rejects.toThrow("12006");
	expect(head().expectedRevision).toBe(1n);
});

it("keeps encrypted and prior plaintext history independent across path migration, rejecting partial rekeys", async () => {
	const path = "同步.md";
	await api.commitSnapshot(await put(path));
	const { params, dek } = await createVaultKey("migration test");
	const enable = create(EnableVaultEncryptionRequestSchema, { vaultId, keyParams: params });
	const v = api.enableVaultEncryption(enable).vault;
	expect(v.keyVersion).toBe(1n);
	expect(() => api.enableVaultEncryption(enable)).toThrow("12011");
	const { bytes } = await sealBlob(dek, sample);
	await expect(api.commitSnapshot(await put(path, bytes))).rejects.toThrow("12007");
	await api.commitSnapshot(await put(path, bytes, sample.length));
	const { key, encPath } = await (await PathCrypto.create(dek)).encode(path);
	const targetRootHash = await buildTree({ [key]: { ...await (await manifest())[path], enc_path: encPath } }, true).rootHash;
	const migration = create(EnableVaultPathEncryptionRequestSchema, { ...head(), targetRootHash });
	await expect(api.enableVaultPathEncryption(migration)).rejects.toThrow("12028");
	const full = create(EnableVaultPathEncryptionRequestSchema, { ...head(), targetRootHash,
		rekeys: [{ oldPath: path, newPath: key, encPath, fileId: id }] });
	expect((await api.enableVaultPathEncryption(full)).vault.pathEncryptionVersion).toBe(1);
	expect(Object.keys(await manifest())).toEqual([key]);
	const hash = await sha256Hex(sample);
	expect(() => requireReference(db, create(GetBlobURLRequestSchema, { ...head(), hash }), fail)).toThrow("12021");
	requireReference(db, create(GetBlobURLRequestSchema, { vaultId, hash, historyFileId: id }), fail);
});

it("isolates vault names and references and atomically drops only the selected vault's history", async () => {
	await api.commitSnapshot(await put("a"));
	const other = (await api.createVault(create(CreateVaultRequestSchema, { name: "other" }))).vault;
	expect(() => api.updateVault(create(UpdateVaultRequestSchema, { vaultId, newName: "other" }))).toThrow("12005");
	const hash = await sha256Hex(sample);
	expect(() => requireReference(db, create(GetBlobURLRequestSchema, { vaultId: other.vaultId, historyFileId: id, hash }), fail)).toThrow("12021");
	api.deleteVault(create(DeleteVaultRequestSchema, { vaultId }));
	expect(api.listVaults().vaults).toEqual([other]);
	expect(db.prepare("SELECT * FROM changes").all()).toEqual([]);
	expect(db.prepare("SELECT * FROM entries").all()).toEqual([]);
});

it("rejects commits in-flight during encryption enablement and enforces the exact plaintext limit", async () => {
	const { params, dek } = await createVaultKey("test vault");
	const plain = new Uint8Array(1024);
	const inFlight = api.commitSnapshot(await put("a", plain));
	api.enableVaultEncryption(create(EnableVaultEncryptionRequestSchema, { vaultId, keyParams: params }));
	await expect(inFlight).rejects.toThrow("12015");
	expect(Object.keys(await manifest())).toHaveLength(0);
	const { bytes } = await sealBlob(dek, plain);
	const request = await put("a", bytes, plain.length);
	await expect(api.commitSnapshot({ ...request, message: "plaintext message" })).rejects.toThrow("12020");
	expect((await api.commitSnapshot(request)).changed).toBe(true);
	expect((await manifest()).a.size).toBe("1024");
});

it("aborts migration if a concurrent password change occurs, then migrates tombstones and preserves old history", async () => {
	const { params, dek } = await createVaultKey("old password");
	const newParams = await wrapDekWithPassword(dek, "new password");
	api.enableVaultEncryption(create(EnableVaultEncryptionRequestSchema, { vaultId, keyParams: params }));
	const { bytes } = await sealBlob(dek, sample);
	await api.commitSnapshot(await put("old", bytes, sample.length));
	const tombstone: Entry = { kind: 1, state: "deleted" };
	await api.commitSnapshot(create(CommitSnapshotRequestSchema, {
		...head(), targetRootHash: await buildTree({ old: tombstone }).rootHash,
		mutations: [{ op: { case: "delete", value: { path: "old" } } }],
	}));
	const { key, encPath } = await (await PathCrypto.create(dek)).encode("old");
	const targetRootHash = await buildTree({ [key]: { ...tombstone, enc_path: encPath } }, true).rootHash;
	const req = create(EnableVaultPathEncryptionRequestSchema, { ...head(), targetRootHash,
		rekeys: [{ oldPath: "old", newPath: key, encPath }] });
	const inFlight = api.enableVaultPathEncryption(req);
	api.updateVaultKey(create(UpdateVaultKeyRequestSchema, { vaultId, keyParams: newParams }));
	await expect(inFlight).rejects.toThrow("12015");
	expect((await manifest()).old).toEqual(tombstone);
	expect((await api.enableVaultPathEncryption(req)).vault.pathEncryptionVersion).toBe(1);
	expect((await manifest())[key]).toEqual({ ...tombstone, enc_path: encPath });
	const hash = await sha256Hex(bytes);
	requireReference(db, create(GetBlobURLRequestSchema, { vaultId, hash, historyFileId: id }), fail);
});

it("checks empty acknowledgements without scanning entries, and still validates nonempty requests", async () => {
	const req = await put("a.md");
	await api.commitSnapshot(req);
	const same = create(CommitSnapshotRequestSchema, { ...head(), targetRootHash: head().expectedRootHash });
	await expect(api.commitSnapshot({ ...same, message: "x".repeat(2049) })).rejects.toThrow("12020");
	await expect(api.commitSnapshot({ ...same, expectedRevision: 0n })).rejects.toThrow("12015");
	await expect(api.commitSnapshot({ ...same, targetRootHash: "wrong" })).rejects.toThrow("12018");
	blobs.clear();
	await expect(api.commitSnapshot({ ...same, mutations: req.mutations })).rejects.toThrow("12017");
	db.exec("DROP TABLE entries"); // A full scan would fail here.
	expect(await api.commitSnapshot(same)).toMatchObject({ changed: false, revision: 1n });
});

it("shares only in-flight compression of the same vault and revision", async () => {
	const other = (await api.createVault(create(CreateVaultRequestSchema, { name: "other" }))).vault.vaultId;
	const request = create(GetManifestRequestSchema, head());
	const first = api.getManifest(request);
	const second = api.getManifest(request);
	const different = api.getManifest({ ...request, vaultId: other });
	const [a, b, c] = await Promise.all([first, second, different]);
	expect(a.manifestJson).toBe(b.manifestJson);
	expect(JSON.parse(gunzipSync(c.manifestJson).toString()).vault_id).toBe(String(other));
	expect((await api.getManifest(request)).manifestJson).not.toBe(a.manifestJson);
});

it("indexes encrypted tombstone repairs even without history rows and falls back after restart", async () => {
	const lines: string[] = [];
	const stats = new ServerStats(line => lines.push(line));
	api = syncService(db, () => undefined, fail, 1024n, stats);
	const cipher = await PathCrypto.create(new Uint8Array(32).fill(7));
	const fixed = await cipher.encode("doc.md");
	const stale = await cipher.encode("other.md");
	const old: Entry = { state: "deleted", kind: 1, enc_path: stale.encPath };
	const entries = { [fixed.key]: old, [stale.key]: old };
	const prior = await buildTree(entries, true).rootHash;
	const target = await buildTree({ ...entries, [fixed.key]: { ...old, enc_path: fixed.encPath } }, true).rootHash;
	db.prepare("UPDATE vaults SET root=?,revision=1,pathMode=1 WHERE id=?").run(prior, vaultId);
	for (const key of Object.keys(entries))
		db.prepare("INSERT INTO entries(vault,path,data) VALUES(?,?,?)").run(vaultId, key, JSON.stringify(old));
	await api.commitSnapshot(create(CommitSnapshotRequestSchema, {
		...head(), targetRootHash: target,
		mutations: [{ op: { case: "delete", value: { path: fixed.key, encPath: fixed.encPath } } }],
	}));
	expect(db.prepare("SELECT count(*) AS n FROM changes").get()!.n).toBe(0);
	const request = create(GetManifestRequestSchema, head());
	const offer = "1." + prior;
	const fetch = async (value?: string) => {
		const reply = await api.getManifest(request, value ? {
			requestHeader: new Headers({ "x-private-ink-manifest-v3": value }),
		} : undefined);
		return JSON.parse(gunzipSync(reply.manifestJson).toString());
	};
	const [delta, legacy, full, shared] = await Promise.all([fetch(offer), fetch(), fetch("full"), fetch(offer)]);
	expect(shared).toEqual(delta);
	expect(delta.from).toBe(offer);
	expect(delta.entries).toEqual({ [fixed.key]: { ...old, enc_path: fixed.encPath } });
	expect(full.proof).toBe(delta.proof);
	expect(legacy.schema_version).toBe(2);
	expect(legacy.entries).toEqual(full.entries);
	expect((await fetch("1." + target)).from).toBeNull();
	api = syncService(db, () => undefined, fail, 1024n, stats);
	expect(await fetch(offer)).toEqual(full);
	stats.flush();
	expect(JSON.parse(lines[0])).toMatchObject({ legacy: 1, explicit: 1, shared: 1, delta: 2, cold: 1, mismatch: 1, builds: 5 });
	expect(lines[0]).not.toContain(prior);
	expect(lines[0]).not.toContain(fixed.encPath);
});

it("accounts shared manifest payloads per response and compression once across an interval boundary", async () => {
	const lines: string[] = [];
	const stats = new ServerStats(line => lines.push(line));
	api = syncService(db, () => undefined, fail, 1024n, stats);
	const req = create(GetManifestRequestSchema, head());
	const ctx = () => ({ requestHeader: new Headers(), responseHeader: new Headers() });
	const x = ctx(), y = ctx();
	const first = api.getManifest(req, x);
	const second = api.getManifest(req, y);
	stats.flush();
	const [a,b] = await Promise.all([first, second]);
	stats.flush();
	expect(x.responseHeader.get("x-ink-manifest-kind")).toBe("full");
	expect(y.responseHeader.get("x-ink-manifest-kind")).toBe("full");
	expect(a.manifestJson).toBe(b.manifestJson);
	expect(lines.map(line => JSON.parse(line)).reduce((n, row) => n + (row.legacy ?? 0), 0)).toBe(2);
	expect(JSON.parse(lines.at(-1)!)).toMatchObject({ builds: 1, shared: 1, fullBytes: a.manifestJson.byteLength * 2 });
	expect(lines.join("")).not.toContain(String(vaultId));
});
