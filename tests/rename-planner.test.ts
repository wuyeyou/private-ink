import { describe, expect, it } from "vitest";
import { nextConflictCopyName, plan } from "../src/sync/planner";
import { createSyncFilter, defaultSelectiveSettings } from "../src/sync/selective";
import type { Entry, Snapshot } from "../src/sync/types";

const old = "原稿.md";
const dest = "定稿.md";
const id = "550e8400-e29b-41d4-a716-446655440001";
const other = "550e8400-e29b-41d4-a716-446655440002";
const original = "a".repeat(64);
const edited = "b".repeat(64);
const third = "c".repeat(64);
const filter = createSyncFilter({
	selective: { ...defaultSelectiveSettings(), excludedFolders: ["private"] },
	configDir: ".obsidian", selfDir: ".obsidian/plugins/private-ink", selfId: "private-ink",
});

function file(hash: string, fileId = id): Entry {
	return { state: "active", kind: 1, content_hash: hash, size: hash === original ? "10" : "15", file_id: fileId };
}

function snap(entries: Snapshot["entries"]): Snapshot {
	return { schema_version: 2, device_id: "desktop", vault_id: "1", base_revision: "7", base_root_hash: original, entries };
}

// Local events are evidence only for the device doing this reconciliation.
// A fresh process can still see the identity in Base but has lost those events.
function scenario(mover: "local" | "remote", from = old, to = dest) {
	const moved = snap({ [from]: { state: "deleted", kind: 1 }, [to]: file(original) });
	const changed = snap({ [from]: file(edited) });
	const modified = new Set<string>();
	const renamed = new Map<string, string>();
	if (mover === "remote") modified.add(from);
	else renamed.set(to, from);
	return {
		deviceId: "desktop", filter, base: snap({ [from]: file(original) }),
		local: mover === "local" ? moved : changed,
		remote: mover === "local" ? changed : moved,
		renameEvidence: { modified, created: new Set<string>(), renamed },
	};
}

describe("跨设备重命名与编辑", () => {
	it("编辑端最后拉取同内容改名也需先写后回收，不重复提交", () => {
		const input = scenario("remote");
		input.local.entries[old] = file(original);
		input.renameEvidence.modified.clear();
		const p = plan(input);
		expect(p.puts).toEqual([]);
		expect(p.deletes).toEqual([]);
		expect(p.apply_actions).toMatchObject([
			{ kind: "write", path: dest },
			{ kind: "trash", path: old, require_written: dest, require_file_id: id },
		]);
	});

	it("改名后旧名被重新占用，保留冲突副本并提示", () => {
		const input = scenario("remote");
		input.remote.entries[old] = file(third, other);
		const p = plan(input);
		expect(p.renameWarnings).toContain(old);
		expect(p.conflict_copies).toHaveLength(1);
		expect(p.target_entries[dest]).toEqual(file(original));
	});

	it("远端先重命名，本地修改传到新路径，先写入再有条件清理源文件", () => {
		const p = plan(scenario("remote"));
		expect(p.target_entries).toEqual({ [old]: { state: "deleted", kind: 1 }, [dest]: file(edited) });
		expect(p.puts).toEqual([{ path: dest, file_id: id, kind: 1, size: "15", content_hash: edited }]);
		expect(p.deletes).toEqual([]);
		expect(p.conflict_copies).toEqual([]);
		expect(p.apply_actions).toMatchObject([
			{ kind: "write", path: dest, content_hash: edited, size: "15" },
			{ kind: "trash", path: old, require_written: dest },
		]);
		expect(p.renameWarnings ?? []).toEqual([]);
	});

	it("远端先修改，本地重命名保留身份并将远端修改写回新路径", () => {
		const p = plan(scenario("local"));
		expect(p.target_entries).toEqual({ [old]: { state: "deleted", kind: 1 }, [dest]: file(edited) });
		expect(p.puts).toEqual([{ path: dest, file_id: id, kind: 1, size: "15", content_hash: edited }]);
		expect(p.deletes).toEqual([old]);
		expect(p.remoteEdits).toEqual(new Set([dest]));
		expect(p.apply_actions).toMatchObject([{ kind: "write", path: dest, content_hash: edited, size: "15" }]);
		expect(p.conflict_copies).toEqual([]);
		expect(p.renameWarnings ?? []).toEqual([]);
	});

	it.each(["local", "remote"] as const)("%s 重命名，无本地事件证据时保留两个路径并提示", mover => {
		const input = scenario(mover);
		input.renameEvidence.modified.clear();
		input.renameEvidence.renamed.clear();
		const p = plan(input);
		expect(p.target_entries[old]).toMatchObject({ state: "active", content_hash: edited });
		expect(p.target_entries[dest]).toMatchObject({ state: "active", content_hash: original });
		expect(p.target_entries[old].file_id).not.toBe(p.target_entries[dest].file_id);
		expect(p.deletes).toEqual([]);
		expect(p.apply_actions.some(a => a.kind === "trash")).toBe(false);
		expect(p.renameWarnings?.length).toBeGreaterThan(0);
	});

	it("旧路径曾被重新创建，不能仅凭继承的身份推断为原文件", () => {
		const input = scenario("remote");
		input.renameEvidence.created.add(old);
		const p = plan(input);
		expect(p.target_entries[old].content_hash).toBe(edited);
		expect(p.target_entries[dest].content_hash).toBe(original);
		expect(p.apply_actions.some(a => a.kind === "trash")).toBe(false);
		expect(p.renameWarnings?.length).toBeGreaterThan(0);
	});

	it("目标位置已有其他文件时保留新旧内容及冲突副本", () => {
		const input = scenario("remote");
		input.local.entries[dest] = file(third, other);
		const p = plan(input);
		expect(p.target_entries[old].content_hash).toBe(edited);
		expect(p.target_entries[dest].content_hash).toBe(original);
		expect(p.conflict_copies).toMatchObject([{ source_path: dest, content_hash: third }]);
		expect(p.target_entries[p.conflict_copies[0].path].content_hash).toBe(third);
		expect(p.apply_actions.some(a => a.kind === "trash")).toBe(false);
	});

	it("相同内容但不同身份的远端新文件不构成重命名", () => {
		const input = scenario("remote");
		input.remote.entries[dest].file_id = other;
		const p = plan(input);
		expect(p.target_entries[old]).toEqual(file(edited));
		expect(p.target_entries[dest]).toEqual(file(original, other));
		expect(p.apply_actions.some(a => a.kind === "trash")).toBe(false);
	});

	it("已收敛的两个副本不会因旧的重命名提示被自动清理", () => {
		const input = scenario("local");
		const settled = { [old]: file(edited, other), [dest]: file(original) };
		const p = plan({ ...input, base: snap(settled), local: snap(settled), remote: snap(settled) });
		expect(p.target_entries).toEqual(settled);
		expect(p.puts).toEqual([]);
		expect(p.deletes).toEqual([]);
		expect(p.apply_actions).toEqual([]);
		expect(p.renameWarnings ?? []).toEqual([]);
	});
});

describe("不自动合并的边界", () => {
	it.each(["local", "remote"] as const)("%s 没有事件提示且只匹配哈希，提示并保留两个不同的身份", mover => {
		const input = scenario(mover);
		input[mover].entries[dest].file_id = other;
		input.renameEvidence.modified.clear();
		input.renameEvidence.renamed.clear();
		const p = plan(input);
		expect(p.target_entries[old]).toEqual(file(edited));
		expect(p.target_entries[dest]).toEqual(file(original, other));
		expect(p.deletes).toEqual([]);
		expect(p.apply_actions.some(a => a.kind === "trash")).toBe(false);
		expect(p.renameWarnings).toEqual(expect.arrayContaining([old, dest]));
	});

	it.each([
		["排除目录", "private/new.md"],
		["非 Markdown", "new.pdf"],
		["冲突副本", nextConflictCopyName(old, "desktop", new Date("2026-06-01T00:00:00Z"), new Set())],
		["仅大小写变化", "原稿.MD"],
	])("%s 不将本地修改迁入目标", (_, path) => {
		const p = plan(scenario("remote", old, path));
		expect(p.target_entries[old].content_hash).toBe(edited);
		expect(p.target_entries[path]).toEqual(file(original));
		expect(p.apply_actions.some(a => a.kind === "trash")).toBe(false);
		expect(p.renameWarnings).toContain(old);
		if (path.startsWith("private/")) expect(p.apply_actions).toEqual([]);
	});

	it.each(["blockedPaths", "remoteOversizedPaths"] as const)("%s 命中远端新路径，保留远端状态且不下载", key => {
		const p = plan({ ...scenario("remote"), [key]: [dest] });
		expect(p.target_entries[old].content_hash).toBe(edited);
		expect(p.target_entries[dest]).toEqual(file(original));
		expect(p.puts.map(m => m.path)).toEqual([old]);
		expect(p.apply_actions).toEqual([]);
		expect(p.renameWarnings).toContain(old);
	});

	it("远端源文件超限时不删除源文件，不重用其身份", () => {
		const p = plan({ ...scenario("local"), remoteOversizedPaths: [old] });
		expect(p.target_entries[old]).toEqual(file(edited));
		expect(p.target_entries[dest].file_id).not.toBe(id);
		expect(p.deletes).toEqual([]);
		expect(p.apply_actions).toEqual([]);
		expect(p.renameWarnings).toContain(old);
	});

	it.each(["base", "local"] as const)("%s 目标存在删除记录时不覆盖其历史", side => {
		const input = scenario("remote");
		input[side].entries[dest] = { state: "deleted", kind: 1 };
		const p = plan(input);
		expect(p.target_entries[old].content_hash).toBe(edited);
		expect(p.target_entries[dest]).toEqual(file(original));
		expect(p.apply_actions.some(a => a.kind === "trash")).toBe(false);
		expect(p.renameWarnings).toContain(old);
	});

	it("改名一端也修改了正文，保留两份修改", () => {
		const input = scenario("local");
		input.local.entries[dest] = file(third);
		const p = plan(input);
		expect(p.target_entries[old]).toEqual(file(edited));
		expect(p.target_entries[dest].content_hash).toBe(third);
		expect(p.target_entries[dest].file_id).not.toBe(id);
		expect(p.deletes).toEqual([]);
		expect(p.renameWarnings).toContain(old);
	});

	it("双方各自改名到不同路径，保留两个新路径", () => {
		const input = scenario("local");
		input.remote.entries = { [old]: { state: "deleted" }, "另一版.md": file(original) };
		const p = plan(input);
		expect(p.target_entries["另一版.md"]).toEqual(file(original));
		expect(p.target_entries[dest].content_hash).toBe(original);
		expect(p.target_entries[dest].file_id).not.toBe(id);
		expect(p.deletes).toEqual([]);
		expect(p.renameWarnings).toEqual(expect.arrayContaining([old, dest, "另一版.md"]));
	});
});
