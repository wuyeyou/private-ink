// 只接受有本地事件佐证的单文件改名 + 异端正文修改。哈希相同只能用于提醒，不能证明身份。
import { isConflictCopyPath } from "../excludes";
import { KIND_FILE, type Entry, type Snapshot } from "./types";
import type { PlanInput } from "./planner";

export interface RenameEvidence {
	replaced?: ReadonlySet<string>;
	/** 即使当前内容已不匹配也可用于提示，不能参与身份继承。 */
	possibleMoves?: ReadonlyMap<string, string>;
	modified: ReadonlySet<string>;
	created: ReadonlySet<string>;
	renamed: ReadonlyMap<string, string>;
}

interface RenameEdit {
	from: string;
	to: string;
	localMove: boolean;
	applyOnly: boolean;
	edited: Entry;
}

function index(snapshot: Snapshot, base: Snapshot) {
	const owners = new Map<string, string | null>();
	const additions = new Map<string, string>();
	for (const [path, entry] of Object.entries(snapshot.entries)) {
		if (entry.state !== "active") continue;
		const id = entry.file_id;
		if (id) owners.set(id, owners.has(id) ? null : path);
		if (entry.content_hash && !base.entries[path]) additions.set(entry.content_hash, path);
	}
	return { owners, additions };
}

function file(e?: Entry): e is Entry & { content_hash: string; file_id: string; size: string } {
	return e?.state === "active" && (e.kind ?? KIND_FILE) === KIND_FILE && !!e.content_hash &&
		!!e.file_id && e.size !== undefined && !e.out_of_scope;
}

export function findRenameEdits(input: PlanInput, unavailable: (path: string) => boolean) {
	const { base, local, remote, renameEvidence: events } = input;
	const pairs: RenameEdit[] = [];
	const warnings = new Set<string>();
	if (!base || !events) return { pairs, warnings };
	const original = index(base, base).owners;
	const left = index(local, base);
	const right = index(remote, base);
	const eligible = (p: string) => /\.md$/i.test(p) && !isConflictCopyPath(p) &&
		!input.filter?.isConfigPath(p) && !unavailable(p) && !events.created.has(p) &&
		!input.confirmedDeletePaths?.has(p);
	for (const [from, b] of Object.entries(base.entries)) {
		if (!file(b)) continue;
		const id = b.file_id;
		const l = local.entries[from], r = remote.entries[from];
		const lp = left.owners.get(id), rp = right.owners.get(id);
		const localMove = l?.state === "deleted";
		const remoteMove = r?.state === "deleted";
		if (localMove && remoteMove) {
			if (lp && rp && lp !== rp) {
				warnings.add(from);
				warnings.add(lp);
				warnings.add(rp);
			}
			continue;
		}
		if (!localMove && !remoteMove) {
			// 改名后旧名又被占用，不能将替代文件与另一端的正文做三方合并。
			if (file(l) && file(r) && l.content_hash !== b.content_hash && r.content_hash !== b.content_hash &&
				l.content_hash !== r.content_hash) {
				const candidate = left.additions.get(b.content_hash) ?? right.additions.get(b.content_hash);
				if (candidate || l.file_id !== id || r.file_id !== id || events.created.has(from)) {
					warnings.add(from);
					if (candidate) warnings.add(candidate);
				}
			}
			continue;
		}
		const edited = localMove ? r : l;
		if (!file(edited)) continue;
		// 修改先提交时，编辑端最后看到的只是一次同内容改名。也必须先写后回收，
		// 否则系统回收站静默失败会在下一轮复活旧路径。此时不新增任何远端操作。
		const applyOnly = edited.content_hash === b.content_hash;
		if (applyOnly && (localMove || !rp || edited.size !== b.size)) continue;
		const moving = localMove ? local : remote;
		const other = localMove ? remote : local;
		const to = localMove ? lp : rp;
		if (!to) {
			// 无身份继承的“删除 + 新建”可能是丢失 rename 事件。普通删除仍按修改胜处理。
			const hint = localMove && events.possibleMoves?.get(from);
			const possible = hint && file(local.entries[hint]) ? hint :
				(localMove ? left : right).additions.get(b.content_hash);
			if (possible || to === null) {
				warnings.add(from);
				if (possible) warnings.add(possible);
			}
			continue;
		}
		const moved = moving.entries[to];
		if (original.get(id) !== from || (localMove ? rp : lp) !== from ||
			edited.file_id !== id || !file(moved) || moved.content_hash !== b.content_hash ||
			moved.size !== b.size || base.entries[to] || other.entries[to] ||
			from.toLowerCase() === to.toLowerCase() || !eligible(from) || !eligible(to) ||
			(localMove ? events.renamed.get(to) !== from : !applyOnly && !events.modified.has(from))) {
			if (applyOnly && !events.replaced?.has(from)) continue;
			warnings.add(from);
			warnings.add(to);
			continue;
		}
		pairs.push({ from, to, localMove, applyOnly, edited });
	}
	return { pairs, warnings };
}
