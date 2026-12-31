import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = join(import.meta.dirname, '..');
const VENDOR_URL = pathToFileURL(join(ROOT, 'public', 'vendor', 'htm-preact.js')).href;
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');

// Stub leve de /vendor/htm-preact.js usando o html real do htm e hooks simples no Node.
const preactStubUrl = `data:text/javascript,${encodeURIComponent(`
  export { html } from ${JSON.stringify(VENDOR_URL)};
  export const useState = (init) => [typeof init === 'function' ? init() : init, () => {}];
  export const useEffect = () => {};
  export const useLayoutEffect = () => {};
  export const useMemo = (fn) => fn();
  export const useRef = (v) => ({ current: v });
`)}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '/vendor/htm-preact.js') {
      return { url: preactStubUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const spine = await import('../public/app/spine.js');
const { progressMetrics } = await import('../public/app/lib.js');
const { ReadingCard } = await import('../public/app/views/home.js');
const { Favorites } = await import('../public/app/views/you.js');
const { ProgressSheet } = await import('../public/app/sheets.js');

function luminance(hex) {
  const c = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function contrastRatio(hexA, hexB) {
  const la = luminance(hexA);
  const lb = luminance(hexB);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

test('spineLayout lida com títulos iniciados por ":", vazios e normais sem lançar erro', () => {
  const colon = spine.spineLayout({ id: 'b-colon', title: ': O Filme', authors: ['Ana Silva'], pages: 220, genres: [] });
  assert.ok(colon, 'retorna layout para título começando com ":"');
  assert.ok(colon.lines.length >= 1 && colon.lines[0].length > 0);
  assert.ok(Number.isFinite(colon.size) && colon.size > 0);
  assert.ok(colon.width >= 22 && colon.height >= 158);

  const onlyColons = spine.spineLayout({ id: 'b-only-colon', title: ':::', authors: [], pages: 120, genres: [] });
  assert.ok(onlyColons && onlyColons.lines.length >= 1 && Number.isFinite(onlyColons.size));

  const empty = spine.spineLayout({ id: 'b-empty', title: '   ', authors: [], pages: 0, genres: [] });
  assert.ok(empty && empty.lines.length >= 1 && Number.isFinite(empty.size));

  const normal = spine.spineLayout({
    id: 'b-sertao',
    title: 'Grande Sertão: Veredas',
    authors: ['João Guimarães Rosa'],
    pages: 608,
    genres: ['brazilian'],
  });
  assert.equal(normal.lines.join(' '), 'Grande Sertão');
  assert.equal(normal.author, 'Rosa');
  assert.ok(normal.width > colon.width, 'livro de 608 pág. tem lombada mais larga que livro de 220 pág.');
});

test('spineLayout reutiliza cache e spineFontKey permanece estável ao reordenar/filtrar livros', () => {
  const b1 = { id: 'cache-1', title: 'Dom Casmurro', authors: ['Machado de Assis'], pages: 256, genres: ['brazilian'] };
  const b2 = { id: 'cache-2', title: 'Duna', authors: ['Frank Herbert'], pages: 680, genres: ['scifi'] };

  const first = spine.spineLayout(b1);
  const second = spine.spineLayout(b1);
  assert.strictEqual(first, second, 'mesmo livro retorna o mesmo objeto em cache');

  const keyA = spine.spineFontKey([b1, b2]);
  const keyB = spine.spineFontKey([b2, b1]);
  assert.equal(keyA, keyB, 'chave de fontes não muda com reordenação');
  assert.equal(spine.spineFontKey([]), '');
});

test('tokens do tema claro em public/styles.css atendem contraste WCAG AA (>= 4,5:1) sem depender de light-dark()', () => {
  const css = read('public', 'styles.css');
  assert.doesNotMatch(css, /\blight-dark\(/, 'não usa light-dark() para preservar Safari/iOS 16.2–17.4');

  const parseHexTokens = (block) => {
    const out = {};
    for (const m of block.matchAll(/(--[a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\b/g)) {
      out[m[1]] = m[2];
    }
    return out;
  };

  const mediaLight = css.match(/@media \(prefers-color-scheme: light\)\s*\{\s*:root:not\(\[data-theme="dark"\]\)\s*\{([\s\S]*?)\}\s*\}/);
  const explicitLight = css.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\}/);
  assert.ok(mediaLight && explicitLight, 'blocos de tema claro encontrados');

  const tokens = parseHexTokens(explicitLight[1]);
  assert.deepEqual(parseHexTokens(mediaLight[1]), tokens, 'tokens do tema claro automático e manual permanecem idênticos');

  for (const name of ['--bg', '--bg-raised', '--surface', '--surface-2', '--ink', '--ink-2', '--ink-3', '--brass', '--brass-ink', '--coral', '--coral-ink']) {
    assert.ok(tokens[name], `token ${name} definido no tema claro`);
  }

  const surfaces = ['--bg', '--bg-raised', '--surface', '--surface-2'];
  for (const fg of ['--ink', '--ink-2', '--ink-3', '--brass', '--coral']) {
    for (const bg of surfaces) {
      const ratio = contrastRatio(tokens[fg], tokens[bg]);
      assert.ok(ratio >= 4.5, `modo claro ${fg} (${tokens[fg]}) sobre ${bg} (${tokens[bg]}) = ${ratio.toFixed(2)} < 4.5`);
    }
  }

  assert.ok(
    contrastRatio(tokens['--brass-ink'], tokens['--brass']) >= 4.5,
    'contraste de --brass-ink sobre --brass no modo claro >= 4.5',
  );
  assert.ok(
    contrastRatio(tokens['--coral-ink'], tokens['--coral']) >= 4.5,
    'contraste de --coral-ink sobre --coral no modo claro >= 4.5',
  );

  assert.match(css, /\.toast\.err\s*\{\s*background:\s*var\(--coral\);\s*color:\s*var\(--coral-ink\);/, '.toast.err usa --coral-ink');
});

test('public/styles.css corrige layout de .offline-pill, overflow-x: clip, .home-quote em desktop e .list-row mobile', () => {
  const css = read('public', 'styles.css');
  assert.match(css, /\.app\s*\{[^}]*overflow-x:\s*clip;/, '.app previne overflow horizontal de 100vw');
  assert.match(css, /@media \(min-width: 820px\)[\s\S]*?\.offline-pill\s*\{\s*top:\s*72px;/, '.offline-pill não sobrepõe .tabbar fixa no desktop');
  assert.doesNotMatch(css, /@media \(max-height: 629\.98px\)\s*\{\s*\.home-quote/, 'max-height: 629.98px não é global');
  assert.match(css, /@media \(max-width: 819\.98px\) and \(max-height: 629\.98px\)\s*\{\s*\.home-quote/, 'max-height: 629.98px restrito ao mobile');
  assert.match(css, /@media \(max-width: 520px\)[\s\S]*?\.list-row \.row-actions\s*\{[^}]*grid-column:\s*1 \/ -1;/, '.list-row empilha ações no mobile estreito');
  assert.doesNotMatch(css, /\.spoiler\.shown\b/, 'regra morta .spoiler.shown removida');
});

test('site/index.html e site/styles.css corrigem ARIA da estante, rotação de Sapiens, foco claro e reduced-motion', () => {
  const html = read('site', 'index.html');
  const css = read('site', 'styles.css');

  assert.doesNotMatch(html, /<svg[^>]*class="hero-shelf-svg"[^>]*role="img"/, 'SVG interativo não usa role="img"');
  assert.match(html, /<svg[^>]*class="hero-shelf-svg"[^>]*role="group"/, 'SVG interativo usa role="group"');
  assert.equal((html.match(/class="spine-group"/g) || []).length, 15, 'todas as 15 lombadas seguem presentes');
  assert.equal((html.match(/aria-pressed="/g) || []).length, 15, 'lombadas declaram aria-pressed');

  assert.match(
    html,
    /<g transform="rotate\(-7 694 210\)">\s*<g class="spine-group" data-book="sapiens"/,
    'rotação de Sapiens isolada em <g> pai para não ser sobrescrita no hover',
  );
  assert.doesNotMatch(html, /data-book="sapiens"[^>]*transform="/, 'transform removido do .spine-group de Sapiens');
  assert.match(html, /prefers-reduced-motion: reduce[\s\S]*?demoVideo\.pause\(\)/, 'vídeo respeita prefers-reduced-motion');

  const paper = css.match(/--paper:\s*(#[0-9a-fA-F]{6})/)?.[1];
  const brassDark = css.match(/--brass-dark:\s*(#[0-9a-fA-F]{6})/)?.[1];
  assert.ok(paper && brassDark);
  assert.ok(contrastRatio(brassDark, paper) >= 4.5, 'foco --brass-dark sobre --paper >= 4.5');
  assert.match(css, /:focus-visible\s*\{\s*outline:\s*2px solid var\(--brass-dark\);/, ':focus-visible usa --brass-dark no papel claro');
  assert.match(css, /:focus:not\(:focus-visible\)\s*\{\s*outline:\s*none;/, 'suprime anel de foco azul ao clicar com mouse/toque');
  assert.match(css, /:is\(\.hero-shell, \.install-band, \.footer\)\s*:focus-visible\s*\{\s*outline-color:\s*var\(--brass-light\);/, 'seções escuras mantêm --brass-light no foco');

  assert.match(html, /id="shelf-peek"[^>]*role="dialog"[^>]*aria-modal="true"/, 'clicar na lombada abre diálogo BookPeek acessível');
  assert.match(html, /id="peek-shelve"[^>]*>Guardar na estante<\/button>/, 'diálogo permite guardar o livro de volta na estante');
  const heroLead = html.match(/<p class="hero-lead">([\s\S]*?)<\/p>/)?.[1] || '';
  assert.ok(heroLead.trim().length > 0, 'hero-lead presente');
  assert.doesNotMatch(heroLead, /\b(Node\.js|SQLite|Tailscale)\b/, 'copy principal do hero não mistura jargão técnico de stack');
});

test('site/index.html e site/styles.css otimizam layout, toque e BookPeek para celular', () => {
  const html = read('site', 'index.html');
  const css = read('site', 'styles.css');

  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/, 'viewport usa viewport-fit=cover');
  assert.match(html, /<meta name="theme-color" content="#0E1A16"/, 'theme-color alinha a barra do sistema ao topo escuro');
  assert.match(html, /class="shelf-hint-scroll"/, 'dica dedicada para estante rolável no celular');

  assert.match(css, /@media \(max-width: 759\.98px\)[\s\S]*?\.hero-shell\s*\{[^}]*min-height:\s*100svh;/, 'abertura preenche a primeira tela no celular');
  assert.match(css, /@media \(max-width: 759\.98px\)[\s\S]*?\.nav a\s*\{[^}]*white-space:\s*nowrap;[^}]*min-height:\s*44px;/, 'navegação mobile não quebra linha e tem alvo de 44px');
  assert.match(css, /@media \(max-width: 759\.98px\)[\s\S]*?\.ledger-row\s*\{[^}]*gap:\s*6px;/, 'ledger-row mobile mantém rótulo colado à descrição');
  assert.match(css, /\.peek-foot\s*\{[^}]*grid-template-columns:\s*1fr 1fr;/, 'ações do BookPeek mobile ficam em grade tocável');
  assert.match(css, /env\(safe-area-inset-top\)/, 'respeita safe-area superior');
  assert.match(css, /env\(safe-area-inset-bottom\)/, 'respeita safe-area inferior');
});

function walkVnode(node, fn) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walkVnode(n, fn)); return; }
  fn(node);
  walkVnode(node.props?.children, fn);
}

function textOfVnode(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOfVnode).join('');
  return textOfVnode(node.props?.children);
}

test('progressMetrics preserva preenchimento visível em avanços pequenos, limita antes de 100% e trata total ausente', () => {
  assert.deepEqual(progressMetrics(180, null), {
    known: false, rawPct: 0, pct: 0, ariaValue: 0, hasFill: false, width: '0%', label: '',
  });
  assert.deepEqual(progressMetrics(0, 503), {
    known: true, rawPct: 0, pct: 0, ariaValue: 0, hasFill: false, width: '0%', label: '0%',
  });

  const start = progressMetrics(1, 503);
  assert.equal(start.known, true);
  assert.equal(start.hasFill, true);
  assert.equal(start.width, '0.2%');
  assert.equal(start.label, '<1%');
  assert.equal(start.ariaValue, 0.2);

  const tiny = progressMetrics(1, 50_000);
  assert.equal(tiny.hasFill, true);
  assert.equal(tiny.width, '0.01%');
  assert.equal(tiny.ariaValue, 0.1);
  assert.equal(tiny.label, '<1%');

  const almostOne = progressMetrics(5, 503);
  assert.equal(almostOne.label, '<1%');
  assert.equal(almostOne.ariaValue, 0.9);

  const mid = progressMetrics(118, 182);
  assert.equal(mid.hasFill, true);
  assert.equal(mid.pct, 65);
  assert.equal(mid.label, '65%');
  assert.equal(mid.width, '64.84%');

  const almostDone = progressMetrics(502, 503);
  assert.equal(almostDone.pct, 99);
  assert.equal(almostDone.label, '99%');
  assert.equal(almostDone.width, '99.8%');

  assert.equal(progressMetrics(503, 503).label, '100%');
  assert.equal(progressMetrics(250, 200).width, '100%');
  assert.equal(progressMetrics(-3, 200).hasFill, false);
});

test('ReadingCard preenche barra para pág. 1 de 503, oculta barra vazia sem total e estilos garantem largura mínima', () => {
  const withPages = ReadingCard({
    book: { id: 'OL93082W', title: 'Divina comedia', authors: ['Dante Alighieri'], pages: 503, current_page: 1 },
  });
  let bar = null;
  let editText = '';
  walkVnode(withPages, (n) => {
    if (n.type === 'span' && n.props?.role === 'progressbar') bar = n;
    if (n.type === 'span' && n.props?.class === 'progress-edit') editText = textOfVnode(n);
  });
  assert.ok(bar, 'livro com total de páginas exibe a barra de progresso');
  assert.equal(bar.props['aria-valuenow'], 0.2);
  assert.equal(bar.props['aria-valuetext'], '<1%');
  assert.equal(bar.props.children?.props?.class, 'filled');
  assert.equal(bar.props.children?.props?.style?.width, '0.2%');
  assert.equal(editText, '<1%');

  const notStarted = ReadingCard({
    book: { id: 'b-zero', title: 'Início', authors: ['Autor'], pages: 300, current_page: null },
  });
  let zeroBar = null;
  walkVnode(notStarted, (n) => {
    if (n.type === 'span' && n.props?.role === 'progressbar') zeroBar = n;
  });
  assert.ok(zeroBar, 'livro com total ainda no começo exibe a barra vazia');
  assert.equal(zeroBar.props.children?.props?.class, '');
  assert.equal(zeroBar.props.children?.props?.style?.width, '0%');

  const withoutPages = ReadingCard({
    book: { id: 'c_odisseia', title: 'Odisseia', authors: ['Homero'], pages: null, current_page: 180 },
  });
  let missingBar = null;
  let missingEdit = '';
  walkVnode(withoutPages, (n) => {
    if (n.type === 'span' && n.props?.role === 'progressbar') missingBar = n;
    if (n.type === 'span' && n.props?.class === 'progress-edit') missingEdit = textOfVnode(n);
  });
  assert.equal(missingBar, null, 'livro sem total de páginas não mostra barra falsa em 0%');
  assert.equal(missingEdit, 'definir total');

  const css = read('public', 'styles.css');
  assert.match(css, /\.progress > i\.filled\s*\{\s*min-width:\s*6px;\s*\}/, 'barra preenchida garante largura mínima visível');
  assert.match(css, /\.goal-bar > i\.filled\s*\{\s*min-width:\s*4px;\s*\}/, 'barra fina da meta garante largura mínima visível');
  assert.match(css, /\.stars-input\.inline\s*\{[^}]*touch-action:\s*pan-y;/, 'estrelas inline permitem rolagem vertical no toque');
});

test('ProgressSheet exibe campo opcional de total de páginas quando o livro não tem total e barra preenchida quando tem', () => {
  const withoutTotal = ProgressSheet({
    book: { id: 'c_odisseia', title: 'Odisseia', authors: ['Homero'], pages: null, current_page: 180 },
    onClose: () => {},
  });
  const inputsWithout = [];
  let barWithout = null;
  walkVnode(withoutTotal, (n) => {
    if (n.type === 'input') inputsWithout.push(n);
    if (n.type === 'div' && n.props?.role === 'progressbar') barWithout = n;
  });
  assert.equal(inputsWithout.length, 2, 'livro sem total exibe página atual e total de páginas');
  assert.equal(inputsWithout[1].props.placeholder, 'Opcional');
  assert.equal(barWithout, null, 'sem total informado não mostra barra vazia');

  const withTotal = ProgressSheet({
    book: { id: 'OL93082W', title: 'Divina comedia', authors: ['Dante Alighieri'], pages: 503, current_page: 1 },
    onClose: () => {},
  });
  const inputsWith = [];
  let barWith = null;
  let sheetText = '';
  walkVnode(withTotal, (n) => {
    if (n.type === 'input') inputsWith.push(n);
    if (n.type === 'div' && n.props?.role === 'progressbar') barWith = n;
  });
  sheetText = textOfVnode(withTotal);
  assert.equal(inputsWith.length, 1, 'livro com total mantém formulário simples');
  assert.ok(barWith, 'livro com total exibe barra de progresso');
  assert.equal(barWith.props.children?.props?.class, 'filled');
  assert.equal(barWith.props.children?.props?.style?.width, '0.2%');
  assert.match(sheetText, /<1% do livro/);
});

test('Favorites exibe "Meus favoritos" por nota (incluindo arcos de HQ), sem botões manuais e com grade responsiva', () => {
  const emptyTree = Favorites({ items: [null, null] });
  let heading = '';
  let buttons = 0;
  walkVnode(emptyTree, (n) => {
    if (n.type === 'h2') heading = textOfVnode(n);
    if (n.type === 'button') buttons++;
  });
  assert.equal(heading, 'Meus favoritos');
  assert.equal(buttons, 0, 'sem botões manuais de escolha');
  assert.match(textOfVnode(emptyTree), /Dê nota às suas leituras/);

  const populated = Favorites({
    items: [
      { id: 'b1', title: 'A Biblioteca da Meia Noite', authors: ['Matt Haig'], rating: 8 },
      { id: 'guide:1:arc:8:secret-wars', guide_id: 1, arc_name: 'Secret Wars', title: 'Secret Wars', authors: ['Jonathan Hickman'], rating: 8.4 },
    ],
  });
  const links = [];
  walkVnode(populated, (n) => {
    if (n.type === 'a') links.push(n);
  });
  assert.equal(links.length, 2);
  assert.equal(links[0].props.href, '/livro/b1');
  assert.equal(links[1].props.href, '/quadrinhos/guia/1?arco=Secret%20Wars');
  assert.match(textOfVnode(links[1]), /4,2/);

  const css = read('public', 'styles.css');
  assert.match(css, /\.fav-grid\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);/);
  assert.match(css, /@media \(min-width: 600px\) and \(max-width: 959\.98px\)[\s\S]*?grid-template-columns:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\);/);
  assert.match(css, /@media \(min-width: 960px\)[\s\S]*?grid-template-columns:\s*repeat\(6,\s*minmax\(0,\s*1fr\)\);/);

  const bookJs = read('public', 'app', 'views', 'book.js');
  assert.doesNotMatch(bookJs, /FavoritePicker|Adicionar aos 4 favoritos|Tirar dos 4 favoritos/);
});
