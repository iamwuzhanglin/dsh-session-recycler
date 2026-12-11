import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { mkdtemp, mkdir, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 侧栏一致性：标题 / 更新时间 / 排序。
 *
 * 这里的三个来源必须和宿主侧栏对齐 —— 侧栏读的是
 *   ~/.dsh/storages/session_projcache/sessions/<id>.json 的 record.rows.title.val
 * 和 record.rows.sessionListMetadata.val.lastPromptAt，
 * 顺序读的是 ~/.dsh/storages/workspace.json 的 global.workspaceIds 与各工作区的 sessionIds。
 * 插件以前读目录 mtime 和日志前 1MB，于是标题和时间都和侧栏对不上。
 *
 * 测试从源码里提取真实实现，而不是复制一份逻辑 —— 复制出来的即使全绿也不能证明源码是对的。
 */
const SRC = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');

/** 从源码里截一段函数体，保持被测代码与发布代码是同一份 */
function bodyOf(startMarker, endMarker) {
  const at = SRC.indexOf(startMarker);
  assert.ok(at > 0, '找不到 ' + startMarker);
  const end = SRC.indexOf(endMarker, at);
  assert.ok(end > at, '找不到 ' + endMarker);
  return SRC.slice(at, end);
}

test('标题与更新时间以投影缓存为准，缓存读不到才退回日志', () => {
  const body = bodyOf('const readProjCacheRow = async (sessionId) =>', 'const readSessionTitle = async (dir) =>');
  assert.ok(body.includes('record?.rows'), '没有读投影缓存的 rows');
  assert.ok(body.includes('rows.title?.val'), '标题必须取 rows.title.val（与侧栏同源）');
  assert.ok(body.includes('lastPromptAt'), '更新时间必须取 sessionListMetadata.lastPromptAt');

  const user = bodyOf('const sessionTitleOf = async (id, dir) =>', '/** 所有会话的头部摘要');
  assert.ok(/cached\?\.title \|\|/.test(user), '缓存标题应优先，日志只作兜底');
});

test('排序按侧栏顺序，不按时间', () => {
  const body = bodyOf('const readWorkspaceOrder = async () =>', 'const listSessions = async () =>');
  assert.ok(body.includes('workspaceIds'), '没有读侧栏的工作区顺序');
  assert.ok(body.includes('sessionIds'), '没有读侧栏的组内会话顺序');

  const list = bodyOf('const listSessions = async () =>', '/* ── 产物识别 ─');
  assert.ok(list.includes('workspaceIndex'), '缺少 workspaceIndex');
  assert.ok(list.includes('sessionIndex'), '缺少 sessionIndex');
  assert.ok(/a\.workspaceIndex - b\.workspaceIndex|aw - bw/.test(list), '工作区之间应按侧栏顺序排');
  assert.ok(!/b\.mtime - a\.mtime/.test(list), '不应再按 mtime 排序');
});

test('时间取不到就留 0，不拿目录 mtime 冒充', () => {
  const list = bodyOf('const listSessions = async () =>', '/* ── 产物识别 ─');
  assert.ok(!list.includes('stat(h.dir)'), '不应再用目录 mtime 当更新时间');
  assert.ok(list.includes('updatedAt: lastPromptAt || 0'), '取不到更新时间应留 0');
});

test('标题空着显示占位文案，回收站不再退化成 UUID', () => {
  const list = bodyOf('const listSessions = async () =>', '/* ── 产物识别 ─');
  assert.ok(list.includes('（无标题会话）'), '待清理页缺少占位文案');

  const trash = bodyOf('const listTrash = async () =>', '/* ── ③ 恢复 ─');
  assert.ok(trash.includes('（无标题会话）'), '回收站缺少占位文案');
  assert.ok(!/title: meta\.title \|\| meta\.id/.test(trash), '回收站标题不应再退化成会话 UUID');
  assert.ok(trash.includes('titleFromTrashMeta'), '旧条目的空标题应回读投影缓存备份');
});

test('打开文件目录固定三级降级，不再提供配置', () => {
  const body = bodyOf('const revealSession = async (sessionId) =>', '/* ── 多目录展开 & 文件清单');
  assert.ok(body.includes('kind: "artifacts"'), '缺少「有产物」分支');
  assert.ok(body.includes('kind: "workspace"'), '缺少「没产物 → 工作区」分支');
  assert.ok(body.includes('kind: "session"'), '缺少「连工作区都没有」分支');
  assert.ok(!body.includes('order === "most"'), '不应再保留产物最多的可选项');
  assert.ok(!SRC.includes('revealAllDirs'), '「打开所有文件目录」的服务端实现应已删除');
  assert.ok(!SRC.includes('"/reveal-all"'), '/reveal-all 路由应已删除');
});

test('client 不再引用已删除的设置页与「打开所有文件目录」', async () => {
  const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  for (const dead of ['RevealAllMenuItem', 'reveal-all', 'settingsBody', 'settingsSection', 'LimitOption', 'getRevealOrder', 'getRevealLimit', 'REVEAL_LIMITS', 'iconGear'])
    assert.ok(!client.includes(dead), 'client 仍引用已删除的 ' + dead);
  assert.ok(client.includes('ssr-actRestore'), '恢复按钮缺少强调样式类');
  assert.ok(client.includes('ssr-actPurge'), '彻底删除按钮缺少 hover 样式类');
  assert.ok(client.includes('menuIconFolder'), '打开文件目录缺少内联 SVG 图标');
  assert.ok(!client.includes('P.IconFolderOutlineRegular'), '宿主没有 IconFolderOutlineRegular，不能依赖它');
});

test('时间格式化取不到值时返回空串', async () => {
  const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  const at = client.indexOf('const fmtTime = (ms) =>');
  assert.ok(at > 0, '缺少 fmtTime');
  const body = client.slice(at, client.indexOf('/* 绝对日期', at));
  assert.ok(body.includes('Number.isFinite(n) || n <= 0) return ""'), '非法时间必须返回空串');
  assert.ok(!body.includes('return "";\n      }\n      const d'), '不应回退到其它时间源');
});
