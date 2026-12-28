import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'orelha-ol-'));
process.env.ORELHA_DATA_DIR = dir;
process.env.ORELHA_NO_ENRICH = '1';

const { db } = await import('../server/db.js');
const ol = await import('../server/openlibrary.js');

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function withFetch(t, impl) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  t.after(() => {
    globalThis.fetch = original;
  });
}

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

test('cleanSubjects remove ruído, duplicatas, strings longas e limita a 10', () => {
  const result = ol.cleanSubjects([
    'Fiction',
    'New York Times bestseller',
    'Ficção científica',
    'ficção científica',
    'Assunto com data 1984',
    'Com: dois pontos',
    'Um assunto extremamente longo que ultrapassa quarenta caracteres',
    'Distopia',
    'Filosofia',
    'Política',
    'Sertão',
    'Memória',
    'Viagem',
    'Tempo',
    'Natureza',
    'Família',
    'História',
    'Extra 11',
  ]);
  assert.equal(result.length, 10);
  assert.equal(result[0], 'Ficção científica');
  assert.ok(!result.includes('Fiction'));
  assert.ok(!result.includes('Extra 11'));
});

test('cleanDescription limpa markdown, notas de rodapé e seções de metadados', () => {
  const raw = {
    value: 'Sinopse [com link](https://example.com) e [ref][1].\r\n\r\n\r\nSegundo parágrafo.\n[1]: https://example.com\n---\nContains:\nAlgo extra',
  };
  assert.equal(ol.cleanDescription(raw), 'Sinopse com link e ref.\n\nSegundo parágrafo.');
  assert.equal(ol.cleanDescription('Texto.\n(source: Wikipedia)'), 'Texto.');
  assert.equal(ol.cleanDescription(''), null);
});

test('normalizeDoc preserva coautores não-latinos, valida ol_key e limpa ISBNs', () => {
  const doc = ol.normalizeDoc({
    key: '/works/OL12345W',
    title: 'ワンピース',
    author_name: ['尾田栄一郎', '鳥山明', '[author not identified]'],
    isbn: ['invalido', '978-0-441-17271-9', '0441172717'],
    cover_i: 99,
    editions: {
      docs: [{ title: 'One Piece', language: ['por'], cover_i: 101 }],
    },
  });
  assert.equal(doc.ol_key, 'OL12345W');
  assert.equal(doc.title, 'One Piece');
  assert.equal(doc.title_is_pt, 1);
  assert.equal(doc.original_title, 'ワンピース');
  assert.deepEqual(doc.authors, ['尾田栄一郎', '鳥山明']);
  assert.equal(doc.isbn, '9780441172719');
  assert.equal(doc.cover_id, 101);

  // Não colapsa dois títulos não-latinos distintos via chave vazia.
  const jpPt = ol.normalizeDoc({
    key: '/works/OL54321W',
    title: 'ノルウェイの森',
    author_name: ['村上春樹'],
    editions: {
      docs: [{ title: '挪威的森林', language: ['por'] }],
    },
  });
  assert.equal(jpPt.title, '挪威的森林');
  assert.equal(jpPt.original_title, 'ノルウェイの森');

  // Rejeita work key inválida.
  assert.equal(ol.normalizeDoc({ key: '/works/../../secret', title: 'Teste' }), null);
});

test('sanitizeSearchQuery neutraliza ":" e operadores Solr sem alterar buscas simples', () => {
  assert.equal(ol.sanitizeSearchQuery('Importado Editado Fulana de Tal'), 'Importado Editado Fulana de Tal');
  assert.equal(ol.sanitizeSearchQuery('Grande Sertão: Veredas'), 'Grande Sertão Veredas');
  assert.equal(ol.sanitizeSearchQuery('Crime AND Punishment OR (Notes)'), 'Crime and Punishment or Notes');
  assert.equal(ol.sanitizeSearchQuery(':::'), '');
});

test('searchBooks escapa ":" na query, mescla pt e coalesce requisições in-flight', async (t) => {
  db.exec('DELETE FROM api_cache');
  const urls = [];
  withFetch(t, async (url) => {
    urls.push(String(url));
    await new Promise((r) => setTimeout(r, 20));
    if (String(url).startsWith('https://itunes.apple.com/')) return jsonResponse({ results: [] });
    const q = new URL(url).searchParams.get('q');
    assert.ok(!q.includes('Sertão:'), `query não escapou ":" -> ${q}`);
    if (q.includes('language:por')) {
      return jsonResponse({
        docs: [{
          key: '/works/OL100W',
          title: 'The Devil to Pay in the Backlands',
          author_name: ['João Guimarães Rosa'],
          editions: { docs: [{ title: 'Grande Sertão: Veredas', language: ['por'], cover_i: 7 }] },
        }],
      });
    }
    return jsonResponse({
      docs: [{
        key: '/works/OL100W',
        title: 'The Devil to Pay in the Backlands',
        author_name: ['João Guimarães Rosa'],
        number_of_pages_median: 600,
      }],
    });
  });

  const [a, b] = await Promise.all([
    ol.searchBooks('Grande Sertão: Veredas'),
    ol.searchBooks('Grande Sertão: Veredas'),
  ]);
  // Duas chamadas concorrentes para a mesma busca geram apenas 3 requests (general + pt + Apple Books), não 6.
  assert.equal(urls.length, 3);
  const bgGeneral = new URL(urls.find((u) => u.includes('openlibrary.org') && !u.includes('language%3Apor')));
  const bgPt = new URL(urls.find((u) => u.includes('openlibrary.org') && u.includes('language%3Apor')));
  assert.ok(bgGeneral.searchParams.get('fields').includes('editions'), 'modo padrão mantém editions na consulta geral');
  assert.equal(bgPt.searchParams.get('limit'), '15');
  assert.equal(a[0].title, 'Grande Sertão: Veredas');
  assert.equal(a[0].pages, 600);
  assert.deepEqual(b, a);

  // Modo interativo (/api/search) dispensa editions na consulta geral, mas preserva limit=15 e editions em português.
  urls.length = 0;
  db.exec('DELETE FROM api_cache');
  const interactiveRes = await ol.searchBooks('Grande Sertão: Veredas', { interactive: true });
  const intGeneral = new URL(urls.find((u) => u.includes('openlibrary.org') && !u.includes('language%3Apor')));
  const intPt = new URL(urls.find((u) => u.includes('openlibrary.org') && u.includes('language%3Apor')));
  assert.ok(!intGeneral.searchParams.get('fields').includes('editions'), 'busca interativa não pede editions na geral');
  assert.ok(intPt.searchParams.get('fields').includes('editions'), 'busca interativa mantém editions em português');
  assert.equal(intPt.searchParams.get('limit'), '15');
  assert.equal(interactiveRes[0].title, 'Grande Sertão: Veredas');
});

test('mescla PT em searchBooks preserva year, isbn, cover_id e subjects quando ptDoc não os traz', async (t) => {
  db.exec('DELETE FROM api_cache');
  withFetch(t, async (url) => {
    const s = String(url);
    if (s.startsWith('https://itunes.apple.com/')) return jsonResponse({ results: [] });
    const q = new URL(url).searchParams.get('q');
    if (q.includes('language:por')) {
      return jsonResponse({
        docs: [{
          key: '/works/OL150W',
          title: 'Dune',
          author_name: ['Frank Herbert'],
          editions: { docs: [{ title: 'Duna', language: ['por'] }] },
        }],
      });
    }
    return jsonResponse({
      docs: [{
        key: '/works/OL150W',
        title: 'Dune',
        author_name: ['Frank Herbert'],
        first_publish_year: 1965,
        number_of_pages_median: 680,
        isbn: ['9780441172719'],
        cover_i: 4242,
        subject: ['Science fiction', 'Ecology'],
      }],
    });
  });

  const [book] = await ol.searchBooks('Dune');
  assert.equal(book.title, 'Duna');
  assert.equal(book.title_is_pt, 1);
  assert.equal(book.year, 1965);
  assert.equal(book.pages, 680);
  assert.equal(book.isbn, '9780441172719');
  assert.equal(book.cover_id, 4242);
  assert.deepEqual(book.subjects, ['Science fiction', 'Ecology']);
});

test('fetchJson faz retry com backoff curto em 429/503', async (t) => {
  db.exec('DELETE FROM api_cache');
  let attempts = 0;
  withFetch(t, async () => {
    attempts++;
    if (attempts === 1) return jsonResponse({ error: 'rate limited' }, { status: 429, headers: { 'Retry-After': '0' } });
    if (attempts === 2) return jsonResponse({ error: 'unavailable' }, { status: 503 });
    return jsonResponse({ title: 'Obra Recuperada', description: 'Ok', subjects: ['Fantasia'], covers: [12] });
  });

  const details = await ol.workDetails('OL200W');
  assert.equal(attempts, 3);
  assert.equal(details.title, 'Obra Recuperada');
  assert.equal(details.cover_id, 12);
});

test('searchIsbn normaliza x->X, limpa subjects da BrasilAPI e propaga erro upstream', async (t) => {
  db.exec('DELETE FROM api_cache');
  const seenUrls = [];
  withFetch(t, async (url) => {
    const s = String(url);
    seenUrls.push(s);
    if (s.includes('openlibrary.org')) return jsonResponse({ docs: [] });
    if (s.includes('brasilapi.com.br/api/isbn/v1/044117271X')) {
      return jsonResponse({
        title: 'Duna',
        authors: ['Frank Herbert'],
        year: 1965,
        page_count: 680,
        subjects: ['Fiction', 'Ficção científica', 'ficção científica', 'Assunto: sujo'],
        synopsis: 'No planeta Arrakis.',
      });
    }
    return new Response('', { status: 404 });
  });

  const results = await ol.searchBooks('044117271x');
  assert.equal(results.length, 1);
  assert.equal(results[0].isbn, '044117271X');
  assert.equal(results[0].cover_isbn, '044117271X');
  assert.equal(results[0].source, 'brasilapi');
  assert.deepEqual(results[0].subjects, ['Ficção científica']);
  assert.ok(seenUrls.some((u) => u.endsWith('/044117271X')));

  // Quando OL e BrasilAPI falham por rede/5xx, propaga erro upstream (502) em vez de retornar [].
  withFetch(t, async () => {
    throw new Error('network down');
  });
  await assert.rejects(
    () => ol.searchBooks('9780441172719'),
    (err) => err.upstream === true,
  );
});

test('workDetails, fetchWorkDoc e communityData bloqueiam olKey inválida sem chamar rede', async (t) => {
  let called = false;
  withFetch(t, async () => {
    called = true;
    return jsonResponse({});
  });

  assert.equal(await ol.workDetails('../account'), null);
  assert.equal(await ol.fetchWorkDoc('OL1W OR *:*'), null);
  const comm = await ol.communityData('invalid/key?x=1');
  assert.deepEqual(comm, { average: null, count: 0, counts: null, want: 0, reading: 0, read: 0 });
  assert.equal(called, false);
});
