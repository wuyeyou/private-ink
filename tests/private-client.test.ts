import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App } from "obsidian";
import { expect, it, vi } from "vitest";

import { start } from "../server";
import PrivateInkPlugin from "../src/index";
import { DEFAULT_SETTINGS } from "../src/types";
import { RemoteClient, errorCode } from "../src/remote-connect";
import { loadProfile, serverOrigin, transferUrl } from "../src/private-server";
import { SessionStore } from "../src/session-store";
import { AuthManager } from "../src/auth";

it("accepts HTTPS origins and loopback, denies cleartext and foreign storage", () => {
	expect(serverOrigin("https://ink.example:443/api/")).toBe("https://ink.example");
	expect(serverOrigin("http://127.0.0.1:8100")).toBe("http://127.0.0.1:8100");
	for (const unsafe of ["", "http://ink.example", "https://user@ink.example", "https://ink.example/?token=a",
		"https://ink.example/other", "file:///api", "http://localhost.example"]) {
		expect(() => serverOrigin(unsafe)).toThrow();
	}
	const base = "https://ink.example/api";
	expect(transferUrl("/api/objects/abc", base)).toBe(base + "/objects/abc");
	for (const raw of ["https://foreign.example/a", "http://ink.example/a", "//foreign.example/a", "https://ink.example:999/a"]) {
		expect(() => transferUrl(raw, base)).toThrow();
	}
});

it("unconfigured and disabled services fail before any network access", async () => {
	const fetcher = vi.spyOn(globalThis, "fetch");
	try {
		const config = { ...DEFAULT_SETTINGS, baseUrl: "", pluginVersion: "0.1.0", onUnauthenticated: async () => false };
		const client = new RemoteClient(() => config);
		await expect(client.syncClient.listVaults({})).rejects.toThrow();
		config.baseUrl = "https://ink.example/api";
		client.rebuild(config.baseUrl);
		await expect(client.userClient.sendCode({})).rejects.toThrow();
		await expect(client.userClient.createWebLoginTicket({})).rejects.toThrow();
		expect(client).not.toHaveProperty("subscriptionClient");
		expect(fetcher).not.toHaveBeenCalled();
	} finally {
		fetcher.mockRestore();
	}
});

it("pairs two independent real services and isolates bindings, device IDs and credentials after switching", async () => {
	const root = mkdtempSync(join(tmpdir(), "ink-profiles-"));
	const first = await start(join(root, "a"), 0);
	const second = await start(join(root, "b"), 0);
	const values = new Map<string, string>();
	const storage = {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	};
	vi.stubGlobal("localStorage", storage);
	try {
		const app = {
			saveLocalStorage: (k: string, v: unknown) => storage.setItem(k, JSON.stringify(v)),
			loadLocalStorage: (k: string) => JSON.parse(storage.getItem(k) ?? "null"),
		} as unknown as App;
		const profile = loadProfile(app);
		const store = new SessionStore(storage, profile.id);
		store.ensureDeviceId();
		const settings = { ...DEFAULT_SETTINGS };
		store.applyTo(settings);
		const plugin = Object.create(PrivateInkPlugin.prototype) as PrivateInkPlugin;
		const client = new RemoteClient(() => ({
			...settings, baseUrl: plugin.baseUrl, pluginVersion: "0.1.0", onUnauthenticated: async () => false,
		}));
		const saveData = vi.fn(async (_data: unknown) => {});
		const auth = new AuthManager(settings, client, () => store.captureFrom(settings), () => store.snapshot());
		Object.assign(plugin, { writes: new Set(), app, manifest: { version: "0.1.0" }, profile, settings, client, auth,
			sessionStore: store, saveData, localHint: { unload: vi.fn() }, session: { dispose: vi.fn() }, poller: { dispose: vi.fn() } });
		expect(await plugin.pair(first.url, "工作电脑", first.key)).toBe(true);
		expect(settings.email).toBe("工作电脑");
		expect((await client.syncClient.listVaults({})).serverE2eeVersion).toBe(2);
		settings.vaultId = "1";
		settings.vaultName = "A";
		settings.vaultOwner = { vaultId: "1", email: "工作电脑" };
		await plugin.saveSettings();
		expect(Object.keys(saveData.mock.calls[0][0] as object).sort()).toEqual(["autoSync", "debugLog", "selective"]);
		const previous = loadProfile(app);
		expect(previous.binding?.vaultId).toBe("1");
		const restored = new SessionStore(storage, previous.id);
		restored.load();
		expect(restored.snapshot()).toEqual(store.snapshot());
		await auth.logout();
		const failure = await plugin.pair(second.url, "B", "invalid").catch(errorCode);
		expect(failure).toBe(11003);
		expect(loadProfile(app)).toEqual(previous);
		expect(await plugin.pair(second.url, "B", second.key)).toBe(false);
		const next = loadProfile(app);
		expect(next.origin).toBe(serverOrigin(second.url));
		expect(next.id).not.toBe(previous.id);
		expect(next.binding).toBeUndefined();
		const switched = new SessionStore(storage, next.id);
		switched.load();
		expect(switched.snapshot().deviceId).not.toBe(settings.deviceId);
		expect(switched.snapshot().accessToken).toBeTruthy();
		await expect(plugin.saveSettings()).rejects.toThrow("已切换");
		expect(loadProfile(app)).toEqual(next);
		for (const key of [first.key, second.key]) expect([...values.values()].join("")).not.toContain(key);
	} finally {
		vi.unstubAllGlobals();
		await first.close();
		await second.close();
		rmSync(root, { recursive: true, force: true });
	}
});
