import { sha256Hex } from "./content-hash";
import type { Entry } from "./types";

// Only negotiated replies use schema 3. Legacy peers always exchange full v2.
export const MANIFEST_HEADER = "x-private-ink-manifest-v3";

const wireFields = new Set(["state", "kind", "file_id", "content_hash", "size", "enc_path"]);

// Bind the entire target, independently of the history index and Merkle leaves
// (which intentionally omit file identity). Local stat/scope never go on wire.
export function manifestProof(vault: string, revision: string, root: string, mode: number, entries: Record<string, Entry>) {
	const rows = Object.keys(entries).sort().map(path => {
		const e = entries[path];
		// Use a fixed tuple for the wire fields. Never silently ignore new fields.
		for (const key of Object.keys(e)) {
			if (!wireFields.has(key) || e[key as keyof Entry] === null) throw new Error("Invalid manifest field");
		}
		return [path, e.state, e.kind, e.file_id, e.content_hash, e.size, e.enc_path];
	});
	return sha256Hex(new TextEncoder().encode(JSON.stringify([3, vault, revision, root, mode, rows])));
}
