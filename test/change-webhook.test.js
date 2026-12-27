import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApiCaller } from './api-caller.js';
import { freePort } from './free-port.js';

const dataDir = mkdtempSync(join(tmpdir(), 'orelha-webhook-'));
process.env.ORELHA_DATA_DIR = dataDir;
process.env.ORELHA_NO_ENRICH = '1';
process.env.ORELHA_NO_QUOTES = '1';

const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db.js');

const received = [];
let receiver, server, call;

before(async () => {
  receiver = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push({ method: req.method, header: req.headers['x-teste'], body: JSON.parse(body) });
    res.writeHead(500).end();
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const port = await freePort();
  server = createApp({
    port,
    allowedDevices: {},
    changeWebhook: {
      url: `http://127.0.0.1:${receiver.address().port}/`,
      headers: { 'X-Teste': '1' },
      body: { source_id: 'orelha' },
    },
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  call = createApiCaller(`http://127.0.0.1:${port}/api`);
});

after(() => {
  server.close();
  receiver.close();
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test('leitura e gravação recusada não avisam', async () => {
  assert.equal((await call('GET', '/profile')).status, 200);
  assert.equal((await call('DELETE', '/logs/999')).status, 404);
  await sleep(600);
  assert.equal(received.length, 0);
});

test('gravações seguidas geram um aviso, e a falha de quem recebe não afeta a resposta', async () => {
  const results = await Promise.all([20, 30].map((goal) => call('PUT', '/settings', { goal })));
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  await sleep(600);
  assert.deepEqual(received, [{ method: 'POST', header: '1', body: { source_id: 'orelha' } }]);
});
