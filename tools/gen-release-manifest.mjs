#!/usr/bin/env node
// Pure Node CLI & library for generating Tauri 2 updater manifest (latest.json)
// and standard checksum file (SHA256SUMS.txt). Zero external dependencies.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_REPO = 'Frostyume/xiaojingyu';
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VERSION_RE = /^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const ASSET_NAME_RE = /^[A-Za-z0-9._-]+$/;

export function computeSha256Hex(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toLowerCase();
}

export function normalizeVersion(raw) {
  const text = String(raw ?? '').trim();
  if (!VERSION_RE.test(text)) {
    throw new Error(`Invalid --version value: "${text}"`);
  }
  return text.startsWith('v') ? text.slice(1) : text;
}

export function normalizeRepo(raw = DEFAULT_REPO) {
  const text = String(raw ?? DEFAULT_REPO).trim();
  if (!REPO_RE.test(text)) {
    throw new Error(`Invalid --repo value: "${text}"`);
  }
  return text;
}

export function normalizeAssetName(raw, fallbackFile) {
  const candidate = String(raw ?? '').trim() || path.basename(fallbackFile);
  if (!ASSET_NAME_RE.test(candidate) || candidate.includes('..')) {
    throw new Error(`Invalid --asset-name value: "${candidate}"`);
  }
  return candidate;
}

export function buildReleaseManifest({
  version,
  repo = DEFAULT_REPO,
  assetName,
  sha256,
  signature = '',
  notes = '',
  pubDate = new Date().toISOString(),
  platform = 'windows-x86_64',
}) {
  const ver = normalizeVersion(version);
  const slug = normalizeRepo(repo);
  const safeAsset = normalizeAssetName(assetName, assetName || '');
  const hex = String(sha256 ?? '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hex)) {
    throw new Error('Invalid sha256 digest');
  }
  const tag = `v${ver}`;
  return {
    version: ver,
    notes: String(notes ?? ''),
    pub_date: String(pubDate),
    platforms: {
      [platform]: {
        signature: String(signature ?? '').trim(),
        url: `https://github.com/${slug}/releases/download/${tag}/${safeAsset}`,
        sha256: hex,
      },
    },
  };
}

export function formatSha256Sums(entries = []) {
  return entries
    .map(({ sha256, filename }) => {
      const hex = String(sha256 ?? '').trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(hex)) {
        throw new Error('Invalid sha256 digest in SHA256SUMS entry');
      }
      const name = path.basename(String(filename ?? '').trim());
      if (!name || !ASSET_NAME_RE.test(name)) {
        throw new Error(`Invalid filename in SHA256SUMS entry: "${filename}"`);
      }
      return `${hex}  ${name}`;
    })
    .join('\n') + '\n';
}

export function generateReleaseManifest({
  installer,
  version,
  repo = DEFAULT_REPO,
  outDir,
  sig,
  notes = '',
  assetName,
  pubDate,
}) {
  if (!installer) throw new Error('Missing required --installer <path>');
  if (!outDir) throw new Error('Missing required --out-dir <dir>');
  const installerAbs = path.resolve(installer);
  if (!fs.existsSync(installerAbs) || !fs.statSync(installerAbs).isFile()) {
    throw new Error(`Installer file not found: ${installerAbs}`);
  }

  let signature = '';
  if (sig) {
    const sigAbs = path.resolve(sig);
    if (!fs.existsSync(sigAbs) || !fs.statSync(sigAbs).isFile()) {
      throw new Error(`Signature file not found: ${sigAbs}`);
    }
    signature = fs.readFileSync(sigAbs, 'utf8').trim();
  }

  const resolvedAssetName = normalizeAssetName(assetName, installerAbs);
  const sha256 = computeSha256Hex(installerAbs);
  const manifest = buildReleaseManifest({
    version,
    repo,
    assetName: resolvedAssetName,
    sha256,
    signature,
    notes,
    ...(pubDate ? { pubDate } : {}),
  });
  const sums = formatSha256Sums([{ sha256, filename: resolvedAssetName }]);

  const outAbs = path.resolve(outDir);
  fs.mkdirSync(outAbs, { recursive: true });
  const manifestPath = path.join(outAbs, 'latest.json');
  const sumsPath = path.join(outAbs, 'SHA256SUMS.txt');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  fs.writeFileSync(sumsPath, sums, 'utf8');

  return {
    manifestPath,
    sumsPath,
    manifest,
    sha256,
    assetName: resolvedAssetName,
  };
}

export function parseArgs(argv = []) {
  const opts = { repo: DEFAULT_REPO, notes: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const eq = arg.indexOf('=');
    let key;
    let val;
    if (eq !== -1) {
      key = arg.slice(2, eq);
      val = arg.slice(eq + 1);
    } else {
      key = arg.slice(2);
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for --${key}`);
      }
      val = argv[++i];
    }
    switch (key) {
      case 'installer': opts.installer = val; break;
      case 'version': opts.version = val; break;
      case 'repo': opts.repo = val; break;
      case 'out-dir': opts.outDir = val; break;
      case 'sig': opts.sig = val; break;
      case 'notes': opts.notes = val; break;
      case 'asset-name': opts.assetName = val; break;
      case 'pub-date': opts.pubDate = val; break;
      default: throw new Error(`Unknown option: --${key}`);
    }
  }
  return opts;
}

function printUsage() {
  console.log([
    'Usage:',
    '  node tools/gen-release-manifest.mjs --installer <path> --version <ver> --out-dir <dir> [options]',
    '',
    'Options:',
    `  --repo <owner/name>   GitHub repository slug (default: ${DEFAULT_REPO})`,
    '  --sig <path>          Optional Tauri .sig signature file path',
    '  --notes <text>        Optional release notes summary',
    '  --asset-name <name>   Optional download asset filename (ASCII-safe)',
    '  --pub-date <iso>      Optional ISO 8601 publication timestamp',
  ].join('\n'));
}

const isCli = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isCli) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      process.exit(0);
    }
    const result = generateReleaseManifest(opts);
    console.log(`[gen-release-manifest] latest.json -> ${result.manifestPath}`);
    console.log(`[gen-release-manifest] SHA256SUMS.txt -> ${result.sumsPath}`);
    console.log(`[gen-release-manifest] ${result.sha256}  ${result.assetName}`);
  } catch (err) {
    console.error(`[gen-release-manifest] ${err?.message ?? err}`);
    process.exit(1);
  }
}
