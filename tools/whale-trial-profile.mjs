import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const installer = 'tools/install-dsh.mjs';
const workspace = 'integrations/dsh/whale-workspace';

function local(file) {
  return path.isAbsolute(file) && (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(file));
}

function regular(file) {
  const stat = fs.lstatSync(file);
  return stat.isFile() && stat.nlink === 1;
}

function inside(scratch, dir) {
  if (!path.isAbsolute(dir)) return false;
  const relative = path.relative(scratch, dir);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return false;
  let current = scratch;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    if (!fs.lstatSync(current).isDirectory()) return false;
  }
  return true;
}

function copyWorkspace(source) {
  fs.mkdirSync(source);
  const lib = path.join(workspace, 'lib');
  const files = [installer, path.join(workspace, 'package.json'), path.join(workspace, 'cordis.patch.yml')];
  for (const name of fs.readdirSync(path.join(root, lib))) {
    if (name.endsWith('.js')) files.push(path.join(lib, name));
  }
  for (const file of files) {
    const original = path.join(root, file);
    if (!fs.lstatSync(original).isFile() || path.relative(original, fs.realpathSync(original))) throw Error();
    const target = path.join(source, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(original, target, fs.constants.COPYFILE_EXCL);
  }
  // A package manager may link this dependency to its store. Copy the actual
  // package so the installed workspace never resolves back into the checkout.
  const yaml = path.join('node_modules', 'js-yaml');
  fs.cpSync(fs.realpathSync(path.join(root, yaml)), path.join(source, yaml), {
    recursive: true, force: false, errorOnExist: true,
    filter(file) {
      if (fs.lstatSync(file).isSymbolicLink()) throw Error();
      return true;
    },
  });
}

// The launcher owns the fresh scratch directory and removes it on any failure.
// Never inherit the caller's DSH profile, environment, console or credentials.
export function prepareTrial({ scratch, cli, env }) {
  let stage = '核对体验目录';
  function run(args) {
    const result = spawnSync(process.execPath, args, {
      cwd: scratch, env, windowsHide: true, stdio: 'ignore', timeout: 45000,
    });
    if (result.error || result.status !== 0) throw Error();
  }
  try {
    if (!local(scratch) || !local(cli) || !fs.lstatSync(scratch).isDirectory() ||
        !env.NODE_OPTIONS?.trim() || !['HOME', 'USERPROFILE', 'DSH_HOME', 'XIAOJINGYU_BRIDGE_ROOT', 'TMP']
          .every(key => inside(scratch, env[key]))) throw Error();
    const docs = path.join(env.HOME, 'Documents');
    const profile = path.join(env.DSH_HOME, 'profiles', 'web');
    const source = path.join(scratch, 'source');
    if (!inside(scratch, docs) || fs.lstatSync(path.dirname(profile), { throwIfNoEntry: false }) ||
        fs.lstatSync(source, { throwIfNoEntry: false })) throw Error();

    stage = '初始化 DSH 体验配置';
    run([cli, 'web', '--help']);
    const manifest = path.join(profile, 'package.json');
    const patch = path.join(profile, 'cordis.patch.yml');
    if (!inside(scratch, profile) || !regular(manifest) || !regular(patch)) throw Error();
    const initial = fs.readFileSync(patch, 'utf8').replace(/#.*$/gm, '').trim();
    if (initial && initial !== '[]') throw Error();
    fs.writeFileSync(patch,
      '\n- id: workspace-controller\n  config:\n    documentsDirectory: ' + JSON.stringify(docs) +
      '\n- id: ui-settings-general\n  name: "@deepseek-ai/dsh-client-ui-settings-general"' +
      '\n  config:\n    welcomeNoticeVersion: 2026-09-28.1\n');

    stage = '复制小鲸鱼工作台';
    copyWorkspace(source);
    stage = '挂载小鲸鱼工作台';
    run([path.join(source, installer), 'web', '--workspace-only']);
    const bundles = JSON.parse(fs.readFileSync(manifest, 'utf8')).dsh?.profile?.bundles;
    const mounted = path.join(profile, 'node_modules', 'whale-workspace');
    if (!Array.isArray(bundles) || bundles.filter(name => name === 'whale-workspace').length !== 1 ||
        path.relative(fs.realpathSync(mounted), fs.realpathSync(path.join(source, workspace)))) throw Error();
  } catch {
    throw new Error(stage + '失败。');
  }
}
