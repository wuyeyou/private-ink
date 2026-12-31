import { gunzipSync, gzipSync } from "node:zlib";
import { SyncState } from "../src/sync-state";
import { deriveStatus } from "../src/settings";
import { syncResultMessage } from "../src/sync-result";
import { ribbonBadgeState } from "../src/ribbon-indicator";
// Real gRPC-Web and authorized byte transfers. No real vault or remote host is used.
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import * as timing from "../src/sync/utils";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ServerStats } from "../server/stats";
import { start } from "../server/index";
import { createVaultKey, BLOB_OVERHEAD_BYTES, wrapDekWithPassword, WrongPasswordError } from "../src/crypto/vault-crypto";
import { openForLocal, vaultKeys } from "../src/crypto/vault-key-store";
import { pickDeletedVersion } from "../src/deleted-files-view";
import { decodeCommitMessage } from "../src/sync/commit-message";
import { sha256Hex } from "../src/sync/content-hash";
import { createRemoteVault, fetchVaultsAndCapability, updateRemoteVaultKey, enableRemoteVaultEncryption, enableRemoteVaultPathEncryption } from "../src/vault-manager";
import { isConflictCopyPath } from "../src/excludes";
import { errorCode } from "../src/remote-connect";
import { SyncSource } from "../src/gen/proto/sync/sync.ext_pb";
import { decodeStoredPath, PATH_MODE_ENCRYPTED, treeRoot } from "../src/sync/path-codec";
import { mount, pair, pluginDir } from "./private-fixture";
import { resetPlatform, setPlatform, setRequestUrlHandler } from "./obsidian-stub";

let root: string;
let host: Awaited<ReturnType<typeof start>>;
let counters: ServerStats;
let summary: string;

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "private-ink-e2e-"));
	summary = "";
	counters = new ServerStats(line => { summary = line; });
	host = await start(join(root, "server"), 0, undefined, counters);
	// In desktop mode bridge only the missing Obsidian requestUrl API.
	setRequestUrlHandler(async ({ url, method, headers, body }) => {
		expect(new URL(url).origin).toBe(new URL(host.url).origin);
		const response = await fetch(url, { method, headers, body });
		return { status: response.status, arrayBuffer: await response.arrayBuffer() };
	});
});

afterEach(async () => {
	resetPlatform();
	setRequestUrlHandler(null);
	vi.restoreAllMocks();
	vaultKeys.reset();
	await host?.close();
	rmSync(root, { recursive: true, force: true });
});

async function devices(password?: string) {
	const desktop = await pair(host.url, host.key, "桌面");
	const phone = await pair(host.url, host.key, "手机");
	const key = password ? await createVaultKey(password) : undefined;
	const vault = await createRemoteVault(desktop.client, "test", key?.params, !!key);
	const { vaults, serverE2eeVersion } = await fetchVaultsAndCapability(phone.client);
	expect(serverE2eeVersion).toBeGreaterThanOrEqual(2);
	expect(vaults).toEqual([vault]);
	vaultKeys.configure(null, desktop.settings.deviceId);
	vaultKeys.syncRemote(vault);
	if (password) {
		expect(vault).toMatchObject({ encrypted: true, pathEncryptionVersion: 1, requiredE2eeVersion: 2 });
		vaultKeys.setParams(vault.vaultId, vault.keyParams);
		await vaultKeys.unlock(password);
	}
	const a = await mount(root, desktop, vault.vaultId);
	const b = await mount(root, phone, vault.vaultId);
	return { a, b, vault };
}

it("syncs Unicode paths, empty files and folders, binary data and permitted config; filters private files", async () => {
	const { a, b } = await devices();
	const note = "笔记/🍵 résumé #1 & 2.md";
	const pdf = randomBytes(2 * 1024 * 1024 + 1);
	a.settings.selective.excludedFolders = ["local"];
	a.settings.selective.config.communityPluginData = true;
	a.write(note, "中文\n");
	a.write("空.md", "");
	mkdirSync(a.abs("空目录"));
	a.write("图.png", new Uint8Array([0, 255, 128]));
	a.write("大.pdf", pdf);
	a.write("local/secret.md", "excluded");
	a.write(".obsidian/app.json", "{}");
	a.write(pluginDir + "/data.json", "private");
	await a.sync("initial");
	const initial = await a.manifest();
	expect(Object.keys(initial).sort()).toEqual([note, "笔记", "空.md", "空目录", "图.png", "大.pdf", ".obsidian/app.json"].sort());
	setPlatform({ isMobile: true, isDesktopApp: false });
	await b.sync();
	expect(b.read(note)).toBe("中文\n");
	expect(b.read("空.md")).toBe("");
	expect(statSync(b.abs("空目录")).isDirectory()).toBe(true);
	expect(readFileSync(b.abs("大.pdf")).equals(pdf)).toBe(true);
	expect(readFileSync(b.abs("图.png"))).toEqual(Buffer.from([0, 255, 128]));
	expect(b.read(".obsidian/app.json")).toBe("{}");
	resetPlatform();
	a.move(note, "整理/已移动.md");
	a.remove("空目录");
	a.remove("图.png");
	a.write("新增.md", "new");
	await a.sync("rename");
	await b.sync();
	expect(b.read("整理/已移动.md")).toBe("中文\n");
	expect(b.read("新增.md")).toBe("new");
	for (const path of [note, "空目录", "图.png"]) expect(existsSync(b.abs(path))).toBe(false);
	expect((await b.manifest())["整理/已移动.md"].file_id).toEqual(initial[note].file_id);
	expect((await b.remote.listDeletedFiles()).files.map(f => f.path)).toEqual(["图.png"]);
	const page = await b.remote.listSyncHistory(1);
	expect(page.hasMore).toBe(true);
	expect(page.records[0].message).toBe("rename");
	const next = await b.remote.listSyncHistory(1, page.nextPageToken);
	expect(next.records.map(r => r.message)).toEqual(["initial"]);
	const details = await b.remote.listSyncChanges(page.records[0].id);
	expect(details.changes.map(c => c.path)).toContain("新增.md");
});

it("merges offline edits via history and preserves both sides of a real conflict", async () => {
	const { a, b } = await devices();
	a.write("x.md", "first\nmiddle\nlast\n");
	await a.sync();
	await b.sync();
	a.write("x.md", "Alice\nmiddle\nlast\n");
	a.write("a.md", "a");
	b.write("x.md", "first\nmiddle\nBob\n");
	b.write("b.md", "b");
	await a.sync();
	await b.sync();
	await a.sync();
	for (const d of [a, b]) {
		expect(d.read("x.md")).toBe("Alice\nmiddle\nBob\n");
		expect(d.read("a.md") + d.read("b.md")).toBe("ab");
	}
	a.write("x.md", "Alice\nAAA\nBob\n");
	b.write("x.md", "Alice\nBBB\nBob\n");
	await a.sync();
	await b.sync();
	await a.sync();
	const copies = Object.keys(await b.manifest()).filter(isConflictCopyPath);
	expect(copies).toHaveLength(1);
	for (const d of [a, b]) {
		expect(d.read("x.md")).toBe("Alice\nAAA\nBob\n");
		expect(d.read(copies[0])).toBe("Alice\nBBB\nBob\n");
	}
});

it("preserves offline changes across a deletion and rename without reusing active identities", async () => {
	const { a, b } = await devices();
	a.write("deleted.md", "base");
	a.write("old.md", "before");
	await a.sync();
	await b.sync();
	const id = (await a.manifest())["old.md"].file_id!;
	a.remove("deleted.md");
	a.move("old.md", "new.md");
	b.write("deleted.md", "modified");
	b.write("old.md", "edited offline");
	await a.sync();
	await b.sync();
	await a.sync();
	for (const d of [a, b]) {
		expect(d.read("deleted.md")).toBe("modified");
		expect(d.read("new.md")).toBe("edited offline");
		expect(existsSync(d.abs("old.md"))).toBe(false);
		expect(d.warnings).toEqual([]);
	}
	const entries = await a.manifest();
	expect(entries["old.md"].state).toBe("deleted");
	expect(entries["new.md"]).toMatchObject({ state: "active", file_id: id });
	expect(entries["old.md"].file_id).not.toEqual(entries["new.md"].file_id);
});

it("restores old versions and deleted file contents by file identity, including after recreation", async () => {
	const { a, b } = await devices();
	a.write("x.md", "original");
	await a.sync();
	a.write("x.md", "second");
	await a.sync();
	const fileId = (await a.manifest())["x.md"].file_id!;
	const versions = await b.remote.listFileVersions(fileId, 1);
	expect(versions.hasMore).toBe(true);
	const first = (await b.remote.listFileVersions(fileId, 1, versions.nextPageToken)).versions[0];
	a.remove("x.md");
	await a.sync();
	await b.sync();
	const deletion = (await b.remote.listDeletedFiles()).files[0];
	expect(deletion.fileId).toBe(fileId);
	const all = (await b.remote.listFileVersions(fileId)).versions;
	const last = pickDeletedVersion(all, deletion.revision, deletion.deletedAt)!;
	b.write("x.md", await b.remote.getBlob(last.contentHash, 0n, "", fileId));
	await b.sync();
	await a.sync();
	expect(a.read("x.md")).toBe("second");
	a.write("x.md", await a.remote.getBlob(first.contentHash, 0n, "", fileId));
	await a.sync();
	await b.sync();
	expect(b.read("x.md")).toBe("original");
	expect(await a.remote.getBlob(first.contentHash, 0n, "", crypto.randomUUID()).catch(errorCode)).toBe(12021);
});

it("encrypts content, paths and messages, counts plaintext separately, and rewraps keys", async () => {
	const password = "only for test #1";
	const { a, b, vault } = await devices(password);
	const path = "私密目录/隐藏笔记.md", text = "看不见的原文", message = "加密信息";
	a.write(path, text);
	await a.sync(message);
	const entry = (await a.manifest())[path];
	expect(entry.size).toBe(String(Buffer.byteLength(text)));
	const blob = await a.remote.getBlob(entry.content_hash!, 0n, "", entry.file_id);
	expect(blob.byteLength).toBe(Buffer.byteLength(text) + BLOB_OVERHEAD_BYTES);
	expect(await sha256Hex(blob)).toBe(entry.content_hash);
	const history = (await a.remote.listSyncHistory()).records[0];
	expect(history.messageEncrypted).toBe(true);
	expect(await decodeCommitMessage(history.message, true)).toBe(message);
	const changes = (await a.remote.listSyncChanges(history.id)).changes;
	expect(changes.some(c => c.encPath && c.pathEncrypted)).toBe(true);
	const dek = vaultKeys.requireDek();
	const updated = await updateRemoteVaultKey(a.client, vault.vaultId, await wrapDekWithPassword(dek, "second password"));
	expect(BigInt(updated.keyVersion)).toBe(BigInt(vault.keyVersion) + 1n);
	vaultKeys.reset();
	vaultKeys.configure(null, b.settings.deviceId);
	const state = (await fetchVaultsAndCapability(b.client)).vaults[0];
	vaultKeys.syncRemote(state);
	vaultKeys.setParams(state.vaultId, state.keyParams);
	await expect(vaultKeys.unlock(password)).rejects.toThrow(WrongPasswordError);
	await vaultKeys.unlock("second password");
	await b.sync();
	expect(b.read(path)).toBe(text);
	const data = join(root, "server");
	for (const file of readdirSync(data, { recursive: true, encoding: "utf8" })) {
		if (!statSync(join(data, file)).isFile()) continue;
		const raw = readFileSync(join(data, file));
		for (const secret of [...path.split("/"), text, message, password, "second password", dek, host.key, a.settings.accessToken, a.settings.refreshToken])
			expect(raw.includes(secret)).toBe(false);
	}
}, 15000);

it("resumes a committed operation after a lost reply and client restart without duplicating versions", async () => {
	const { a, b, vault } = await devices();
	a.write("x.md", "saved");
	const commit = a.remote.commitSnapshot.bind(a.remote);
	vi.spyOn(a.remote, "commitSnapshot").mockImplementationOnce(async args => {
		expect((await commit(args))?.changed).toBe(true);
		throw new Error("response lost");
	});
	await a.session.requestManualRun();
	expect(a.status().lastError).toContain("response lost");
	expect(a.pendingStore.getPending()?.phase).toBe("prepared");
	a.session.dispose();
	const rebooted = await mount(root, a, vault.vaultId);
	expect(rebooted.pendingStore.getPending()?.phase).toBe("prepared");
	await rebooted.sync();
	expect(rebooted.pendingStore.getPending()).toBeNull();
	await b.sync();
	expect(b.read("x.md")).toBe("saved");
	expect((await b.remote.listSyncHistory()).records).toHaveLength(1);
});

it("refreshes an expired access token and retries invalid credentials once per device", async () => {
	const { a, b } = await devices();
	const initial = a.store.snapshot();
	expect(initial.deviceId).not.toEqual(b.settings.deviceId);
	expect(JSON.stringify(initial)).not.toContain(host.key);
	a.settings.accessExpiresAtMs = Date.now() - 1;
	const refresh = vi.spyOn(a.client.userClient, "refreshToken");
	await Promise.all([a.remote.getHead(), a.remote.getHead()]);
	expect(refresh).toHaveBeenCalledTimes(1);
	const next = a.store.snapshot();
	expect(next.accessToken).not.toBe(initial.accessToken);
	// A stable, revocable refresh secret survives a lost renewal response.
	expect(next.refreshToken).toBe(initial.refreshToken);
	a.settings.accessToken = "invalid";
	expect(await a.remote.getHead()).toBeTruthy();
	expect(refresh).toHaveBeenCalledTimes(2);
	expect(a.settings.accessToken).not.toBe("invalid");
	expect(await b.remote.getHead()).toBeTruthy();
});

it("converts an existing vault to encrypted contents then rekeys every path including tombstones", async () => {
	const { a, b, vault } = await devices();
	a.write("file.md", "text");
	a.write("gone.md", "deleted");
	await a.sync();
	a.remove("gone.md");
	await a.sync();
	const before = await a.manifest();
	const { params } = await createVaultKey("password");
	const encrypted = await enableRemoteVaultEncryption(a.client, vault.vaultId, params);
	vaultKeys.syncRemote(encrypted);
	vaultKeys.setParams(vault.vaultId, encrypted.keyParams);
	await vaultKeys.unlock("password");
	await a.sync();
	const content = await a.manifest();
	expect(content["file.md"].content_hash).not.toEqual(before["file.md"].content_hash);
	const head = (await a.remote.getHead())!;
	const cipher = await vaultKeys.pathCryptoUnlocked();
	const rekeys = await Promise.all(Object.entries(content).map(async ([oldPath, item]) => {
		const { key, encPath } = await cipher.encode(oldPath);
		return { fileId: item.file_id ?? "", newPath: key, oldPath, encPath };
	}));
	const target = await treeRoot(content, PATH_MODE_ENCRYPTED);
	const change = (rows: typeof rekeys) => enableRemoteVaultPathEncryption(
		a.client, vault.vaultId, head.revision, head.rootHash, target, rows,
	);
	expect(await change(rekeys.slice(1)).catch(errorCode)).toBe(12028);
	const info = await change(rekeys);
	expect(info.rootHash).toBe(target);
	expect(info.pathEncryptionVersion).toBe(1);
	vaultKeys.syncRemote(info);
	await b.sync();
	expect(b.read("file.md")).toBe("text");
	expect((await b.manifest())["gone.md"].state).toBe("deleted");
});

it("handles a changed local file during upload and avoids committing the superseded version", async () => {
	const { a, b } = await devices();
	a.write("file.md", "draft");
	const check = a.remote.hasBlobs.bind(a.remote);
	vi.spyOn(a.remote, "hasBlobs").mockImplementationOnce(async hashes => {
		const result = await check(hashes);
		a.write("file.md", "changed during upload");
		return result;
	});
	await a.sync();
	await b.sync();
	expect(b.read("file.md")).toBe("changed during upload");
	expect((await b.remote.listSyncHistory()).records).toHaveLength(1);
});

it("preserves both versions when the local edit arrives after PUT has completed", async () => {
	const { a, b } = await devices();
	a.write("file.md", "draft");
	const put = a.remote.putBlob.bind(a.remote);
	vi.spyOn(a.remote, "putBlob").mockImplementationOnce(async (hash, content) => {
		await put(hash, content);
		a.write("file.md", "changed during upload");
	});
	await a.sync();
	await b.sync();
	expect(b.read("file.md")).toBe("changed during upload");
	const id = (await b.manifest())["file.md"].file_id!;
	const versions = (await b.remote.listFileVersions(id)).versions;
	expect(versions).toHaveLength(2);
	expect(Buffer.from(await b.remote.getBlob(versions[1].contentHash, 0n, "", id)).toString()).toBe("draft");
});

it("rejects truncated transfers; retry leaves the previous baseline intact until success", async () => {
	const { a, b } = await devices();
	a.write("file.md", "v1");
	await a.sync();
	await b.sync();
	let failUpload = true, failDownload = true;
	setRequestUrlHandler(async ({ url, method, headers, body }) => {
		const upload = method === "PUT";
		const bytes = upload && failUpload ? body?.slice(0, 1) : body;
		const response = await fetch(url, { method, headers, body: bytes });
		const raw = await response.arrayBuffer();
		return { status: response.status, arrayBuffer: !upload && failDownload ? raw.slice(0, 1) : raw };
	});
	a.write("file.md", "v2 text");
	await a.session.requestManualRun();
	expect(a.status().lastError).not.toEqual("");
	expect((await b.remote.listSyncHistory()).records).toHaveLength(1);
	failUpload = false;
	await a.sync();
	await b.session.requestManualRun();
	expect(b.status().lastError).not.toEqual("");
	expect(b.read("file.md")).toBe("v1");
	failDownload = false;
	await b.sync();
	expect(b.read("file.md")).toBe("v2 text");
});

it("reconciles two simultaneously submitted snapshots after a real 12015 over gRPC-Web", async () => {
	const { a, b } = await devices();
	const wait = vi.spyOn(timing, "backoffMs").mockReturnValue(5);
	// Only accelerate retry timing. Hold the two requests until both clients
	// have prepared a commit against exactly the same parent.
	let release!: () => void;
	const gate = new Promise<void>(r => { release = r; });
	const revisions: bigint[] = [];
	let stale = 0;
	for (const d of [a, b]) {
		const submit = d.remote.commitSnapshot.bind(d.remote);
		vi.spyOn(d.remote, "commitSnapshot").mockImplementationOnce(async args => {
			revisions.push(args.expectedRevision);
			if (revisions.length === 2) release();
			await gate;
			const reply = await submit(args);
			if (!reply) stale++;
			return reply;
		});
	}
	a.write("one.md", "1");
	b.write("two.md", "2");
	await Promise.all([a.sync(), b.sync()]);
	expect(revisions).toEqual([0n, 0n]);
	expect(stale).toBe(1);
	expect(wait).toHaveBeenCalledTimes(1);
	for (const d of [a, b]) {
		await d.sync();
		expect(d.read("one.md") + d.read("two.md")).toBe("12");
		expect(d.baseStore.getBase()?.base_revision).toBe("2");
	}
});

it("recovers after actual PUT socket abort and cancelled GET without publishing partial files", async () => {
	const { a, b } = await devices();
	const data = randomBytes(5 * 1024 * 1024);
	const hash = await sha256Hex(data);
	const objects = join(root, "server", "objects");
	let aborted = false, cancelled = false;
	setRequestUrlHandler(async ({ url, method, body }) => {
		if (method === "PUT" && !aborted) {
			aborted = true;
			const req = request(url, { method, headers: { "Content-Length": data.length } });
			req.on("error", () => { /* ECONNRESET expected */ });
			try {
				req.write(data.subarray(0, 1024));
				await vi.waitFor(() => expect(readdirSync(objects).some(f => f.endsWith(".part"))).toBe(true));
			} finally {
				req.destroy();
			}
			throw new Error("upload interrupted");
		}
		const response = await fetch(url, { method, body });
		if (!method && !cancelled) {
			cancelled = true;
			const reader = response.body!.getReader();
			const first = await reader.read();
			expect(first.value!.length).toBeLessThan(data.length);
			await reader.cancel();
			throw new Error("download interrupted");
		}
		return { status: response.status, arrayBuffer: await response.arrayBuffer() };
	});
	a.write("big.pdf", data);
	await a.session.requestManualRun();
	expect(a.status().lastError).toContain("upload interrupted");
	await vi.waitFor(() => expect(readdirSync(objects)).toEqual([]));
	expect(await a.remote.hasBlobs([hash])).toEqual(new Set());
	await a.sync();
	await b.session.requestManualRun();
	expect(b.status().lastError).toContain("download interrupted");
	expect(existsSync(b.abs("big.pdf"))).toBe(false);
	await b.sync();
	expect(readFileSync(b.abs("big.pdf")).equals(data)).toBe(true);
}, 15000);

it("uses an offline device's persisted common ancestor after many newer encrypted revisions", async () => {
	const { a, b, vault } = await devices("many revisions");
	a.write("diary.md", "v0\nline\nend\n");
	await a.sync();
	await b.sync();
	b.session.dispose();
	b.write("diary.md", "v0\nline\noffline\n");
	for (let i = 1; i <= 12; i++) {
		a.write("diary.md", "v" + i + "\nline\nend\n");
		await a.sync();
	}
	const back = await mount(root, b, vault.vaultId);
	expect(back.baseStore.getBase()?.base_revision).toBe("1");
	await back.sync();
	await a.sync();
	expect(a.read("diary.md")).toBe("v12\nline\noffline\n");
	expect(back.read("diary.md")).toEqual(a.read("diary.md"));
	expect(Object.keys(await a.manifest())).toEqual(["diary.md"]);
}, 15000);

it("preserves business errors over gRPC-Web for invalid root, duplicated identity and missing blob", async () => {
	const { a } = await devices();
	a.write("x.md", "text");
	await a.sync();
	const entry = (await a.manifest())["x.md"];
	const head = (await a.remote.getHead())!;
	const bad = {
		expectedRevision: head.revision, expectedRootHash: head.rootHash, targetRootHash: "0".repeat(64),
		puts: [], deletes: [], message: "", messageEncrypted: false, source: SyncSource.AUTO,
	};
	expect(await a.remote.commitSnapshot(bad).catch(errorCode)).toBe(12018);
	const duplicate = { path: "y.md", file_id: entry.file_id!, content_hash: entry.content_hash!, size: entry.size! };
	expect(await a.remote.commitSnapshot({ ...bad, puts: [duplicate] }).catch(errorCode)).toBe(12023);
	expect(await a.remote.getHead()).toEqual(head);
	const file = join(root, "server", "objects", entry.content_hash!);
	rmSync(file);
	expect(await a.remote.getBlob(entry.content_hash!, head.revision, head.rootHash).catch(errorCode)).toBe(12012);
	await a.remote.putBlob(entry.content_hash!, new TextEncoder().encode("text"));
	expect(await a.remote.getBlob(entry.content_hash!, head.revision, head.rootHash)).toEqual(new TextEncoder().encode("text"));
});

it("falls back to a conflict copy when old history bytes cannot be read", async () => {
	const { a, b } = await devices();
	a.write("x.md", "a\nb\nc\n");
	await a.sync();
	await b.sync();
	const hash = (await a.manifest())["x.md"].content_hash!;
	a.write("x.md", "Alice\nb\nc\n");
	await a.sync();
	rmSync(join(root, "server", "objects", hash));
	b.write("x.md", "a\nb\nBob\n");
	await b.sync();
	await a.sync();
	const copies = Object.keys(await b.manifest()).filter(isConflictCopyPath);
	expect(copies).toHaveLength(1);
	for (const d of [a, b]) {
		expect(d.read("x.md")).toBe("Alice\nb\nc\n");
		expect(d.read(copies[0])).toBe("a\nb\nBob\n");
	}
});

// Concurrent move and edit tests intentionally drive host events. A plain
// startup scan after reopening has weaker evidence than an observed modify.
type Device = Awaited<ReturnType<typeof mount>>;
const oldPath = "旧笔记.md";
const newPath = "新笔记.md";
const original = "the shared base";
const edited = "offline changes";

async function baseline(password?: string) {
	const { a, b, vault } = await devices(password);
	a.write(oldPath, original);
	await a.sync();
	await b.sync();
	const id = (await a.manifest())[oldPath].file_id;
	expect(id).toBeTruthy();
	expect(b.baseStore.getBase()?.entries[oldPath].file_id).toBe(id);
	return { a, b, vault, id: id! };
}

async function expectMoved(a: Device, b: Device, id: string, dest: string) {
	const entries = await a.manifest();
	const active = Object.keys(entries).filter(p => entries[p].state === "active" && entries[p].content_hash);
	expect(active).toEqual([dest]);
	expect(entries[oldPath].state).toBe("deleted");
	expect(entries[dest].file_id).toBe(id);
	const head = await a.remote.getHead();
	for (const d of [a, b]) {
		expect(d.read(dest)).toBe(edited);
		expect(existsSync(d.abs(oldPath))).toBe(false);
		expect(d.baseStore.getBase()?.entries[dest].file_id).toBe(id);
		expect(d.pendingStore.getPending()).toBeNull();
		expect(d.warnings).toEqual([]);
		await d.sync();
		expect(await d.remote.getHead()).toEqual(head);
	}
	expect((await b.remote.listDeletedFiles()).files).toEqual([]);
	const history = (await b.remote.listFileVersions(id)).versions;
	expect(history).toHaveLength(3);
	expect(history.map(v => v.revision)).toEqual([3n, 2n, 1n]);
	const paths = await Promise.all(history.map(v => decodeStoredPath(v.path, v.encPath, v.pathEncrypted)));
	expect(paths[0]).toBe(dest);
	expect(paths[2]).toBe(oldPath);
	for (const version of history) {
		expect(version.fileId).toBe(id);
		expect(version.pathEncrypted).toBe(vaultKeys.isPathEncrypted());
		const bytes = await b.remote.getBlob(version.contentHash, 0n, "", id);
		const text = Buffer.from(await openForLocal(bytes)).toString();
		expect(text).toBe(version.revision === 1n || (version.revision === 2n && paths[1] === dest) ? original : edited);
	}
}

it.each([
	{ first: "move", encrypted: false, dest: newPath },
	{ first: "edit", encrypted: false, dest: newPath },
	{ first: "move", encrypted: true, dest: "整理/📚/" + newPath },
	{ first: "edit", encrypted: true, dest: "整理/📚/" + newPath },
])("keeps one identity after move + edit ($first first, encrypted=$encrypted)", async ({ first, encrypted, dest }) => {
	const { a, b, id } = await baseline(encrypted ? "private note" : undefined);
	a.move(oldPath, dest);
	b.write(oldPath, edited);
	const [one, two] = first === "move" ? [a, b] : [b, a];
	for (const d of [one, two, one]) {
		if (encrypted) await d.sync();
		else {
			// Exercise incremental dirty-path refresh as well as manual full audits.
			d.session.requestRun({ bypassAutoGate: true });
			await d.session.waitIdle();
			expect(d.status().lastError).toBe("");
			expect(d.status().allSynced).toBe(true);
		}
	}
	await expectMoved(a, b, id, dest);
});

it.each(["move", "edit"])("recovers a move + edit after a lost commit response (%s first)", async first => {
	const { a, b, id, vault } = await baseline();
	a.move(oldPath, newPath);
	b.write(oldPath, edited);
	const [one, two] = first === "move" ? [a, b] : [b, a];
	await one.sync();
	const submit = two.remote.commitSnapshot.bind(two.remote);
	vi.spyOn(two.remote, "commitSnapshot").mockImplementationOnce(async args => {
		expect((await submit(args))?.changed).toBe(true);
		throw new Error("reply interrupted");
	});
	await two.session.requestManualRun();
	expect(two.status().lastError).toContain("reply interrupted");
	expect(two.pendingStore.getPending()?.phase).toBe("prepared");
	two.session.dispose();
	const reboot = await mount(root, two, vault.vaultId);
	expect(reboot.pendingStore.getPending()?.phase).toBe("prepared");
	await reboot.sync();
	await one.sync();
	await expectMoved(one, reboot, id, newPath);
});

async function expectAmbiguous(a: Device, b: Device, expected: Record<string, string>) {
	expect(b.warnings.length).toBeGreaterThan(0);
	expect(b.warnings.flat()).toEqual(expect.arrayContaining([oldPath, newPath]));
	await a.sync();
	const entries = await b.manifest();
	const active = Object.keys(entries).filter(p => entries[p].state === "active" && entries[p].content_hash);
	expect(active.sort()).toEqual(Object.keys(expected).sort());
	expect(new Set(active.map(p => entries[p].file_id)).size).toBe(active.length);
	const head = await b.remote.getHead();
	for (const d of [a, b]) {
		for (const [path, value] of Object.entries(expected)) expect(d.read(path)).toBe(value);
		await d.sync();
		expect(await d.remote.getHead()).toEqual(head);
	}
}

it.each(["edited rename", "recreate", "restart", "no edit event"])(
	"preserves both contents and warns when identity is ambiguous (%s)", async scenario => {
		const { a, b, vault } = await baseline();
		a.move(oldPath, newPath);
		const moved = scenario === "edited rename" ? "independent edit" : original;
		if (scenario === "edited rename") a.write(newPath, moved);
		await a.sync();
		if (scenario === "recreate") b.remove(oldPath);
		if (scenario === "no edit event") writeFileSync(b.abs(oldPath), edited);
		else b.write(oldPath, edited);
		if (scenario === "restart") b.session.dispose();
		const other = scenario === "restart" ? await mount(root, b, vault.vaultId) : b;
		await other.sync();
		await expectAmbiguous(a, other, { [oldPath]: edited, [newPath]: moved });
	},
);

it("keeps divergent renames separate and warns", async () => {
	const { a, b } = await baseline();
	a.move(oldPath, newPath);
	b.move(oldPath, "other.md");
	await a.sync();
	await b.sync();
	await expectAmbiguous(a, b, { [newPath]: original, "other.md": original });
});

it("retains a competing destination and the offline edit without coalescing the paths", async () => {
	const { a, b } = await baseline();
	a.move(oldPath, newPath);
	b.write(oldPath, edited);
	b.write(newPath, "occupied");
	await a.sync();
	await b.sync();
	const copies = Object.keys(await b.manifest()).filter(isConflictCopyPath);
	expect(copies).toHaveLength(1);
	await expectAmbiguous(a, b, { [oldPath]: edited, [newPath]: original, [copies[0]]: "occupied" });
});

it("does not collapse a pre-existing duplicate merely because the contents match", async () => {
	const { a, b } = await baseline();
	a.write(newPath, original);
	await a.sync();
	await b.sync();
	b.write(oldPath, edited);
	await b.sync();
	await a.sync();
	const entries = await a.manifest();
	expect(entries[newPath].file_id).not.toBe(entries[oldPath].file_id);
	for (const d of [a, b]) {
		expect(d.read(oldPath)).toBe(edited);
		expect(d.read(newPath)).toBe(original);
		expect(d.warnings).toEqual([]);
	}
});

it.each(["source", "destination"])("protects a late %s change between commit and apply", async changed => {
	const { a, b, vault } = await baseline();
	a.move(oldPath, newPath);
	b.write(oldPath, edited);
	await a.sync();
	const submit = b.remote.commitSnapshot.bind(b.remote);
	const late = "created while the commit was in flight";
	vi.spyOn(b.remote, "commitSnapshot").mockImplementationOnce(async args => {
		const reply = await submit(args);
		if (!reply?.changed) throw new Error("expected a committed move");
		b.write(changed === "source" ? oldPath : newPath, late);
		return reply;
	});
	// Stop after the first apply, before the automatic retry. In particular, a
	// later repair from the server must not hide premature deletion of the source.
	const save = b.baseStore.saveBase.bind(b.baseStore);
	vi.spyOn(b.baseStore, "saveBase").mockImplementationOnce(async (...args) => {
		await save(...args);
		b.session.dispose();
	});
	await b.session.requestManualRun();
	expect(b.status().lastError).toBe("");
	expect(b.warnings.flat()).toEqual(expect.arrayContaining([oldPath, newPath]));
	expect(b.read(oldPath)).toBe(changed === "source" ? late : edited);
	expect(b.read(newPath)).toBe(changed === "destination" ? late : edited);
	const reboot = await mount(root, b, vault.vaultId);
	await reboot.sync();
	await a.sync();
	const entries = await a.manifest();
	const files = Object.keys(entries).filter(p => entries[p].state === "active" && entries[p].content_hash);
	for (const d of [a, reboot]) {
		expect(files.map(p => d.read(p))).toEqual(expect.arrayContaining([late, edited]));
	}
});

it("resumes after writing the target but before source removal, including an encrypted move", async () => {
	const { a, b, vault, id } = await baseline("resume a move");
	a.move(oldPath, newPath);
	b.write(oldPath, edited);
	await a.sync();
	vi.spyOn(b.vaultApi, "trash").mockRejectedValueOnce(new Error("power loss at trash"));
	await b.session.requestManualRun();
	expect(b.status().lastError).toContain("power loss at trash");
	expect(b.read(oldPath)).toBe(edited);
	expect(b.read(newPath)).toBe(edited);
	expect(b.pendingStore.getPending()?.phase).toBe("applying");
	b.session.dispose();
	const reboot = await mount(root, b, vault.vaultId);
	await reboot.sync();
	await a.sync();
	await expectMoved(a, reboot, id, newPath);
});

it("keeps both paths when the mover restarts and loses the observed rename", async () => {
	const { a, b, vault } = await baseline();
	b.move(oldPath, newPath);
	b.session.dispose();
	a.write(oldPath, edited);
	await a.sync();
	const reboot = await mount(root, b, vault.vaultId);
	await reboot.sync();
	await expectAmbiguous(a, reboot, { [oldPath]: edited, [newPath]: original });
});

it("does not relocate a confirmed replacement already synced at the old path", async () => {
	const { a, b, id } = await baseline();
	b.move(oldPath, newPath);
	a.remove(oldPath);
	a.write(oldPath, edited);
	await a.sync();
	expect((await a.manifest())[oldPath].file_id).not.toBe(id);
	await b.sync();
	await expectAmbiguous(a, b, { [oldPath]: edited, [newPath]: original });
});

it.each([false, true])("uploads edits made after commit across immediate restart (encrypted %s)", async encrypted => {
	const { a, b, vault } = await baseline(encrypted ? "private note" : undefined);
	b.write(oldPath, "first");
	const send = b.remote.commitSnapshot.bind(b.remote);
	vi.spyOn(b.remote, "commitSnapshot").mockImplementationOnce(async (...args) => {
		const response = await send(...args);
		b.write(oldPath, "second");
		return response;
	});
	const clear = b.pendingStore.clear.bind(b.pendingStore);
	vi.spyOn(b.pendingStore, "clear").mockImplementationOnce(async () => {
		await clear();
		b.session.dispose();
	});
	await b.session.requestManualRun();
	const y = await mount(root, b, vault.vaultId);
	await y.sync();
	await a.sync();
	expect(a.read(oldPath)).toBe("second");
	expect(b.status()?.allSynced).toBe(false);
});

it.each([false, true])("recovers saved edit after restart and remote move (encrypted %s)", async encrypted => {
	const { a, b, vault, id } = await baseline(encrypted ? "private note" : undefined);
	b.write(oldPath, "intermediate");
	b.write(oldPath, edited);
	await persisted(b);
	b.session.dispose();
	a.move(oldPath, newPath);
	await a.sync();
	const y = await mount(root, b, vault.vaultId);
	await y.sync();
	await a.sync();
	await expectMoved(a, y, id, newPath);
});

const changesFile = pluginDir + "/sync-local-v1.json";

async function persisted(d: Device, field = "hash") {
	await vi.waitFor(() => {
		const data = JSON.parse(d.read(changesFile)) as { payload: string };
		expect(data.payload).toContain('"' + field + '":');
	}, { timeout: 3000 });
}

it.each([false, true])("checks a persisted chain of moves after the editor submits first (encrypted %s)", async encrypted => {
	const { a, b, vault, id } = await baseline(encrypted ? "offline" : undefined);
	const dest = "整理/📚/" + newPath;
	b.move(oldPath, "temp.md");
	b.move("temp.md", dest);
	await persisted(b);
	b.session.dispose();
	a.write(oldPath, edited);
	await a.sync();
	const y = await mount(root, b, vault.vaultId);
	await y.sync();
	await a.sync();
	await expectMoved(a, y, id, dest);
	expect(existsSync(y.abs(changesFile))).toBe(false);
});

it.each(["identical", "different", "replacement first"])("retains replacement veto across restart (%s)", async mode => {
	const { a, b, vault } = await baseline("replacement");
	b.write(oldPath, edited);
	await persisted(b);
	b.remove(oldPath);
	b.write(oldPath, mode === "identical" ? original : edited);
	await vi.waitFor(() => expect(b.read(changesFile)).toContain('broken\\":true'));
	b.session.dispose();
	const y = await mount(root, b, vault.vaultId);
	if (mode !== "different") await y.sync();
	a.move(oldPath, newPath);
	await a.sync();
	await y.sync();
	const expected = { [oldPath]: mode === "identical" ? original : edited, [newPath]: original };
	if (mode === "replacement first") await expectAmbiguous(y, a, expected);
	else await expectAmbiguous(a, y, expected);
});

it.each(["corrupt", "missing", "stale", "expired", "profile", "reset", "write failure"])(
	"rejects untrustworthy restart evidence (%s)", async mode => {
		const { a, b, vault } = await baseline();
		if (mode === "write failure") {
			const write = b.vaultApi.adapter.write.bind(b.vaultApi.adapter);
			vi.spyOn(b.vaultApi.adapter, "write").mockImplementation(async (path, value) => {
				if (path === changesFile) throw Error("quota");
				await write(path, value);
			});
		}
		b.write(oldPath, edited);
		if (mode !== "write failure") await persisted(b);
		else await new Promise(resolve => window.setTimeout(resolve, 250));
		if (mode === "reset") {
			b.session.reset();
			await vi.waitFor(() => expect(existsSync(b.abs(changesFile))).toBe(false));
		}
		b.session.dispose();
		if (mode === "corrupt") writeFileSync(b.abs(changesFile), "{");
		if (mode === "missing") rmSync(b.abs(changesFile));
		if (mode === "stale") writeFileSync(b.abs(oldPath), "independent");
		if (mode === "expired") {
			const now = Date.now();
			vi.spyOn(Date, "now").mockReturnValue(now + 31 * 86400000);
		}
		a.move(oldPath, newPath);
		await a.sync();
		const y = await mount(root, b, vault.vaultId, mode === "profile" ? crypto.randomUUID() : undefined);
		await y.sync();
		await expectAmbiguous(a, y, { [oldPath]: mode === "stale" ? "independent" : edited, [newPath]: original });
	},
);

it("rehashes a saved dirty path despite unchanged size and timestamp", async () => {
	const { a, b, vault } = await baseline();
	const stamp = new Date(1700000000000);
	b.write(oldPath, "bbbb");
	utimesSync(b.abs(oldPath), stamp, stamp);
	await b.sync();
	await a.sync();
	b.write(oldPath, "cccc");
	utimesSync(b.abs(oldPath), stamp, stamp);
	await persisted(b, "before");
	b.session.dispose();
	const y = await mount(root, b, vault.vaultId);
	expect(y.status().allSynced).toBe(false);
	await y.sync();
	await a.sync();
	expect(a.read(oldPath)).toBe("cccc");
});

it("audits inconsistent 0.2.1 stats once, then skips an unchanged binary on restart", async () => {
	const { a, b, vault } = await baseline("upgrade");
	a.write("sample.pdf", randomBytes(8192));
	await a.sync();
	await b.sync();
	b.session.dispose();
	const path = b.abs(pluginDir + "/sync-base.json");
	const base = b.baseStore.getBase()!;
	delete base.stats_verified;
	writeFileSync(b.abs(oldPath), edited);
	base.entries[oldPath].local_mtime = String(statSync(b.abs(oldPath)).mtimeMs);
	writeFileSync(path, JSON.stringify(base));
	const y = await mount(root, b, vault.vaultId);
	await y.sync();
	await a.sync();
	expect(a.read(oldPath)).toBe(edited);
	expect(y.baseStore.getBase()?.stats_verified).toBe(true);
	y.session.dispose();
	const z = await mount(root, y, vault.vaultId);
	const read = vi.spyOn(z.vaultApi.adapter, "readBinary");
	await z.sync();
	expect(read).not.toHaveBeenCalledWith("sample.pdf");
});

it.each(["lost reply", "before clear", "no event"])("retains a same-length edit across %s", async mode => {
	const { a, b, vault } = await baseline("interrupted");
	b.write(oldPath, "BBBB");
	const commit = b.remote.commitSnapshot.bind(b.remote);
	vi.spyOn(b.remote, "commitSnapshot").mockImplementationOnce(async args => {
		const response = await commit(args);
		if (mode === "no event") writeFileSync(b.abs(oldPath), "CCCC");
		else b.write(oldPath, "CCCC");
		if (mode === "lost reply") {
			b.session.dispose();
			throw Error("response lost");
		}
		return response;
	});
	if (mode === "before clear") vi.spyOn(b.pendingStore, "clear").mockImplementationOnce(async () => {
		b.session.dispose();
		throw Error("leave pending");
	});
	await b.session.requestManualRun();
	if (mode !== "no event") expect(b.status().allSynced).toBe(false);
	b.session.dispose();
	const y = await mount(root, b, vault.vaultId);
	await y.sync();
	await a.sync();
	expect(a.read(oldPath)).toBe("CCCC");
	expect(y.pendingStore.getPending()).toBeNull();
});

it("revalidates the moved file after restart and rejects a changed destination", async () => {
	const { a, b, vault } = await baseline();
	b.move(oldPath, newPath);
	await persisted(b);
	b.session.dispose();
	writeFileSync(b.abs(newPath), "unrelated");
	a.write(oldPath, edited);
	await a.sync();
	const y = await mount(root, b, vault.vaultId);
	await y.sync();
	await a.sync();
	expect(y.warnings.flat()).toEqual(expect.arrayContaining([oldPath, newPath]));
	for (const d of [a, y]) {
		expect(d.read(oldPath)).toBe(edited);
		expect(d.read(newPath)).toBe("unrelated");
	}
});

it.each([false, true])("incremental save only probes touched notes and preserves audit fallback (encrypted %s)", async encrypted => {
	const { a, b } = await devices(encrypted ? "incremental" : undefined);
	a.write("one.md", "initial");
	a.write("two.md", "initial");
	await a.sync();
	const adapter = a.vaultApi.adapter;
	const stat = vi.spyOn(adapter, "stat");
	const read = vi.spyOn(adapter, "readBinary");
	a.write("one.md", "updated content");
	writeFileSync(a.abs("two.md"), "external change without event");
	a.session.requestRun({ bypassAutoGate: true });
	await a.session.waitIdle();
	expect(a.status().allSynced).toBe(true);
	expect(stat).toHaveBeenCalledWith("one.md");
	expect(stat).not.toHaveBeenCalledWith("two.md");
	expect(read).not.toHaveBeenCalledWith("two.md");
	expect(a.baseStore.getBase()?.entries["two.md"].local_size).toBe("7");
	await a.sync();
	await b.sync();
	expect(b.read("one.md")).toBe("updated content");
	expect(b.read("two.md")).toBe("external change without event");
});

it("incremental observation cannot mask a later same-stat edit after commit", async () => {
	const { a, b } = await baseline();
	const date = new Date(1700000000000);
	a.write(oldPath, "α");
	utimesSync(a.abs(oldPath), date, date);
	await a.sync();
	a.write(oldPath, "β");
	utimesSync(a.abs(oldPath), date, date);
	const send = a.remote.commitSnapshot.bind(a.remote);
	vi.spyOn(a.remote, "commitSnapshot").mockImplementationOnce(async args => {
		const response = await send(args);
		writeFileSync(a.abs(oldPath), "γ");
		utimesSync(a.abs(oldPath), date, date);
		return response;
	});
	a.session.requestRun({ bypassAutoGate: true });
	await a.session.waitIdle();
	await b.sync();
	expect(b.read(oldPath)).toBe("γ");
});

it("keeps every status surface incomplete until an uncertain commit can be recovered", async () => {
	const { a, b, vault } = await devices();
	a.write("x.md", "saved");
	const commit = a.remote.commitSnapshot.bind(a.remote);
	vi.spyOn(a.remote, "commitSnapshot").mockImplementationOnce(async args => {
		await commit(args);
		throw Error("lost");
	});
	await a.session.requestManualRun();
	a.session.dispose();
	const boot = await mount(root, a, vault.vaultId);
	vi.spyOn(boot.remote, "getHead").mockRejectedValueOnce(Error("offline"));
	await boot.session.requestManualRun();
	const state = new SyncState();
	state.updateSession(boot.status());
	expect(boot.pendingStore.getPending()).not.toBeNull();
	expect(boot.status().allSynced).toBe(false);
	expect(state.allSynced).toBe(false);
	const settings = { ...boot.settings, autoSync: true };
	expect(deriveStatus(settings, state).text).toContain("恢复");
	expect(syncResultMessage({ ...state, blockedCount: 0, conflictCount: 0, changed: false })).toContain("恢复");
	expect(ribbonBadgeState({ ...state, blockedCount: 0 })).toBe("pending");
	await boot.sync();
	state.updateSession(boot.status());
	expect(boot.pendingStore.getPending()).toBeNull();
	expect(deriveStatus(settings, state).mod).toBe("green");
	await b.sync();
	expect(b.read("x.md")).toBe("saved");
});

it("does not start a commit after disposal during pollHead", async () => {
	const { a, b, vault } = await devices();
	a.write("file.md", "before");
	await a.sync();
	await b.sync();
	a.write("file.md", "after");
	const head = a.remote.pollHead.bind(a.remote);
	vi.spyOn(a.remote, "pollHead").mockImplementationOnce(async (...args) => {
		const result = await head(...args);
		a.session.dispose();
		a.auth.dispose();
		return result;
	});
	const commit = vi.spyOn(a.remote, "commitSnapshot");
	await a.session.requestManualRun();
	expect(commit).not.toHaveBeenCalled();
	const boot = await mount(root, a, vault.vaultId);
	await boot.sync();
	await b.sync();
	expect(b.read("file.md")).toBe("after");
});

it("leaves prepared recovery to the next instance after a late commit response", async () => {
	const { a, b, vault } = await devices();
	a.write("file.md", "before");
	await a.sync();
	await b.sync();
	a.write("file.md", "after");
	await a.sync();
	const commit = b.remote.commitSnapshot.bind(b.remote);
	vi.spyOn(b.remote, "commitSnapshot").mockImplementationOnce(async args => {
		const result = await commit(args);
		b.session.dispose();
		b.auth.dispose();
		return result;
	});
	const save = vi.spyOn(b.baseStore, "saveBase");
	await b.session.requestManualRun();
	expect(save).not.toHaveBeenCalled();
	expect(b.read("file.md")).toBe("before");
	expect(b.pendingStore.getPending()?.phase).toBe("prepared");
	const boot = await mount(root, b, vault.vaultId);
	await boot.sync();
	expect(boot.read("file.md")).toBe("after");
	expect(boot.pendingStore.getPending()).toBeNull();
});

it("finishes an active file write but leaves the rest of the plan recoverable", async () => {
	const { a, b, vault } = await devices("test-passphrase");
	await b.sync();
	a.write("one.md", "first");
	a.write("two.md", "second");
	await a.sync();
	const adapter = b.vaultApi.adapter;
	const write = adapter.writeBinary.bind(adapter);
	const writes: string[] = [];
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	let entered!: () => void;
	const started = new Promise<void>(resolve => { entered = resolve; });
	vi.spyOn(adapter, "writeBinary").mockImplementation(async (path, content, options) => {
		if (path.endsWith(".md")) {
			writes.push(path);
			entered();
			await gate;
		}
		return write(path, content, options);
	});
	const run = b.session.requestManualRun();
	await started;
	b.session.dispose();
	let drained = false;
	const done = b.session.drain().then(() => { drained = true; });
	await Promise.resolve();
	expect(drained).toBe(false);
	release();
	await Promise.all([run, done]);
	expect(writes).toHaveLength(1);
	expect(b.pendingStore.getPending()?.phase).toBe("applying");
	const boot = await mount(root, b, vault.vaultId);
	await boot.sync();
	expect(boot.read("one.md")).toBe("first");
	expect(boot.read("two.md")).toBe("second");
	expect(boot.pendingStore.getPending()).toBeNull();
});

it("does not send a prepared commit when unloaded during journal persistence", async () => {
	const { a, b, vault } = await devices();
	await a.sync();
	a.write("resume.md", "still local");
	const prepare = a.pendingStore.writePrepared.bind(a.pendingStore);
	vi.spyOn(a.pendingStore, "writePrepared").mockImplementationOnce(async log => {
		await prepare(log);
		a.session.dispose();
	});
	const send = vi.spyOn(a.remote, "commitSnapshot");
	await a.session.requestManualRun();
	await a.session.drain();
	expect(send).not.toHaveBeenCalled();
	expect(a.pendingStore.getPending()?.phase).toBe("prepared");
	const boot = await mount(root, a, vault.vaultId);
	await boot.sync();
	await b.sync();
	expect(b.read("resume.md")).toBe("still local");
});

for (const encrypted of [false, true]) {
	it("matches forced full pulls through moves, deletes and recreation, encrypted=" + encrypted, async () => {
		const { a, b, vault } = await devices(encrypted ? "manifest-test-secret" : undefined);
		const c = await mount(root, await pair(host.url, host.key, "full"), vault.vaultId);
		const full = c.remote.getManifest.bind(c.remote);
		vi.spyOn(c.remote, "getManifest").mockImplementation((r, h, m) => full(r, h, m));
		const get = b.client.syncClient.getManifest.bind(b.client.syncClient);
		const kinds: (string | null)[] = [];
		vi.spyOn(b.client.syncClient, "getManifest").mockImplementation(async (...args) => {
			const reply = await get(...args);
			kinds.push(JSON.parse(gunzipSync(reply.manifestJson).toString()).from);
			return reply;
		});
		async function compare() {
			await a.sync();
			const before = await a.remote.listSyncHistory();
			await b.sync();
			await c.sync();
			expect(await a.remote.listSyncHistory()).toEqual(before);
			expect(b.pendingStore.getPending()).toBeNull();
			expect(c.pendingStore.getPending()).toBeNull();
			const canonical = (device: typeof b) => Object.fromEntries(Object.entries(device.baseStore.getBase()!.entries)
				.map(([path, entry]) => {
					const { local_mtime: _m, local_size: _s, ...wire } = entry;
					return [path, wire];
				}));
			expect(canonical(b)).toEqual(canonical(c));
			expect(canonical(b)).toEqual(await a.manifest());
			for (const device of [b, c]) {
				expect(readdirSync(device.abs(""), { recursive: true, encoding: "utf8" })
					.filter(p => !p.startsWith(".")).sort()).toEqual(readdirSync(a.abs(""), { recursive: true, encoding: "utf8" })
					.filter(p => !p.startsWith(".")).sort());
				for (const [p, e] of Object.entries(device.baseStore.getBase()!.entries)) {
					if (e.kind === 1 && e.state === "active") expect(device.read(p)).toEqual(a.read(p));
				}
			}
		}
		a.write("static.md", "keep");
		a.write("old.md", "first");
		await compare();
		const id = b.baseStore.getBase()!.entries["old.md"].file_id!;
		a.write("old.md", "second");
		await a.sync();
		a.move("old.md", "dir/moved.md");
		await compare();
		expect(b.baseStore.getBase()!.entries["dir/moved.md"].file_id).toBe(id);
		a.remove("dir/moved.md");
		await compare();
		expect(b.baseStore.getBase()!.entries["dir/moved.md"].state).toBe("deleted");
		a.write("dir/moved.md", "second");
		await compare();
		expect(b.baseStore.getBase()!.entries["dir/moved.md"].file_id).not.toBe(id);
		expect((await b.remote.listFileVersions(id)).versions.length).toBeGreaterThanOrEqual(3);
		expect(kinds).toEqual([null, expect.any(String), expect.any(String), expect.any(String)]);
	}, 30000);

	it("rejects stale identity and damaged payloads, retries full once, encrypted=" + encrypted, async () => {
		const { a, b } = await devices(encrypted ? "manifest-test-secret" : undefined);
		b.settings.selective.excludedFolders = ["Hidden"];
		a.write("Hidden/static.md", "keep");
		a.write("x.md", "before");
		await a.sync();
		await b.sync();
		const base = structuredClone(b.baseStore.getBase()!);
		expect(base.entries["Hidden/static.md"].out_of_scope).toBe(true);
		a.write("x.md", "after");
		await a.sync();
		const h = (await b.remote.getHead())!;
		const read = (snapshot?: typeof base) => b.remote.getManifest(h.revision, h.rootHash, h.pathEncryptionVersion, snapshot);
		const expected = await read();
		// A just-committed in-memory folder can carry explicitly undefined
		// properties that disappear when Base is reloaded from JSON.
		base.entries.Hidden.content_hash = undefined;
		base.entries.Hidden.size = undefined;
		const get = b.client.syncClient.getManifest.bind(b.client.syncClient);
		const spy = vi.spyOn(b.client.syncClient, "getManifest");
		expect(await read(base)).toStrictEqual(expected);
		expect(spy).toHaveBeenCalledTimes(1);
		for (const bad of ["missing", "identity"]) {
			const stale = structuredClone(base);
			if (bad === "missing") delete stale.entries["Hidden/static.md"];
			else stale.entries["Hidden/static.md"].file_id = "other";
			spy.mockClear();
			expect(await read(stale)).toEqual(expected);
			expect(spy).toHaveBeenCalledTimes(2);
		}
		for (const field of ["from", "proof", "revision", "vault_id", "entries"]) {
			spy.mockClear().mockImplementationOnce(async (...args) => {
				const reply = await get(...args);
				const payload = JSON.parse(gunzipSync(reply.manifestJson).toString());
				payload[field] = field === "entries" ? {} : "wrong";
				return { ...reply, manifestJson: gzipSync(JSON.stringify(payload)) };
			});
			expect(await read(base)).toEqual(expected);
			expect(spy).toHaveBeenCalledTimes(2);
		}
		spy.mockClear().mockImplementation(async (...args) => ({ ...await get(...args), manifestJson: new Uint8Array() }));
		await expect(read(base)).rejects.toThrow();
		expect(spy).toHaveBeenCalledTimes(2);
		expect(b.baseStore.getBase()).toEqual(base);
		expect(b.read("x.md")).toBe("before");
	});
}

it.skipIf(!process.env.INK_BENCH)("compares full and incremental bytes at the identical encrypted Head", async () => {
	const { a, b } = await devices("manifest-benchmark-password");
	for (let i = 0; i < 1000; i++) a.write("note-" + i + ".md", i + "\n" + "z".repeat(512));
	await a.sync();
	await b.sync();
	const base = b.baseStore.getBase()!;
	a.write("note-0.md", "changed");
	await a.sync();
	const head = (await b.remote.getHead())!;
	const bytes: number[] = [];
	const get = b.client.syncClient.getManifest.bind(b.client.syncClient);
	vi.spyOn(b.client.syncClient, "getManifest").mockImplementation(async (...args) => {
		const reply = await get(...args);
		bytes.push(reply.manifestJson.length);
		return reply;
	});
	const read = (snapshot?: typeof base) => b.remote.getManifest(head.revision, head.rootHash, head.pathEncryptionVersion, snapshot);
	const full = await read();
	expect(await read(base)).toEqual(full);
	expect(bytes).toHaveLength(2);
	expect(bytes[1]).toBeLessThan(bytes[0] / 10);
	console.log("Encrypted manifest gzip bytes (full, delta)", bytes);
}, 120000);

it("counts only applied pulls and accurately measures fallback after a damaged delta", async () => {
	const { a, b } = await devices("diagnostics-test-password");
	a.write("sensitive-note.md", "private-content");
	a.write("stable.md", "stable");
	await a.sync();
	await b.sync();
	const stats = b.session.diagnostics;
	expect(stats.snapshot()).toMatchObject({ first: 1, fullApplied: 1 });
	await b.sync();
	expect(stats.snapshot().idle).toBe(1);
	stats.reset();
	const get = b.client.syncClient.getManifest.bind(b.client.syncClient);
	let bytes = 0;
	let failures = 1;
	vi.spyOn(b.client.syncClient, "getManifest").mockImplementation(async (...args) => {
		const reply = await get(...args);
		if (failures-- > 0) {
			const parsed = JSON.parse(gunzipSync(reply.manifestJson).toString());
			parsed.proof = "bad";
			reply.manifestJson = gzipSync(JSON.stringify(parsed));
		}
		bytes += reply.manifestJson.byteLength;
		return reply;
	});
	a.write("sensitive-note.md", "second");
	await a.sync();
	await b.sync();
	expect(b.read("sensitive-note.md")).toBe("second");
	expect(stats.snapshot()).toMatchObject({ delta: 1, invalid: 1, applied: 0, full: 1, fullApplied: 1, retry: 1, bytes });
	a.write("sensitive-note.md", "third");
	await a.sync();
	await b.sync();
	expect(stats.snapshot()).toMatchObject({ delta: 2, invalid: 1, applied: 1, bytes });
	a.write("sensitive-note.md", "fourth");
	await a.sync();
	failures = 2;
	await b.session.requestManualRun();
	expect(b.read("sensitive-note.md")).toBe("third");
	expect(stats.snapshot()).toMatchObject({ delta: 3, invalid: 2, applied: 1, full: 2, fullApplied: 1, fullFailed: 1, bytes });
	expect(Object.values(stats.snapshot()).every(Number.isFinite)).toBe(true);
	counters.flush();
	const report = JSON.parse(summary);
	expect(report.delta).toBe(3);
	expect(report.uploadBytes).toBeGreaterThan(0);
	expect(report.downloadBytes).toBeGreaterThan(0);
	expect(summary).not.toMatch(/sensitive|private-content|password|\.md/);
});

it.each([0, 8192])("keeps Android short creates (%i bytes) out of the vault and retries from Pending", async length => {
	setPlatform({ isMobile: true, isDesktopApp: false, isAndroidApp: true });
	const { a, b } = await devices("isolated-password");
	const path = "incoming.md";
	const body = "upload interrupted\n".repeat(500);
	a.write(path, body);
	await a.sync();
	const id = a.baseStore.getBase()!.entries[path].file_id!;
	const adapter = b.vaultApi.adapter;
	const write = adapter.writeBinary.bind(adapter);
	let injected = 0;
	vi.spyOn(adapter, "writeBinary").mockImplementation(async (p, data) => {
		// The encrypted download is longer. Only truncate creation of the plaintext.
		if (data.byteLength === body.length) {
			injected++;
			return write(p, data.slice(0, length));
		}
		return write(p, data);
	});
	await b.session.requestManualRun();
	expect(injected).toBeGreaterThan(0);
	expect(existsSync(b.abs(path))).toBe(false);
	expect(b.pendingStore.getPending()).toBeTruthy();
	expect(b.status().allSynced).toBe(false);
	b.session.dispose();
	const next = await mount(root, b, b.settings.vaultId);
	await next.sync();
	await a.sync();
	expect(next.pendingStore.getPending()).toBeNull();
	expect(next.read(path)).toBe(body);
	expect(a.read(path)).toBe(body);
	expect(next.baseStore.getBase()!.entries[path].file_id).toBe(id);
	expect((await a.remote.listFileVersions(id)).versions).toHaveLength(1);
});

it.each([false, true])("preserves a note created during Android staging (event=%s)", async event => {
	setPlatform({ isMobile: true, isDesktopApp: false, isAndroidApp: true });
	const { a, b } = await devices("isolated-password");
	a.write("late.md", "remote");
	await a.sync();
	const adapter = b.vaultApi.adapter;
	const write = adapter.writeBinary.bind(adapter);
	vi.spyOn(adapter, "writeBinary").mockImplementation(async (p, data) => {
		await write(p, data);
		if (!p.includes("/tmp/create-") || existsSync(b.abs("late.md"))) return;
		if (event) b.write("late.md", "independent local note");
		else writeFileSync(b.abs("late.md"), "independent local note");
	});
	await b.session.requestManualRun();
	if (event) {
		// The event requests a second round. Both independent notes must survive.
		const copies = Object.keys(await b.manifest()).filter(isConflictCopyPath);
		expect(copies).toHaveLength(1);
		expect(b.read(copies[0])).toBe("independent local note");
		expect(b.read("late.md")).toBe("remote");
		expect(b.pendingStore.getPending()).toBeNull();
	} else {
		expect(b.read("late.md")).toBe("independent local note");
		expect(b.pendingStore.getPending()).toBeTruthy();
	}
	expect(a.read("late.md")).toBe("remote");
});

it("allows empty Android notes, intentional clearing and recovery of the encrypted prior version", async () => {
	setPlatform({ isMobile: true, isDesktopApp: false, isAndroidApp: true });
	const { a, b } = await devices("isolated-password");
	const path = "empty.md";
	const body = "upload interrupted\n".repeat(500);
	let id = "";
	for (const value of ["", body, ""]) {
		a.write(path, value);
		await a.sync();
		await b.sync();
		expect(b.read(path)).toBe(value);
		const current = b.baseStore.getBase()!.entries[path].file_id!;
		if (!id) id = current;
		expect(current).toBe(id);
	}
	const { versions } = await b.remote.listFileVersions(id);
	expect(versions).toHaveLength(3);
	const prior = await b.remote.getBlob(versions[1].contentHash, 0n, "", id);
	expect(prior.length).toBe(body.length + BLOB_OVERHEAD_BYTES);
	b.write(path, await openForLocal(prior));
	await b.sync();
	await a.sync();
	expect(a.read(path)).toBe(body);
});

it("keeps a conflicting local clear when the other device edited the first paragraph", async () => {
	const { a, b } = await devices("isolated-password");
	a.write("x.md", "first\nmiddle\nlast\n");
	await a.sync();
	await b.sync();
	a.write("x.md", "Alice\nmiddle\nlast\n");
	b.write("x.md", "");
	await a.sync();
	await b.sync();
	await a.sync();
	const copies = Object.keys(await b.manifest()).filter(isConflictCopyPath);
	expect(copies).toHaveLength(1);
	for (const client of [a, b]) {
		expect(client.read("x.md")).toBe("Alice\nmiddle\nlast\n");
		expect(client.read(copies[0])).toBe("");
	}
});
