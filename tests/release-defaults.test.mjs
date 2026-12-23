import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');

test('release metadata and documented sticker defaults match the candidate', () => {
  const { version } = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  for (const file of ['README.md', 'README.en.md']) {
    assert.ok(read(file).includes('**v' + version + '**'));
    const badgeVersion = version.replace(/-/g, '--');
    assert.ok(read(file).includes('badge/version-' + badgeVersion + '-'));
  }
  assert.ok(read('CHANGELOG.md').includes('## ' + version + '\n') ||
    read('CHANGELOG.md').includes('## ' + version + '\r\n'));
  const config = JSON.parse(read('config.example.json')).simulation;
  for (const feature of ['pixelSticker', 'sceneSticker']) {
    assert.equal(config[feature].enabled, false);
    assert.equal(config[feature].style, 'pixel');
  }
});
