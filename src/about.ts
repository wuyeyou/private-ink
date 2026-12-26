import { Setting } from "obsidian";

export function renderAbout(container: HTMLElement): void {
	new Setting(container)
		.setName("Private Ink")
		.setDesc("独立维护的个人自托管项目，源自 Pickpen Sync（MIT）。同步数据仅发往你设置的服务器，无自动错误上报。");
	new Setting(container)
		.setName("本地隐私")
		.setDesc("设备会话和选择记住的仓库密码保存在本机。调试日志可能包含文件路径，分享前请检查。");
}
