import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Num processo à parte: em scripts como o npm run demo, só a espera mantém o Node vivo.
test('a espera entre tentativas não deixa um script encerrar no meio', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orelha-fetch-'));
  const code = `
    let calls = 0;
    globalThis.fetch = async () => (++calls === 1 ? new Response('', { status: 503 }) : Response.json({ ok: true }));
    const { fetchJson } = await import(${JSON.stringify(new URL('../server/fetch-json.js', import.meta.url).href)});
    console.log(JSON.stringify(await fetchJson('https://exemplo.test/a', 1000)));`;
  try {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, ORELHA_DATA_DIR: dir }, encoding: 'utf8', timeout: 20_000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), '{"ok":true}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
