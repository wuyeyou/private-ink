// Run only with the temporary, isolated server provisioned by smoke.sh.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect } from "vitest";
import { mount, pair } from "../tests/private-fixture";
import { setPlatform } from "../tests/obsidian-stub";
import { createVaultKey } from "../src/crypto/vault-crypto";
import { vaultKeys } from "../src/crypto/vault-key-store";
import { createRemoteVault } from "../src/vault-manager";
it("syncs via isolated cloud service over the configured transport", async () => {
	const root = mkdtempSync(join(tmpdir(), "ink-smoke-"));
	try {
		setPlatform({ isMobile: true, isDesktopApp: false });
		const url = process.env.SMOKE_URL ?? "http://127.0.0.1:18732/api";
		const key = process.env.SMOKE_KEY!;
		const a = await pair(url, key, "smoke1"),
			b = await pair(url, key, "smoke2");
		const password = crypto.randomUUID();
		const v = await createRemoteVault(a.client, "smoke", (await createVaultKey(password)).params, true);
		for (const device of [a, b]) {
			vaultKeys.reset();
			vaultKeys.configure(null, device.settings.deviceId);
			vaultKeys.syncRemote(v);
			vaultKeys.setParams(v.vaultId, v.keyParams);
			await vaultKeys.unlock(password);
			const d = await mount(root, device, v.vaultId);
			if (device === a) d.write("云端测试/字.md", "private-ink");
			await d.sync();
			expect(d.read("云端测试/字.md")).toBe("private-ink");
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
