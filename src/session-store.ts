// 登录会话的设备本地存储（localStorage，不随 vault iCloud 同步）。
// 作用域使用本机 ServerProfile.id；绑定由 ServerProfile 独立维护。
import { debugLog } from "./debug-log";
import type { PluginSettings } from "./types";

export interface SessionState {
	schema: 1;
	email: string;
	userId: string;
	accessToken: string;
	accessExpiresAtMs: number;
	refreshToken: string;
	refreshExpiresAtMs: number;
	deviceId: string;
	// 存储已满提醒按设备去重；YYYY-MM-DD，本地日期。容量恢复后清除。
	storageLimitAlertDate?: string;
}

export type SessionFields = {
	email: string;
	userId: string;
	accessToken: string;
	accessExpiresAtMs: number;
	refreshToken: string;
	refreshExpiresAtMs: number;
	deviceId: string;
};

/** 可注入的键值存储（浏览器用 localStorage；单测在 node 下注入内存实现） */
export interface KeyValueStore {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

export const SESSION_KEY_PREFIX = "private-ink:session:v1:";

export function sessionKeyForScope(scopeKey: string): string {
	return `${SESSION_KEY_PREFIX}${scopeKey}`;
}

// memoryKV 仅内存实现：localStorage 不可用（隐私模式/禁用 storage）时的兜底，本次运行可登录但不跨重启
class MemoryKV implements KeyValueStore {
	private map = new Map<string, string>();
	getItem(k: string): string | null {
		return this.map.get(k) ?? null;
	}
	setItem(k: string, v: string): void {
		this.map.set(k, v);
	}
	removeItem(k: string): void {
		this.map.delete(k);
	}
}

const EMPTY_SESSION = (): SessionState => ({
	schema: 1,
	email: "",
	userId: "",
	accessToken: "",
	accessExpiresAtMs: 0,
	refreshToken: "",
	refreshExpiresAtMs: 0,
	deviceId: "",
});

export class SessionStore {
	readonly available: boolean; // localStorage 可用性（false → 仅内存，本次运行有效）
	private state: SessionState = EMPTY_SESSION();
	private readonly kv: KeyValueStore;
	private readonly key: string;
	private warned = false;

	constructor(kv: KeyValueStore | null, scopeKey: string) {
		this.key = sessionKeyForScope(scopeKey);
		// 探测 localStorage：window.localStorage 在不可用时访问本身会抛错
		if (kv) {
			this.kv = kv;
			this.available = true;
		} else {
			this.kv = new MemoryKV();
			this.available = false;
		}
	}

	// load 读取并解析；损坏/缺 schema → 视为空并清除，保证以合法状态起步
	load(): void {
		let raw: string | null = null;
		try {
			raw = this.kv.getItem(this.key);
		} catch {
			this.warnOnce();
			return;
		}
		if (raw === null) return;
		try {
			const parsed = JSON.parse(raw) as Partial<SessionState>;
			if (!parsed || parsed.schema !== 1 || typeof parsed.deviceId !== "string") {
				this.resetState();
				return;
			}
			this.state = { ...EMPTY_SESSION(), ...parsed, schema: 1 };
		} catch {
			this.resetState(); // JSON 损坏自愈
		}
	}

	// resetState 置空并尽力清除键（JSON 损坏/schema 不符时调用，保证以合法空态起步）
	private resetState(): void {
		this.state = EMPTY_SESSION();
		try {
			this.kv.removeItem(this.key);
		} catch {
			this.warnOnce();
		}
	}

	/** 是否已登录（有 accessToken） */
	hasToken(): boolean {
		return !!this.state.accessToken;
	}

	get email(): string {
		return this.state.email;
	}
	get userId(): string {
		return this.state.userId;
	}
	get deviceId(): string {
		return this.state.deviceId;
	}
	// applyTo 把 localStorage 会话灌回内存镜像 settings（onload 时，作为会话权威覆盖）
	applyTo(s: PluginSettings): void {
		s.email = this.state.email;
		s.userId = this.state.userId;
		s.accessToken = this.state.accessToken;
		s.accessExpiresAtMs = this.state.accessExpiresAtMs;
		s.refreshToken = this.state.refreshToken;
		s.refreshExpiresAtMs = this.state.refreshExpiresAtMs;
		s.deviceId = this.state.deviceId;
	}

	// captureFrom 把内存镜像（AuthManager 已改）写回 localStorage —— 会话写点的唯一落盘漏斗。
	captureFrom(s: SessionFields): void {
		this.state.email = s.email;
		this.state.userId = s.userId;
		this.state.accessToken = s.accessToken;
		this.state.accessExpiresAtMs = s.accessExpiresAtMs;
		this.state.refreshToken = s.refreshToken;
		this.state.refreshExpiresAtMs = s.refreshExpiresAtMs;
		this.state.deviceId = s.deviceId;
		this.save();
	}

	/**
	 * snapshot 只读会话快照。刷新失败时用它判断：本机记录里的 refresh token 是否已被
	 * 另一个实例轮换成新值（插件重载窗口内新旧实例并存时会发生），据此区分「我手里这把旧了」
	 * 与「这把确实已失效」——前者可以自愈，后者才需要登出。
	 */
	snapshot(): SessionFields {
		return {
			email: this.state.email,
			userId: this.state.userId,
			accessToken: this.state.accessToken,
			accessExpiresAtMs: this.state.accessExpiresAtMs,
			refreshToken: this.state.refreshToken,
			refreshExpiresAtMs: this.state.refreshExpiresAtMs,
			deviceId: this.state.deviceId,
		};
	}

	// ensureDeviceId 生成并持久化设备 ID（新装/迁移重生成后调用；不再写 data.json）
	ensureDeviceId(): string {
		if (!this.state.deviceId) {
			this.state.deviceId = crypto.randomUUID();
			this.save();
		}
		return this.state.deviceId;
	}

	get storageLimitAlertDate(): string | undefined {
		return this.state.storageLimitAlertDate;
	}

	get storageLimitAlertActive(): boolean {
		return !!this.state.storageLimitAlertDate;
	}

	markStorageLimitAlertShown(date: string): void {
		this.state.storageLimitAlertDate = date;
		this.save();
	}

	clearStorageLimitAlert(): void {
		if (!this.state.storageLimitAlertDate) return;
		delete this.state.storageLimitAlertDate;
		this.save();
	}

	/** 彻底清除本 vault 的会话（卸载/测试用） */
	clearAll(): void {
		this.state = EMPTY_SESSION();
		try {
			this.kv.removeItem(this.key);
		} catch {
			this.warnOnce();
		}
	}

	private save(): void {
		try {
			this.kv.setItem(this.key, JSON.stringify(this.state));
		} catch {
			this.warnOnce();
		}
	}

	private warnOnce(): void {
		if (this.warned) return;
		this.warned = true;
		debugLog.warn("[pickpen] 本设备 localStorage 不可用，登录态无法跨重启保留，请检查是否禁用站点存储");
	}
}
