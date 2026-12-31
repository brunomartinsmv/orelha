import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiCaller } from './api-caller.js';
import { freePort } from './free-port.js';

const dir = mkdtempSync(join(tmpdir(), 'orelha-subjects-patch-'));
process.env.ORELHA_DATA_DIR = dir;
process.env.ORELHA_NO_ENRICH = '1';
process.env.ORELHA_NO_QUOTES = '1';

const stubModule = (src) => `data:text/javascript,${encodeURIComponent(src)}`;
const noopStub = stubModule(`
  export const html = () => null;
  export const useState = (init) => [typeof init === 'function' ? init() : init, () => {}];
  export const useEffect = () => {};
  export const useRef = (v) => ({ current: v });
  export const act = async () => true;
  export const api = async () => ({});
  export const authorLine = () => '';
  export const formatDate = () => '';
  export const goBack = () => {};
  export const invalidate = () => {};
  export const localDate = () => '2026-01-01';
  export const navigate = () => {};
  export const num = (n) => String(n);
  export const OWNED_FORMATS = [];
  export const COMIC_OWNED_FORMATS = [];
  export const COMIC_FORMATS = [];
  export const COMIC_FORMAT_LABEL = {};
  export const plural = () => '';
  export const progressMetrics = () => ({ known: false, rawPct: 0, pct: 0, ariaValue: 0, hasFill: false, width: '0%', label: '' });
  export const queueShelfUpdate = async () => ({});
  export const ratingText = () => '';
  export const refreshLoanCaches = () => {};
  export const toast = () => {};
  export const useBookTone = () => '';
  export const useFetch = () => ({ data: null, error: null });
  export const usePageTitle = () => {};
  export const durationText = () => '';
  export const Cover = () => null;
  export const ErrorBox = () => null;
  export const Icon = {};
  export const Rail = () => null;
  export const ReadingEstimate = () => null;
  export const Sheet = () => null;
  export const StarInput = () => null;
  export const Stars = () => null;
  export const AddBookSheet = () => null;
  export const ListPickerSheet = () => null;
  export const LoanSheet = () => null;
  export const LogSheet = () => null;
  export const ProgressSheet = () => null;
  export const QuoteActions = () => null;
  export const QuoteSheet = () => null;
  export const GenrePicker = () => null;
  export const ReadingTime = () => null;
  export const TimerControl = () => null;
  export const rateExistingLog = async () => ({ status: 'synced' });
  export const useReadingSession = () => null;
`);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === '/vendor/htm-preact.js'
      || (context.parentURL?.endsWith('/public/app/views/book.js') && specifier.startsWith('../'))
    ) {
      return { url: noopStub, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db.js');
const { rebuildSubjects, visibleBookSubjects } = await import('../public/app/views/book.js');

let server;
let base;
let call;

before(async () => {
  const port = await freePort();
  server = createApp(
    { port, publicPort: 8443, tailnetHost: 'mac.example.ts.net', allowedDevices: { mac: ['100.64.0.10'] } },
    { fetchImpl: () => Promise.reject(new Error('network disabled in tests')) },
  );
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${port}`;
  call = createApiCaller(`${base}/api`);
});

after(() => {
  server.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('ida e volta do PATCH preserva etiquetas técnicas ocultas de other_subjects e evita duplicação', async () => {
  const created = await call('POST', '/books', {
    title: 'Livro com Etiquetas Técnicas',
    authors: 'Autora Teste',
    subjects: [
      'Fantasy',
      'nyt:hardcover-fiction=2021-05-09',
      'Accessible book',
      'Protected DAISY',
      'Sertão',
    ],
  });
  assert.equal(created.status, 200);
  const bookId = created.json.id;

  const initialPage = (await call('GET', `/books/${bookId}`)).json;
  assert.deepEqual(initialPage.book.genres, ['fantasy']);
  assert.deepEqual(initialPage.book.other_subjects, ['Sertão']);
  assert.deepEqual(visibleBookSubjects(initialPage.book), ['Fantasy', 'Sertão']);

  // 1) Cliente que remonta subjects só a partir dos gêneros e other_subjects visíveis:
  //    o PATCH no servidor preserva as etiquetas técnicas ocultas sem expô-las em other_subjects.
  const patchFromVisibleOnly = await call('PATCH', `/books/${bookId}`, {
    subjects: ['Fantasy', 'Ficção científica', 'Sertão', 'Viagem'],
  });
  assert.equal(patchFromVisibleOnly.status, 200);

  const afterVisiblePatch = (await call('GET', `/books/${bookId}`)).json;
  assert.deepEqual(afterVisiblePatch.book.genres, ['scifi', 'fantasy']);
  assert.deepEqual(afterVisiblePatch.book.other_subjects, ['Sertão', 'Viagem']);
  assert.deepEqual(visibleBookSubjects(afterVisiblePatch.book), ['Fantasy', 'Ficção científica', 'Sertão', 'Viagem']);
  assert.deepEqual(afterVisiblePatch.book.subjects, [
    'Fantasy',
    'Ficção científica',
    'Sertão',
    'Viagem',
    'nyt:hardcover-fiction=2021-05-09',
    'Accessible book',
    'Protected DAISY',
  ]);

  // 2) EditSheet (rebuildSubjects) preserva as ocultas ao remover um gênero e editar "Outros assuntos",
  //    e o PATCH não cria duplicatas.
  const allGenres = (await call('GET', '/genres')).json;
  const rebuilt = rebuildSubjects(afterVisiblePatch.book, {
    genres: ['scifi'],
    initialGenres: afterVisiblePatch.book.genres,
    allGenres,
    otherSubjects: 'Memória',
    otherChanged: true,
  });
  assert.deepEqual(rebuilt, [
    'Ficção científica',
    'Memória',
    'nyt:hardcover-fiction=2021-05-09',
    'Accessible book',
    'Protected DAISY',
  ]);

  const patchFromEditSheet = await call('PATCH', `/books/${bookId}`, { subjects: rebuilt });
  assert.equal(patchFromEditSheet.status, 200);

  const afterEditSheet = (await call('GET', `/books/${bookId}`)).json;
  assert.deepEqual(afterEditSheet.book.genres, ['scifi']);
  assert.deepEqual(afterEditSheet.book.other_subjects, ['Memória']);
  assert.deepEqual(visibleBookSubjects(afterEditSheet.book), ['Ficção científica', 'Memória']);
  assert.deepEqual(afterEditSheet.book.subjects, [
    'Ficção científica',
    'Memória',
    'nyt:hardcover-fiction=2021-05-09',
    'Accessible book',
    'Protected DAISY',
  ]);

  // 3) Limpar gêneros e "Outros assuntos" no EditSheet zera o que é visível e mantém as etiquetas ocultas intactas.
  const clearedRebuilt = rebuildSubjects(afterEditSheet.book, {
    genres: [],
    initialGenres: afterEditSheet.book.genres,
    allGenres,
    otherSubjects: '',
    otherChanged: true,
  });
  await call('PATCH', `/books/${bookId}`, { subjects: clearedRebuilt });
  const afterClear = (await call('GET', `/books/${bookId}`)).json;
  assert.deepEqual(afterClear.book.genres, []);
  assert.deepEqual(afterClear.book.other_subjects, []);
  assert.deepEqual(visibleBookSubjects(afterClear.book), []);
  assert.deepEqual(afterClear.book.subjects, [
    'nyt:hardcover-fiction=2021-05-09',
    'Accessible book',
    'Protected DAISY',
  ]);
});

test('PATCH sem etiquetas técnicas continua limpando subjects para [] e PATCH sem subjects não mexe nas etiquetas', async () => {
  const created = await call('POST', '/books', {
    title: 'Livro Comum',
    authors: 'Autora Comum',
    subjects: ['Fantasia', 'Viagem'],
  });
  const bookId = created.json.id;

  const rename = await call('PATCH', `/books/${bookId}`, { title: 'Livro Renomeado' });
  assert.equal(rename.status, 200);
  assert.deepEqual((await call('GET', `/books/${bookId}`)).json.book.subjects, ['Fantasia', 'Viagem']);

  const cleared = await call('PATCH', `/books/${bookId}`, { subjects: [] });
  assert.equal(cleared.status, 200);
  assert.deepEqual((await call('GET', `/books/${bookId}`)).json.book.subjects, []);
});
