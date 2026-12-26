import type { App } from "obsidian";
import { afterEach, expect, it, vi } from "vitest";

import { createVaultKey } from "../src/crypto/vault-crypto";
import { sealForRemote, vaultKeys } from "../src/crypto/vault-key-store";
import { Applier, ApplyBlockedError } from "../src/sync/applier";
import type { SnapshotRemote } from "../src/sync/remote";
import type { ApplyAction } from "../src/sync/types";

const source = "旧名.md";
const target = "新名.md";
const note = new TextEncoder().encode("写入目标并校验后才可丢弃源文件");
const changed = new TextEncoder().encode("用户的改动");

afterEach(() => vaultKeys.reset());

async function fixture() {
	const { hash, bytes } = await sealForRemote(note);
	const disk = new Map<string, Uint8Array>([[source, note]]);
	const readBinary = vi.fn(async (path: string) => {
		const content = disk.get(path);
		if (!content) throw Object.assign(new Error("missing"), { code: "ENOENT" });
		return Uint8Array.from(content).buffer;
	});
	const writeBinary = vi.fn(async (path: string, content: ArrayBuffer) => {
		disk.set(path, new Uint8Array(content));
	});
	const trashFile = vi.fn(async (file: { path: string }) => { disk.delete(file.path); });
	const app = {
		vault: {
			trash: trashFile,
			getFileByPath: (path: string) => disk.has(path) ? { path } : null,
			adapter: { exists: async (path: string) => disk.has(path), readBinary, writeBinary },
		},
		fileManager: { trashFile: vi.fn() },
	} as unknown as App;
	const getBlob = vi.fn(async () => bytes);
	const applier = new Applier(app, { getBlob } as unknown as SnapshotRemote, ".private-ink");
	const write: ApplyAction = { kind: "write", path: target, content_hash: hash, size: String(note.length), expected_absent: true };
	const trash: ApplyAction = { kind: "trash", path: source, content_hash: "", size: "0", expected_hash: hash, require_written: target };
	const args = {
		actions: [write, trash], conflicts: [], isMobile: false,
		expectedRevision: 3n, expectedRootHash: "root", expectedHashes: new Map([[source, hash]]),
		expectedAbsent: new Set([target]), onSkipped: vi.fn(),
	};
	return { disk, readBinary, writeBinary, trashFile, getBlob, applier, write, trash, args };
}

it.each([true, false])("verifies both paths using the correct remote hash, encrypted=%s", async (encrypted) => {
	if (encrypted) {
		const password = "test-password-123";
		const { params } = await createVaultKey(password);
		vaultKeys.configure(null, "test-rename");
		vaultKeys.syncRemote({ vaultId: "7", encrypted: true, keyVersion: "1" });
		vaultKeys.setParams("7", params);
		await vaultKeys.unlock(password);
	}
	const f = await fixture();
	expect(await f.applier.applyPlan(f.args)).toEqual([]);
	expect(f.disk.get(target)).toEqual(note);
	expect(f.disk.has(source)).toBe(false);
	expect(f.readBinary.mock.calls.map(([path]) => path)).toEqual([target, source]);
	expect(f.trashFile).toHaveBeenCalledOnce();
	expect(f.trashFile).toHaveBeenCalledWith({ path: source }, false);
	// Replaying after trash completed must not write or delete twice.
	expect(await f.applier.applyPlan(f.args)).toEqual([]);
	expect(f.writeBinary).toHaveBeenCalledOnce();
	expect(f.trashFile).toHaveBeenCalledOnce();
});

it("replays safely after a crash between write and trash", async () => {
	const f = await fixture();
	f.disk.set(target, note);
	expect(await f.applier.applyPlan(f.args)).toEqual([]);
	expect(f.writeBinary).not.toHaveBeenCalled();
	expect(f.readBinary.mock.calls.map(([path]) => path)).toEqual([target, target, source]);
	expect(f.disk.has(source)).toBe(false);
});

it.each(["filtered", "late", "missing expected_hash", "missing snapshot", "different hash", "alias", "empty target"])(
	"preserves the source for incomplete or unsafe pending actions: %s", async (mode) => {
		const f = await fixture();
		f.disk.set(target, note);
		if (mode === "filtered") f.args.actions = [f.trash];
		if (mode === "late") f.args.actions.reverse();
		if (mode === "missing expected_hash") delete f.trash.expected_hash;
		if (mode === "missing snapshot") f.args.expectedHashes.clear();
		if (mode === "different hash") {
			f.trash.expected_hash = (await sealForRemote(changed)).hash;
			f.args.expectedHashes.set(source, f.trash.expected_hash);
			f.disk.set(source, changed);
		}
		if (mode === "alias") f.trash.require_written = f.write.path = source;
		if (mode === "empty target") f.trash.require_written = "";
		const original = f.disk.get(source);
		expect(await f.applier.applyPlan(f.args)).toContain(source);
		expect(f.args.onSkipped).toHaveBeenCalledWith(source);
		expect(f.trashFile).not.toHaveBeenCalled();
		expect(f.disk.get(source)).toEqual(original);
	},
);

it.each(["download", "target created", "target removed", "target changed", "target unreadable", "source changed", "source unreadable"])(
	"keeps the original when an action cannot be verified: %s", async (mode) => {
		const f = await fixture();
		if (mode === "download") f.getBlob.mockRejectedValue(new Error("offline"));
		if (mode === "target created") f.disk.set(target, changed);
		if (mode === "target removed") f.writeBinary.mockImplementation(async () => {});
		if (mode === "target changed") f.writeBinary.mockImplementation(async () => { f.disk.set(target, changed); });
		if (mode === "target unreadable") f.readBinary.mockRejectedValueOnce(new Error("EACCES"));
		if (mode === "source changed") f.disk.set(source, changed);
		if (mode === "source unreadable") f.readBinary.mockResolvedValueOnce(note.buffer).mockRejectedValueOnce(new Error("EACCES"));
		const skipped = await f.applier.applyPlan(f.args);
		expect(skipped).toContain(source);
		if (!mode.startsWith("source")) expect(skipped).toContain(target);
		expect(f.disk.get(source)).toEqual(mode === "source changed" ? changed : note);
		if (mode === "target created") expect(f.disk.get(target)).toEqual(changed);
		expect(f.trashFile).not.toHaveBeenCalled();
	},
);

it("retains pending on a busy write and never uses an earlier batch's success", async () => {
	const f = await fixture();
	await f.applier.applyPlan({ ...f.args, actions: [f.write] });
	expect(await f.applier.applyPlan({ ...f.args, actions: [f.trash] })).toEqual([source]);
	f.disk.delete(target);
	f.writeBinary.mockRejectedValue(Object.assign(new Error("busy"), { code: "EBUSY" }));
	f.args.onSkipped.mockClear();
	await expect(f.applier.applyPlan(f.args)).rejects.toBeInstanceOf(ApplyBlockedError);
	expect(f.args.onSkipped).toHaveBeenCalledWith(source);
	expect(f.disk.get(source)).toEqual(note);
	expect(f.trashFile).not.toHaveBeenCalled();
});

it("does not interpret unknown pending actions as successful writes", async () => {
	const f = await fixture();
	Object.assign(f.write, { kind: "unknown" });
	expect(await f.applier.applyPlan(f.args)).toEqual([target, source]);
	expect(f.writeBinary).not.toHaveBeenCalled();
	expect(f.trashFile).not.toHaveBeenCalled();
});

it("does not trash a TFile that moved while the source was being hashed", async () => {
	const f = await fixture();
	const moved = { path: source };
	const app = {
		vault: {
			getFileByPath: (path: string) => path === source ? moved : null,
			adapter: {
				exists: async () => false, writeBinary: f.writeBinary,
				readBinary: async (path: string) => {
					if (path === source) moved.path = target;
					return f.readBinary(path);
				},
			},
		},
		fileManager: { trashFile: f.trashFile },
	} as unknown as App;
	const applier = new Applier(app, { getBlob: f.getBlob } as unknown as SnapshotRemote, ".private-ink");
	expect(await applier.applyPlan(f.args)).toEqual([source]);
	expect(f.trashFile).not.toHaveBeenCalled();
});

it("rejects a silently ineffective trash operation so the old path does not re-upload", async () => {
	const f = await fixture();
	f.trashFile.mockResolvedValueOnce(undefined);
	await expect(f.applier.applyPlan(f.args)).rejects.toThrow("旧路径仍存在");
	expect(f.disk.get(source)).toEqual(note);
	expect(f.disk.get(target)).toEqual(note);
	expect(await f.applier.applyPlan(f.args)).toEqual([]);
	expect(f.disk.has(source)).toBe(false);
});
