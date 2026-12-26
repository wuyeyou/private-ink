// 插件内部统一类型（Snapshot 同步 v2）：绑定主键 vault_id（name 仅展示），
// int64 一律十进制字符串。会话有效期由私人服务器返回。

import type { SelectiveSettings } from "./sync/selective";
import { defaultSelectiveSettings } from "./sync/selective";

import type { VaultKeyParams } from "./crypto/vault-crypto";

export type { VaultKeyParams };
export type { SelectiveSettings };

// PluginSettings 内存镜像。持久化拆分：
//  - autoSync/selective/debugLog 落 data.json，绑定仅写设备本地 ServerProfile；
//  - email/userId/token 族/deviceId 属登录会话，来源=设备本地 SessionStore（session-store.ts），
//    通过偏好字段白名单避免写入 data.json（防止多端共享 data.json 造成 deviceId/token 互顶）。
// 同步内核/UI 一律读本内存镜像，来源切换对它们无感。
export interface PluginSettings {
	vaultId: string; // 远端绑定仓库 ID（十进制字符串；空 = 未绑定；name 仅展示）
	vaultName: string; // 绑定仓库名（仅展示用，换绑判断按 vault_id，spec §6.4）
	email: string; // 设备名称（沿用上游 email 字段，会话域，设备本地；退出登录保留便于预填）
	userId: string; // 用户 ID（会话域，设备本地）
	accessToken: string; // access token（会话域；过期自动用 refresh 换新）
	accessExpiresAtMs: number; // access token 过期时间戳
	refreshToken: string; // refresh token（会话域；独立设备凭证）
	refreshExpiresAtMs: number; // refresh token 过期时间戳
	deviceId: string; // 设备唯一 ID（会话域，设备本地生成后不变；sync-base 归属校验 + 登录/刷新携带）
	// 绑定归属（vaultId + 绑定时设备名称），仅用于本机当前服务器。
	vaultOwner?: { vaultId: string; email: string };
	/** 选择性同步（类型白名单 / 排除文件夹 / 配置目录分类）；载入时经 normalizeSelectiveSettings 补齐 */
	selective: SelectiveSettings;
	/** 自动同步开关：默认开；关闭后只有点击同步按钮 / 「立即同步」才触发同步 */
	autoSync: boolean;
	debugLog: boolean; // 调试日志开关：开启后设置面板实时展示插件内部 console 输出
	// persist 落盘回调（index.ts 装配时注入 plugin.saveData，仅写 data.json 非会话键，不随 data.json 序列化）
	persist?: () => Promise<void>;
}

// local-hint 客户端默认防抖窗口：服务端未下发有效 local_debounce_ms 时使用；不落盘。
export const DEBOUNCE_MS = 10_000;

/** 服务端防抖值解析：正的安全整数覆盖默认值；0/负数/溢出均回退客户端默认。 */
export function resolveLocalDebounceMs(serverValue: bigint): number {
	if (serverValue <= 0n || serverValue > BigInt(Number.MAX_SAFE_INTEGER)) return DEBOUNCE_MS;
	return Number(serverValue);
}

export const DEFAULT_SETTINGS: PluginSettings = {
	vaultId: "",
	vaultName: "",
	email: "",
	userId: "",
	accessToken: "",
	accessExpiresAtMs: 0,
	refreshToken: "",
	refreshExpiresAtMs: 0,
	deviceId: "",
	// 嵌套对象由 defaultSelectiveSettings() 每次现造：DEFAULT_SETTINGS 是模块级单例，
	// 共享引用会被代码里的原地改写污染（见 index.ts 载入时的 normalizeSelectiveSettings）
	selective: defaultSelectiveSettings(),
	autoSync: true,
	debugLog: false,
};

// VaultInfo 仓库信息（proto sync.VaultInfo 镜像：int64 → 十进制字符串）
export interface VaultInfo {
	vaultId: string;
	name: string;
	revision: string;
	rootHash: string;
	/** 端到端加密仓库：同步前必须先用仓库密码解锁 */
	encrypted: boolean;
	/** 密钥版本；每次创建加密仓库/转换为加密/改密码 +1 */
	keyVersion: string;
	/** 路径加密版本：0 = 仅内容加密（或未加密），1 = 路径与文件名加密 */
	pathEncryptionVersion: number;
	/** 该仓库要求客户端声明的最低加密能力版本：0/1/2 */
	requiredE2eeVersion: number;
	/** 解锁所需的密钥包装参数（未加密仓库为 undefined） */
	keyParams?: VaultKeyParams;
}
