import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiCaller } from './api-caller.js';
import { freePort } from './free-port.js';

const dataDir = mkdtempSync(join(tmpdir(), 'orelha-test-'));
process.env.ORELHA_DATA_DIR = dataDir;
process.env.ORELHA_NO_ENRICH = '1'; // testes não falam com a Open Library
process.env.ORELHA_NO_QUOTES = '1';

const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db.js');
const { parseCsv, normalizeDate, safeTimestamp, importOrelhaJson, enrichImported } = await import('../server/importers.js');
const { upsertFromOl, nextBookTimestamp } = await import('../server/library.js');

const MAC = '100.64.0.10';
const IPHONE_V6 = 'fd7a:115c:a1e0::10';
const OTHER_DEVICE = '100.64.0.99';
const HOST = 'mac.example.ts.net';

let server, base, port, call;

before(async () => {
  // A porta precisa ser conhecida antes, porque entra na lista de hosts permitidos.
  port = await freePort();
  server = createApp({
    port,
    publicPort: 8443,
    tailnetHost: HOST,
    allowedDevices: { macbook: [MAC], iphone: [IPHONE_V6] },
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${port}`;
  call = createApiCaller(`${base}/api`);
});

after(() => {
  server.close();
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const newBook = async (title = 'Livro', extra = {}) =>
  (await call('POST', '/books', { title, authors: 'Fulana de Tal', pages: 300, ...extra })).json;

const dayAgo = (days) => {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date.toLocaleDateString('en-CA');
};

const addDays = (iso, delta) => new Date(Date.parse(iso) + delta * 86_400_000).toISOString().slice(0, 10);

// fetch não deixa trocar o header Host, então usamos http cru.
async function rawGet(path, headers) {
  const { request } = await import('node:http');
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

test('aceita o Mac e o iPhone (IPv6) vindos da tailnet', async () => {
  const health = await call('GET', '/health', undefined, { 'X-Forwarded-For': MAC });
  assert.equal(health.status, 200);
  assert.equal(health.json.pid, process.pid);
  assert.equal((await call('GET', '/health', undefined, { 'X-Forwarded-For': IPHONE_V6 })).status, 200);
});

test('recusa outro aparelho da tailnet', async () => {
  assert.equal((await call('GET', '/health', undefined, { 'X-Forwarded-For': OTHER_DEVICE })).status, 403);
});

test('um X-Forwarded-For forjado não engana: só vale o último IP', async () => {
  const spoofed = `${MAC}, ${OTHER_DEVICE}`;
  assert.equal((await call('GET', '/health', undefined, { 'X-Forwarded-For': spoofed })).status, 403);
});

test('recusa Host desconhecido (DNS rebinding) e aceita o da tailnet', async () => {
  assert.equal(await rawGet('/api/health', { Host: 'evil.example.com' }), 403);
  assert.equal(await rawGet('/api/health', { Host: `${HOST}:8443`, 'X-Forwarded-For': MAC }), 200);
});

test('recusa escrita vinda de outra origem', async () => {
  const res = await call('POST', '/books', { title: 'x' }, { Origin: 'https://evil.example.com' });
  assert.equal(res.status, 403);
  const ok = await call('POST', '/books', { title: 'x' }, { Origin: `https://${HOST}:8443` });
  assert.equal(ok.status, 200);
});

test('não sai da pasta pública nem da pasta de capas', async () => {
  const host = { Host: `127.0.0.1:${port}` };
  assert.equal(await rawGet('/..%2f..%2fconfig.json', host), 404);
  assert.equal(await rawGet('/covers/file/..%2f..%2forelha.sqlite', host), 404);
  assert.equal(await rawGet('/covers/id/abc', host), 404);
});

test('registrar leitura põe no diário e marca como lido', async () => {
  const book = await newBook('Diário 1');
  await call('PUT', `/books/${book.id}/shelf`, { status: 'reading', started_on: '2026-03-01' });
  const log = await call('POST', `/books/${book.id}/logs`, { rating: 7, finished_on: '2026-03-05', review: ' bom ', liked: true });
  assert.equal(log.status, 200);
  assert.equal(log.json.review, 'bom');

  const page = (await call('GET', `/books/${book.id}`)).json;
  assert.equal(page.book.status, 'read');
  assert.equal(page.book.liked, true);
  assert.equal(page.book.rating, 7);
  assert.ok(page.logs[0].started_on, 'herda a data em que começou a ler');

  const diary = (await call('GET', '/diary?year=2026')).json;
  assert.ok(diary.entries.some((e) => e.book.id === book.id));
});

test('apagar o último registro tira o livro de Lidos; com outro registro, não', async () => {
  const book = await newBook('Diário 2');
  const a = (await call('POST', `/books/${book.id}/logs`, { finished_on: '2026-01-01' })).json;
  const b = (await call('POST', `/books/${book.id}/logs`, { finished_on: '2026-02-01', reread: true })).json;
  await call('DELETE', `/logs/${a.id}`);
  assert.equal((await call('GET', `/books/${book.id}`)).json.book.status, 'read');
  await call('DELETE', `/logs/${b.id}`);
  assert.equal((await call('GET', `/books/${book.id}`)).json.book.status, null);
});

test('valida nota, datas e intervalo', async () => {
  const book = await newBook('Validação');
  assert.equal((await call('POST', `/books/${book.id}/logs`, { rating: 11 })).status, 400);
  assert.equal((await call('POST', `/books/${book.id}/logs`, { rating: 2.5 })).status, 400);
  assert.equal((await call('POST', `/books/${book.id}/logs`, { finished_on: 'ontem' })).status, 400);
  assert.equal((await call('POST', `/books/${book.id}/logs`, { started_on: '2026-02-02', finished_on: '2026-02-01' })).status, 400);
  assert.equal((await call('POST', `/books/inexistente/logs`, {})).status, 404);
});

test('progresso não passa do total de páginas e põe o livro em Lendo', async () => {
  const book = await newBook('Progresso');
  assert.equal((await call('POST', `/books/${book.id}/progress`, { page: 301 })).status, 400);
  const ok = await call('POST', `/books/${book.id}/progress`, { page: 120, on_day: '2026-04-01' });
  assert.equal(ok.json.status, 'reading');
  assert.equal(ok.json.current_page, 120);
});

test('calendário inclui mês só com progresso e preserva todas as conclusões no mesmo dia', async () => {
  const a = await newBook('Calendário A', { isbn: '9788535914849' });
  const b = await newBook('Calendário B');
  const calendar = (month) => call('GET', `/diary/calendar?month=${month}`);
  for (const month of ['', '2024-2', '2024-00', '2024-13', '0000-01']) {
    assert.equal((await calendar(month)).status, 400);
  }
  assert.equal((await call('GET', '/diary/calendar')).status, 400);
  await call('POST', `/books/${a.id}/progress`, { page: 10, on_day: '2024-01-31' });
  await call('POST', `/books/${a.id}/progress`, { page: 40, on_day: '2024-02-01' });
  await call('POST', `/books/${a.id}/progress`, { page: 35, on_day: '2024-02-01' });
  await call('POST', `/books/${b.id}/progress`, { page: 30, on_day: '2024-02-01' });
  await call('POST', `/books/${b.id}/progress`, { page: 70, on_day: '2024-02-29' });
  await call('POST', `/books/${b.id}/progress`, { page: 80, on_day: '2024-03-01' });
  const febBefore = (await calendar('2024-02')).json;
  assert.equal(febBefore.month, '2024-02');
  assert.deepEqual(febBefore.finishes, []);
  assert.deepEqual(febBefore.progress_days, ['2024-02-01', '2024-02-29']);
  assert.deepEqual(
    febBefore.progress.map(({ book, on_day, page, from_page, pages_read }) => [book.id, on_day, page, from_page, pages_read]),
    [
      [a.id, '2024-02-01', 35, 10, 25],
      [b.id, '2024-02-01', 30, null, null],
      [b.id, '2024-02-29', 70, 30, 40],
    ],
  );

  await call('POST', `/books/${a.id}/logs`, { finished_on: '2024-02-29' });
  await call('POST', `/books/${b.id}/logs`, { finished_on: '2024-02-29' });
  await call('POST', `/books/${b.id}/logs`, { finished_on: '2024-03-01', reread: true });
  await call('POST', `/books/${b.id}/logs`, { rating: 6 });
  const month = (await calendar('2024-02')).json;
  assert.deepEqual(month.finishes.map(({ book, finished_on }) => [book.id, book.cover, finished_on]), [
    [a.id, '/covers/isbn/9788535914849', '2024-02-29'],
    [b.id, null, '2024-02-29'],
  ]);
  // O progresso de B em 2024-02-29 e 2024-03-01 fica oculto nos dias em que B foi finalizado.
  assert.deepEqual(month.progress_days, ['2024-02-01']);
  assert.deepEqual(month.progress.map(({ book, on_day, page }) => [book.id, on_day, page]), [
    [a.id, '2024-02-01', 35],
    [b.id, '2024-02-01', 30],
  ]);
  const march = (await calendar('2024-03')).json;
  assert.deepEqual(march.progress_days, []);
  assert.deepEqual(march.progress, []);
  const diary2024 = (await call('GET', '/diary?year=2024')).json;
  assert.equal(diary2024.entries.filter((e) => e.entry_type !== 'progress').length, 3);
  assert.deepEqual(
    diary2024.entries.filter((e) => e.entry_type === 'progress').map(({ book, on_day, page, pages_read }) => [book.id, on_day, page, pages_read]),
    [
      [b.id, '2024-02-01', 30, null],
      [a.id, '2024-02-01', 35, 25],
      [a.id, '2024-01-31', 10, null],
    ],
  );
});

test('diário agrupa progresso por dia, soma sessões cronometradas e zera referência após conclusão', async () => {
  const book = await newBook('Diário Progresso Detalhado', { pages: 320 });
  // Ano exclusivo de progresso (sem nenhuma conclusão) precisa aparecer em diary.years.
  await call('POST', `/books/${book.id}/progress`, { page: 15, on_day: '2022-12-30' });
  await call('POST', `/books/${book.id}/progress`, { page: 25, on_day: '2023-07-01', start_page: 0, duration_seconds: 900 });
  await call('POST', `/books/${book.id}/progress`, { page: 50, on_day: '2023-07-01', start_page: 25, duration_seconds: 1200 });
  await call('POST', `/books/${book.id}/progress`, { page: 80, on_day: '2023-07-02' });
  await call('POST', `/books/${book.id}/progress`, { page: 320, on_day: '2023-07-05' });
  await call('POST', `/books/${book.id}/logs`, { finished_on: '2023-07-05', rating: 8 });
  // Releitura após conclusão: referência zera (não compara pág. 20 com 320).
  await call('POST', `/books/${book.id}/progress`, { page: 20, on_day: '2023-07-10' });
  await call('POST', `/books/${book.id}/progress`, { page: 45, on_day: '2023-07-11' });

  const diaryAll = (await call('GET', '/diary')).json;
  assert.ok(diaryAll.years.includes(2022));
  assert.ok(diaryAll.years.includes(2023));

  const diary2022 = (await call('GET', '/diary?year=2022')).json;
  const only2022 = diary2022.entries.filter((e) => e.book.id === book.id);
  assert.equal(only2022.length, 1);
  assert.equal(only2022[0].entry_type, 'progress');
  assert.equal(only2022[0].page, 15);

  const diary2023 = (await call('GET', '/diary?year=2023')).json;
  const mine = diary2023.entries.filter((e) => e.book.id === book.id);
  assert.deepEqual(
    mine.map((e) => (e.entry_type === 'progress'
      ? ['progress', e.on_day, e.page, e.from_page, e.pages_read, e.duration_seconds]
      : ['finish', e.finished_on, e.rating])),
    [
      ['progress', '2023-07-11', 45, 20, 25, null],
      ['progress', '2023-07-10', 20, null, null, null],
      ['finish', '2023-07-05', 8],
      ['progress', '2023-07-02', 80, 50, 30, null],
      ['progress', '2023-07-01', 50, 15, 35, 2100],
    ],
  );

  // Estatísticas de livros lidos no ano não somam anotações de progresso.
  const yearStats2022 = (await call('GET', '/stats?year=2022')).json;
  assert.equal(yearStats2022.books, 0);
  const yearStats2023 = (await call('GET', '/stats?year=2023')).json;
  assert.equal(yearStats2023.books, 1);

  // Mover ou apagar a conclusão de 2023-07-05 revela o progresso daquele dia e marca has_hidden_progress antes.
  const logRow = diary2023.entries.find((e) => e.book.id === book.id && e.entry_type !== 'progress');
  assert.equal(logRow.has_hidden_progress, true);
  await call('PATCH', `/logs/${logRow.id}`, { finished_on: '2023-07-02' });
  const afterMove = (await call('GET', '/diary?year=2023')).json.entries.filter((e) => e.book.id === book.id);
  assert.ok(afterMove.some((e) => e.entry_type === 'progress' && e.on_day === '2023-07-05' && e.page === 320));
  assert.equal(afterMove.some((e) => e.entry_type === 'progress' && e.on_day === '2023-07-02'), false);
  await call('DELETE', `/logs/${logRow.id}`);
  const afterDelete = (await call('GET', '/diary?year=2023')).json.entries.filter((e) => e.book.id === book.id);
  assert.ok(afterDelete.some((e) => e.entry_type === 'progress' && e.on_day === '2023-07-02' && e.page === 80));
});

test('diário reinicia referência de avanço em conclusão sem data, abandono seguido de quero ler e releitura no mesmo dia', async () => {
  // 1) Conclusão sem data zera referência da releitura seguinte.
  const bUndated = await newBook('Sem Data Boundary', { pages: 300 });
  await call('POST', `/books/${bUndated.id}/progress`, { page: 50, on_day: '2021-03-01' });
  await call('POST', `/books/${bUndated.id}/logs`, { rating: 8 });
  await call('POST', `/books/${bUndated.id}/progress`, { page: 80, on_day: '2021-03-10' });
  const uEntries = (await call('GET', '/diary?year=2021')).json.entries.filter((e) => e.book.id === bUndated.id);
  const uDay10 = uEntries.find((e) => e.on_day === '2021-03-10');
  assert.equal(uDay10.page, 80);
  assert.equal(uDay10.from_page, null);
  assert.equal(uDay10.pages_read, null);

  // 2) Abandono -> Quero ler -> recomeço zera referência (sem avanço falso +30).
  const bReset = await newBook('Reset via Want', { pages: 300 });
  await call('POST', `/books/${bReset.id}/progress`, { page: 50, on_day: '2021-04-01' });
  await call('PUT', `/books/${bReset.id}/shelf`, { status: 'dropped', on_day: '2021-04-03' });
  await call('PUT', `/books/${bReset.id}/shelf`, { status: 'want' });
  await call('POST', `/books/${bReset.id}/progress`, { page: 80, on_day: '2021-04-10' });
  const rDay10 = (await call('GET', '/diary?year=2021')).json.entries.find((e) => e.book.id === bReset.id && e.on_day === '2021-04-10');
  assert.equal(rDay10.page, 80);
  assert.equal(rDay10.from_page, null);
  assert.equal(rDay10.pages_read, null);

  // 3) Abandono -> Quero ler -> sessão cronometrada de 0 a 30 conta +30 em vez de comparar com 200.
  const bTimed = await newBook('Reset Timed', { pages: 300 });
  await call('POST', `/books/${bTimed.id}/progress`, { page: 200, on_day: '2021-05-01' });
  await call('PUT', `/books/${bTimed.id}/shelf`, { status: 'dropped', on_day: '2021-05-02' });
  await call('PUT', `/books/${bTimed.id}/shelf`, { status: 'want' });
  await call('POST', `/books/${bTimed.id}/progress`, { page: 30, on_day: '2021-05-10', start_page: 0, duration_seconds: 1200 });
  const tDay10 = (await call('GET', '/diary?year=2021')).json.entries.find((e) => e.book.id === bTimed.id && e.on_day === '2021-05-10');
  assert.equal(tDay10.page, 30);
  assert.equal(tDay10.from_page, 0);
  assert.equal(tDay10.pages_read, 30);
  assert.equal(tDay10.duration_seconds, 1200);

  // 4) Conclusão e releitura no mesmo dia (pág. 20), seguido de pág. 50 no dia seguinte -> +30.
  const bSameDay = await newBook('Mesmo Dia Releitura', { pages: 300 });
  await call('POST', `/books/${bSameDay.id}/progress`, { page: 200, on_day: '2021-06-05' });
  await call('POST', `/books/${bSameDay.id}/logs`, { finished_on: '2021-06-05', rating: 9 });
  await call('POST', `/books/${bSameDay.id}/progress`, { page: 20, on_day: '2021-06-05' });
  await call('POST', `/books/${bSameDay.id}/progress`, { page: 50, on_day: '2021-06-06' });
  const sDay6 = (await call('GET', '/diary?year=2021')).json.entries.find((e) => e.book.id === bSameDay.id && e.on_day === '2021-06-06');
  assert.equal(sDay6.page, 50);
  assert.equal(sDay6.from_page, 20);
  assert.equal(sDay6.pages_read, 30);

  // 5) Abandonar e retomar direto (sem passar por quero ler) preserva continuidade da leitura.
  const bResume = await newBook('Retomada Direta', { pages: 300 });
  await call('POST', `/books/${bResume.id}/progress`, { page: 50, on_day: '2021-07-01' });
  await call('PUT', `/books/${bResume.id}/shelf`, { status: 'dropped', on_day: '2021-07-02' });
  await call('PUT', `/books/${bResume.id}/shelf`, { status: 'reading', on_day: '2021-07-05' });
  await call('POST', `/books/${bResume.id}/progress`, { page: 85, on_day: '2021-07-06' });
  const dResume = (await call('GET', '/diary?year=2021')).json.entries.find((e) => e.book.id === bResume.id && e.on_day === '2021-07-06');
  assert.equal(dResume.from_page, 50);
  assert.equal(dResume.pages_read, 35);
});

test('Home e livro usam o último registro diário para calcular o avanço líquido recente', async () => {
  const book = await newBook('Ritmo recente', { pages: 240 });
  const path = `/books/${book.id}`;
  for (const [page, days] of [[150, 120], [10, 10], [40, 10], [90, 5], [100, 5]]) {
    await call('POST', `${path}/progress`, { page, on_day: dayAgo(days) });
  }
  const detail = (await call('GET', path)).json;
  const estimate = { pages_per_day: 12, days_left: 12, valid_until: addDays(dayAgo(5), 14) };
  assert.deepEqual(detail.book.reading_estimate, estimate);
  assert.deepEqual(detail.progress.map((entry) => entry.page), [100, 90, 40, 10, 150]);
  assert.deepEqual((await call('GET', '/home')).json.reading.find((b) => b.id === book.id).reading_estimate, estimate);

  await call('POST', `${path}/progress`, { page: 4, on_day: dayAgo(5) });
  assert.equal((await call('GET', path)).json.book.reading_estimate, null);
  await call('POST', `${path}/progress`, { page: 240, on_day: dayAgo(4) });
  assert.equal((await call('GET', path)).json.book.reading_estimate, null);
});

test('previsão precisa de datas distintas, atividade recente e total de páginas', async () => {
  const book = await newBook('Começo com data', { pages: 180 });
  const path = `/books/${book.id}`;
  const detail = async () => (await call('GET', path)).json;
  await call('POST', `${path}/progress`, { page: 25, on_day: dayAgo(3) });
  await call('POST', `${path}/progress`, { page: 30, on_day: dayAgo(3) });
  assert.equal((await detail()).book.reading_estimate, null);

  await call('PUT', `${path}/shelf`, { started_on: dayAgo(6) });
  assert.deepEqual((await detail()).book.reading_estimate, { pages_per_day: 10, days_left: 15, valid_until: addDays(dayAgo(3), 14) });
  await call('POST', `${path}/progress`, { page: 40, on_day: dayAgo(2) });
  assert.deepEqual((await detail()).book.reading_estimate, { pages_per_day: 10, days_left: 14, valid_until: addDays(dayAgo(2), 14) });
  await call('PATCH', path, { pages: null });
  assert.equal((await detail()).book.reading_estimate, null);

  // Dia 14 ainda é válido (valid_until = hoje); dia 15 expira (null).
  const border14 = await newBook('Limite dia 14', { pages: 200 });
  await call('POST', `/books/${border14.id}/progress`, { page: 25, on_day: dayAgo(19) });
  await call('POST', `/books/${border14.id}/progress`, { page: 50, on_day: dayAgo(14) });
  assert.deepEqual((await call('GET', `/books/${border14.id}`)).json.book.reading_estimate, {
    pages_per_day: 5,
    days_left: 30,
    valid_until: dayAgo(0),
  });

  const old = await newBook('Leitura sem atividade recente');
  await call('POST', `/books/${old.id}/progress`, { page: 25, on_day: dayAgo(20) });
  await call('POST', `/books/${old.id}/progress`, { page: 50, on_day: dayAgo(15) });
  assert.equal((await call('GET', `/books/${old.id}`)).json.book.reading_estimate, null);
});

test('previsão evita erro de ponto flutuante antes de Math.ceil (17 páginas em 7 dias com 17 restantes)', async () => {
  const book = await newBook('Precisão 17/7/17', { pages: 44 });
  const path = `/books/${book.id}`;
  await call('POST', `${path}/progress`, { page: 10, on_day: dayAgo(7) });
  await call('POST', `${path}/progress`, { page: 27, on_day: dayAgo(0) });
  const estimate = (await call('GET', path)).json.book.reading_estimate;
  assert.equal(estimate.pages_per_day, 17 / 7);
  assert.equal(estimate.days_left, 7);
  assert.equal(estimate.valid_until, addDays(dayAgo(0), 14));
});

test('ritmo respeita a janela de duas semanas e aceita um dia de diferença de fuso', async () => {
  const book = await newBook('Limites do ritmo', { pages: 200 });
  const path = `/books/${book.id}`;
  const estimate = async () => (await call('GET', path)).json.book.reading_estimate;
  await call('POST', `${path}/progress`, { page: 30, on_day: dayAgo(13) });
  await call('POST', `${path}/progress`, { page: 100, on_day: dayAgo(-1) });
  assert.deepEqual(await estimate(), { pages_per_day: 5, days_left: 20, valid_until: addDays(dayAgo(-1), 14) });
  await call('POST', `${path}/progress`, { page: 105, on_day: dayAgo(-2) });
  assert.equal(await estimate(), null);
});

test('ritmo aceita uma referência mais antiga quando só há um dia anotado na janela recente', async () => {
  const book = await newBook('Anotações espaçadas', { pages: 200 });
  const path = `/books/${book.id}`;
  const estimate = async () => (await call('GET', path)).json.book.reading_estimate;
  await call('POST', `${path}/progress`, { page: 180, on_day: dayAgo(29) });
  await call('POST', `${path}/progress`, { page: 100, on_day: dayAgo(0) });
  assert.equal(await estimate(), null);

  await call('POST', `${path}/progress`, { page: 50, on_day: dayAgo(16) });
  await call('POST', `${path}/progress`, { page: 100, on_day: dayAgo(0) });
  assert.deepEqual(await estimate(), { pages_per_day: 3.125, days_left: 32, valid_until: addDays(dayAgo(0), 14) });

  const started = await newBook('Início há mais de duas semanas', { pages: 200 });
  const startedPath = `/books/${started.id}`;
  await call('PUT', `${startedPath}/shelf`, { status: 'reading', started_on: dayAgo(20) });
  await call('POST', `${startedPath}/progress`, { page: 100, on_day: dayAgo(0) });
  assert.deepEqual((await call('GET', startedPath)).json.book.reading_estimate, { pages_per_day: 5, days_left: 20, valid_until: addDays(dayAgo(0), 14) });
});

test('histórico e previsão da releitura descartam o dia da conclusão anterior em linhas antigas ou empatadas', async () => {
  const book = await newBook('Releitura no mesmo dia', { pages: 200 });
  const path = `/books/${book.id}`;
  const detail = async () => (await call('GET', path)).json;
  await call('POST', `${path}/progress`, { page: 150, on_day: dayAgo(8) });
  await call('POST', `${path}/progress`, { page: 180, on_day: dayAgo(5) });
  const finished = await call('POST', `${path}/logs`, { finished_on: dayAgo(5) });
  assert.deepEqual((await detail()).progress, []);

  await call('POST', `${path}/progress`, { page: 20, on_day: dayAgo(5) });
  // Linhas sem horário (migradas) ou no mesmo segundo da conclusão seguem a regra conservadora.
  db.prepare('UPDATE progress SET created_at = NULL WHERE book_id = ? AND page = 180').run(book.id);
  db.prepare('UPDATE progress SET created_at = ? WHERE book_id = ? AND page = 20').run(finished.json.created_at, book.id);
  await call('POST', `${path}/progress`, { page: 40, on_day: dayAgo(4) });
  const reread = await detail();
  assert.deepEqual(reread.progress.map((entry) => entry.page), [40]);
  assert.equal(reread.book.reading_estimate, null);

  await call('POST', `${path}/progress`, { page: 80, on_day: dayAgo(2) });
  assert.deepEqual((await detail()).book.reading_estimate, { pages_per_day: 20, days_left: 6, valid_until: addDays(dayAgo(2), 14) });
  await call('POST', `${path}/progress`, { page: 60, on_day: dayAgo(3) });
  assert.equal((await detail()).book.reading_estimate, null);
});

test('um novo início após concluir filtra anotações antigas mesmo sem data de conclusão', async () => {
  const book = await newBook('Releitura sem data de conclusão');
  const path = `/books/${book.id}`;
  await call('POST', `${path}/progress`, { page: 150, on_day: dayAgo(6) });
  await call('POST', `${path}/progress`, { page: 180, on_day: dayAgo(0) });
  const log = await call('POST', `${path}/logs`, { rating: 8 });
  const ambiguous = await call('POST', `${path}/progress`, { page: 10, on_day: dayAgo(0) });
  // Força empate exato de segundo no mesmo dia para testar o corte sem depender da borda do relógio.
  db.prepare('UPDATE progress SET created_at = ? WHERE book_id = ? AND page = 10').run(log.json.created_at, book.id);
  assert.equal(ambiguous.json.status, 'reading');
  const recorded = await call('POST', `${path}/progress`, { page: 30, on_day: dayAgo(-1) });
  const detail = (await call('GET', path)).json;
  assert.deepEqual(detail.progress, [recorded.json.progress_entry]);
  assert.equal(detail.progress[0].page, 30);
  assert.equal(detail.book.reading_estimate, null);
});

test('releitura iniciada no mesmo dia exibe progresso posterior à conclusão sem vazar leitura anterior', async () => {
  const book = await newBook('Releitura Mesmo Dia Com Horário', { pages: 200 });
  const path = `/books/${book.id}`;
  const d0 = dayAgo(2);
  const d1 = dayAgo(1);

  await call('POST', `${path}/progress`, { page: 180, on_day: d0 });
  const log = (await call('POST', `${path}/logs`, { finished_on: d0, rating: 8 })).json;
  // Ajusta timestamps determinísticos: leitura anterior às 10:00, conclusão às 10:05.
  db.prepare('UPDATE progress SET created_at = ? WHERE book_id = ? AND page = 180').run('2026-01-01 10:00:00', book.id);
  db.prepare('UPDATE logs SET created_at = ? WHERE id = ?').run('2026-01-01 10:05:00', log.id);

  // Volta para Lendo e registra página 12 no mesmo dia (created_at atual > 2026-01-01 10:05:00).
  await call('PUT', `${path}/shelf`, { status: 'reading', on_day: d0 });
  const firstReread = await call('POST', `${path}/progress`, { page: 12, on_day: d0 });
  assert.equal(firstReread.status, 200);
  assert.ok(firstReread.json.progress_entry, 'progress_entry deve existir na releitura no mesmo dia');
  assert.equal(firstReread.json.progress_entry.page, 12);

  // Empate no mesmo segundo da conclusão é descartado (regra conservadora para não vazar leitura anterior).
  db.prepare(`INSERT INTO progress (book_id, page, on_day, created_at) VALUES (?, 99, ?, ?)`).run(book.id, d0, '2026-01-01 10:05:00');
  // Linha legada (NULL) no mesmo dia também continua descartada.
  db.prepare(`INSERT INTO progress (book_id, page, on_day, created_at) VALUES (?, 88, ?, NULL)`).run(book.id, d0);

  const detail1 = (await call('GET', path)).json;
  assert.deepEqual(detail1.progress.map((e) => e.page), [12]);
  assert.equal(detail1.book.current_page, 12);

  // No dia seguinte, página 32: home() e bookPage() usam pág. 12 como base (20 pág./dia), sem vazar pág. 180/99/88.
  await call('POST', `${path}/progress`, { page: 32, on_day: d1 });
  const detail2 = (await call('GET', path)).json;
  assert.deepEqual(detail2.progress.map((e) => e.page), [32, 12]);
  const homeBook = (await call('GET', '/home')).json.reading.find((b) => b.id === book.id);
  assert.deepEqual(homeBook.reading_estimate, detail2.book.reading_estimate);
  assert.equal(detail2.book.reading_estimate.pages_per_day, 20);

  // Conclusão sem data no mesmo dia também libera progresso criado depois do log.
  const undatedBook = await newBook('Releitura Sem Data Mesmo Dia', { pages: 120 });
  const uPath = `/books/${undatedBook.id}`;
  const logDay = db.prepare(`SELECT date(datetime('now', '-20 seconds'), 'localtime') AS d`).get().d;
  await call('POST', `${uPath}/progress`, { page: 100, on_day: logDay });
  const uLog = (await call('POST', `${uPath}/logs`, { rating: 9 })).json;
  db.prepare(`UPDATE logs SET created_at = datetime('now', '-20 seconds') WHERE id = ?`).run(uLog.id);
  db.prepare(`UPDATE progress SET created_at = datetime('now', '-40 seconds') WHERE book_id = ? AND page = 100`).run(undatedBook.id);
  const uReread = await call('POST', `${uPath}/progress`, { page: 15, on_day: logDay });
  assert.ok(uReread.json.progress_entry);
  assert.equal(uReread.json.progress_entry.page, 15);
  assert.deepEqual((await call('GET', uPath)).json.progress.map((e) => e.page), [15]);

  // Backup JSON exporta e restaura progress.created_at mantendo a releitura no mesmo dia e idempotência.
  const backup = (await call('GET', '/export.json')).json;
  const exportedRows = backup.progress.filter((p) => p.book_id === book.id);
  assert.ok(exportedRows.some((p) => p.page === 12 && typeof p.created_at === 'string'));
  assert.ok(exportedRows.some((p) => p.page === 88 && p.created_at === null));

  // Reimportação no mesmo banco não duplica nada.
  const beforeCount = db.prepare('SELECT COUNT(*) AS n FROM progress WHERE book_id = ?').get(book.id).n;
  const secondImport = await call('POST', '/import', JSON.stringify(backup));
  assert.equal(secondImport.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM progress WHERE book_id = ?').get(book.id).n, beforeCount);

  // Restauração após apagar o livro preserva created_at válido, rejeita inválido como NULL e mantém histórico da releitura.
  db.prepare('DELETE FROM books WHERE id = ?').run(book.id);
  const tampered = {
    ...backup,
    books: backup.books.filter((b) => b.id === book.id),
    shelf: backup.shelf.filter((s) => s.book_id === book.id),
    logs: backup.logs.filter((l) => l.book_id === book.id),
    progress: [
      ...exportedRows,
      { book_id: book.id, page: 77, on_day: d0, created_at: 'data-invalida', demo: 0 },
    ],
    quotes: [],
    lists: [],
    list_items: [],
    collections: [],
    collection_items: [],
    favorites: [],
    drops: [],
    loans: [],
  };
  assert.equal((await call('POST', '/import', JSON.stringify(tampered))).status, 200);
  assert.equal(db.prepare('SELECT created_at FROM progress WHERE book_id = ? AND page = 77').get(book.id).created_at, null);
  assert.deepEqual((await call('GET', path)).json.progress.map((e) => e.page), [32, 12]);
});

test('cronômetro encerrado após concluir no mesmo dia grava created_at NULL e não vaza para releitura', async () => {
  const book = await newBook('Cronômetro Tardio Releitura', { pages: 200 });
  const path = `/books/${book.id}`;
  const d0 = dayAgo(1);

  await call('POST', `${path}/progress`, { page: 150, on_day: d0 });
  const finished = (await call('POST', `${path}/logs`, { finished_on: d0, rating: 9 })).json;
  db.prepare('UPDATE progress SET created_at = ? WHERE book_id = ? AND page = 150').run('2026-01-01 10:00:00', book.id);
  db.prepare('UPDATE logs SET created_at = ? WHERE id = ?').run('2026-01-01 10:05:00', finished.id);

  // Encerra o cronômetro depois de o livro já estar em status 'read' (fluxo do TimerControl).
  const lateTimer = await call('POST', `${path}/progress`, {
    page: 200,
    on_day: d0,
    start_page: 150,
    duration_seconds: 1800,
  });
  assert.equal(lateTimer.status, 200);
  assert.equal(lateTimer.json.status, 'read');
  assert.equal(lateTimer.json.progress_entry, null);
  const timerRow = db.prepare('SELECT created_at, duration_seconds FROM progress WHERE book_id = ? AND page = 200').get(book.id);
  assert.equal(timerRow.created_at, null);
  assert.equal(timerRow.duration_seconds, 1800);

  // Inicia releitura no mesmo dia: o histórico deve começar vazio, sem vazar a sessão tardia.
  await call('PUT', `${path}/shelf`, { status: 'reading', on_day: d0 });
  assert.deepEqual((await call('GET', path)).json.progress, []);

  // Novo progresso real na releitura aparece normalmente sem trazer a sessão tardia junto.
  const rereadStep = await call('POST', `${path}/progress`, { page: 12, on_day: d0 });
  assert.equal(rereadStep.status, 200);
  assert.equal(rereadStep.json.progress_entry.page, 12);
  assert.deepEqual((await call('GET', path)).json.progress.map((e) => e.page), [12]);
});

test('safeTimestamp normaliza ISO com T/Z preservando milissegundos e rejeita datas inválidas', async () => {
  assert.equal(safeTimestamp('2026-01-01 10:05:00'), '2026-01-01 10:05:00');
  assert.equal(safeTimestamp('2026-01-01 10:05:00.000'), '2026-01-01 10:05:00.000');
  assert.equal(safeTimestamp('2026-01-01T10:00:00Z'), '2026-01-01 10:00:00');
  assert.equal(safeTimestamp('2026-01-01T10:00:00.999Z'), '2026-01-01 10:00:00.999');
  assert.equal(safeTimestamp('2026-01-01T10:00:00.5Z'), '2026-01-01 10:00:00.500');
  assert.equal(safeTimestamp('2026-01-01T10:00:00.123456Z'), '2026-01-01 10:00:00.123');
  assert.equal(safeTimestamp(' 2026-01-01T10:00:00 '), '2026-01-01 10:00:00');
  assert.equal(safeTimestamp('2026-01-01 10:00:00.'), null);
  assert.equal(safeTimestamp('2026-02-30T10:00:00Z'), null);
  assert.equal(safeTimestamp('2026-02-30T10:00:00.123Z'), null);
  assert.equal(safeTimestamp('2026-01-01T25:00:00Z'), null);
  assert.equal(safeTimestamp('invalido'), null);
  assert.equal(safeTimestamp(null), null);

  // Progresso importado com ISO T/Z anterior à conclusão (com espaço) não vaza na comparação lexicográfica.
  const book = await newBook('Import ISO Timestamp', { pages: 200 });
  const d0 = dayAgo(1);
  const backup = {
    app: 'orelha',
    books: [book],
    shelf: [{ book_id: book.id, status: 'reading', current_page: 15, started_on: d0 }],
    logs: [{ book_id: book.id, finished_on: d0, rating: 8, created_at: '2026-01-01 10:05:00' }],
    progress: [
      { book_id: book.id, page: 180, on_day: d0, created_at: '2026-01-01T10:00:00.500Z' },
      { book_id: book.id, page: 15, on_day: d0, created_at: '2026-01-01T10:10:00Z' },
    ],
  };
  assert.equal((await call('POST', '/import', JSON.stringify(backup))).status, 200);
  const stored = db.prepare('SELECT page, created_at FROM progress WHERE book_id = ? ORDER BY page').all(book.id);
  assert.deepEqual(stored.map((r) => [r.page, r.created_at]), [
    [15, '2026-01-01 10:10:00'],
    [180, '2026-01-01 10:00:00.500'],
  ]);
  assert.deepEqual((await call('GET', `/books/${book.id}`)).json.progress.map((e) => e.page), [15]);
});

test('concluir, iniciar releitura e registrar progresso no mesmo segundo/ms exibe o primeiro progresso da releitura', async (t) => {
  const d0 = dayAgo(1);
  const d1 = dayAgo(0);

  // 1) Chamadas consecutivas reais pela API (dentro do mesmo segundo).
  const liveBook = await newBook('Releitura Consecutiva', { pages: 200 });
  const livePath = `/books/${liveBook.id}`;
  await call('POST', `${livePath}/progress`, { page: 180, on_day: d0 });
  const liveLog = (await call('POST', `${livePath}/logs`, { finished_on: d0, rating: 9 })).json;
  await call('PUT', `${livePath}/shelf`, { status: 'reading', on_day: d0 });
  const liveReread = await call('POST', `${livePath}/progress`, { page: 14, on_day: d0 });

  assert.equal(liveReread.status, 200);
  assert.ok(liveReread.json.progress_entry, 'progress_entry deve aparecer na releitura imediata');
  assert.equal(liveReread.json.progress_entry.page, 14);
  const liveRow = db.prepare('SELECT created_at FROM progress WHERE id = ?').get(liveReread.json.progress_entry.id);
  assert.match(liveLog.created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
  assert.match(liveRow.created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
  assert.ok(liveRow.created_at > liveLog.created_at);
  assert.deepEqual((await call('GET', livePath)).json.progress.map((e) => e.page), [14]);

  // 2) Relógio congelado no mesmo milissegundo (inclusive virada .999 -> segundo seguinte .000).
  const origDateNow = Date.now;
  const frozenMs = Date.parse('2026-06-15T14:20:30.999Z');
  Date.now = () => frozenMs;
  t.after(() => { Date.now = origDateNow; });

  const sameMsBook = await newBook('Releitura Mesmo MS', { pages: 200 });
  const sameMsPath = `/books/${sameMsBook.id}`;
  const firstReadProg = await call('POST', `${sameMsPath}/progress`, { page: 190, on_day: d0 });
  const finished = (await call('POST', `${sameMsPath}/logs`, { finished_on: d0, rating: 8 })).json;
  await call('PUT', `${sameMsPath}/shelf`, { status: 'reading', on_day: d0 });
  const rereadProg = await call('POST', `${sameMsPath}/progress`, { page: 10, on_day: d0 });

  assert.ok(rereadProg.json.progress_entry);
  assert.equal(rereadProg.json.progress_entry.page, 10);

  const progRows = db.prepare('SELECT page, created_at FROM progress WHERE book_id = ? ORDER BY id').all(sameMsBook.id);
  assert.equal(progRows[0].created_at, '2026-06-15 14:20:30.999');
  assert.equal(finished.created_at, '2026-06-15 14:20:31.000');
  assert.equal(progRows[1].created_at, '2026-06-15 14:20:31.001');
  assert.equal(firstReadProg.json.progress_entry.page, 190);
  assert.deepEqual((await call('GET', sameMsPath)).json.progress.map((e) => e.page), [10]);

  // No dia seguinte, a previsão usa apenas o avanço da releitura (10 -> 30 = 20 pág./dia).
  await call('POST', `${sameMsPath}/progress`, { page: 30, on_day: d1 });
  const detail = (await call('GET', sameMsPath)).json;
  assert.deepEqual(detail.progress.map((e) => e.page), [30, 10]);
  assert.equal(detail.book.reading_estimate.pages_per_day, 20);
  const homeBook = (await call('GET', '/home')).json.reading.find((b) => b.id === sameMsBook.id);
  assert.deepEqual(homeBook.reading_estimate, detail.book.reading_estimate);

  // Conclusão sem data no mesmo milissegundo também mantém o primeiro progresso da releitura visível.
  const undatedBook = await newBook('Releitura Sem Data Mesmo MS', { pages: 120 });
  const undatedPath = `/books/${undatedBook.id}`;
  const localFrozenDay = db.prepare(`SELECT date('2026-06-15 14:20:30.999', 'localtime') AS d`).get().d;
  await call('POST', `${undatedPath}/progress`, { page: 110, on_day: localFrozenDay });
  const undatedLog = (await call('POST', `${undatedPath}/logs`, { rating: 10 })).json;
  const undatedReread = await call('POST', `${undatedPath}/progress`, { page: 8, on_day: localFrozenDay });
  assert.ok(undatedReread.json.progress_entry);
  assert.equal(undatedReread.json.progress_entry.page, 8);
  assert.equal(undatedLog.created_at, '2026-06-15 14:20:31.000');
  assert.deepEqual((await call('GET', undatedPath)).json.progress.map((e) => e.page), [8]);
});

test('roundtrip de backup JSON preserva milissegundos sem duplicar logs nem progress', async () => {
  const book = await newBook('Backup Subsegundo', { pages: 250 });
  const path = `/books/${book.id}`;
  const d0 = dayAgo(1);

  const prevProg = await call('POST', `${path}/progress`, { page: 200, on_day: d0 });
  const log = (await call('POST', `${path}/logs`, { finished_on: d0, rating: 9, review: 'Subsegundo' })).json;
  await call('PUT', `${path}/shelf`, { status: 'reading', on_day: d0 });
  const prog = await call('POST', `${path}/progress`, { page: 22, on_day: d0 });
  assert.ok(prog.json.progress_entry);

  // Inclui também um timestamp terminado em .000 para garantir que zeros finais não sejam descartados.
  db.prepare('UPDATE progress SET created_at = ? WHERE id = ?').run('2026-06-10 14:59:59.999', prevProg.json.progress_entry.id);
  db.prepare('UPDATE logs SET created_at = ? WHERE id = ?').run('2026-06-10 15:00:00.000', log.id);
  db.prepare('UPDATE progress SET created_at = ? WHERE id = ?').run('2026-06-10 15:00:00.001', prog.json.progress_entry.id);

  const logsBefore = db.prepare('SELECT id, created_at FROM logs WHERE book_id = ? ORDER BY id').all(book.id);
  const progressBefore = db.prepare('SELECT id, page, created_at FROM progress WHERE book_id = ? ORDER BY id').all(book.id);
  assert.ok(logsBefore.every((r) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(r.created_at)));
  assert.ok(progressBefore.every((r) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(r.created_at)));

  const exported = (await call('GET', '/export.json')).json;
  const reimported = importOrelhaJson(exported);
  assert.equal(reimported.logs_added, 0);
  assert.equal(reimported.progress_added, 0);
  assert.deepEqual(
    db.prepare('SELECT id, created_at FROM logs WHERE book_id = ? ORDER BY id').all(book.id),
    logsBefore,
  );
  assert.deepEqual(
    db.prepare('SELECT id, page, created_at FROM progress WHERE book_id = ? ORDER BY id').all(book.id),
    progressBefore,
  );

  // Restauração completa após apagar o livro preserva os milissegundos e a visibilidade da releitura.
  const expectedLogTs = logsBefore.map((r) => r.created_at);
  const expectedProgressTs = progressBefore.map((r) => [r.page, r.created_at]);
  db.prepare('DELETE FROM books WHERE id = ?').run(book.id);
  const singleBackup = {
    ...exported,
    books: exported.books.filter((b) => b.id === book.id),
    shelf: exported.shelf.filter((s) => s.book_id === book.id),
    logs: exported.logs.filter((l) => l.book_id === book.id),
    progress: exported.progress.filter((p) => p.book_id === book.id),
    quotes: [],
    lists: [],
    list_items: [],
    collections: [],
    collection_items: [],
    favorites: [],
    drops: [],
    loans: [],
    reading_guides: [],
    reading_guide_items: [],
  };
  const restored = importOrelhaJson(singleBackup);
  assert.equal(restored.logs_added, logsBefore.length);
  assert.equal(restored.progress_added, progressBefore.length);
  assert.deepEqual(
    db.prepare('SELECT created_at FROM logs WHERE book_id = ? ORDER BY id').all(book.id).map((r) => r.created_at),
    expectedLogTs,
  );
  assert.deepEqual(
    db.prepare('SELECT page, created_at FROM progress WHERE book_id = ? ORDER BY id').all(book.id).map((r) => [r.page, r.created_at]),
    expectedProgressTs,
  );
  assert.deepEqual((await call('GET', path)).json.progress.map((e) => e.page), [22]);

  // Reimportação após restauração também não duplica nada.
  const restoredAgain = importOrelhaJson(singleBackup);
  assert.equal(restoredAgain.logs_added, 0);
  assert.equal(restoredAgain.progress_added, 0);
});

test('datas legadas YYYY-MM-DD HH:MM:SS ordenam antes de YYYY-MM-DD HH:MM:SS.SSS e DEFAULT grava milissegundos', async () => {
  const book = await newBook('Compatibilidade Legada Subsegundo', { pages: 200 });
  const path = `/books/${book.id}`;
  const d0 = dayAgo(1);

  const log = (await call('POST', `${path}/logs`, { finished_on: d0, rating: 7 })).json;
  db.prepare('UPDATE logs SET created_at = ? WHERE id = ?').run('2026-05-10 12:00:00', log.id);
  await call('PUT', `${path}/shelf`, { status: 'reading', on_day: d0 });

  // 1 ms antes e empate exato legado ficam ocultos; .001 e .123 no mesmo segundo ficam visíveis.
  db.prepare('INSERT INTO progress (book_id, page, on_day, created_at) VALUES (?, 190, ?, ?)').run(book.id, d0, '2026-05-10 11:59:59.999');
  db.prepare('INSERT INTO progress (book_id, page, on_day, created_at) VALUES (?, 195, ?, ?)').run(book.id, d0, '2026-05-10 12:00:00');
  db.prepare('INSERT INTO progress (book_id, page, on_day, created_at) VALUES (?, 12, ?, ?)').run(book.id, d0, '2026-05-10 12:00:00.001');
  db.prepare('INSERT INTO progress (book_id, page, on_day, created_at) VALUES (?, 25, ?, ?)').run(book.id, d0, '2026-05-10 12:00:00.123');

  assert.deepEqual((await call('GET', path)).json.progress.map((e) => e.page), [25, 12]);

  // nextBookTimestamp avança +1 ms sobre o maior timestamp do livro (mesmo com relógio atrasado ou legado).
  assert.equal(
    nextBookTimestamp(db, book.id, Date.parse('2026-05-10T12:00:00.000Z')),
    '2026-05-10 12:00:00.124',
  );
  const legacyOnlyBook = await newBook('Somente Legado', { pages: 150 });
  db.prepare('INSERT INTO logs (book_id, finished_on, created_at) VALUES (?, ?, ?)').run(legacyOnlyBook.id, d0, '2026-05-10 12:00:00');
  assert.equal(
    nextBookTimestamp(db, legacyOnlyBook.id, Date.parse('2026-05-10T12:00:00.000Z')),
    '2026-05-10 12:00:00.001',
  );

  // DEFAULT em banco novo grava milissegundos em logs e progress, mantendo NULL explícito em progress.
  const defBook = await newBook('Default Subsegundo', { pages: 100 });
  const { lastInsertRowid: defLogId } = db.prepare('INSERT INTO logs (book_id, finished_on) VALUES (?, ?)').run(defBook.id, d0);
  const { lastInsertRowid: defProgId } = db.prepare('INSERT INTO progress (book_id, page, on_day) VALUES (?, 10, ?)').run(defBook.id, d0);
  const { lastInsertRowid: nullProgId } = db.prepare('INSERT INTO progress (book_id, page, on_day, created_at) VALUES (?, 20, ?, NULL)').run(defBook.id, d0);
  assert.match(db.prepare('SELECT created_at FROM logs WHERE id = ?').get(defLogId).created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
  assert.match(db.prepare('SELECT created_at FROM progress WHERE id = ?').get(defProgId).created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
  assert.equal(db.prepare('SELECT created_at FROM progress WHERE id = ?').get(nullProgId).created_at, null);
});

test('reiniciar a leitura depois de marcar Lido pela API cria nova data de início', async () => {
  const book = await newBook('Recomeço pela API', { pages: 200 });
  const path = `/books/${book.id}`;
  await call('POST', `${path}/progress`, { page: 180, on_day: dayAgo(20) });
  await call('PUT', `${path}/shelf`, { status: 'read' });
  const result = await call('PUT', `${path}/shelf`, { status: 'reading', on_day: dayAgo(4) });
  assert.equal(result.json.started_on, dayAgo(4));
  await call('POST', `${path}/progress`, { page: 40, on_day: dayAgo(2) });
  const detail = (await call('GET', path)).json;
  assert.deepEqual(detail.progress.map((entry) => entry.page), [40]);
  assert.deepEqual(detail.book.reading_estimate, { pages_per_day: 20, days_left: 8, valid_until: addDays(dayAgo(2), 14) });
  await call('PUT', `${path}/shelf`, { status: 'read' });
  const progress = await call('POST', `${path}/progress`, { page: 20, on_day: dayAgo(0) });
  assert.equal(progress.json.started_on, dayAgo(0));
  assert.deepEqual((await call('GET', path)).json.progress, [progress.json.progress_entry]);
});

test('números do ano somam leituras, páginas e meias estrelas', async () => {
  const a = await newBook('Stats A', { pages: 100 });
  const b = await newBook('Stats B', { pages: 200 });
  await call('POST', `/books/${a.id}/logs`, { rating: 10, finished_on: '2019-03-10', started_on: '2019-03-01' });
  await call('POST', `/books/${b.id}/logs`, { rating: 5, finished_on: '2019-03-20' });
  const s = (await call('GET', '/stats?year=2019')).json;
  assert.equal(s.books, 2);
  assert.equal(s.pages, 300);
  assert.equal(s.average_rating, 3.75);
  assert.equal(s.months[2].books, 2);
  assert.equal(s.ratings[9], 1);
  assert.equal(s.average_days, 10);
  assert.equal(s.longest.id, b.id);

  const p = (await call('GET', '/profile')).json;
  assert.ok(Array.isArray(p.recap_years) && p.recap_years.includes(2019), 'perfil lista anos com leitura concluída para a retrospectiva');
});

test('favoritos: ordena automaticamente pelas maiores notas (até 6), desempata por data e reage a alterações', async () => {
  db.exec('DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;');
  const b1 = await newBook('Nota 10 Antigo');
  const b2 = await newBook('Nota 10 Recente');
  const b3 = await newBook('Nota 9');
  const b4 = await newBook('Nota 8 Datado');
  const b5 = await newBook('Nota 8 Sem Data');
  const b6 = await newBook('Nota 7');
  const b7 = await newBook('Nota 6 Fora do Top 6');
  const unrated = await newBook('Sem Nota');

  await call('POST', `/books/${b1.id}/logs`, { rating: 10, finished_on: '2024-01-10' });
  await call('POST', `/books/${b2.id}/logs`, { rating: 10, finished_on: '2026-05-01' });
  const log3 = (await call('POST', `/books/${b3.id}/logs`, { rating: 9, finished_on: '2025-03-01' })).json;
  await call('POST', `/books/${b4.id}/logs`, { rating: 8, finished_on: '2025-02-01' });
  await call('POST', `/books/${b5.id}/logs`, { rating: 8 });
  await call('POST', `/books/${b6.id}/logs`, { rating: 7, finished_on: '2026-01-01' });
  await call('POST', `/books/${b7.id}/logs`, { rating: 6, finished_on: '2026-06-01' });
  await call('POST', `/books/${unrated.id}/logs`, { finished_on: '2026-07-01' });

  const p1 = (await call('GET', '/profile')).json;
  assert.deepEqual(
    p1.favorites.map((b) => [b.id, b.rating]),
    [
      [b2.id, 10],
      [b1.id, 10],
      [b3.id, 9],
      [b4.id, 8],
      [b5.id, 8],
      [b6.id, 7],
    ],
  );

  // Releitura mais recente com nota menor prevalece sobre a nota antiga.
  await call('POST', `/books/${b1.id}/logs`, { rating: 4, finished_on: '2026-08-01', reread: true });
  const p2 = (await call('GET', '/profile')).json;
  assert.deepEqual(p2.favorites.map((b) => b.id), [b2.id, b3.id, b4.id, b5.id, b6.id, b7.id]);

  // Limpar nota tira o livro dos favoritos.
  await call('PATCH', `/logs/${log3.id}`, { rating: null });
  const p3 = (await call('GET', '/profile')).json;
  assert.ok(!p3.favorites.some((b) => b.id === b3.id));
  assert.deepEqual(p3.favorites.map((b) => b.id), [b2.id, b4.id, b5.id, b6.id, b7.id, b1.id]);

  // Endpoint manual antigo não existe mais.
  assert.equal((await call('PUT', '/favorites/1', { book_id: unrated.id })).status, 404);
});

test('listas: adiciona sem duplicar, reordena e remove', async () => {
  const list = (await call('POST', '/lists', { title: 'Praia', ranked: true })).json;
  const a = await newBook('Lista A');
  const b = await newBook('Lista B');
  await call('POST', `/lists/${list.id}/items`, { book_id: a.id });
  await call('POST', `/lists/${list.id}/items`, { book_id: b.id });
  const dup = (await call('POST', `/lists/${list.id}/items`, { book_id: a.id })).json;
  assert.equal(dup.books.length, 2);
  const reordered = (await call('PATCH', `/lists/${list.id}`, { order: [b.id, a.id] })).json;
  assert.deepEqual(reordered.books.map((x) => x.id), [b.id, a.id]);
  const removed = (await call('DELETE', `/lists/${list.id}/items/${a.id}`)).json;
  assert.equal(removed.books.length, 1);
});

test('parseCsv lida com aspas, vírgulas e quebras de linha', () => {
  const rows = parseCsv('﻿Title,Note\r\n"A, B","linha 1\nlinha ""2"""\r\nC,\r\n');
  assert.deepEqual(rows, [{ Title: 'A, B', Note: 'linha 1\nlinha "2"' }, { Title: 'C', Note: '' }]);
});

const GOODREADS = `Book Id,Title,Author,Additional Authors,ISBN,ISBN13,My Rating,Number of Pages,Year Published,Original Publication Year,Date Read,Bookshelves,Exclusive Shelf,My Review,Spoiler,Read Count
1,Importado Um,Ana Autora,,"=""123456789X""","=""9781234567897""",4,321,2001,1999,2024/02/15,,read,"Ótimo, recomendo",,1
2,Importado Dois,Bia Autora,,"=""""","=""""",0,,,,,,to-read,,,0
`;

test('importa Goodreads sem duplicar ao repetir', async () => {
  const first = (await call('POST', '/import', GOODREADS)).json;
  assert.equal(first.format, 'Goodreads');
  assert.equal(first.books_added, 2);
  assert.equal(first.logs_added, 1);

  const again = (await call('POST', '/import', GOODREADS)).json;
  assert.equal(again.books_added, 0);
  assert.equal(again.logs_added, 0);

  const read = (await call('GET', '/shelf?status=read&q=Importado')).json;
  assert.equal(read.length, 1);
  assert.equal(read[0].rating, 8);
  assert.equal(read[0].isbn, '9781234567897');
  assert.equal(read[0].last_finished, '2024-02-15');
  assert.equal((await call('GET', '/shelf?status=want&q=Importado')).json.length, 1);
});

test('importa StoryGraph, com quartos de estrela arredondados', async () => {
  const csv = `Title,Authors,ISBN/UID,Format,Read Status,Last Date Read,Dates Read,Read Count,Star Rating,Review
Grafo Um,"Cris Autora, Dani Autora",9780000000017,paperback,read,2025/06/01,2025/05/01-2025/06/01,1,3.75,Legal
`;
  const r = (await call('POST', '/import', csv)).json;
  assert.equal(r.format, 'StoryGraph');
  const [book] = (await call('GET', '/shelf?status=read&q=Grafo')).json;
  assert.equal(book.rating, 8);
  const page = (await call('GET', `/books/${book.id}`)).json;
  assert.equal(page.logs[0].started_on, '2025-05-01');
  assert.equal(page.logs[0].format, 'paper');
});

test('recusa CSV desconhecido', async () => {
  assert.equal((await call('POST', '/import', 'a,b\n1,2\n')).status, 400);
});

test('capa enviada precisa ser imagem de verdade', async () => {
  const book = await newBook('Capa');
  const bad = await fetch(`${base}/api/books/${book.id}/cover`, { method: 'POST', body: '<svg onload=alert(1)></svg>' });
  assert.equal(bad.status, 400);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  const ok = await (await fetch(`${base}/api/books/${book.id}/cover`, { method: 'POST', body: png })).json();
  assert.match(ok.cover, /^\/covers\/file\/up-[0-9a-f-]+\.png$/);
  const served = await fetch(`${base}${ok.cover}`);
  assert.equal(served.headers.get('content-type'), 'image/png');
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
});

test('exportação CSV neutraliza fórmulas de planilha', async () => {
  const book = await newBook('Planilha');
  await call('POST', `/books/${book.id}/logs`, { review: '=HYPERLINK("x")', finished_on: '2026-01-01' });
  const { text } = await call('GET', '/export.csv');
  assert.ok(text.includes(`"'=HYPERLINK(""x"")"`));
  assert.ok(!/,=HYPERLINK/.test(text));
});

test('"Começar do zero" remove a demonstração e preserva o que é seu', async () => {
  const demo = await newBook('Demo');
  const mine = await newBook('Meu');
  db.prepare(`INSERT INTO shelf (book_id, status, demo) VALUES (?, 'read', 1)`).run(demo.id);
  db.prepare(`INSERT INTO logs (book_id, finished_on, rating, demo) VALUES (?, '2026-01-01', 8, 1)`).run(demo.id);
  await call('POST', `/books/${mine.id}/logs`, { rating: 6, finished_on: '2026-01-02' });
  assert.equal((await call('GET', '/home')).json.demo, true);

  await call('POST', '/demo/clear', {});
  assert.equal((await call('GET', '/home')).json.demo, false);
  assert.equal((await call('GET', `/books/${demo.id}`)).json.book.status, null);
  assert.equal((await call('GET', `/books/${demo.id}`)).json.logs.length, 0);
  assert.equal((await call('GET', `/books/${mine.id}`)).json.logs.length, 1);
});

test('a meta muda sozinha, sem mexer no nome, e pode ser removida', async () => {
  await call('PUT', '/settings', { name: 'Leitora' });
  await call('PUT', '/settings', { goal: 24 });
  assert.equal((await call('GET', '/home')).json.goal.target, 24);
  assert.equal((await call('GET', '/profile')).json.name, 'Leitora');
  assert.equal((await call('PUT', '/settings', { goal: 0 })).status, 400);
  assert.equal((await call('PUT', '/settings', { goal: 2.5 })).status, 400);
  assert.equal((await call('GET', '/home')).json.goal.target, 24);

  await call('PUT', '/settings', { goal: null });
  assert.equal((await call('GET', '/home')).json.goal.target, null);
});

test('JSON malformado vira 400, não 500', async () => {
  assert.equal((await call('POST', '/books', '{quebrado')).status, 400);
});

test('na home, atualizar a página não troca os livros de lugar e a citação vem do Wikiquote', async (t) => {
  // O Wikiquote só considera oito livros abertos. Isole os candidatos deste teste.
  const otherBooks = db.prepare("SELECT book_id FROM shelf WHERE status = 'reading'").all();
  db.prepare("UPDATE shelf SET status = NULL WHERE status = 'reading'").run();
  t.after(() => {
    const restore = db.prepare("UPDATE shelf SET status = 'reading' WHERE book_id = ?");
    for (const { book_id } of otherBooks) restore.run(book_id);
  });
  const first = await newBook('Começado antes');
  const second = await newBook('Começado depois');
  await call('POST', `/books/${first.id}/progress`, { page: 10, on_day: '2026-01-02' });
  await call('POST', `/books/${second.id}/progress`, { page: 10, on_day: '2026-02-02' });
  const order = async () => (await call('GET', '/home')).json.reading.map((b) => b.title).filter((t) => t.startsWith('Começado'));
  const before = await order();
  await call('POST', `/books/${before[1] === first.title ? first.id : second.id}/progress`, { page: 50, on_day: '2026-03-01' });
  assert.deepEqual(await order(), before);

  const done = await newBook('Já lido');
  await call('POST', `/books/${done.id}/quotes`, { text: 'Trecho de um livro fechado.' });
  await call('POST', `/books/${first.id}/quotes`, { text: 'Trecho do livro aberto.' });
  db.prepare('INSERT INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)').run(
    `wikiquote:page:v1:${first.title}`,
    JSON.stringify({ title: first.title, text: `Livro de Fulana de Tal.\n* "Citação publicada na fonte do livro."` }),
    Date.now() + 86_400_000,
  );
  const { quote } = (await call('GET', '/home')).json;
  assert.equal(quote.book.id, first.id);
  assert.equal(quote.text, 'Citação publicada na fonte do livro.');
  assert.equal(quote.source.name, 'Wikiquote');
  assert.deepEqual((await call('GET', '/home')).json.quote, quote);
});

test('edição de ISBN, sinopse e gêneros atualiza estante e fica protegida da Open Library', async () => {
  const genresRes = await call('GET', '/genres');
  assert.equal(genresRes.status, 200);
  assert.ok(genresRes.json.some((g) => g.id === 'scifi' && g.label === 'Ficção científica'));

  assert.equal((await call('POST', '/books', { title: 'ISBN Ruim', isbn: '123' })).status, 400);

  const created = await newBook('Livro Editável', {
    isbn: '978-85-359-0277-8',
    description: 'Sinopse inicial.',
    subjects: ['Literatura brasileira', 'Sertão'],
  });
  assert.equal(created.isbn, '9788535902778');
  assert.equal(created.cover, '/covers/isbn/9788535902778');

  await call('PUT', `/books/${created.id}/shelf`, { status: 'read' });
  let page = (await call('GET', `/books/${created.id}`)).json;
  assert.equal(page.book.description, 'Sinopse inicial.');
  assert.deepEqual(page.book.genres, ['brazilian']);
  assert.deepEqual(page.book.other_subjects, ['Sertão']);

  assert.equal((await call('PATCH', `/books/${created.id}`, { isbn: 'invalido' })).status, 400);

  const updated = await call('PATCH', `/books/${created.id}`, {
    isbn: '85-359-0277-X',
    description: 'Sinopse revisada pelo leitor.',
    subjects: ['Ficção científica', 'Mistério', 'Memória'],
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.isbn, '853590277X');

  page = (await call('GET', `/books/${created.id}`)).json;
  assert.equal(page.book.description, 'Sinopse revisada pelo leitor.');
  assert.deepEqual(page.book.genres, ['scifi', 'mystery']);
  assert.deepEqual(page.book.other_subjects, ['Memória']);

  const [onShelf] = (await call('GET', '/shelf?status=read&q=Livro Editável')).json;
  assert.deepEqual(onShelf.genres, ['scifi', 'mystery']);

  // Livro vindo da Open Library editado pelo usuário não perde sinopse/gêneros ao buscar detalhes.
  upsertFromOl({
    ol_key: 'OL999999W',
    title: 'Obra OL',
    title_is_pt: 1,
    original_title: null,
    subtitle: null,
    authors: ['Autora OL'],
    year: 2020,
    pages: 200,
    isbn: null,
    cover_id: null,
    subjects: [],
  });
  await call('PATCH', '/books/OL999999W', { description: '', subjects: [] });
  for (const [key, val] of [
    ['https://openlibrary.org/works/OL999999W.json', { title: 'Obra OL', description: 'Texto da OL', subjects: ['Fantasy'], covers: [42] }],
    ['https://openlibrary.org/works/OL999999W/ratings.json', { summary: { average: null, count: 0 } }],
    ['https://openlibrary.org/works/OL999999W/bookshelves.json', { counts: {} }],
  ]) {
    db.prepare('INSERT INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)').run(key, JSON.stringify(val), Date.now() + 86_400_000);
  }
  const olPage = (await call('GET', '/books/OL999999W')).json;
  assert.equal(olPage.book.description, null);
  assert.deepEqual(olPage.book.subjects, []);
  assert.equal(olPage.book.cover, '/covers/id/42');
});

test('parseCsv detecta ponto-e-vírgula automaticamente', () => {
  const rows = parseCsv('Título;Autor;Nota\r\n"A; B";Fulano;4,5\r\n');
  assert.deepEqual(rows, [{ Título: 'A; B', Autor: 'Fulano', Nota: '4,5' }]);
});

test('importa CSV do Skoob (formato Goodreads com Bookshelves e formato em português) sem duplicar', async () => {
  const skoobGr = `Title,Author,ISBN,ISBN13,My Rating,Number of Pages,Year Published,Date Read,Bookshelves,My Review
Skoob Um,Marina Autora,,9788500000101,"4,5",280,2021,15/08/2024,"lido, favoritos",Muito bom
Skoob Dois,Pedro Autor,,9788500000102,0,190,2022,,abandonei,
Skoob Tres,Lia Autora,,9788500000103,0,310,2023,,quero-ler,
`;
  const first = (await call('POST', '/import', skoobGr)).json;
  assert.equal(first.format, 'Skoob');
  assert.equal(first.books_added, 3);
  assert.equal(first.logs_added, 1);

  const again = (await call('POST', '/import', skoobGr)).json;
  assert.equal(again.books_added, 0);
  assert.equal(again.logs_added, 0);

  const [readBook] = (await call('GET', '/shelf?status=read&q=Skoob Um')).json;
  assert.equal(readBook.rating, 9);
  assert.equal(readBook.liked, true);
  assert.equal(readBook.last_finished, '2024-08-15');
  assert.equal((await call('GET', '/shelf?status=dropped&q=Skoob Dois')).json.length, 1);
  assert.equal((await call('GET', '/shelf?status=want&q=Skoob Tres')).json.length, 1);

  const skoobPt = `Título;Autor;ISBN;Páginas;Ano;Estante;Nota;Lido em;Resenha
Skoob Quatro;Clara Autora;9788500000104;215;2018;Lido;5;03/11/2025;Adorei
`;
  const ptRes = (await call('POST', '/import', skoobPt)).json;
  assert.equal(ptRes.format, 'Skoob');
  assert.equal(ptRes.books_added, 1);
  assert.equal(ptRes.logs_added, 1);
  const [ptBook] = (await call('GET', '/shelf?status=read&q=Skoob Quatro')).json;
  assert.equal(ptBook.rating, 10);
  assert.equal(ptBook.last_finished, '2025-11-03');
});

test('reimporta o próprio CSV do Orelha e restaura backup JSON completo de forma idempotente', async () => {
  const b1 = await newBook('Backup Um', {
    isbn: '9788500000201',
    description: 'Sinopse para backup.',
    subjects: ['Literatura brasileira', 'Sertão'],
    pages: 350,
    year: 2019,
  });
  const b2 = await newBook('Backup Dois', { pages: 180 });
  await call('POST', `/books/${b1.id}/logs`, {
    rating: 9,
    finished_on: '2025-07-10',
    started_on: '2025-07-01',
    review: 'Excelente leitura',
    spoilers: true,
    reread: true,
    format: 'paper',
    liked: true,
  });
  await call('POST', `/books/${b2.id}/progress`, { page: 45, on_day: '2025-07-12' });
  await call('POST', `/books/${b1.id}/quotes`, { text: 'Frase marcante do backup.', page: 123 });
  const list = (await call('POST', '/lists', { title: 'Lista do Backup', description: 'Top', ranked: true })).json;
  await call('POST', `/lists/${list.id}/items`, { book_id: b2.id });
  await call('POST', `/lists/${list.id}/items`, { book_id: b1.id });
  db.prepare('INSERT INTO favorites (slot, book_id, demo) VALUES (?, ?, 0)').run(2, b1.id);

  const exportedJson = (await call('GET', '/export.json')).json;
  const exportedCsv = (await call('GET', '/export.csv')).text;

  // Limpa as tabelas para simular restauração num banco zerado.
  db.exec('DELETE FROM lists; DELETE FROM books;');

  const restored = (await call('POST', '/import', JSON.stringify(exportedJson))).json;
  assert.equal(restored.format, 'Orelha (JSON)');
  assert.ok(restored.books_added >= 2);
  assert.ok(restored.logs_added >= 1);
  assert.ok(restored.quotes_added >= 1);
  assert.ok(restored.lists_added >= 1);

  const page1 = (await call('GET', `/books/${b1.id}`)).json;
  assert.equal(page1.book.description, 'Sinopse para backup.');
  assert.deepEqual(page1.book.genres, ['brazilian']);
  assert.equal(page1.book.liked, true);
  assert.equal(page1.logs[0].rating, 9);
  assert.equal(page1.logs[0].spoilers, true);
  assert.equal(page1.logs[0].reread, true);
  assert.equal(page1.logs[0].format, 'paper');
  assert.equal(page1.quotes[0].text, 'Frase marcante do backup.');
  assert.equal(page1.quotes[0].page, 123);
  assert.equal(db.prepare('SELECT slot FROM favorites WHERE book_id = ?').get(b1.id)?.slot, 2);

  const page2 = (await call('GET', `/books/${b2.id}`)).json;
  assert.equal(page2.book.status, 'reading');
  assert.equal(page2.book.current_page, 45);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM progress WHERE book_id = ?').get(b2.id).n, 1);

  const lists = (await call('GET', '/lists')).json;
  const restoredList = (await call('GET', `/lists/${lists.find((l) => l.title === 'Lista do Backup').id}`)).json;
  assert.equal(restoredList.ranked, true);
  assert.deepEqual(restoredList.books.map((b) => b.id), [b2.id, b1.id]);

  // Repetir a importação do mesmo JSON não duplica nada.
  const repeat = (await call('POST', '/import', JSON.stringify(exportedJson))).json;
  assert.equal(repeat.books_added, 0);
  assert.equal(repeat.logs_added, 0);
  assert.equal(repeat.quotes_added, 0);
  assert.equal(repeat.lists_added, 0);

  // Reimportar o próprio CSV exportado também é reconhecido e idempotente.
  db.exec(`DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;`);
  const csvRestored = (await call('POST', '/import', exportedCsv)).json;
  assert.equal(csvRestored.format, 'Orelha (CSV)');
  assert.ok(csvRestored.books_added >= 2);
  assert.ok(csvRestored.logs_added >= 1);
  const csvRepeat = (await call('POST', '/import', exportedCsv)).json;
  assert.equal(csvRepeat.books_added, 0);
  assert.equal(csvRepeat.logs_added, 0);

  // Recusa JSON inválido ou de outro formato.
  assert.equal((await call('POST', '/import', '{quebrado')).status, 400);
  assert.equal((await call('POST', '/import', JSON.stringify({ app: 'outro', books: [] }))).status, 400);
});

test('PATCH com ISBN inválido é atômico e alterar capa por ISBN limpa a cor anterior', async () => {
  const book = await newBook('Título Original', { isbn: '9788500000301' });
  await call('PATCH', `/books/${book.id}`, { color: '#112233' });
  assert.equal((await call('GET', `/books/${book.id}`)).json.book.color, '#112233');

  const bad = await call('PATCH', `/books/${book.id}`, { title: 'Não Deve Salvar', isbn: '123' });
  assert.equal(bad.status, 400);
  assert.equal((await call('GET', `/books/${book.id}`)).json.book.title, 'Título Original');

  const ok = await call('PATCH', `/books/${book.id}`, { isbn: '9788500000302' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.color, null);
});

test('CSV malformado rejeita aspas abertas; datas BR e reimportação de leituras manuais/sem data funcionam', async () => {
  assert.equal(normalizeDate('15/08/2024'), '2024-08-15');
  assert.equal(normalizeDate('31/02/2024'), null);
  assert.equal((await call('POST', '/import', 'Title,Author,Bookshelves\n"Aberto,Fulano,lido')).status, 400);

  // Duas leituras sem data de término no banco de origem -> export CSV -> reimportar no mesmo banco não duplica.
  const b = await newBook('Sem Data Duplo', { isbn: '9788500000401' });
  await call('POST', `/books/${b.id}/logs`, { rating: 6, review: 'Primeira vez' });
  await call('POST', `/books/${b.id}/logs`, { rating: 10, review: 'Segunda vez', reread: true });
  // Leitura concluída com started_on antigo não pode vazar para shelf.started_on ao importar.
  const bHist = await newBook('Histórico 2021', { isbn: '9788500000402' });
  await call('POST', `/books/${bHist.id}/logs`, { rating: 8, started_on: '2021-01-10', finished_on: '2021-02-01' });

  const csv = (await call('GET', '/export.csv')).text;
  const sameDb = (await call('POST', '/import', csv)).json;
  assert.equal(sameDb.logs_added, 0);
  assert.equal((await call('GET', `/books/${b.id}`)).json.logs.length, 2);

  // Em banco vazio, ambas as leituras sem data são preservadas e shelf.started_on fica nulo para livro lido.
  db.exec('DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;');
  const fresh = (await call('POST', '/import', csv)).json;
  assert.ok(fresh.logs_added >= 3);
  const [restoredDouble] = (await call('GET', '/shelf?status=read&q=Sem Data Duplo')).json;
  assert.equal((await call('GET', `/books/${restoredDouble.id}`)).json.logs.length, 2);
  const [restoredHist] = (await call('GET', '/shelf?status=read&q=Histórico 2021')).json;
  assert.equal(restoredHist.started_on, null);

  // Repetir a importação no banco recém-restaurado também não duplica.
  assert.equal((await call('POST', '/import', csv)).json.logs_added, 0);

  // Fallback de ISBN em CSV em português quando ISBN13 é inválido.
  const ptFallback = `Título;Autor;ISBN13;ISBN10;Estante\nFallback BR;Autora;N/A;8535902775;quero-ler\n`;
  assert.equal((await call('POST', '/import', ptFallback)).json.books_added, 1);
  const [fb] = (await call('GET', '/shelf?status=want&q=Fallback BR')).json;
  assert.equal(fb.isbn, '8535902775');
});

test('restauração JSON preserva identidades distintas, favoritos sem estante, cronologia, demo e user_edited', async () => {
  db.exec('DELETE FROM lists; DELETE FROM books;');

  // Dois volumes com mesmo prefixo antes de ":", dois logs idênticos sem data, duas listas homônimas,
  // livro favoritado sem estante, cronologia de notas sem finished_on, e um livro demo.
  const vol1 = await newBook('Coleção: Volume I', { authors: 'Ana', isbn: '9788500000501' });
  const vol2 = await newBook('Coleção: Volume II', { authors: 'Ana', isbn: '9788500000502' });
  const favOnly = await newBook('Só Favorito');
  db.prepare('INSERT INTO favorites (slot, book_id, demo) VALUES (?, ?, 0)').run(1, favOnly.id);

  await call('POST', `/books/${vol1.id}/logs`, { rating: 4 });
  await call('POST', `/books/${vol1.id}/logs`, { rating: 4 });
  // Leitura antiga (nota 4) vs mais recente (nota 10), ambas sem finished_on:
  db.prepare(`INSERT INTO logs (book_id, rating, created_at) VALUES (?, 4, '2024-01-01 10:00:00')`).run(vol2.id);
  db.prepare(`INSERT INTO logs (book_id, rating, created_at) VALUES (?, 10, '2025-06-01 10:00:00')`).run(vol2.id);
  await call('PUT', `/books/${vol2.id}/shelf`, { status: 'read' });

  const l1 = (await call('POST', '/lists', { title: 'Mesmo Nome', description: 'Primeira', ranked: true })).json;
  const l2 = (await call('POST', '/lists', { title: 'Mesmo Nome', description: 'Segunda', ranked: false })).json;
  await call('POST', `/lists/${l1.id}/items`, { book_id: vol1.id });
  await call('POST', `/lists/${l2.id}/items`, { book_id: vol2.id });

  const demoBook = await newBook('Livro Exemplo');
  db.prepare(`INSERT INTO shelf (book_id, status, demo) VALUES (?, 'want', 1)`).run(demoBook.id);

  // Livro vindo da OL editado pelo usuário no backup.
  upsertFromOl({
    ol_key: 'OL777777W', title: 'Original OL', title_is_pt: 0, original_title: null, subtitle: null,
    authors: ['Autor'], year: 2000, pages: 150, isbn: null, cover_id: 99, subjects: ['Fantasy'],
  });
  await call('PATCH', '/books/OL777777W', { title: 'Título Editado', subjects: ['Mistério'] });
  await call('PUT', '/books/OL777777W/shelf', { status: 'read' });

  const backup = (await call('GET', '/export.json')).json;
  assert.ok(backup.books.some((b) => b.id === favOnly.id), 'livro só em favorites entra no export');

  // Limpa banco e coloca apenas o cache não-editado da OL para OL777777W.
  db.exec('DELETE FROM lists; DELETE FROM books;');
  upsertFromOl({
    ol_key: 'OL777777W', title: 'Original OL', title_is_pt: 0, original_title: null, subtitle: null,
    authors: ['Autor'], year: 2000, pages: 150, isbn: null, cover_id: 99, subjects: ['Fantasy'],
  });

  const restored = (await call('POST', '/import', JSON.stringify(backup))).json;
  assert.equal(restored.skipped, 0);
  assert.equal((await call('GET', `/books/${vol1.id}`)).json.logs.length, 2);
  assert.equal((await call('GET', `/books/${vol2.id}`)).json.book.rating, 10);
  assert.equal(db.prepare('SELECT slot FROM favorites WHERE book_id = ?').get(favOnly.id)?.slot, 1);
  assert.equal((await call('GET', '/lists')).json.filter((l) => l.title === 'Mesmo Nome').length, 2);
  assert.equal((await call('GET', '/home')).json.demo, true);

  // A edição do backup prevalece sobre o cache não editado da OL.
  const olRestored = (await call('GET', '/books/OL777777W')).json;
  assert.equal(olRestored.book.title, 'Título Editado');
  assert.deepEqual(olRestored.book.subjects, ['Mistério']);

  // Segunda importação do mesmo backup é idempotente.
  const second = (await call('POST', '/import', JSON.stringify(backup))).json;
  assert.equal(second.books_added, 0);
  assert.equal(second.logs_added, 0);
  assert.equal(second.lists_added, 0);

  // Se o leitor limpar sinopse/assuntos localmente (user_edited = 1), restaurar um backup antigo não repõe.
  await call('PATCH', `/books/${vol1.id}`, { description: '', subjects: [] });
  await call('POST', '/import', JSON.stringify({
    ...backup,
    books: backup.books.map((b) => (b.id === vol1.id ? { ...b, description: 'Voltou?', subjects: '["Fantasia"]' } : b)),
  }));
  const afterLocalClear = (await call('GET', `/books/${vol1.id}`)).json;
  assert.equal(afterLocalClear.book.description, null);
  assert.deepEqual(afterLocalClear.book.subjects, []);

  // Referências órfãs (ex.: favorito de backup antigo sem livro) são contabilizadas em skipped.
  const orphan = (await call('POST', '/import', JSON.stringify({
    app: 'orelha',
    books: [],
    favorites: [{ slot: 4, book_id: 'inexistente' }],
    lists: [{ title: 'Lista sem ID' }],
    list_items: [{ book_id: vol1.id, position: 0 }],
  }))).json;
  assert.equal(orphan.skipped, 2);

  // Enriquecimento em segundo plano respeita user_edited = 1 (não apaga subjects do leitor).
  const imp = await newBook('Importado Editado', { subjects: ['Terror'] });
  db.prepare(`UPDATE books SET source = 'import', details_at = NULL, ol_key = NULL WHERE id = ?`).run(imp.id);
  const fields = 'key,title,subtitle,author_name,first_publish_year,cover_i,number_of_pages_median,isbn,subject,editions,editions.title,editions.cover_i,editions.language,editions.isbn,ratings_average,ratings_count,readinglog_count,author_alternative_name';
  for (const [q, limit] of [['Importado Editado Fulana de Tal', '20'], ['Importado Editado Fulana de Tal language:por', '15']]) {
    const params = new URLSearchParams({ q, limit, fields, lang: 'por' });
    db.prepare('INSERT OR REPLACE INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)').run(
      `https://openlibrary.org/search.json?${params}`,
      JSON.stringify({ docs: [{ key: '/works/OL888888W', title: 'Importado Editado', author_name: ['Fulana de Tal'], cover_i: 55, subject: ['Fantasy'] }] }),
      Date.now() + 86_400_000,
    );
  }
  delete process.env.ORELHA_NO_ENRICH;
  try {
    await enrichImported();
  } finally {
    process.env.ORELHA_NO_ENRICH = '1';
  }
  const enrichedRow = db.prepare('SELECT ol_key, subjects, cover_id, details_at FROM books WHERE id = ?').get(imp.id);
  assert.equal(enrichedRow.ol_key, null);
  assert.deepEqual(JSON.parse(enrichedRow.subjects), ['Terror']);
  assert.equal(enrichedRow.cover_id, 55);
  assert.ok(enrichedRow.details_at);
});

test('enrichImported mantém modo completo e recupera de 503 em language:por; /api/import descarta anos absurdos', async (t) => {
  // 1) Importação CSV e JSON descarta anos acima do teto sem rejeitar o arquivo.
  const csvRes = await call('POST', '/import', 'Título,Autor,Ano,Status\nLivro Ano Absurdo CSV,Autora CSV,99999,Quero ler\n');
  assert.equal(csvRes.status, 200);
  const csvRow = db.prepare('SELECT year FROM books WHERE title = ?').get('Livro Ano Absurdo CSV');
  assert.equal(csvRow.year, null);

  const jsonRes = await call('POST', '/import', JSON.stringify({
    app: 'orelha',
    version: 1,
    books: [{
      id: 'm_absurd_year_json',
      title: 'HQ Ano Absurdo JSON',
      authors: '["Autora JSON"]',
      year: 88888,
      media_type: 'comic',
      comic_format: 'tpb',
      series_name: 'Série Teste',
      series_year: 99999,
      source: 'manual',
    }],
  }));
  assert.equal(jsonRes.status, 200);
  const jsonRow = db.prepare('SELECT year, series_year FROM books WHERE id = ?').get('m_absurd_year_json');
  assert.equal(jsonRow.year, null);
  assert.equal(jsonRow.series_year, null);

  // 2) enrichImported com 503 temporário em language:por continua casando o título em português.
  db.exec('DELETE FROM api_cache');
  db.prepare(`UPDATE books SET details_at = '2026-01-01' WHERE source = 'import' AND details_at IS NULL`).run();
  const lotr = await newBook('O Senhor dos Anéis', { authors: 'J. R. R. Tolkien' });
  db.prepare(`UPDATE books SET source = 'import', details_at = NULL, ol_key = NULL, user_edited = 0 WHERE id = ?`).run(lotr.id);

  let ptAttempts = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.startsWith('https://openlibrary.org/search.json')) {
      const q = new URL(s).searchParams.get('q') || '';
      if (q.includes('language:por')) {
        ptAttempts++;
        if (ptAttempts === 1) return new Response('', { status: 503 });
        return Response.json({
          docs: [{
            key: '/works/OL27448W',
            title: 'The Lord of the Rings',
            author_name: ['J. R. R. Tolkien'],
            first_publish_year: 1954,
            editions: { docs: [{ title: 'O Senhor dos Anéis', language: ['por'], cover_i: 777 }] },
          }],
        });
      }
      return Response.json({
        docs: [{
          key: '/works/OL27448W',
          title: 'The Lord of the Rings',
          author_name: ['J. R. R. Tolkien'],
          first_publish_year: 1954,
          editions: { docs: [{ title: 'O Senhor dos Anéis', language: ['por'], cover_i: 777 }] },
        }],
      });
    }
    return new Response('', { status: 404 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  delete process.env.ORELHA_NO_ENRICH;
  try {
    await enrichImported({ delayMs: 0 });
  } finally {
    process.env.ORELHA_NO_ENRICH = '1';
  }
  const enrichedLotr = db.prepare('SELECT ol_key, cover_id, year, details_at FROM books WHERE id = ?').get(lotr.id);
  assert.equal(ptAttempts, 2, 'language:por no modo de fundo faz retry em 503');
  assert.equal(enrichedLotr.ol_key, 'OL27448W');
  assert.equal(enrichedLotr.cover_id, 777);
  assert.equal(enrichedLotr.year, 1954);
  assert.equal(enrichedLotr.details_at, null);
});

test('reserva IDs do backup no fallback por ISBN, preserva títulos não latinos, edições pós-CSV, releitura e 13+ autores', async () => {
  db.exec('DELETE FROM lists; DELETE FROM books;');

  // 1) Dois livros no backup com o mesmo ISBN, sendo que só o segundo (B) existe no destino.
  const bookA = await newBook('Edição A', { authors: 'Autora A', isbn: '9788500000601' });
  const bookB = await newBook('Edição B', { authors: 'Autora B', isbn: '9788500000601' });
  await call('POST', `/books/${bookA.id}/logs`, { rating: 6, review: 'Resenha de A', finished_on: '2025-01-01' });
  await call('POST', `/books/${bookB.id}/logs`, { rating: 10, review: 'Resenha de B', finished_on: '2025-02-01' });

  // 2) Coletânea com 13 autores preservada no round-trip JSON e CSV.
  const manyAuthors = Array.from({ length: 13 }, (_, i) => `Autora ${i + 1}`).join(', ');
  const anthology = await newBook('Coletânea 13', { authors: manyAuthors });
  await call('PUT', `/books/${anthology.id}/shelf`, { status: 'want' });

  const backup = (await call('GET', '/export.json')).json;
  // Remove A e coletânea, deixando apenas B no destino.
  db.prepare('DELETE FROM books WHERE id IN (?, ?)').run(bookA.id, anthology.id);

  const res = (await call('POST', '/import', JSON.stringify(backup))).json;
  assert.equal(res.books_added, 2);
  assert.equal((await call('GET', `/books/${bookA.id}`)).json.logs[0].review, 'Resenha de A');
  assert.equal((await call('GET', `/books/${bookB.id}`)).json.logs.length, 1);
  assert.equal((await call('GET', `/books/${bookB.id}`)).json.logs[0].review, 'Resenha de B');
  assert.equal((await call('GET', `/books/${anthology.id}`)).json.book.authors.length, 13);
  assert.equal((await call('POST', '/import', JSON.stringify(backup))).json.logs_added, 0);

  // 3) Reimportar CSV do Goodreads após editar a nota localmente não duplica nem reverte a nota.
  const gr = `Book Id,Title,Author,Additional Authors,ISBN,ISBN13,My Rating,Number of Pages,Year Published,Original Publication Year,Date Read,Bookshelves,Exclusive Shelf,My Review,Spoiler,Read Count
9,Editado Local,Autora GR,,,,4,200,2020,2020,2025/03/01,,read,,,1
`;
  assert.equal((await call('POST', '/import', gr)).json.logs_added, 1);
  const [grBook] = (await call('GET', '/shelf?status=read&q=Editado Local')).json;
  const grPage = (await call('GET', `/books/${grBook.id}`)).json;
  await call('PATCH', `/logs/${grPage.logs[0].id}`, { rating: 10, finished_on: '2025-03-01' });
  assert.equal((await call('POST', '/import', gr)).json.logs_added, 0);
  assert.equal((await call('GET', `/books/${grBook.id}`)).json.book.rating, 10);

  // 4) Título em escrita não latina (japonês) sem ISBN não duplica ao reimportar.
  const jp = `Title,Author,Bookshelves,Date Read\n新雪,藤沢周平,read,2025-04-01\n`;
  assert.equal((await call('POST', '/import', jp)).json.books_added, 1);
  const jpAgain = (await call('POST', '/import', jp)).json;
  assert.equal(jpAgain.books_added, 0);
  assert.equal(jpAgain.logs_added, 0);

  // 5) Livro lido em 2021 e relido em 2026: CSV do Orelha não copia 2021 para shelf.started_on.
  const rereadBook = await newBook('Releitura 2026', { isbn: '9788500000602' });
  await call('POST', `/books/${rereadBook.id}/logs`, { rating: 8, started_on: '2021-01-05', finished_on: '2021-01-20' });
  await call('PUT', `/books/${rereadBook.id}/shelf`, { status: 'reading', started_on: '2026-11-21' });
  const rereadCsv = (await call('GET', '/export.csv')).text;
  db.exec('DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;');
  await call('POST', '/import', rereadCsv);
  const [restoredReread] = (await call('GET', '/shelf?status=reading&q=Releitura 2026')).json;
  assert.notEqual(restoredReread.started_on, '2021-01-05');
  assert.equal((await call('GET', `/books/${restoredReread.id}`)).json.logs[0].started_on, '2021-01-05');

  // 6) import_key colidindo entre duas edições (mesma Date Read, ISBNs diferentes):
  //    a) no JSON, o log da edição restaurada é preservado;
  //    b) no CSV, a segunda edição recebe chave estável escopada e preserva edições locais.
  db.exec('DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;');
  const ed1Csv = `Title,Author,ISBN13,Date Read,Bookshelves,My Rating,My Review\nMesmo Título,Autora X,9788500000701,2025/05/10,read,4,Resenha Ed1\n`;
  const ed2Csv = `Title,Author,ISBN13,Date Read,Bookshelves,My Rating,My Review\nMesmo Título,Autora X,9788500000702,2025/05/10,read,5,Resenha Ed2\n`;
  await call('POST', '/import', ed1Csv);
  const ed1Backup = (await call('GET', '/export.json')).json;
  db.exec('DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;');
  await call('POST', '/import', ed2Csv);
  const ed2Key = db.prepare('SELECT import_key FROM logs LIMIT 1').get().import_key;
  assert.equal(ed1Backup.logs[0].import_key, ed2Key, 'as duas edições devem gerar a mesma import_key');
  const mergedEd = (await call('POST', '/import', JSON.stringify(ed1Backup))).json;
  assert.equal(mergedEd.books_added, 1);
  assert.equal(mergedEd.logs_added, 1);
  const restoredEd1 = (await call('GET', `/books/${ed1Backup.books[0].id}`)).json;
  assert.equal(restoredEd1.logs.length, 1);
  assert.equal(restoredEd1.logs[0].review, 'Resenha Ed1');

  // Colisão no mesmo CSV com duas edições + edição local na 2ª edição + reimportar só a 2ª edição não duplica.
  db.exec('DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;');
  const bothEdCsv = `Title,Author,ISBN13,Date Read,Bookshelves,My Rating,My Review
Mesmo Título,Autora X,9788500000701,2025/05/10,read,4,Resenha Ed1
Mesmo Título,Autora X,9788500000702,2025/05/10,read,5,Resenha Ed2
`;
  await call('POST', '/import', bothEdCsv);
  const ed2Book = db.prepare('SELECT id FROM books WHERE isbn = ?').get('9788500000702');
  const ed2Log = db.prepare('SELECT id, import_key FROM logs WHERE book_id = ?').get(ed2Book.id);
  assert.ok(ed2Log.import_key, 'segunda edição recebe chave estável escopada');
  await call('PATCH', `/logs/${ed2Log.id}`, { rating: 6, finished_on: '2025-05-10', review: 'Editada' });
  assert.equal((await call('POST', '/import', ed2Csv)).json.logs_added, 0);
  assert.equal((await call('GET', `/books/${ed2Book.id}`)).json.logs[0].review, 'Editada');

  // 7) Dois CSVs com leituras sem data distintas (resenhas/releitura diferentes) mantêm ambas,
  //    registro legado com resenha editada não duplica, mas uma releitura sem data no mesmo livro é importada.
  const csvA = `Título,Autores,ISBN,Status,Nota,Releitura,Resenha\nSem Data Mix,Autora Y,9788500000703,read,4,,Primeira\n`;
  const csvB = `Título,Autores,ISBN,Status,Nota,Releitura,Resenha\nSem Data Mix,Autora Y,9788500000703,read,5,sim,Segunda\n`;
  assert.equal((await call('POST', '/import', csvA)).json.logs_added, 1);
  assert.equal((await call('POST', '/import', csvB)).json.logs_added, 1);
  assert.equal((await call('POST', '/import', csvB)).json.logs_added, 0);

  const { createHash } = await import('node:crypto');
  const legacyBook = await newBook('Legado Sem Data', { authors: 'Autora Z', isbn: '9788500000704' });
  const legacyKey = createHash('sha1').update('legado sem data|autora z|').digest('hex');
  db.prepare(`INSERT INTO logs (book_id, rating, review, import_key) VALUES (?, 8, 'Editada no Orelha', ?)`).run(legacyBook.id, legacyKey);
  await call('PUT', `/books/${legacyBook.id}/shelf`, { status: 'read' });
  const legacyCsv = `Title,Author,ISBN13,Bookshelves,My Rating,My Review\nLegado Sem Data,Autora Z,9788500000704,read,4,Resenha original\n`;
  assert.equal((await call('POST', '/import', legacyCsv)).json.logs_added, 0);
  assert.equal((await call('GET', `/books/${legacyBook.id}`)).json.logs[0].review, 'Editada no Orelha');
  // Releitura sem data no livro com registro legado não é engolida pela chave legada.
  const legacyRereadCsv = `Título,Autores,ISBN,Status,Nota,Releitura,Resenha\nLegado Sem Data,Autora Z,9788500000704,read,5,sim,Releitura nova\n`;
  assert.equal((await call('POST', '/import', legacyRereadCsv)).json.logs_added, 1);
  assert.equal((await call('GET', `/books/${legacyBook.id}`)).json.logs.length, 2);

  // 8) Log histórico sem data/nota/resenha (só releitura/formato) sobrevive no CSV do Orelha sem vazar started_on.
  const histOnly = await newBook('Histórico Sem Nota', { isbn: '9788500000705' });
  await call('POST', `/books/${histOnly.id}/logs`, { started_on: '2020-01-01', reread: true, format: 'paper' });
  await call('PUT', `/books/${histOnly.id}/shelf`, { status: 'reading', started_on: '2026-11-21' });
  const histCsv = (await call('GET', '/export.csv')).text;
  db.exec('DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;');
  await call('POST', '/import', histCsv);
  const [restoredHistOnly] = (await call('GET', '/shelf?status=reading&q=Histórico Sem Nota')).json;
  assert.notEqual(restoredHistOnly.started_on, '2020-01-01');
  const histPage = (await call('GET', `/books/${restoredHistOnly.id}`)).json;
  assert.equal(histPage.logs.length, 1);
  assert.equal(histPage.logs[0].started_on, '2020-01-01');
  assert.equal(histPage.logs[0].format, 'paper');

  // 9) Marcas/acentos distinguem livros (パン vs バン, Vovó vs Vovô), enquanto NFC/NFD/misto equivalem.
  db.exec('DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;');
  const pan = await newBook('パン', { authors: '佐藤' });
  await call('POST', `/books/${pan.id}/logs`, { rating: 8, review: 'Sobre pão' });
  const panBackup = (await call('GET', '/export.json')).json;
  db.exec('DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;');
  const ban = await newBook('バン', { authors: '佐藤' });
  await call('POST', `/books/${ban.id}/logs`, { rating: 6, review: 'Sobre van' });
  const panMerged = (await call('POST', '/import', JSON.stringify(panBackup))).json;
  assert.equal(panMerged.books_added, 1);
  assert.equal((await call('GET', `/books/${ban.id}`)).json.logs.length, 1);
  assert.equal((await call('GET', `/books/${pan.id}`)).json.logs[0].review, 'Sobre pão');
  const nfdCsv = `Title,Author,Bookshelves,Date Read\n${'パン'.normalize('NFD')},佐藤,read,2025-05-01\n`;
  assert.equal((await call('POST', '/import', nfdCsv)).json.books_added, 0);
  const mixedCsv = `Title,Author,Bookshelves,Date Read\nCaf\u00e9 com cha\u0301,Autora Mista,read,2025-06-01\n`;
  const nfcCsv = `Title,Author,Bookshelves,Date Read\nCaf\u00e9 com ch\u00e1,Autora Mista,read,2025-06-01\n`;
  assert.equal((await call('POST', '/import', mixedCsv)).json.books_added, 1);
  assert.equal((await call('POST', '/import', nfcCsv)).json.books_added, 0);
  const accentsCsv = `Title,Author,Bookshelves,My Review\nVovó,Autora Acento,read,Resenha Vovó\nVovô,Autora Acento,read,Resenha Vovô\n`;
  assert.equal((await call('POST', '/import', accentsCsv)).json.books_added, 2);

  // 10) Restauração parcial com duas listas homônimas idênticas preserva a sobrevivente sem misturar itens.
  db.exec('DELETE FROM list_items; DELETE FROM lists;');
  const itemA = await newBook('Item Lista A');
  const itemB = await newBook('Item Lista B');
  const la = (await call('POST', '/lists', { title: 'Iguais', description: 'Mesma', ranked: false })).json;
  const lb = (await call('POST', '/lists', { title: 'Iguais', description: 'Mesma', ranked: false })).json;
  db.prepare(`UPDATE lists SET created_at = '2025-01-01 12:00:00' WHERE id IN (?, ?)`).run(la.id, lb.id);
  await call('POST', `/lists/${la.id}/items`, { book_id: itemA.id });
  await call('POST', `/lists/${lb.id}/items`, { book_id: itemB.id });
  const listsBackup = (await call('GET', '/export.json')).json;
  await call('DELETE', `/lists/${la.id}`);
  await call('POST', '/import', JSON.stringify(listsBackup));
  const surviving = (await call('GET', `/lists/${lb.id}`)).json;
  assert.deepEqual(surviving.books.map((b) => b.id), [itemB.id]);
  const allSame = (await call('GET', '/lists')).json.filter((l) => l.title === 'Iguais');
  assert.equal(allSame.length, 2);
  const recreated = (await call('GET', `/lists/${allSame.find((l) => l.id !== lb.id).id}`)).json;
  assert.deepEqual(recreated.books.map((b) => b.id), [itemA.id]);

  // Em banco vazio com IDs de lista > 1 (ex.: 2 e 3), repetir a restauração preserva os IDs e não mistura itens.
  db.exec(`DELETE FROM list_items; DELETE FROM lists; DELETE FROM sqlite_sequence WHERE name = 'lists';`);
  await call('POST', '/import', JSON.stringify(listsBackup));
  await call('POST', '/import', JSON.stringify(listsBackup));
  assert.deepEqual((await call('GET', `/lists/${la.id}`)).json.books.map((b) => b.id), [itemA.id]);
  assert.deepEqual((await call('GET', `/lists/${lb.id}`)).json.books.map((b) => b.id), [itemB.id]);
});

test('números agregam gêneros, formatos, páginas, releituras, favoritos do período e abandonos por ano e Sempre', async () => {
  db.exec('DELETE FROM lists; DELETE FROM books;');

  // Livro com múltiplos gêneros (Literatura brasileira + Realismo mágico), relido em outro ano com outra nota.
  const multi = await newBook('Sertão Mágico', {
    authors: 'Autora A',
    pages: 300,
    year: 1985,
    subjects: ['Brazilian fiction', 'Magical realism', 'Assunto solto'],
  });
  // Livro de ficção científica sem formato definido em 2022, e outro com formato áudio em 2023.
  const scifi = await newBook('Planeta Sem Formato', {
    authors: 'Autor B',
    pages: 200,
    year: 1995,
    subjects: ['Science fiction'],
  });
  // Livro sem assuntos nem formato nem páginas, lido em 2022 sem nota e relido em 2023 com nota 10 e depois nota 4.
  const bare = await newBook('Sem Metadados', { authors: 'Autora C', pages: null, subjects: [] });

  await call('POST', `/books/${multi.id}/logs`, { rating: 6, finished_on: '2022-02-10', format: 'paper' });
  await call('POST', `/books/${scifi.id}/logs`, { rating: 9, finished_on: '2022-02-20', format: null });
  await call('POST', `/books/${bare.id}/logs`, { rating: null, finished_on: '2022-05-01', format: null });

  // Em 2023: bare recebe 5 estrelas em janeiro e 2 estrelas em dezembro; multi recebe 4 estrelas em fevereiro.
  // O ranking de favoritos de 2023 deve manter a maior nota de bare (10) acima de multi (8).
  await call('POST', `/books/${bare.id}/logs`, { rating: 10, finished_on: '2023-01-15', format: 'audio', reread: true });
  await call('POST', `/books/${multi.id}/logs`, { rating: 8, finished_on: '2023-02-15', format: 'ebook', reread: true });
  await call('POST', `/books/${bare.id}/logs`, { rating: 4, finished_on: '2023-12-01', format: 'audio', reread: true });

  // Abandono -> retomada -> novo abandono em outro ano no mesmo livro + abandono antigo sem data (legado).
  const dropCycle = await newBook('Abandonado Duas Vezes');
  const legacyDrop = await newBook('Abandono Antigo');

  await call('PUT', `/books/${dropCycle.id}/shelf`, { status: 'dropped', dropped_on: '2021-11-03' });
  // Salvar o mesmo status ou curtir não duplica o evento de abandono.
  await call('PUT', `/books/${dropCycle.id}/shelf`, { status: 'dropped' });
  await call('PUT', `/books/${dropCycle.id}/shelf`, { liked: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM drops WHERE book_id = ?').get(dropCycle.id).n, 1);

  // Retomar leitura preserva o evento de 2021; abandonar novamente em 2023 registra um segundo evento.
  await call('PUT', `/books/${dropCycle.id}/shelf`, { status: 'reading' });
  assert.equal((await call('GET', '/stats?year=2021')).json.dropped, 1);
  assert.ok((await call('GET', '/stats?year=2021')).json.years.includes(2021));

  await call('PUT', `/books/${dropCycle.id}/shelf`, { status: 'dropped', dropped_on: '2023-04-12' });
  await call('PUT', `/books/${dropCycle.id}/shelf`, { status: 'dropped' });
  // Mesmo após concluir ou mudar o status depois, os abandonos históricos de 2021 e 2023 permanecem.
  await call('PUT', `/books/${dropCycle.id}/shelf`, { status: 'want' });

  // Registro antigo sem evento em `drops`: não recebe data ao salvar o mesmo status nem ao curtir.
  db.prepare(`INSERT INTO shelf (book_id, status) VALUES (?, 'dropped')`).run(legacyDrop.id);
  await call('PUT', `/books/${legacyDrop.id}/shelf`, { status: 'dropped' });
  await call('PUT', `/books/${legacyDrop.id}/shelf`, { liked: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM drops WHERE book_id = ?').get(legacyDrop.id).n, 0);

  // 2022: 3 leituras, 500 páginas, 0 abandonos, apenas 1 registro com formato (paper), gêneros com sobreposição.
  const s2022 = (await call('GET', '/stats?year=2022')).json;
  assert.equal(s2022.books, 3);
  assert.equal(s2022.pages, 500);
  assert.equal(s2022.rereads, 0);
  assert.equal(s2022.dropped, 0);
  assert.equal(s2022.months[1].books, 2);
  assert.equal(s2022.months[1].pages, 500);
  assert.deepEqual(s2022.formats, [{ id: 'paper', label: 'Papel', books: 1, pages: 300 }]);
  assert.deepEqual(
    s2022.decades.map((d) => [d.decade, d.count, d.books.map((b) => b.title)]),
    [
      [1980, 1, ['Sertão Mágico']],
      [1990, 1, ['Planeta Sem Formato']],
    ],
  );
  assert.deepEqual(
    s2022.genres.map((g) => [g.id, g.books, g.pages]),
    [
      ['brazilian', 1, 300],
      ['magic-realism', 1, 300],
      ['scifi', 1, 200],
    ],
  );
  // Favoritos de 2022 usam a nota de 2022: scifi (9) vem antes de multi (6), e bare (sem nota em 2022) fica fora.
  assert.deepEqual(s2022.top.map((b) => [b.id, b.rating]), [[scifi.id, 9], [multi.id, 6]]);

  // 2023: 3 releituras, 1 abandono datado em 2023, e favoritos preservam a maior nota de bare (10) acima de multi (8).
  const s2023 = (await call('GET', '/stats?year=2023')).json;
  assert.equal(s2023.books, 3);
  assert.equal(s2023.rereads, 3);
  assert.equal(s2023.dropped, 1);
  assert.deepEqual(
    s2023.formats.map((f) => [f.id, f.label, f.books, f.pages]),
    [['audio', 'Áudio', 2, 0], ['ebook', 'E-book', 1, 300]],
  );
  assert.deepEqual(s2023.top.map((b) => [b.id, b.rating, b.last_finished]), [[bare.id, 10, '2023-01-15'], [multi.id, 8, '2023-02-15']]);

  // 2021: ano que só tem abandono aparece em `years` e retorna books=0 com dropped=1 mesmo após retomada.
  const s2021 = (await call('GET', '/stats?year=2021')).json;
  assert.ok(s2021.years.includes(2021));
  assert.equal(s2021.books, 0);
  assert.equal(s2021.dropped, 1);
  assert.deepEqual(s2021.genres, []);
  assert.deepEqual(s2021.formats, []);

  // Sempre: soma todos os anos, inclui os 2 abandonos datados + 1 legado sem data (= 3).
  const all = (await call('GET', '/stats?year=all')).json;
  assert.equal(all.books, 6);
  assert.equal(all.unique_books, 3);
  assert.equal(all.pages, 800);
  assert.equal(all.rereads, 3);
  assert.equal(all.dropped, 3);
  assert.deepEqual(
    all.by_year.map((y) => [y.year, y.books, y.pages]),
    [[2021, 0, 0], [2022, 3, 500], [2023, 3, 300]],
  );
  assert.deepEqual(
    all.genres.map((g) => [g.id, g.books, g.pages]),
    [
      ['brazilian', 2, 600],
      ['magic-realism', 2, 600],
      ['scifi', 1, 200],
    ],
  );
  assert.deepEqual(
    all.formats.map((f) => [f.id, f.books, f.pages]),
    [['audio', 2, 0], ['paper', 1, 300], ['ebook', 1, 300]],
  );

  // Backup JSON preserva todos os eventos em `drops` de forma idempotente sem inventar data para o legado.
  const backup = (await call('GET', '/export.json')).json;
  assert.equal(backup.drops.length, 2);
  db.exec(`DELETE FROM drops; DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;`);
  await call('POST', '/import', JSON.stringify(backup));
  await call('POST', '/import', JSON.stringify(backup));
  assert.equal((await call('GET', '/stats?year=2021')).json.dropped, 1);
  assert.equal((await call('GET', '/stats?year=2023')).json.dropped, 1);
  assert.equal((await call('GET', '/stats?year=all')).json.dropped, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM drops WHERE book_id = ? AND dropped_on IS NOT NULL').get(legacyDrop.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM drops WHERE book_id = ? AND dropped_on IS NULL').get(legacyDrop.id).n, 1);

  // Abandono legado -> retomada -> abandono datado em 2025: mantém o legado em Sempre (total +1) e conta 2025 sem criar ano inválido.
  await call('PUT', `/books/${legacyDrop.id}/shelf`, { status: 'reading' });
  assert.equal((await call('GET', '/stats?year=all')).json.dropped, 3);
  await call('PUT', `/books/${legacyDrop.id}/shelf`, { status: 'dropped', dropped_on: '2025-06-10' });
  const s2025 = (await call('GET', '/stats?year=2025')).json;
  assert.equal(s2025.dropped, 1);
  assert.deepEqual(s2025.years, [2025, 2023, 2022, 2021]);
  assert.equal((await call('GET', '/stats?year=all')).json.dropped, 4);

  // Exportar e restaurar JSON preserva tanto o evento legado (dropped_on = null) quanto o datado de 2025, sem duplicar nem criar ano extra.
  const legacyCycleBackup = (await call('GET', '/export.json')).json;
  db.exec(`DELETE FROM drops; DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;`);
  await call('POST', '/import', JSON.stringify(legacyCycleBackup));
  await call('POST', '/import', JSON.stringify(legacyCycleBackup));
  const afterCycle = (await call('GET', '/stats?year=all')).json;
  assert.equal(afterCycle.dropped, 4);
  assert.deepEqual(afterCycle.years, [2025, 2023, 2022, 2021]);
  assert.equal((await call('GET', '/stats?year=2025')).json.dropped, 1);

  // Backup no formato anterior (`shelf[].dropped_on` sem a chave `drops`): recupera a data no livro remapeado
  // e concilia em ambas as ordens com o backup migrado da mesma biblioteca sem duplicar.
  db.exec(`DELETE FROM drops; DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;`);
  const oldFormatBackup = {
    app: 'orelha',
    books: [{ id: 'old_drop_1', title: 'Backup Anterior', authors: ['Autora'] }],
    shelf: [{ book_id: 'old_drop_1', status: 'dropped', dropped_on: '2021-02-03' }],
    logs: [],
  };
  const oldMigratedBackup = {
    app: 'orelha',
    books: [{ id: 'old_drop_1', title: 'Backup Anterior', authors: ['Autora'] }],
    shelf: [{ book_id: 'old_drop_1', status: 'dropped', dropped_on: '2021-02-03' }],
    drops: [{ book_id: 'old_drop_1', dropped_on: '2021-02-03', created_at: '2026-11-22 10:00:00' }],
    logs: [],
  };
  const oldRes = (await call('POST', '/import', JSON.stringify(oldFormatBackup))).json;
  assert.equal(oldRes.skipped, 0);
  await call('POST', '/import', JSON.stringify(oldFormatBackup));
  await call('POST', '/import', JSON.stringify(oldMigratedBackup));
  const sOld2021 = (await call('GET', '/stats?year=2021')).json;
  assert.equal(sOld2021.dropped, 1);
  assert.ok(sOld2021.years.includes(2021));

  // Ordem inversa (migrado -> formato anterior) também mantém exatamente 1 abandono em 2021.
  db.exec(`DELETE FROM drops; DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;`);
  await call('POST', '/import', JSON.stringify(oldMigratedBackup));
  await call('POST', '/import', JSON.stringify(oldFormatBackup));
  assert.equal((await call('GET', '/stats?year=2021')).json.dropped, 1);
  assert.equal((await call('GET', '/stats?year=all')).json.dropped, 1);

  // Backup de c125ac2 (`drops: []` + estante `dropped`) importado duas vezes sobre livro local já em `reading`:
  // mantém o status local `reading`, preserva 1 abandono sem data em Sempre e não cria ano no seletor.
  db.exec(`DELETE FROM drops; DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;`);
  const readingLocal = await newBook('Retomado Local', { authors: 'Autora Local', isbn: '9788500000801' });
  await call('PUT', `/books/${readingLocal.id}/shelf`, { status: 'reading' });
  const c125Backup = {
    app: 'orelha',
    books: [{ id: 'ext_drop_id', title: 'Retomado Local', authors: ['Autora Local'], isbn: '9788500000801' }],
    shelf: [{ book_id: 'ext_drop_id', status: 'dropped' }],
    drops: [],
    logs: [],
  };
  await call('POST', '/import', JSON.stringify(c125Backup));
  await call('POST', '/import', JSON.stringify(c125Backup));
  assert.equal((await call('GET', `/books/${readingLocal.id}`)).json.book.status, 'reading');
  const afterC125 = (await call('GET', '/stats?year=all')).json;
  assert.equal(afterC125.dropped, 1);
  assert.deepEqual(afterC125.years, []);

  // Restaurar backup antigo (`drops: []`) e depois backup da mesma biblioteca já migrada (com `created_at` distinto)
  // mantém 1 único abandono em Sempre em ambas as ordens, sem fundir ocorrências distintas do mesmo livro.
  const migratedSameLib = {
    app: 'orelha',
    books: [{ id: 'ext_drop_id', title: 'Retomado Local', authors: ['Autora Local'], isbn: '9788500000801' }],
    shelf: [{ book_id: 'ext_drop_id', status: 'dropped' }],
    drops: [{ book_id: 'ext_drop_id', dropped_on: null, created_at: '2025-01-01 10:00:00' }],
    logs: [],
  };
  await call('POST', '/import', JSON.stringify(migratedSameLib));
  assert.equal((await call('GET', '/stats?year=all')).json.dropped, 1);

  // Ordem inversa (migrado -> antigo) + ocorrência datada distinta do mesmo livro preservada como 2 em Sempre.
  db.exec(`DELETE FROM drops; DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;`);
  await call('POST', '/import', JSON.stringify(migratedSameLib));
  await call('POST', '/import', JSON.stringify(c125Backup));
  assert.equal((await call('GET', '/stats?year=all')).json.dropped, 1);
  await call('POST', '/import', JSON.stringify({
    ...migratedSameLib,
    drops: [
      { book_id: 'ext_drop_id', dropped_on: null, created_at: '2025-01-01 10:00:00' },
      { book_id: 'ext_drop_id', dropped_on: '2025-07-01', created_at: '2025-07-01 10:00:00' },
    ],
  }));
  assert.equal((await call('GET', '/stats?year=all')).json.dropped, 2);
  assert.equal((await call('GET', '/stats?year=2025')).json.dropped, 1);

  // Dois abandonos datados distintos no mesmo dia vindos de backups separados não são fundidos.
  await call('POST', '/import', JSON.stringify({
    ...migratedSameLib,
    drops: [{ book_id: 'ext_drop_id', dropped_on: '2025-07-01', created_at: '2025-07-01 11:00:00' }],
  }));
  assert.equal((await call('GET', '/stats?year=2025')).json.dropped, 2);
  assert.equal((await call('GET', '/stats?year=all')).json.dropped, 3);

  // Ordem das entradas no backup (`[NULL, 08:00]` vs `[08:00, NULL]`) sobre `[08:00, 09:00]` locais
  // reserva primeiro a correspondência exata e mantém exatamente uma ocorrência de 08:00 e uma de 09:00 em ambas as ordens.
  for (const order of [
    [{ book_id: 'ord_1', dropped_on: '2025-07-01', created_at: null }, { book_id: 'ord_1', dropped_on: '2025-07-01', created_at: '2025-07-01 08:00:00' }],
    [{ book_id: 'ord_1', dropped_on: '2025-07-01', created_at: '2025-07-01 08:00:00' }, { book_id: 'ord_1', dropped_on: '2025-07-01', created_at: null }],
  ]) {
    db.exec(`DELETE FROM drops; DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;`);
    db.prepare(`INSERT INTO books (id, title, authors, source) VALUES ('ord_1', 'Mesmo Dia', '["Autora"]', 'manual')`).run();
    db.prepare(`INSERT INTO drops (book_id, dropped_on, created_at) VALUES ('ord_1', '2025-07-01', '2025-07-01 08:00:00'), ('ord_1', '2025-07-01', '2025-07-01 09:00:00')`).run();
    await call('POST', '/import', JSON.stringify({
      app: 'orelha',
      books: [{ id: 'ord_1', title: 'Mesmo Dia', authors: ['Autora'] }],
      shelf: [],
      drops: order,
      logs: [],
    }));
    const times = db.prepare(`SELECT created_at FROM drops WHERE book_id = 'ord_1' ORDER BY created_at`).all().map((r) => r.created_at);
    assert.deepEqual(times, ['2025-07-01 08:00:00', '2025-07-01 09:00:00']);
  }

  // Com um `NULL` local em disputa (`[08:00, NULL, 08:00]`), restaurar `[NULL, 08:00, 09:00]` ou `[09:00, NULL, 08:00]`
  // prioriza `09:00 -> NULL` antes de `NULL -> 08:00`, mantendo exatamente `[08:00, 08:00, 09:00]` em ambas as ordens.
  for (const order of [
    [
      { book_id: 'ord_2', dropped_on: '2025-07-01', created_at: null },
      { book_id: 'ord_2', dropped_on: '2025-07-01', created_at: '2025-07-01 08:00:00' },
      { book_id: 'ord_2', dropped_on: '2025-07-01', created_at: '2025-07-01 09:00:00' },
    ],
    [
      { book_id: 'ord_2', dropped_on: '2025-07-01', created_at: '2025-07-01 09:00:00' },
      { book_id: 'ord_2', dropped_on: '2025-07-01', created_at: null },
      { book_id: 'ord_2', dropped_on: '2025-07-01', created_at: '2025-07-01 08:00:00' },
    ],
  ]) {
    db.exec(`DELETE FROM drops; DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;`);
    db.prepare(`INSERT INTO books (id, title, authors, source) VALUES ('ord_2', 'Disputa Null', '["Autora"]', 'manual')`).run();
    db.prepare(`INSERT INTO drops (book_id, dropped_on, created_at) VALUES
      ('ord_2', '2025-07-01', '2025-07-01 08:00:00'),
      ('ord_2', '2025-07-01', NULL),
      ('ord_2', '2025-07-01', '2025-07-01 08:00:00')`).run();
    await call('POST', '/import', JSON.stringify({
      app: 'orelha',
      books: [{ id: 'ord_2', title: 'Disputa Null', authors: ['Autora'] }],
      shelf: [],
      drops: order,
      logs: [],
    }));
    const times = db.prepare(`SELECT created_at FROM drops WHERE book_id = 'ord_2' ORDER BY created_at`).all().map((r) => r.created_at);
    assert.deepEqual(times, ['2025-07-01 08:00:00', '2025-07-01 08:00:00', '2025-07-01 09:00:00']);
  }

  // Importação CSV com livro abandonado preserva o abandono histórico mesmo quando o livro local já está em `reading`.
  db.exec(`DELETE FROM drops; DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;`);
  const csvReading = await newBook('Lendo Localmente', { authors: 'Autora CSV', isbn: '9788500000802' });
  await call('PUT', `/books/${csvReading.id}/shelf`, { status: 'reading' });
  const csvDrops = `Title,Author,ISBN13,Bookshelves\nLendo Localmente,Autora CSV,9788500000802,abandonei\nNovo Abandonado CSV,Autora CSV,9788500000803,abandonei\n`;
  await call('POST', '/import', csvDrops);
  await call('POST', '/import', csvDrops);
  assert.equal((await call('GET', `/books/${csvReading.id}`)).json.book.status, 'reading');
  const afterCsvDrops = (await call('GET', '/stats?year=all')).json;
  assert.equal(afterCsvDrops.dropped, 2);
  assert.deepEqual(afterCsvDrops.years, []);

  // Ano sem metadados de gênero, formato nem nota devolve listas/notas vazias (UI oculta esses blocos).
  const plainBook = await newBook('Só Título', { pages: null, subjects: [] });
  await call('POST', `/books/${plainBook.id}/logs`, { finished_on: '2020-06-01' });
  const s2020 = (await call('GET', '/stats?year=2020')).json;
  assert.equal(s2020.books, 1);
  assert.equal(s2020.pages, 0);
  assert.deepEqual(s2020.genres, []);
  assert.deepEqual(s2020.formats, []);
  assert.deepEqual(s2020.top, []);
  assert.ok(s2020.ratings.every((n) => n === 0));
});

test('op_id evita duplicatas ao reenviar progresso, trechos e estante', async () => {
  const book = await newBook('Livro Idempotente', { pages: 240 });

  const shelf1 = await call('PUT', `/books/${book.id}/shelf`, {
    status: 'reading',
    on_day: '2026-11-20',
    op_id: 'op-shelf-1',
    expected: { status: null, current_page: null },
  });
  assert.equal(shelf1.status, 200);
  assert.equal(shelf1.json.status, 'reading');
  assert.equal(shelf1.json.started_on, '2026-11-20');

  // Reenvio idêntico não falha no expected nem muda started_on.
  const shelfReplay = await call('PUT', `/books/${book.id}/shelf`, {
    status: 'reading',
    on_day: '2026-11-22',
    op_id: 'op-shelf-1',
    expected: { status: null, current_page: null },
  });
  assert.equal(shelfReplay.status, 200);
  assert.deepEqual(shelfReplay.json, shelf1.json);

  const prog1 = await call('POST', `/books/${book.id}/progress`, {
    page: 45,
    on_day: '2026-11-20',
    op_id: 'op-prog-1',
    expected: { status: 'reading', current_page: null },
  });
  const prog2 = await call('POST', `/books/${book.id}/progress`, {
    page: 45,
    on_day: '2026-11-20',
    op_id: 'op-prog-1',
    expected: { status: 'reading', current_page: null },
  });
  assert.equal(prog1.status, 200);
  assert.equal(prog2.status, 200);
  assert.deepEqual(prog2.json, prog1.json);
  const progressRows = db.prepare('SELECT COUNT(*) AS n FROM progress WHERE book_id = ?').get(book.id).n;
  assert.equal(progressRows, 1);

  const quote1 = await call('POST', `/books/${book.id}/quotes`, {
    text: 'Frase guardada sem conexão.',
    page: 45,
    op_id: 'op-quote-1',
  });
  const quote2 = await call('POST', `/books/${book.id}/quotes`, {
    text: 'Frase guardada sem conexão.',
    page: 45,
    op_id: 'op-quote-1',
  });
  assert.equal(quote1.status, 200);
  assert.equal(quote2.status, 200);
  assert.equal(quote2.json.id, quote1.json.id);
  const quoteRows = db.prepare('SELECT COUNT(*) AS n FROM quotes WHERE book_id = ?').get(book.id).n;
  assert.equal(quoteRows, 1);

  // Reutilizar o mesmo op_id para outro livro ou tipo devolve 409 op_mismatch.
  const other = await newBook('Outro Livro Op');
  const mismatch = await call('POST', `/books/${other.id}/quotes`, { text: 'Outro', op_id: 'op-quote-1' });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.json.code, 'op_mismatch');
});

test('expected detecta conflito entre aparelhos em progresso e status', async () => {
  const book = await newBook('Livro Conflito', { pages: 300 });
  await call('PUT', `/books/${book.id}/shelf`, { status: 'reading', on_day: '2026-11-20' });
  await call('POST', `/books/${book.id}/progress`, { page: 50, on_day: '2026-11-20' });

  // Outro aparelho atualizou para a página 80.
  await call('POST', `/books/${book.id}/progress`, { page: 80, on_day: '2026-11-21' });

  const staleProgress = await call('POST', `/books/${book.id}/progress`, {
    page: 60,
    on_day: '2026-11-21',
    op_id: 'op-stale-prog',
    expected: { status: 'reading', current_page: 50 },
  });
  assert.equal(staleProgress.status, 409);
  assert.equal(staleProgress.json.code, 'conflict');
  assert.equal(staleProgress.json.current.current_page, 80);

  const staleShelf = await call('PUT', `/books/${book.id}/shelf`, {
    status: 'want',
    op_id: 'op-stale-shelf',
    expected: { status: 'reading', current_page: 50 },
  });
  assert.equal(staleShelf.status, 409);
  assert.equal(staleShelf.json.code, 'conflict');
  assert.equal(staleShelf.json.current.current_page, 80);

  // Sem expected (forçar aplicação) e com expected atualizado funciona normalmente.
  const forced = await call('POST', `/books/${book.id}/progress`, {
    page: 95,
    on_day: '2026-11-22',
    op_id: 'op-stale-prog',
  });
  assert.equal(forced.status, 200);
  assert.equal(forced.json.current_page, 95);

  const matchedShelf = await call('PUT', `/books/${book.id}/shelf`, {
    status: 'dropped',
    op_id: 'op-match-shelf',
    expected: { status: 'reading', current_page: 95 },
  });
  assert.equal(matchedShelf.status, 200);
  assert.equal(matchedShelf.json.status, 'dropped');
});

test('abandono sincronizado da fila offline usa on_day como data, e dropped_on explícito prevalece', async () => {
  const queued = await newBook('Abandono Offline');
  const res = await call('PUT', `/books/${queued.id}/shelf`, {
    status: 'dropped',
    on_day: '2025-12-31',
    op_id: 'op-drop-offline',
    expected: { status: null, current_page: null },
  });
  assert.equal(res.status, 200);
  assert.equal(db.prepare('SELECT dropped_on FROM drops WHERE book_id = ?').get(queued.id).dropped_on, '2025-12-31');

  const explicit = await newBook('Abandono Com Data');
  await call('PUT', `/books/${explicit.id}/shelf`, { status: 'dropped', on_day: '2026-01-02', dropped_on: '2025-06-01' });
  assert.equal(db.prepare('SELECT dropped_on FROM drops WHERE book_id = ?').get(explicit.id).dropped_on, '2025-06-01');
});

test('empréstimos: exige posse física, bloqueia duplicata e preserva status ao devolver', async () => {
  const book = await newBook('Livro Emprestável', { isbn: '9788500000901' });

  // Sem posse física não pode emprestar.
  const noPhysical = await call('POST', `/books/${book.id}/loans`, { borrower: 'Ana', lent_on: '2026-05-01' });
  assert.equal(noPhysical.status, 400);

  await call('PUT', `/books/${book.id}/shelf`, { status: 'want', owned_formats: ['ebook'] });
  const onlyEbook = await call('POST', `/books/${book.id}/loans`, { borrower: 'Ana', lent_on: '2026-05-01' });
  assert.equal(onlyEbook.status, 400);

  // Marca posse física + validações de entrada.
  await call('PUT', `/books/${book.id}/shelf`, { owned_formats: ['physical', 'ebook'] });
  assert.equal((await call('POST', `/books/${book.id}/loans`, { borrower: '   ' })).status, 400);
  assert.equal((await call('POST', `/books/${book.id}/loans`, { borrower: 'Ana', lent_on: '2026-02-30' })).status, 400);
  assert.equal((await call('POST', `/books/inexistente/loans`, { borrower: 'Ana' })).status, 404);

  // Cria empréstimo ativo.
  const created = await call('POST', `/books/${book.id}/loans`, {
    borrower: '  Ana Silva  ',
    lent_on: '2026-05-10',
    notes: '  Edição capa dura  ',
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.borrower, 'Ana Silva');
  assert.equal(created.json.lent_on, '2026-05-10');
  assert.equal(created.json.returned_on, null);
  assert.equal(created.json.notes, 'Edição capa dura');

  // Segundo empréstimo ativo no mesmo livro falha com 409.
  const dup = await call('POST', `/books/${book.id}/loans`, { borrower: 'Bruno', lent_on: '2026-05-11' });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.code, 'active_loan');

  // Não permite remover posse física enquanto emprestado (mas permite alterar outros formatos).
  const removePhysical = await call('PUT', `/books/${book.id}/shelf`, { owned_formats: ['ebook'] });
  assert.equal(removePhysical.status, 409);
  assert.equal(removePhysical.json.code, 'active_loan');

  const removePhysicalViaCol = await call('POST', '/collections', {
    title: 'Coleção Teste Empréstimo',
    items: [{ book_id: book.id }],
    apply_shelf: { primary_book_id: book.id, owned_formats: ['ebook'] },
  });
  assert.equal(removePhysicalViaCol.status, 409);

  const dropEbookOnly = await call('PUT', `/books/${book.id}/shelf`, { owned_formats: ['physical'] });
  assert.equal(dropEbookOnly.status, 200);
  assert.deepEqual(dropEbookOnly.json.owned_formats, ['physical']);
  assert.equal(dropEbookOnly.json.active_loan.borrower, 'Ana Silva');

  // Estante, busca por destinatário, coleção e livro refletem o empréstimo ativo sem alterar o status de leitura.
  const page = (await call('GET', `/books/${book.id}`)).json;
  assert.equal(page.book.status, 'want');
  assert.equal(page.book.active_loan.id, created.json.id);
  assert.equal(page.loans.length, 1);

  const lentShelf = (await call('GET', '/shelf?status=lent')).json;
  assert.ok(lentShelf.some((b) => b.id === book.id && b.active_loan?.borrower === 'Ana Silva'));
  const lentSearch = (await call('GET', '/shelf?status=lent&q=Ana%20Silva')).json;
  assert.ok(lentSearch.some((b) => b.id === book.id));

  const colWithLoan = (await call('POST', '/collections', {
    title: 'Coleção Com Emprestado',
    items: [{ book_id: book.id }],
  })).json;
  assert.equal(colWithLoan.books.find((b) => b.id === book.id)?.active_loan?.borrower, 'Ana Silva');

  // Edição do empréstimo ativo e validações.
  assert.equal((await call('PATCH', `/loans/${created.json.id}`, { borrower: '' })).status, 400);
  assert.equal((await call('PATCH', `/loans/${created.json.id}`, { lent_on: 'ontem' })).status, 400);
  const edited = await call('PATCH', `/loans/${created.json.id}`, { borrower: 'Ana Clara', notes: 'Devolver em junho' });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.borrower, 'Ana Clara');
  assert.equal(edited.json.notes, 'Devolver em junho');

  // Devolução rejeita data anterior ao empréstimo; devolução válida mantém posse e status e registra histórico.
  assert.equal((await call('POST', `/loans/${created.json.id}/return`, { returned_on: '2026-05-09' })).status, 400);
  const returned = await call('POST', `/loans/${created.json.id}/return`, { returned_on: '2026-05-20' });
  assert.equal(returned.status, 200);
  assert.equal(returned.json.returned_on, '2026-05-20');
  assert.equal((await call('POST', `/loans/${created.json.id}/return`, {})).status, 409);

  const afterReturn = (await call('GET', `/books/${book.id}`)).json;
  assert.equal(afterReturn.book.status, 'want');
  assert.deepEqual(afterReturn.book.owned_formats, ['physical']);
  assert.equal(afterReturn.book.active_loan, null);
  assert.equal(afterReturn.loans.length, 1);
  assert.equal(afterReturn.loans[0].returned_on, '2026-05-20');

  // Edição de returned_on em empréstimo já devolvido valida intervalo e persiste alteração.
  assert.equal((await call('PATCH', `/loans/${created.json.id}`, { returned_on: '2026-05-09' })).status, 400);
  const editedReturn = await call('PATCH', `/loans/${created.json.id}`, { returned_on: '2026-05-22' });
  assert.equal(editedReturn.status, 200);
  assert.equal(editedReturn.json.returned_on, '2026-05-22');

  // Novo empréstimo após devolução funciona e fica antes do histórico.
  const second = await call('POST', `/books/${book.id}/loans`, { borrower: 'Carlos', lent_on: '2026-06-01' });
  assert.equal(second.status, 200);
  const withHistory = (await call('GET', `/books/${book.id}`)).json;
  assert.equal(withHistory.book.active_loan.borrower, 'Carlos');
  assert.deepEqual(withHistory.loans.map((l) => [l.borrower, l.returned_on]), [
    ['Carlos', null],
    ['Ana Clara', '2026-05-22'],
  ]);

  // Não pode reabrir empréstimo antigo enquanto houver outro ativo.
  assert.equal((await call('PATCH', `/loans/${created.json.id}`, { returned_on: null })).status, 409);

  // Devolução sem data explícita faz clamp para lent_on quando lent_on está no futuro.
  const futureBook = await newBook('Livro Data Futura', { owned_formats: ['physical'] });
  const futureLoan = (await call('POST', `/books/${futureBook.id}/loans`, { borrower: 'Futura', lent_on: '2099-01-15' })).json;
  const futureReturn = await call('POST', `/loans/${futureLoan.id}/return`, {});
  assert.equal(futureReturn.status, 200);
  assert.equal(futureReturn.json.returned_on, '2099-01-15');

  // Excluir empréstimo ativo libera o exemplar e permite remover posse física.
  assert.equal((await call('DELETE', '/loans/999999')).status, 404);
  assert.equal((await call('DELETE', `/loans/${second.json.id}`)).status, 200);
  assert.equal((await call('PUT', `/books/${book.id}/shelf`, { owned_formats: [] })).status, 200);

  // Sem posse física não pode reabrir empréstimo devolvido.
  assert.equal((await call('PATCH', `/loans/${created.json.id}`, { returned_on: null })).status, 400);
});

test('empréstimos: livro só no acervo, exportação/restauração JSON e CSV seguros contra fórmulas e clearDemoData', async () => {
  db.exec(`DELETE FROM loans; DELETE FROM drops; DELETE FROM logs; DELETE FROM progress; DELETE FROM quotes; DELETE FROM favorites; DELETE FROM list_items; DELETE FROM lists; DELETE FROM collection_items; DELETE FROM collections; DELETE FROM shelf; DELETE FROM books;`);

  // Livro apenas no acervo físico (sem status e sem logs) com caracteres perigosos para CSV.
  const onlyOwned = await newBook('Acervo Sem Status', { isbn: '9788500000910', owned_formats: ['physical'] });
  const loan1 = (await call('POST', `/books/${onlyOwned.id}/loans`, {
    borrower: '=HYPERLINK("http://evil")',
    lent_on: '2026-04-01',
    notes: '+1+2@teste',
  })).json;

  // Livro com múltiplas leituras + empréstimo devolvido + empréstimo ativo.
  const withLogs = await newBook('Com Leituras e Empréstimos', { isbn: '9788500000911', owned_formats: ['physical'] });
  await call('POST', `/books/${withLogs.id}/logs`, { finished_on: '2025-01-10', rating: 8 });
  await call('POST', `/books/${withLogs.id}/logs`, { finished_on: '2026-01-10', rating: 10, reread: true });
  const past = (await call('POST', `/books/${withLogs.id}/loans`, { borrower: 'Diana', lent_on: '2026-02-01', notes: 'Voltou intacto' })).json;
  await call('POST', `/loans/${past.id}/return`, { returned_on: '2026-02-15' });
  await call('POST', `/books/${withLogs.id}/loans`, { borrower: 'Eduardo', lent_on: '2026-04-12' });

  // Livro só-acervo aparece em /shelf?status=all e /shelf?status=lent mesmo sem status; calendário expõe active_loan.
  const shelfAll = (await call('GET', '/shelf?status=all')).json;
  const onlyOwnedOnShelf = shelfAll.find((b) => b.id === onlyOwned.id);
  assert.ok(onlyOwnedOnShelf);
  assert.equal(onlyOwnedOnShelf.status, null);
  assert.equal(onlyOwnedOnShelf.active_loan.id, loan1.id);

  const calJan = (await call('GET', '/diary/calendar?month=2026-01')).json;
  assert.equal(calJan.finishes.find((f) => f.book.id === withLogs.id)?.book.active_loan?.borrower, 'Eduardo');

  // Exportação CSV inclui o livro só-acervo e neutraliza fórmulas nos campos de empréstimo.
  const csv = (await call('GET', '/export.csv')).text;
  const rows = parseCsv(csv);
  const onlyRow = rows.find((r) => r['Título'] === 'Acervo Sem Status');
  assert.ok(onlyRow, 'livro só-acervo entra no CSV');
  assert.equal(onlyRow['Status'], '');
  assert.equal(onlyRow['Posse'], 'physical');
  assert.equal(onlyRow['Emprestado para'], `'=HYPERLINK("http://evil")`);
  assert.equal(onlyRow['Emprestado em'], '2026-04-01');
  assert.equal(onlyRow['Obs. empréstimo'], `'+1+2@teste`);

  // Exportação JSON inclui a tabela loans completa (ativo + histórico).
  const exportedJson = (await call('GET', '/export.json')).json;
  assert.equal(exportedJson.loans.length, 3);

  // Restauração JSON idempotente (preserva ativo e histórico).
  db.exec(`DELETE FROM loans; DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;`);
  const impJson1 = await call('POST', '/import', JSON.stringify(exportedJson));
  assert.equal(impJson1.status, 200);
  const impJson2 = await call('POST', '/import', JSON.stringify(exportedJson));
  assert.equal(impJson2.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM loans').get().n, 3);
  const restoredOnly = (await call('GET', `/books/${onlyOwned.id}`)).json;
  assert.equal(restoredOnly.book.status, null);
  assert.equal(restoredOnly.book.active_loan.borrower, '=HYPERLINK("http://evil")');
  assert.equal(restoredOnly.book.active_loan.notes, '+1+2@teste');
  const restoredWithLogs = (await call('GET', `/books/${withLogs.id}`)).json;
  assert.equal(restoredWithLogs.loans.length, 2);
  assert.equal(restoredWithLogs.book.active_loan.borrower, 'Eduardo');

  // Reimportação CSV idempotente (inclusive livro com 2 linhas de log e fórmulas desescapadas).
  db.exec(`DELETE FROM loans; DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;`);
  assert.equal((await call('POST', '/import', csv)).status, 200);
  assert.equal((await call('POST', '/import', csv)).status, 200);
  const afterCsv = (await call('GET', '/shelf?status=lent')).json;
  assert.equal(afterCsv.length, 2);
  const csvOnly = afterCsv.find((b) => b.title === 'Acervo Sem Status');
  assert.equal(csvOnly.status, null);
  assert.deepEqual(csvOnly.owned_formats, ['physical']);
  assert.equal(csvOnly.active_loan.borrower, '=HYPERLINK("http://evil")');
  assert.equal(csvOnly.active_loan.notes, '+1+2@teste');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM loans').get().n, 2);

  // Backup antigo (JSON e CSV) não reativa nem duplica empréstimo que já foi devolvido localmente.
  const staleBook = await newBook('Devolvido Depois do Backup', { isbn: '9788500000912', owned_formats: ['physical'] });
  const staleLoan = (await call('POST', `/books/${staleBook.id}/loans`, { borrower: 'Beatriz', lent_on: '2026-05-01', notes: 'Capa mole' })).json;
  const staleJson = (await call('GET', '/export.json')).json;
  const staleCsv = (await call('GET', '/export.csv')).text;
  await call('POST', `/loans/${staleLoan.id}/return`, { returned_on: '2026-05-10' });

  assert.equal((await call('POST', '/import', JSON.stringify(staleJson))).status, 200);
  const afterStaleJson = (await call('GET', `/books/${staleBook.id}`)).json;
  assert.equal(afterStaleJson.book.active_loan, null);
  assert.equal(afterStaleJson.loans.length, 1);
  assert.equal(afterStaleJson.loans[0].returned_on, '2026-05-10');

  assert.equal((await call('POST', '/import', staleCsv)).status, 200);
  const afterStaleCsv = (await call('GET', `/books/${staleBook.id}`)).json;
  assert.equal(afterStaleCsv.book.active_loan, null);
  assert.equal(afterStaleCsv.loans.length, 1);
  assert.equal(afterStaleCsv.loans[0].returned_on, '2026-05-10');

  // JSON com dois empréstimos ativos conflitantes para o mesmo livro descarta o segundo sem falhar,
  // e `notes` só com espaços vira `null` sem duplicar ao reimportar.
  const conflictBackup = {
    app: 'orelha',
    books: [{ id: 'loan_conf_1', title: 'Conflito Empréstimo', authors: ['Autora'] }],
    shelf: [{ book_id: 'loan_conf_1', status: 'read', owned_formats: '["physical"]' }],
    loans: [
      { book_id: 'loan_conf_1', borrower: 'Primeiro', lent_on: '2026-06-01', returned_on: null, notes: '   ' },
      { book_id: 'loan_conf_1', borrower: 'Segundo', lent_on: '2026-06-02', returned_on: null, notes: null },
    ],
  };
  const conf1 = await call('POST', '/import', JSON.stringify(conflictBackup));
  assert.equal(conf1.status, 200);
  assert.equal(conf1.json.skipped, 1);
  const confPage = (await call('GET', '/books/loan_conf_1')).json;
  assert.equal(confPage.book.active_loan.borrower, 'Primeiro');
  assert.equal(confPage.book.active_loan.notes, null);
  const conf2 = await call('POST', '/import', JSON.stringify({ ...conflictBackup, loans: [conflictBackup.loans[0]] }));
  assert.equal(conf2.status, 200);
  assert.equal((await call('GET', '/books/loan_conf_1')).json.loans.length, 1);

  // clearDemoData remove empréstimos demo e preserva empréstimos reais (e a posse do livro demo).
  const demoBook = await newBook('Livro Demo Empréstimo');
  db.prepare(`INSERT INTO shelf (book_id, status, owned_formats, demo) VALUES (?, 'read', '["physical"]', 1)`).run(demoBook.id);
  db.prepare(`INSERT INTO loans (book_id, borrower, lent_on, demo) VALUES (?, 'Demo Amigo', '2026-03-01', 1)`).run(demoBook.id);
  const demoWithRealLoan = await newBook('Livro Demo Com Empréstimo Real');
  db.prepare(`INSERT INTO shelf (book_id, status, owned_formats, demo) VALUES (?, NULL, '["physical"]', 1)`).run(demoWithRealLoan.id);
  await call('POST', `/books/${demoWithRealLoan.id}/loans`, { borrower: 'Pessoa Real', lent_on: '2026-04-20' });
  await call('POST', '/demo/clear');
  assert.equal((await call('GET', `/books/${demoBook.id}`)).json.loans.length, 0);
  const kept = (await call('GET', `/books/${demoWithRealLoan.id}`)).json;
  assert.equal(kept.book.active_loan?.borrower, 'Pessoa Real');
  assert.deepEqual(kept.book.owned_formats, ['physical']);
});

const LEGACY_BOOKS_DDL = `CREATE TABLE books (id TEXT PRIMARY KEY, ol_key TEXT UNIQUE, title TEXT NOT NULL, title_is_pt INTEGER NOT NULL DEFAULT 0,
  original_title TEXT, subtitle TEXT, authors TEXT NOT NULL DEFAULT '[]', year INTEGER, pages INTEGER, isbn TEXT, cover_id INTEGER,
  cover_isbn TEXT, cover_file TEXT, color TEXT, description TEXT, subjects TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'openlibrary', user_edited INTEGER NOT NULL DEFAULT 0, details_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));`;

test('migração automática cria tabela loans em banco existente sem perder dados', async () => {
  const { execFileSync } = await import('node:child_process');
  const { DatabaseSync } = await import('node:sqlite');
  const legacyDir = mkdtempSync(join(tmpdir(), 'orelha-legacy-loans-'));
  try {
    const legacyDb = new DatabaseSync(join(legacyDir, 'orelha.sqlite'));
    legacyDb.exec(`
      ${LEGACY_BOOKS_DDL}
      CREATE TABLE shelf (
        book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
        status TEXT CHECK (status IN ('want','reading','read','dropped')),
        liked INTEGER NOT NULL DEFAULT 0,
        current_page INTEGER,
        started_on TEXT,
        owned_formats TEXT NOT NULL DEFAULT '[]',
        demo INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO books (id, title, authors, source) VALUES ('leg_1', 'Livro Antigo', '["Autora"]', 'manual');
      INSERT INTO shelf (book_id, status, owned_formats) VALUES ('leg_1', 'read', '["physical"]');
    `);
    legacyDb.close();

    const script = `
      import assert from 'node:assert/strict';
      const { db } = await import('./server/db.js');
      const { createLoan, bookPage } = await import('./server/library.js');
      const loan = createLoan('leg_1', { borrower: 'Mariana', lent_on: '2026-05-05' });
      assert.equal(loan.borrower, 'Mariana');
      const page = await bookPage('leg_1');
      assert.equal(page.book.title, 'Livro Antigo');
      assert.equal(page.book.status, 'read');
      assert.equal(page.book.active_loan.borrower, 'Mariana');
      db.close();
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: join(import.meta.dirname, '..'),
      env: { ...process.env, ORELHA_DATA_DIR: legacyDir, ORELHA_NO_ENRICH: '1', ORELHA_NO_QUOTES: '1' },
      stdio: 'pipe',
    });
  } finally {
    rmSync(legacyDir, { recursive: true, force: true });
  }
});

test('migração v3 adiciona progress.created_at em banco da 1.4.0 e banco antigo, é idempotente e mantém compatibilidade com 1.4.0', async () => {
  const { execFileSync } = await import('node:child_process');
  const { DatabaseSync } = await import('node:sqlite');

  const runMigrationCheck = (dir, expectedPages) => {
    const script = `
      import assert from 'node:assert/strict';
      const { db } = await import('./server/db.js');
      const { addProgress, bookPage } = await import('./server/library.js');
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6);
      const cols = db.prepare('PRAGMA table_info(progress)').all();
      const createdCol = cols.find((c) => c.name === 'created_at');
      assert.ok(createdCol && createdCol.notnull === 0, 'created_at deve existir e aceitar NULL');
      const existing = db.prepare('SELECT page, created_at FROM progress WHERE book_id = ? ORDER BY id').all('b1');
      assert.deepEqual(existing.map((r) => ({ page: r.page, created_at: r.created_at })), ${JSON.stringify(expectedPages)});

      // Simula código da versão anterior (1.4.0) gravando e lendo sem conhecer created_at.
      db.prepare('INSERT INTO progress (book_id, page, on_day, start_page, duration_seconds) VALUES (?, ?, ?, ?, ?)')
        .run('b1', 55, '2026-05-02', null, null);
      const row140 = db.prepare('SELECT id, page, on_day, duration_seconds, created_at FROM progress WHERE page = 55').get();
      assert.equal(row140.created_at, null);

      // addProgress da versão atual preenche created_at em milissegundos mesmo em banco migrado.
      const res = addProgress('b1', { page: 80, on_day: '2026-05-03' });
      assert.ok(res.progress_entry && res.progress_entry.page === 80);
      const rowNew = db.prepare('SELECT created_at FROM progress WHERE id = ?').get(res.progress_entry.id);
      assert.match(rowNew.created_at, /^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\.\\d{3}$/);
      const page = await bookPage('b1');
      assert.ok(page.progress.some((p) => p.page === 80));
      db.close();
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: join(import.meta.dirname, '..'),
      env: { ...process.env, ORELHA_DATA_DIR: dir, ORELHA_NO_ENRICH: '1', ORELHA_NO_QUOTES: '1' },
      stdio: 'pipe',
    });
  };

  // 1) Banco da 1.4.0 (user_version = 2, progress já tem start_page e duration_seconds, mas não created_at).
  const dir140 = mkdtempSync(join(tmpdir(), 'orelha-mig-140-'));
  try {
    const db140 = new DatabaseSync(join(dir140, 'orelha.sqlite'));
    db140.exec(`
      ${LEGACY_BOOKS_DDL}
      CREATE TABLE shelf (book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE, status TEXT, liked INTEGER NOT NULL DEFAULT 0,
        current_page INTEGER, started_on TEXT, owned_formats TEXT NOT NULL DEFAULT '[]', demo INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE progress (id INTEGER PRIMARY KEY AUTOINCREMENT, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        page INTEGER NOT NULL, on_day TEXT NOT NULL, start_page INTEGER, duration_seconds INTEGER, demo INTEGER NOT NULL DEFAULT 0);
      INSERT INTO books (id, title, authors, pages, source) VALUES ('b1', 'Livro 1.4.0', '["Autora"]', 200, 'manual');
      INSERT INTO shelf (book_id, status, current_page, started_on) VALUES ('b1', 'reading', 40, '2026-05-01');
      INSERT INTO progress (book_id, page, on_day, start_page, duration_seconds) VALUES ('b1', 40, '2026-05-01', 10, 1200);
      PRAGMA user_version = 2;
    `);
    db140.close();

    runMigrationCheck(dir140, [{ page: 40, created_at: null }]);

    // Idempotência: mesmo reduzindo user_version e reabrindo, a migração não falha nem perde dados.
    const reopen = new DatabaseSync(join(dir140, 'orelha.sqlite'));
    reopen.exec('PRAGMA user_version = 2');
    reopen.close();
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      const { db } = await import('./server/db.js');
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM progress WHERE book_id = ?').get('b1').n, 3);
      db.close();
    `], {
      cwd: join(import.meta.dirname, '..'),
      env: { ...process.env, ORELHA_DATA_DIR: dir140, ORELHA_NO_ENRICH: '1', ORELHA_NO_QUOTES: '1' },
      stdio: 'pipe',
    });
  } finally {
    rmSync(dir140, { recursive: true, force: true });
  }

  // 2) Banco antigo pré-1.3.0 (user_version = 0, sem start_page/duration_seconds/created_at).
  const dirOld = mkdtempSync(join(tmpdir(), 'orelha-mig-old-'));
  try {
    const dbOld = new DatabaseSync(join(dirOld, 'orelha.sqlite'));
    dbOld.exec(`
      ${LEGACY_BOOKS_DDL}
      CREATE TABLE shelf (book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE, status TEXT, liked INTEGER NOT NULL DEFAULT 0,
        current_page INTEGER, started_on TEXT, demo INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE progress (id INTEGER PRIMARY KEY AUTOINCREMENT, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        page INTEGER NOT NULL, on_day TEXT NOT NULL, demo INTEGER NOT NULL DEFAULT 0);
      INSERT INTO books (id, title, authors, pages, source) VALUES ('b1', 'Livro Antigo', '["Autora"]', 200, 'manual');
      INSERT INTO shelf (book_id, status, current_page, started_on) VALUES ('b1', 'reading', 25, '2026-05-01');
      INSERT INTO progress (book_id, page, on_day) VALUES ('b1', 25, '2026-05-01');
      PRAGMA user_version = 0;
    `);
    dbOld.close();

    runMigrationCheck(dirOld, [{ page: 25, created_at: null }]);
  } finally {
    rmSync(dirOld, { recursive: true, force: true });
  }

  // 3) Dois processos abrindo o banco v2 juntos não falham com duplicate column name.
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const dirRace = mkdtempSync(join(tmpdir(), 'orelha-mig-race-'));
  try {
    const dbRace = new DatabaseSync(join(dirRace, 'orelha.sqlite'));
    dbRace.exec(`
      ${LEGACY_BOOKS_DDL}
      CREATE TABLE progress (id INTEGER PRIMARY KEY AUTOINCREMENT, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        page INTEGER NOT NULL, on_day TEXT NOT NULL, start_page INTEGER, duration_seconds INTEGER, demo INTEGER NOT NULL DEFAULT 0);
      INSERT INTO books (id, title) VALUES ('b1', 'Corrida v2');
      INSERT INTO progress (book_id, page, on_day) VALUES ('b1', 10, '2026-05-01');
      PRAGMA user_version = 2;
    `);
    dbRace.close();

    const openOnce = () => execFileAsync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      const { db } = await import('./server/db.js');
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6);
      db.close();
    `], {
      cwd: join(import.meta.dirname, '..'),
      env: { ...process.env, ORELHA_DATA_DIR: dirRace, ORELHA_NO_ENRICH: '1', ORELHA_NO_QUOTES: '1' },
    });
    await Promise.all([openOnce(), openOnce()]);
  } finally {
    rmSync(dirRace, { recursive: true, force: true });
  }
});

test('op_id e expected cobrem criação, edição e exclusão de registros do diário e exclusão de trechos', async () => {
  const book = await newBook('Diário Sync API', { pages: 240 });
  const other = await newBook('Outro Diário Sync');

  const log1 = await call('POST', `/books/${book.id}/logs`, {
    rating: 8,
    finished_on: '2026-12-10',
    review: '  Primeira versão  ',
    format: 'paper',
    op_id: 'op-log-create-1',
  });
  const logReplay = await call('POST', `/books/${book.id}/logs`, {
    rating: 8,
    finished_on: '2026-12-10',
    review: 'Primeira versão',
    format: 'paper',
    op_id: 'op-log-create-1',
  });
  assert.equal(log1.status, 200);
  assert.equal(logReplay.status, 200);
  assert.equal(logReplay.json.id, log1.json.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM logs WHERE book_id = ?').get(book.id).n, 1);

  const logMismatch = await call('POST', `/books/${other.id}/logs`, { rating: 6, op_id: 'op-log-create-1' });
  assert.equal(logMismatch.status, 409);
  assert.equal(logMismatch.json.code, 'op_mismatch');

  // Edição com expected normalizando espaços na resenha + replay idempotente.
  const upd1 = await call('PATCH', `/logs/${log1.json.id}`, {
    rating: 9,
    finished_on: '2026-12-11',
    started_on: null,
    review: 'Revisada',
    spoilers: false,
    reread: false,
    format: 'paper',
    op_id: 'op-log-upd-1',
    expected: {
      rating: 8,
      finished_on: '2026-12-10',
      started_on: null,
      review: '  Primeira versão  ',
      spoilers: false,
      reread: false,
      format: 'paper',
    },
  });
  assert.equal(upd1.status, 200);
  assert.equal(upd1.json.rating, 9);
  const updReplay = await call('PATCH', `/logs/${log1.json.id}`, {
    rating: 9,
    finished_on: '2026-12-11',
    review: 'Revisada',
    op_id: 'op-log-upd-1',
    expected: { rating: 8, finished_on: '2026-12-10', review: 'Primeira versão' },
  });
  assert.equal(updReplay.status, 200);
  assert.deepEqual(updReplay.json, upd1.json);

  // Conflito 409 quando outro aparelho já alterou o registro.
  const staleUpd = await call('PATCH', `/logs/${log1.json.id}`, {
    rating: 6,
    finished_on: '2026-12-12',
    review: 'Concorrente',
    op_id: 'op-log-upd-conflict',
    expected: { rating: 8, finished_on: '2026-12-10', review: 'Primeira versão' },
  });
  assert.equal(staleUpd.status, 409);
  assert.equal(staleUpd.json.code, 'conflict');
  assert.equal(staleUpd.json.current.rating, 9);

  // Forçar (sem expected) aplica a edição.
  const forcedUpd = await call('PATCH', `/logs/${log1.json.id}`, {
    rating: 10,
    finished_on: '2026-12-12',
    review: 'Final',
    op_id: 'op-log-upd-conflict',
  });
  assert.equal(forcedUpd.status, 200);
  assert.equal(forcedUpd.json.rating, 10);

  // DELETE de registro com op_id é idempotente no replay e quando outro aparelho já apagou; sem op_id continua 404.
  const delLog1 = await call('DELETE', `/logs/${log1.json.id}?op_id=op-log-del-1`);
  const delLogReplay = await call('DELETE', `/logs/${log1.json.id}?op_id=op-log-del-1`);
  assert.equal(delLog1.status, 200);
  assert.equal(delLog1.json.ok, true);
  assert.equal(delLog1.json.has_log, false);
  assert.equal(delLog1.json.book.status, null);
  assert.equal(delLogReplay.status, 200);
  assert.deepEqual(delLogReplay.json, delLog1.json);
  const delAlreadyGone = await call('DELETE', `/logs/${log1.json.id}?op_id=op-log-del-other-device`);
  assert.equal(delAlreadyGone.status, 200);
  assert.equal(delAlreadyGone.json.ok, true);
  assert.equal(delAlreadyGone.json.already_deleted, true);
  assert.equal((await call('DELETE', '/logs/999999')).status, 404);

  // PATCH de registro já apagado devolve 404 com code 'log_deleted'.
  const patchDeleted = await call('PATCH', `/logs/${log1.json.id}`, {
    rating: 7,
    finished_on: '2026-12-12',
    op_id: 'op-log-upd-deleted',
  });
  assert.equal(patchDeleted.status, 404);
  assert.equal(patchDeleted.json.code, 'log_deleted');

  // DELETE de trecho com op_id é idempotente.
  const quote = (await call('POST', `/books/${book.id}/quotes`, { text: 'Trecho temporário', page: 12 })).json;
  const delQ1 = await call('DELETE', `/quotes/${quote.id}?op_id=op-quote-del-1`);
  const delQ2 = await call('DELETE', `/quotes/${quote.id}?op_id=op-quote-del-1`);
  assert.equal(delQ1.status, 200);
  assert.equal(delQ2.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM quotes WHERE id = ?').get(quote.id).n, 0);
});

test('GET /books/:id devolve confirmed_op_id nas linhas de progresso gravadas com op_id e preserva registros iguais de ops distintas', async () => {
  const book = await newBook('Progresso Com OpId', { pages: 300 });
  const path = `/books/${book.id}`;
  await call('POST', `${path}/progress`, { page: 20, on_day: '2026-12-01' });
  await call('POST', `${path}/progress`, { page: 40, on_day: '2026-12-02', op_id: 'op-prog-a' });
  await call('POST', `${path}/progress`, { page: 40, on_day: '2026-12-02', op_id: 'op-prog-b' });

  const detail = (await call('GET', path)).json;
  assert.equal(detail.progress.length, 3);
  assert.equal(detail.progress[0].confirmed_op_id, 'op-prog-b');
  assert.equal(detail.progress[1].confirmed_op_id, 'op-prog-a');
  assert.equal('confirmed_op_id' in detail.progress[2], false);
});

test('restauração JSON conta progress_added apenas nas linhas novas', async () => {
  const book = await newBook('Backup Progresso Contador', { pages: 250 });
  await call('POST', `/books/${book.id}/progress`, { page: 30, on_day: '2026-10-01' });
  await call('POST', `/books/${book.id}/progress`, { page: 75, on_day: '2026-10-02' });
  await call('POST', `/books/${book.id}/progress`, { page: 120, on_day: '2026-10-03' });

  const full = (await call('GET', '/export.json')).json;
  const subset = {
    ...full,
    books: full.books.filter((b) => b.id === book.id),
    shelf: full.shelf.filter((s) => s.book_id === book.id),
    logs: [],
    progress: full.progress.filter((p) => p.book_id === book.id),
    quotes: [],
    lists: [],
    list_items: [],
    collections: [],
    collection_items: [],
    favorites: [],
    drops: [],
    loans: [],
  };

  db.prepare('DELETE FROM books WHERE id = ?').run(book.id);
  const first = (await call('POST', '/import', JSON.stringify(subset))).json;
  assert.equal(first.progress_added, 3);

  const second = (await call('POST', '/import', JSON.stringify(subset))).json;
  assert.equal(second.progress_added, 0);
});

test('restauração JSON deduplica empréstimo editado/devolvido por created_at, trata dois empréstimos e fallback sem created_at', async () => {
  const book = await newBook('Empréstimo Dedup JSON', { pages: 220 });
  await call('PUT', `/books/${book.id}/shelf`, { owned_formats: ['physical'] });
  const loan1 = (await call('POST', `/books/${book.id}/loans`, {
    borrower: 'Ana',
    lent_on: '2026-05-01',
    notes: 'Original',
  })).json;
  db.prepare('UPDATE loans SET created_at = ? WHERE id = ?').run('2026-05-01 12:00:00', loan1.id);

  // Exporta backup enquanto o empréstimo ainda está ativo para "Ana".
  const full = (await call('GET', '/export.json')).json;
  const oldBackup = {
    ...full,
    books: full.books.filter((b) => b.id === book.id),
    shelf: full.shelf.filter((s) => s.book_id === book.id),
    loans: full.loans.filter((ln) => ln.book_id === book.id),
    logs: [],
    progress: [],
    quotes: [],
    lists: [],
    list_items: [],
    collections: [],
    collection_items: [],
    favorites: [],
    drops: [],
  };

  // Renomeia destinatário, altera data e devolve localmente.
  await call('PATCH', `/loans/${loan1.id}`, {
    borrower: 'Ana Paula',
    lent_on: '2026-05-02',
    notes: 'Editado localmente',
  });
  await call('POST', `/loans/${loan1.id}/return`, { returned_on: '2026-05-10' });

  // Reimportar o backup antigo NÃO cria um segundo empréstimo ativo nem sobrescreve as edições locais.
  assert.equal((await call('POST', '/import', JSON.stringify(oldBackup))).status, 200);
  const afterRename = (await call('GET', `/books/${book.id}`)).json;
  assert.equal(afterRename.loans.length, 1);
  assert.equal(afterRename.book.active_loan, null);
  assert.equal(afterRename.loans[0].borrower, 'Ana Paula');
  assert.equal(afterRename.loans[0].lent_on, '2026-05-02');
  assert.equal(afterRename.loans[0].returned_on, '2026-05-10');
  assert.equal(afterRename.loans[0].notes, 'Editado localmente');

  // Dois empréstimos no mesmo livro (created_at distintos): backup traz o novo e preserva o existente.
  const twoLoansBackup = {
    ...oldBackup,
    loans: [
      ...oldBackup.loans,
      {
        book_id: book.id,
        borrower: 'Carlos',
        lent_on: '2026-06-01',
        returned_on: '2026-06-15',
        notes: 'Segundo empréstimo',
        demo: 0,
        created_at: '2026-06-01 15:00:00',
      },
    ],
  };
  assert.equal((await call('POST', '/import', JSON.stringify(twoLoansBackup))).status, 200);
  const afterTwo = (await call('GET', `/books/${book.id}`)).json;
  assert.equal(afterTwo.loans.length, 2);
  assert.deepEqual(afterTwo.loans.map((l) => l.borrower).sort(), ['Ana Paula', 'Carlos']);

  // Dois empréstimos no mesmo segundo: prefere o candidato que também bate em borrower/lent_on.
  const sameSecBook = await newBook('Empate Segundo Empréstimo', { pages: 180 });
  await call('PUT', `/books/${sameSecBook.id}/shelf`, { owned_formats: ['physical'] });
  const lA = (await call('POST', `/books/${sameSecBook.id}/loans`, { borrower: 'Diana', lent_on: '2026-07-01' })).json;
  await call('POST', `/loans/${lA.id}/return`, { returned_on: '2026-07-05' });
  const lB = (await call('POST', `/books/${sameSecBook.id}/loans`, { borrower: 'Eva', lent_on: '2026-07-06' })).json;
  await call('POST', `/loans/${lB.id}/return`, { returned_on: '2026-07-09' });
  db.prepare('UPDATE loans SET created_at = ? WHERE id IN (?, ?)').run('2026-07-06 10:00:00', lA.id, lB.id);
  // Edita só Diana -> Diana Silva e reimporta backup com ambos no mesmo segundo.
  await call('PATCH', `/loans/${lA.id}`, { borrower: 'Diana Silva' });
  const sameSecBackup = {
    app: 'orelha',
    books: [sameSecBook],
    shelf: [{ book_id: sameSecBook.id, status: null, owned_formats: '["physical"]' }],
    loans: [
      { book_id: sameSecBook.id, borrower: 'Diana', lent_on: '2026-07-01', returned_on: null, created_at: '2026-07-06 10:00:00' },
      { book_id: sameSecBook.id, borrower: 'Eva', lent_on: '2026-07-06', returned_on: null, created_at: '2026-07-06 10:00:00' },
    ],
  };
  assert.equal((await call('POST', '/import', JSON.stringify(sameSecBackup))).status, 200);
  const afterTie = (await call('GET', `/books/${sameSecBook.id}`)).json;
  assert.equal(afterTie.loans.length, 2);
  assert.equal(afterTie.book.active_loan, null);

  // Desempate observável: 1 empréstimo devolvido local + 2 no backup com mesmo created_at (um novo ativo antes do já existente).
  const tieOrderBook = await newBook('Desempate Ordem Empréstimo', { pages: 180 });
  await call('PUT', `/books/${tieOrderBook.id}/shelf`, { owned_formats: ['physical'] });
  const existingReturned = (await call('POST', `/books/${tieOrderBook.id}/loans`, { borrower: 'Diana', lent_on: '2026-07-01' })).json;
  await call('POST', `/loans/${existingReturned.id}/return`, { returned_on: '2026-07-05' });
  db.prepare('UPDATE loans SET created_at = ? WHERE id = ?').run('2026-07-06 11:00:00', existingReturned.id);
  const tieOrderBackup = {
    app: 'orelha',
    books: [tieOrderBook],
    shelf: [{ book_id: tieOrderBook.id, status: null, owned_formats: '["physical"]' }],
    loans: [
      { book_id: tieOrderBook.id, borrower: 'Carlos', lent_on: '2026-07-06', returned_on: null, created_at: '2026-07-06 11:00:00' },
      { book_id: tieOrderBook.id, borrower: 'Diana', lent_on: '2026-07-01', returned_on: '2026-07-05', created_at: '2026-07-06 11:00:00' },
    ],
  };
  assert.equal((await call('POST', '/import', JSON.stringify(tieOrderBackup))).status, 200);
  const afterTieOrder = (await call('GET', `/books/${tieOrderBook.id}`)).json;
  assert.equal(afterTieOrder.loans.length, 2);
  assert.equal(afterTieOrder.book.active_loan?.borrower, 'Carlos');

  // Backup sem created_at continua casando por borrower + lent_on.
  const noCreatedBackup = {
    app: 'orelha',
    books: [book],
    shelf: [{ book_id: book.id, status: null, owned_formats: '["physical"]' }],
    loans: [
      { book_id: book.id, borrower: 'Ana Paula', lent_on: '2026-05-02', returned_on: null },
    ],
  };
  assert.equal((await call('POST', '/import', JSON.stringify(noCreatedBackup))).status, 200);
  const afterNoCreated = (await call('GET', `/books/${book.id}`)).json;
  assert.equal(afterNoCreated.loans.length, 2);
  assert.equal(afterNoCreated.book.active_loan, null);
});

test('export.csv falha com 500 JSON antes de enviar cabeçalhos, goal rejeita booleano e clearDemoData preserva estante editada ou ligada a dados pessoais', async () => {
  // 1) goal: true não pode ser convertido para 1.
  await call('PUT', '/settings', { goal: 20 });
  assert.equal((await call('PUT', '/settings', { goal: true })).status, 400);
  assert.equal((await call('PUT', '/settings', { goal: false })).status, 400);
  assert.equal((await call('PUT', '/settings', { goal: '   ' })).status, 400);
  assert.equal((await call('GET', '/profile')).json.goal.target, 20);

  // 2) clearDemoData preserva shelf demo editada pelo usuário ou ligada a progress/quotes/favorites/drops pessoais.
  const demoUntouched = await newBook('Demo Intocado');
  const demoOwned = await newBook('Demo Posse Editada');
  const demoProgress = await newBook('Demo Com Progresso Real');
  const demoQuote = await newBook('Demo Com Trecho Real');
  const demoFav = await newBook('Demo Favoritado Real');
  const demoDrop = await newBook('Demo Com Abandono Real');
  for (const b of [demoUntouched, demoOwned, demoProgress, demoQuote, demoFav, demoDrop]) {
    db.prepare(`INSERT INTO shelf (book_id, status, demo) VALUES (?, 'want', 1)`).run(b.id);
  }
  await call('PUT', `/books/${demoOwned.id}/shelf`, { owned_formats: ['physical'] });
  await call('POST', `/books/${demoProgress.id}/progress`, { page: 42, on_day: '2026-06-10' });
  await call('POST', `/books/${demoQuote.id}/quotes`, { text: 'Trecho pessoal em livro demo' });
  db.prepare('INSERT INTO favorites (slot, book_id, demo) VALUES (?, ?, 0)').run(4, demoFav.id);
  db.prepare(`INSERT INTO drops (book_id, dropped_on, demo) VALUES (?, '2026-06-11', 0)`).run(demoDrop.id);

  assert.equal((await call('POST', '/demo/clear')).status, 200);
  assert.equal((await call('GET', `/books/${demoUntouched.id}`)).json.book.status, null);
  assert.deepEqual((await call('GET', `/books/${demoOwned.id}`)).json.book.owned_formats, ['physical']);
  assert.equal((await call('GET', `/books/${demoProgress.id}`)).json.book.current_page, 42);
  assert.equal((await call('GET', `/books/${demoQuote.id}`)).json.book.status, 'want');
  assert.equal((await call('GET', `/books/${demoFav.id}`)).json.book.status, 'want');
  assert.equal((await call('GET', `/books/${demoDrop.id}`)).json.book.status, 'want');

  // 3) Erro síncrono dentro de exportCsv devolve 500 JSON (não 200 text/csv vazio).
  const bad = await newBook('Autores Corrompidos CSV', { status: 'want' });
  db.prepare('UPDATE books SET authors = ? WHERE id = ?').run('{json-invalido', bad.id);
  try {
    const csvErr = await call('GET', '/export.csv');
    assert.equal(csvErr.status, 500);
    assert.ok(csvErr.json?.error);
  } finally {
    db.prepare('DELETE FROM books WHERE id = ?').run(bad.id);
  }
});
