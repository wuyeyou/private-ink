import { existsSync } from "node:fs";
import { join } from "node:path";
import { start } from "./index";
import { open, reset } from "./auth";
import { backup, collect, verify } from "./maintenance";
async function main() {
	process.umask(0o077);
	const [command, arg] = process.argv.slice(2);
	const dir = process.env.INK_DIR || "/var/lib/private-ink";
	if (command === "init") {
		const db = open(dir);
		if (!db.prepare("SELECT 1 FROM pairing").get()) console.log(reset(db));
		db.close();
		return;
	}
	if (!existsSync(join(dir, "ink.db"))) throw Error("Run init first");
	if (command === "serve") {
		const port = Number(process.env.INK_PORT || 8732);
		const url = process.env.INK_URL;
		if (url && !/^https:\/\/[a-zA-Z0-9.:-]+\/api$/.test(url)) throw Error("Invalid INK_URL");
		const host = await start(dir, port, url);
		process.once("SIGTERM", () => void host.close());
		return;
	}
	if (command === "verify") return verify(dir);
	const db = open(dir);
	try {
		switch (command) {
			case "devices":
				console.table(
					db
						.prepare(
							"SELECT id,name,datetime(seen/1000,'unixepoch') lastUTC,datetime(until/1000,'unixepoch') expiresUTC FROM devices",
						)
						.all(),
				);
				break;
			case "revoke":
				if (!arg || !db.prepare("DELETE FROM devices WHERE id=?").run(arg).changes)
					throw Error("Unknown device");
				break;
			case "revoke-all":
				db.exec("DELETE FROM devices");
				break;
			case "reset-key":
				console.log(reset(db));
				break;
			case "gc":
				await verify(dir);
				console.log(arg === "--apply" ? "removed" : "eligible", collect(db, dir, arg === "--apply"));
				break;
			case "snapshot":
			case "backup":
				if (!arg) throw Error("Specify new backup directory");
				await backup(db, dir, arg, command === "snapshot");
				break;
			default:
				throw Error(
					"init | serve | devices | revoke ID | revoke-all | reset-key | verify | gc [--apply] | backup DIR",
				);
		}
	} finally {
		db.close();
	}
}
main().catch((e) => {
	console.error(e);
	process.exitCode = 1;
});
