/**
 * dsh-session-recycler-cross — Server half.
 *
 * 两段式删除，语义与界面文案一一对应：
 *
 *   ① 移入回收站（可恢复）
 *      - 会话目录整体 rename 进插件回收站，同盘原子操作，不复制；
 *      - 该会话的子代理会话目录随主会话一起搬走（整棵树）；
 *      - 侧栏投影缓存行、工作区账本引用原样备份到 meta 里再摘除，
 *        所以侧栏立刻不再显示，但数据一个字节都没丢；
 *      - 日志、缓存、附件一律不动。
 *
 *   ② 彻底删除（不可恢复）
 *      - 删掉回收站里的整棵会话树（含全部子代理）；
 *      - 清投影缓存行及其 .bak 备份、工作区账本（sessionIds / 归档 / 置顶）；
 *      - 清 logs 里提到这些会话的行、清 cache 下对应条目；
 *      - 清只有它们引用过的附件对象与 files-v3 登记。
 *
 *   ③ 恢复
 *      - 目录搬回原工作区位置，投影缓存行写回原槽位，侧栏原位重现。
 *
 * 会话文件是多帧拼接的 zstd：one-shot 解压只吐第一帧，
 * 这里按帧魔数切开逐帧解，才能拿到完整正文。
 */

import { readdir, stat, mkdir, rename, rm, rmdir, readFile, writeFile, lstat } from "node:fs/promises";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, relative, isAbsolute, sep, dirname, basename, extname } from "node:path";
import { zstdDecompress } from "node:zlib";
import { promisify } from "node:util";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const name = "dsh-session-recycler-cross";
export const inject = ["webServer", "dshHomePath", "workspaceRegistry", "storageDomain", "agents", "sessions"];

const API_PREFIX = "/session-recycle/api";
const zstd = promisify(zstdDecompress);
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/* 平台判定放在模块作用域：路径识别、禁区判定、文件管理器适配都要用 */
const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";
const isLinux = !isMac && !isWin;

/* ───────────────────────── 通用工具 ───────────────────────── */

function getService(ctx, name) {
  try {
    const value = typeof ctx?.get === "function" ? ctx.get(name) : undefined;
    if (value !== undefined) return value;
  } catch { /* fall through */ }
  return ctx && ctx[name];
}

function safeErrorMessage(error) {
  if (error === null || error === undefined) return `<nullish:${typeof error}>`;
  if (typeof error === "string") return error;
  if (typeof error === "object") {
    if (typeof error.message === "string" && error.message.length > 0) return error.message;
    if (typeof error.code === "string" && error.code.length > 0) return `[code=${error.code}]`;
  }
  try { return JSON.stringify(error); } catch { return String(error); }
}

function assertSessionId(id) {
  if (typeof id !== "string" || id.trim() === "" || id === "." || id === ".."
    || /[\\/\x00-\x1f<>:"|?*]/.test(id) || /[. ]$/.test(id)) {
    throw Object.assign(new Error("会话标识不合法"), { code: "bad-request" });
  }
  return id;
}

async function decodeZstdFrames(buffer) {
  const starts = [];
  let i = buffer.indexOf(ZSTD_MAGIC, 0);
  while (i !== -1) { starts.push(i); i = buffer.indexOf(ZSTD_MAGIC, i + 4); }
  if (starts.length === 0) return "";
  const parts = [];
  for (let k = 0; k < starts.length; k++) {
    const from = starts[k];
    const to = k + 1 < starts.length ? starts[k + 1] : buffer.length;
    try { parts.push(await zstd(buffer.subarray(from, to))); } catch { /* 跳过坏帧 */ }
  }
  return Buffer.concat(parts).toString("utf8");
}

async function dirSize(dir) {
  let total = 0;
  const walk = async (d) => {
    let ents;
    try { ents = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else { try { total += (await stat(p)).size; } catch { /* ignore */ } }
    }
  };
  await walk(dir);
  return total;
}

/* ───────────────────────── 插件主体 ───────────────────────── */

export function apply(ctx) {
  const service = (n) => getService(ctx, n);
  const homePath = service("dshHomePath");
  if (typeof homePath !== "function") {
    ctx?.logger?.warn?.("session-recycle: dshHomePath 服务不可用，插件停用");
    return;
  }

  const info = (msg) => { try { ctx?.logger?.info?.(msg); } catch { /* ignore */ } };
  info("dsh-session-recycler-cross v0.5.0 已加载");

  const sessionsRoot = () => resolve(String(homePath("sessions")));
  // 数据目录刻意沿用旧名：包名后来改成了 dsh-session-recycler，但回收站里已有的会话
  // 还在 %DSH_HOME%\dsh-session-recycle\ 下，跟着改名会让老用户看不到自己的回收站。
  const pluginRoot = () => resolve(String(homePath("dsh-session-recycle")));
  const trashRoot = () => join(pluginRoot(), "trash");
  const metaRoot = () => join(pluginRoot(), "meta");
  const projCacheDir = () => resolve(String(homePath("storages")), "session_projcache", "sessions");
  const workspaceFile = () => resolve(String(homePath("storages")), "workspace.json");
  const logsDir = () => resolve(String(homePath("logs")));
  const attachmentsObjects = () => resolve(String(homePath("attachments")), "v1", "objects");
  const filesIndex = () => resolve(String(homePath("llm-deepseek")), "files-v3.json");

  const readBody = async (req) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > 256 * 1024) throw Object.assign(new Error("请求体过大"), { code: "body-too-large" });
      chunks.push(bytes);
    }
    return Buffer.concat(chunks).toString("utf8");
  };

  const send = (res, code, obj) => {
    res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(obj));
  };

  const readJson = async (file) => {
    try { return JSON.parse(await readFile(file, "utf8")); } catch { return null; }
  };
  const writeJson = async (file, data) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(data, null, 2), "utf8");
  };

  /* ── 会话扫描（含子代理） ───────────────────────────────── */

  const scanSessions = async () => {
    const root = sessionsRoot();
    const out = [];
    let projects;
    try { projects = await readdir(root, { withFileTypes: true }); } catch { return out; }
    for (const proj of projects) {
      if (!proj.isDirectory()) continue;
      const pd = join(root, proj.name);
      let subs;
      try { subs = await readdir(pd, { withFileTypes: true }); } catch { continue; }
      for (const sub of subs) {
        if (!sub.isDirectory()) continue;
        out.push({ id: sub.name, project: proj.name, dir: join(pd, sub.name), projectKey: proj.name });
      }
    }
    return out;
  };

  const sessionFile = (dir) => join(dir, "session.v4.jsonl.zstd");

  /** 会话日志的指纹：大小 + 修改时间。 */
  const logStamp = async (dir) => {
    try {
      const st = await stat(sessionFile(dir));
      return { size: st.size, mtimeMs: st.mtimeMs };
    } catch { return null; }
  };

  /** 删之前确认这条会话已经静止。
   *  隔一小段时间采两次日志指纹，变过就说明还有人在往里写 —— 这比「看它在不在
   *  运行列表里」更贴近事实：模型正在流式输出时，光看会话状态未必看得出来。
   *  日志读不到（比如已经被搬走）就当静止，交给上面的存在性判断去报错。 */
  const assertSessionQuiet = async (dir, id, label) => {
    const first = await logStamp(dir);
    if (!first) return null;
    await delay(240);
    const second = await logStamp(dir);
    if (second && (second.size !== first.size || second.mtimeMs !== first.mtimeMs)) {
      throw Object.assign(
        new Error(`「${label || id}」还在写日志，看起来正在使用中；等这一轮结束再删，或者先取消勾选它`),
        { code: "session-busy" }
      );
    }
    return second;
  };

  const readSessionHead = async (dir) => {
    const file = sessionFile(dir);
    let buf;
    try { buf = await readFile(file); } catch { return null; }
    const chunk = buf.subarray(0, Math.min(buf.length, 64 * 1024));
    const text = await decodeZstdFrames(chunk.length >= ZSTD_MAGIC.length ? chunk : buf);
    const nl = text.indexOf("\n");
    const line = nl === -1 ? text : text.slice(0, nl);
    try {
      const obj = JSON.parse(line);
      if (obj && obj.type === "session") {
        return {
          id: obj.id, cwd: obj.cwd, createdAt: obj.createdAt,
          parentSession: obj.parentSession, origin: obj.origin, delegationDepth: obj.delegationDepth
        };
      }
    } catch { /* ignore */ }
    return null;
  };

  /** 宿主投影缓存里的一行：侧栏显示的标题与「最后一次用户发言时间」都从这里来。
   *  宿主私有格式（version 7），任何一层读不到都返回 null，由调用方退回日志扫描。 */
  const readProjCacheRow = async (sessionId) => {
    if (typeof sessionId !== "string" || sessionId === "") return null;
    const doc = await readJson(join(projCacheDir(), `${sessionId}.json`));
    const rows = doc?.record?.rows;
    if (!rows || typeof rows !== "object") return null;
    return {
      title: typeof rows.title?.val === "string" ? rows.title.val.trim() : "",
      lastPromptAt: Number(rows.sessionListMetadata?.val?.lastPromptAt) || 0
    };
  };

  const readSessionTitle = async (dir) => {
    const file = sessionFile(dir);
    let buf;
    try { buf = await readFile(file); } catch { return ""; }
    const head = buf.subarray(0, Math.min(buf.length, 1024 * 1024));
    const text = await decodeZstdFrames(head);
    let titled = "";
    let firstUser = "";
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      // 会话标题事件：后出现的覆盖先出现的（provider 标题优先于 fallback 截断）
      if (obj.type === "session/title" && obj.data && typeof obj.data.title === "string") {
        titled = obj.data.title.trim();
        continue;
      }
      if (!firstUser && obj.type === "user/message") {
        const content = obj.data?.content;
        if (Array.isArray(content)) {
          const t = content.map(p => (typeof p?.text === "string" ? p.text : "")).join(" ").replace(/\s+/g, " ").trim();
          if (t) firstUser = t.slice(0, 60);
        }
      }
    }
    return titled || firstUser || "";
  };

  /** 标题与更新时间：投影缓存优先（和侧栏同源），缓存读不到才退回去扫日志 */
  const sessionTitleOf = async (id, dir) => {
    const cached = await readProjCacheRow(id);
    const title = cached?.title || (await readSessionTitle(dir));
    return { title, lastPromptAt: cached?.lastPromptAt || 0 };
  };

  /** 所有会话的头部摘要（一次扫描复用） */
  const scanHeads = async () => {
    const all = await scanSessions();
    const heads = [];
    for (const s of all) {
      const head = await readSessionHead(s.dir);
      if (!head) continue;
      heads.push({ ...s, head });
    }
    return heads;
  };

  /** 主会话 + 全部后代（子代理递归整棵树） */
  const buildTree = (rootId, heads) => {
    const byParent = new Map();
    const byId = new Map();
    for (const h of heads) {
      byId.set(h.id, h);
      const p = h.head.parentSession;
      if (!p) continue;
      if (!byParent.has(p)) byParent.set(p, []);
      byParent.get(p).push(h);
    }
    const out = [];
    const seen = new Set();
    const walk = (id) => {
      if (seen.has(id)) return;
      seen.add(id);
      const self = byId.get(id);
      if (self) out.push(self);
      for (const child of byParent.get(id) ?? []) walk(child.id);
    };
    walk(rootId);
    return out;
  };

  /** 侧栏顺序：工作区按 global.workspaceIds 的顺序，组内按各工作区的 sessionIds。
   *  这两个数组的顺序就是用户在侧栏看到的位置 —— 侧栏不按时间排，插件也不能自己按时间排。 */
  const readWorkspaceOrder = async () => {
    const order = new Map();
    const ws = await readJson(workspaceFile());
    const ids = Array.isArray(ws?.global?.workspaceIds) ? ws.global.workspaceIds : [];
    const tables = ws?.tables?.workspaces ?? {};
    ids.forEach((wid, w) => {
      const list = tables[wid]?.sessionIds;
      if (!Array.isArray(list)) return;
      list.forEach((sid, s) => {
        if (typeof sid === "string" && !order.has(sid)) order.set(sid, { workspaceIndex: w, sessionIndex: s });
      });
    });
    return order;
  };

  const listSessions = async () => {
    const heads = await scanHeads();
    const order = await readWorkspaceOrder();
    const out = [];
    for (const h of heads) {
      if (h.head.origin === "subagent" || h.head.parentSession) continue; // 子代理不单列
      const bytes = await dirSize(h.dir);
      const { title, lastPromptAt } = await sessionTitleOf(h.id, h.dir);
      const tree = buildTree(h.id, heads);
      const pos = order.get(h.id);
      out.push({
        id: h.id, cwd: h.head.cwd ?? "", bytes,
        // 标题读不到才用占位文案；时间读不到就留 0（前端显示空白），
        // 不拿目录 mtime 冒充 —— 目录 mtime 是会话创建时间，不是最后活动时间
        title: title || "（无标题会话）",
        createdAt: Number(h.head.createdAt) || 0,
        updatedAt: lastPromptAt || 0,
        workspaceIndex: pos ? pos.workspaceIndex : -1,
        sessionIndex: pos ? pos.sessionIndex : -1,
        project: h.project,
        subagents: Math.max(0, tree.length - 1)
      });
    }
    // 先按侧栏顺序；不在任何工作区里的会话排最后，组内按更新时间倒序
    out.sort((a, b) => {
      const aw = a.workspaceIndex < 0 ? Number.MAX_SAFE_INTEGER : a.workspaceIndex;
      const bw = b.workspaceIndex < 0 ? Number.MAX_SAFE_INTEGER : b.workspaceIndex;
      if (aw !== bw) return aw - bw;
      if (a.workspaceIndex >= 0 && a.sessionIndex !== b.sessionIndex) return a.sessionIndex - b.sessionIndex;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
    return out;
  };

  /* ── 产物识别 ───────────────────────────────────────────── */

  // 无论如何都不算产物的：会话日志、缓存、锁文件
  const SKIP_EXT_ALWAYS = new Set([
    ".jsonl", ".zstd", ".log", ".lock", ".tmp", ".cache", ".db", ".db-wal", ".db-shm"
  ]);
  // 二进制。时间戳兜底一律跳过（依赖目录里成千上万），但会话日志里明确写出的
  // 放行 —— 用户让助手下载一个安装包到桌面，那就是这次的产物，不能因为后缀是
  // .exe 就当他没下载过。
  const SKIP_EXT_BINARY = new Set([
    ".node", ".dll", ".so", ".dylib", ".exe", ".sys", ".bin", ".asar", ".pak", ".pdb"
  ]);
  const SKIP_EXT = new Set([...SKIP_EXT_ALWAYS, ...SKIP_EXT_BINARY]);
  // 只跳真正的依赖/版本库目录。dist、build、out 这类是构建产物，属于"生成的文件"，
  // 不能跳 —— 否则做软件留下的打包结果全看不见。
  const SKIP_DIRS = new Set([
    "node_modules", ".git", ".svn", ".hg", "__pycache__", ".venv", "venv",
    ".idea", ".vscode", ".pytest_cache", ".mypy_cache", ".cache"
  ]);
  // 时间戳兜底扫描时额外跳过的（这些目录里全是依赖，动一下就几千个文件）
  const HEAVY_DIRS = new Set([
    "node_modules", ".git", "__pycache__", ".venv", "venv", ".next", "site-packages"
  ]);
  const PROTECT_NAMES = new Set(["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", ".gitignore", "tsconfig.json"]);

  // 路径常嵌在正文/命令/日志里，按片段提取而不是要求整串就是路径。
  // 三处平台差异都在这一行里：
  //   · POSIX 绝对路径（/Users/...、/tmp/...）必须认，否则 macOS / Linux 上「识别会话产物」永远返回空列表；
  //   · (?<!:) 排除 URL —— 否则 https://example.com/a 会被当成盘符路径 "s:/example.com/a"；
  //   · 带空格的路径由 QUOTED_RE 兜（见 collectPathStrings），这里只抓无空格片段。
  const PATH_RE = /(?<![A-Za-z0-9:/])(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|~[\\/]|\/(?![/*]))[^\s"'<>|?*\r\n,;)\]}]*/g;

  // 引号里的路径可能带空格："/Users/a b/c.txt"。整段命中后先于 PATH_RE 入袋，
  // 避免上面那条无空格正则把它截成两截。
  const QUOTED_RE = /"([^"\r\n]{2,512})"|'([^'\r\n]{2,512})'/g;
  const PATHISH_RE = /^(?:[A-Za-z]:[\\/]|\/|~[\\/]|\.{1,2}[\\/])/;

  // 命令行里的路径还可能写成环境变量，例如
  //   Invoke-WebRequest -Uri $u -OutFile "$env:USERPROFILE\Desktop\x.exe"
  //   Copy-Item a "%TEMP%\b"
  // 这类前缀也要认，否则「下载到桌面」的命令一条都抓不到。
  const PATH_HEAD = String.raw`(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|~[\\/]|%[A-Za-z_][A-Za-z0-9_]*%[\\/]|\$\{env:[A-Za-z_][A-Za-z0-9_]*\}[\\/]|\$env:[A-Za-z_][A-Za-z0-9_]*[\\/]|\$(?:HOME|USERPROFILE|PWD)[\\/]|\/(?![/*]))`;

  /** 把 %USERPROFILE% / $env:USERPROFILE / ${env:TEMP} / ~ 展开成真实路径。
   *  展开失败的（变量不存在）原样返回，后面的 isAbsolute 检查会把它挡掉。 */
  const expandPathVars = (raw) => {
    if (typeof raw !== "string" || raw.length === 0) return raw;
    let s = raw;
    if (s.includes("%")) s = s.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, k) => process.env[k] ?? m);
    if (s.includes("$")) {
      s = s.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/gi, (m, k) => process.env[k] ?? m);
      s = s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k) => process.env[k] ?? m);
      s = s.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (m, k) => process.env[k] ?? m);
      s = s.replace(/\$(HOME|USERPROFILE|PWD|TEMP|TMP)\b/gi, (m, k) => process.env[k] ?? m);
    }
    if (s.startsWith("~")) {
      const home = process.env.USERPROFILE || process.env.HOME || "";
      if (home) s = home + s.slice(1);
    }
    return s;
  };

  const collectPathStrings = (node, bag) => {
    if (node === null || node === undefined) return;
    if (typeof node === "string") {
      if (node.length < 4 || node.length > 20000) return;

      // 整串本身就是路径：会话日志里 tool 的 file_path 等字段经 JSON 解码后是裸字符串，
      // 不带引号。此时空格属于路径本身（macOS 的 ".../DeepSeek Harness/..."），
      // 交给下面的无空格正则只会截成半截，最后一截都不存在。
      const whole = node.trim().replace(/[.,;:'"`\]\)}]+$/, "");
      if (whole.length >= 4 && whole.length <= 512 && /\s/.test(whole)
        && !/[\r\n]/.test(whole) && /^(?:[A-Za-z]:[\\/]|\/|~[\\/]|\.{1,2}[\\/])/.test(whole)) {
        bag.add(whole);
      }
      // 先扫引号内整段：带空格的路径（"/Users/a b/c.txt"）只能这样拿到，
      // 交给下面的无空格正则会被切成两截、两截都不存在，最后一条都识别不出。
      QUOTED_RE.lastIndex = 0;
      let q;
      while ((q = QUOTED_RE.exec(node)) !== null) {
        const v = (q[1] ?? q[2] ?? "").trim();
        if (v.length >= 4 && v.length <= 512 && PATHISH_RE.test(v)) bag.add(v);
      }
      PATH_RE.lastIndex = 0;
      let m;
      while ((m = PATH_RE.exec(node)) !== null) {
        const hit = m[0].replace(/[.,;:'"`\]\)}]+$/, "");
        if (hit.length < 4 || hit.length > 512) continue;
        // 带空格的路径（macOS 的 ".../DeepSeek Harness/..."）：无空格正则只能抓到
        // 第一个空格之前。这里向右逐段吃空格，**只有拼出来在磁盘上真实存在**才采纳 ——
        // 用存在性校验代替猜词，才不会把后面的中文正文也吞进路径。
        let best = hit;
        let tail = node.slice(m.index + hit.length);
        let acc = hit;
        for (let step = 0; step < 8; step += 1) {
          const ws = /^ +(?=\S)/.exec(tail);
          if (!ws) break;
          const rest = tail.slice(ws[0].length);
          const word = /^[^\s"'<>|?*\r\n,;)\]}]+/.exec(rest);
          if (!word) break;
          acc = acc + " " + word[0];
          tail = rest.slice(word[0].length);
          if (acc.length > 512) break;
          try { if (existsSync(acc)) { best = acc; continue; } } catch { /* ignore */ }
        }
        bag.add(best.replace(/[.,;:'"`\]\)}]+$/, ""));
      }
      return;
    }
    if (Array.isArray(node)) { for (const v of node) collectPathStrings(v, bag); return; }
    if (typeof node === "object") { for (const v of Object.values(node)) collectPathStrings(v, bag); }
  };


  /** 硬禁区判定：盘根和 denyRoots 底下一律不碰。识别产物和真正删除共用同一套规则。 */
  const isForbiddenTarget = (p, denyRoots = []) => {
    let resolved;
    try { resolved = resolve(p); } catch { return true; }
    if (/^[a-z]:[\\/]?$/i.test(resolved)) return true;
    const key = pathKey(resolved) + "/";
    return denyRoots
      .filter(d => typeof d === "string" && d.length > 2)
      .some(d => key.startsWith(pathKey(d) + "/"));
  };

  /** 把「候选路径字符串集合」解析成工作区内的真实文件列表
   *
   *  allowOutside：允许工作区之外的路径。事件解析拿到的绝对路径本来就是这次会话
   *  的写入目标（write/edit 的 file_path、命令行重定向与复制的落点），一律限制在
   *  工作区内会让 D:\buildtmp\*.ps1 这种脚本产物永远识别不到 —— 用户看到的就是
   *  「勾了删除文件产物，却没删干净」。越界路径仍受 denyRoots（盘根、系统目录、
   *  DSH 数据目录）与 SKIP_DIRS / SKIP_EXT / PROTECT_NAMES 约束。
   */
  const bagToFiles = async (bag, workspaceCwd, options = {}) => {
    const { allowOutside = false, denyRoots = [], keepBinary = false, maxBytes = 200 * 1024 * 1024 } = options;
    const workspace = workspaceCwd && isAbsolute(workspaceCwd) ? resolve(workspaceCwd) : "";
    const isDenied = (p) => isForbiddenTarget(p, denyRoots);
    const seen = new Set();
    const files = [];
    for (const raw of bag) {
      let p = raw.replace(/[),.;:'"`\]]+$/, "");
      if (!isAbsolute(p)) {
        if (!workspace) continue;
        p = resolve(workspace, p);
      }
      p = resolve(p);
      // 排除 "文件:行号" 与 NTFS 备用数据流：除盘符外不该再出现冒号。
      // 否则 lstat("D:\\x\\a.ps1:127") 会在 NTFS 上命中 ADS，凭空多出一个假文件。
      if (p.length > 2 && p.slice(2).includes(":")) continue;
      if (seen.has(p)) continue;
      seen.add(p);
      const rel = workspace ? relative(workspace, p) : p;
      const outside = !workspace || rel.startsWith("..") || isAbsolute(rel);
      if (outside) {
        if (!allowOutside) continue;
        if (isDenied(p)) continue;
      }
      // 目录段检查走绝对路径：越界路径的 rel 以 .. 开头，按 rel 查会漏掉 node_modules
      const segs = p.split(sep).slice(1);
      if (segs.some(seg => SKIP_DIRS.has(seg.toLowerCase()))) continue;
      const ext = extname(p).toLowerCase();
      if (SKIP_EXT_ALWAYS.has(ext)) continue;
      if (!keepBinary && SKIP_EXT_BINARY.has(ext)) continue;
      if (PROTECT_NAMES.has(basename(p))) continue;
      let st;
      try { st = await lstat(p); } catch { continue; }
      if (!st.isFile()) continue;
      if (st.size > maxBytes) continue;
      files.push({ path: p, rel: outside ? p : (rel || basename(p)), bytes: st.size, mtime: st.mtimeMs, outside });
    }
    files.sort((a, b) => b.mtime - a.mtime);
    return files;
  };

  /** 越界路径的硬禁区：盘根、系统目录、以及 DSH 自己的数据目录都不许当成产物删 */
  const artifactDenyRoots = () => {
    const roots = [];
    try { roots.push(dirname(sessionsRoot())); } catch { /* ignore */ }
    for (const key of ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]) {
      const v = process.env[key];
      if (typeof v === "string" && v.length > 2) roots.push(v);
    }
    return roots;
  };

  /** 删完文件后，把因此变空的目录一并收掉。
   *  rmdir 只在目录真的空时才会成功，所以不会误删还有内容的目录；再叠一条
   *  「最多往上 3 层」，避免把用户刻意留着的空目录结构也清干净。
   *  stopRoots 是「到这里就停」的位置：工作区根、DSH 数据目录、系统目录。 */
  const pruneEmptyDirs = async (files, stopRoots = []) => {
    const removed = [];
    const stops = new Set(
      stopRoots
        .filter(p => typeof p === "string" && p.length > 2)
        .map(p => pathKey(p))
    );
    const isStop = (dir) => {
      const key = pathKey(dir);
      if (key.length <= 2 || /^[a-z]:$/i.test(key)) return true;
      return stops.has(key);
    };
    const seen = new Set();
    for (const file of files) {
      let dir = dirname(resolve(file));
      for (let depth = 0; depth < 3; depth += 1) {
        if (isStop(dir) || seen.has(dir)) break;
        seen.add(dir);
        try {
          if ((await readdir(dir)).length > 0) break;
          await rmdir(dir);
          removed.push(dir);
        } catch { break; }
        dir = dirname(dir);
      }
    }
    return removed;
  };

  /** 会话目录搬走后，sessions 下的项目分组目录可能空了。
   *  只在该目录的父目录确实是 sessions 根时才动手，绝不去删别处的空目录。 */
  const pruneProjectDirOf = async (sessionDir) => {
    try {
      const projectDir = dirname(resolve(sessionDir));
      if (resolve(dirname(projectDir)) !== sessionsRoot()) return false;
      if ((await readdir(projectDir)).length > 0) return false;
      await rmdir(projectDir);
      return true;
    } catch { return false; }
  };

  /** 时间戳兜底：会话开始之后被写过的文件都算产物。
   *
   *  事件解析只能抓到 write/edit 明确写出的路径，网上下载的、文档里插入的图片、
   *  脚本自己吐出来的文件都抓不到。这里按 mtime 再扫一遍工作目录补齐，
   *  两者合并去重。
   */
  const scanByMtime = async (cwd, sinceMs, options = {}) => {
    const { maxFiles = 20000, maxMs = 8000, maxDepth = 12 } = options;
    const out = [];
    if (!cwd || !isAbsolute(cwd) || !sinceMs) return out;
    let root;
    try { root = resolve(cwd); } catch { return out; }
    const deadline = Date.now() + maxMs;

    const walk = async (dir, depth) => {
      if (out.length >= maxFiles || Date.now() > deadline || depth > maxDepth) return;
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (out.length >= maxFiles || Date.now() > deadline) return;
        const full = join(dir, e.name);
        if (e.isDirectory()) {
          if (HEAVY_DIRS.has(e.name.toLowerCase())) continue;
          await walk(full, depth + 1);
          continue;
        }
        if (!e.isFile()) continue;
        if (SKIP_EXT.has(extname(e.name).toLowerCase())) continue;
        if (PROTECT_NAMES.has(e.name)) continue;
        try {
          const st = await stat(full);
          if (st.mtimeMs < sinceMs) continue;
          if (st.size > 200 * 1024 * 1024) continue;
          const rel = relative(root, full);
          if (!rel || rel.startsWith("..")) continue;
          out.push({ path: full, rel, bytes: st.size, mtime: st.mtimeMs });
        } catch { /* 单个文件失败不影响整体 */ }
      }
    };

    await walk(root, 0);
    if (out.length >= maxFiles || Date.now() > deadline) {
      info(`产物兜底扫描到上限（${out.length} 个 / ${maxMs}ms），结果可能不全：${root}`);
    }
    out.sort((a, b) => b.mtime - a.mtime);
    return out;
  };

  /** 文件信息专用：扫描会话时间窗口内工作区全部普通文件，保留 cache/log/tmp 供分类展示。
   * 不用于 purge/delete，避免将信息清单扩大为可删除清单。 */
  const scanSessionFiles = async (cwd, sinceMs, options = {}) => {
    const { maxFiles = 20000, maxMs = 8000, maxDepth = 12 } = options;
    const out = [];
    if (!cwd || !isAbsolute(cwd) || !sinceMs) return out;
    const root = resolve(cwd);
    const deadline = Date.now() + maxMs;
    const walk = async (dir, depth) => {
      if (out.length >= maxFiles || Date.now() > deadline || depth > maxDepth) return;
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (out.length >= maxFiles || Date.now() > deadline) return;
        const full = join(dir, e.name);
        if (e.isDirectory()) {
          if (HEAVY_DIRS.has(e.name.toLowerCase())) continue;
          await walk(full, depth + 1);
          continue;
        }
        if (!e.isFile() || PROTECT_NAMES.has(e.name)) continue;
        try {
          const st = await stat(full);
          if (st.mtimeMs < sinceMs || st.size > 200 * 1024 * 1024) continue;
          const rel = relative(root, full);
          if (!rel || rel.startsWith("..")) continue;
          out.push({ path: full, rel, bytes: st.size, mtime: st.mtimeMs });
        } catch { /* 单个文件失败不影响整体 */ }
      }
    };
    await walk(root, 0);
    if (out.length >= maxFiles || Date.now() > deadline) {
      info(`文件信息扫描到上限（${out.length} 个 / ${maxMs}ms），结果可能不全：${root}`);
    }
    out.sort((a, b) => b.mtime - a.mtime);
    return out;
  };

  /* 只认「写」：write/edit 直接产出的文件，以及命令行里被写成目标的路径。
   * 仅被 read/grep 打开过的文件不算产物——那是对照用的引用。 */
  const WRITE_TOOLS = new Set(["write", "edit", "apply_patch", "create_file", "multi_edit", "write_file"]);
  const SHELL_TOOLS = new Set(["pwsh", "bash", "shell", "terminal", "run_command", "exec", "cmd"]);

  /** 从命令行里挑出「写入目标」：重定向、Set-Content/Out-File、复制/移动的目标、打包输出 */
  const SHELL_WRITE_PATTERNS = [
    // > 或 >> 后面跟的路径
    new RegExp(String.raw`(?:^|[^>])>{1,2}\s*["']?(${PATH_HEAD}[^"'\s|;),\(]+)`, "g"),
    // Set-Content / Add-Content / Out-File 的目标
    new RegExp(String.raw`(?:Set-Content|Add-Content|Out-File)\s+(?:-Path\s+|-FilePath\s+)?["']?(${PATH_HEAD}[^"'\s;),\(]+)`, "gi"),
    // New-Item 的落点。不强制 -Path：位置参数写法（New-Item "C:\x\a.txt" -ItemType File）
    // 一样常见，只认 -Path 的话整条命令就白读了。目录会在一会儿的 isFile 检查里被滤掉。
    new RegExp(String.raw`New-Item\b[^|;]*?["']?(${PATH_HEAD}[^"'\s;),\(]+)`, "gi"),
    // Copy-Item / Move-Item / cp / mv 的目标（最后一个参数）。
    // 收尾的引号要一并吃掉：`Copy-Item "a" "b"` 这种位置参数写法，
    // 只认到词尾的话 `"` 会把整条匹配顶掉。
    new RegExp(String.raw`(?:Copy-Item|Move-Item|\bcp\b|\bmv\b|\bcopy\b|\bmove\b)[^|;]*?\s["']?(${PATH_HEAD}[^"'\s;),\(]+)["']?\s*$`, "gim"),
    // tar -czf / -xzf 的输出
    new RegExp(String.raw`\btar\b[^|;]*?\s-[a-zA-Z]*[cz][a-zA-Z]*f\s+["']?(${PATH_HEAD}[^"'\s;),\(]+)`, "gi"),
    // .NET 直写文件：[IO.File]::WriteAllText("C:\x\a.txt", "…")
    new RegExp(String.raw`\[(?:System\.)?IO\.File\]::(?:WriteAllText|WriteAllBytes|WriteAllLines|AppendAllText)\s*\(\s*["']?(${PATH_HEAD}[^"'\s;),\(]+)`, "gi"),
    // ni / touch 这类别名与习惯写法
    new RegExp(String.raw`\b(?:ni|touch)\b[^|;]*?["']?(${PATH_HEAD}[^"'\s;),\(]+)`, "gi"),
    // 下载 / 解压 / 转存：参数后面就是落点
    //   Invoke-WebRequest -Uri … -OutFile "$env:USERPROFILE\Desktop\x.exe"
    //   Expand-Archive -Path a.zip -DestinationPath D:\out
    //   Copy-Item a -Destination %TEMP%\b
    new RegExp(String.raw`(?:-OutFile|-OutFilePath|-Destination|-DestinationPath|-TargetPath|-OutputFile|-FilePath)\s+["']?(${PATH_HEAD}[^"'\s;),\(]+)`, "gi"),
    // curl / wget 这类短参写法。只认绝对路径或变量前缀；纯相对路径交给工作区兜底扫描。
    new RegExp(String.raw`\b(?:curl|wget|aria2c)\b[^|;]*?\s(?:-o|--output|--output-document)\s+["']?(${PATH_HEAD}[^"'\s;),\(]+)`, "gi")
  ];

  /** 写入候选统一走这里：先展开环境变量、再去掉尾部标点，最后判断长度 */
  const addWritePath = (bag, raw) => {
    if (typeof raw !== "string" || raw.length === 0) return;
    const p = expandPathVars(raw.replace(/[.,;:'"`\]\)}]+$/, ""));
    if (p.length >= 4 && p.length <= 512) bag.add(p);
  };

  /** 已知的「系统文件夹」枚举：模型很爱用 [Environment]::GetFolderPath('Desktop')
   *  取桌面，再拼到变量里。这类路径在文本里根本不出现，只能按名字还原。 */
  const KNOWN_FOLDERS = {
    desktop: ["USERPROFILE", "Desktop"],
    mydocuments: ["USERPROFILE", "Documents"],
    document: ["USERPROFILE", "Documents"],
    mypictures: ["USERPROFILE", "Pictures"],
    mymusic: ["USERPROFILE", "Music"],
    myvideos: ["USERPROFILE", "Videos"],
    userprofile: ["USERPROFILE", ""],
    applicationdata: ["APPDATA", ""],
    localapplicationdata: ["LOCALAPPDATA", ""],
    programfiles: ["ProgramFiles", ""],
    temp: ["TEMP", ""]
  };

  /** Join-Path 的操作数求值：`Join-Path $d '空文件.txt'`、`Join-Path -Path $d -ChildPath x.txt`。
   *  认不出来的操作数直接放弃整条（宁可少认一个，也不要把路径拼错半截）。 */
  const joinPathOperands = (raw, store) => {
    const parts = [];
    for (const tok of raw.trim().split(/\s+/)) {
      // -Path / -ChildPath 之类的开关名不是路径
      if (!tok || tok.startsWith("-")) continue;
      let t = tok.replace(/^["']/, "").replace(/["']$/, "");
      t = expandPathVars(t);
      const vm = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(t);
      if (vm) {
        const v = store.get(vm[1]);
        if (v) parts.push(v);
        continue;
      }
      // 还有没解出来的变量、或者带括号的表达式，就别猜了
      if (t.includes("$") || t.includes("(")) continue;
      parts.push(t);
    }
    if (parts.length === 0) return "";
    return parts.reduce((acc, p) => (acc ? join(acc, p) : p), "");
  };

  /** 把命令行里的简单变量还原成字面量。
   *  `$d = [Environment]::GetFolderPath('Desktop'); New-Item "$d\a.txt"` 这种写法，
   *  路径从未以字面量形式出现过，任何正则都抓不到 —— 所以先做一层最朴素的求值：
   *  只认「$名字 = 字面量 / GetFolderPath(…) / $env:X / ~ / Join-Path」，其余一概不动。
   *  store 跨命令复用，上一条命令赋的值下一条还能用。 */
  const expandShellVars = (command, store) => {
    if (typeof command !== "string" || command.length === 0) return command;
    const home = () => process.env.USERPROFILE || process.env.HOME || "";
    const assign = /\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*/g;
    let m;
    while ((m = assign.exec(command)) !== null) {
      const name = m[1];
      const rest = command.slice(assign.lastIndex);
      let value = "";
      let lit = /^"([^"]*)"/.exec(rest) || /^'([^']*)'/.exec(rest);
      if (lit) {
        value = lit[1];
      } else if ((lit = /^\[(?:System\.)?Environment\]::GetFolderPath\(\s*['"]?([A-Za-z]+)['"]?\s*\)/.exec(rest))) {
        const pair = KNOWN_FOLDERS[lit[1].toLowerCase()];
        if (pair) {
          const base = process.env[pair[0]] || (pair[0] === "USERPROFILE" ? home() : "");
          if (base) value = pair[1] ? join(base, pair[1]) : base;
        }
      } else if ((lit = /^Join-Path\s+([\s\S]*?)(?=\s*\$[A-Za-z_][A-Za-z0-9_]*\s*=|$)/i.exec(rest))) {
        // 操作数截到下一个赋值语句之前，免得把后面的 `$i = 1` 也拼进路径
        value = joinPathOperands(lit[1], store);
      } else if ((lit = /^\$env:([A-Za-z_][A-Za-z0-9_]*)/.exec(rest))) {
        value = process.env[lit[1]] ?? "";
      } else if ((lit = /^~([^\s;"']*)/.exec(rest))) {
        const base = home();
        if (base) value = base + (lit[1] || "");
      }
      if (value) store.set(name, value);
    }
    if (store.size === 0) return command;
    let out = command;
    for (const [name, value] of store) {
      out = out.replace(new RegExp(`\\$${name}(?![A-Za-z0-9_])`, "g"), () => value);
    }
    return out;
  };

  /* 命令里的 cd：`cd "工作目录/彩票历史数据" && python3 - <<'EOF' ... EOF`。
     脚本里写的是相对路径，不先跟到 cd 后的目录就落不了地。 */
  const SHELL_CD_RE = /(?:^|[;&|]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g;

  /* 相对路径的写入目标。上面的 SHELL_WRITE_PATTERNS 只认绝对路径（PATH_HEAD 开头），
     `cd 工作区 && python3 x.py > 结果.txt` 这种整条漏掉 —— 而相对路径恰恰是最常见的写法。
     这里单独扫一遍，按 cd 后的目录拼成绝对路径再入袋。 */
  const REL_TOKEN = String.raw`[^\s"'<>|;),\($%&]+`;
  const SHELL_REL_WRITE_PATTERNS = [
    new RegExp(String.raw`(?:^|[^>])>{1,2}\s*["']?(${REL_TOKEN})`, "g"),
    new RegExp(String.raw`(?:Set-Content|Add-Content|Out-File)\s+(?:-Path\s+|-FilePath\s+)?["']?(${REL_TOKEN})`, "gi"),
    new RegExp(String.raw`New-Item\b[^|;]*?["']?(${REL_TOKEN})`, "gi"),
    new RegExp(String.raw`(?:-OutFile|-OutFilePath|-Destination|-DestinationPath|-TargetPath|-OutputFile|-FilePath)\s+["']?(${REL_TOKEN})`, "gi"),
    new RegExp(String.raw`\b(?:curl|wget|aria2c)\b[^|;]*?\s(?:-o|--output|--output-document)\s+["']?(${REL_TOKEN})`, "gi")
  ];

  /** 这条命令最终在哪个目录执行：取最后一个 cd 的目标，没有就退回工作区 */
  const resolveShellCwd = (text, baseDir) => {
    let dir = baseDir || "";
    SHELL_CD_RE.lastIndex = 0;
    let m;
    while ((m = SHELL_CD_RE.exec(text)) !== null) {
      const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
      // 含未展开变量的、或者 .. 之外的怪值直接跳过，别把路径拼歪
      if (!raw || raw.includes("$") || raw.includes("%")) continue;
      dir = isAbsolute(raw) ? raw : (dir ? join(dir, raw) : raw);
    }
    return dir;
  };

  /* 脚本里直接写文件：Python 的 open('x.csv','w')、Node 的 createWriteStream('x')。
     以前只认 PowerShell / shell 重定向，模型一旦改用 Python 脚本落盘，
     写出来的文件就一个都识别不到 —— 用户看到的是「只认出一个 README.md」。 */
  const SCRIPT_WRITE_RE = /\b(?:open|createWriteStream)\s*\(\s*['"]([^'"\r\n]{1,300})['"]\s*(?:,\s*(?:mode\s*=\s*)?['"]([wax])b?\+?['"]|,\s*mode\s*=\s*['"]([wax])b?\+?['"])?/g;

  /** 返回抓到几条路径：0 表示这条命令没被任何模式命中，值得留个样本便于排查 */
  const extractShellWriteTargets = (command, bag, store, baseDir) => {
    if (typeof command !== "string" || command.length === 0) return 0;
    const text = expandShellVars(command, store);
    let hits = 0;
    for (const re of SHELL_WRITE_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text)) !== null) { addWritePath(bag, m[1] ?? ""); hits += 1; }
    }

    // 同一条命令里的所有相对路径都落到 cd 之后的那个目录上
    const cwd = resolveShellCwd(text, baseDir);

    // 相对路径的写入目标：`python3 x.py > 结果.txt` 这种最常见的写法，上面那组只认绝对路径。
    // 只收「看起来像文件」的 token（带扩展名或带分隔符），否则 `2>&1`、开关名都会被当成文件。
    for (const re of SHELL_REL_WRITE_PATTERNS) {
      re.lastIndex = 0;
      let r;
      while ((r = re.exec(text)) !== null) {
        const raw = (r[1] ?? "").trim();
        if (!raw || raw.startsWith("-") || raw.length > 300) continue;
        if (raw.includes("$") || raw.includes("%")) continue;
        if (!/\.[A-Za-z0-9]{1,10}$/.test(raw) && !raw.includes("/")) continue;
        addWritePath(bag, isAbsolute(raw) ? raw : (cwd ? join(cwd, raw) : raw));
        hits += 1;
      }
    }

    // 脚本内写入：只收明确带写模式的 open(...,'w'|'a'|'x')。
    // Python 的 open(x) 默认是读，收进来等于把「引用的素材」当成本次产物 ——
    // 用户勾了删产物就会把别处的文件删掉。
    SCRIPT_WRITE_RE.lastIndex = 0;
    let s;
    while ((s = SCRIPT_WRITE_RE.exec(text)) !== null) {
      // createWriteStream 本身只用于写，没有 mode 也收；
      // open() 必须带写模式（w/a/x），只读的 open 不能当成产物。
      const isStream = s[0].startsWith("createWriteStream");
      if (!isStream && !s[2] && !s[3]) continue;
      const raw = (s[1] ?? "").trim();
      if (!raw || raw.length > 300) continue;
      if (raw.includes("$") || raw.includes("%") || /[\r\n]/.test(raw)) continue;
      addWritePath(bag, isAbsolute(raw) ? raw : (cwd ? join(cwd, raw) : raw));
      hits += 1;
    }
    return hits;
  };

  /** 工具名不是稳定的契约：同一件事在不同版本里可能叫 write_file / create_file /
   *  run_shell / execute_command。所以除了白名单，再按名字里的动词兜一层，
   *  免得 DSH 换个工具名就把整条识别链打断。 */
  const WRITE_NAME_HINT = /(write|edit|patch|create|save|append|insert|replace)/i;
  const SHELL_NAME_HINT = /(shell|bash|pwsh|powershell|terminal|exec|command|script)/i;

  /** 命令文本的字段名各家不同，还可能再包一层（{input:{command}}）。
   *  参数名对不上就整条识别链断掉，所以这里多找几处。 */
  const pickCommand = (o) => {
    if (!o || typeof o !== "object") return undefined;
    const direct = o.command ?? o.cmd ?? o.commandLine ?? o.cmdline
      ?? o.script ?? o.shell ?? o.code ?? o.input ?? o.text;
    if (typeof direct === "string") return direct;
    for (const key of ["arguments", "args", "input", "params", "parameters", "payload"]) {
      const inner = o[key];
      if (inner && typeof inner === "object") {
        const nested = pickCommand(inner);
        if (typeof nested === "string") return nested;
      }
    }
    return undefined;
  };

  const collectWritePaths = (evt, bag, stats, store, baseDir) => {
    if (!evt || evt.type !== "tool/call") return;
    const name = typeof evt.data?.name === "string" ? evt.data.name : "";
    if (!name) return;
    let args = evt.data?.arguments;
    if (typeof args === "string") {
      try { args = JSON.parse(args); } catch { return; }
    }
    if (!args || typeof args !== "object") return;
    if (stats) {
      stats.calls += 1;
      if (!stats.names.includes(name)) stats.names.push(name);
    }

    const isWrite = WRITE_TOOLS.has(name) || WRITE_NAME_HINT.test(name);
    const isShell = SHELL_TOOLS.has(name) || SHELL_NAME_HINT.test(name);

    if (isWrite) {
      if (stats) stats.writes += 1;
      const fp = args.file_path ?? args.filePath ?? args.path ?? args.file ?? args.filename ?? args.fileName ?? args.target ?? args.dest ?? args.destination;
      if (typeof fp === "string") addWritePath(bag, fp);
      for (const key of ["paths", "files"]) {
        if (Array.isArray(args[key])) for (const v of args[key]) if (typeof v === "string") addWritePath(bag, v);
      }
      return;
    }
    if (isShell) {
      const cmd = args.command ?? args.cmd ?? args.commandLine ?? args.cmdline
        ?? args.script ?? args.shell ?? args.code ?? args.input ?? args.text;
      if (typeof cmd === "string" && stats) stats.shells += 1;
      const hits = extractShellWriteTargets(cmd, bag, store, baseDir);
      // 一条命令看着像写文件、却一个路径都没抓到，多半是写法超出现有的几条模式。
      // 留个样本，下次用户报「识别不到」时至少有一手材料。纯查询/赋值命令不记，
      // 否则提示里蹦出来的永远是那句 $d = GetFolderPath(...)，把人带偏。
      const looksLikeWrite = typeof cmd === "string"
        && /(New-Item|Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|\btar\b|\bcp\b|\bmv\b|\bni\b|\btouch\b|>)/i.test(cmd);
      if (stats && hits === 0 && looksLikeWrite && stats.samples.length < 3) {
        stats.samples.push(cmd.replace(/\s+/g, " ").trim().slice(0, 160));
      }
      return;
    }
    // 既不像写、也不像命令：把「工具名(参数名)」记下来。
    // 这类问题最好修，但光看提示分辨不出来 —— 报出来一次就够了。
    if (stats && stats.unknown.length < 3) {
      const keys = Object.keys(args).slice(0, 6).join(",");
      const label = keys ? `${name}(${keys})` : name;
      if (!stats.unknown.includes(label)) stats.unknown.push(label);
    }
  };

  /** 读一个会话目录的正文，抽出「写操作产生」的路径候选 */
  const bagOfSessionDir = async (dir, bag, stats, baseDir) => {
    let buf;
    try { buf = await readFile(sessionFile(dir)); } catch {
      if (stats) stats.missing += 1;
      return bag;
    }
    const text = await decodeZstdFrames(buf);
    // 变量表在这条会话内累积：模型常常先用一条命令算路径、下一条命令再用
    const store = new Map();
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (stats) stats.lines += 1;
      try { collectWritePaths(obj, bag, stats, store, baseDir); } catch { /* 单条坏数据不影响整体 */ }
    }
    return bag;
  };

  const emptyStats = () => ({ calls: 0, writes: 0, shells: 0, lines: 0, missing: 0, names: [], samples: [], unknown: [] });

  /** 回收站条目的起始时间。旧版本写下的 meta 没有 createdAt，
   *  现场从回收站里的会话文件补读一次 —— 否则 since 会算成 0，
   *  时间戳兜底整段失效（表现为「勾了删产物却没删」）。 */
  const sinceBaseOfMeta = async (meta) => {
    let base = Number(meta?.createdAt) || 0;
    if (base > 0) return base;
    for (const m of meta?.members ?? []) {
      if (typeof m?.trashedDir !== "string") continue;
      const head = await readSessionHead(m.trashedDir);
      const t = Number(head?.createdAt) || 0;
      if (t > 0 && (base === 0 || t < base)) base = t;
    }
    return base;
  };

  /** 整棵会话树（主对话 + 全部子代理）产生/引用过的文件。
   *  会话已经进了回收站时也能用：从 meta 找回各成员的存放位置再扫。 */
  /** 路径比较用的归一化键。
   *
   *  大小写：Windows(NTFS) 与 macOS 默认(APFS 大小写不敏感) 忽略大小写；
   *  Linux 大小写敏感 —— 原来一律 toLowerCase()，在 Linux 上会把 /home/A 与
   *  /home/a 当成同一个目录，越界保护、邻居对话产物归属都会串。
   *  分隔符：统一成 /，让同一个键跨平台可比较。
   */
  const pathKey = (p) => {
    let s;
    try { s = resolve(String(p)); } catch { s = String(p); }
    s = s.replace(/[\\/]+$/, "");
    return (isWin || isMac ? s.toLowerCase() : s).replace(/\\/g, "/");
  };

  /** 同一个工作区里，别的对话「在日志里明确写过」的路径。
   *  时间戳兜底按目录扫，分不清文件是谁写的：同一工作区两个对话同时干活时，
   *  对方的产物会被算到自己头上。这里把别人的精确路径收集起来做减法。 */
  const siblingWritePaths = async (workspaceCwd, excludeIds, heads = null) => {
    const found = new Set();
    if (!workspaceCwd) return found;
    const target = pathKey(workspaceCwd);
    if (!target) return found;
    const all = heads ?? await scanHeads();
    const opts = { allowOutside: true, denyRoots: artifactDenyRoots(), keepBinary: true, maxBytes: Infinity };

    let budget = 8; // 同工作区的邻居通常只有几个，防止极端情况下解一堆日志
    for (const h of all) {
      if (budget <= 0) break;
      if (h.head.origin === "subagent" || h.head.parentSession) continue;
      if (excludeIds.has(h.id)) continue;
      if (pathKey(h.head.cwd ?? "") !== target) continue;
      budget -= 1;
      const bag = new Set();
      for (const node of buildTree(h.id, all)) await bagOfSessionDir(node.dir, bag, emptyStats(), workspaceCwd);
      for (const f of await bagToFiles(bag, workspaceCwd, opts)) found.add(pathKey(f.path));
    }

    // 回收站里的条目也算：随时能恢复，写过的文件同样是别人的
    let metas = [];
    try { metas = await readdir(metaRoot()); } catch { metas = []; }
    for (const name of metas) {
      if (!name.toLowerCase().endsWith(".json")) continue;
      const id = name.replace(/\.json$/i, "");
      if (excludeIds.has(id)) continue;
      const meta = await readJson(metaPathOf(id));
      if (!meta || !Array.isArray(meta.members)) continue;
      if (pathKey(meta.cwd ?? "") !== target) continue;
      const bag = new Set();
      for (const m of meta.members) if (m?.trashedDir) await bagOfSessionDir(m.trashedDir, bag, emptyStats(), meta.cwd || "");
      for (const f of await bagToFiles(bag, workspaceCwd, opts)) found.add(pathKey(f.path));
    }
    return found;
  };

  /** 合并精确产物与兜底扫描：兜底里「日志写过」的和「别人写过」的都剔掉，余下标疑似。 */
  const mergeWithInferred = async (parsed, extra, workspaceCwd, excludeIds) => {
    if (extra.length === 0) return parsed;
    const known = new Set(parsed.map(f => pathKey(f.path)));
    const sibling = await siblingWritePaths(workspaceCwd, excludeIds);
    const byPath = new Map();
    for (const f of parsed) byPath.set(f.path, f);
    let inferred = 0;
    for (const f of extra) {
      const key = pathKey(f.path);
      if (known.has(key) || sibling.has(key) || byPath.has(f.path)) continue;
      byPath.set(f.path, { ...f, inferred: true });
      inferred += 1;
    }
    if (inferred > 0) info(`时间兜底补充 ${inferred} 个疑似文件（已排除同工作区其它对话写过的路径）：${workspaceCwd}`);
    return [...byPath.values()].sort((a, b) => b.mtime - a.mtime);
  };

  const collectTreeArtifacts = async (rootId, cwd, options = {}) => {
    const { includeFallback = false, wide = false } = options;
    assertSessionId(rootId);
    const heads = await scanHeads();
    const root = heads.find(h => h.id === rootId);
    const stats = emptyStats();

    if (!root) {
      const meta = await readJson(metaPathOf(rootId));
      if (!meta || !Array.isArray(meta.members)) {
        throw Object.assign(new Error("找不到该会话"), { code: "session-not-found" });
      }
      const bag = new Set();
      const workspaceCwd = cwd || meta.cwd || "";
      for (const m of meta.members) await bagOfSessionDir(m.trashedDir, bag, stats, workspaceCwd);
      const parsed = await bagToFiles(bag, workspaceCwd, { allowOutside: true, denyRoots: artifactDenyRoots(), keepBinary: true, maxBytes: Infinity });
      // 回收站里的会话：目录已经搬走，但工作区里的产物还在，时间戳兜底照做。
      const sinceBase = await sinceBaseOfMeta(meta);
      const since = sinceBase > 0 ? sinceBase - 120000 : 0;
      const extra = includeFallback && since > 0
        ? await (wide ? scanSessionFiles : scanByMtime)(workspaceCwd, since)
        : [];
      const files = includeFallback
        ? await mergeWithInferred(parsed, extra, workspaceCwd, new Set([rootId]))
        : parsed;
      return { files, workspace: workspaceCwd, sessions: meta.members.length, inTrash: true, stats: { ...stats, candidates: bag.size, parsed: parsed.length } };
    }

    const tree = buildTree(rootId, heads);
    const workspaceCwd = cwd || root.head.cwd || "";
    const bag = new Set();
    for (const node of tree) await bagOfSessionDir(node.dir, bag, stats, workspaceCwd);
    const parsed = await bagToFiles(bag, workspaceCwd, { allowOutside: true, denyRoots: artifactDenyRoots(), keepBinary: true, maxBytes: Infinity });

    // 时间戳兜底：这条对话树里最早一条会话的开始时间往前推 2 分钟作为基准，
    // 会话期间产生的所有文件都算。
    const starts = tree
      .map(n => Number(n.head?.createdAt) || 0)
      .filter(n => n > 0);
    const since = starts.length > 0 ? Math.min(...starts) - 120000 : 0;
    const extra = includeFallback && since > 0
      ? await (wide ? scanSessionFiles : scanByMtime)(workspaceCwd, since)
      : [];
    const files = includeFallback
      ? await mergeWithInferred(parsed, extra, workspaceCwd, new Set(tree.map(n => n.id)))
      : parsed;

    return { files, workspace: workspaceCwd, sessions: tree.length, inTrash: false, stats: { ...stats, candidates: bag.size, parsed: parsed.length } };
  };

  /* ── 打开会话文件所在目录（跨平台）───────────────────────── */

  /**
   * 平台适配层。
   *
   * 这一层存在的唯一原因：原实现把 Windows 的 explorer.exe / powershell.exe
   * 写死在调用点，在 macOS / Linux 上 spawn 会异步抛 ENOENT —— 而 try/catch
   * 抓不住异步 error 事件，异常直接从事件循环冒到宿主进程，把整个 DSH 带崩。
   *
   * 现在的约定：
   *   - 任何外部命令都走 runDetached()，它把 error/exit 都收敛成布尔值；
   *   - 任何路径都先过 ensureExists()，避免把不存在的路径递给文件管理器；
   *   - 找不到可用的打开方式就返回 false，由上层降级成提示，绝不抛。
   */

  /** 同步判断一个可执行文件是否在 PATH 上（不 spawn，永远不会抛） */
  const hasCommand = (cmd) => {
    const pathVar = process.env.PATH ?? "";
    const exts = isWin ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
    for (const dir of pathVar.split(isWin ? ";" : ":")) {
      if (!dir) continue;
      for (const ext of exts) {
        try { if (existsSync(join(dir, cmd + ext))) return true; } catch { /* ignore */ }
      }
    }
    return false;
  };

  /** 路径存在才继续；返回规范化后的绝对路径，失败返回空串 */
  const ensureExists = (p) => {
    try {
      const abs = resolve(p);
      return existsSync(abs) ? abs : "";
    } catch { return ""; }
  };

  /**
   * 起一个游离进程。**绝不把异常往外抛**：child_process 的 ENOENT 是异步
   * error 事件，try/catch 包不住，所以必须显式挂 error 监听器。
   * 返回 Promise<boolean>，调用方可 await，也可 fire-and-forget。
   */
  const runDetached = (command, args, options = {}) => new Promise((settle) => {
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; settle(ok); } };
    let child;
    try {
      child = spawn(command, args, {
        detached: true, stdio: "ignore", windowsHide: true, ...options
      });
    } catch {
      return done(false);
    }
    // 关键：没有这个监听器，ENOENT 会变成 uncaughtException 打穿宿主
    child.on("error", () => done(false));
    child.on("exit", (code) => done(code === 0 || code === null));
    try { child.unref(); } catch { /* ignore */ }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      done(false);
    }, options.timeoutMs ?? 8000);
    try { timer.unref?.(); } catch { /* ignore */ }
  });

  /** 本机可用的文件管理器打开方式；拿不到就返回 null（UI 会降级） */
  const fileManager = () => {
    if (isMac) return { cmd: "open", revealArgs: (p) => ["-R", p], openArgs: (p) => [p] };
    if (isWin) {
      return {
        cmd: "explorer.exe",
        // explorer 的 /select, 必须和路径黏在一起，中间不能有空格
        revealArgs: (p) => ["/select," + p],
        openArgs: (p) => [p]
      };
    }
    if (hasCommand("xdg-open")) return { cmd: "xdg-open", revealArgs: (p) => [dirname(p)], openArgs: (p) => [p] };
    return null;
  };

  /**
   * 打开一个目录（或选中其中的某个条目）。
   * select=true 表示「在文件管理器里选中这个条目」，仅 mac/win 支持原生选中；
   * 其余平台退化为打开其父目录。
   */
  const openInFileManager = (target, select = false) => {
    const abs = ensureExists(target);
    if (!abs) return false;
    const fm = fileManager();
    if (!fm) return false;
    let args;
    if (!select) args = fm.openArgs(abs);
    else if (isMac || isWin) args = fm.revealArgs(abs);
    else args = [dirname(abs)];
    void runDetached(fm.cmd, args, { timeoutMs: 5000 });
    return true;
  };

  /** 兼容旧名字：原代码里 6 处调用都指向这里 */
  const openInExplorer = (target, select = false) => openInFileManager(target, select);

  /** 本机有没有能跑 PowerShell 的可执行文件（Windows 专属能力探测） */
  const powershellExe = () => {
    if (!isWin) return "";
    if (hasCommand("powershell.exe")) return "powershell.exe";
    if (hasCommand("pwsh.exe")) return "pwsh.exe";
    return "";
  };

  /** 打开目录并把指定文件多选高亮。
   *
   *  Windows：借 reveal.ps1 走 Shell COM，能真正多选高亮。
   *  macOS / Linux：没有等价的原生多选接口（AppleScript 驱动 Finder 需要用户
   *  授权「自动化」权限，静默调用会弹系统授权框，体验更差），退化为「打开目录」，
   *  返回 degraded=true 让 UI 说清楚。
   *
   *  排队执行，保证同一时刻只有一个高亮动作在动窗口，连点不会互相抢。
   */
  let revealChain = Promise.resolve();
  const openAndHighlight = (dir, names) => {
    const run = () => new Promise((settle) => {
      const absDir = ensureExists(dir);
      if (!absDir) return settle({ ok: false, degraded: false, reason: "missing" });

      const exe = powershellExe();
      let script = "";
      if (exe) {
        try { script = join(dirname(fileURLToPath(import.meta.url)), "reveal.ps1"); }
        catch { script = ""; }
      }

      // 没有 PowerShell / 脚本缺失 / 没有要高亮的文件名 → 退化为普通打开
      if (!exe || !script || !existsSync(script) || names.length === 0) {
        const ok = openInFileManager(absDir, false);
        return settle({ ok, degraded: names.length > 0, reason: ok ? "opened" : "no-opener" });
      }

      const spec = join(tmpdir(), "dsh-reveal-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8) + ".json");
      try {
        // BOM 是给 PowerShell 5.1 的：不带 BOM 它按 GBK 读中文名会乱码
        writeFileSync(spec, "\uFEFF" + JSON.stringify({ dir: absDir, names: names.slice(0, 500) }), "utf8");
      } catch {
        const ok = openInFileManager(absDir, false);
        return settle({ ok, degraded: true, reason: "spec-write-failed" });
      }

      let child = null;
      try {
        child = spawn(exe, [
          "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
          "-WindowStyle", "Hidden", "-File", script, "-Spec", spec
        ], { stdio: "ignore", windowsHide: true });
      } catch { child = null; }

      if (!child) {
        const ok = openInFileManager(absDir, false);
        return settle({ ok, degraded: true, reason: "spawn-failed" });
      }

      let settled = false;
      const done = (result) => { if (!settled) { settled = true; settle(result); } };
      child.on("exit", (code) => {
        done({ ok: true, degraded: code !== 0, reason: code === 0 ? "highlighted" : "opened" });
      });
      child.on("error", () => {
        const ok = openInFileManager(absDir, false);
        done({ ok, degraded: true, reason: "powershell-error" });
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        done({ ok: true, degraded: true, reason: "timeout" });
      }, 20000);
      try { timer.unref?.(); } catch { /* ignore */ }
    });

    revealChain = revealChain.then(run, run).catch(() => ({ ok: false, degraded: false, reason: "chain" }));
    return true;
  };

  /** 给「打开文件目录」用：把整棵会话树的产物摊开，挑一个目录打开并高亮其中的文件。
   *  固定三级降级，不给用户配置：
   *    ① 有产物 → 最近改动过的那个产物目录（同新旧看文件数）
   *    ② 没产物 → 工作区目录
   *    ③ 连工作区都没有 → 会话日志目录 */
  const revealSession = async (sessionId) => {
    const { entry, cwd, inTrash, files, sessionCount, ranked, stats, error } = await gatherSessionFiles(sessionId);
    const workspace = cwd && isAbsolute(cwd) ? resolve(cwd) : "";

    if (files.length > 0) {
      const newest = (list) => list.reduce((m, f) => Math.max(m, Number(f.mtime) || 0), 0);
      const ordered = [...ranked].sort((a, b) => (newest(b[1]) - newest(a[1])) || (b[1].length - a[1].length));
      const [target, list] = ordered[0];
      const names = list.map(f => basename(f.path));
      // 不等高亮做完：窗口会在这之后几百毫秒内弹出来，高亮随后补上。
      // 等它做完再返回会让用户白等 1~2 秒。
      openAndHighlight(target, names);
      return {
        opened: target,
        kind: "artifacts",
        ok: true,
        artifacts: files.length,
        highlighted: names.length,
        sessions: sessionCount,
        otherDirs: ordered.slice(1).map(([d, l]) => ({ dir: d, count: l.length })),
        inTrash,
        stats,
        error
      };
    }

    if (workspace) {
      openInExplorer(workspace, false);
      return { opened: workspace, kind: "workspace", artifacts: 0, highlighted: 0, sessions: sessionCount, inTrash, otherDirs: [], stats, error };
    }

    openInExplorer(entry.dir, true);
    return { opened: entry.dir, kind: "session", artifacts: 0, highlighted: 0, sessions: sessionCount, inTrash, otherDirs: [], stats, error };
  };

  /* ── 多目录展开 & 文件清单 ──────────────────────────────── */

  /** 一次收集：会话的产物、工作目录、是否在回收站 */
  const gatherSessionFiles = async (sessionId, options = {}) => {
    assertSessionId(sessionId);
    const all = await scanSessions();
    let entry = all.find(s => s.id === sessionId);
    let cwd = "";
    let inTrash = false;
    if (!entry) {
      const meta = await readJson(metaPathOf(sessionId));
      const member = Array.isArray(meta?.members)
        ? (meta.members.find(m => m.id === sessionId) ?? meta.members[0])
        : undefined;
      if (!member) throw Object.assign(new Error("找不到该会话目录"), { code: "session-not-found" });
      entry = { dir: member.trashedDir };
      cwd = meta.cwd || "";
      inTrash = true;
    } else {
      const head = await readSessionHead(entry.dir);
      cwd = head?.cwd ?? "";
    }

    let files = [];
    let sessionCount = 1;
    let stats = null;
    let error = "";
    if (!inTrash || options.includeFallback) {
      try {
        const tree = await collectTreeArtifacts(sessionId, cwd, options);
        files = tree.files ?? [];
        sessionCount = tree.sessions ?? 1;
        stats = tree.stats ?? null;
        if (!cwd) cwd = tree.workspace ?? "";
      } catch (err) {
        // 这里以前是静默吞掉，用户只看到「打开了工作区」，不知道是识别失败。
        files = [];
        error = err?.message ?? String(err);
      }
    }

    const byDir = new Map();
    for (const f of files) {
      const d = dirname(f.path);
      if (!byDir.has(d)) byDir.set(d, []);
      byDir.get(d).push(f);
    }
    const ranked = [...byDir.entries()].sort((a, b) => b[1].length - a[1].length);

    return { entry, cwd, inTrash, files, sessionCount, ranked, stats, error };
  };

  /** 文件清单：供「文件查询」和会话行的「文件信息」共用 */
  const fileReport = async (sessionId) => {
    const { entry, cwd, inTrash, files, sessionCount, ranked } = await gatherSessionFiles(sessionId, { includeFallback: true, wide: true });
    const heads = await scanHeads();
    const root = heads.find(s => s.id === sessionId);
    let recordPaths = [];
    if (root) {
      const tree = buildTree(sessionId, heads);
      recordPaths = tree.map(node => sessionFile(node.dir));
    } else {
      const meta = await readJson(metaPathOf(sessionId));
      recordPaths = (Array.isArray(meta?.members) ? meta.members : [])
        .filter(member => member.trashedDir).map(member => sessionFile(member.trashedDir));
    }

    // 文件信息视图允许带「疑似」文件（时间接近但没有日志记录），仅用于展示与复制，
    // 不传给删除操作 —— 删除永远只用日志里明确写过的路径。
    const allFiles = files;
    const categorized = allFiles.map(f => {
      const low = `${f.path || ""}\\n${f.rel || ""}`.toLowerCase().replace(/\\/g, "/");
      let category = "文件产物";
      if (/(^|\/)(cache|caches|\.cache|tmp|temp|__pycache__|\.pytest_cache)(\/|$)/i.test(low)
        || /\.(tmp|temp|cache|log|bak|old)$/i.test(low)) category = "缓存";
      else if (/(^|\/)(downloads?|网盘下载|下载|素材下载)(\/|$)/i.test(low)
        || /\b(download|downloaded|source[_-]?material|素材|网络素材)\b/i.test(low)) category = "网络素材下载";
      return { ...f, category: f.inferred ? "疑似" : category, inferred: Boolean(f.inferred) };
    });
    return {
      cwd,
      workspaces: cwd ? [{ path: cwd, category: "工作目录" }] : [],
      conversationRecords: [...new Set(recordPaths)].map(path => ({ path, category: "对话记录" })),
      inTrash,
      sessions: sessionCount,
      total: categorized.length,
      dirs: ranked.map(([dir, list]) => ({ dir, count: list.length, bytes: list.reduce((a, f) => a + (f.bytes || 0), 0) })),
      files: categorized.sort((a, b) => a.rel.localeCompare(b.rel))
    };
  };

  /* ── ① 移入回收站 ───────────────────────────────────────── */

  const metaPathOf = (id) => join(metaRoot(), `${id}.json`);
  const itemDirOf = (id) => join(trashRoot(), id);

  /* ---- 宿主侧账本与投影缓存：删掉时必须同步摘除，否则侧栏照旧显示 ---- */

  /** 让宿主把所有客户端里的这一行丢掉：销毁 agent、flush + detach 会话条目，
   *  最后无论如何都发一次 session/disposed——只改磁盘文件的话，侧栏会把它
   *  挪进「未分组」而不是消失。 */
  const teardownLive = async (sessionId) => {
    const agents = service("agents");
    const sessions = service("sessions");
    let agent;
    let session;
    try { agent = agents && typeof agents.get === "function" ? agents.get(sessionId) : undefined; } catch { agent = undefined; }
    try { session = sessions && typeof sessions.get === "function" ? sessions.get(sessionId) : undefined; } catch { session = undefined; }

    if (agent !== undefined && agent !== null) {
      try { if (typeof agent.cancel === "function") agent.cancel({ kind: "disposed" }); } catch { /* best-effort */ }
      if (typeof agent.scope?.dispose === "function") {
        try { await Promise.race([agent.scope.dispose(), delay(3000)]); } catch { /* best-effort */ }
      }
      try { agents?.store?.delete?.(sessionId); } catch { /* best-effort */ }
    }

    let detached = false;
    if (session !== undefined && session !== null) {
      try { if (typeof sessions.flush === "function") await sessions.flush(session); } catch { /* best-effort */ }
      try {
        const entry = sessions?.store?.get?.(sessionId);
        if (entry !== undefined && typeof entry.detach === "function") {
          entry.detach();
          await delay(200);
          detached = true;
        }
      } catch { /* best-effort */ }
    }

    // 关键：宿主的接收方长这样 ——
    //   ctx.on("session/disposed", (session) => { this.source.release(session.id); ... })
    // 参数必须是 session 对象本身，传 { id } 进去 session.id 是 undefined，等于没发。
    if (session !== undefined && session !== null) {
      try { ctx.emit("session/disposed", session); } catch { /* best-effort */ }
    }
    // 没有 session 对象（冷会话）时补一发：带上 id 字段，兼容按对象取 id 的监听方
    if (!detached && (session === undefined || session === null)) {
      try { ctx.emit("session/disposed", { id: sessionId }); } catch { /* best-effort */ }
    }
    return { wasLiveAgent: agent !== undefined && agent !== null, wasLiveSession: session !== undefined && session !== null, detached };
  };

  /** 记住这条会话在原工作区里的位置（attachSession 是头插，锚点才靠得住） */
  const captureWorkspaceSlot = async (sessionId) => {
    const slot = { workspaceId: undefined, workspacePath: undefined, index: undefined, anchorId: null, wasLast: false };
    try {
      for (const entity of (service("workspaceRegistry")?.list?.() ?? [])) {
        const ids = entity?.sessionIds;
        if (!Array.isArray(ids)) continue;
        const index = ids.indexOf(sessionId);
        if (index === -1) continue;
        slot.workspaceId = entity.id;
        slot.workspacePath = entity.path;
        slot.index = index;
        const anchor = ids[index + 1];
        slot.anchorId = typeof anchor === "string" && anchor !== sessionId ? anchor : null;
        slot.wasLast = slot.anchorId === null;
        break;
      }
    } catch { /* best-effort */ }
    return slot;
  };

  /** 从宿主的工作区账本里摘掉这条会话（内存 + 落盘） */
  const detachFromWorkspaces = async (sessionId) => {
    const registry = service("workspaceRegistry");
    let detached = 0;
    if (!registry || typeof registry.list !== "function") return detached;
    for (const entity of registry.list()) {
      const ids = entity?.sessionIds;
      if (Array.isArray(ids) && ids.includes(sessionId) && typeof entity.detachSession === "function") {
        try { await entity.detachSession(sessionId); detached++; } catch { /* ignore */ }
      }
    }
    return detached;
  };

  /** 工作区注册是独立实体：会话被摘空后它不会自己消失，侧栏就会留一个空分组。
   *  这里只注销「这次操作之后才变空」的那几个；用户手工建的空工作区一律不动。 */
  const pruneWorkspacesEmptiedBy = async (workspaceIds) => {
    const registry = service("workspaceRegistry");
    if (!registry || typeof registry.delete !== "function") return 0;
    const unique = [...new Set((Array.isArray(workspaceIds) ? workspaceIds : [])
      .filter((id) => typeof id === "string" && id.length > 0))];
    let removed = 0;
    for (const wid of unique) {
      let entity;
      try { entity = typeof registry.get === "function" ? registry.get(wid) : undefined; } catch { entity = undefined; }
      if (entity === undefined || entity === null) continue;
      const ids = entity.sessionIds;
      if (!Array.isArray(ids) || ids.length > 0) continue;   // 还有别的会话就留着
      try { await registry.delete(wid); removed++; } catch { /* 删不掉就算了，不影响会话本身 */ }
    }
    return removed;
  };

  /** 宿主已打开的 session_projcache 表；delete 会连带删盘上的 <id>.json */
  const projcacheDomainTable = () => {
    try {
      const domain = service("storageDomain")?.get?.("session_projcache");
      if (domain && typeof domain.table === "function") {
        const table = domain.table("sessions");
        if (table && typeof table.delete === "function") return table;
      }
    } catch { /* domain closed / not mounted */ }
    return undefined;
  };

  const dropProjectionCacheRecord = async (sessionId, liveSession) => {
    const cache = service("sessionProjectionCache");
    if (liveSession !== undefined && liveSession !== null && typeof cache?.markClean === "function") {
      try { cache.markClean(liveSession); } catch { /* best-effort */ }
    }
    const table = projcacheDomainTable();
    if (table !== undefined) {
      try {
        const removed = await table.delete(sessionId);
        if (removed !== false) return true;
      } catch { /* fall through */ }
    }
    if (cache && typeof cache === "object") {
      if (typeof cache.remove === "function") {
        try { await cache.remove(sessionId); return true; } catch { /* fall through */ }
      }
      if (typeof cache.requireTable === "function") {
        try {
          const own = cache.requireTable();
          if (own && typeof own.delete === "function") {
            const removed = await own.delete(sessionId);
            if (removed !== false) return true;
          }
        } catch { /* fall through */ }
      }
    }
    return false;
  };

  /** 备份并摘除侧栏投影缓存行；返回备份内容供恢复时写回 */
  const detachProjCache = async (sessionId) => {
    const dir = projCacheDir();
    const saved = [];
    const candidates = [`${sessionId}.json`, `${sessionId}.json.bak`];
    for (const name of candidates) {
      const file = join(dir, name);
      let content = null;
      try { content = await readFile(file, "utf8"); } catch { continue; }
      saved.push({ name, content });
    }
    try { await dropProjectionCacheRecord(sessionId); } catch { /* ignore */ }
    for (const name of candidates) {
      try { await rm(join(dir, name), { force: true }); } catch { /* ignore */ }
    }
    return saved;
  };

  const restoreProjCache = async (saved) => {
    if (!Array.isArray(saved)) return;
    const dir = projCacheDir();
    await mkdir(dir, { recursive: true });
    for (const item of saved) {
      if (!item || typeof item.name !== "string" || typeof item.content !== "string") continue;
      if (item.name.includes("/") || item.name.includes("\\")) continue;
      try { await writeFile(join(dir, item.name), item.content, "utf8"); } catch { /* ignore */ }
    }
  };

  /** 把恢复回来的会话挂回原工作区，并尽量还原它原来的槽位 */
  const restoreWorkspaceSlot = async (slot, sessionId) => {
    const result = { attached: false, positionRestored: false };
    if (!slot) return result;
    const registry = service("workspaceRegistry");
    if (!registry) return result;
    let entity;
    try {
      if (typeof slot.workspaceId === "string" && typeof registry.get === "function") {
        try { entity = registry.get(slot.workspaceId); } catch { entity = undefined; }
      }
      if (entity === undefined && typeof slot.workspacePath === "string") {
        for (const candidate of (registry.list?.() ?? [])) {
          if (candidate?.path === slot.workspacePath) { entity = candidate; break; }
        }
        // 移入回收站时把空掉的工作区注册一并注销了，所以恢复时可能找不到：
        // 按原路径重建一个，会话才能挂回原位置，而不是落进「未分组」。
        if (entity === undefined && typeof registry.create === "function") {
          try { entity = await registry.create(slot.workspacePath); } catch { entity = undefined; }
        }
      }
    } catch { return result; }
    if (entity === undefined || typeof entity.attachSession !== "function") return result;
    try { await entity.attachSession(sessionId); result.attached = true; }
    catch { return result; }
    if (typeof entity.insertSessionBefore !== "function") return result;
    const anchor = typeof slot.anchorId === "string" && slot.anchorId !== sessionId ? slot.anchorId : undefined;
    if (anchor === undefined && slot.wasLast !== true) return result;
    try {
      await entity.insertSessionBefore(sessionId, anchor);
      result.positionRestored = true;
    } catch { /* 锚点可能已删：停在头部即可 */ }
    return result;
  };

  /** 批量动作之前的整批预检。
   *  以前是一条一条 try/catch：10 条里第 4 条卡住，前 3 条已经删了，现场变成
   *  「删了一半」，用户既不知道该不该再点一次，也看不出是哪条出的问题。
   *  改成先全部验一遍，任何一条不合格就整批不动。 */
  const preflightSessions = async (ids, { inTrash = false } = {}) => {
    const problems = [];
    if (inTrash) {
      for (const id of ids) {
        const meta = await readJson(metaPathOf(id));
        if (!meta) problems.push({ id, code: "not-in-trash", reason: "回收站里没有这条对话，可能已经被删掉了" });
      }
      return problems;
    }
    const heads = await scanHeads();
    await Promise.all(ids.map(async (id) => {
      const root = heads.find(h => h.id === id);
      if (!root) {
        problems.push({ id, code: "session-not-found", reason: "找不到这条对话，可能已经被删掉了" });
        return;
      }
      if (await readJson(metaPathOf(id))) {
        problems.push({ id, code: "already-in-trash", reason: "这条对话已经在回收站里了，去「回收站」页签处理它" });
        return;
      }
      // 整棵树都要安静：删主会话会把子代理会话一起搬走，
      // 子代理还在写日志的话，搬走的就是一个写到一半的目录。
      try {
        const tree = buildTree(id, heads);
        await Promise.all(tree.map(async (node) => {
          const label = node.id === id ? await readSessionTitle(node.dir) : "";
          await assertSessionQuiet(node.dir, node.id, label);
        }));
      } catch (error) {
        problems.push({ id, code: error?.code || "session-busy", reason: safeErrorMessage(error) });
      }
    }));
    return problems;
  };

  const trashSession = async (rootId) => {
    assertSessionId(rootId);

    // 已经搬进回收站了就别再走一遍：目录已经不在了，再扫只会报"找不到"，
    // 用户会以为点了没用。这里给一句能对上现状的提示。
    const existingMeta = await readJson(metaPathOf(rootId));
    if (existingMeta) {
      throw Object.assign(
        new Error("这条对话已经在回收站里了，去面板的「回收站」页签可以恢复或彻底删除"),
        { code: "already-in-trash" }
      );
    }

    const heads = await scanHeads();
    const root = heads.find(h => h.id === rootId);
    if (!root) throw Object.assign(new Error("会话不存在或已被删除"), { code: "session-not-found" });
    const tree = buildTree(rootId, heads);
    const { title, lastPromptAt } = await sessionTitleOf(rootId, root.dir);
    const bytes = await dirSize(root.dir);

    // 先让宿主把所有客户端的这一行丢掉，否则它会被挪到「未分组」而不是消失
    for (const node of tree) {
      try { await teardownLive(node.id); } catch { /* best-effort */ }
    }

    await mkdir(trashRoot(), { recursive: true });
    await mkdir(metaRoot(), { recursive: true });

    const target = itemDirOf(rootId);
    await rm(target, { recursive: true, force: true });
    await mkdir(target, { recursive: true });

    const members = [];
    const emptiedWorkspaces = [];
    for (const node of tree) {
      const isRoot = node.id === rootId;
      const dest = isRoot ? join(target, "__root__") : join(target, "sub", node.id);
      await mkdir(dirname(dest), { recursive: true });
      // 先记下侧栏位置并摘除账本 + 投影缓存，侧栏才会立刻消失
      const slot = await captureWorkspaceSlot(node.id);
      if (typeof slot?.workspaceId === "string" && slot.workspaceId) emptiedWorkspaces.push(slot.workspaceId);
      const projCache = await detachProjCache(node.id);
      const detached = await detachFromWorkspaces(node.id);
      await rm(dest, { recursive: true, force: true });
      await rename(node.dir, dest);
      members.push({
        id: node.id,
        originalDir: node.dir,
        trashedDir: dest,
        isRoot,
        slot,
        detached,
        projCache
      });
    }

    // 会话全部摘完，再把这些工作区里已经空掉的注册注销：
    // 不注销的话宿主侧栏会留一个只剩工作区名的空分组（会话行没了，分组头还在）。
    const prunedWorkspaces = await pruneWorkspacesEmptiedBy(emptiedWorkspaces);
    // 会话目录搬走之后，sessions 下的项目分组目录可能只剩一个空壳
    const prunedProject = await pruneProjectDirOf(root.dir);

    // createdAt 必须存：彻底删除时要用它做「时间戳兜底扫描」的起点，
    // 少这个字段，回收站里的会话就只剩「正文里出现过的路径」能被识别，
    // 脚本生成的、网上下载的产物全漏 —— 用户看到的就是「勾了删产物却没删」。
    const starts = tree
      .map(n => Number(n.head?.createdAt) || 0)
      .filter(n => n > 0);
    const meta = {
      id: rootId,
      title,
      cwd: root.head.cwd ?? "",
      project: root.project,
      bytes,
      createdAt: starts.length > 0 ? Math.min(...starts) : 0,
      lastPromptAt,
      trashedAt: Date.now(),
      members
    };
    await writeJson(metaPathOf(rootId), meta);
    return {
      id: rootId, title, bytes, cwd: meta.cwd,
      total: members.length, subagents: members.length - 1, prunedWorkspaces, prunedProject
    };
  };

  /** 旧回收站条目可能没存标题：回到 meta 里备份的投影缓存行找一次真标题 */
  const titleFromTrashMeta = (meta) => {
    const members = Array.isArray(meta?.members) ? meta.members : [];
    for (const m of members) {
      const saved = Array.isArray(m?.projCache) ? m.projCache : [];
      for (const item of saved) {
        try {
          const doc = JSON.parse(String(item?.content ?? ""));
          const t = doc?.record?.rows?.title?.val;
          if (typeof t === "string" && t.trim()) return t.trim();
        } catch { /* 不是 JSON 就跳过 */ }
      }
    }
    return "";
  };

  const listTrash = async () => {
    let names = [];
    try { names = await readdir(metaRoot()); } catch { return []; }
    const out = [];
    for (const n of names) {
      if (!n.endsWith(".json")) continue;
      const meta = await readJson(join(metaRoot(), n));
      if (!meta || !meta.id) continue;
      out.push({
        id: meta.id,
        // 空标题以前会退化成会话 UUID，现在退回占位文案
        title: (meta.title || titleFromTrashMeta(meta)) || "（无标题会话）",
        cwd: meta.cwd || "",
        bytes: meta.bytes || 0,
        createdAt: Number(meta.createdAt) || 0,
        updatedAt: Number(meta.lastPromptAt) || 0,
        trashedAt: meta.trashedAt || 0,
        total: Array.isArray(meta.members) ? meta.members.length : 1,
        subagents: Array.isArray(meta.members) ? Math.max(0, meta.members.length - 1) : 0
      });
    }
    out.sort((a, b) => b.trashedAt - a.trashedAt);
    return out;
  };

  /* ── ③ 恢复 ─────────────────────────────────────────────── */

  const restoreSession = async (rootId) => {
    assertSessionId(rootId);
    const meta = await readJson(metaPathOf(rootId));
    if (!meta || !Array.isArray(meta.members)) {
      throw Object.assign(new Error("回收站里没有该会话"), { code: "not-in-trash" });
    }
    const restored = [];
    let attached = 0;
    let positionRestored = 0;
    for (const m of meta.members) {
      try {
        await mkdir(dirname(m.originalDir), { recursive: true });
        // 原位置若已经有东西（比如用户手工放回了副本），不能先删掉再覆盖：
        // 那等于把别人的数据当残留清理掉。停下来让用户自己处理。
        let occupied = false;
        try { occupied = (await readdir(m.originalDir)).length > 0; } catch { occupied = false; }
        if (occupied) {
          throw Object.assign(
            new Error(`恢复失败：${m.originalDir} 已经有内容，请先把它挪开再重试`),
            { code: "restore-occupied" }
          );
        }
        await rm(m.originalDir, { recursive: true, force: true });
        await rename(m.trashedDir, m.originalDir);
        await restoreProjCache(m.projCache);
        // 挂回原工作区（子代理会话不占侧栏槽位，只有主会话需要）
        if (m.isRoot) {
          const slot = await restoreWorkspaceSlot(m.slot, m.id);
          if (slot.attached) attached++;
          if (slot.positionRestored) positionRestored++;
        }
        restored.push(m.id);
      } catch (error) {
        return { id: rootId, restored, error: safeErrorMessage(error) };
      }
    }
    await rm(metaPathOf(rootId), { force: true });
    await rm(itemDirOf(rootId), { recursive: true, force: true });
    return { id: rootId, restored, total: restored.length, attached, positionRestored };
  };

  /* ── ② 彻底删除 ─────────────────────────────────────────── */

  /** 工作区账本里摘掉这些会话的所有引用（sessionIds / 归档 / 置顶） */
  const detachWorkspaceLedger = async (ids) => {
    const file = workspaceFile();
    const ws = await readJson(file);
    if (!ws) return { changed: false };
    const set = new Set(ids);
    let changed = false;
    const g = ws.global || {};
    for (const key of ["archivedSessionIds", "pinnedSessionIds"]) {
      if (Array.isArray(g[key])) {
        const before = g[key].length;
        g[key] = g[key].filter(id => !set.has(id));
        if (g[key].length !== before) changed = true;
      }
    }
    for (const w of Object.values(ws.tables?.workspaces ?? {})) {
      if (!Array.isArray(w.sessionIds)) continue;
      const before = w.sessionIds.length;
      w.sessionIds = w.sessionIds.filter(id => !set.has(id));
      if (w.sessionIds.length !== before) changed = true;
    }
    if (changed) {
      try { await writeFile(file, JSON.stringify(ws, null, 2), "utf8"); } catch { /* ignore */ }
    }
    return { changed };
  };

  /** 清日志里提到这些会话的行 */
  const scrubLogs = async (ids) => {
    const set = new Set(ids);
    let files = [];
    try { files = await readdir(logsDir(), { withFileTypes: true }); } catch { return { files: 0, lines: 0 }; }
    let touched = 0;
    let lines = 0;
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const file = join(logsDir(), f.name);
      let raw;
      try { raw = await readFile(file, "utf8"); } catch { continue; }
      const parts = raw.split("\n");
      const kept = [];
      let removed = 0;
      for (const line of parts) {
        if (!line) { kept.push(line); continue; }
        let hit = false;
        for (const id of set) { if (line.includes(id)) { hit = true; break; } }
        if (hit) { removed++; continue; }
        kept.push(line);
      }
      if (removed > 0) {
        try { await writeFile(file, kept.join("\n"), "utf8"); touched++; lines += removed; } catch { /* ignore */ }
      }
    }
    return { files: touched, lines };
  };

  /** 清 cache 下与会话同名的条目 */
  const scrubCache = async (ids) => {
    const set = new Set(ids);
    const roots = [resolve(String(homePath("cache")), "attachments"), resolve(String(homePath("cache")), "dsh-image-gen")];
    let removed = 0;
    for (const root of roots) {
      let entries = [];
      try { entries = await readdir(root, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!set.has(e.name)) continue;
        try { await rm(join(root, e.name), { recursive: true, force: true }); removed++; } catch { /* ignore */ }
      }
    }
    return { removed };
  };

  /** 这些会话目录的正文里出现过的附件 sha256 集合 */
  const shasOfDirs = async (dirs) => {
    const set = new Set();
    const re = /sha256:([0-9a-f]{64})/g;
    for (const dir of dirs) {
      let buf;
      try { buf = await readFile(sessionFile(dir)); } catch { continue; }
      const text = await decodeZstdFrames(buf);
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text)) !== null) set.add(m[1]);
    }
    return set;
  };

  /** 仍在使用的附件引用：没被删的会话（含回收站里其它条目）都算。
   *  必须把回收站里的其它条目一起算进来 —— 它们只是被挪走了，随时可以恢复，
   *  删 A 的时候把 B 也引用着的附件一起清掉，等 B 恢复回来附件就没了。 */
  const aliveShas = async (excludeIds) => {
    const skip = new Set(excludeIds);
    const set = new Set();
    const live = [];
    for (const s of await scanSessions()) if (!skip.has(s.id)) live.push(s.dir);
    for (const sha of await shasOfDirs(live)) set.add(sha);
    let names = [];
    try { names = await readdir(metaRoot()); } catch { names = []; }
    for (const n of names) {
      if (!n.endsWith(".json")) continue;
      const meta = await readJson(join(metaRoot(), n));
      if (!meta || skip.has(meta.id)) continue;
      const dirs = (meta.members ?? []).map(m => m.trashedDir).filter(d => typeof d === "string");
      for (const sha of await shasOfDirs(dirs)) set.add(sha);
    }
    return set;
  };

  /** 只有被删会话独占引用过的附件对象才清（被别处引用的留着）。
   *  引用集合由调用方在真正删除目录之前采集好再传进来：目录和 meta 一旦删掉，
   *  这里就再也读不到被删会话的正文了。 */
  const scrubAttachments = async (doomedShas, alive) => {
    const doomed = new Set();
    for (const sha of doomedShas) if (!alive.has(sha)) doomed.add(sha);
    let removed = 0;
    for (const hash of doomed) {
      const obj = join(attachmentsObjects(), hash.slice(0, 2), hash);
      try { await lstat(obj); } catch { continue; }
      try { await rm(obj, { force: true }); removed++; } catch { /* ignore */ }
    }
    // files-v3 登记里指向已删对象/只属于被删会话的记录
    const idxFile = filesIndex();
    const idx = await readJson(idxFile);
    if (idx && Array.isArray(idx.records)) {
      const before = idx.records.length;
      idx.records = idx.records.filter(r => {
        const ids = [r.attachmentId, r.variantId]
          .filter(v => typeof v === "string")
          .map(v => v.replace(/^sha256:/, "").toLowerCase());
        return ids.some(h2 => !doomed.has(h2));
      });
      if (idx.records.length !== before) {
        try { await writeJson(idxFile, idx); } catch { /* ignore */ }
      }
    }
    return { objects: removed, candidates: doomed.size };
  };

  const purgeSession = async (rootId) => {
    assertSessionId(rootId);
    const meta = await readJson(metaPathOf(rootId));
    if (!meta) throw Object.assign(new Error("回收站里没有该会话"), { code: "not-in-trash" });
    const ids = (meta.members ?? []).map(m => m.id);
    if (ids.length === 0) ids.push(rootId);

    const result = { id: rootId, ids, cwd: meta.cwd || "", dirs: 0, logs: null, cache: null, ledger: null, attachments: null };

    // 附件引用只能趁会话还在时读：目录和 meta 一删，正文就取不到了。
    // 两样都在动手前采集好，最后再决定删哪些附件对象。
    const doomedShas = await shasOfDirs(
      (meta.members ?? []).map(m => m.trashedDir).filter(d => typeof d === "string")
    );
    const alive = await aliveShas(ids);

    await rm(itemDirOf(rootId), { recursive: true, force: true });
    await rm(metaPathOf(rootId), { force: true });
    result.dirs = ids.length;

    // 兜底：目录若还在（比如手工残留）一并清掉
    const prunedProjects = [];
    for (const m of meta.members ?? []) {
      try { await rm(m.originalDir, { recursive: true, force: true }); } catch { /* ignore */ }
      try { await rm(join(projCacheDir(), `${m.id}.json`), { force: true }); } catch { /* ignore */ }
      try { await rm(join(projCacheDir(), `${m.id}.json.bak`), { force: true }); } catch { /* ignore */ }
      if (typeof m.originalDir === "string" && await pruneProjectDirOf(m.originalDir)) {
        prunedProjects.push(dirname(m.originalDir));
      }
    }
    result.prunedProjects = prunedProjects;

    result.ledger = await detachWorkspaceLedger(ids);
    // 兜底：旧版本移入回收站时没清理空工作区，这里按成员的记录再扫一遍
    try {
      const slots = (meta.members ?? []).map(m => m?.slot?.workspaceId);
      result.workspaces = await pruneWorkspacesEmptiedBy(slots);
    } catch { result.workspaces = 0; }
    result.logs = await scrubLogs(ids);
    result.cache = await scrubCache(ids);
    try { result.attachments = await scrubAttachments(doomedShas, alive); }
    catch (error) { result.attachments = { error: safeErrorMessage(error) }; }
    return result;
  };

  /** 删文件产物，删完顺手收掉因此变空的目录。
   *  paths 来自前端，所以这里不只是「路径合法就删」：盘根、系统目录、DSH 数据目录
   *  必须当场拒掉，否则一个构造出来的请求就能删掉工作区之外的东西。 */
  const deleteArtifacts = async (paths, options = {}) => {
    const removed = [];
    const failed = [];
    const denyRoots = artifactDenyRoots();
    for (const p of paths) {
      if (typeof p !== "string" || !isAbsolute(p)) { failed.push({ path: String(p), error: "路径不合法" }); continue; }
      if (isForbiddenTarget(p, denyRoots)) { failed.push({ path: p, error: "拒绝删除：系统目录或数据目录" }); continue; }
      try { await rm(p, { force: true }); removed.push(p); }
      catch (error) { failed.push({ path: p, error: safeErrorMessage(error) }); }
    }
    let pruned = [];
    try { pruned = await pruneEmptyDirs(removed, options.stopRoots ?? []); }
    catch { pruned = []; }
    return { removed, failed, pruned };
  };

  /** 「删完收掉空目录」的停止线：前端报上来的工作区路径，加上后端自己认识的
   *  （这次操作涉及的会话工作目录），再加系统目录与 DSH 数据目录。
   *  不能只信前端传的 cwds —— 漏传时工作区根目录就会被当成可以清掉的空壳。 */
  const artifactStopRoots = (body, results = []) => {
    const roots = [];
    if (Array.isArray(body?.cwds)) roots.push(...body.cwds.filter(x => typeof x === "string"));
    if (typeof body?.cwd === "string") roots.push(body.cwd);
    for (const r of results) if (typeof r?.cwd === "string" && isAbsolute(r.cwd)) roots.push(r.cwd);
    return [...roots, ...artifactDenyRoots()];
  };

  /** 整批预检没过时统一回 409：一条不合格就一条都不动 */
  const sendBlocked = (res, problems, verb) => send(res, 409, {
    ok: false,
    error: problems.length === 1
      ? problems[0].reason
      : `有 ${problems.length} 条对话现在不能${verb}（${problems[0].reason}），请取消勾选它们后重试`,
    problems
  });

  /* ── HTTP API ───────────────────────────────────────────── */

  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: API_PREFIX,
    handler: async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        const sub = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) || "/" : "/";
        let body = {};
        if (req.method === "POST") {
          const raw = await readBody(req);
          if (raw.trim() !== "") {
            try { body = JSON.parse(raw); }
            catch { throw Object.assign(new Error("请求体不是合法 JSON"), { code: "bad-request" }); }
            if (!body || typeof body !== "object") body = {};
          }
        }
        const ids = Array.isArray(body.sessionIds)
          ? body.sessionIds.filter(x => typeof x === "string" && x.trim()).map(x => x.trim())
          : [];

        if (req.method === "GET" && sub === "/list") {
          return send(res, 200, { ok: true, result: { sessions: await listSessions() } });
        }

        if (req.method === "POST" && sub === "/reveal") {
          const id = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
          if (!id) return send(res, 400, { ok: false, error: "缺少 sessionId" });
          return send(res, 200, { ok: true, result: await revealSession(id) });
        }

        if (req.method === "POST" && sub === "/file-report") {
          const id = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
          if (!id) return send(res, 400, { ok: false, error: "缺少 sessionId" });
          return send(res, 200, { ok: true, result: await fileReport(id) });
        }

        if (req.method === "POST" && sub === "/artifacts") {
          // 口径与「打开文件目录」一致：整条对话链（主对话 + 全部子代理），
          // 这样勾选「同时删除文件产物」删掉的，正是打开目录时高亮看到的那批。
          const cwd = typeof body.cwd === "string" ? body.cwd : "";
          const perSession = [];
          for (const id of ids) {
            try {
              const tree = await collectTreeArtifacts(id, cwd);
              perSession.push({ id, files: tree.files, sessions: tree.sessions, stats: tree.stats });
            } catch (error) {
              perSession.push({ id, files: [], error: safeErrorMessage(error) });
            }
          }
          const merged = new Map();
          for (const s of perSession) for (const f of s.files) merged.set(f.path, f);
          return send(res, 200, { ok: true, result: { perSession, files: [...merged.values()] } });
        }

        if (req.method === "POST" && sub === "/delete") {
          if (ids.length === 0) return send(res, 400, { ok: false, error: "未选择会话" });
          // 整批预检：有一个不合格就一条都不动，别留下「删了一半」的现场
          const problems = await preflightSessions(ids);
          if (problems.length > 0) return sendBlocked(res, problems, "删");
          const trashed = [], errors = [];
          for (const id of ids) {
            try { trashed.push(await trashSession(id)); }
            catch (error) { errors.push({ id, error: safeErrorMessage(error) }); }
          }
          let artifacts = { removed: [], failed: [], pruned: [] };
          if (body.removeArtifacts === true && Array.isArray(body.artifactPaths)) {
            artifacts = await deleteArtifacts(body.artifactPaths, {
              stopRoots: artifactStopRoots(body, trashed)
            });
          }
          return send(res, 200, { ok: true, result: { trashed, errors, artifacts } });
        }

        if (req.method === "POST" && sub === "/trash/list") {
          return send(res, 200, { ok: true, result: { items: await listTrash() } });
        }

        if (req.method === "POST" && sub === "/trash/restore") {
          if (ids.length === 0) return send(res, 400, { ok: false, error: "未选择会话" });
          const done = [], errors = [];
          for (const id of ids) {
            try { done.push(await restoreSession(id)); }
            catch (error) { errors.push({ id, error: safeErrorMessage(error) }); }
          }
          return send(res, 200, { ok: true, result: { done, errors } });
        }

        if (req.method === "POST" && sub === "/trash/purge") {
          if (ids.length === 0) return send(res, 400, { ok: false, error: "未选择会话" });
          const problems = await preflightSessions(ids, { inTrash: true });
          if (problems.length > 0) return sendBlocked(res, problems, "彻底删除");
          const done = [], errors = [];
          for (const id of ids) {
            try { done.push(await purgeSession(id)); }
            catch (error) { errors.push({ id, error: safeErrorMessage(error) }); }
          }
          let artifacts = { removed: [], failed: [], pruned: [] };
          if (body.removeArtifacts === true && Array.isArray(body.artifactPaths)) {
            artifacts = await deleteArtifacts(body.artifactPaths, {
              stopRoots: artifactStopRoots(body, done)
            });
          }
          return send(res, 200, { ok: true, result: { done, errors, artifacts } });
        }

        return send(res, 404, { ok: false, error: "not found: " + req.method + " " + sub });
      } catch (error) {
        ctx?.logger?.warn?.("session-recycle: api error: " + safeErrorMessage(error));
        const status = error?.code === "bad-request" || error?.code === "body-too-large" ? 400
          : error?.code === "session-not-found" ? 404
          : error?.code === "not-in-trash" || error?.code === "already-in-trash"
            || error?.code === "session-busy" || error?.code === "restore-occupied" ? 409 : 500;
        return send(res, status, { ok: false, error: safeErrorMessage(error) });
      }
    }
  }), "session-recycle: http api");
}
