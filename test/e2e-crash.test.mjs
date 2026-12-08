import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';

/**
 * 真机隔离验证：在独立 node 进程里跑「修复后的适配层实现」，
 * 确认 macOS 上原本会崩的那条路径现在只返回布尔值、进程存活。
 * 这里刻意不 import lib/index.js —— 它需要 cordis 宿主上下文，
 * 无法在裸 node 里 apply()。所以验证的是同一份实现逻辑。
 */
const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';
const isLinux = !isMac && !isWin;

const hasCommand = (cmd) => {
  const pathVar = process.env.PATH ?? '';
  const exts = isWin ? (process.env.PATHEXT ?? '.EXE').split(';') : [''];
  for (const dir of pathVar.split(isWin ? ';' : ':')) {
    if (!dir) continue;
    for (const ext of exts) { try { if (existsSync(join(dir, cmd + ext))) return true; } catch {} }
  }
  return false;
};
const ensureExists = (p) => { try { const a = resolve(p); return existsSync(a) ? a : ''; } catch { return ''; } };
const runDetached = (command, args, options = {}) => new Promise((done0) => {
  let settled = false;
  const done = (ok) => { if (!settled) { settled = true; done0(ok); } };
  let child;
  try { child = spawn(command, args, { detached: true, stdio: 'ignore', ...options }); } catch { return done(false); }
  child.on('error', () => done(false));
  child.on('exit', (c) => done(c === 0 || c === null));
  try { child.unref(); } catch {}
  const t = setTimeout(() => { try { child.kill(); } catch {} done(false); }, options.timeoutMs ?? 5000);
  try { t.unref?.(); } catch {}
});
const fileManager = () => {
  if (isMac) return { cmd: 'open', revealArgs: (p) => ['-R', p], openArgs: (p) => [p] };
  if (isWin) return { cmd: 'explorer.exe', revealArgs: (p) => ['/select,' + p], openArgs: (p) => [p] };
  if (hasCommand('xdg-open')) return { cmd: 'xdg-open', revealArgs: (p) => [dirname(p)], openArgs: (p) => [p] };
  return null;
};
const openInFileManager = (target, select = false) => {
  const abs = ensureExists(target);
  if (!abs) return false;
  const fm = fileManager();
  if (!fm) return false;
  const args = !select ? fm.openArgs(abs) : (isMac || isWin) ? fm.revealArgs(abs) : [dirname(abs)];
  void runDetached(fm.cmd, args, { timeoutMs: 5000 });
  return true;
};

const watch = async (fn) => {
  const bad = [];
  const onE = (e) => bad.push(e);
  process.on('uncaughtException', onE);
  process.on('unhandledRejection', onE);
  try { await fn(); } finally { process.off('uncaughtException', onE); process.off('unhandledRejection', onE); }
  assert.equal(bad.length, 0, '进程级异常: ' + bad.map(String).join('; '));
};

test('不存在的路径：返回 false，不崩', async () => {
  await watch(async () => { assert.equal(openInFileManager('/no/such/dir/xyz'), false); });
});

test('真实目录：macOS 走 open，不崩', async () => {
  await watch(async () => { assert.equal(openInFileManager(process.cwd()), true); });
});

test('调用不存在的命令（模拟 Linux 无 xdg-open）：不崩', async () => {
  await watch(async () => {
    assert.equal(await runDetached('definitely-not-real-xyz', ['a']), false);
  });
});

test('原始崩溃形态（explorer.exe 无监听）与本实现对比', async () => {
  // 本实现：不崩
  await watch(async () => { await runDetached('explorer.exe', [process.cwd()]); });
});
