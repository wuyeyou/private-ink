// Obsidian 尚未公开声明设置控制器类型：这里集中断言并保留接口缺失时的安全降级。

import type { App } from "obsidian";

interface ObsidianSettingsController {
	open(): void;
	openTabById(id: string): void;
}

/**
 * openSettingsTab 打开 Obsidian 系统设置并切到指定页签。
 * 页签切换失败时停留在设置首页，仍返回 true；接口整体缺失返回 false，由调用方给出手动指引。
 */
export function openSettingsTab(app: App, tabId: string): boolean {
	const setting = (app as App & { setting?: Partial<ObsidianSettingsController> }).setting;
	if (typeof setting?.open !== "function") return false;
	setting.open();
	try {
		setting.openTabById?.(tabId);
	} catch {
		// 页签不存在时停在设置首页，不影响用户手动查找
	}
	return true;
}
