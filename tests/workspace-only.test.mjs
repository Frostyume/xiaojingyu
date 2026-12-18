import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const setup = 'tools/install-dsh.mjs';
const name = 'whale-workspace';
const mode = '--workspace-only';
const kind = process.platform === 'win32' ? 'junction' : 'dir';
const userLayer = '# mcp-snowluma is only a comment\r\n- insert:\r\n    - id: local-tools\r\n      name: "@deepseek-ai/dsh-mcp-client"\r\n      config: {serverName: user-notes}\r\n';
const settings = {
  name: 'existing-profile', private: false, dependencies: { existing: 'file:existing' },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-web-app', 'existing'], language: 'zh' } },
};

function fixture(t, profileName = 'web') {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'whale-workspace-only-')));
  t.after(() => {
    if (path.dirname(base) === fs.realpathSync(os.tmpdir()) && path.basename(base).startsWith('whale-workspace-only-')) {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
  const home = path.join(base, 'profile home');
  const profile = path.join(home, 'profiles', profileName);
  const file = path.join(profile, 'package.json');
  const patch = path.join(profile, 'cordis.patch.yml');
  const plugins = path.join(home, 'plugins');
  const link = path.join(plugins, name);
  const modules = path.join(profile, 'node_modules');
  const local = path.join(modules, name);
  const repo = path.join(base, 'repository');
  const source = path.join(repo, 'integrations/dsh/whale-workspace');
  const command = path.join(repo, setup);
  const guard = path.join(repo, 'guard.mjs');
  const original = '\uFEFF' + JSON.stringify(settings) + '\r\n';
  const other = path.join(base, 'unrelated');
  for (const dir of [profile, path.dirname(command), path.join(source, 'lib'), other]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, original);
  fs.writeFileSync(patch, userLayer);
  fs.writeFileSync(path.join(other, 'untouched'), 'sentinel');
  fs.copyFileSync(path.join(root, setup), command);
  for (const entry of ['package.json', 'cordis.patch.yml']) fs.copyFileSync(path.join(root, 'integrations/dsh/whale-workspace', entry), path.join(source, entry));
  for (const entry of ['index.js', 'client.js']) fs.writeFileSync(path.join(source, 'lib', entry), '// fixture');
  // Copy just the local parser. No presets, bridge, real CLI or host state in the fixture.
  fs.cpSync(path.join(root, 'node_modules', 'js-yaml'), path.join(repo, 'node_modules', 'js-yaml'), { recursive: true, dereference: true });
  fs.writeFileSync(guard, [
    "import cp from 'node:child_process'; import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "cp.spawnSync = () => { throw Error('No subprocess allowed'); };",
    "if (process.env.FAIL_COMMIT) fs.renameSync = () => { throw Error('synthetic commit failure'); };",
    "syncBuiltinESMExports();",
  ].join('\n'));
  function run(args = [mode], fail = false) {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(guard).href, command, ...args], {
      cwd: repo, encoding: 'utf8', timeout: 12000, windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot, PATH: path.dirname(process.execPath), HOME: home, USERPROFILE: home,
        DSH_HOME: home, FAIL_COMMIT: fail ? '1' : '', QQ_BRIDGE_INSTALL_WORKSPACE: '1',
      },
    });
    assert.ifError(result.error);
    assert.equal(fs.existsSync(path.join(repo, 'state')), false);
    assert.equal(fs.readFileSync(path.join(other, 'untouched'), 'utf8'), 'sentinel');
    return result;
  }
  function unchanged() {
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.deepEqual(fs.readdirSync(profile).sort(), ['cordis.patch.yml', 'package.json']);
    assert.equal(fs.existsSync(plugins), false);
  }
  return { home, profile, file, patch, plugins, link, modules, local, source, other, original, run, unchanged };
}

test('panel only registers one bundle, preserves user settings and is a no-op on repeat', t => {
  const f = fixture(t);
  const first = f.run(['web', mode]);
  assert.equal(first.status, 0, first.stderr);
  const registered = fs.readFileSync(f.file, 'utf8');
  const expected = structuredClone(settings);
  expected.dependencies[name] = 'link:' + f.link.replace(/\\/g, '/');
  expected.dsh.profile.bundles.push(name);
  assert.deepEqual(JSON.parse(registered), expected);
  assert.deepEqual(fs.readdirSync(f.plugins), [name]);
  assert.deepEqual(fs.readdirSync(f.modules), [name]);
  for (const link of [f.link, f.local]) {
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.equal(fs.realpathSync(link), fs.realpathSync(f.source));
  }
  const before = fs.statSync(f.file, { bigint: true });
  const second = f.run();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.statSync(f.file, { bigint: true }).mtimeNs, before.mtimeNs);
  assert.equal(fs.readFileSync(f.file, 'utf8'), registered);
  assert.equal(fs.readFileSync(f.patch, 'utf8'), userLayer);
  const backups = fs.readdirSync(f.profile).filter(file => file.startsWith('package.json.bak-'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(f.profile, backups[0]), 'utf8'), f.original);
});

test('a separate profile may coexist with QQ bundles installed elsewhere', t => {
  const f = fixture(t, 'my-dev');
  const elsewhere = path.join(f.home, 'profiles', 'web');
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(f.home, 'plugins', 'qq-agent-presets'), { recursive: true });
  fs.writeFileSync(path.join(elsewhere, 'package.json'), '{"dependencies":{"agent-presets":"1"}}');
  fs.unlinkSync(f.patch);
  const result = f.run([mode, 'my-dev']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(f.patch), false);
  assert.equal(fs.readFileSync(path.join(elsewhere, 'package.json'), 'utf8'), '{"dependencies":{"agent-presets":"1"}}');
});

test('both distributions’ QQ registrations fail closed without migration', t => {
  const f = fixture(t);
  for (const bundle of ['qq-agent-presets', 'qq-mode-console', 'agent-presets', 'mode-console']) {
    const pkg = structuredClone(settings);
    if (bundle.includes('console')) pkg.dependencies[bundle] = 'link:any';
    else pkg.dsh.profile.bundles.push(bundle);
    const bytes = JSON.stringify(pkg);
    fs.writeFileSync(f.file, bytes);
    const result = f.run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /独立 profile.*手动迁移/);
    assert.equal(fs.readFileSync(f.file, 'utf8'), bytes);
    assert.equal(fs.existsSync(f.plugins), false);
  }
});

test('inspect profile and global patches, including renamed servers, without revealing inputs', t => {
  const f = fixture(t);
  for (const row of [
    'id: mcp-snowluma-host', 'config: {serverName: life-safe}', 'id: preset-qq-chat-v2',
    'config: {args: ["/app/mcp/qq-actions.js"]}', 'config: {args: ["/app/src/mcp-host-server.js"]}',
    'config: {id: qq-chat-legacy}', 'config: {serverName: "snow\\u006cuma"}', 'id: mcp-web-search-safe',
  ]) {
    const raw = '- insert:\n    - ' + row + '\n      token: do-not-print\n';
    fs.writeFileSync(f.patch, raw);
    const result = f.run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /独立 profile/);
    assert.doesNotMatch(result.stderr, /do-not-print/);
    assert.equal(fs.readFileSync(f.patch, 'utf8'), raw);
    f.unchanged();
  }
  fs.writeFileSync(f.patch, userLayer);
  fs.writeFileSync(path.join(f.home, 'cordis.patch.yml'), '- insert: [{id: mcp-snowluma}]');
  const global = f.run();
  assert.equal(global.status, 1);
  assert.match(global.stderr, /独立 DSH_HOME/);
  f.unchanged();
});

test('malformed profiles, unsafe arguments and stale dependencies never trigger a regular install', t => {
  const f = fixture(t);
  for (const args of [[mode, '../web'], [mode, mode], ['web', mode, 'extra'], ['--workspace-only=1'], [mode, 'missing']]) {
    assert.equal(f.run(args).status, 1);
    f.unchanged();
  }
  fs.writeFileSync(f.patch, 'invalid: [do-not-print');
  const broken = f.run();
  assert.equal(broken.status, 1);
  assert.doesNotMatch(broken.stderr, /do-not-print/);
  f.unchanged();
  fs.writeFileSync(f.patch, userLayer);
  for (const bytes of ['{', '{}', JSON.stringify({ ...settings, dependencies: { [name]: 'file:elsewhere' } })]) {
    fs.writeFileSync(f.file, bytes);
    assert.equal(f.run().status, 1);
    assert.equal(fs.readFileSync(f.file, 'utf8'), bytes);
    assert.equal(fs.existsSync(f.plugins), false);
  }
});

test('manual workspace rows and changed panel entry points require explicit migration', t => {
  const f = fixture(t);
  const manual = '- insert: [{id: custom-panel, name: whale-workspace}]\n';
  fs.writeFileSync(f.patch, manual);
  const conflict = f.run();
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /手动迁移/);
  assert.equal(fs.readFileSync(f.patch, 'utf8'), manual);
  f.unchanged();
  fs.writeFileSync(f.patch, userLayer);
  const file = path.join(f.source, 'package.json');
  const plugin = JSON.parse(fs.readFileSync(file, 'utf8'));
  plugin.exports['.'] = './other.js';
  fs.writeFileSync(file, JSON.stringify(plugin));
  assert.equal(f.run().status, 1);
  f.unchanged();
});

test('both link destinations, redirected parents and redirected sources are protected', t => {
  const f = fixture(t);
  fs.mkdirSync(f.plugins);
  fs.mkdirSync(f.modules);
  for (const dest of [f.link, f.local]) {
    fs.symlinkSync(f.other, dest, kind);
    assert.equal(f.run().status, 1);
    assert.equal(fs.realpathSync(dest), fs.realpathSync(f.other));
    fs.unlinkSync(dest);
    assert.equal(fs.existsSync(f.link), false);
  }
  fs.rmdirSync(f.modules);
  fs.symlinkSync(f.other, f.modules, kind);
  assert.equal(f.run().status, 1);
  assert.deepEqual(fs.readdirSync(f.other), ['untouched']);
  fs.unlinkSync(f.modules);
  const moved = f.source + '-moved';
  fs.renameSync(f.source, moved);
  fs.symlinkSync(moved, f.source, kind);
  assert.equal(f.run().status, 1);
  assert.equal(fs.readFileSync(f.file, 'utf8'), f.original);
  assert.deepEqual(fs.readdirSync(f.plugins), []);
});

test('failure at manifest commit restores only this invocation’s changes', t => {
  const f = fixture(t);
  const rollback = f.run([mode], true);
  assert.equal(rollback.status, 1);
  assert.match(rollback.stderr, /synthetic commit failure/);
  f.unchanged();
  fs.mkdirSync(f.plugins);
  fs.symlinkSync(f.source, f.link, kind);
  const preserve = f.run([mode], true);
  assert.equal(preserve.status, 1);
  assert.equal(fs.realpathSync(f.link), fs.realpathSync(f.source));
  assert.equal(fs.existsSync(f.modules), false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), f.original);
  assert.deepEqual(fs.readdirSync(f.profile).sort(), ['cordis.patch.yml', 'package.json']);
});
