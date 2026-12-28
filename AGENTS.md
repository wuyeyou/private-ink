# Private Ink 维护约定

## 项目定位

Private Ink 是独立维护的个人多设备 Obsidian 同步插件与单用户自托管服务端。它源自 Pickpen Sync 1.8.3。保留完整历史、MIT 版权声明、源文件署名和发行包的第三方许可。上游供按需借鉴，不要求跟踪合并或支持其账号、商业接口和服务器。引入外部实现前核对许可、依赖和网络行为。

数据安全与同步可靠性优先。以个人使用的实际收益衡量架构、协议和产品改动。可以重构，先说明解决的问题和验证方法，避免增加没有实际用途的抽象或依赖。核心同步语义、持久化格式和大规模架构改动应单独设计，明确旧端共存、迁移、失败恢复和回退路径后再实施。

## 先读什么

- 先检查 git status、分支、近期提交、README.md、PRIVACY.md 和 TESTING.md。保护已有改动。公开历史始于 0.2.0，保留已有提交和发布标签。
- src/index.ts 装配生命周期。src/private-server.ts、session-store.ts、auth.ts、remote-connect.ts 负责服务器隔离、设备会话和请求边界。服务端入口是 server/cli.ts，配对在 server/auth.ts，快照和历史在 server/sync.ts。
- src/sync/session.ts 串行协调扫描、计划、提交和落盘。planner.ts、rename-edit.ts、merge-pass.ts 决定归并，applier.ts 执行写入和回收，base-store.ts 与 pending-store.ts 负责基线和恢复。src/crypto 负责内容、路径和本机密钥。

## 数据边界

- 测试仅用合成笔记、独立临时库、临时 INK_DIR 和回环地址。真实 Obsidian 测试还要隔离 HOME、用户配置及应用数据。不要拿个人仓库、真实凭证或生产数据库做测试。deploy 下的远程脚本不是本地测试命令。部署、推送、发布及破坏性维护需要明确授权。
- 保持插件 ID private-ink 和设备本地存储作用域稳定。保护设备授权、记住的密钥、历史版本、同步状态及配置。不要把凭证、服务器地址或本机密钥放进发行包或可同步配置。插件自身及旧 Pickpen 插件目录都要排除。禁止后台遥测和预设官方服务地址。
- 沿用的 Login、email、code 分别承担配对、设备名及配对密钥。src/gen 下的 user、sync 描述符属于既有通信格式，不能按名称删除字段、重排编号或手改生成代码。保留 CSS 选择器和已有存储键的兼容性。判断去留应检查运行入口、调用方和业务价值。
- 保护共同基线、文件 ID、快照并发校验、加密寻址与历史。不可仅凭同名或同哈希推断身份，不自动清理历史重复文件。保留 0.1.1 的跨路径归并、冲突通知、写后验证、库内回收和 Pending 重放保护。身份不明时优先保留双方内容。

## 验证与交付

使用 Node 24、npm、Python 3。执行 npm ci、npm run typecheck、npm run lint、npm test、npm run package、npm run build:server 和 git diff --check。测试故障注入可能输出预期错误，以断言和退出码判断结果。

重点回归 tests/rename-planner.test.ts、tests/rename-apply.test.ts 和 tests/private-sync.test.ts。检查两种提交顺序、明文和加密、路径占用、同名重建、冲突提示、中断恢复与历史。变更客户端生命周期或存储时增加旧版升级实测，说明未覆盖的平台。

### Android 与 Linux 跨平台联测

先读 [联测手册](tests/cross-platform/README.md) 和 [测试记录](TESTING.md)。在有 KVM 的 x86_64 NixOS 主机上，从项目根目录运行。首次或依赖变化后用 `nix shell nixpkgs#nodejs_24 -c npm ci` 准备项目依赖。脚本会从当前工作区重建插件 ZIP 和服务端。

- 日常功能、界面或构建改动先跑 `sh tests/cross-platform/run.sh --smoke`，验证真实双端配对、加密绑定和双向同步。仅改文档可跳过联测。
- 涉及同步、文件身份、加密、持久化、生命周期或服务端通信时直接跑 `sh tests/cross-platform/run.sh`。完整模式包含快速验证，另检查离线强停与改名归并、上传中重载、提交响应丢失、Pending 恢复、冲突保护及自动同步。新增故障场景优先复用 `tests/cross-platform/scenarios.py` 和现有代理。
- 每个发行候选版本在版本号和打包内容确定后、创建标签前跑完整模式。若随后更改运行代码或发行产物，重新验证。GitHub Actions 常规检查不包含本机联测。保留上面的升级实测要求。
- 只使用脚本创建的一次性 AVD、隔离桌面配置、临时服务和合成数据。禁止将 ink-lab 探针装入个人库或发行包，禁止改写 Base、Pending 或伪造同步结果。不要提交缓存、截图、日志和凭证。
- 验收要求退出码为 0 且本轮输出目录的 `result.txt` 为 `PASS`。失败时检查 `steps.log`、`failure.png`（如有）及终端输出。报告测试版本、模式、用时、结果和遗漏项，区分真实宿主 UI 操作、插件 API 调用、代理故障注入和实体手机实测。环境不可用或联测失败时明确说明阻塞原因，不将该候选版本标记为已通过跨平台验收。

### 版本与发行

版本同步维护 manifest.json、package.json、package-lock.json 和 versions.json，保留旧版映射。发行包仅收录插件文件和许可。按用途拆分提交，发行标签使用与 manifest.json 完全相同的裸版本号，推送标签会触发公开发布，默认只在本地操作。不要改写已有历史。

发行前在 .github/releases/ 下添加与裸版本号同名的中文 Markdown 更新日志（如 0.2.1.md）。发布任务从标签对应提交读取，缺失时停止发布。

0.2.2 同步维护要点：Base 的 local_* 只可来自同一内容的已验证元数据。保留旧版首次复验、下一轮脏路径和 Pending 优先恢复。local-changes.ts 的本机摘要只能作为证据，禁止将其解释为删除或覆盖命令。正向证据须重新核对作用域、共同基线、文件身份、元数据及扫描哈希。身份断开的否决标记不授予超限文件删除权限。不要因为 Merkle 根相同就清除同字节重建的否决。

0.2.3 增量优化仅可继承原有可信 stat，不得以当前未验证的时间或大小更新旧哈希。新增本地落盘操作时须纳入 session.ts 的 touched 路径。完整审计、Pending 恢复和旧版首次复验不得启用 untouched。性能测试分开报告适配器调用、Base 保存和整轮同步，避免用局部数据推断移动端耗时。
