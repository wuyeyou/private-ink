import { ButtonComponent, type Modal, Platform } from "obsidian";

// 打开时确定导航模式，避免窗口变化时丢弃正在浏览的内容或恢复确认。
// is-mobile 由宿主管理，给子元素重复添加会覆盖 Android / iOS 的原生开关尺寸。
export function useCompactHistory(modal: Modal): boolean {
	const compact = Platform.isMobile || modal.modalEl.win.innerWidth < 800;
	modal.modalEl.toggleClass("pickpen-compact", compact);
	return compact;
}

// 宿主保留右侧关闭入口。左侧按钮在列表刷新，在下一级返回，避免重建标题栏。
export function historyNavigation(modal: Modal, back: () => void, refresh: () => void) {
	const header = modal.titleEl.parentElement;
	if (!header) throw new Error("历史弹窗缺少标题栏");
	header.addClass("pickpen-history-mobile-header");
	const button = new ButtonComponent(header).setClass("pickpen-history-nav");
	return (detail: boolean): void => {
		const label = detail ? "返回上一级" : "刷新";
		button.setIcon(detail ? "chevron-left" : "refresh-cw").setTooltip(label);
		button.buttonEl.setAttribute("aria-label", label);
		button.buttonEl.onclick = detail ? back : refresh;
	};
}

export function enableRowKeyboard(row: HTMLElement): void {
	row.tabIndex = 0;
	row.setAttribute("role", "button");
	row.addEventListener("keydown", (event) => {
		if (event.key !== "Enter" && event.key !== " ") return;
		event.preventDefault();
		row.click();
	});
}
