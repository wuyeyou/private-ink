# Private Ink

用自己的服务器在电脑和手机之间同步 Obsidian 笔记。Private Ink 提供一个 Obsidian 插件和一个单用户服务端，支持正文与路径加密、文件历史、删除恢复、选择性同步和冲突副本。

[下载发行版](https://github.com/wuyeyou/private-ink/releases/latest) · [安装插件](#安装插件) · [部署服务端](#部署服务端) · [隐私说明](PRIVACY.md) · [测试记录](TESTING.md)

**0.2.0 是首个公开版本，仍在早期开发。** 请先用两个空白测试库验证，再接入已备份的笔记。一个服务端面向同一位用户的多台可信设备。所有已配对设备都能管理和删除所有云端仓库。项目不提供公共同步节点。

## 如何开始

1. 在自己的服务器[部署服务端](#部署服务端)，准备 HTTPS 地址和配对密钥。也可以先在一台电脑上运行本地测试服务。
2. 在每台设备的 Obsidian 中[安装插件](#安装插件)。打开「设置 → Private Ink → 设备和仓库」，输入服务器地址（例如 `https://sync.example.org`）、设备名称和配对密钥。
3. 第一端创建仓库，建议保持正文和路径加密开启。将独立的仓库密码离线保管。绑定后等待第一次同步完成。
4. 第二端从空白本地库开始，选择同一个云端仓库并输入仓库密码。绑定会触发同步。核对文件、附件和历史，再启用日常使用。

侧栏可立即同步。右键已同步的笔记可查看版本历史。设置中可恢复已删除的文件、管理仓库和配置同步范围。避免多个同步工具同时写入一个本地库。

## 安装插件

需要 Obsidian **1.13.0 或以上**。桌面端和移动端使用同一插件。

### 使用 BRAT 安装和更新

1. 在 Obsidian 社区插件市场搜索、安装并启用 **BRAT**。
2. 在命令面板运行 **BRAT: Add a beta plugin**，或在 BRAT 设置中添加插件。输入 `wuyeyou/private-ink`，选择最新版本并确认安装。
3. 在「第三方插件」中确认 Private Ink 已启用。每台设备都需单独安装。
4. 更新时运行 BRAT 的 **Check for updates to beta plugins and UPDATE** 命令，或在 BRAT 设置中启用启动检查。若固定了旧版本，需要先解除固定。升级前请查看发行说明并备份。

BRAT 从 GitHub 读取发行文件，独立于同步服务。公开仓库无需提供私人同步密钥。详见 [BRAT 使用说明](https://tfthacker.com/brat-plugins)。

### 手动安装

下载 [Releases](https://github.com/wuyeyou/private-ink/releases) 中的 `private-ink-0.3.1.zip`，不要选择 GitHub 自动生成的源码压缩包。解压至库的 `.obsidian/plugins/`，确认文件路径为 `private-ink/manifest.json`、`private-ink/main.js`、`private-ink/styles.css`。重启 Obsidian 后启用。发行页另有独立插件文件、许可和 SHA256SUMS。

## 部署服务端

下文的 `sync.example.org` 和 `192.0.2.10` 均为虚构示例。请换成自己的主机及公网地址。客户端只填写服务源地址，服务端的 INK_URL 还需带 `/api`。

### 从源码构建

在安装了 Git、Node.js 24、npm 和 Python 3 的电脑上执行。部署脚本还需 Bash、SSH、SCP 和 tar。

```sh
git clone --branch 0.3.1 https://github.com/wuyeyou/private-ink.git
cd private-ink
npm ci
npm run build:server
npm run package
```

输出为 `dist/ink.cjs` 和 `dist/private-ink-0.3.1.zip`。使用现成插件时可跳过最后一步。服务端依赖已打包，运行时只需 Node.js 24。源代码检查可运行 `npm run typecheck && npm run lint && npm test`。

### 仅本机试用

使用新的空目录，在同一终端执行。首次初始化只输出一次配对密钥，请勿将终端输出贴到公开渠道。

```sh
umask 077
export INK_DIR="$(mktemp -d)"
echo "$INK_DIR"
node dist/ink.cjs init
node dist/ink.cjs serve
```

客户端填写 `http://127.0.0.1:8732`。按 Ctrl+C 停止。重新运行时使用同一 INK_DIR。临时目录可能被系统清理，正式部署请使用持久目录。HTTP 仅限回环，手机上的 127.0.0.1 指向手机自身。

### 长期运行

推荐全新、独占的 **Debian 13 x86_64** 主机，使用 systemd，准备足够的存储及备份空间。脚本通过 root SSH 安装专用 Node 运行时、受限系统用户、服务和每日快照任务。先阅读 [安装脚本](deploy/install.sh)。在本地源码目录运行：

```sh
./deploy/install.sh root@sync.example.org
```

服务只监听 `127.0.0.1:8732`，数据目录为 `/var/lib/private-ink`。不要向公网放行 8732。保留管理员 SSH 访问，按 HTTPS 方案开放 443 和证书验证所需的 80 端口。

### HTTPS

**已有域名和反向代理**。配置受信任的 TLS 证书，将 `/api/` 原样转发至回环端口，保留 GET、PUT、POST 和 OPTIONS。关闭记录临时授权 URL 的访问日志，允许大文件传输。以下为已有 Nginx HTTPS 站点的配置片段：

```nginx
location /api/ {
    proxy_pass http://127.0.0.1:8732;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_request_buffering off;
    proxy_buffering off;
    client_max_body_size 513m;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
    access_log off;
}
```

在服务器端配置对外地址，重载前检查配置。外部地址和客户端输入必须同源，否则附件传输将被拒绝。

```sh
echo 'INK_URL=https://sync.example.org/api' > /etc/private-ink.env
nginx -t && systemctl reload nginx
systemctl restart private-ink
```

**只有公网 IPv4 的独占新主机**。可选用 [TLS 脚本](deploy/tls.sh)。此脚本会配置 Nginx 默认站点、通过 Certbot 自动接受证书服务条款并申请公开短期 IP 证书。IP 会公开登记。已有站点请手动配置，不要运行此脚本。确认接受上述行为后，在本地执行：

```sh
scp deploy/tls.sh deploy/nginx.conf deploy/ink-renew.* root@192.0.2.10:/opt/private-ink/stage/
ssh root@192.0.2.10 'apt-get update && bash /opt/private-ink/stage/tls.sh 192.0.2.10'
```

保持 TCP 80 可用于 ACME 验证。检查 `systemctl list-timers ink-renew ink-snapshot` 和 `journalctl -u ink-renew`。有域名时建议使用前一种方案。完成 HTTPS 配置后，以实际客户端执行一次小文件上传、下载和版本历史检查。

## 设备与密钥管理

在服务器 root 终端运行 `cat /root/private-ink.key` 查看安装脚本生成的配对密钥。仅在可信设备间传递。使用 `private-ink devices` 查看授权。撤销单台设备用 `private-ink revoke 设备ID`，撤销全部用 `private-ink revoke-all`。本地退出登录只清除本机会话。

如需轮换配对密钥，在服务器上执行：

```sh
umask 077
private-ink reset-key > /root/private-ink.key.new && mv /root/private-ink.key.new /root/private-ink.key
```

轮换不撤销已有授权。设备丢失时应同时撤销设备并更换配对密钥。仓库密码用于本地解密，与配对密钥不同。管理员重置配对密钥不能找回仓库密码。

## 加密与限制

- 新建加密仓库在本地加解密正文和路径。服务端仍能看到仓库名、大小、时间、对象哈希和路径层级等元数据。对已有明文仓库启用加密不会追溯加密旧版本。
- 选择在设备记住密码时，本地存储含可恢复密码及密钥。保护设备、插件和备份，详见 [隐私边界](PRIVACY.md)。
- 重启后可以利用本机保存的修改、改名和移动线索。仅对可验证的单篇 Markdown 笔记尝试跨路径归并。应用被立即强杀、密码未解锁、在应用外替换文件或线索过期时，可能保留两份。请先核对两端内容与历史，再手动处理。
- 同步使用快照、文件身份和共同版本判断改动。能确认身份时可归并一端改名与另一端编辑。证据不足时可能保留多个文件，请查看冲突通知和历史。不会主动整理已有重复文件。
- 服务端为单进程 SQLite，单文件明文上限 512 MiB。大库和大附件受设备内存限制，移动端同步时请保持前台。历史不会自动裁剪，注意剩余空间。
- 这不是多租户系统。勿将配对密钥分发给互不信任的用户。删除整个云端仓库会删除其在线历史。同步不能代替独立备份。

## 升级

先让各端完成同步，分别备份并暂停同步。阅读目标版本发行说明。手动更新仅覆盖发行文件，保留插件配置和本地同步状态。0.2.1 至 0.2.5 可直接覆盖升级到 0.3.0，无需重新配对、绑定或迁移服务端数据库。仅遇到 0.2.2 之前的未验证基线时，首次同步会重新核对旧基线，包括同步范围内符合大小限制的附件，大库请预留时间。之后未变化且已验证的文件继续走快速扫描。更换服务器前应先保存所有本地改动，新地址将建立独立设备身份。

**0.3.0 支持增量文件清单。** 建议先更新服务端，再逐台更新插件。与 0.2.5 混用时自动传输完整清单。两端升级后，服务端可以只发送从已知版本以来发生变化的路径及其最终状态。首次连接、服务端重启后缺少记录、长时间离线或校验失败时会使用完整清单。完整清单只包含元数据，不会因此重新下载所有附件。无需开启新选项。

如需回退，可在所有设备完成同步后暂停插件，保留数据目录及本地配置，换回 0.2.5 的插件或服务端程序。回退前也应备份。BRAT 只更新客户端。若反向代理过滤自定义请求头，仍可全量同步。请避免记录认证头及清单请求头。

首次从 0.2.4 升级时，请先等旧版同步结束，再停用并覆盖安装。旧版无法参与新版的热重载交接。之后在同一个 Obsidian 实例内重新启用插件时，新实例会等待旧实例完成正在执行的安全写入。不要同时用多个进程打开同一份本地库。

看到“等待恢复上次同步”时请保持文件和插件数据原样。联网后自动同步会再次检查，手动模式请点同步按钮。不要删除同步日志或通过解绑来重试。若原生文件操作一直无响应，先保存编辑，完整退出 Obsidian 后再打开。

服务端升级前先导出离机备份。切换到目标发行标签的源码，执行 `npm ci` 并重新运行 `./deploy/install.sh root@sync.example.org`。脚本会重启服务，保留现有数据库、授权和 HTTPS 配置。检查 `systemctl status private-ink` 与 `private-ink verify` 后恢复客户端同步。

0.2.4 的插件与旧服务端可分开升级。更新服务端才能使用接收确认优化、异步清单压缩和下列维护统计。BRAT 只更新插件。

## 容量检查

在服务端运行 `private-ink usage`。手动检查会只读遍历对象目录和数据库引用，不读取正文，不删除数据。输出为 JSON。

| 字段 | 含义 |
|---|---|
| currentBytes | 当前清单引用的唯一对象字节数，包括历史仍在使用的相同对象 |
| historyOnlyBytes | 仅历史记录引用的唯一对象字节数 |
| unreferencedBytes | 未被引用的对象字节数，可能包含刚上传但尚未提交的内容 |
| objects / missing / temporaryFiles | 已存对象数量、缺失的引用对象数、临时上传文件数 |
| availableBytes | 文件系统可用空间 |

上述对象大小按逻辑字节计，不含数据库、目录和文件系统分配开销。用 `df -h /var/lib/private-ink` 查看剩余空间，运行一次 `du -sh /var/lib/private-ink /var/backups/private-ink` 避免重复计算同盘硬链接。同步和 GC 期间的统计可能变化。如果 missing 非零，暂停维护，复查并运行完整校验。不要手动删除对象或 WAL。

默认保留全部在线历史。删除单个文件不会回收其历史正文，反复修改大附件会积累完整版本。删除整个云端仓库会同时删除该库在线历史。建议每月检查增长趋势，提前为快照和导出留足空间。

## 备份、校验和恢复

`private-ink verify` 成功后输出校验的唯一对象数 objects、实际读取的字节数 bytes 和耗时 verifyMs。snapshot 与 backup 还输出包含校验的总耗时 totalMs，单位均为毫秒。定时日志会区分生成、跳过和失败阶段。若出现失败，检查剩余空间和上次成功时间，确认没有正在运行的任务后检查残留的 `.creating-*` 目录。只有发布成功的 daily 目录参与轮换。保留失败现场供排查。

每天按服务器本地时间 03:30 生成 `/var/backups/private-ink/daily-日期`，保留约 14 天，SQLite 独立快照配不可变对象硬链接。每天校验完整性、当前根及全部引用对象。磁盘可用空间不超过 1 GiB 会拒绝新快照。目录名使用服务器本地日期，同一天已有目录时跳过并记录日志。用 `systemctl list-timers ink-snapshot.timer` 核对下次触发时间，用 `journalctl -u ink-snapshot.service` 核对执行结果。首次部署当天的快照可能是空库。首次导入后检查快照对象并用 `INK_DIR=快照目录 private-ink verify` 校验，不要只看服务退出码。**同盘快照无法防止整盘丢失。** 首次导入后及升级前应额外导出并保管离机副本。

旧部署仅更新快照任务时，先确认数据和快照目录位于可互建硬链接的同一挂载。将本版本的 `deploy/snapshot.sh` 和 `deploy/ink-snapshot.service` 分别安装到 `/opt/private-ink/snapshot.sh` 和 `/etc/systemd/system/ink-snapshot.service`，再执行 `systemctl daemon-reload`、`systemctl start ink-snapshot.service`，按上文核对日志、快照和定时器。无需重启同步服务。快照单元以专用用户运行，使用 `ProtectSystem=full` 和 `ProtectHome=yes`。避免为两个目录分别创建独立的可写挂载，否则硬链接可能报 `EXDEV`。

```sh
# 在本机执行。每次使用新的目录名，确保服务器有完整复制所需空间。
ssh root@sync.example.org 'private-ink backup /var/backups/private-ink/export-01'
umask 077
mkdir -p ./backups
scp -r root@sync.example.org:/var/backups/private-ink/export-01 ./backups/export-01
INK_DIR="$PWD/backups/export-01" node dist/ink.cjs verify
```

恢复前暂停所有客户端，先在独立路径校验备份。将备份目录复制到目标服务器 /var/backups/private-ink/ 下并确保 private-ink 可读。以下命令在服务器执行，保留原目录用于回滚。

```sh
set -eu
src=/var/backups/private-ink/export-01
chown -R private-ink:private-ink "$src"
INK_DIR="$src" private-ink verify
systemctl stop ink-snapshot.timer ink-snapshot.service private-ink
mv /var/lib/private-ink "/var/lib/private-ink.before-$(date +%s)"
cp -a "$src" /var/lib/private-ink
chown -R private-ink:private-ink /var/lib/private-ink
private-ink verify
private-ink revoke-all
umask 077
private-ink reset-key > /root/private-ink.key.new && mv /root/private-ink.key.new /root/private-ink.key
systemctl start private-ink ink-snapshot.timer
```

恢复会使云端时间线回退。先用空白本地库重新配对并下载核验，再从各端独立备份找回较新的笔记。不要直接让旧基线参与自动同步。迁移时在新机先部署再恢复，最后切换设备。

`private-ink verify` 检查数据库和文件。`private-ink gc` 仅预览，确认备份有效后用 `private-ink gc --apply` 清理超过七天且当前清单、全部历史均未引用的对象。避免与备份同时执行。已有版本不会因 GC 消失，快照引用的空间要到快照轮换后才释放。

## 来源与许可

感谢 [Pickpen Sync](https://github.com/recurengine/pickpen) 的作者和贡献者。Private Ink 源自 Pickpen Sync 1.8.3，继承了快照同步、加密、冲突处理和历史管理等技术实现，并独立维护自己的客户端和单用户服务端。项目不提供 Pickpen 官方账号、支付、推广或错误上报服务，不要求兼容其官方服务器。

采用 [MIT 许可证](LICENSE)，保留原始版权声明。另见 [第三方许可](THIRD_PARTY_NOTICES.md) 和 [维护约定](AGENTS.md)。

## 0.3.1 同步统计

在设置的「诊断 → 同步统计」展开查看，点「刷新」读取本机计数，无需开启调试日志。「重置统计」只清空此设备此本地库的统计，不影响笔记、恢复记录或服务器。切换绑定不会自动分组，比较前可以重置。客户端与服务端可从 0.3.0 分别升级，按上文覆盖发行文件或替换服务端程序并重启即可。回退时同样先完成同步并备份，再换回 0.3.0 的程序文件，保留配置和数据。无需数据库迁移。

服务端每运行一小时向 systemd journal 输出一行活动汇总，正常 SIGTERM 停服补写尾段。可在项目根目录运行以下只读查询，把主机名换成 SSH 别名。

```sh
ssh sync.example.org 'journalctl -u private-ink --since "7 days ago" --no-pager -o cat --grep=ink_stats_v1' | python3 deploy/stats.py
```

统计包含查询时间内写出的整个周期，缺字段按零计算。没有活动、当前周期未结束、日志轮转或进程被强杀都可能缺少样本。详见[口径和判断方法](TESTING.md#031-同步统计)及[隐私说明](PRIVACY.md)。
