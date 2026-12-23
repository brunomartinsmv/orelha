import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createShortcuts } from '../public/app/shortcuts.js';

const stub = `data:text/javascript,${encodeURIComponent('export const useEffect = () => {}; export const useMemo = (fn) => fn(); export const useState = (v) => [v, () => {}];')}`;
registerHooks({
  resolve: (specifier, context, next) => (specifier === '/vendor/htm-preact.js' ? { url: stub, shortCircuit: true } : next(specifier, context)),
});
const { filterQuotes, goBack, initRouter, navigate } = await import('../public/app/lib.js');

const page = { closest: () => null };
const field = { closest: () => ({}) };
const press = (key, extra = {}) => ({ key, target: page, ...extra });

test('busca abre com /, Ctrl+K e Cmd+K, e a ajuda com ?', () => {
  const resolve = createShortcuts();
  assert.deepEqual(resolve(press('/')), { type: 'search' });
  assert.deepEqual(resolve(press('k', { ctrlKey: true })), { type: 'search' });
  assert.deepEqual(resolve(press('K', { metaKey: true })), { type: 'search' });
  assert.deepEqual(resolve(press('?', { shiftKey: true })), { type: 'help' });
  assert.equal(resolve(press('k')), null);
});

test('g + letra navega dentro do prazo e uma tecla errada cancela a sequência', () => {
  let time = 0;
  const resolve = createShortcuts({ now: () => time });
  resolve(press('g'));
  assert.deepEqual(resolve(press('e')), { type: 'go', path: '/estante' });
  assert.equal(resolve(press('e')), null);
  resolve(press('g'));
  resolve(press('x'));
  assert.equal(resolve(press('e')), null);
  resolve(press('g'));
  time = 5000;
  assert.equal(resolve(press('e')), null);
  resolve(press('g'));
  assert.equal(resolve(press('constructor')), null);
});

test('atalhos não agem em campos, composição de texto, diálogos abertos nem quando desligados', () => {
  const resolve = createShortcuts();
  for (const key of ['/', '?', 'g']) assert.equal(resolve(press(key, { target: field })), null);
  assert.equal(resolve(press('k', { ctrlKey: true, target: field })), null);
  assert.equal(resolve(press('/', { isComposing: true })), null);
  assert.equal(resolve(press('/', { defaultPrevented: true })), null);
  assert.equal(resolve(press('/', { ctrlKey: true })), null);
  assert.equal(createShortcuts({ blocked: () => true })(press('/')), null);

  const off = createShortcuts({ singleKeys: () => false });
  assert.equal(off(press('/')), null);
  assert.deepEqual(off(press('k', { ctrlKey: true })), { type: 'search' });
});

test('filterQuotes ignora acentos e casa palavras entre texto, título e autor', () => {
  const quotes = [
    { text: 'Viver é muito perigoso.', book: { title: 'Grande Sertão: Veredas', authors: ['Guimarães Rosa'] } },
    { text: 'Tudo no mundo começou com um sim.', book: { title: 'A Hora da Estrela', authors: ['Clarice Lispector'] } },
  ];
  assert.equal(filterQuotes(quotes, '  '), quotes);
  assert.deepEqual(filterQuotes(quotes, 'SERTAO perigoso'), [quotes[0]]);
  assert.deepEqual(filterQuotes(quotes, 'comecou clarice'), [quotes[1]]);
  assert.deepEqual(filterQuotes(quotes, 'viver clarice'), []);
});

test('goBack usa o histórico do app e, em link direto, vai para a tela de cima', () => {
  const entries = [{ state: null, url: '/trechos' }];
  let backs = 0;
  const location = { pathname: '/trechos', search: '' };
  const write = (state, url) => { entries[entries.length - 1] = { state, url }; location.pathname = url; };
  globalThis.location = location;
  globalThis.window = { scrollY: 0, scrollTo() {}, addEventListener() {} };
  globalThis.document = { addEventListener() {} };
  globalThis.history = {
    get state() { return entries.at(-1).state; },
    pushState(state, _t, url) { entries.push({}); write(state, url); },
    replaceState(state, _t, url) { write(state, url); },
    back() { backs += 1; },
  };
  initRouter();

  goBack('/voce');
  assert.deepEqual([backs, entries.length, location.pathname], [0, 1, '/voce']);
  navigate('/listas');
  navigate('/listas/1', { replace: true });
  goBack('/voce');
  assert.equal(backs, 1);
});
