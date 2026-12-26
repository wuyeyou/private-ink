import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import { UserService } from "../src/gen/proto/user/user.ext_pb";

export const token = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest();
export function fail(n: number, message: string): never {
	throw new ConnectError(message, n === 11002 ? Code.Unauthenticated : Code.FailedPrecondition, {
		"x-private-ink-code": String(n),
	});
}
export function open(dir: string) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const db = new DatabaseSync(join(dir, "ink.db"));
	db.exec(`PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS pairing(id INTEGER PRIMARY KEY CHECK(id=1), hash BLOB NOT NULL);
 CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT, access BLOB UNIQUE, exp INTEGER, refresh BLOB, until INTEGER, seen INTEGER);`);
	return db;
}
export function reset(db: DatabaseSync) {
	const key = token();
	db.prepare("INSERT OR REPLACE INTO pairing VALUES(1,?)").run(digest(key));
	return key;
}
export function sessions(db: DatabaseSync) {
	function issue(id: string, name: string, previous?: string) {
		const accessToken = token(),
			refreshToken = previous ?? token();
		const now = Date.now(),
			exp = now + 900000,
			until = now + 180 * 86400000;
		if (previous) {
			// A concurrent CLI revocation must not be undone by a refresh.
			const result = db
				.prepare("UPDATE devices SET access=?,exp=?,until=?,seen=? WHERE id=? AND refresh=? AND until>?")
				.run(digest(accessToken), exp, until, now, id, digest(previous), now);
			if (!result.changes) return deny();
		} else {
			db.prepare("INSERT OR REPLACE INTO devices VALUES(?,?,?,?,?,?,?)").run(
				id,
				name,
				digest(accessToken),
				exp,
				digest(refreshToken),
				until,
				now,
			);
		}
		return { accessToken, refreshToken, accessExpiresAtMs: BigInt(exp), refreshExpiresAtMs: BigInt(until) };
	}
	const deny = () => fail(11002, "请重新配对");
	const service: Partial<ServiceImpl<typeof UserService>> = {
		login({ deviceId, email, code }) {
			const row = db.prepare("SELECT hash FROM pairing").get();
			if (!row || !timingSafeEqual(row.hash as Uint8Array, digest(code))) fail(11003, "配对密钥无效");
			if (!/^[\w.-]{1,128}$/.test(deviceId) || !email.trim() || email.length > 128 || /\p{Cc}/u.test(email))
				fail(11001, "设备名称或编号无效");
			return { userId: 1n, email, ...issue(deviceId, email) };
		},
		refreshToken({ userId, deviceId, refreshToken }) {
			if (!refreshToken || userId !== 1n) return deny();
			// Stable device refresh secret survives a lost refresh response.
			return issue(deviceId, "", refreshToken);
		},
	};
	function authorize(header: string | null) {
		if (!header?.startsWith("Bearer ")) return deny();
		const row = db
			.prepare("SELECT id,seen FROM devices WHERE access=? AND exp>?")
			.get(digest(header.slice(7)), Date.now());
		if (!row) return deny();
		if (Date.now() - Number(row.seen) > 60000)
			db.prepare("UPDATE devices SET seen=? WHERE id=?").run(Date.now(), row.id);
		return String(row.id);
	}
	return { service, authorize };
}
