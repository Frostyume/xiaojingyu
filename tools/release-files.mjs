// Shared read-only Git inventory. Never print Git diagnostics or fall back to a partial list.
import fs from 'node:fs';
import { auditCases } from './audit-cases.mjs';
import vm from 'node:vm';
import { crc32 } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function gitRecords(root, args, spawn = spawnSync) {
  const res = spawn('git', ['--no-optional-locks', '--no-pager', '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false', ...args, '-z'], {
    cwd: root, encoding: 'buffer', timeout: 60000, maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error?.code === 'ENOENT') return null;
  if (res.error || res.status !== 0) throw new Error('git-failed');
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(res.stdout);
  if (!raw) return [];
  if (!raw.endsWith('\0')) throw new Error('git-truncated');
  return raw.slice(0, -1).split('\0');
}

export const otherFiles = ['ls-files', '--others', '--exclude-standard'];

export function forbiddenPath(name) {
  return /^(?:config\.json(?:[.-]|$)|state\/|audio\/)/i.test(name)
    || /(?:^|\/)(?:\.env(?:\.|$)|privacy-rules\.json$)/i.test(name)
    || /\.(?:log|bak(?:[.-].*)?)$/i.test(name);
}

export function isLink(st) {
  return st.isSymbolicLink() || !!(st.attributes & 0x400);
}

// Check every ancestor as well as the leaf. A tracked directory can become a junction locally.
export function regularFile(root, name, io = fs) {
  let abs = root;
  const parts = name.split('/');
  for (const [i, part] of parts.entries()) {
    if (!part || part === '.' || part === '..' || /^\.git$/i.test(part)
      || (path.sep === '\\' && /[:\\]/.test(part))) throw new Error('invalid-path');
    abs = path.join(abs, part);
    const st = io.lstatSync(abs);
    if (isLink(st) || !(i === parts.length - 1 ? st.isFile() : st.isDirectory())) {
      throw new Error('not-regular');
    }
  }
  return abs;
}

// Validate the PNG container without inflating media or evaluating application code.
// This detects a truncated file, a pointer in place of an image, and damaged chunks.
function verifyPng(file) {
  const data = fs.readFileSync(file);
  if (data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('png-signature');
  let image = false;
  for (let offset = 8; offset + 12 <= data.length;) {
    const length = data.readUInt32BE(offset);
    const end = offset + 8 + length;
    const type = data.toString('latin1', offset + 4, offset + 8);
    if (end + 4 > data.length || crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) {
      throw new Error('png-chunk');
    }
    if (offset === 8 && (type !== 'IHDR' || length !== 13 || !data.readUInt32BE(16) || !data.readUInt32BE(20))) {
      throw new Error('png-header');
    }
    if (type === 'IDAT' && length) image = true;
    if (type === 'IEND' && image && !length && end + 4 === data.length) return;
    offset = end + 4;
  }
  throw new Error('png-incomplete');
}

const assetRoot = 'web/assets/';
const stickerPacks = [
  ['pixel-stickers', 'pixel', 'reply'], ['anime-stickers', 'anime', 'reply'],
  ['scene-stickers', 'pixel', 'scene'], ['anime-scene-stickers', 'anime', 'scene'],
];

function addStickerFiles(read, files) {
  const png = name => typeof name === 'string' && /^[a-z0-9][a-z0-9_-]*\.png$/i.test(name);
  for (const [folder, style, kind] of stickerPacks) {
    const dir = assetRoot + folder + '/';
    const manifest = JSON.parse(read(dir + 'manifest.json'));
    const entries = manifest.stickers;
    if (!Array.isArray(entries) || !entries.length || manifest.count !== entries.length ||
        manifest.style !== style || (manifest.kind ?? 'reply') !== kind) throw new Error('pack-metadata');
    const indexed = new Set();
    if (kind === 'reply') {
      const bases = JSON.parse(read(dir + 'bases/index.json'));
      if (!Array.isArray(bases)) throw new Error('pack-index');
      for (const source of bases) {
        if (!png(source.file) || indexed.has(source.file.toLowerCase())) throw new Error('pack-base');
        indexed.add(source.file.toLowerCase());
        files.add(dir + 'bases/' + source.file);
      }
    }
    const names = new Set();
    for (const entry of entries) {
      if (!png(entry.file) || names.has(entry.file.toLowerCase()) || (entry.style ?? style) !== style) {
        throw new Error('pack-name');
      }
      names.add(entry.file.toLowerCase());
      files.add(dir + entry.file);
      if (kind === 'scene') {
        if (!entry.scene || !Array.isArray(entry.tags) || !entry.tags.length ||
            entry.tags.some(tag => typeof tag !== 'string' || !tag.trim())) throw new Error('pack-scene');
        continue;
      }
      const base = entry.base?.replace(/^bases\//, '');
      if (!png(base) || !entry.mood || !['full','head'].includes(entry.crop)) throw new Error('pack-reply');
      // The original pixel sprites live one level above the generated library.
      if (indexed.has(base.toLowerCase())) files.add(dir + 'bases/' + base);
      else if (style === 'pixel' && entry.base === base) files.add(assetRoot + base);
      else throw new Error('pack-base');
    }
  }
}

// Resolve local static dependencies only. No linking, module evaluation, shell
// execution or dependency installation. A local ignored file or a Windows
// case-insensitive match cannot stand in for the exact path in the index.
export function deliveryClosure(root, inputs, tracked = null) {
  if (typeof vm.SourceTextModule !== 'function') throw new Error('vm-required');
  const files = new Set(inputs);
  const resolve = file => {
    if (forbiddenPath(file) || (tracked && !tracked.has(file))) throw new Error('input-not-in-index');
    return regularFile(root, file);
  };
  const read = file => fs.readFileSync(resolve(file), 'utf8').replace(/^\uFEFF/, '');
  if (files.has(assetRoot + 'pixel-stickers/manifest.json')) addStickerFiles(read, files);
  for (const file of files) {
    const abs = resolve(file);
    if (file.endsWith('.png')) {
      verifyPng(abs);
    } else if (/\.(?:cmd|bat)$/i.test(file)) {
      // The versioned launchers change to the project root before invoking Node.
      const lines = read(file).split(/\r?\n/);
      for (const line of lines) {
        const command = /^\s*@?node(?:\.exe)?\s+(?:"([^"]+)"|(\S+))/i.exec(line);
        if (!command) continue;
        const entry = (command[1] || command[2]).replaceAll('\\', '/').replace(/^\.\//, '');
        if (!/\.[mc]?js$/i.test(entry)) throw new Error('launcher-command');
        files.add(entry);
      }
    } else if (/\.(?:mjs|js)$/.test(file)) {
      const identifier = pathToFileURL(abs).href;
      const mod = new vm.SourceTextModule(read(file), { identifier });
      for (const specifier of mod.dependencySpecifiers) {
        if (!specifier.startsWith('.')) continue;
        const target = fileURLToPath(new URL(specifier, identifier));
        files.add(path.relative(root, target).split(path.sep).join('/'));
      }
    }
  }
  return files;
}

// Runtime loaders and test runners also construct paths that are invisible to ESM.
const lifeFixtures = {
  arxiv: ['feed.xml'],
  'calendar-ics': ['basic.ics', 'malformed.ics'],
  github: ['issues.json', 'notifications.json', 'pulls.json', 'releases.json', 'repo.json'],
  'github-discover': ['search.json'],
  paper: ['arxiv.xml', 'openalex.json'],
  rss: ['feed.xml', 'malformed.xml'],
};
const lifeInputs = Object.entries(lifeFixtures).flatMap(([adapter, samples]) => {
  const base = 'services/social/life/adapters/' + adapter + '/';
  return [base + 'manifest.json', ...samples.map(name => base + 'fixtures/' + name)];
});
const playbooks = ['life', 'media', 'memory', 'messaging', 'owner', 'search', 'slang', 'voice', 'wait'];
const required = [
  'tools/whale-trial.mjs',
  'tools/whale-trial-profile.mjs',
  'tools/whale-trial-browser.mjs',
  'tools/whale-trial-owner.mjs',
  'tools/audit-cases.mjs', ...auditCases.map(name => 'tests/' + name),
  'RULES.md', 'personas/小鲸鱼.md', ...playbooks.map(name => 'personas/playbooks/' + name + '.md'),
  'features/daily-report/index.js', 'features/rich-cards/index.js', ...lifeInputs,
  'integrations/dsh/whale-workspace/package.json',
  'integrations/dsh/whale-workspace/cordis.patch.yml',
  'integrations/dsh/whale-workspace/lib/index.js',
  'integrations/dsh/whale-workspace/lib/client.js',
  'integrations/dsh/whale-workspace/lib/console-transport.js',
  'integrations/dsh/whale-workspace/lib/desktop-dialog.js',
  'integrations/dsh/whale-workspace/lib/workspace-dialog-model.js',
  'integrations/dsh/whale-workspace/lib/task-link.js',
  'runtime/kernel/pkm-index.js',
  'runtime/kernel/calendar-write.js',
  'runtime/kernel/mail-send.js',
  'runtime/kernel/onboarding.js',
  'runtime/kernel/proactive-brief.js',
  'runtime/kernel/doc-ingest.js',
  'runtime/kernel/image-ingest.js',
  'runtime/kernel/tts-lite.js',
  'channels/contract.js',
  'channels/feishu/index.js',
  'runtime/kernel/providers.js',
  'console/mobile.js',
  'web/mobile.html',
  'runtime/kernel/memory-sovereignty.js',
  'runtime/kernel/action-envelope.js',
  'runtime/kernel/skill-studio.js',
  'runtime/kernel/instance-lock.js',
  'runtime/kernel/growth-report.js',
  'runtime/kernel/radar-packs.js',
  'channels/notify/webhook.js',
  'runtime/kernel/self-heal.js',
  'runtime/kernel/updater.js',
  'services/social/life/adapters/calendar-caldav/manifest.json',
  'services/social/life/adapters/calendar-caldav/index.js',
  'integrations/dsh/mode-console/lib/index.js', 'integrations/dsh/mode-console/package.json', 'integrations/dsh/mode-console/cordis.patch.yml',
  'integrations/dsh/agent-presets/package.json', 'integrations/dsh/agent-presets/presets/qq-chat.patch.yml',
  'tests/fixtures/console-endpoints.golden.json', 'tests/fixtures/console-ui-contracts.json',
  'tests/fixtures/console-legacy-ids.json', 'tests/fixtures/console.before.html', 'tools/reach-allowlist.json',
  'docs/README.md', 'docs/FOLDER_MAP.md', 'docs/guides/TROUBLESHOOTING.md',
  'docs/guides/WHALE-WORKSPACE.md',
  'docs/guides/RELIABILITY.md', 'docs/guides/PRIVACY.md',
  'docs/guides/MANUAL_DEPLOY.md', 'docs/guides/AGENT_DEPLOY.md',
  'README.md', 'README.en.md', 'CHANGELOG.md',
  '.npmrc', 'config.schema.json', 'bin/reboot.cmd', 'web/deck.html', 'web/live.html',
  'web/assets/whale-theme-hero.png',
  'web/assets/whale-theme-ribbon.png',
  'web/assets/whale-theme-pendant.png',
  'web/assets/whale-theme-hourglass.png',
  'web/assets/whale-theme-whale.png',
  'web/assets/whale-theme-lantern.png',
  'tools/install-dsh.mjs', 'tools/shrink-gif.py', 'tools/ensure-tts.mjs', 'tools/ensure-breeze-tunnel.mjs',
  'mcp/qq-actions.js', 'mcp/life-safe.js', 'mcp/web-search.js', 'mcp/host.js',
  'integrations/dsh/presets/qq-chat/agent.cordis.yml', 'integrations/dsh/presets/qq-chat/preset.yml',
  'integrations/dsh/presets/qq-chat/qq-tool-restrict.mjs',
  ...stickerPacks.flatMap(([dir, , kind]) => [assetRoot + dir + '/manifest.json',
    ...(kind === 'reply' ? [assetRoot + dir + '/bases/index.json'] : [])]),
  '.gitignore', '.gitattributes', '.github/workflows/ci.yml', 'package.json', 'package-lock.json', 'config.example.json',
  'tools/privacy-rules.example.json', 'tools/privacy-scan.mjs', 'tools/release-files.mjs',
  'tools/release-check.mjs', 'tools/check-backup.mjs', 'tools/backup-review.mjs',
  'tools/request-restart.mjs', 'tests/release-safety.test.mjs',
  'bin/boot.cmd', 'runtime/kernel/supervisor.js', 'channels/dsh/managed-web-guard.js', 'runtime/persona/share-guard.js',
  'services/social/life/ports/notice-window.js',
  'console/standalone-llm-ctx.js',
  'console/standalone-app.js',
  'console/standalone-secrets.js',
  'console/routes-services.js',
  'tools/standalone-launcher.mjs',
  '.github/workflows/desktop-build.yml',
  'apps/desktop-tauri/Cargo.toml',
  'apps/desktop-tauri/build.rs',
  'apps/desktop-tauri/tauri.conf.json',
  'apps/desktop-tauri/capabilities/default.json',
  'apps/desktop-tauri/dist/index.html',
  'apps/desktop-tauri/icons/icon.png',
  'apps/desktop-tauri/icons/icon.ico',
  'apps/desktop-tauri/src/main.rs',
  'apps/desktop-tauri/src/bridge.rs',
  'apps/desktop-tauri/README.md',
  'apps/desktop-tauri/tauri.updater.conf.example.json',
  '.github/workflows/release-package.yml',
  'tools/gen-release-manifest.mjs',
  'docs/guides/RADAR-PACKS.md',
  'docs/guides/DISTRIBUTION-SIGNING.md',
];

// Include local Node entries actually referenced by npm, excluding commands run in sibling projects.
export function deliveryInputs(pkg) {
  const names = new Set(required);
  for (const script of Object.values(pkg.scripts)) {
    if (/^\s*cd\s/.test(script)) continue;
    for (const match of script.matchAll(/(?:^|\s)((?:[\w.-]+\/)+[\w.-]+\.(?:[mc]?js|ps1|cmd|bat))(?=\s|$)/g)) {
      names.add(match[1].replace(/^\.\//, ''));
    }
  }
  return names;
}

export function inspectRelease(root, pkg, spawn) {
  const run = args => {
    const records = gitRecords(root, args, spawn);
    if (!records) throw new Error('git-required');
    return records;
  };
  const tracked = new Set();
  const entries = run(['ls-files', '--stage', '-v']);
  for (const entry of entries) {
    // Reject merges, links, submodules, assume-unchanged and skip-worktree entries.
    const parts = /^H 100(?:644|755) [0-9a-f]+ 0\t(.+)$/s.exec(entry);
    if (!parts || tracked.has(parts[1])) throw new Error('unsupported-index');
    tracked.add(parts[1]);
  }
  const others = run(otherFiles);
  // Plain git diff can refresh the index stat cache even with --no-optional-locks.
  // Porcelain v1 reports index/worktree flags separately. Disable rename pairs so
  // each NUL-delimited record always contains one path, including embedded newlines.
  const status = run(['status', '--porcelain=v1', '--no-renames', '--untracked-files=no']);
  let unstaged = 0;
  for (const record of status) {
    if (!/^[ MADT][ MDT] .+$/s.test(record) || record.startsWith('  ')) throw new Error('unsupported-status');
    if (record[1] !== ' ') unstaged++;
  }
  return {
    fingerprint: createHash('sha256').update(entries.join('\0')).digest('hex'),
    tracked: tracked.size,
    paths: tracked,
    forbidden: [...tracked].filter(forbiddenPath).length,
    missing: [...deliveryInputs(pkg)].filter(file => !tracked.has(file)),
    untracked: others.filter(file => /^(?:\.github\/|(?:app|assets|bin|channels|console|features|integrations|mcp|personas|runtime|services|tests|tools|web)\/)|\.(?:[cm]?js|ps1|cmd|bat|ts|py)$/i.test(file)).length,
    unstaged,
  };
}
