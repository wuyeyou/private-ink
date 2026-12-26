// Kill only our child process, on a kernel-assigned loopback port, in its
// own temporary database. Do not read production env or require a prior build.
import { fork } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { expect, it, vi } from "vitest";
import { start } from "../server/index";
import { verify } from "../server/maintenance";
import { createRemoteVault } from "../src/vault-manager";
import { sha256Hex } from "../src/sync/content-hash";
import { resetPlatform, setPlatform } from "./obsidian-stub";
import { mount, pair } from "./private-fixture";

it("recovers durable commits and removes partial uploads after SIGKILL during a PUT", async () => {
	const root = mkdtempSync(join(tmpdir(), "private-ink-kill-"));
	const dir = join(root, "server");
	const objects = join(dir, "objects");
	const startup = join(root, "child.cjs");
	setPlatform({ isMobile: true, isDesktopApp: false });
	try {
		await build({
			stdin: {
				contents: 'import {start} from "./server/index"; start(process.argv[2], 0).then(({url,key}) => process.send({url,key}));',
				resolveDir: process.cwd(),
			},
			bundle: true, platform: "node", target: "node24", outfile: startup,
		});
		const child = fork(startup, [dir], { execArgv: [], env: {} });
		const exit = once(child, "exit");
		try {
			const [{ url, key }] = await Promise.race([
				once(child, "message"),
				exit.then(() => { throw new Error("test server failed to start"); }),
			]);
			const first = await pair(url, key, "one");
			const second = await pair(url, key, "two");
			const { vaultId } = await createRemoteVault(first.client, "durability");
			const a = await mount(root, first, vaultId);
			a.write("file.md", "before");
			await a.sync();
			a.write("file.md", "committed");
			await a.sync();
			const head = await a.remote.getHead();
			const data = new Uint8Array(65536);
			const hash = await sha256Hex(data);
			const grant = await a.client.syncClient.prepareBlobUpload({ vaultId: BigInt(vaultId), hash, size: BigInt(data.length) });
			const req = request(new URL(grant.url, url), { method: "PUT", headers: { "Content-Length": data.length } });
			req.on("error", () => { /* expected reset on server death */ });
			try {
				req.write(data.subarray(0, 8192));
				await vi.waitFor(() => expect(readdirSync(objects).some(f => f.endsWith(".part"))).toBe(true));
				child.kill("SIGKILL");
				expect(await exit).toEqual([null, "SIGKILL"]);
			} finally {
				req.destroy();
			}
			expect(readdirSync(objects).some(f => f.endsWith(".part"))).toBe(true);
			const restarted = await start(dir, Number(new URL(url).port));
			try {
				expect(restarted.url).toBe(url);
				expect(readdirSync(objects).some(f => f.endsWith(".part"))).toBe(false);
				await verify(dir);
				const b = await mount(root, second, vaultId);
				expect(await b.remote.hasBlobs([hash])).toEqual(new Set());
				expect(await b.remote.getHead()).toEqual(head);
				await b.sync();
				expect(b.read("file.md")).toBe("committed");
				const id = (await b.manifest())["file.md"].file_id!;
				const versions = (await b.remote.listFileVersions(id)).versions;
				expect(versions).toHaveLength(2);
				expect(Buffer.from(await b.remote.getBlob(versions[1].contentHash, 0n, "", id)).toString()).toBe("before");
				b.write("next.md", "after restart");
				await b.sync();
				await a.sync();
				expect(a.read("next.md")).toBe("after restart");
			} finally {
				await restarted.close();
			}
		} finally {
			if (!child.killed && child.exitCode === null) child.kill("SIGKILL");
			await exit;
		}
	} finally {
		resetPlatform();
		rmSync(root, { recursive: true, force: true });
	}
}, 15000);
