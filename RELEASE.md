# dsh-session-recycler-cross v0.5.0 发布说明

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
