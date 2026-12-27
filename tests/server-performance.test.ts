import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { syncService } from "../server/sync";
import { buildTree, type Entry } from "../src/sync/merkle";
import { CommitSnapshotRequestSchema, GetManifestRequestSchema } from "../src/gen/proto/sync/sync.ext_pb";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

// Synthetic opaque paths, no network or real vault. Compare the same input on both tags.
it.skipIf(!process.env.INK_BENCH)("measures empty commits and manifest event-loop stalls", async () => {
	const db = new DatabaseSync(":memory:");
	try {
		const api = syncService(db, () => undefined, code => { throw Error(String(code)); }, 1024n);
		db.exec("INSERT INTO vaults(id,name,root,pathMode) VALUES(1,'bench','',1)");
		const save = db.prepare("INSERT INTO entries(vault,path,data) VALUES(1,?,?)");
		const entries: Record<string, Entry> = {};
		let i = 0;
		for (const count of [1000, 5000, 10000]) {
			for (; i < count; i++) {
				const path = hash("path" + i);
				entries[path] = { state: "active", kind: 1, size: "4096", file_id: hash("id" + i).slice(0, 36),
					content_hash: hash("body" + i), enc_path: hash("encrypted" + i) };
				save.run(path, JSON.stringify(entries[path]));
			}
			const root = await buildTree(entries, true).rootHash;
			db.prepare("UPDATE vaults SET root=?").run(root);
			const head = { vaultId: 1n, expectedRevision: 0n, expectedRootHash: root };
			const commit = create(CommitSnapshotRequestSchema, { ...head, targetRootHash: root });
			const request = create(GetManifestRequestSchema, head);
			for (let round = 0; round < 3; round++) {
				const start = performance.now();
				expect((await api.commitSnapshot(commit)).changed).toBe(false);
				const t = performance.now();
				const firstTurn = new Promise<number>(resolve => setTimeout(() => resolve(performance.now() - t), 0));
				const result = await api.getManifest(request);
				const elapsed = performance.now() - t;
				const stall = await firstTurn;
				const json = JSON.parse(gunzipSync(result.manifestJson).toString());
				expect(json.root_hash).toBe(root);
				expect(Object.keys(json.entries)).toHaveLength(count);
				console.log("BENCH", count, round, (t - start).toFixed(2), elapsed.toFixed(2), stall.toFixed(2), result.manifestJson.length);
			}
		}
	} finally {
		db.close();
	}
}, 90000);
