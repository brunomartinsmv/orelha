import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerHooks } from 'node:module';

const ROOT = join(import.meta.dirname, '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');

// Stub leve de /vendor/htm-preact.js para importar módulos de browser (ex.: spine.js) no Node.
const preactStubUrl = `data:text/javascript,${encodeURIComponent(`
  export const html = () => null;
  export const useState = (init) => [typeof init === 'function' ? init() : init, () => {}];
  export const useEffect = () => {};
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

  const spineSrc = read('public', 'app', 'spine.js');
  assert.match(spineSrc, /useEffect\([\s\S]*?\}, \[key\]\);/, 'useSpineFonts depende da chave estável [key], não de [books]');
  assert.doesNotMatch(spineSrc, /function fit\([^)]*\)\s*\{[\s\S]*?bestSplit\(/, 'bestSplit foi movido para fora de fit()');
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
  assert.doesNotMatch(html, /class="plate-caption"/, 'legendas redundantes de mídia removidas do site');
  assert.doesNotMatch(html, /class="margin-note"/, 'nota de retrospectiva removida do site');
});

test('site/index.html e site/styles.css otimizam layout, toque e BookPeek para celular', () => {
  const html = read('site', 'index.html');
  const css = read('site', 'styles.css');

  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/, 'viewport usa viewport-fit=cover');
  assert.match(html, /<meta name="theme-color" content="#0E1A16"/, 'theme-color alinha a barra do sistema ao topo escuro');
  assert.match(html, /class="shelf-hint-scroll"/, 'dica dedicada para estante rolável no celular');
  assert.match(html, /e\.pointerType === 'mouse' && !activeKey/, 'pointerenter de toque não trava a legenda da estante');
  assert.match(html, /peek\.scrollTop = 0;/, 'reabrir ou trocar livro no BookPeek volta ao topo');
  assert.match(html, /peekStage\?\.addEventListener\('touchstart'/, 'BookPeek aceita gesto horizontal para trocar de livro');
  assert.match(html, /shelfStage\.dataset\.fadeRight =/, 'estante sinaliza rolagem horizontal com degradê dinâmico');

  assert.match(css, /@media \(max-width: 759\.98px\)[\s\S]*?\.hero-shell\s*\{[^}]*min-height:\s*100svh;/, 'abertura preenche a primeira tela no celular');
  assert.match(css, /@media \(max-width: 759\.98px\)[\s\S]*?\.nav a\s*\{[^}]*white-space:\s*nowrap;[^}]*min-height:\s*44px;/, 'navegação mobile não quebra linha e tem alvo de 44px');
  assert.match(css, /@media \(max-width: 759\.98px\)[\s\S]*?\.ledger-row\s*\{[^}]*gap:\s*6px;/, 'ledger-row mobile mantém rótulo colado à descrição');
  assert.match(css, /\.peek-foot\s*\{[^}]*grid-template-columns:\s*1fr 1fr;/, 'ações do BookPeek mobile ficam em grade tocável');
  assert.match(css, /env\(safe-area-inset-top\)/, 'respeita safe-area superior');
  assert.match(css, /env\(safe-area-inset-bottom\)/, 'respeita safe-area inferior');
});

test('invariantes de sheets.js, peek.js e views corrigidas', () => {
  const sheets = read('public', 'app', 'sheets.js');
  assert.match(sheets, /function DateChoiceField\(/, 'DateChoiceField mantém mode em useState próprio');
  assert.match(sheets, /const \[mode, setMode\] = useState\(\(\) => initialDateMode\(/, 'mode em useState independente do valor da data');
  assert.match(sheets, /const discard = \(item\) => \{[\s\S]*?if \(!confirm\(msg\)\) return;\s*discardSyncItem\(item\.seq\);/, 'SyncSheet pede confirmação antes de descartar');
  assert.match(sheets, /item\?\.payload\?\.owned_formats !== undefined[\s\S]*?ownedSummary\(current\.owned_formats\)/, 'describeServerState exibe posse atual do servidor em conflitos 409');
  assert.match(sheets, /const \{ items, syncing, blockedItem, runnableCount \} = useSyncState\(\);/, 'SyncSheet lê runnableCount de useSyncState()');
  assert.match(sheets, /const canSync = typeof runnableCount === 'number' \? runnableCount > 0 : \(!blockedItem && items\.length > 0\);/, 'SyncSheet usa runnableCount com fallback seguro');
  assert.match(sheets, /function firstRunnableSeq\(items\)/, 'SyncSheet identifica o primeiro item realmente executável por entidade');
  assert.match(sheets, /const ok = await act\([\s\S]*?if \(ok\) onClose\(\);/, 'ListPickerSheet só fecha quando act() tem sucesso');
  assert.match(sheets, /book\.ol_key \? `\/books\/\$\{encodeURIComponent\(book\.id\)\}\/series` : null/, 'AddBookSheet só consulta /series quando há ol_key');
  assert.match(sheets, /seriesError && !discovered/, 'AddBookSheet exibe erro real de série');
  assert.match(sheets, /pickerError && html`<div[^>]*><\$\{ErrorBox\}/, 'BookPickerSheet exibe erro de rede');
  assert.match(sheets, /aria-invalid=\$\{invalid \? 'true' : undefined\}[\s\S]*?role="alert"/, 'MissingPagesSheet sinaliza valores inválidos');

  const peek = read('public', 'app', 'peek.js');
  assert.match(peek, /if \(document\.querySelector\('\.sheet-backdrop'\)\) return;/, 'BookPeek ignora keydown quando há Sheet aberto');
  assert.match(peek, /if \(!document\.querySelector\('\.sheet-backdrop'\)\)\s*\{\s*document\.body\.classList\.remove\('locked'\);/, 'BookPeek preserva body.locked se houver Sheet aberto');
  assert.match(peek, /if \(e\.key !== 'Tab' \|\| !peekRef\.current\) return;/, 'BookPeek implementa focus trap de Tab');
  assert.match(peek, /if \(!mountedRef\.current \|\| !bookRef\.current\) return;/, 'BookPeek verifica montagem entre awaits');
  assert.match(peek, /focusTargetFor\(trigger, origin, openerRef\.current\)\?\.focus\?\./, 'BookPeek devolve foco ao elemento interativo');

  const book = read('public', 'app', 'views', 'book.js');
  assert.match(book, /<button type="button" class="spoiler-btn" aria-expanded="false"/, 'spoiler em book.js é botão acessível');
  assert.match(book, /const bytes = await file\.arrayBuffer\(\);\s*e\.target\.value = '';/, 'EditSheet limpa e.target.value após ler bytes');

  const search = read('public', 'app', 'views', 'search.js');
  assert.match(search, /state\.error && html`<\$\{ErrorBox\} error=\$\{state\.error\} onRetry=/, 'SearchView oferece retry no erro');
  assert.match(search, /\(state\.error \|\| state\.results \|\| q\.trim\(\)\.length < 2\)/, 'Adicionar à mão permanece acessível em erro/offline');

  const settings = read('public', 'app', 'views', 'settings.js');
  assert.match(settings, /if \(!data\)\s*\{[\s\S]*?<div class="skel"/, 'SettingsView mostra carregamento enquanto !data');
  assert.match(settings, /<h2>Retrospectiva anual<\/h2>[\s\S]*?\/numeros\?modo=retrospectiva/, 'SettingsView oferece acesso à retrospectiva anual');
  assert.match(settings, /result\.progress_added\s*\?\s*\[plural\(result\.progress_added,\s*'progresso',\s*'progressos'\)\]\s*:\s*\[\]/, 'SettingsView exibe progress_added no toast apenas quando > 0');

  const stats = read('public', 'app', 'views', 'stats.js');
  assert.match(stats, /useEffect\(\(\) => setActive\(null\), \[title, items\.length, resetKey\]\);/, 'BarChart reseta seleção ao trocar período');
  assert.match(stats, /aria-pressed=\$\{data\.year === y\}/, 'chips de período em stats.js declaram aria-pressed');

  for (const rel of ['book.js', 'collections.js', 'diary.js', 'discover.js', 'home.js', 'lists.js', 'search.js', 'settings.js', 'shelf.js', 'stats.js', 'you.js']) {
    const src = read('public', 'app', 'views', rel);
    const boxes = [...src.matchAll(/<\$\{ErrorBox\}[^>]*>/g)].map((m) => m[0]);
    for (const box of boxes) {
      assert.match(box, /onRetry=/, `${rel}: todo ErrorBox deve passar onRetry (${box})`);
    }
  }

  for (const rel of ['collections.js', 'lists.js', 'settings.js', 'stats.js']) {
    const src = read('public', 'app', 'views', rel);
    assert.match(src, /if \(error && ![a-zA-Z]+\)[\s\S]*?<\$\{PageHeader\}[^>]*back="\/[a-z]+"/, `${rel}: estado de erro mantém PageHeader com voltar`);
  }

  for (const rel of ['collections.js', 'lists.js']) {
    const src = read('public', 'app', 'views', rel);
    assert.match(src, /const \[reordering, setReordering\] = useState\(false\);/, `${rel}: trava cliques concorrentes em move()`);
    assert.match(src, /if \(!confirm\(`Tirar "\$\{book\.title\}"/, `${rel}: confirma remoção destrutiva`);
  }
});
