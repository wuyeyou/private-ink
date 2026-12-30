// 设置面板（Snapshot 同步 v2）：账号登录、仓库绑定、同步范围（选择性同步）、已删除的文件入口与诊断。

import { App, ButtonComponent, Notice, PluginSettingTab, Setting, TFile, type SettingDefinitionGroup, type SettingDefinitionItem } from "obsidian";

import { modes, reasons } from "./sync/diagnostics";
import { renderAbout } from "./about";
import { summarizeBlocked } from "./blocked-status";
import { copyText } from "./clipboard";
import { vaultKeys } from "./crypto/vault-key-store";
import { openDeletedFiles } from "./deleted-files-view";
import { debugLog, type DebugLevel, type DebugLogEntry } from "./debug-log";
import type PrivateInkPlugin from "./index";
import { serverOrigin } from "./private-server";
import { ErrCode, errorCode, getClientOS } from "./remote-connect";
import { openFolderExclusionManager } from "./selective-view";
import { AUDIO_EXTS, IMAGE_EXTS, PDF_EXTS, VIDEO_EXTS } from "./sync/selective";
import { formatProgress, progressPercent } from "./sync/progress";
import { formatTransferSize } from "./sync/transfer-journal";
import { openSyncHistory } from "./sync-history-view";
import { StatusRefresh } from "./status-refresh";
import { openSettingsTab } from "./system-settings";
import { syncState, type SyncState } from "./sync-state";
import type { PluginSettings } from "./types";
import { openVaultManager } from "./vault-manager";

/** 跳转后需要滚动并高亮的区域 */
export type SettingsFocus = "account" | "diagnostics";

// 聚焦目标 → 容器选择器。账号区用专用 class 定位：.pickpen-settings-section 同时用于同步/诊断区。
const FOCUS_SELECTORS: Record<SettingsFocus, string> = {
	account: ".pickpen-account-section",
	diagnostics: ".pickpen-diagnostics-section",
};

export function focusSelector(focus: SettingsFocus): string {
	return FOCUS_SELECTORS[focus];
}

// 聚焦请求有效期：宿主要为设置页新建窗口时会重绘一次，短暂保留请求以便重绘后补上高亮
const FOCUS_TTL_MS = 3000;

export class PrivateInkSettingTab extends PluginSettingTab {
	private readonly plugin: PrivateInkPlugin;
	private readonly view: PrivateInkSettingsView;
	private focusRequest: { target: SettingsFocus; expiresAt: number } | null = null;

	constructor(app: App, plugin: PrivateInkPlugin) {
		super(app, plugin);
		this.plugin = plugin;
		this.view = new PrivateInkSettingsView(app, plugin);
	}

	/**
	 * 声明式设置：一个分区一个原生分组。分区标题由宿主渲染在分组卡片外（与系统设置页一致），
	 * 分区 UI 仍由原有渲染代码构建（render 回调），name/desc/aliases 供 Obsidian 1.13+ 的
	 * 设置搜索检索——分区内的具体设置项收敛成所属分区的关键词。
	 * 返回非空数组时 display() 不再被调用。
	 */
	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			this.sectionGroup("account", "设备和仓库", "登录、仓库绑定与端到端加密解锁状态", [
				"登录", "退出登录", "服务器地址", "配对密钥", "设备名称", "绑定仓库", "仓库管理", "加密", "密码", "解锁",
			]),
			this.sectionGroup("sync", "同步", "自动同步、同步历史、文件类型、排除文件夹与配置文件同步", [
				"同步", "自动同步", "手动同步", "提交信息", "同步历史", "同步记录", "选择性同步", "同步图片", "同步音频", "同步视频", "同步 PDF", "其他类型", "排除文件夹", "排除",
				"同步配置文件", "主要设置", "外观", "主题", "CSS 片段", "快捷键", "核心插件", "第三方插件",
				"已删除的文件", "删除", "恢复",
			]),
			this.sectionGroup("diagnostics", "诊断", "服务器地址、设备 ID、插件版本与本地日志", [
				"诊断", "同步统计", "服务器地址", "设备 ID", "插件版本", "调试日志", "日志",
			]),
			this.sectionGroup("about", "关于", "项目与隐私说明", ["隐私", "许可证"]),
		];
	}

	override hide(): void {
		this.view.dispose();
		super.hide();
	}

	/** 一个分区 = 一个原生分组：分组标题由宿主渲染，分组内一项承载该分区的自定义 UI */
	private sectionGroup(
		section: SettingsSection,
		heading: string,
		desc: string,
		aliases: string[],
	): SettingDefinitionGroup {
		return {
			type: "group",
			heading,
			items: [
				{
					// name/desc/aliases 只作设置搜索索引：render 会清空宿主渲染的信息区，标题由分组 heading 承担
					name: heading,
					desc,
					aliases,
					render: (setting) => {
						// 行元素会被宿主复用：样式类每次渲染都要重新声明
						setting.setClass("pickpen-declared-section");
						this.view.render(section, setting.settingEl);
						// 聚焦请求只可能落在设备区或诊断区：对应分区渲染完成后再高亮，
						// 其余分区渲染时不动，避免反复触发滚动
						if (this.focusOwner() === section) this.applyFocus();
						return () => this.view.disposeSection(section);
					},
				},
			],
		};
	}

	/** focusOwner 当前聚焦请求所属分区；无请求或目标不落在这两个分区时为 null */
	private focusOwner(): SettingsSection | null {
		const target = this.focusRequest?.target;
		if (target === "account" || target === "diagnostics") return target;
		return null;
	}

	/** 从 Ribbon、引导弹窗等入口打开 Obsidian 系统设置，选中 Private Ink 并聚焦指定区域；返回是否成功打开。 */
	openInSystemSettings(options?: { focus?: SettingsFocus }): boolean {
		const focus = options?.focus;
		this.focusRequest = focus ? { target: focus, expiresAt: Date.now() + FOCUS_TTL_MS } : null;
		if (!openPluginSettings(this.app, this.plugin.manifest.id)) {
			this.focusRequest = null;
			return false;
		}
		this.applyFocus();
		return true;
	}

	// applyFocus 高亮目标区。两个调用点：①分区渲染回调（覆盖「宿主重绘设置页导致刚加上的高亮
	// 被换掉」，新建设置窗口时会发生）；②openInSystemSettings（覆盖「设置页已打开、无需重绘」）。
	// 请求按有效期自然过期，不会在之后切换页签时反复高亮。
	private applyFocus(): void {
		const request = this.focusRequest;
		if (!request) return;
		if (Date.now() > request.expiresAt) {
			this.focusRequest = null;
			return;
		}
		const target = this.containerEl.querySelector<HTMLElement>(focusSelector(request.target));
		if (!target) return; // 目标区尚未渲染：保留请求，等对应分区渲染时重试
		target.addClass("is-focused");
		target.scrollIntoView({ behavior: "smooth", block: "start" });
	}
}

interface ObsidianSettingsController {
	open(): void;
	openTabById(id: string): void;
	close(): void;
}

/** Obsidian 尚未公开声明设置控制器类型；集中封装并保留缺失接口时的安全降级。 */
export function openPluginSettings(app: App, pluginId: string): boolean {
	if (!openSettingsTab(app, pluginId)) {
		new Notice("无法自动打开设置，请在 Obsidian 系统设置中选择 Private Ink");
		return false;
	}
	return true;
}

/**
 * 关闭设置页。设置页是模态窗：从设置里跳去别处（打开文件）时不先关掉，
 * 目标会在它背后打开，用户看不到跳转结果。接口缺失时静默降级——跳转本身仍应发生。
 */
export function closePluginSettings(app: App): void {
	const setting = (app as App & { setting?: Partial<ObsidianSettingsController> }).setting;
	if (typeof setting?.close === "function") setting.close();
}

/** 声明式设置的分区 id：与 PrivateInkSettingTab.getSettingDefinitions() 返回的项一一对应。 */
export type SettingsSection = "account" | "sync" | "diagnostics" | "about";

/** 系统设置页的设置内容与状态订阅生命周期。每个分区由声明式渲染分配一个容器。 */
class PrivateInkSettingsView {
	private readonly app: App;
	private readonly plugin: PrivateInkPlugin;
	// 分区容器：refreshIfActive 按分区就地重绘，宿主拆除行时用返回的清理函数解除订阅
	private readonly sectionEls = new Map<SettingsSection, HTMLElement>();

	// 状态卡片实时刷新：首个分区渲染时订阅、hide 取消订阅；onChange 只就地更新卡片 DOM
	// （绝不重绘整页，避免同步高频变更打断用户输入焦点）
	private started = false;
	private statusCardEl: HTMLElement | null = null;
	private statusTextEl: HTMLElement | null = null;
	private statusProgressEl: HTMLElement | null = null;
	private statusMetricsEl: HTMLElement | null = null;
	private statusBarFillEl: HTMLElement | null = null;
	private statusPercentEl: HTMLElement | null = null;
	private statusPathEl: HTMLElement | null = null;
	/** 上次中断在传输中的大文件提示（崩溃现场；仅提示，不参与状态判定） */
	private statusTransferEl: HTMLElement | null = null;
	/** 未同步文件的文件名与原因（有未同步文件时才显示） */
	private statusBlockedEl: HTMLElement | null = null;
	/** 冲突副本入口：有存量时才显示（点开第一个，处理入口不在设置页） */
	private statusConflictEl: HTMLAnchorElement | null = null;
	private readonly statusRefresh = new StatusRefresh(() => this.refreshStatusCard());
	private statusListener = () => {
		const status = deriveStatus(this.plugin.settings, syncState);
		// 明细行进 key：未同步文件「数量不变但换了一个」时也必须立即刷新
		this.statusRefresh.request(
			JSON.stringify([
				status.mod,
				status.text,
				status.detail ?? "",
				syncState.sessionRunning,
				syncState.progress?.phase,
			]),
		);
	};
	private active = false;
	// 各分区订阅清理（分区重建/被拆除时解除）
	private debugCleanup: (() => void) | null = null;
	constructor(app: App, plugin: PrivateInkPlugin) {
		this.app = app;
		this.plugin = plugin;
	}

	/** 渲染一个分区到宿主给的容器（重复调用即就地重建该分区） */
	render(section: SettingsSection, containerEl: HTMLElement): void {
		this.active = true;
		this.disposeSection(section); // 重建前先解除该分区上一次的订阅
		this.sectionEls.set(section, containerEl);
		containerEl.empty();
		this.statusRefresh.cancel();
		const settings = this.plugin.settings;

		switch (section) {
			case "account":
				this.renderAccount(containerEl, settings);
				break;
			case "about":
				renderAbout(containerEl.createDiv({ cls: "pickpen-settings-section" }));
				break;
			case "sync":
				this.renderSync(containerEl, settings);
				break;
			case "diagnostics":
				this.renderDiagnostics(containerEl, settings);
				break;

		}

		// 订阅状态变更（首个分区渲染时注册，hide 时取消；listener 保存固定引用以便 off 匹配）
		if (!this.started) {
			this.started = true;
			syncState.onChange(this.statusListener);
		}
	}

	/** 分区被重建或拆除时解除该分区的订阅与 DOM 引用（幂等） */
	disposeSection(section: SettingsSection): void {
		this.sectionEls.delete(section);
		switch (section) {
			case "diagnostics":
				this.debugCleanup?.();
				this.debugCleanup = null;
				break;
			case "account":
				// 状态卡片是唯一会持续刷新的分区
				this.statusRefresh.cancel();
				this.clearStatusCardRefs();
				break;
			default:
				break;
		}
	}

	/** 设备和仓库：同步状态卡片、登录 / 退出登录、仓库绑定与加密解锁 */
	private renderAccount(containerEl: HTMLElement, settings: PluginSettings): void {
		const loggedIn = !!settings.accessToken;

		// 分区标题由声明式分组提供；pickpen-account-section 仅供跳转聚焦定位
		const accountSectionEl = containerEl.createDiv({ cls: "pickpen-settings-section pickpen-account-section" });

		// 同步状态卡片（实时状态和阶段进度，订阅 syncState 刷新）
		this.renderStatusCard(accountSectionEl);
		if (loggedIn) {
			// 已登录：账号信息 + 退出登录
			new Setting(accountSectionEl)
				.setName(settings.email || "已登录")
				.setDesc(this.plugin.server + " · 更换服务器前请先退出登录")
				.addButton((btn) =>
					btn
						.setButtonText("退出登录")
						.onClick(async () => {
							await this.plugin.logout(); // 退出登录 = 解绑（清 token + 仓库绑定）
							this.refreshIfActive();
						}),
				);
		} else {
			let address = this.plugin.server;
			let name = settings.email || getClientOS();
			let secret!: HTMLInputElement;
			new Setting(accountSectionEl).setName("服务器地址")
				.setDesc("仅填写自己的 HTTPS 地址。切换服务器后须重新加载插件并选择仓库。")
				.addText((text) => {
					// 保留宿主文本框样式，同时在手机上使用网址键盘。
					text.inputEl.inputMode = "url";
					text.inputEl.setAttribute("aria-label", "服务器地址");
					text.inputEl.spellcheck = false;
					text.inputEl.autocapitalize = "off";
					text.setPlaceholder("输入 HTTPS 地址").setValue(address).onChange((v) => { address = v; });
				});
			new Setting(accountSectionEl).setName("设备名称").addText((text) =>
				text.setValue(name).onChange((v) => { name = v; }));
			new Setting(accountSectionEl).setName("配对密钥").setDesc("只在配对时发送，不能使用仓库密码。")
				.addText((text) => {
					secret = text.inputEl;
					secret.type = "password";
					secret.setAttribute("aria-label", "配对密钥");
					secret.autocomplete = "off";
				});
			new Setting(accountSectionEl).setName("连接服务器").addButton((btn) =>
				btn.setButtonText("配对").setCta().onClick(async () => {
					let origin: string;
					try {
						origin = serverOrigin(address);
					} catch {
						new Notice("请输入有效的 HTTPS 地址，不含账号、参数或额外路径");
						return;
					}
					if (!name.trim() || !secret.value.trim()) {
						new Notice("请填写设备名称和配对密钥");
						return;
					}
					btn.setDisabled(true).setButtonText("配对中…");
					try {
						const paired = this.plugin.pair(origin, name, secret.value);
						secret.value = "";
						if (!await paired) {
							new Notice("新服务器配对成功。请重启 Obsidian 或重新启用插件，再选择仓库。", 15000);
							btn.setButtonText("请重新加载插件");
							return;
						}
						await this.plugin.afterLogin(() => this.refreshIfActive());
						this.refreshIfActive();
					} catch (err) {
						const code = errorCode(err);
						if (code === ErrCode.AuthRateLimited) new Notice("尝试过于频繁，请稍后再试");
						else if (code === ErrCode.InvalidCredentials || code === ErrCode.InvalidPairingKey) new Notice("配对失败，请检查设备名称和配对密钥");
						else new Notice("无法配对，请检查服务器地址、证书、网络和设备存储");
						btn.setDisabled(false).setButtonText("配对");
					}
				}));
		}

		// 仓库（vault_id 为绑定主键，名字仅展示；换绑其他仓库需先在仓库管理里解绑）
		new Setting(accountSectionEl)
			.setName("仓库")
			.setDesc(settings.vaultId ? `已绑定：${settings.vaultName || "未命名仓库"}` : "未绑定（登录后选择）")
			.addButton((btn) => {
				btn.setDisabled(!loggedIn);
				if (loggedIn && !settings.vaultId) {
					btn.setCta();
					btn.setButtonText("绑定仓库");
				} else {
					btn.setButtonText("仓库管理");
				}
				btn.onClick(() => openVaultManager(this.app, this.plugin, () => this.refreshIfActive()));
			});

		// 端到端加密仓库：解锁状态与「在本设备记住」
		if (loggedIn && settings.vaultId && vaultKeys.isEncrypted()) this.renderEncryptionSection(accountSectionEl);
	}

	/**
	 * 同步：已删除的文件入口 + 同步范围（选择性同步）。
	 * 范围口径与默认值对齐 Obsidian 官方：笔记格式恒同步；图片/音频/视频/PDF 默认开、其他类型默认关；
	 * 配置文件分类前 6 项默认开、第三方插件两项默认关。
	 */
	private renderSync(containerEl: HTMLElement, settings: PluginSettings): void {
		// 分区标题由声明式分组提供
		const sectionEl = containerEl.createDiv({ cls: "pickpen-settings-section pickpen-sync-section" });

		// 自动同步开关（第一行）：关闭后只有点击同步按钮才同步
		new Setting(sectionEl)
			.setName("自动同步")
			.setDesc("关闭后仅在点击同步按钮时同步；本地改动仍会被记录，等待手动同步上传。")
			.addToggle((toggle) =>
				toggle.setValue(settings.autoSync).onChange(async (value) => {
					settings.autoSync = value;
					await this.plugin.saveSettings();
					if (value) {
						this.plugin.poller.start();
						this.plugin.session.requestRun({ forceAudit: true, interactive: true });
					} else {
						this.plugin.poller.stop();
					}
					this.plugin.refreshSyncUi();
				}),
			);

		// 同步历史：位于「已删除的文件」上方
		new Setting(sectionEl)
			.setName("同步历史")
			.setDesc("查看每次同步的来源、提交信息与变更文件内容。")
			.addButton((btn) =>
				btn.setButtonText("查看").onClick(() => {
					if (!settings.accessToken || !settings.vaultId) {
						new Notice("请先登录并绑定仓库");
						return;
					}
					openSyncHistory(this.app, this.plugin);
				}),
			);

		// 已删除的文件（需求 3）：位置对齐官方「设置 → 同步 → 已删除文件」
		new Setting(sectionEl)
			.setName("已删除的文件")
			.setDesc("浏览、恢复已删除的文件。")
			.addButton((btn) =>
				btn.setButtonText("查看").onClick(() => {
					if (!settings.accessToken || !settings.vaultId) {
						new Notice("请先登录并绑定仓库");
						return;
					}
					openDeletedFiles(this.app, this.plugin);
				}),
			);

		const selective = settings.selective;
		// 任何一项开关都会改变同步范围：必须落盘 + 强制重算，否则 L 里该进/该出的路径不会自行变化
		const commit = async (): Promise<void> => {
			await this.plugin.saveSettings();
			this.plugin.session.requestRun({ forceAudit: true });
		};
		const toggle = (
			name: string,
			desc: string,
			get: () => boolean,
			set: (value: boolean) => void,
		): void => {
			new Setting(sectionEl)
				.setName(name)
				.setDesc(desc)
				.addToggle((el) =>
					el.setValue(get()).onChange(async (value) => {
						set(value);
						await commit();
					}),
				);
		};
		const extensions = (list: string[]): string => list.join("、");

		toggle(
			"同步图片",
			`同步以下类型的图片文件：${extensions(IMAGE_EXTS)}。`,
			() => selective.images,
			(v) => (selective.images = v),
		);
		toggle(
			"同步音频",
			`同步以下类型的音频文件：${extensions(AUDIO_EXTS)}。`,
			() => selective.audio,
			(v) => (selective.audio = v),
		);
		toggle(
			"同步视频",
			`同步以下类型的视频文件：${extensions(VIDEO_EXTS)}。`,
			() => selective.video,
			(v) => (selective.video = v),
		);
		toggle(
			"同步 PDF",
			`同步以下类型的 PDF 文件：${extensions(PDF_EXTS)}。`,
			() => selective.pdf,
			(v) => (selective.pdf = v),
		);
		toggle(
			"同步所有其他类型文件",
			"同步那些无法在 Obsidian 中打开的文件。",
			() => selective.other,
			(v) => (selective.other = v),
		);

		// 需要排除的文件夹（[管理] 打开列表；目录按整棵子树排除）
		const folders = selective.excludedFolders;
		new Setting(sectionEl)
			.setName("需要排除的文件夹")
			.setDesc(
				folders.length > 0
					? `目前这些文件夹被排除在外：${folders.join("、")}`
					: "防止某些文件夹被同步。排除后其整棵子树都不参与同步。",
			)
			.addButton((btn) =>
				btn.setButtonText("管理").onClick(() =>
					openFolderExclusionManager(this.app, this.plugin, () => this.refreshIfActive()),
				),
			);

		// —— 配置目录内的文件：以下 8 项为官方分类的逐项开关（列表前不再有分组小标题）——
		toggle(
			"主要设置",
			"同步编辑器、文件与链接等方面的设置（app.json、types.json）。",
			() => selective.config.app,
			(v) => (selective.config.app = v),
		);
		toggle(
			"外观",
			"同步外观设置，比如基础颜色、当前应用的主题、开启的 CSS 样式代码片段等设置（appearance.json）。",
			() => selective.config.appearance,
			(v) => (selective.config.appearance = v),
		);
		toggle(
			"主题与 CSS 代码片段",
			"同步已保存的主题与 CSS 代码片段文件。文件启用情况由「外观」决定。",
			() => selective.config.appearanceData,
			(v) => (selective.config.appearanceData = v),
		);
		toggle(
			"快捷键",
			"同步自定义快捷键（hotkeys.json）。",
			() => selective.config.hotkey,
			(v) => (selective.config.hotkey = v),
		);
		toggle(
			"核心插件的启用情况",
			"同步核心插件的启用情况（core-plugins.json）。",
			() => selective.config.corePlugin,
			(v) => (selective.config.corePlugin = v),
		);
		toggle(
			"核心插件设置",
			"同步核心插件的设置信息。",
			() => selective.config.corePluginData,
			(v) => (selective.config.corePluginData = v),
		);
		toggle(
			"第三方插件启用情况",
			"同步社区插件的启用情况（community-plugins.json）。",
			() => selective.config.communityPlugin,
			(v) => (selective.config.communityPlugin = v),
		);
		toggle(
			"已安装的第三方插件",
			"同步已安装的社区插件，包括插件中的 .js、.css、manifest.json 等文件，以及插件的设置信息。Private Ink 和原版 Pickpen 插件目录不会被同步。",
			() => selective.config.communityPluginData,
			(v) => (selective.config.communityPluginData = v),
		);
	}

	/** 诊断：远端地址与设备 / 构建信息、本地调试日志 */
	private renderDiagnostics(containerEl: HTMLElement, settings: PluginSettings): void {
		// 分区标题由声明式分组提供
		const diagnosticsSectionEl = containerEl.createDiv({ cls: "pickpen-settings-section pickpen-diagnostics-section" });

		new Setting(diagnosticsSectionEl)
			.setName("远端地址")
			.setDesc(this.plugin.server || "未配置");

		// 设备 ID + 插件版本合并为一行（诊断用，等宽展示）
		const diagSetting = new Setting(diagnosticsSectionEl).setName("诊断信息");
		diagSetting.descEl.createDiv({ cls: "pickpen-mono", text: `设备 ID：${settings.deviceId}` });
		diagSetting.descEl.createDiv({
			cls: "pickpen-mono",
			text: `插件版本：${this.plugin.manifest.version}`,
		});

		const stats = this.plugin.session?.diagnostics;
		if (stats) {
			const panel = diagnosticsSectionEl.createEl("details", { cls: "ink-sync-stats" });
			panel.createEl("summary", { text: "同步统计" });
			const body = panel.createDiv();
			const render = () => {
				body.empty();
				const s = stats.snapshot();
				const row = (label: string, value: string) => {
					const line = body.createDiv({ cls: "ink-stat-row" });
					line.createSpan({ text: label });
					line.createSpan({ text: value });
				};
				row("最近完成", modes[s.mode] + (s.mode ? " · " + s.ms + " ms" : ""));
				row("增量已应用 / 收到", s.applied + " / " + s.delta);
				row("全量已应用 / 收到", s.fullApplied + " / " + s.full);
				row("增量校验失败", String(s.invalid));
				row("全量校验失败 / 最终失败", s.badFull + " / " + s.fullFailed);
				row("最近回退或异常", reasons[s.reason]);
				row("清单接收量", s.bytes.toLocaleString() + " B");
				row("无变化轮询 / 对账", s.polls + " / " + s.idle);
				const desc = body.createDiv({ cls: "setting-item-description" });
				desc.createDiv({ text: "全量来源 · 首次 " + s.first + " · 基线不可用 " + s.unavailable + " · 主动 " + s.explicit + " · 恢复 " + s.recovery +
					" · 服务端回退 " + s.server + " · 旧协议 " + s.legacy + " · 重试 " + s.retry });
				desc.createDiv({ text: "仅本机此库 · 自 " + new Date(s.since).toLocaleString() });
			};
			panel.ontoggle = () => { if (panel.open) render(); };
			const actions = panel.createDiv({ cls: "ink-stat-actions" });
			new ButtonComponent(actions).setButtonText("刷新").onClick(render);
			new ButtonComponent(actions).setButtonText("重置统计").onClick(() => { stats.reset(); render(); });
		}

		this.renderDebugSection(diagnosticsSectionEl);
	}

	// 系统设置页 hide：取消订阅防泄漏
	dispose(): void {
		this.active = false;
		this.sectionEls.clear();
		this.statusRefresh.cancel();
		if (this.started) {
			this.started = false;
			syncState.off(this.statusListener);
		}
		this.debugCleanup?.();
		this.debugCleanup = null;
		this.clearStatusCardRefs();
	}

	/** 状态卡片在重建 / 拆除后置空，避免持有已脱离文档的节点 */
	private clearStatusCardRefs(): void {
		this.statusCardEl = null;
		this.statusTextEl = null;
		this.statusProgressEl = null;
		this.statusMetricsEl = null;
		this.statusBarFillEl = null;
		this.statusPercentEl = null;
		this.statusPathEl = null;
		this.statusTransferEl = null;
		this.statusBlockedEl = null;
	}

	// refreshIfActive 就地重建当前已渲染的分区（登录 / 退出 / 仓库变更后刷新）；
	// 未渲染或已从文档移除的分区跳过，等宿主下次渲染
	private refreshIfActive(): void {
		if (!this.active) return;
		for (const [section, containerEl] of [...this.sectionEls]) {
			if (containerEl.isConnected) this.render(section, containerEl);
		}
	}

	// renderDebugSection 调试日志：开关控制 data.json 持久化；开启后展示实时日志面板
	// （面板只追加新条目、不整页重绘；分区重建与 dispose 时先解绑订阅防泄漏）
	private renderDebugSection(containerEl: HTMLElement): void {
		this.debugCleanup?.();
		this.debugCleanup = null;
		const settings = this.plugin.settings;

		new Setting(containerEl)
			.setName("调试日志")
			.setDesc("开启后记录并显示 Private Ink 的脱敏诊断日志；不会收集 Obsidian 或其他插件的控制台输出")
			.addToggle((t) =>
					t.setValue(!!settings.debugLog).onChange(async (on) => {
					settings.debugLog = on;
					this.plugin.setDebugEnabled(on);
					await this.plugin.saveSettings();
					this.refreshIfActive(); // 重绘以展开/收起日志面板
				}),
			);

		if (!settings.debugLog) return;

		// 级别筛选：用 Obsidian 自带 Dropdown 组件（主题风格一致、聚焦无突兀大边框）。
		// 语义：普通 = log 级别并入「全部」；普通(全部) → 信息 → 调试 → 警告 → 错误，自低到高
		type LevelFilter = DebugLevel | "all";
		let levelFilter: LevelFilter = "all";
		new Setting(containerEl)
			.setName("日志级别")
			.addDropdown((dd) => {
				dd.addOption("all", "普通（全部）");
				dd.addOption("info", "信息");
				dd.addOption("debug", "调试");
				dd.addOption("warn", "警告");
				dd.addOption("error", "错误");
				dd.setValue(levelFilter);
				dd.onChange((v) => {
					levelFilter = (v as LevelFilter) || "all";
					renderAll(); // 重渲染当前筛选结果
				});
			});

		const panel = containerEl.createDiv({ cls: "pickpen-debug-log" });
		const bar = panel.createDiv({ cls: "pickpen-debug-log-bar" });
		new ButtonComponent(bar)
			.setButtonText("清空")
			.onClick(() => {
				debugLog.clear();
				renderAll(); // 缓冲与展示同步清空
			});

		const box = panel.createDiv({ cls: "pickpen-debug-log-box" });
		const filteredEntries = (): readonly DebugLogEntry[] => {
			const dump = debugLog.dump();
			return levelFilter === "all" ? dump : dump.filter((e) => e.level === levelFilter);
		};
		const appendLine = (entry: DebugLogEntry): void => {
			box.createDiv({ cls: `pickpen-dbg-line is-${entry.level}`, text: `${entry.time}  ${entry.message}` });
			box.scrollTop = box.scrollHeight; // 始终滚到底部看最新
		};
		const renderAll = (): void => {
			box.empty();
			const list = filteredEntries();
			if (list.length === 0) {
				// 无日志（或当前级别无匹配）也保留默认高度，给一行浅色提示
				box.createDiv({ cls: "pickpen-debug-log-empty", text: "暂无日志（当前级别无匹配时同样如此）" });
				return;
			}
			for (const entry of list) appendLine(entry);
			box.scrollTop = box.scrollHeight;
		};
		renderAll();

		// 复制当前筛选可见的日志（移动端 WebView 不支持 Clipboard API 时提示手动复制）
		new ButtonComponent(bar)
			.setButtonText("复制")
			.onClick(async () => {
				const entries = filteredEntries();
				if (entries.length === 0) {
					new Notice("暂无日志可复制");
					return;
				}
				const text = entries.map((e) => `${e.time} [${e.level.toUpperCase()}] ${e.message}`).join("\n");
				const copied = await copyText(text);
				new Notice(copied ? `已复制 ${entries.length} 条日志` : "复制失败：请手动长按选择复制");
			});

		// 新日志：命中当前筛选才上屏（不命中仍留缓冲，切回级别时 renderAll 补显）
		this.debugCleanup = debugLog.subscribe((entry) => {
			if (levelFilter === "all" || entry.level === levelFilter) appendLine(entry);
		});
	}

	// renderStatusCard 状态卡片：状态点、阶段进度和当前路径（class 由 deriveStatus 决定）
	// renderEncryptionSection 加密仓库的状态区：只展示解锁状态与「在本设备记住」，
	// 不提供锁定/解锁按钮——需要解锁时同步会主动弹窗。
	// 仓库密码绝不写入设置项（data.json 会随 vault 被 iCloud 同步到其他设备）。
	private renderEncryptionSection(containerEl: HTMLElement): void {
		new Setting(containerEl)
			.setName("端到端加密")
			.setDesc(
				vaultKeys.isLocked()
					? "未解锁：需要输入仓库密码后才能继续同步"
					: vaultKeys.isPathEncrypted()
						? "已解锁：内容、文件名与目录名都在本机加解密，服务端只保存密文与不透明路径"
						: "已解锁：内容在本机加解密，服务端只保存密文（文件名与目录仍为明文，可在仓库管理中升级）",
			);
		new Setting(containerEl)
			.setName("在本设备记住仓库密码")
			.setDesc(
				"默认开启：重启本设备后自动解锁，并可在仓库管理中查看密码；关闭后每次重启都需要重新输入密码。" +
					"密码与内容密钥只保存在设备本地，不会随 vault 同步到其他设备；" +
					"共用该设备的他人可读取本地文件并解密仓库内容，请谨慎保留。",
			)
			.addToggle((toggle) =>
				toggle.setValue(vaultKeys.remember).onChange((value) => {
					this.plugin.setRememberVaultPassword(value);
					if (value && vaultKeys.isLocked()) new Notice("将在下次解锁后记住");
				}),
			);
	}

	private renderStatusCard(containerEl: HTMLElement): void {
		const card = containerEl.createDiv({ cls: "pickpen-status-card" });
		this.statusCardEl = card;
		card.createDiv({ cls: "pickpen-status-dot" });
		const content = card.createDiv({ cls: "pickpen-status-content" });
		this.statusTextEl = content.createDiv({ cls: "pickpen-status-text" });
		this.statusProgressEl = content.createDiv({ cls: "pickpen-status-progress" });
		// 进度条：纯装饰（百分比文本已表达同一信息），不进入无障碍树
		const metrics = content.createDiv({ cls: "pickpen-status-metrics", attr: { "aria-hidden": "true" } });
		this.statusMetricsEl = metrics;
		this.statusBarFillEl = metrics.createDiv({ cls: "pickpen-status-bar" }).createDiv({ cls: "pickpen-status-bar-fill" });
		this.statusPercentEl = metrics.createDiv({ cls: "pickpen-status-percent" });
		this.statusPathEl = content.createDiv({ cls: "pickpen-status-path" });
		this.statusTransferEl = content.createDiv({ cls: "pickpen-status-transfer" });
		this.statusBlockedEl = content.createDiv({ cls: "pickpen-status-blocked" });
		// 冲突副本入口。href="#" + preventDefault：链接天然可聚焦、可回车触发，
		// 不必再用 tabIndex + role 手工补齐无障碍语义
		this.statusConflictEl = content.createEl("a", { cls: "pickpen-status-conflict", href: "#" });
		this.statusConflictEl.addEventListener("click", (evt) => {
			evt.preventDefault();
			this.openFirstConflictCopy();
		});
		this.refreshStatusCard();
	}

	/** 打开第一个待处理冲突副本（v1 不做列表视图，逐个处理即可） */
	private openFirstConflictCopy(): void {
		const path = syncState.conflictCopyPaths[0];
		if (!path) return;
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return;
		// 先关设置页再打开文件，否则文件开在模态窗背后，用户看不到跳转结果。
		// 延后一拍是照 Obsidian 自己的用法（app.js 里关闭设置后同样用 setTimeout 接后续动作）：
		// 关闭过程本身要收尾，同一拍里接着做事会与它的焦点恢复打架
		closePluginSettings(this.app);
		window.setTimeout(() => {
			void this.app.workspace.getLeaf(false).openFile(file);
		}, 0);
	}

	// refreshStatusCard 就地更新卡片 DOM（订阅回调；绝不重绘整页）
	private refreshStatusCard(): void {
		if (!this.statusCardEl) return;
		const s = deriveStatus(this.plugin.settings, syncState);
		this.statusCardEl.setAttribute("class", `pickpen-status-card is-${s.mod}`);
		const running = syncState.sessionRunning ? syncState.progress : null;
		const progress = running ? formatProgress(running) : null;
		const percent = running ? progressPercent(running) : null;
		this.statusTextEl!.textContent = s.mod === "syncing" && progress ? `同步中：${progress.text}` : s.text;
		this.statusProgressEl!.textContent = progress && s.mod !== "syncing" ? progress.text : "";
		this.statusProgressEl!.hidden = !progress || s.mod === "syncing";
		// 进度条只由总量是否可知决定显隐；阶段文案在主行与独立行之间搬家不影响它
		this.statusMetricsEl!.hidden = percent === null;
		if (percent !== null) {
			this.statusBarFillEl!.style.width = `${percent}%`;
			this.statusPercentEl!.textContent = `${percent}%`;
		}
		this.statusPathEl!.textContent = progress?.path ?? "";
		this.statusPathEl!.hidden = !progress?.path;
		// 崩溃现场提示：只在本次运行还没成功跑完一轮时显示
		const interrupted = syncState.interruptedTransfer;
		this.statusTransferEl!.textContent = interrupted
			? `上次同步在${interrupted.kind === "upload" ? "上传" : "下载"} ${interrupted.path}（${formatTransferSize(interrupted.bytes)}）时中断，本次已重新开始`
			: "";
		this.statusTransferEl!.hidden = !interrupted;
		// 未同步文件：点名文件与原因，并说明其他文件不受影响（别让用户以为整轮失败）
		this.statusBlockedEl!.textContent = s.detail ?? "";
		this.statusBlockedEl!.hidden = !s.detail;
		const conflicts = syncState.conflictCopyPaths.length;
		this.statusConflictEl!.textContent = conflicts > 0 ? `查看冲突副本（${conflicts}）` : "";
		this.statusConflictEl!.hidden = conflicts === 0;
	}
}

// deriveStatus 状态判定（优先级：未登录 → 暂停 → 出错 → 未同步文件 → 同步中 → 本地待同步 → 冲突副本 → 已全部同步）
// detail：未同步文件的文件名与原因（仅未同步态有），由状态卡片作为副行展示
export function deriveStatus(
	settings: PluginSettings,
	state: SyncState,
): { mod: string; text: string; detail?: string } {
	if (!settings.accessToken) return { mod: "yellow", text: "未登录：登录后开始同步" };
	if (state.pausedReason) return { mod: "yellow", text: `已暂停：${state.pausedReason}` };
	if (state.storageLimitExceeded) return { mod: "red", text: "同步已暂停：云端存储已满" };
	if (state.lastError) return { mod: "red", text: `同步出错：${state.lastError}` };
	// 未同步是「个别文件本轮没传上去」，其他文件都已同步：黄色提醒，措辞不写成失败
	if (state.blockedPaths.length > 0 || state.blockedDetails.length > 0) {
		const summary = summarizeBlocked({
			blockedPaths: state.blockedPaths,
			blockedDetails: state.blockedDetails,
			maxFileSizeBytes: state.maxFileSizeBytes,
		});
		return { mod: "yellow", text: summary.headline, detail: summary.detail };
	}
	if (state.recoveryPending && !state.sessionRunning) return { mod: "yellow", text: "等待恢复上次同步，请联网后重试" };
	if (state.sessionRunning) return { mod: "syncing", text: "同步中：正在准备同步" };
	// 本地改动尚未到远端（含防抖等待/暂停后恢复）：不能让卡片显示「已全部同步」
	if (state.pendingCount > 0) return { mod: "syncing", text: `${state.pendingCount} 项本地改动等待同步` };
	// 冲突副本不是同步失败（两边内容都在），所以排在「同步中」之后、完成态之前：黄色提醒而非红色
	if (state.conflictCopyPaths.length > 0)
		return { mod: "yellow", text: `同步完成，有 ${state.conflictCopyPaths.length} 个冲突副本待处理` };
	// 自动同步关闭：即使没有待同步项，也不能显示「已全部同步」
	if (settings.autoSync === false) return { mod: "yellow", text: "自动同步已关闭，点击同步按钮手动同步" };
	return state.allSynced ? { mod: "green", text: "已全部同步" } : { mod: "yellow", text: "等待同步" };
}
