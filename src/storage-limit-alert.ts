// 云端存储已满提醒：首次/跨日主动弹窗，Ribbon 红点提供持续入口。

import { Modal, Setting } from "obsidian";

import type PrivateInkPlugin from "./index";

/** 本地日期键用于“同一天最多主动提醒一次”，不受 UTC 跨日影响。 */
export function localDateKey(now = new Date()): string {
	const year = now.getFullYear();
	const month = String(now.getMonth() + 1).padStart(2, "0");
	const day = String(now.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

export class StorageLimitModal extends Modal {
	private readonly onClosed: () => void;

	constructor(plugin: PrivateInkPlugin, onClosed: () => void) {
		super(plugin.app);
		this.onClosed = onClosed;
		this.modalEl.classList.add("pickpen-storage-limit-modal");
	}

	onOpen(): void {
		this.modalEl.addClass("pickpen-form-modal");
		this.setTitle("Private Ink 云端存储已满");
		this.contentEl.createDiv({
			cls: "pickpen-storage-limit-message",
			text: "新改动暂时无法上传，但本地笔记不会丢失。扩充容量后，Private Ink 会自动恢复同步。",
		});

		const actions = new Setting(this.contentEl).setName("处理方式");
		actions.setDesc("请检查服务器磁盘空间并清理无关文件，或扩容后再试。")
			.addButton((button) => button.setButtonText("知道了").setCta().onClick(() => this.close()));
	}

	onClose(): void {
		this.contentEl.empty();
		this.onClosed();
	}
}
