// Only Obsidian's host APIs are substituted. Each device has its own on-disk
// vault, index, access token, sync-base, pending log and staging directory.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { expect } from "vitest";
import { TFile, TFolder, type Plugin } from "obsidian";
import { AuthManager } from "../src/auth";
import { SessionStore } from "../src/session-store";
import { RemoteClient } from "../src/remote-connect";
import { version } from "../manifest.json";
import { DEFAULT_SETTINGS } from "../src/types";
import { BaseStore } from "../src/sync/base-store";
import { LocalSnapshotBuilder } from "../src/sync/local-snapshot";
import { PendingStore } from "../src/sync/pending-store";
import { SnapshotRemote } from "../src/sync/remote";
import { ReconcileSession, type SyncStatus } from "../src/sync/session";

const pluginId = "private-ink";
export const pluginDir = ".obsidian/plugins/" + pluginId;

function filesystem(root: string) {
	function abs(path: string) {
		const full = resolve(root, path);
		if (full !== root && !full.startsWith(root + sep)) throw new Error("outside test vault");
		return full;
	}
	mkdirSync(abs(pluginDir), { recursive: true });

	function stat(path: string) {
		const s = statSync(abs(path), { throwIfNoEntry: false });
		return s && { type: s.isDirectory() ? "folder" : "file", size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs };
	}
	function index(path: string) {
		const s = stat(path);
		if (!s || path.startsWith(".")) return null;
		return Object.assign(s.type === "folder" ? new TFolder() : new TFile(), { path, stat: s });
	}
	const getAllLoadedFiles = () => readdirSync(root, { recursive: true, encoding: "utf8" })
		.map(index).filter((f) => f !== null);
	const remove = async (path: string) => rmSync(abs(path));
	const adapter = {
		exists: async (path: string) => existsSync(abs(path)),
		stat: async (path: string) => stat(path) ?? null,
		read: async (path: string) => readFileSync(abs(path), "utf8"),
		readBinary: async (path: string) => Uint8Array.from(readFileSync(abs(path))).buffer,
		write: async (path: string, value: string) => writeFileSync(abs(path), value),
		writeBinary: async (path: string, value: ArrayBuffer) => writeFileSync(abs(path), new Uint8Array(value)),
		mkdir: async (path: string) => mkdirSync(abs(path)),
		rename: async (from: string, to: string) => renameSync(abs(from), abs(to)),
		remove,
		rmdir: async (path: string) => rmSync(abs(path), { recursive: true }),
		list: async (path: string) => {
			const files: string[] = [], folders: string[] = [];
			for (const dirent of readdirSync(abs(path), { withFileTypes: true })) {
				(dirent.isDirectory() ? folders : files).push(join(path, dirent.name));
			}
			return { files, folders };
		},
	};
	const vault = {
		trash: (f: TFile, system: boolean) => { expect(system).toBe(false); return remove(f.path); },
		adapter, configDir: ".obsidian", getAllLoadedFiles,
		getFiles: () => getAllLoadedFiles().filter((f) => f instanceof TFile),
		getAbstractFileByPath: index,
		getFileByPath: (path: string) => {
			const f = index(path);
			return f instanceof TFile ? f : null;
		},
	};
	const app = { vault, workspace: { getLeavesOfType: () => [] }, fileManager: { trashFile: (f: TFile) => remove(f.path) } };
	const plugin = { app, manifest: { id: pluginId, dir: pluginDir } } as unknown as Plugin;
	return { abs, plugin };
}

export async function pair(baseUrl: string, code: string, email: string) {
	const settings = { ...structuredClone(DEFAULT_SETTINGS), baseUrl, deviceId: crypto.randomUUID(), pluginVersion: version,
		onUnauthenticated: async () => false };
	const client = new RemoteClient(() => settings);
	client.rebuild(baseUrl);
	const store = new SessionStore(null, settings.deviceId);
	const auth = new AuthManager(settings, client, () => store.captureFrom(settings), () => store.snapshot());
	settings.onUnauthenticated = () => auth.refresh();
	await auth.login(email, code);
	const remote = new SnapshotRemote(client, () => settings);
	return { settings, client, remote, store, auth };
}

export async function mount(root: string, account: Awaited<ReturnType<typeof pair>>, vaultId: string, profileId = account.settings.deviceId) {
	const { remote, settings } = account;
	settings.vaultId = vaultId;
	const { abs, plugin } = filesystem(join(root, settings.deviceId));
	const baseStore = new BaseStore(plugin, settings.deviceId);
	const pendingStore = new PendingStore(plugin);
	await baseStore.load(vaultId);
	await pendingStore.load();
	let status: SyncStatus;
	const warnings: string[][] = [];
	const session = new ReconcileSession({
		profileId: () => profileId, app: plugin.app, getSettings: () => settings, remote, localBuilder: new LocalSnapshotBuilder(),
		pluginDir, pluginId, caseInsensitive: false, baseStore, pendingStore,
		isAutoSyncEnabled: () => false,
		notifyRenameConflict: paths => { warnings.push([...paths]); },
		onStatus: (s) => { status = s; },
	});
	await session.loadLocalChanges();
	return {
		...account, abs, vaultApi: plugin.app.vault, warnings, session, pendingStore, baseStore, status: () => status,
		read: (path: string) => readFileSync(abs(path), "utf8"),
		write(path: string, value: string | Uint8Array) {
			const existed = existsSync(abs(path));
			mkdirSync(dirname(abs(path)), { recursive: true });
			writeFileSync(abs(path), value);
			if (existed) session.addModified(path);
			else session.addCreated(path);
		},
		move(from: string, to: string) {
			mkdirSync(dirname(abs(to)), { recursive: true });
			renameSync(abs(from), abs(to));
			session.addDirtyRename(from, to);
		},
		remove(path: string) {
			rmSync(abs(path), { recursive: true });
			session.addConfirmedDelete(path);
		},
		async sync(message = "") {
			const run = session.requestManualRun(message);
			expect(run).not.toBeNull();
			await run;
			expect(status.lastError).toBe("");
			expect(status.blockedPaths).toEqual([]);
			expect(status.allSynced).toBe(true);
			return status;
		},
		async manifest() {
			const head = (await remote.getHead())!;
			return (await remote.getManifest(head.revision, head.rootHash, head.pathEncryptionVersion)).entries;
		},
	};
}
