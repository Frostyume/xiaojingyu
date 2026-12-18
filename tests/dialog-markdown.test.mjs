import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Exercise the mounted client's own renderer without loading DSH or fetching resources.
const source = readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const renderer = source.match(/^ {6}function renderMarkdown\(parent, text\) \{[\s\S]*?^ {6}\}/m)?.[0];
assert.ok(renderer);
const tags = /^(?:p|span|h[1-6]|ul|ol|li|pre|code|strong|blockquote|table|thead|tbody|tr|th|td)$/;
function element(tag, value = '') {
  assert.match(tag, tags);
  const children = value ? [value] : [];
  return Object.seal({ tag, start: 1, children, append: (...rows) => children.push(...rows) });
}
const render = runInNewContext('(' + renderer + ')', { element });
function parse(text) {
  const roots = [];
  render({ append: node => roots.push(node) }, text);
  return roots;
}
const content = node => typeof node === 'string' ? node : node.children.map(content).join('');

test('desktop chat formats headings, inline text, paragraphs, numbered and unnumbered lists and quotes', () => {
  const nodes = parse('## 这周的目标\n\n先做 **第一步**，再看 \x60代码\x60。\n不跳步。\n- 数据\n- 结果\n3. 审查\n4. 复盘\n> 引用\n> 第二行');
  assert.deepEqual(nodes.map(node => node.tag), ['h2', 'p', 'ul', 'ol', 'blockquote']);
  assert.deepEqual(nodes[1].children.map(n => n.tag), ['span', 'strong', 'span', 'code', 'span']);
  assert.equal(content(nodes[1]), '先做 第一步，再看 代码。\n不跳步。');
  assert.deepEqual(nodes[2].children.map(content), ['数据', '结果']);
  assert.equal(nodes[3].start, 3);
  assert.deepEqual(nodes[3].children.map(content), ['审查', '复盘']);
  assert.equal(content(nodes[4]), '引用\n第二行');
});

test('desktop chat keeps fenced code intact during generation and displays simple tables', () => {
  const [table, pre] = parse('| 要点 | 进度 |\r\n|:---|---:|\r\n| 试验 | **准备中** |\r\n~~~js\r\n**x**\r\n  2. hello\r\n~~~');
  assert.equal(table.tag, 'table');
  assert.deepEqual(table.children.map(part => part.tag), ['thead', 'tbody']);
  assert.deepEqual(table.children[1].children[0].children.map(content), ['试验', '准备中']);
  assert.equal(pre.tag, 'pre');
  assert.equal(pre.children[0].tag, 'code');
  assert.equal(content(pre), '**x**\n  2. hello');
  const code = 'const x = "<script>";\n\n| a | b |';
  assert.equal(content(parse('\x60\x60\x60typescript\n' + code)[0]), code);
  assert.equal(content(parse('x|y\n---|---|---')[0]), 'x|y\n---|---|---');
});

test('desktop chat never constructs HTML, media, anchor targets or browser actions from model text', () => {
  for (const line of ['<img src=x onerror="alert(1)">', '<svg/onload=alert(1)>', '<script>0</script>',
    '![a](https://example.invalid/image)', '[打开](javascript:alert(1))', 'https://example.invalid',
    'data:text/html,<iframe src="blob:x">', 'a'.repeat(16380) + '🐳']) {
    const [p] = parse(line);
    assert.equal(p.tag, 'p');
    assert.deepEqual(p.children, [line]);
  }
  const [p] = parse('**<img src=x>** \x60<a href="javascript:0">\x60');
  assert.equal(content(p), '<img src=x> <a href="javascript:0">');
  assert.deepEqual(p.children.map(n => n.tag), ['strong', 'span', 'code']);
});
