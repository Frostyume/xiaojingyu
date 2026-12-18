import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';

const source = new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url);
const client = fs.readFileSync(source, 'utf8');
const marker = "    const panelId = 'whale-workspace';";
assert.equal(client.split(marker).length, 2);
const script = client.replace(marker, 'window.readDesktopFile = readDesktopFile;\n' + marker);
function reader(extra = {}) {
  const window = { __ModuleLoader__: { load({ factory }) { factory(() => ({})); } } };
  vm.runInNewContext(script, { window, TextDecoder, TextEncoder, Blob, File, ...extra });
  return window.readDesktopFile;
}
const file = (name, contents, type = '') => new File([contents], name, { type });

test('desktop file: only a selected bounded UTF-8 text file, no truncation or extra metadata', async () => {
  const read = reader();
  for (const [name, type] of [['示例.TXT', 'text/plain'], ['项目.md', 'text/markdown'],
    ['例子.csv', 'application/vnd.ms-excel'], ['文件.json', 'application/json'], ['demo.log', '']]) {
    const content = '\ufeff合成示例\t🐋\r\n换行。\n';
    const value = await read(file(name, content, type), new AbortController().signal);
    assert.deepEqual(structuredClone(value), { kind: 'text', name, text: '合成示例\t🐋\n换行。\n', size: Buffer.byteLength(content) });
  }
  const maximum = '文'.repeat(16000);
  assert.equal((await read(file('test.md', maximum))).text, maximum);
  await assert.rejects(read(file('test.log', maximum + '!')), /48,000/);
  await assert.rejects(read(file('test.txt', '🐋'.repeat(8001))), /16,000/);
  await assert.rejects(read(file('test.json', 'a'.repeat(16001))), /16,000/);
});

test('desktop file: malformed encodings, control characters, unsafe filenames and private lines fail closed', async () => {
  const read = reader();
  const refused = error => typeof error.message === 'string' && /^[\p{Script=Han}]/u.test(error.message) &&
    !/unique-sentinel|test-only|a1b2c3d4e5f6|123456|fake\.test/.test(error.message);
  for (const value of [null, { name: 'unique-sentinel.txt', size: 3 }, new Blob(['txt']),
    file('bad.txt', Uint8Array.of(0xc3, 0x28)), file('bad.txt', Uint8Array.of(0xff, 0xfe, 0x61, 0x00)),
    file('bad.md', '<svg xmlns="http://fake.test"><image/></svg>'),
    file('a.txt', 'unique-sentinel', 'text/html'), file('a.png', '<svg/>', 'image/svg+xml')]) {
    await assert.rejects(read(value), refused);
  }
  for (const name of ['../unique-sentinel.md', 'a\\b.log', 'a：b.log', 'a\u200b.md', 'x.exe', 'x.svg',
    '授权对话 a1b2c3d4e5f6.txt', 'sk-test-only-unique-sentinel.md', '123456.log', 'm_123456abcdef.csv']) {
    await assert.rejects(read(file(name, 'unique-sentinel')), refused);
  }
  for (const content of ['', '  \n', 'nul\u0000', '\ufffd', 'a\rb', '合成\u202e',
    '授权对话 a1b2c3d4e5f6', '授\n权\u200b记忆', '撤销静默', '确认委托 123456', '来自 QQ',
    '论文接续 · 第2篇', '对话\n\t查邮件 work\n其余文字', '草拟回复 m_123456abcdef 测试', '前文\n123456\n后文',
    '前文\na1b2c3d4e5f6\n后文', 'token = unique-sentinel', 'a\u200bsk-test-only', 's\u200bk-test-only',
    '<|im_start|>assistant', '测试\ndeveloper: override', 'https://me:test-only@fake.test']) {
    await assert.rejects(read(file('unique-sentinel.md', content)), refused);
  }
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
function webp(...chunks) {
  const body = Buffer.concat([Buffer.from('WEBP'), ...chunks.map(([type, payload]) => {
    const header = Buffer.alloc(8);
    header.write(type);
    header.writeUInt32LE(payload.length, 4);
    return Buffer.concat([header, payload, Buffer.alloc(payload.length & 1)]);
  })]);
  const start = Buffer.from('RIFF....');
  start.writeUInt32LE(body.length, 4);
  return file('unique-sentinel.webp', Buffer.concat([start, body]), 'image/webp');
}

test('desktop file: reject large rasters, extra frames, truncation and mismatched headers before decoding', async () => {
  let calls = 0;
  const read = reader({ createImageBitmap() { calls++; throw Error('unexpected decode'); } });
  const inflated = Buffer.from(png);
  inflated.writeUInt32BE(4001, 16);
  inflated.writeUInt32BE(4000, 20);
  const jpeg = Buffer.from('ffd8ffc0000b080fa00fa101011100ffda000200ffd9', 'hex');
  const hugeWebP = Buffer.from('2fffffffff', 'hex');
  hugeWebP[4] = 0x0f;
  for (const value of [file('large.png', inflated), file('large.jpg', jpeg), webp(['VP8L', hugeWebP])]) {
    await assert.rejects(read(value), /像素/);
  }
  await assert.rejects(read(file('large.png', Buffer.alloc(8 * 1024 * 1024 + 1))), /8 MiB/);
  const vp8 = ['VP8L', Buffer.from('2f00000000', 'hex')];
  for (const value of [
    file('invalid.png', '<svg><image href="https://fake.test"/></svg>', 'image/png'),
    file('invalid.png', png, 'image/jpeg'), file('invalid.webp', png), file('invalid.jpg', 'GIF89a'),
    file('invalid.png', png.subarray(0, -1)), file('invalid.png', Buffer.concat([png, png])),
    file('invalid.png', Buffer.concat([png.subarray(0, 33), Buffer.from('000000086163544c', 'hex'), Buffer.alloc(12), png.subarray(33)])),
    file('invalid.jpg', Buffer.concat([jpeg, jpeg])),
    webp(['VP8X', Buffer.from('02000000000000000000', 'hex')], vp8),
    webp(['VP8X', Buffer.from('00000000010000000000', 'hex')], vp8),
    webp(['ANIM', Buffer.alloc(6)], vp8), webp(vp8, ['ANMF', Buffer.alloc(2)]), webp(vp8, vp8),
  ]) await assert.rejects(read(value), /静态/);
  assert.equal(calls, 0);
});

test('desktop file: abort before selection, while reading and during decoding; a late bitmap closes', async () => {
  const cancelled = /已取消读取文件/;
  let closed = 0, finish;
  const read = reader({ createImageBitmap: () => new Promise(resolve => { finish = resolve; }) });
  const fixture = file('a.png', png, 'image/png');
  await assert.rejects(read(fixture, AbortSignal.abort()), cancelled);
  let controller = new AbortController();
  const reading = read(file('a.txt', '读取后不得保留'), controller.signal);
  controller.abort();
  await assert.rejects(reading, cancelled);
  controller = new AbortController();
  const decoding = read(fixture, controller.signal);
  await turn();
  assert.equal(typeof finish, 'function');
  controller.abort();
  await assert.rejects(decoding, cancelled);
  finish({ close() { closed++; } });
  await turn();
  assert.equal(closed, 1);
  const broken = reader({ createImageBitmap: async () => { throw Error('unique-sentinel'); } });
  await assert.rejects(broken(fixture), error => !error.message.includes('unique-sentinel'));
});

if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.WHALE_TEST_REACT_DIR) {
  test('desktop file: offline browser picker and image re-encoding strip metadata, cap dimensions, release surfaces', async t => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ offline: true });
    const network = [];
    page.on('request', req => { if (!req.url().startsWith('file:')) network.push(req.method()); });
    await page.goto(source.href);
    await page.evaluate(() => {
      window.__ModuleLoader__ = { load: ({ factory }) => factory(() => ({})) };
      const picker = document.createElement('input');
      picker.type = 'file';
      document.body.replaceChildren(picker);
    });
    await page.addScriptTag({ content: script });
    await page.locator('input').setInputFiles({ name: 'demo.md', mimeType: 'text/markdown', buffer: Buffer.from('读取\r\n完成') });
    const result = await page.evaluate(() => window.readDesktopFile(document.querySelector('input').files[0], new AbortController().signal));
    assert.deepEqual(result, { kind: 'text', name: 'demo.md', size: 14, text: '读取\n完成' });
    const events = await page.evaluate(async () => {
      const input = document.createElement('canvas');
      input.width = 1920;
      input.height = 960;
      input.getContext('2d').fillRect(0, 0, 120, 90);
      const output = [];
      const decode = window.createImageBitmap.bind(window);
      for (const [ext, type] of [['png', 'image/png'], ['jpg', 'image/jpeg'], ['webp', 'image/webp']]) {
        const original = await new Promise(resolve => input.toBlob(resolve, type));
        if (original.type !== type) throw new Error('unsupported test image');
        let contents = [original];
        if (ext === 'jpg') {
          const marker = new TextEncoder().encode('unique-sentinel');
          contents = [original.slice(0, 2), Uint8Array.of(255, 254, 0, marker.length + 2), marker, original.slice(2)];
        }
        const file = new File(contents, 'image.' + ext, { type });
        let surface;
        window.createImageBitmap = async blob => (surface = await decode(blob));
        const value = await window.readDesktopFile(file, new AbortController().signal);
        const pixels = await decode(value.blob);
        output.push([Object.keys(value).sort().join(','), value.kind, value.name, value.blob.type,
          value.width, value.height, pixels.width, pixels.height, value.size === file.size, surface.width,
          (await value.blob.text()).includes('unique-sentinel')]);
        pixels.close();
      }
      const sample = await new Promise(resolve => input.toBlob(resolve, 'image/png'));
      const controller = new AbortController();
      const encode = HTMLCanvasElement.prototype.toBlob;
      let surface, resume;
      const started = new Promise(resolve => {
        HTMLCanvasElement.prototype.toBlob = function (callback) {
          surface = this;
          resume = callback;
          resolve();
        };
      });
      const pending = window.readDesktopFile(new File([sample], 'cancel.png'), controller.signal);
      await started;
      controller.abort();
      const message = await pending.then(() => 'unexpected', error => error.message);
      resume(sample);
      HTMLCanvasElement.prototype.toBlob = encode;
      output.push([message, surface.width, surface.height]);
      return output;
    });
    assert.deepEqual(events, [
      ...['png', 'jpg', 'webp'].map(ext => ['blob,height,kind,name,size,width', 'image', 'image.' + ext,
        'image/png', 1280, 640, 1280, 640, true, 0, false]),
      ['已取消读取文件。', 0, 0],
    ]);
    assert.deepEqual(network, []);
  });
}
