import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort } from './free-port.js';

const dataDir = mkdtempSync(join(tmpdir(), 'orelha-quotes-'));
process.env.ORELHA_DATA_DIR = dataDir;
process.env.ORELHA_NO_ENRICH = '1';
process.env.ORELHA_NO_QUOTES = '1';

const { createApp } = await import('../server/app.js');
const { db, getSetting, setSetting } = await import('../server/db.js');
const { ownDailyQuote } = await import('../server/library/diary.js');
const {
  affectedPathsForOp, applyPendingToPath, classifyHttpResponse, createMemoryStore, createSyncEngine, patchDataWithConfirmed,
} = await import('../public/app/sync.js');

let server, base;

before(async () => {
  const port = await freePort();
  server = createApp({ port, publicPort: 8443, tailnetHost: '', allowedDevices: {} });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${port}/api`;
});

after(() => {
  server.close();
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function bookWithQuote(title, text = 'Trecho original.', page = 10) {
  const book = (await call('POST', '/books', { title, authors: 'Autora' })).json;
  const quote = (await call('POST', `/books/${book.id}/quotes`, { text, page })).json;
  return { book, quote };
}

test('PATCH /api/quotes/:id preserva o que não veio, limpa a página com null e valida', async () => {
  const { quote } = await bookWithQuote('Editar trecho');
  const path = `/quotes/${quote.id}`;

  const onlyText = await call('PATCH', path, { text: '  Trecho corrigido.  ' });
  assert.equal(onlyText.json.text, 'Trecho corrigido.');
  assert.equal(onlyText.json.page, 10);
  assert.equal((await call('PATCH', path, { page: null })).json.page, null);
  assert.equal((await call('PATCH', path, { page: 22 })).json.text, 'Trecho corrigido.');

  assert.equal((await call('PATCH', path, { text: '   ' })).status, 400);
  assert.equal((await call('PATCH', path, { page: -1 })).status, 400);
  assert.equal((await call('PATCH', '/quotes/999999', { text: 'x' })).status, 404);
  const saved = (await call('GET', '/quotes')).json.find((q) => q.id === quote.id);
  assert.deepEqual([saved.text, saved.page], ['Trecho corrigido.', 22]);
});

test('PATCH de trecho é idempotente por op_id e recusa edição sobre versão antiga', async () => {
  const { quote } = await bookWithQuote('Conflito de trecho');
  const path = `/quotes/${quote.id}`;
  const expected = { text: quote.text, page: quote.page };

  const first = await call('PATCH', path, { text: 'Versão A', op_id: 'q-a', expected });
  assert.equal(first.status, 200);
  const replay = await call('PATCH', path, { text: 'Versão A', op_id: 'q-a', expected });
  assert.deepEqual(replay.json, first.json);

  const conflict = await call('PATCH', path, { text: 'Versão B', op_id: 'q-b', expected });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.code, 'conflict');
  assert.equal(conflict.json.current.text, 'Versão A');
});

test('edições de trecho offline aparecem na hora e sincronizam em sequência', async () => {
  const { book, quote } = await bookWithQuote('Trecho offline');
  const bookPath = `/books/${book.id}`;
  const page = (await call('GET', bookPath)).json;
  const quotes = (await call('GET', '/quotes')).json;
  const homeData = { quote: { quote_id: quote.id, text: quote.text, page: quote.page, book } };

  let online = false;
  let dropResponse = true;
  const engine = createSyncEngine({
    store: createMemoryStore(),
    transport: async ({ method, path, body }) => {
      if (!online) throw new Error('offline');
      const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json();
      if (dropResponse) { dropResponse = false; throw new Error('resposta perdida'); }
      return classifyHttpResponse(res, data);
    },
  });
  await engine.init();
  const edit = (from, to) => engine.enqueue({
    kind: 'update_quote', book, targetId: quote.id, payload: to, expected: from, waitMs: 0,
  });
  await edit({ text: quote.text, page: 10 }, { text: 'Primeira', page: 11 });
  await edit({ text: 'Primeira', page: 11 }, { text: 'Segunda', page: null });
  await engine.flush();

  const { items } = engine.getState();
  assert.equal(items.length, 2);
  assert.equal(applyPendingToPath(bookPath, page, items).quotes[0].text, 'Segunda');
  const listed = applyPendingToPath('/quotes', quotes, items).find((q) => q.id === quote.id);
  assert.deepEqual([listed.text, listed.page, listed.book.id], ['Segunda', null, book.id]);
  assert.equal(applyPendingToPath('/home', homeData, items).quote.text, 'Segunda');
  assert.ok(affectedPathsForOp(items[0]).includes('/home'));

  const confirmed = patchDataWithConfirmed('/quotes', quotes, items[0], { ...quote, text: 'Primeira', page: 11 });
  assert.equal(confirmed.find((q) => q.id === quote.id).book.id, book.id);

  online = true;
  await engine.flush();
  await engine.flush();
  assert.equal(engine.getState().pendingCount, 0);
  const saved = (await call('GET', '/quotes')).json.find((q) => q.id === quote.id);
  assert.deepEqual([saved.text, saved.page], ['Segunda', null]);
});

test('apagar offline o trecho em destaque tira ele da tela inicial', () => {
  const op = { kind: 'delete_quote', book_id: 'b', target_id: 7, payload: {} };
  assert.equal(applyPendingToPath('/home', { quote: { quote_id: 7, text: 'x' } }, [op]).quote, null);
  const other = { quote: { text: 'Do Wikiquote', source: {} } };
  assert.equal(applyPendingToPath('/home', other, [op]), other);
});

test('tela inicial usa o caderno só quando escolhido e faz rodízio diário', async () => {
  db.exec('DELETE FROM quotes');
  for (const n of [1, 2, 3]) await bookWithQuote(`Rodízio ${n}`, `Trecho ${n}.`);
  assert.equal((await call('GET', '/profile')).json.home_quote, 'wikiquote');
  assert.equal((await call('GET', '/home')).json.quote, null);
  assert.equal((await call('PUT', '/settings', { home_quote: 'outro' })).status, 400);

  await call('PUT', '/settings', { home_quote: 'own' });
  const { quote } = (await call('GET', '/home')).json;
  assert.ok(quote.quote_id && quote.text && quote.book.title);

  const total = (await call('GET', '/quotes')).json.length;
  assert.equal(total, 3);
  const ids = Array.from({ length: total }, (_, i) => ownDailyQuote(`2026-12-${String(i + 1).padStart(2, '0')}`).quote_id);
  assert.equal(new Set(ids).size, total);
});

test('backup JSON leva os ajustes e a restauração não sobrescreve escolhas locais', async () => {
  await call('PUT', '/settings', { name: 'Leitora', goal: 24, minutes_per_page: 1.5, daily_minutes: 45, home_quote: 'own' });
  const backup = (await call('GET', '/export.json')).json;
  assert.deepEqual(backup.settings, { name: 'Leitora', goal: '24', minutes_per_page: '1.5', daily_minutes: '45', home_quote: 'own' });

  const restore = (data) => fetch(`${base}/import`, { method: 'POST', body: JSON.stringify(data) }).then((r) => r.status);
  db.exec('DELETE FROM settings');
  setSetting('name', 'Nome local');
  assert.equal(await restore({ ...backup, settings: { ...backup.settings, daily_minutes: 9999 } }), 200);
  const profile = (await call('GET', '/profile')).json;
  assert.equal(profile.name, 'Nome local');
  assert.equal(profile.goal.target, 24);
  assert.deepEqual(profile.reading_pace, { minutes_per_page: 1.5, daily_minutes: 30 });
  assert.equal(profile.home_quote, 'own');

  // Backup antigo, sem `settings`, continua válido.
  const { settings: _settings, ...old } = backup;
  assert.equal(await restore(old), 200);

  // Meta de demonstração não vai para o backup nem impede a restauração da meta real.
  setSetting('goal', 18);
  setSetting('goal_is_demo', 1);
  assert.equal((await call('GET', '/export.json')).json.settings.goal, undefined);
  await restore(backup);
  assert.equal(getSetting('goal'), '24');
  assert.equal(getSetting('goal_is_demo'), null);
});
