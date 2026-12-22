import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { scanWorkspace } from '../tools/privacy-scan.mjs';
import { checkCandidate } from '../tools/release-check.mjs';
import { deliveryClosure, deliveryInputs, regularFile } from '../tools/release-files.mjs';

const dir = 'tools';
const boot = 'bin/boot.cmd';
const reboot = 'bin/reboot.cmd';
const main = 'app/whale.js';
const consoleHtml = 'web/deck.html';
const setup = 'tools/install-dsh.mjs';
const assets = 'web/assets/';
const packs = [['pixel-stickers', 'pixel', 'reply'], ['anime-stickers', 'anime', 'reply'],
  ['scene-stickers', 'pixel', 'scene'], ['anime-scene-stickers', 'anime', 'scene']];
const samplePng = () => fs.readFileSync(new URL('../' + assets + 'pixel-stickers/peek-f-head.png', import.meta.url));
const rules = dir + '/privacy-rules.json';
const marker = 'example_marker_only';
const sample = { name: 'fixture', pattern: marker };

function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'release-check-'));
  t.after(() => {
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^release-check-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  function write(name, data = '') {
    const file = path.join(root, name);
    assert.ok(file.startsWith(root + path.sep));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
  }
  const state = { tracked: ['info.md'], others: [], status: [], tag: 'H', hash: 'abc' };
  const spawn = (cmd, args) => {
    assert.equal(cmd, 'git');
    assert.ok(args.includes('--no-optional-locks') && args.includes('-z'));
    assert.ok(args.includes('ls-files') || args.includes('status'));
    if (args.includes('status')) {
      assert.ok(args.includes('--porcelain=v1') && args.includes('--no-renames') && args.includes('--untracked-files=no'));
    }
    const list = args.includes('status') ? state.status : args.includes('--others') ? state.others :
      args.includes('--stage') ? state.tracked.map(f => state.tag + ' 100644 ' + state.hash + ' 0\t' + f) :
        state.tracked;
    return { status: 0, stdout: Buffer.from(list.map(f => f + '\0').join('')) };
  };
  write('info.md', 'plain');
  write(rules, { deny: [sample] });
  const scan = (options = {}) => scanWorkspace(root, { spawn, ...options });
  function candidate() {
    const pkg = { scripts: { suite: 'node --test checks/fixture.mjs', peer: 'cd ../peer && node ignored.mjs' } };
    state.tracked = [...deliveryInputs(pkg), 'info.md'];
    const png = samplePng();
    for (const name of state.tracked) write(name, name.endsWith('.png') ? png : '{}');
    function include(name, data) {
      if (!state.tracked.includes(name)) state.tracked.push(name);
      write(name, data);
    }
    include(boot, 'node "' + dir + '\\ensure-tts.mjs"\nnode ' + dir + '\\ensure-breeze-tunnel.mjs\nnode ' + main);
    include(reboot, 'node ' + dir + '/request-restart.mjs\n');
    for (const file of [main, dir + '/ensure-tts.mjs', dir + '/ensure-breeze-tunnel.mjs']) include(file, '');
    for (const [pack, style, kind] of packs) {
      const prefix = assets + pack + '/';
      const base = 'source.png';
      const item = kind === 'scene'
        ? { scene: 'rest', tags: ['rest'] }
        : { mood: 'calm', base: 'bases/' + base, crop: 'full', flip: false };
      include(prefix + 'manifest.json', { style, kind, count: 1, stickers: [{ ...item, file: 'sample.png' }] });
      include(prefix + 'sample.png', png);
      if (kind === 'reply') {
        include(prefix + 'bases/index.json', [{ file: base }]);
        include(prefix + 'bases/' + base, png);
      }
    }
    write('package.json', pkg);
    write('.gitignore', 'config.json\nstate/\naudio/\n/' + rules + '\n');
    return (run = spawn) => checkCandidate(root, { spawn: run });
  }
  return { root, write, state, scan, spawn, candidate };
}

test('NUL inventory preserves Unicode and leading spaces and counts only scanned text', t => {
  const { state, write, scan } = fixture(t);
  state.others = [' 资料.md', '图.png', 'config.example.json'];
  write(state.others[0], 'line\n' + marker);
  write(state.others[1], 'binary');
  write(rules, { deny: [sample], allowPaths: ['config.example.json'] });
  write(state.others[2], '{}');
  const r = scan();
  assert.equal(r.exitCode, 1);
  assert.deepEqual([r.candidates, r.scanned, r.binary, r.allowed], [4, 2, 1, 1]);
  assert.equal(r.findings[0].file, state.others[0]);
  assert.equal(r.findings[0].line, 2);
  assert.ok(!JSON.stringify(r).includes(marker));
  assert.equal(scan({ trackedOnly: true }).exitCode, 0);
});

test('missing others list, truncated output and invalid UTF-8 cannot pass', t => {
  const { scan, spawn } = fixture(t);
  for (const response of [{ status: 1 }, { status: 0, stdout: Buffer.from('a') },
    { status: 0, stdout: Buffer.from([0xff, 0]) }]) {
    const r = scan({ spawn: (cmd, args) => args.includes('--others') ? response : spawn(cmd, args) });
    assert.equal(r.exitCode, 2);
    assert.equal(r.incomplete[0].stage, 'inventory');
  }
});

test('missing Git permits approximate local checks only', t => {
  const { scan, write, candidate } = fixture(t);
  const spawn = () => ({ error: { code: 'ENOENT' } });
  write('.gitignore', '/' + rules + '\n');
  assert.equal(scan({ spawn }).exitCode, 0);
  assert.equal(scan({ spawn, trackedOnly: true }).exitCode, 2);
  const denied = () => { throw Object.assign(new Error(), { code: 'ERR_ACCESS_DENIED', permission: 'ChildProcess' }); };
  assert.equal(scan({ spawn: denied }).exitCode, 0);
  assert.equal(scan({ spawn: denied, trackedOnly: true }).exitCode, 2);
  const check = candidate();
  assert.ok(check(spawn).length);
  assert.ok(check(denied).length);
  const io = Object.create(fs);
  io.readdirSync = () => { throw new Error('refused'); };
  assert.equal(scan({ spawn, io }).exitCode, 2);
});

test('unreadable tracked paths and links at either level are never treated as scanned', t => {
  const { state, scan, write } = fixture(t);
  state.others = ['missing.md', 'folder/doc.md', 'image.png'];
  write('folder/doc.md', marker);
  write('image.png');
  const io = Object.create(fs);
  io.lstatSync = file => ['folder', 'image.png'].includes(path.basename(file))
    ? { isSymbolicLink: () => true } : fs.lstatSync(file);
  const r = scan({ io });
  assert.equal(r.exitCode, 2);
  assert.deepEqual([r.scanned, r.incomplete.length, r.findings.length], [1, 3, 0]);
});

test('file and directory denials take precedence and never read payloads', t => {
  const { state, scan, write } = fixture(t);
  write(rules, { denyFiles: ['notes/'], allowPaths: ['notes/'] });
  state.others = ['notes/item.md', 'state/user/file', 'audio/song.wav', '.env.dev',
    'config.json', rules, 'backup/item.bak-copy'];
  const reads = [];
  const io = Object.create(fs);
  io.readFileSync = (...args) => { reads.push(path.basename(args[0])); return fs.readFileSync(...args); };
  const r = scan({ io });
  assert.equal(r.exitCode, 1);
  assert.equal(r.forbidden, state.others.length);
  assert.deepEqual(reads, ['privacy-rules.json', 'info.md']);
});

test('a file exemption never covers suffixes or other privacy tools', t => {
  const { state, scan, write } = fixture(t);
  write(rules, { deny: [sample], allowPaths: ['config.example.json'] });
  state.others = ['config.example.json.extra', dir + '/privacy-other.mjs'];
  for (const name of state.others) write(name, marker);
  assert.equal(scan().findings.length, 2);
});

test('invalid or unreadable rules do not leak parser details or return success', t => {
  const { scan, write } = fixture(t);
  for (const raw of [marker, { deny: [{ name: 'fixture', pattern: '[' + marker }] },
    { deny: 'bad' }, { allowPaths: [''] }]) {
    write(rules, raw);
    const r = scan();
    assert.equal(r.exitCode, 2);
    assert.equal(r.incomplete[0].stage, 'rules');
    assert.ok(!JSON.stringify(r).includes(marker));
  }
});

test('match exhaustion after ignored values blocks release', t => {
  const { scan, write } = fixture(t);
  write(rules, { deny: [{ name: 'limit', pattern: 'x', placeholderValues: ['x'] }] });
  write('info.md', 'x'.repeat(5001));
  const r = scan();
  assert.equal(r.exitCode, 2);
  assert.equal(r.incomplete[0].stage, 'match');
  assert.equal(r.scanned, 0);
});

test('clean index passes and missing npm inputs, dirty or untracked source block it', t => {
  const { candidate, state } = fixture(t);
  const check = candidate();
  assert.deepEqual(check(), []);
  state.status = [' M info.md'];
  assert.ok(check().some(msg => msg.includes('工作树')));
  state.status = [];
  state.others = [dir + '/extra.mjs'];
  assert.ok(check().some(msg => msg.includes('未跟踪')));
  state.others = [];
  state.tracked = state.tracked.filter(x => x !== 'checks/fixture.mjs');
  assert.ok(check().some(msg => msg.includes('索引缺少')));
});

test('release inventory separates staged changes from worktree changes and rejects ambiguous records', t => {
  const { candidate, state } = fixture(t);
  const check = candidate();
  state.status = ['M  info.md', 'A  .gitattributes', 'D  retired.txt'];
  assert.deepEqual(check(), []);
  for (const record of [' M .gitattributes', 'MM info.md', 'AD file', ' D gone', ' T file', 'AM a\nb']) {
    state.status = [record];
    assert.ok(check().some(msg => msg.includes('工作树')), record);
  }
  for (const record of ['UU info.md', 'R  info.md', '?? other', ' M ', 'malformed']) {
    state.status = [record];
    assert.ok(check().some(msg => msg.includes('Git')), record);
  }
});

test('a release must include the Git checkout rules for Windows launchers', t => {
  const { candidate, state } = fixture(t);
  const check = candidate();
  state.tracked = state.tracked.filter(name => name !== '.gitattributes');
  assert.ok(check().some(msg => msg.includes('索引缺少')));
});

test('a staged launcher must also deliver its Node helpers, reboot command, console and DSH setup', t => {
  const { candidate, state, write } = fixture(t);
  const check = candidate();
  assert.deepEqual(check(), []);
  for (const name of [reboot, dir + '/ensure-tts.mjs', dir + '/ensure-breeze-tunnel.mjs', consoleHtml, setup]) {
    const all = state.tracked;
    state.tracked = all.filter(f => f !== name);
    assert.ok(check().length > 0, name);
    state.tracked = all;
  }
  write(boot, 'node ' + main + '\nnode ' + dir + '\\unlisted-helper.mjs');
  write(dir + '/unlisted-helper.mjs', '');
  assert.ok(check().length > 0, 'a local-only extra helper does not ship');
});

test('dynamic audit cases, plugin entry points, playbooks and test data must ship with their consumers', t => {
  const { candidate, state } = fixture(t);
  const check = candidate();
  assert.deepEqual(check(), []);
  const all = state.tracked;
  for (const file of [
    'tests/audit-setup-guards.test.mjs',
    'integrations/dsh/mode-console/lib/index.js',
    'personas/playbooks/voice.md',
    'services/social/life/adapters/github/manifest.json',
    'tests/fixtures/console-ui-contracts.json',
    'tools/reach-allowlist.json'
  ]) {
    state.tracked = all.filter(name => name !== file);
    assert.ok(check().some(message => message.includes('索引缺少')), file);
  }
});

test('release checks require the guides used by recovery, privacy and voice tests', t => {
  const { candidate, state } = fixture(t);
  const check = candidate();
  assert.deepEqual(check(), []);
  const before = state.tracked;
  for (const guide of ['docs/README.md', 'docs/FOLDER_MAP.md', 'docs/guides/TROUBLESHOOTING.md',
    'docs/guides/RELIABILITY.md','docs/guides/PRIVACY.md','docs/guides/MANUAL_DEPLOY.md','docs/guides/AGENT_DEPLOY.md']) {
    state.tracked = before.filter(name => name !== guide);
    assert.ok(check().some(message => message.includes('索引缺少')), guide);
  }
  const instructions = fs.readFileSync(new URL('../docs/guides/RELIABILITY.md', import.meta.url), 'utf8');
  assert.ok(instructions.includes('--check-state'));
  assert.ok(instructions.includes('restoreReview.sessions.privateSessions'));
});

test('a local-only transitive dependency or a broken module cannot satisfy the release gate', t => {
  const { candidate, state, write } = fixture(t);
  const check = candidate();
  write('checks/fixture.mjs', "export * from './a.js'; throw new Error('do not evaluate');");
  write('checks/a.js', "import './b.mjs?v=1';");
  write('checks/b.mjs', "import './a.js';");
  state.tracked.push('checks/a.js');
  assert.ok(check().length > 0);
  state.tracked.push('checks/b.mjs');
  assert.deepEqual(check(), []);
  write('checks/b.mjs', 'const invalid = ;');
  assert.ok(check().length > 0);
  write('checks/b.mjs', "import './A.js';");
  assert.ok(check().length > 0, 'case mismatch must fail even on Windows');
});

test('release gate checks every sticker pack, its declared files and registered base art', t => {
  const { candidate, state } = fixture(t);
  const check = candidate();
  for (const [pack, , kind] of packs) {
    const prefix = assets + pack + '/';
    for (const file of ['manifest.json', 'sample.png', ...(kind === 'reply' ? ['bases/index.json', 'bases/source.png'] : [])]) {
      const before = state.tracked;
      state.tracked = before.filter(name => name !== prefix + file);
      assert.ok(check().length > 0, prefix + file);
      state.tracked = before;
    }
  }
  assert.deepEqual(check(), []);
});

test('a truncated image, bad chunk or a non-image with the right name blocks delivery', t => {
  const { candidate, write } = fixture(t);
  const check = candidate();
  const png = samplePng();
  const corrupt = Buffer.from(png);
  corrupt[Math.floor(corrupt.length / 2)] ^= 1;
  for (const data of [Buffer.alloc(0), 'not a PNG', png.subarray(0, -2), corrupt]) {
    write(assets + 'scene-stickers/sample.png', data);
    assert.ok(check().length > 0);
  }
});

test('inconsistent sticker metadata and references outside a pack fail without echoing data', t => {
  const { candidate, write } = fixture(t);
  const check = candidate();
  const item = { file: 'sample.png', tags: ['tag'], scene: 'rest' };
  const data = { count: 1, kind: 'scene', style: 'pixel', stickers: [item] };
  for (const diff of [{ count: 2 }, { style: 'anime' }, { count: 2, stickers: [item, item] },
    { stickers: [{ ...item, file: '../private-sample.png' }] }, { stickers: [{ ...item, tags: [] }] }]) {
    write(assets + 'scene-stickers/manifest.json', { ...data, ...diff });
    const result = check();
    assert.ok(result.length > 0);
    assert.doesNotMatch(JSON.stringify(result), /private-sample/);
  }
});

test('release checks reject empty ignore lists, hidden index flags and forbidden entries', t => {
  const { candidate, state, write } = fixture(t);
  const check = candidate();
  for (const tag of ['S', 'h', 'M']) {
    state.tag = tag;
    assert.ok(check().length);
  }
  state.tag = 'H';
  state.tracked.push(rules);
  assert.ok(check().some(msg => msg.includes('禁入')));
  state.tracked.pop();
  write('.gitignore', '');
  assert.ok(check().some(msg => msg.includes('.gitignore')));
});

test('a local allowlist cannot override the release baseline', t => {
  const { candidate, scan, write } = fixture(t);
  const check = candidate();
  write(rules, { allowPaths: ['info.md'] });
  write('info.md', '-----BEGIN ' + 'PRIVATE' + ' KEY-----');
  assert.equal(scan().exitCode, 0);
  assert.ok(check().some(msg => msg.includes('命中')));
});

test('a changed index during the scan invalidates the result', t => {
  const { candidate, spawn, state } = fixture(t);
  const check = candidate();
  const errors = check((cmd, args) => {
    const response = spawn(cmd, args);
    if (args.includes('--stage')) state.hash = 'def';
    return response;
  });
  assert.ok(errors.some(msg => msg.includes('变化')));
});

test('scan example config, lockfile fields and tools alongside deliberately exempt examples', t => {
  const { state, write, scan } = fixture(t);
  state.others = ['config.example.json', 'package-lock.json', dir + '/privacy-rules.example.json',
    dir + '/probes/input.mjs'];
  for (const name of state.others) write(name, { value: marker });
  const r = scan();
  assert.equal(r.exitCode, 1);
  assert.equal(r.findings.length, state.others.length);
});

test('example config rejects populated local fields regardless of value length or entropy', t => {
  const { candidate, write, scan } = fixture(t);
  const check = candidate();
  const filename = 'config.example.json';
  const original = JSON.parse(fs.readFileSync(new URL('../' + filename, import.meta.url), 'utf8'));
  write(filename, original);
  assert.deepEqual(check(), []);
  const short = 'x'.repeat(7);
  const digits = '3'.repeat(7);
  const profile = 'simulation';
  for (const [key, value] of [
    ['dsh.authToken', 'a'.repeat(40)], ['consoleToken', 'b'.repeat(32)],
    ['snowluma.accessToken', short], ['webSearch.apiKey', short], ['provider.svcToken', short],
    ['ownerQQ', Number(digits)], ['allow.groups', [digits]], ['deny.private', [digits]],
    ['allow.private', [digits]], ['deny.groups', [digits]],
    ['sessionCwd', 'C:/Users/' + short], ['snowluma.launcherPath', short], ['snowluma.homeDir', short],
    [profile + '.dailyReport.groups', [digits]], [profile + '.groupProfiles', { [digits]: {} }],
    [profile + '.relationships.excludedGroups', [digits]], [profile + '.innerLife.groupShare.targets', [digits]],
  ]) {
    const config = structuredClone(original);
    const parts = key.split('.');
    const leaf = parts.pop();
    let obj = config;
    for (const part of parts) obj = obj[part] ??= {};
    obj[leaf] = value;
    write(filename, config);
    const r = scan({ localRules: false });
    assert.equal(r.exitCode, 1, key);
    assert.ok(r.findings.some(f => f.file === filename && f.masked === '***'), key);
    assert.ok(!JSON.stringify(r).includes(digits) && !JSON.stringify(r).includes(short), key);
    assert.ok(check().length, key);
  }
});

test('escaped and duplicate example keys cannot hide values, including under local exceptions', t => {
  const { candidate, scan, write } = fixture(t);
  const check = candidate();
  const filename = 'config.example.json';
  write(rules, { allowPaths: [filename] });
  for (const text of [
    '{"console\\u0054oken":"sample"}',
    '{"dsh":{"authToken":"sample","authToken":""}}',
    '{"dsh":{"authToken":"sample"},"\\u0064sh":{}}',
    '{"storage":{"dbPath":"C:\\\\Users\\\\example\\\\local.db"}}',
    '{"dsh":{"baseUrl":"http:\\/\\/user:sample@localhost"}}',
  ]) {
    write(filename, text);
    const r = scan({ localRules: false });
    assert.equal(r.exitCode, 1);
    assert.ok(!JSON.stringify(r).includes('sample'));
    assert.ok(check().length);
  }
  write(filename, '{"ownerQQ":');
  assert.equal(scan({ localRules: false }).exitCode, 2);
  assert.ok(check().length);
});

test('legacy recipients and custom module destinations remain private', t => {
  const { candidate, write, scan } = fixture(t);
  const check = candidate();
  const dest = 'group:' + '4'.repeat(7);
  for (const config of [
    { allow: { group: [dest] } }, { allow: { privates: [dest] } },
    { deny: { group: [dest] } }, { deny: { privates: [dest] } },
    { simulation: { moodVoice: { targets: [dest] } } },
    { simulation: { innerLife: { groupShare: { target: dest, targets: [] } } } },
    { simulation: { innerLife: { aiTips: { target: dest } } } },
    { simulation: { shareModules: { modules: { daily: { targets: [dest] } } } } },
    { simulation: { shareModules: { modules: { 'topic.one': { target: dest } } } } },
    { snowluma: { wsUrl: 'ws://localhost:3001/?access%5Ftoken=local' } },
  ]) {
    write('config.example.json', config);
    const r = scan({ localRules: false });
    assert.equal(r.exitCode, 1);
    assert.ok(!JSON.stringify(r).includes(dest));
    assert.ok(check().length);
  }
});

test('empty config fields and unrelated paths, budgets, URLs and escaped strings are allowed', t => {
  const { candidate, scan, write } = fixture(t);
  const check = candidate();
  write('config.example.json', { ownerQQ: null, allow: { private: [], groups: [] },
    dsh: { authToken: '', baseUrl: 'http://localhost:7111' },
    webSearch: { apiKey: '', apiKeyEnv: 'TEST_SEARCH_KEY', maxTokens: 9000 },
    storage: { dbPath: 'state/db.sqlite' }, note: 'plain "x": "y" and \\backslash',
    defaults: [{ key: 1 }, { key: 2 }] });
  assert.equal(scan({ localRules: false }).exitCode, 0);
  assert.deepEqual(check(), []);
});

test('UTF-16 text is checked and malformed text cannot disappear into the binary count', t => {
  const { write, scan } = fixture(t);
  write('info.md', Buffer.from('\uFEFF' + marker, 'utf16le'));
  assert.equal(scan().exitCode, 1);
  for (const buf of [Buffer.from('\0' + marker), Buffer.from([0xff, 0x81])]) {
    write('info.md', buf);
    const r = scan();
    assert.equal(r.exitCode, 2);
    assert.equal(r.binary, 0);
  }
});

test('a partial scan list cannot attest to the full index', t => {
  const { candidate, spawn } = fixture(t);
  const check = candidate();
  const errors = check((cmd, args) => {
    if (!args.includes('--stage') && !args.includes('--others') && args.includes('ls-files')) {
      return { status: 0, stdout: Buffer.from('info.md\0') };
    }
    return spawn(cmd, args);
  });
  assert.ok(errors.some(msg => msg.includes('未完整')));
});

const vmOptions = { skip: typeof vm.SourceTextModule === 'function' ? false : 'use npm run test:release' };
test('static imports and re-exports must resolve without running application code', vmOptions, t => {
  const { root, write } = fixture(t);
  write('main.js', "export * from './lib/file.mjs'; throw new Error('must not run');");
  write('lib/file.mjs', "import '../main.js'; import './missing.js?check';");
  assert.throws(() => deliveryClosure(root, ['main.js']), { code: 'ENOENT' });
  write('lib/missing.js', '');
  assert.equal(deliveryClosure(root, ['main.js']).size, 3);
});

test('all release and npm entry points have their transitive local static imports', vmOptions, t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const pkg = JSON.parse(fs.readFileSync(regularFile(root, 'package.json'), 'utf8'));
  const entries = deliveryInputs(pkg);
  const files = deliveryClosure(root, entries);
  assert.ok(files.size > entries.size);
  const images = [...files].filter(f => f.endsWith('.png'));
  assert.ok(images.length > 0);
  t.diagnostic('Checked PNG files ' + images.length);
  t.diagnostic('Release inputs ' + entries.size + ', including static dependencies ' + files.size);
});

async function directoryFixture(reports, { failAt = -1, link = false } = {}) {
  const calls = [], dir = "C:\\fixture's folder\\state";
  const proc = { platform: 'win32', execPath: 'C:\\Node\\node.exe', env: { USERNAME: 'fixture' } };
  const context = vm.createContext({ process: proc });
  const src = fs.readFileSync(new URL('../runtime/kernel/state-acl.mjs', import.meta.url), 'utf8');
  const mod = new vm.SourceTextModule(src, { context });
  const mock = {
    'node:path': { default: path.win32 },
    'node:fs': { default: {
      lstatSync: () => ({ isDirectory: () => !link, isSymbolicLink: () => link, isFile: () => false }),
      readdirSync: () => [],
    } },
    'node:child_process': { spawnSync(cmd, args, opts) {
      assert.equal(opts.windowsHide, true);
      if (path.win32.basename(cmd).toLowerCase() === 'powershell.exe') {
        assert.equal(opts.env.BRIDGE_PRIVATE_DIRECTORY, dir);
        assert.ok(!args.join(' ').includes(dir));
        assert.ok(args.at(-1).includes('GetAccessRules'));
        const data = reports.shift();
        return { status: data == null ? 1 : 0, stdout: JSON.stringify(data) };
      }
      assert.equal(path.win32.basename(cmd).replace(/\.exe$/i, ''), 'icacls');
      if (args.length === 1) return { status: 0, stdout: 'stub S-1-5-11:(M)' };
      calls.push([...args]);
      return { status: calls.length === failAt ? 1 : 0, stdout: '' };
    } },
  };
  await mod.link(specifier => {
    const exports = mock[specifier];
    assert.ok(exports, 'unexpected import ' + specifier);
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [k, value] of Object.entries(exports)) this.setExport(k, value);
    }, { context });
  });
  await mod.evaluate();
  return { acl: mod.namespace, dir, calls };
}

function directoryReport() {
  const user = 'S-1-5-21-11-12-13-31';
  const grants = [user, 'S-1-5-18', 'S-1-5-32-544'].map(sid =>
    ({ sid, allow: true, full: true, inherit: 3, propagation: 0, inherited: false }));
  return { user, protected: true, grants };
}

test('directory verification requires positive SID and inheritance evidence', vmOptions, async () => {
  const good = directoryReport();
  const reports = [good, { ...good, protected: false }, { ...good, grants: [] },
    { ...good, grants: good.grants.slice(1) }, null, {},
    ...[{ sid: 'S-1-5-11' }, { sid: 'S-1-5-21-99' }, { allow: false }, { inherited: true }].map(extra =>
      ({ ...good, grants: [...good.grants, { ...good.grants[0], ...extra }] })),
    ...[{ full: false }, { inherit: 1 }, { propagation: 1 }, { propagation: 2 }].map(extra =>
      ({ ...good, grants: [{ ...good.grants[0], ...extra }, ...good.grants.slice(1)] }))];
  for (const [index, report] of reports.entries()) {
    const { acl, dir, calls } = await directoryFixture([report]);
    assert.equal(acl.isHardened(dir), index === 0, 'sample ' + index);
    assert.equal(calls.length, 0);
  }
});

test('directory repair stops on missing proof, reparse points and failed pre-grants', vmOptions, async () => {
  const partial = { ...directoryReport(), protected: false, grants: [] };
  for (const [reports, options, count] of [
    [[null], {}, 0], [[{}], {}, 0], [[partial], { link: true }, 0],
    [[partial], { failAt: 1 }, 1], [[partial, partial], {}, 1], [[partial, null], {}, 1],
  ]) {
    const { acl, dir, calls } = await directoryFixture(reports, options);
    assert.equal(acl.hardenDir(dir).ok, false);
    assert.equal(calls.length, count);
    assert.ok(!calls.flat().includes('/inheritance:r'));
  }
});

test('directory repair verifies before cutting inheritance and after the last command', vmOptions, async () => {
  const good = directoryReport(), prepared = { ...good, protected: false };
  for (const result of [good, prepared, null]) {
    const { acl, dir, calls } = await directoryFixture([prepared, prepared, result]);
    assert.equal(acl.hardenDir(dir).ok, result === good);
    assert.ok(calls[0].includes('/grant:r'));
    assert.ok(calls[0].some(v => v.includes(good.user)));
    assert.ok(calls[1].includes('/inheritance:r'));
    assert.ok(calls.every(args => args[0] === dir && !args.includes('/C')));
    assert.ok(calls.every(args => !args.includes('/T') || !args.some(a => a.includes('(OI)'))));
  }
});

test('manual repair uses the same directory-only helper and quotes the install path', vmOptions, async () => {
  const { acl, dir } = await directoryFixture([]);
  const cmd = acl.manualDirCommand(dir);
  assert.ok(cmd.includes("fixture''s folder"));
  assert.ok(cmd.includes(path.win32.basename('tools/harden-acl.mjs')));
  assert.match(cmd, /--elevated --state-only$/);
  assert.doesNotMatch(cmd, /icacls|\/inheritance/);
  const helper = fs.readFileSync(new URL('../tools/harden-acl.mjs', import.meta.url), 'utf8');
  assert.ok(helper.includes("process.argv.includes('--state-only')"));
  assert.ok(helper.includes('hardenDir(STATE_DIR)'));
});

test('manual repair cannot enumerate credentials or turn a failed repair into success', vmOptions, async () => {
  const source = fs.readFileSync(new URL('../tools/harden-acl.mjs', import.meta.url), 'utf8');
  for (const scenario of ['manual', 'read-failed', 'child-failed', 'credentials-failed', 'child-ok']) {
    let elevated = 0, credentials = 0, attempts = 0;
    const dirOnly = scenario === 'manual';
    const stopped = new Error('fixture exit');
    let status;
    const context = vm.createContext({
      process: {
        argv: ['node', 'helper', ...(dirOnly ? ['--elevated', '--state-only'] : [])],
        env: {}, platform: 'win32', execPath: 'C:\\Node\\node.exe',
        exit(code) { status = code; throw stopped; }
      },
      console: { log() {}, error() {} }
    });
    const mod = new vm.SourceTextModule(source, { context, initializeImportMeta(meta) {
      meta.url = 'file:///fixture/helper.mjs';
    } });
    const mocks = {
      'node:path': { default: path.win32 },
      'node:url': { fileURLToPath: () => "C:\\folder with spaces\\scripts\\helper.mjs" },
      'node:fs': { default: {
        readdirSync() { credentials++; return []; },
        existsSync: () => true,
      } },
      'node:child_process': { spawnSync(cmd, args) {
        assert.ok(args.at(-1).includes('-PassThru'));
        assert.ok(args.at(-1).includes('--state-only'));
        elevated++;
        return { status: scenario === 'child-ok' ? 0 : 1 };
      } },
      '../runtime/kernel/state-acl.mjs': {
        hardenDir() { attempts++; return { ok: false, retryable: scenario.startsWith('child-') }; },
        isHardened: () => elevated > 0,
        isCredentialName: () => false, isBridgeSnapshotName: () => false,
        areFilesHardened: () => scenario !== 'credentials-failed',
        hardenFile: () => assert.fail('unexpected credential write'),
        manualDirCommand: () => 'fixture',
      },
    };
    await mod.link(specifier => {
      const exports = mocks[specifier];
      assert.ok(exports);
      return new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
      }, { context });
    });
    await assert.rejects(mod.evaluate(), err => err === stopped);
    assert.equal(credentials, dirOnly ? 0 : 1);
    assert.equal(attempts, scenario === 'credentials-failed' ? 0 : 1);
    assert.equal(elevated, scenario.startsWith('child-') ? 1 : 0);
    assert.equal(status, scenario === 'child-ok' ? 0 : 1);
  }
});
