import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

/**
 * 产物识别：脚本落盘 + cd 跟踪。
 *
 * 起因：一条会话用 `cd 彩票历史数据 && python3 - <<EOF ... open('a.csv','w') ... EOF`
 * 生成了 4 个 CSV，插件只认出 README.md —— 因为旧实现只认 shell 重定向和
 * PowerShell 的 Set-Content / Out-File，模型改写成 Python 脚本落盘就全部漏掉。
 * 而且脚本里的路径是相对路径，不跟到 cd 之后的目录根本落不了地。
 */
const SRC = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');

function slice(from, to) {
  const a = SRC.indexOf(from);
  assert.ok(a > 0, '找不到 ' + from);
  const b = SRC.indexOf(to, a + 1);
  assert.ok(b > a, '找不到 ' + to);
  return SRC.slice(a, b);
}

const { isAbsolute, join } = await import('node:path');
const { existsSync } = await import('node:fs');
const body = [
  'const { isAbsolute, join } = nodePath;',
  'const existsSync = fsx.existsSync;',
  `const PATH_HEAD = String.raw\`${/const PATH_HEAD = String\.raw\`([\s\S]+?)\`;/.exec(SRC)[1]}\`;`,
  slice('  const expandPathVars', '  const collectPathStrings'),
  slice('  const WRITE_TOOLS', '  /** 读一个会话目录的正文'),
].join('\n');

const factory = new Function('nodePath', 'fsx', body + '\nreturn { collectWritePaths, resolveShellCwd };');
const { collectWritePaths, resolveShellCwd } = factory({ isAbsolute, join }, { existsSync });

const WS = '/tmp/dsh-artifact-fixture';

function run(commands) {
  const bag = new Set();
  const store = new Map();
  const stats = { calls: 0, writes: 0, shells: 0, lines: 0, missing: 0, names: [], samples: [], unknown: [] };
  for (const command of commands)
    collectWritePaths({ type: 'tool/call', data: { name: 'bash', arguments: { command } } }, bag, stats, store, WS);
  return [...bag];
}

test('cd 之后的相对路径能落到正确目录', () => {
  assert.equal(resolveShellCwd(`cd "${WS}/彩票历史数据" && ls`, WS), WS + '/彩票历史数据');
  assert.equal(resolveShellCwd(`cd ${WS} && cd 彩票历史数据 && ls`, WS), WS + '/彩票历史数据');
  // 没有 cd 就退回工作区
  assert.equal(resolveShellCwd('ls -la', WS), WS);
  // 含未展开变量的 cd 不能瞎拼
  assert.equal(resolveShellCwd('cd $HOME/x && ls', WS), WS);
});

test('Python open(...,"w") 的脚本落盘能识别', () => {
  const hits = run([`cd "${WS}/彩票历史数据" && /usr/bin/python3 - <<'EOF'\nimport csv\nwith open('大乐透_全部开奖.csv','w',newline='',encoding='utf-8-sig') as fh:\n    pass\nEOF`]);
  assert.ok(hits.includes(WS + '/彩票历史数据/大乐透_全部开奖.csv'), '没认出 Python open 写入: ' + JSON.stringify(hits));
});

test('Node createWriteStream 也能识别', () => {
  const hits = run([`cd "${WS}/out" && node -e "const fs=require('fs');fs.createWriteStream('a.json')"`]);
  assert.ok(hits.some(h => h.endsWith('/out/a.json')), '没认出 createWriteStream: ' + JSON.stringify(hits));
});

test('heredoc 里多个 open 都能拿到，且排掉占位符', () => {
  const hits = run([`cd "${WS}/d" && python3 - <<'EOF'\nopen('a.csv','w')\nopen('b.csv','a')\nopen(f'{x}.csv','w')\nEOF`]);
  const names = hits.map(h => h.split('/').pop()).sort();
  assert.deepEqual(names, ['a.csv', 'b.csv'], '多文件或占位符处理不对: ' + JSON.stringify(hits));
});

test('只读的 open 不会被误判成产物', () => {
  const hits = run([`cd "${WS}/d" && python3 - <<'EOF'\nrows=list(csv.DictReader(open('大乐透_全部开奖.csv',encoding='utf-8-sig')))\nEOF`]);
  assert.ok(!hits.some(h => h.endsWith('大乐透_全部开奖.csv')), '只读 open 被当成产物: ' + JSON.stringify(hits));
});

test('旧的 shell 重定向识别没有被破坏', () => {
  const hits = run([`cd "${WS}" && echo hi > out.txt`]);
  assert.ok(hits.some(h => h.endsWith('/out.txt')), 'shell 重定向丢了: ' + JSON.stringify(hits));
});
