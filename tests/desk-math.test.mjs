import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { openWorkspace } from './whale-browser.mjs';

const client = readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');
const functions = client.match(/^ {6}function createFormulaRenderer\(owner\) \{[\s\S]*?^ {6}function renderMarkdown\(parent, text\) \{[\s\S]*?^ {6}\}/m)?.[0];
assert.ok(functions);
const namespace = 'http://www.w3.org/1998/Math/MathML';
const owner = {
  createElementNS(ns, tag) {
    assert.equal(ns, namespace);
    assert.match(tag, /^(?:math|mrow|mi|mo|mn|mtext|mspace|mfrac|mroot|msqrt|msub|msup|msubsup)$/);
    return element(tag);
  },
};
function element(tag, text = '', cls = '') {
  return {
    tag, cls, ownerDocument: owner, textContent: text, children: [], attrs: {},
    append(...nodes) { this.children.push(...nodes); },
    setAttribute(name, value) {
      assert.match(name, /^(?:display|displaystyle|width)$/);
      this.attrs[name] = value;
    },
  };
}
const render = runInNewContext('(() => {\n' + functions + '\nreturn renderMarkdown; })()', { element });
const content = node => node.textContent + node.children.map(content).join('');
const descendants = node => [node, ...node.children.flatMap(descendants)];
function parse(text) {
  const root = element('root');
  render(root, text);
  const nodes = descendants(root);
  const tags = tag => nodes.filter(node => node.tag === tag);
  return { root, nodes, tags, text: content(root), math: tags('math') };
}

test('desktop math: inline and display forms use structural MathML, including grouped indices and fractions', () => {
  const result = parse('能量 $E=mc^2$ 和 \\(x_i^2 + \\alpha\\)。\n' +
    '$$\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$\n' +
    '\\[\n\\sum_{i=1}^{\\infty}\\frac{1}{i^2}=\\frac{\\pi^2}{6}\n\\]');
  assert.deepEqual(result.math.map(x => x.attrs.display), ['inline', 'inline', 'block', 'block']);
  assert.equal(result.tags('mfrac').length, 3);
  assert.equal(result.tags('msqrt').length, 1);
  const [indices, sum] = result.tags('msubsup');
  assert.deepEqual(indices.children.map(content), ['x', 'i', '2']);
  assert.deepEqual(sum.children.map(content), ['∑', 'i=1', '∞']);
  assert.match(result.text, /α/);
  assert.match(result.text, /π/);
  assert.equal(parse('$$\n\\sqrt[3]{x_1}\n$$').tags('mroot').length, 1);
  assert.equal(parse('**$\\left(a + b\\right)^2$**').tags('strong')[0].children[0].cls, 'wh-formula');
});

test('desktop math: escaped dollars, prices and fenced or inline code stay literal', () => {
  const line = '价格 $9.99、$10 至 $20，USD $1,200.50；$15-$19，\\$x\\$。';
  assert.equal(parse(line).text, line);
  assert.equal(parse(line).math.length, 0);
  const mixed = parse('总价 $12.50，公式$x+1$。 \x60$A^2$\x60 和 \x60\x60\\(z\\)\x60\x60\n' +
    '\x60\x60\x60tex\n$$x^2$$\n\\[\\frac{1}{2}\\]\n\x60\x60\x60\n~~~\n$y$\n~~~');
  assert.equal(mixed.math.length, 1);
  assert.equal(content(mixed.math[0]), 'x+1');
  assert.deepEqual(mixed.tags('code').map(content), ['$A^2$', '\\(z\\)', '$$x^2$$\n\\[\\frac{1}{2}\\]', '$y$']);
});

test('desktop math: rejected, incomplete and over-budget expressions retain source, never partial markup', () => {
  const deep = '\\sqrt{'.repeat(70) + 'x' + '}'.repeat(70);
  const rich = '$\\text{<img src=x onerror=alert(1)>}$';
  assert.equal(parse(rich).tags('img').length, 0);
  for (const src of ['$x^{2$', '$x^2^3$', '\\(\\href{https://example.invalid}{x}\\)', '$\\unknown{**bold**}$',
    '$\\frac{1}$', '$\\constructor{a}$', '$$\\begin{matrix}\nx & y \\\\\n\\end{matrix}$$', '\\[\\sqrt{x}', '$x+',
    '$' + deep + '$', '$' + 'x'.repeat(250) + '$', '$' + 'y'.repeat(1025) + '$']) {
    const result = parse(src);
    assert.equal(result.math.length, 0, src);
    assert.equal(result.text, src);
    assert.equal(result.tags('a').length, 0);
  }
  const unsupported = '$\\unknown{**bold**}$ '.repeat(600);
  const raw = parse(unsupported);
  assert.equal(raw.text, unsupported);
  assert.equal(raw.nodes.length, 2);
  const repeated = parse('$x$ '.repeat(1600));
  assert.ok(repeated.math.length > 0 && repeated.math.length <= 600);
  assert.match(repeated.text, /\$x\$ $/);
});

test('desktop math: headings, lists, cells and invalid formulas can coexist with valid formulas', () => {
  const sample = parse('## $x_1$\n- **变量** \\(\\beta\\)\n> $\\pi$\n|关系|常量|\n|---|---|\n|$x\\le 1$|$\\gamma$|\n$\\bad{x}$ 后面是 $z$');
  assert.equal(sample.math.length, 6);
  assert.equal(sample.tags('table').length, 1);
  assert.equal(sample.tags('strong').length, 1);
  assert.match(sample.text, /x≤1γ/);
  assert.match(sample.text, /\$\\bad\{x\}\$ 后面是 z/);
});

if (process.env.WHALE_TEST_REACT_DIR) test('desktop math: 320px Chromium renders native MathML without external requests or escaping the pane', async t => {
  const { page, button, errors, calls } = await openWorkspace(t, client);
  const text = '行内 $x_i^2$、\\(\\pi\\) 和 \x60$k$\x60\n$$\\frac{\\sqrt{a+b}}{c}$$\n' +
    '\\[\n' + 'x+'.repeat(50) + '1\n\\]\n$\\bad{abc}$';
  await page.setViewportSize({ width: 320, height: 720 });
  await page.exposeFunction('runDesktop', () => ({ ok: true, value: {
    state: 'ready', epoch: '7'.repeat(32), turn: '', messages: [{ role: 'assistant', text }],
  } }));
  await button('刷新').click();
  const area = page.locator('.wh-desk-log .wh-markdown');
  await area.locator('mfrac').waitFor();
  assert.equal(await area.locator('math').count(), 4);
  assert.equal(await area.locator('math').first().evaluate(el => el.namespaceURI), namespace);
  assert.equal(await area.locator('code').textContent(), '$k$');
  assert.match(await area.textContent(), /\$\\bad\{abc\}\$/);
  assert.ok(await area.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});
