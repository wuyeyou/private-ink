// 首次使用引导：主动把「登录 → 绑定仓库」这条路径摆到用户面前。两个触发点：
// ① 宿主在用户点击启用那一刻回调的 onUserEnable（冷启动不会触发）；
// ② 每次打开 Obsidian 的启动提醒（配置未完成时延迟弹出，见 index.ts scheduleStartupSetupReminder）。
// 两者共用同一个弹窗类与阶段判定，且都不落持久化标记：是否打扰由当前配置状态决定。

import { App, ButtonComponent, Modal } from "obsidian";

import type { PluginSettings } from "./types";

export type SetupStage = "login" | "bind";

/** setupStage 当前配置阶段：未登录优先（没有账号时选择仓库没有意义） */
export function setupStage(settings: Pick<PluginSettings, "accessToken" | "vaultId">): SetupStage | null {
	if (!settings.accessToken) return "login";
	if (!settings.vaultId) return "bind";
	return null;
}

export interface SetupGuideCallbacks {
	/** 主按钮：是否关闭弹窗由调用方决定（打开设置失败时保留，用户仍可选「稍后」） */
	onPrimary: () => void;
	onClosed: () => void;
}

export class SetupGuideModal extends Modal {
	private readonly stage: SetupStage;
	private readonly callbacks: SetupGuideCallbacks;

	constructor(app: App, stage: SetupStage, callbacks: SetupGuideCallbacks) {
		super(app);
		this.stage = stage;
		this.callbacks = callbacks;
		this.modalEl.classList.add("pickpen-setup-guide-modal");
	}

	onOpen(): void {
		const { contentEl } = this;
		const login = this.stage === "login";
		this.setTitle(login ? "欢迎使用 Private Ink" : "选择要绑定的仓库");

		if (login) {
			contentEl.createDiv({
				cls: "pickpen-setup-guide-message",
				text: "笔记会同步到你的私人服务器。各设备共用配对密钥，仓库密码只用于本地加解密。",
			});
			const steps = contentEl.createEl("ol", { cls: "pickpen-setup-guide-steps" });
			steps.createEl("li", { text: "输入服务器地址、设备名称和配对密钥" });
			steps.createEl("li", { text: "选择要同步的仓库" });
			steps.createEl("li", { text: "之后的改动自动同步" });
		} else {
			contentEl.createDiv({
				cls: "pickpen-setup-guide-message",
				text: "设备已配对，还差最后一步。选择要同步的仓库后，本地笔记会与该仓库保持一致。",
			});
		}

		const actions = contentEl.createDiv({ cls: "pickpen-setup-actions" });
		new ButtonComponent(actions).setButtonText("稍后").onClick(() => this.close());
		new ButtonComponent(actions)
			.setButtonText(login ? "去配对" : "选择仓库")
			.setCta()
			.onClick(() => this.callbacks.onPrimary());
	}

	onClose(): void {
		this.contentEl.empty();
		this.callbacks.onClosed();
	}
}
