import { ServerStats } from "./stats";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import {
	createReadStream,
	mkdirSync,
	statSync,
	statfsSync,
	readdirSync,
	unlinkSync,
	renameSync,
	fsyncSync,
	openSync,
	closeSync,
} from "node:fs";
import { open as openFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { Code, ConnectError } from "@connectrpc/connect";
import { SyncService } from "../src/gen/proto/sync/sync.ext_pb";
import { UserService } from "../src/gen/proto/user/user.ext_pb";
import { fail, open, reset, sessions, token } from "./auth";
import { syncService, requireVault, requireReference } from "./sync";

export async function start(dir: string, port = 8732, publicUrl?: string, stats = new ServerStats()) {
	const db = open(dir),
		auth = sessions(db);
	const key = db.prepare("SELECT 1 FROM pairing").get() ? "" : reset(db);
	const blobs = join(dir, "objects");
	mkdirSync(blobs, { recursive: true });
	for (const f of readdirSync(blobs)) if (f.endsWith(".part")) unlinkSync(join(blobs, f));
	const path = (hash: string) => {
		if (!/^[0-9a-f]{64}$/.test(hash)) fail(12006, "无效哈希");
		return join(blobs, hash);
	};
	const size = (hash: string) => statSync(path(hash), { throwIfNoEntry: false, bigint: true })?.size;
	const max = 512n * 1024n * 1024n;
	let url = "",
		reserved = 0;
	function space(bytes: number) {
		const s = statfsSync(dir);
		return s.bavail * s.bsize - reserved - bytes > 512 * 1024 * 1024;
	}
	type Grant = { method: string; hash: string; bytes: number; expiry: number; device: string };
	const grants = new Map<string, Grant>();
	function grant(method: string, hash: string, bytes: bigint, header: string | null) {
		if (grants.size >= 50000) throw new ConnectError("请稍后重试", Code.ResourceExhausted);
		const expiry = Date.now() + 600000,
			id = token();
		grants.set(id, { method, hash, bytes: Number(bytes), expiry, device: auth.authorize(header) });
		return { url: url + "/objects/" + id, expiresAt: BigInt(expiry) };
	}
	let attempts = 0,
		windowEnd = 0;
	const adapter = connectNodeAdapter({
		requestPathPrefix: "/api",
		acceptCompression: [],
		readMaxBytes: 32 << 20,
		writeMaxBytes: 64 << 20,
		interceptors: [
			(next) => async (req) => {
				if (req.service === UserService) {
					if (Date.now() > windowEnd) {
						attempts = 0;
						windowEnd = Date.now() + 60000;
					}
					if (++attempts > 60) fail(11004, "认证请求过多");
				} else {
					auth.authorize(req.header.get("authorization"));
					if (req.header.get("client-e2ee-version") !== "2") fail(12008, "需要支持路径加密的客户端");
					if (!space(0) && /Commit|Create|Enable|Update/.test(req.method.name)) fail(12025, "磁盘空间不足");
				}
				try {
					return await next(req);
				} catch (e) {
					if (req.method.name === "GetManifest") stats.add("manifestErrors");
					if (e instanceof ConnectError) throw e;
					console.error("RPC failed", req.method.name, (e as { code?: string })?.code);
					throw new ConnectError("服务器处理失败", Code.Internal);
				}
			},
		],
		routes(router) {
			router.service(UserService, auth.service);
			router.service(SyncService, {
				...syncService(db, size, fail, max, stats),
				hasBlobs({ vaultId, hashes }) {
					requireVault(db, vaultId, fail);
					return { existing: hashes.filter((h) => size(h) !== undefined) };
				},
				prepareBlobUpload({ vaultId, hash, size: bytes }, ctx) {
					requireVault(db, vaultId, fail);
					const current = size(hash);
					if (bytes < 0n || bytes > max + 42n) fail(12019, "附件过大");
					if (current !== undefined) {
						if (current !== bytes) fail(12007, "对象长度不一致");
						return { existing: true };
					}
					if (!space(Number(bytes))) fail(12025, "磁盘空间不足");
					return grant("PUT", hash, bytes, ctx.requestHeader.get("authorization"));
				},
				getBlobURL(req, ctx) {
					requireReference(db, req, fail);
					const bytes = size(req.hash);
					if (bytes === undefined) fail(12012, "对象缺失");
					return { ...grant("GET", req.hash, bytes, ctx.requestHeader.get("authorization")), size: bytes };
				},
			});
		},
	});
	async function handleRequest(req: IncomingMessage, res: ServerResponse) {
		res.setHeader("Access-Control-Allow-Origin", "*");
		res.setHeader("Access-Control-Allow-Headers", "*, Authorization");
		res.setHeader("Access-Control-Allow-Methods", "GET,PUT,POST,OPTIONS");
		res.setHeader("Access-Control-Expose-Headers", "grpc-status,grpc-message,x-private-ink-code");
		res.setHeader("Cache-Control", "no-store");
		function end(status: number) {
			res.statusCode = status;
			res.end();
		}
		try {
			if (req.method === "OPTIONS") return end(204);
			if (req.method === "POST") return adapter(req, res);
			const g = grants.get(req.url?.match(/^\/api\/objects\/([\w-]+)$/)?.[1] ?? "");
			if (
				!g ||
				g.method !== req.method ||
				g.expiry <= Date.now() ||
				!db.prepare("SELECT 1 FROM devices WHERE id=?").get(g.device)
			)
				return end(403);
			res.once("close", () => {
				if (res.writableFinished && res.statusCode === 200)
					stats.add(g.method === "GET" ? "downloadBytes" : "uploadBytes", g.bytes);
				else stats.add("transferErrors");
			});
			const file = path(g.hash);
			if (g.method === "GET") {
				res.setHeader("Content-Type", "application/octet-stream");
				res.setHeader("Content-Length", g.bytes);
				await pipeline(createReadStream(file), res);
				return;
			}
			if (!space(g.bytes)) return end(507);
			reserved += g.bytes;
			const tmp = join(blobs, token() + ".part");
			try {
				const handle = await openFile(tmp, "wx", 0o600);
				try {
					let n = 0;
					const sum = createHash("sha256");
					for await (const chunk of req as AsyncIterable<Buffer>) {
						n += chunk.length;
						if (n > g.bytes) return end(400);
						sum.update(chunk);
						await handle.writeFile(chunk);
					}
					if (n !== g.bytes || sum.digest("hex") !== g.hash) return end(400);
					await handle.sync();
				} finally {
					await handle.close();
				}
				renameSync(tmp, file);
				const fd = openSync(blobs, "r");
				try {
					fsyncSync(fd);
				} finally {
					closeSync(fd);
				}
				end(200);
			} finally {
				reserved -= g.bytes;
				await rm(tmp, { force: true });
			}
		} catch {
			if (res.headersSent) res.destroy();
			else end(500);
		}
	}
	const server = createServer((req, res) => {
		void handleRequest(req, res);
	});
	server.requestTimeout = 600000;
	server.listen(port, "127.0.0.1");
	await once(server, "listening");
	url = publicUrl ?? "http://127.0.0.1:" + (server.address() as { port: number }).port + "/api";
	const summary = setInterval(() => stats.flush(), 3600000).unref();
	const timer = setInterval(() => {
		for (const [k, g] of grants) if (g.expiry <= Date.now()) grants.delete(k);
	}, 60000).unref();
	return {
		url,
		key,
		async close() {
			clearInterval(timer);
			clearInterval(summary);
			server.close();
			server.closeAllConnections();
			await once(server, "close");
			stats.flush();
			db.close();
		},
	};
}
