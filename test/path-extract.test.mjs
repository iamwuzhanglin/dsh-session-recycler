import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const src = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');
const PATH_RE = eval(/const PATH_RE = (\/.*?\/g);/.exec(src)[1]);
const TRAIL = /[.,;:'"`\]\)}]+$/;

/** 复刻 collectPathStrings 的提取逻辑（含带空格路径的存在性延伸） */
function extract(node) {
  const bag = new Set();
  PATH_RE.lastIndex = 0;
  let m;
  while ((m = PATH_RE.exec(node)) !== null) {
    const hit = m[0].replace(TRAIL, '');
    if (hit.length < 4 || hit.length > 512) continue;
    let best = hit;
    let tail = node.slice(m.index + hit.length);
    let acc = hit;
    for (let step = 0; step < 8; step += 1) {
      const ws = /^ +(?=\S)/.exec(tail);
      if (!ws) break;
      const rest = tail.slice(ws[0].length);
      const word = /^[^\s"'<>|?*\r\n,;)\]}]+/.exec(rest);
      if (!word) break;
      acc = acc + ' ' + word[0];
      tail = rest.slice(word[0].length);
      if (acc.length > 512) break;
      if (existsSync(acc)) { best = acc; continue; }
    }
    bag.add(best.replace(TRAIL, ''));
  }
  return [...bag];
}

const DIR = '/tmp/dsh-path-test-fixture';
const FILE = DIR + '/real file.txt';

test('准备带空格的真实路径', async () => {
  await mkdir(DIR, { recursive: true });
  await writeFile(FILE, 'x');
  assert.ok(existsSync(FILE));
});

test('带空格的路径能完整识别（macOS 工作区常见）', () => {
  assert.deepEqual(extract('写入 ' + FILE + ' 完成了'), [FILE]);
  assert.deepEqual(extract('打开 ' + FILE + ' 看看'), [FILE]);
});

test('路径本身就是整个字符串时能识别（日志字段场景）', () => {
  assert.deepEqual(extract(FILE), [FILE]);
});

test('普通路径正常识别', () => {
  assert.deepEqual(extract('cat /tmp/plain-probe.log'), ['/tmp/plain-probe.log']);
});

test('URL 不被误判为路径', () => {
  assert.deepEqual(extract('see https://example.com/a/b'), []);
  assert.deepEqual(extract('http://x.com/y'), []);
});

test('Windows 盘符路径仍可识别', () => {
  const r = extract('C:\\Users\\a\\b.txt');
  assert.ok(r[0]?.startsWith('C:'), JSON.stringify(r));
});

test('清理 fixture', async () => {
  await rm(DIR, { recursive: true, force: true });
});
