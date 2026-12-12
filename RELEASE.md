# dsh-session-recycler-cross v0.5.3 发布说明

修一处显示瑕疵：行内时间取不到时会留下悬空的分隔点。

## 现象

`1.1 MB · 创建 12-09 · · 9 个子代理` —— 更新时间读不到时，那一格空着，
但它前后的两个 `·` 还在，看起来像多打了一个点。

## 原因

副信息的每一项后面都硬写了一个 `·`，靠 `null` 遮住内容却遮不住分隔符。

## 改动

加了一个 `metaLine()`：先滤掉空项，再用 `·` 连接。有几项就连几个点，一项时一个点都没有。
待清理页和回收站页共用它，回收站的「移入 xx 前」也一并纳入。

## 上一版（v0.5.2）：脚本落盘的产物识别



这一版修**产物识别漏文件**。一条会话用 Python 脚本生成了 4 个 CSV，
插件只认出 1 个 README.md —— 用户勾了「同时删除文件产物」会以为删干净了，其实一个 CSV 都没删。

## 根因

产物识别只认两类写法：

1. `write` / `edit` 工具调用的 `file_path`
2. 命令行里的 shell 重定向和 PowerShell 的 `Set-Content` / `Out-File` / `New-Item`

模型一旦改写成「`cd 目录 && python3 - <<EOF ... open('文件.csv','w') ... EOF`」，两个都命中不了：
脚本里的 `open()` 不认识，而相对路径又落不到 cd 之后的那个目录上。

## 改动

- 识别脚本里的落盘：Python `open(path, 'w'|'a'|'x')`、Node `createWriteStream(path)`。
  只认明确的写模式 —— `open(x, encoding='utf-8')` 这种只读写法不会被当成本次产物。
- 命令里的 `cd` 会被跟踪：脚本里的相对路径按 cd 之后的目录解析成绝对路径。
- 相对路径的 shell 写入目标（`python3 x.py > 结果.txt`）现在也能识别。
  以前只认以 `/` 或盘符开头的绝对路径，相对路径整条漏掉。

验证方式：拿真实会话语料跑同一份实现，识别结果从 1 个变成 5 个，与工作区里实际存在的文件一一对应；
同一批命令里只读的 `open(..., encoding='utf-8')` 没有被误收。

## v0.5.1：面板与侧栏对齐

这一版修**面板和侧栏对不上**，另外按反馈做了几处减法。

## 标题 / 时间 / 顺序与侧栏对齐

以前面板读的是「会话目录 mtime」和「日志前 1MB 里的最后一条标题事件」，
侧栏读的是宿主的投影缓存 —— 两个数据源，注定对不上。表现是：

- 隔天接着聊的会话，面板显示的是**创建时间**（目录 mtime 只在增删文件时变，不随追加写变化）；
- 标题只从日志前 1MB 里取，日志超过 1MB 之后改的名面板看不见；
- 排序按那个错的 mtime，侧栏却是按工作区账本的数组顺序。

现在标题和更新时间都读 `~/.dsh/storages/session_projcache` 里侧栏用的同一行
（`rows.title.val` / `rows.sessionListMetadata.lastPromptAt`），顺序读
`~/.dsh/storages/workspace.json` 的 `workspaceIds` 与各工作区的 `sessionIds`。
缓存读不到时：标题退回扫日志，标题仍为空显示「（无标题会话）」；时间留空，不再拿目录 mtime 冒充。

顺带把标题读取从「解压日志前 1MB」改成「读一个小 JSON」——25 条会话的扫面从 465ms 降到 7ms。

## 回收站里标题变成一串 UUID

空标题的会话以前 `meta.title || meta.id`，直接把会话 UUID 显示出来。现在退回
「（无标题会话）」，并从回收站里备份的投影缓存行回读一次真标题。

## 减法

- 「打开所有文件目录」删除（组件、插槽、服务端 `/reveal-all`、`revealAllDirs()` 一并删）。
  「打开文件目录」保留，固定三级降级：有产物 → 最近改动的产物目录；没产物 → 工作区；都没有 → 会话日志目录。
- 面板头部的设置按钮与整个设置页删除。它原本只控制「打开哪个目录 / 一次开几个窗口」，
  现在固定为默认行为，没有可调项了。
- 「打开文件目录」右键项补上文件夹图标（以前引用的 `IconFolderOutlineRegular` 宿主并未导出，等于没有图标）。

## 界面

- 回收站行的「恢复」从灰字改成淡蓝底 + 描边的主操作；「彻底删除」平时灰字，悬停才变红。
- 每行时间拆成「创建 / 更新」两个，取不到就留空。

---

## v0.5.0 的历史：崩溃修复

这一版的主题是**跨平台**。上游 v0.3.0 只支持 Windows，在 macOS 上点一次
「打开文件目录」就会把整个 DSH 宿主进程打崩。

---

## 崩溃修复（最高优先级）

**现象**：macOS 上点「打开文件目录 / 打开所有文件目录」，DSH 直接退出，
弹出「应用无法启动或已意外停止」，诊断日志里是：

```
dsh: fatal uncaught exception: Error: spawn explorer.exe ENOENT
  errno: -2, code: 'ENOENT', syscall: 'spawn explorer.exe'
```

**根因**：`lib/index.js` 里写死了 `spawn("explorer.exe", ...)`。
`child_process.spawn()` 找不到可执行文件时抛出的是**异步 `error` 事件**，
外层 `try { ... } catch` 完全抓不住，异常冒到事件循环变成 `uncaughtException`，
宿主没有兜底处理器，进程直接退出。

**修复**：

- 新增平台适配层 `fileManager()`：macOS → `open` /`open -R`，
  Windows → `explorer.exe`（含 `/select,`），Linux → `xdg-open`；
- 所有外部命令统一走 `runDetached()`，**强制挂 `error` 监听器**，
  异常一律收敛成布尔返回值，绝不上抛；
- 打开前用 `ensureExists()` 校验路径，避免开空窗口；
- `reveal.ps1` 只在检测到 PowerShell 时才调用（Windows 专属能力）。

## 其他平台修复

### POSIX 路径识别

原 `PATH_RE` 只认 `C:\` / `.\` / `~/`，在 macOS / Linux 上
「扫描会话产物」永远返回空列表。现在增加 POSIX 绝对路径分支，
并用 `(?<![A-Za-z0-9:])` 排除 `https://` 被误判成盘符路径。

### 含空格的路径

macOS 工作区路径普遍带空格。原正则按空白切分会把
`/Users/x/DeepSeek Harness/a.txt` 截成两截且两截都不存在。
新增 `QUOTED_RE` 先扫引号内整段，再交给 `PATH_RE` 兜无空格片段。

### 大小写敏感性

`pathKey()` 原来一律 `toLowerCase()`（NTFS 假设）。Linux 大小写敏感，
`/home/A` 与 `/home/a` 会被当成同一目录，令越界保护和空目录清理的
停止判定失效。现在：Windows / macOS 忽略大小写，Linux 保持敏感。

## UI 调整

- 移除面板头部指向**上游作者仓库**的 GitHub 图标入口；
- 移除对应的 `REPO_URL` 常量与 SVG 图标。

## 已知限制

- **macOS / Linux 不高亮多选**：「打开文件目录」只会打开目录，不选中文件。
  Finder 无等价 CLI，AppleScript 方案需用户手动授予「自动化」权限，
  对高频轻量操作来说弹授权框体验更差，故选择降级并在界面说明。
- 仍保留 `reveal.ps1`（Shell COM 高亮），仅 Windows 生效。

## 验证

```sh
node --test test/          # 7 项平台回归测试
```

关键回归用例：用修复前的代码形态在 macOS 上 `spawn("explorer.exe")` 会
`EXIT=1` 崩溃；修复后的形态进程存活。
