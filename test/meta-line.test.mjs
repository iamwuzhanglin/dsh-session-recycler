import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

/**
 * 行内副信息的分隔符。
 *
 * 以前「创建 / 更新 / 子代理」每项后面硬写一个 `·`，一旦更新时间取不到，
 * 行尾就留下「创建 12-08 ·」这种悬空的分隔点。
 * 现在由 metaLine 负责：只有真的有两项以上才插分隔符。
 */
const SRC = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');

const at = SRC.indexOf('const metaLine = (items, mutedColor) =>');
assert.ok(at > 0, '缺少 metaLine');
const body = SRC.slice(at, SRC.indexOf('/* 时间取不到', at));

const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(3) });
const { metaLine } = new Function('h', body + '\nreturn { metaLine };')(h);

const textOf = (nodes) => nodes.map((n) => {
  if (typeof n === 'string') return n;
  return (n.children || []).map((c) => (typeof c === 'string' ? c : '')).join('');
}).join('');

test('只有一项时不带分隔符', () => {
  const out = metaLine([h('span', null, '1.1 MB'), null, null], '#999');
  assert.equal(textOf(out), '1.1 MB');
  assert.ok(!out.some(n => n.type === 'span' && n.children[0] === '·'), '不应出现分隔点');
});

test('更新时间缺失时不留悬空分隔符', () => {
  // 图里的情况：有创建时间、没有更新时间、有子代理
  const out = metaLine([
    h('span', null, '1.1 MB'),
    h('span', null, '创建 12-09'),
    null,                       // 没有更新时间
    h('span', null, '9 个子代理')
  ], '#999');
  assert.equal(textOf(out), '1.1 MB·创建 12-09·9 个子代理');
  // 分隔点必须正好两个，且不在首尾
  const dots = out.filter(n => n.type === 'span' && n.children[0] === '·').length;
  assert.equal(dots, 2, '分隔点数量不对: ' + textOf(out));
  assert.notEqual(out[0].children?.[0], '·', '首项不能是分隔点');
  assert.notEqual(out[out.length - 1].children?.[0], '·', '末项不能是分隔点');
});

test('全部为空时不渲染任何东西', () => {
  const out = metaLine([null, null, undefined, false], '#999');
  assert.equal(out.length, 0);
});

test('两项时只有一个分隔符', () => {
  const out = metaLine([h('span', null, '2.4 KB'), h('span', null, '创建 12-08')], '#999');
  assert.equal(textOf(out), '2.4 KB·创建 12-08');
});
