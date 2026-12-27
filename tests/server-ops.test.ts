import { it, expect, afterEach, beforeEach } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync, utimesSync, existsSync } from "node:fs";
import { open, reset } from "../server/auth";
import { start } from "../server/index";
import { backup, verify, collect, usage } from "../server/maintenance";
import { pair, mount } from "./private-fixture";
import { setPlatform, resetPlatform } from "./obsidian-stub";
import { createRemoteVault } from "../src/vault-manager";
import { errorCode } from "../src/remote-connect";
import { sha256Hex } from "../src/sync/content-hash";

let root: string, dir: string, host: Awaited<ReturnType<typeof start>>;
beforeEach(async () => {
	setPlatform({ isMobile: true, isDesktopApp: false });
	root = mkdtempSync(join(tmpdir(), "ink-ops-"));
	dir = join(root, "server");
	host = await start(dir, 0);
});
afterEach(async () => {
	await host.close();
	resetPlatform();
	rmSync(root, { recursive: true, force: true });
});
it("protects auth and signed PUT, rotates pairing independently and revokes devices", async () => {
	const a = await pair(host.url, host.key, "A");
	const b = await pair(host.url, host.key, "B");
	const v = await createRemoteVault(a.client, "ops");
	const hash = await sha256Hex(new Uint8Array([1]));
	const prep = await a.client.syncClient.prepareBlobUpload({ vaultId: BigInt(v.vaultId), hash, size: 1n });
	expect((await fetch(prep.url, { method: "PUT", body: new Uint8Array([2]) })).status).toBe(400);
	expect(existsSync(join(dir, "objects", hash))).toBe(false);
	const db = open(dir);
	const next = reset(db);
	expect(await pair(host.url, host.key, "C").catch(errorCode)).toBe(11003);
	await pair(host.url, next, "C");
	db.prepare("DELETE FROM devices WHERE id=?").run(a.settings.deviceId);
	expect((await fetch(prep.url, { method: "PUT", body: new Uint8Array([1]) })).status).toBe(403);
	expect(await a.client.syncClient.listVaults({}).catch(errorCode)).toBe(11002);
	expect((await b.client.syncClient.listVaults({})).vaults).toHaveLength(1);
	db.exec("DELETE FROM devices");
	db.close();
	expect(await b.client.syncClient.listVaults({}).catch(errorCode)).toBe(11002);
});
it("restores a live backup and keeps historical blobs while collecting old orphans", async () => {
	const a = await pair(host.url, host.key, "A");
	const v = await createRemoteVault(a.client, "ops");
	const client = await mount(root, a, v.vaultId);
	client.write("测试.md", "old");
	await client.sync();
	const old = (await client.manifest())["测试.md"];
	client.write("测试.md", "new contents");
	await client.sync();
	const orphan = "a".repeat(64),
		file = join(dir, "objects", orphan);
	writeFileSync(file, "unused");
	const db = open(dir);
	expect(usage(dir)).toMatchObject({ currentBytes: 12, historyOnlyBytes: 3, unreferencedBytes: 6, missing: 0 });
	expect(collect(db, dir, true)).toBe(0);
	for (const h of [orphan, old.content_hash!]) utimesSync(join(dir, "objects", h), 1, 1);
	expect(collect(db, dir, false)).toBe(1);
	expect(existsSync(file)).toBe(true);
	expect(collect(db, dir, true)).toBe(1);
	expect(existsSync(file)).toBe(false);
	const dest = join(root, "restore");
	await backup(db, dir, dest);
	const linked = join(root, "linked");
	expect(await backup(db, dir, linked, true)).toMatchObject({ objects: 2, bytes: 15 });
	db.close();
	const restored = await start(dest, 0);
	try {
		const b = await mount(root, await pair(restored.url, host.key, "B"), v.vaultId);
		await b.sync();
		expect(b.read("测试.md")).toBe("new contents");
		expect(new TextDecoder().decode(await b.remote.getBlob(old.content_hash!, 0n, "", old.file_id))).toBe(
			"old",
		);
	} finally {
		await restored.close();
	}
	writeFileSync(join(linked, "objects", old.content_hash!), "bad");
	await expect(verify(dir)).rejects.toThrow("Corrupt object");
	await expect(verify(linked)).rejects.toThrow("Corrupt object");
	expect(await verify(dest)).toMatchObject({ objects: 2, bytes: 15 });
	rmSync(join(dir, "objects", old.content_hash!));
	expect(usage(dir).missing).toBe(1);
	writeFileSync(join(dest, "objects", old.content_hash!), "bad");
	await expect(verify(dest)).rejects.toThrow("Corrupt object");
});
