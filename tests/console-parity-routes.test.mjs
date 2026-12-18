import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './bridge-harness.mjs';

function req(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: {
        ...headers,
        ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
      },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, json: data ? JSON.parse(data) : null }));
    });
    request.on('error', reject);
    if (payload !== undefined) request.write(payload);
    request.end();
  });
}

test('public console exposes pending stickers, esports broadcasts, dead outbox and person dossiers', async (t) => {
  const h = await bridgeHarness({
    config: {
      simulation: { socialMemory: { enabled: true }, esportsFeed: { enabled: true } },
    },
    files: {
      'state/pending-stickers.json': [
        { key: 'group:456', file: 'secret.png', remark: '猫猫', attempts: 2, lastProblem: 'timeout', at: 1000 },
      ],
    },
  });
  const server = h.startConsoleServer();
  await new Promise((resolve, reject) => {
    if (server.listening) return resolve();
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  });
  const port = server.address().port;
  const headers = { 'x-console-token': String(h.cfg.consoleToken) };

  const stickers = await req(port, '/api/stickers/pending', { headers });
  assert.equal(stickers.status, 200);
  assert.equal(stickers.json.ok, true);
  assert.equal(stickers.json.count, 1);
  assert.equal(stickers.json.items[0].remark, '猫猫');
  assert.equal(Object.hasOwn(stickers.json.items[0], 'file'), false, 'local file path stays server-side');

  const esports = await req(port, '/api/esports/broadcasts?limit=5', { headers });
  assert.equal(esports.status, 200);
  assert.equal(esports.json.ok, true);
  assert.equal(typeof esports.json.enabled, 'boolean');
  assert.ok(Array.isArray(esports.json.entries));

  const outbox = h.getOutbox();
  if (outbox) {
    const db = h.getTestDatabase();
    db.run(
      'INSERT INTO outbox (key, kind, payload_json, dedupe_key, state, attempts, next_attempt_at, created_at, updated_at, last_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      'group:456', 'text', JSON.stringify({ text: 'hello https://example.com/a?token=secret' }),
      'dead-test-1', 'dead', 3, 0, 1000, 2000, 'network error'
    );
  }
  const dead = await req(port, '/api/outbox/dead?limit=10', { headers });
  assert.equal(dead.status, 200);
  assert.equal(dead.json.ok, true);
  assert.ok(Array.isArray(dead.json.entries));
  if (outbox) {
    assert.equal(dead.json.count, 1);
    assert.equal(dead.json.entries[0].preview, 'hello https://example.com/a');
    assert.equal(dead.json.entries[0].target, 'group:456');
  }

  const sm = h.getSocialMemory();
  assert.ok(sm, 'socialMemory should initialize when enabled');
  await req(port, '/api/relationships/set', {
    method: 'POST', headers,
    body: { key: 'group:456', userId: '999', note: '小美', reason: 'fixture' },
  });
  const person = sm.graph.ensurePerson({ accountId: '999', displayName: '小美', key: 'group:456', at: 5000 }).person;
  const listRes = await req(port, '/api/simulation/person-dossiers?key=group:456', { headers });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.ok, true);
  assert.ok(listRes.json.people.some((p) => p.personId === person.id));

  const saveRes = await req(port, '/api/simulation/person-dossier', {
    method: 'POST', headers,
    body: { key: 'group:456', personId: person.id, impression: { summary: '喜欢画画', visibility: 'group' }, ownerNote: '仅主人可见' },
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.json.ok, true);

  const getRes = await req(port, `/api/simulation/person-dossier?key=group:456&personId=${encodeURIComponent(person.id)}`, { headers });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.json.dossier.impression.summary, '喜欢画画');
  assert.equal(getRes.json.dossier.ownerNote, '仅主人可见');

  const badAgentPost = await req(port, '/api/simulation/person-dossier', {
    method: 'POST', headers: { ...headers, 'x-agent-token': 'bad' },
    body: { key: 'group:456', personId: person.id, impression: { summary: 'nope' } },
  });
  assert.equal(badAgentPost.status, 403);
});
