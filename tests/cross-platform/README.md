# Android 与桌面端联测

适用于 x86_64 NixOS，使用现有 obsidian 命令（已验证桌面 1.16.2，要求可定位 resources/obsidian.asar）、可读写的 /dev/kvm、Nix flakes、Python 3、curl、unzip、flock 和标准 Linux 工具。首次使用前请阅读并确认适用的 [Android SDK 许可](https://developer.android.com/studio/terms) 和 [Obsidian 使用条款](https://obsidian.md/terms)。预留约 8 GiB 可用空间和内存余量。无需 Android Studio、系统服务或修改 niri。

在项目根目录执行

```sh
nix shell nixpkgs#nodejs_24 -c npm ci
sh tests/cross-platform/run.sh --smoke
sh tests/cross-platform/run.sh
```

最后两条任选其一。每次从当前工作区重建发行 ZIP 和测试服务端。入口从 Nix 获取 Node、patchelf 和运行库，仅修补缓存内的 Linux SDK 可执行文件。Google 官方 SDK 和 [Obsidian 官方 Android APK](https://github.com/obsidianmd/obsidian-releases/releases/tag/v1.16.2) 在首次解包前核对 SHA-256。桌面临时配置使用单独安装的 obsidian-launcher 3.5.0，未加入项目依赖。更换应用版本时同时检查 APK 摘要、桌面版本参数和英文引导文本。

## 隔离与证据

- [Android Emulator](https://developer.android.com/studio/run/emulator-commandline) 使用全新 AOSP 35 x86_64 数据盘、4 核、3072 MiB、1080×2160、440 dpi、SwiftShader，无窗口且不加载快照。桌面使用独立 HOME、XDG、Electron user-data-dir 和无头渲染，CDP 仅用于本机截图。
- [ADB](https://developer.android.com/tools/adb) 使用单独的 15037 服务端和指定的 emulator-5586。启动前检查 5586、5587、15037、19725 和 19726，端口占用时退出。Android 经 adb reverse 访问回环代理，桌面直连同一临时服务。故障只作用于代理，不改系统网络。
- UI Automator 按可访问性节点定位建库、目录授权及信任按钮。文件管理权限由 ADB 在一次性设备内授予。正式插件从 ZIP 原样提取。仅在临时库另装 ink-lab，通过配置目录交换带启动标识和请求编号的命令。探针使用真实 Obsidian 文件 API、插件配对、加密、绑定及同步入口。仅观察 Base、Pending 和本地变更证明，不写入或模拟这些状态。
- 每轮输出目录位于 XDG_CACHE_HOME（默认 ~/.cache）下 private-ink-lab/results.*。不要分享 work.* 临时目录，其中含一次性凭证。正常退出和异常抛出都会清理运行目录。主机断电或 SIGKILL 后先确认无残留进程再移除遗留的 work.*。同一用户不要并行运行两轮。

## 如何判断结果

快速模式实际配对两个设备，桌面创建正文和路径都加密的仓库，Android 加入后拉取笔记、修改并回传。测试从宿主文件系统和 adb exec-out 读取原始字节，对照合成预期值，并检查文件集合、两端基线 ID、错误与 Pending。全量模式继续进行以下检查。

1. 切断 Android 的测试连接，离线改正文。等待已落盘的有效修改证明，强停应用，桌面跨目录改名。重启后验证唯一文件、原 ID 和远端历史条数。该用例刻意等待应用保存完成，未模拟在每次按键后立即断电。
2. 附件按字节比较，删除后再同步。连续停用和启用，检查监听器、轮询状态、设备身份及绑定。
3. 代理仅传递部分 PUT 请求体，强停后重启。另一轮扣留 CommitSnapshot 响应，在桌面确认新正文已提交后强停 Android。离线启动后校验未决状态和设置提示，恢复网络再校验收敛。
4. 不同段落归并、同一行冲突、删除遇到修改。验证副本数、两份内容和重复同步后的文件集合。切换自动模式，检查桌面新建文件和 Android 离线编辑能经轮询和真实引擎恢复。
5. 通过 Obsidian 命令打开历史页。截图供人工复核，不作为视觉像素断言。

受宿主版本影响最大的部分是首次引导、插件内部入口和设置文本。出现超时时先检查 failure.png 和最后一个步骤。不要关闭断言、篡改基线或改用个人库排查。模拟器无法代表国产 ROM 的后台限制、触屏输入法和真实公网 TLS 链路。

## 维护说明

- 模拟器端用 adb exec-out 分参数读取二进制文件。不要再把路径包一层 shell 引号，否则含空格的冲突副本会出现假阴性。
- 插件的远端内容摘要受仓库加密影响。通过合成明文字节单独核对内容，结合变更记录中的 ID、摘要存在性、身份未断开标记及后续实际归并结果验证身份。
- 上传中热重载时，代理扣留 PUT，探针停用插件并启动新实例，释放请求后检查旧实例没有新增 CommitSnapshot。新实例完成同步后预期只增加一个 Android 提交。提交响应丢失用例也检查恢复没有额外提交。此计数不涵盖所有读请求和桌面端。
- WebView 在系统设置页上可能无法通过主文档 innerText 找到可见文本。优先观察 Android 无障碍节点并按真实 bounds 定位，不能假设固定坐标。所有屏幕截图均为临时设备或临时桌面页面的原始截图。

每次执行的 result.txt 记录 PASS 或失败的异常类型，steps.log 仅记录单调时钟、端点及操作名。以进程退出码为最终依据，若环境准备失败可能只留下终端输出。不要把 adb 或 Obsidian 原始调试日志打包分享。测试目录中的探针不能复制到正式库，它具有创建、移动和删除测试文件的能力。

### 增量和覆盖升级

完整模式会在保留图片和其他条目的情况下从桌面更新一篇笔记，核对 Android 代理只观察到一次增量清单响应且没有全量重试，并核对文件、身份和未决状态。代理仅计数，不写请求头或路径。故障注入与真实增量响应的逐字段验证见 tests/private-sync.test.ts。

可选升级演练要求本地已有可信的 dist/private-ink-0.2.5.zip。在项目根目录运行 `INK_LAB_UPGRADE_FROM=0.2.5 sh tests/cross-platform/run.sh`，不要附加 --smoke。桌面及服务端使用当前构建，Android 从旧版开始。旧版离线编辑落盘并强停后，仅推送新版 main.js、styles.css 和 manifest.json 到一次性设备。重启后核对版本、设备 ID、绑定、正文、文件 ID 和历史，并继续其余完整场景。该操作不涉及线上 BRAT 下载。

0.3.1 的升级验收使用 `INK_LAB_UPGRADE_FROM=0.3.0 sh tests/cross-platform/run.sh`。完整模式核对代理观察到的增量与 Android 本机收到、已应用计数分别增加一次，检查热重载后保留统计。两端通过测试探针打开真实设置页，点击统计摘要，检查展开宽度和横向溢出，保存 diagnostics-D.png 和 diagnostics-A.png，再点击重置并核对计数。桌面通过调试连接保持 1280×800 视口，避免仅截屏时改变布局。图片包含临时设备信息，请勿上传。

### Android 文件可靠性专项

- `sh tests/cross-platform/run.sh --host-io` 在新建的 Android 库中只装 ink-lab，未安装 Private Ink。分四批各运行 150 组 Vault 文本创建、修改、二进制创建，立即用 adapter 读回。只记录类型、序号、字节数（样本全为 ASCII）和索引大小。有任何不一致即失败。适合单独排查宿主，不用作跳过正式联测的依据。
- `sh tests/cross-platform/run.sh --reliability` 每次创建一对加密设备，完成 4 轮上传强停、重载、异段编辑，最后测试合法空文件及清空。第 1、3 轮尽量维持原时序，第 2、4 轮增加独立读回。正文首字符按轮次变化，防止对象复用绕过 PUT。测试代理截获密文首块，后续按稳定文件 ID 读取历史对象，核对对象摘要、首块、加密长度与提交次数。临时摘要随测试目录清除。
- 版本对照时在两个临时目录分别导出目标 Git 提交，使用同一份 tests/cross-platform 目录和匹配的依赖，分别运行专项。专项模式不与 INK_LAB_UPGRADE_FROM 同用。最终仍需跑完整升级流程。
- 常规 write 指令在 Vault API 返回后读回正文，输入不符立即失败，不重写。完整模式在强停前后及启动后另行检查。若出现异常请保留失败批次，禁止把意外空文件当作预期空文件或以重跑成功替代分析。
