import { expect, it } from "vitest";
import { ManifestWindow } from "../server/manifest-window";
import { manifestProof } from "../src/sync/manifest-proof";
import type { Entry } from "../src/sync/types";

const priorRoot = "a".repeat(64);
it("refuses gaps, evictions, foreign vaults and oversize commits", () => {
	const w = new ManifestWindow();
	const add = (revision: bigint, paths = new Set(["doc"])) => w.record({ vault: 1n, revision, priorRoot, paths });
	const offer = "1." + priorRoot;
	add(2n);
	expect(w.paths(2n, 2n, offer)).toBeUndefined();
	expect(w.paths(1n, 2n, offer)).toEqual(new Set(["doc"]));
	add(4n);
	expect(w.paths(1n, 4n, offer)).toBeUndefined();
	for (let i = 5n; i <= 261n; i++) add(i);
	expect(w.paths(1n, 261n, "4." + priorRoot)).toBeUndefined();
	expect(w.paths(1n, 261n, "5." + priorRoot)).toEqual(new Set(["doc"]));
	add(262n, new Set(Array.from({ length: 4097 }, (_, i) => String(i))));
	expect(w.paths(1n, 262n, "261." + priorRoot)).toBeUndefined();
});

it("binds identity, tombstone kind, path ciphertext and scope independently of root", async () => {
	const a: Entry = { state: "deleted", kind: 1, enc_path: "cipher" };
	const b: Entry = { state: "active", kind: 2, file_id: "original" };
	const hash = (entries: Record<string, Entry>, vault = "1") => manifestProof(vault, "2", priorRoot, 1, entries);
	const proof = await hash({ a, b });
	expect(await hash({ b, a })).toBe(proof);
	expect(await hash({ a, b }, "2")).not.toBe(proof);
	expect(await hash({ a, b: { ...b, file_id: "other" } })).not.toBe(proof);
	expect(await hash({ b, a: { ...a, kind: 2 } })).not.toBe(proof);
	expect(await hash({ b, a: { ...a, enc_path: "other" } })).not.toBe(proof);
});
