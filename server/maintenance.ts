import {
	createReadStream,
	readdirSync,
	statSync,
	statfsSync,
	unlinkSync,
	mkdirSync,
	linkSync,
	copyFileSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { buildTree, type Entry } from "../src/sync/merkle";

function referenced(db: DatabaseSync) {
	return new Set(
		db
			.prepare("SELECT hash FROM changes WHERE hash<>'' UNION SELECT hash FROM entries WHERE hash<>''")
			.all()
			.map((r) => String(r.hash)),
	);
}
// Logical byte counts only. A historical object still in use belongs to current.
export function usage(dir: string) {
	const db = new DatabaseSync(join(dir, "ink.db"), { readOnly: true });
	try {
		db.exec("BEGIN");
		const current = new Set(db.prepare("SELECT DISTINCT hash FROM entries WHERE hash<>''").all().map(r => String(r.hash)));
		const refs = referenced(db);
		const stats = { currentBytes: 0, historyOnlyBytes: 0, unreferencedBytes: 0,
			objects: 0, missing: 0, temporaryFiles: 0, availableBytes: 0 };
		for (const hash of readdirSync(join(dir, "objects"))) {
			if (hash.endsWith(".part")) stats.temporaryFiles++;
			if (!/^[a-f0-9]{64}$/.test(hash)) continue;
			const file = statSync(join(dir, "objects", hash), { throwIfNoEntry: false });
			if (!file?.isFile()) continue;
			stats.objects++;
			if (!refs.delete(hash)) stats.unreferencedBytes += file.size;
			else if (current.has(hash)) stats.currentBytes += file.size;
			else stats.historyOnlyBytes += file.size;
		}
		stats.missing = refs.size;
		const disk = statfsSync(dir);
		stats.availableBytes = disk.bavail * disk.bsize;
		return stats;
	} finally {
		db.close();
	}
}

export async function verify(dir: string) {
	const start = performance.now();
	let objects = 0, bytes = 0;
	const db = new DatabaseSync(join(dir, "ink.db"), { readOnly: true });
	try {
		db.exec("BEGIN");
		if (
			db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
			db.prepare("PRAGMA foreign_key_check").get()
		)
			throw Error("SQLite integrity failure");
		const vaults = db.prepare("SELECT id,root,pathMode FROM vaults");
		vaults.setReadBigInts(true);
		for (const v of vaults.all()) {
			const entries: Record<string, Entry> = Object.create(null) as Record<string, Entry>;
			for (const r of db.prepare("SELECT path,data FROM entries WHERE vault=?").iterate(v.id))
				entries[String(r.path)] = JSON.parse(String(r.data)) as Entry;
			if ((await buildTree(entries, !!v.pathMode).rootHash) !== v.root) throw Error("Invalid snapshot");
		}
		for (const h of referenced(db)) {
			if (!/^[a-f0-9]{64}$/.test(h)) throw Error("Invalid reference");
			const sum = createHash("sha256");
			for await (const chunk of createReadStream(join(dir, "objects", h)) as AsyncIterable<Buffer>) {
				sum.update(chunk);
				bytes += chunk.length;
			}
			objects++;
			if (sum.digest("hex") !== h) throw Error("Corrupt object");
		}
		return { objects, bytes, verifyMs: Math.round(performance.now() - start) };
	} finally {
		db.close();
	}
}
export async function backup(db: DatabaseSync, dir: string, dest: string, link = false) {
	mkdirSync(dest, { mode: 0o700 });
	mkdirSync(join(dest, "objects"));
	db.prepare("VACUUM INTO ?").run(join(dest, "ink.db"));
	const snapshot = new DatabaseSync(join(dest, "ink.db"));
	try {
		for (const h of referenced(snapshot)) {
			if (!/^[a-f0-9]{64}$/.test(h)) throw Error("Invalid reference");
			(link ? linkSync : copyFileSync)(join(dir, "objects", h), join(dest, "objects", h));
		}
	} finally {
		snapshot.close();
	}
	return verify(dest);
}
export function collect(db: DatabaseSync, dir: string, apply: boolean) {
	db.exec("BEGIN IMMEDIATE");
	try {
		const keep = referenced(db);
		let count = 0;
		for (const h of readdirSync(join(dir, "objects"))) {
			const f = join(dir, "objects", h);
			if (!/^[0-9a-f]{64}$/.test(h) || keep.has(h) || Date.now() - statSync(f).mtimeMs < 7 * 86400000)
				continue;
			count++;
			if (apply) unlinkSync(f);
		}
		return count;
	} finally {
		db.exec("ROLLBACK");
	}
}
