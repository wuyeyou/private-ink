import type { App } from "obsidian";
import type { PluginSettings } from "./types";

// 只接受源地址，避免路径、查询参数或用户信息改变凭证的发送目标。
export function serverOrigin(raw: string): string {
	const url = new URL(raw.trim());
	const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (
		(url.protocol !== "https:" && !(url.protocol === "http:" && local)) ||
		url.username || url.password || url.search || url.hash ||
		!["/", "/api", "/api/"].includes(url.pathname)
	) throw new Error("请输入 HTTPS 服务器地址");
	return url.origin;
}

export function transferUrl(raw: string, baseUrl: string): string {
	const url = new URL(raw, baseUrl);
	if (url.username || url.password || url.origin !== serverOrigin(baseUrl)) {
		throw new Error("拒绝向其他服务器传输文件");
	}
	return url.href;
}

// Obsidian 负责按本地仓库隔离。每次切换地址使用全新随机作用域，包括切回旧地址。
// 绑定与地址在同一条设备本地记录，绝不从 data.json 导入远端身份。
const KEY = "private-ink:profile:v1";
export interface ServerProfile {
	id: string;
	origin: string;
	binding?: Pick<PluginSettings, "vaultId" | "vaultName" | "vaultOwner">;
}

export function freshProfile(origin = ""): ServerProfile {
	return { id: crypto.randomUUID(), origin };
}

export function loadProfile(app: App): ServerProfile {
	const profile = app.loadLocalStorage(KEY) as ServerProfile | null;
	if (profile && /^[0-9a-f-]{36}$/.test(profile.id)) {
		if (!profile.origin || serverOrigin(profile.origin) === profile.origin) return profile;
	}
	const fresh = freshProfile();
	app.saveLocalStorage(KEY, fresh);
	return fresh;
}

export function saveProfile(app: App, current: ServerProfile, next: ServerProfile): void {
	const stored = app.loadLocalStorage(KEY) as ServerProfile | null;
	if (stored?.id !== current.id || stored.origin !== current.origin) {
		throw new Error("服务器已切换，请重新加载插件");
	}
	app.saveLocalStorage(KEY, next);
}
