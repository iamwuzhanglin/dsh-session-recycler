import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

/**
 * 从 lib/index.js 里真实提取平台适配层来测，而不是在测试里复制一份逻辑 ——
 * 复制出来的逻辑即使全绿也不能证明源码是对的。
 */

const src = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');

test('适配层存在且不再硬编码 Windows 命令到唯一调用路径', () => {
  assert.ok(src.includes('const fileManager = ()'), '缺少文件管理器适配层');
  assert.ok(src.includes('process.platform === "darwin"'), '缺少 darwin 分支');
  assert.ok(src.includes('process.platform === "win32"'), '缺少 win32 分支');
  assert.ok(src.includes('xdg-open'), 'Linux 需要 xdg-open 兜底');
  // 关键：不允许出现「直接 spawn explorer.exe / powershell.exe」
  assert.ok(!/spawn\(\s*["']explorer\.exe["']\s*,/.test(src), '仍直接 spawn explorer.exe');
  assert.ok(!/spawn\(\s*["']powershell\.exe["']\s*,/.test(src), '仍直接 spawn powershell.exe');
});

test('所有 spawn 都挂了 error 监听器（ENOENT 才不会打穿宿主）', () => {
  // 找出所有 spawn( 调用点，逐个确认后续有 .on("error"
  const idx = [];
  let i = -1;
  while ((i = src.indexOf('spawn(', i + 1)) !== -1) idx.push(i);
  assert.ok(idx.length >= 2, '应当至少有 2 个 spawn 调用点');
  for (const at of idx) {
    const window = src.slice(at, at + 1400);
    assert.ok(
      window.includes('.on("error"') || window.includes(".on('error'"),
      'spawn 调用点缺少 error 监听器（会崩宿主）: ...' + src.slice(Math.max(0, at - 80), at + 120)
    );
  }
});

test('runDetached 始终挂 error 监听器', () => {
  const at = src.indexOf('const runDetached =');
  assert.ok(at > 0, '缺少 runDetached');
  const body = src.slice(at, at + 1200);
  assert.ok(body.includes('child.on("error"'), 'runDetached 必须监听 error');
});

test('开放路径前会校验存在性，避免开空窗口', () => {
  assert.ok(src.includes('const ensureExists ='), '缺少 ensureExists');
});

test('PATH_RE 同时支持 POSIX 与 Windows 路径', () => {
  const m = /const PATH_RE = (\/.+?\/g);/.exec(src);
  assert.ok(m, '找不到 PATH_RE');
  const re = eval(m[1]);
  const hit = (s) => { re.lastIndex = 0; const out = []; let x; while ((x = re.exec(s)) !== null) out.push(x[0]); return out; };

  assert.deepEqual(hit('/tmp/foo/bar.log'), ['/tmp/foo/bar.log'], 'POSIX 路径识别失败');
  assert.deepEqual(hit('cd /Users/x && ls'), ['/Users/x']);
  assert.ok(hit('C:\\a\\b.txt')[0]?.startsWith('C:'), 'Windows 盘符路径识别失败');
  assert.deepEqual(hit('~/Documents/x.md'), ['~/Documents/x.md'], '~ 展开失败');
  const url = hit('see https://example.com/a/b');
  assert.ok(!url.some((u) => u.startsWith('s:/')), 'URL 被误判: ' + JSON.stringify(url));
});

test('带空格的路径有专门的引号扫描（macOS 工作区常见）', () => {
  assert.ok(src.includes('const QUOTED_RE ='), '缺少 QUOTED_RE，带空格的路径会识别失败');
  assert.ok(src.includes('PATHISH_RE'), '缺少引号内路径的形态判定');
});

test('pathKey 按平台决定是否忽略大小写（Linux 不能一律小写）', () => {
  const at = src.indexOf('const pathKey = (p) =>');
  assert.ok(at > 0, '缺少 pathKey');
  const body = src.slice(at, at + 400);
  assert.ok(body.includes('isWin || isMac'), 'pathKey 应按平台区分大小写敏感性');
});
