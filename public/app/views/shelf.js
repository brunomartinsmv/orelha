import { html, useEffect, useMemo, useRef, useState } from '/vendor/htm-preact.js';
import { authorLine, fold, formatDate, hash, hexToHsl, invalidate, num, onColor, OWNED_FORMATS, ownedSummary, plural, prefetchCover, prefetchCovers, ratingText, toneOf, useBookTone, useFetch } from '../lib.js';
import { computeForecast, formatCalendarSpan, formatDailyPace, formatFinishDate, formatMinutesPerPage, formatReadingTime } from '../forecast.js';
import { spineLayout, surname, useSpineFonts } from '../spine.js';
import { Cover, ErrorBox, Icon, PageHeader, Stars } from '../ui.js';
import { MissingPagesSheet, ReadingPaceSheet } from '../sheets.js';
import { BookPeek } from '../peek.js';
import { DiarySection } from './diary.js';
import { CollectionsPanel } from './collections.js';

// O que está sendo lido mora no Início; Abandonei, Sem status e Emprestados aparecem quando houver livros nessas gavetas.
const BASE_FILTERS = [['read', 'Lidos'], ['want', 'Quero ler']];
const VALID_FILTERS = new Set(['read', 'want', 'dropped', 'unassigned', 'lent']);
const OWNERSHIP_FILTERS = [
  ['all', 'Todos'],
  ['owned', 'Tenho'],
  ...OWNED_FORMATS,
  ['lent', 'Emprestados'],
  ['unowned', 'Ainda não tenho'],
];
const OWNERSHIP_LABEL = Object.fromEntries(OWNERSHIP_FILTERS);

function matchesOwnership(book, filterId) {
  const owned = book.owned_formats || [];
  if (filterId === 'all') return true;
  if (filterId === 'lent') return !!book.active_loan;
  if (filterId === 'owned') return owned.length > 0;
  if (filterId === 'unowned') return owned.length === 0;
  return owned.includes(filterId);
}

const SORTS = {
  // Quem chega na estante vê primeiro os livros que você acha melhores.
  rating: { label: 'Nota', fn: (a, b) => (b.rating || 0) - (a.rating || 0) },
  recent: { label: 'Recentes', fn: null },
  shortest: {
    label: 'Mais curtos',
    fn: (a, b) => {
      const ap = a.pages > 0 ? a.pages : Number.POSITIVE_INFINITY;
      const bp = b.pages > 0 ? b.pages : Number.POSITIVE_INFINITY;
      if (ap !== bp) return ap - bp;
      return a.title.localeCompare(b.title, 'pt');
    },
  },
  pages: { label: 'Páginas', fn: (a, b) => (b.pages || 0) - (a.pages || 0) },
  year: {
    label: 'Ano de lançamento',
    fn: (a, b) => {
      const ay = a.year > 0 ? a.year : Number.POSITIVE_INFINITY;
      const by = b.year > 0 ? b.year : Number.POSITIVE_INFINITY;
      if (ay !== by) return ay - by;
      return a.title.localeCompare(b.title, 'pt');
    },
  },
  author: { label: 'Autor', fn: (a, b) => (surname(a)).localeCompare(surname(b), 'pt') },
  title: { label: 'Título', fn: (a, b) => a.title.localeCompare(b.title, 'pt') },
  genre: { label: 'Tema', fn: null },
  color: {
    label: 'Por cor',
    // Tons quase sem saturação (preto, branco, cinza) vão para o fim, do claro ao escuro.
    fn: (a, b) => {
      const ha = hexToHsl(toneOf(a)), hb = hexToHsl(toneOf(b));
      const ga = ha.s < 0.14, gb = hb.s < 0.14;
      if (ga !== gb) return ga ? 1 : -1;
      return ga ? hb.l - ha.l : ha.h - hb.h;
    },
  },
};

const LEAN_ROOM = 16;

// Clique simples abre o livro por cima da estante; com Cmd/Ctrl continua sendo um link.
const opener = (book, onOpen, kind) => (e) => {
  if (!onOpen || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
  e.preventDefault();
  const trigger = e.currentTarget;
  const el = kind === 'spine' ? trigger : trigger.querySelector('.cover');
  onOpen(book, el, kind, trigger);
};

function guideHref(book) {
  return `/quadrinhos/guia/${book.guide_id}${book.arc_name ? `?arco=${encodeURIComponent(book.arc_name)}` : ''}`;
}

function Spine({ book, layout, lean, onOpen }) {
  const tone = useBookTone(book);
  const deco = hash(book.id) % 5;
  const loan = book.active_loan;
  const isGuide = !!book.guide_id;
  const href = isGuide ? guideHref(book) : `/livro/${encodeURIComponent(book.id)}`;
  const label = [
    book.title,
    book.authors?.[0],
    book.rating ? `${ratingText(book.rating)} estrelas` : null,
    loan ? `Emprestado para ${loan.borrower} desde ${formatDate(loan.lent_on)}` : null,
  ].filter(Boolean).join(', ');
  const { style, width, height, size, lines, author } = layout;
  return html`<a class=${`spine ${lean ? 'lean' : ''} ${loan ? 'lent' : ''}`} href=${href} aria-label=${label} title=${label}
    onClick=${isGuide ? undefined : opener(book, onOpen, 'spine')} onPointerEnter=${() => prefetchCover(book)}
    style=${{
      '--tone': tone, '--on': onColor(tone), '--w': `${width}px`, '--h': `${height}px`, '--fs': `${size.toFixed(2)}px`,
      '--ff': `"${style.ff}"`, '--fw': style.fw, '--fst': style.fst, '--ls': `${style.ls}em`,
    }}>
    ${loan && html`<span class="spine-loan-mark" aria-hidden="true"></span>`}
    ${deco === 0 && html`<span class="band" style="top:6px"></span><span class="band" style="top:11px"></span>`}
    ${deco === 1 && html`<span class="band" style="top:8px"></span><span class="band" style="bottom:8px"></span>`}
    ${deco === 2 && html`<span class="block"></span>`}
    ${deco === 3 && html`<span class="band" style="bottom:6px"></span><span class="band" style="bottom:11px"></span>`}
    <span class="st">${lines.map((line, i) => html`${i > 0 && html`<br />`}${line}`)}</span>
    ${author && html`<span class="sa">${author}</span>`}
  </a>`;
}

function Bookcase({ books, onOpen }) {
  const ref = useRef(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    // No próximo quadro, para não redesenhar de dentro do próprio observer.
    const observer = new ResizeObserver(([entry]) => requestAnimationFrame(() => setWidth(entry.contentRect.width)));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  const fonts = useSpineFonts(books);
  const layouts = useMemo(() => new Map(books.map((b) => [b.id, spineLayout(b)])), [books, fonts]);

  const rows = useMemo(() => {
    const available = width - 12;
    if (available <= 0) return [];
    const out = [];
    let row = [], used = 0;
    for (const book of books) {
      const w = layouts.get(book.id).width + 2;
      if (used + w > available && row.length) {
        out.push({ books: row, room: available - used });
        row = []; used = 0;
      }
      row.push(book);
      used += w;
    }
    if (row.length) out.push({ books: row, room: available - used });
    return out;
  }, [books, width, layouts]);

  return html`<div class="bookcase" ref=${ref}>
    ${rows.map((row, r) => html`<div key=${r}>
      <div class="bookrow">
        ${row.books.map((b, i) => html`<${Spine} key=${b.id} book=${b} layout=${layouts.get(b.id)} onOpen=${onOpen} lean=${i === row.books.length - 1 && i > 1 && row.room >= LEAN_ROOM} />`)}
      </div>
      <div class="plank"></div>
    </div>`)}
  </div>`;
}

function CoverGrid({ books, onOpen, isQueue = false, isLent = false }) {
  return html`<div class="grid" style="margin-top:20px">
    ${books.map((b) => {
      const isGuide = !!b.guide_id;
      const href = isGuide ? guideHref(b) : `/livro/${encodeURIComponent(b.id)}`;
      const hasOwned = b.owned_formats?.length > 0;
      const loan = b.active_loan;
      const missingPages = isQueue && (!b.pages || b.pages <= 0);
      const loanTitle = loan ? `Emprestado para ${loan.borrower} desde ${formatDate(loan.lent_on)}` : '';
      return html`<a key=${b.id} class="cover-link" href=${href}
        title=${`${b.title} — ${authorLine(b)}${loanTitle ? ` · ${loanTitle}` : ''}`}
        aria-label=${`${b.title}, ${authorLine(b)}${loanTitle ? `, ${loanTitle}` : ''}`}
        onClick=${isGuide ? undefined : opener(b, onOpen, 'cover')}>
        <${Cover} book=${b} />
        ${b.rating && html`<div class="comic-shelf-rating"><${Stars} value=${b.rating} size=${13} />${isGuide && html`<span>${ratingText(b.rating)}</span>`}</div>`}
        ${(isGuide || isQueue || hasOwned || !!loan) && html`<div class="cover-badges">
          ${isGuide && html`<span class="cover-badge">HQ · ${plural(b.issues_count, 'edição', 'edições')}</span>`}
          ${loan && html`<span class="cover-badge loan-badge" title=${loanTitle}><${Icon.loan} /><span>${isLent ? loan.borrower : 'Emprestado'}</span></span>`}
          ${isLent && loan && html`<span class="cover-badge muted-badge">${formatDate(loan.lent_on)}</span>`}
          ${!isLent && (hasOwned
            ? html`<span class="cover-badge">${ownedSummary(b.owned_formats)}</span>`
            : isQueue && html`<span class="cover-badge muted-badge">Não tenho</span>`)}
          ${missingPages && html`<span class="cover-badge alert-badge" title="Sem número de páginas cadastrado"><${Icon.alert} /> Sem pág.</span>`}
        </div>`}
      </a>`;
    })}
  </div>`;
}

function ForecastCard({ books, pace, paceReady, scopeLabel, onEditPace, onFixPages }) {
  const forecast = useMemo(
    () => computeForecast(books, { minutesPerPage: pace?.minutes_per_page, dailyMinutes: pace?.daily_minutes }),
    [books, pace?.minutes_per_page, pace?.daily_minutes],
  );
  if (!books.length) return null;

  const finishText = formatFinishDate(forecast.finishDate, forecast.daysNeeded);
  const spanText = formatCalendarSpan(forecast.daysNeeded);
  const paceSummary = `${formatMinutesPerPage(forecast.minutesPerPage)} · ${formatDailyPace(forecast.dailyMinutes)}`;

  return html`<section class="forecast-card" aria-label="Previsão de leitura">
    <div class="forecast-head">
      <div>
        <p class="forecast-kicker">${scopeLabel}</p>
        ${finishText
          ? html`<h2 class="forecast-title">Termina em ${finishText}</h2>
              ${spanText && html`<p class="forecast-sub">Cerca de ${spanText} no ritmo de ${formatDailyPace(forecast.dailyMinutes)}</p>`}`
          : html`<h2 class="forecast-title">Faltam páginas para calcular</h2>
              <p class="forecast-sub">Preencha o número de páginas dos livros abaixo para estimar o prazo.</p>`}
      </div>
      <button type="button" class="btn small forecast-pace-btn" disabled=${!paceReady} onClick=${onEditPace} title="Ajustar ritmo de leitura">
        <${Icon.sliders} /> <span>${paceSummary}</span>
      </button>
    </div>

    ${forecast.totalPages > 0 && html`<div class="forecast-ledger">
      <div>
        <b>${num(forecast.totalPages)}</b>
        <span>páginas (${plural(forecast.countedBooks, 'livro', 'livros')})</span>
      </div>
      <div>
        <b>${formatReadingTime(forecast.totalMinutes)}</b>
        <span>de leitura (${formatMinutesPerPage(forecast.minutesPerPage)})</span>
      </div>
      <div>
        <b>${num(forecast.daysNeeded)}</b>
        <span>${forecast.daysNeeded === 1 ? 'dia' : 'dias'} a ${formatDailyPace(forecast.dailyMinutes)}</span>
      </div>
    </div>`}

    ${forecast.missingBooks.length > 0 && html`<div class="forecast-alert">
      <span class="forecast-alert-copy">
        <${Icon.alert} />
        <span>${plural(forecast.missingBooks.length, 'livro sem número de páginas ficou', 'livros sem número de páginas ficaram')} fora da conta.</span>
      </span>
      <button type="button" class="btn small" onClick=${() => onFixPages(forecast.missingBooks)}>Preencher páginas</button>
    </div>`}
  </section>`;
}

const readPref = (key, fallback) => { try { return localStorage.getItem(key) || fallback; } catch { return fallback; } };
const writePref = (key, value) => { try { localStorage.setItem(key, value); } catch { /* modo privado */ } };

function shelfUrl(filter, wantTab) {
  if (filter === 'read') return '/estante';
  if (filter === 'want' && wantTab === 'collections') return '/estante?f=want&aba=colecoes';
  return `/estante?f=${filter}`;
}

export function ShelfView({ search, focus }) {
  const [filter, setFilter] = useState(() => {
    const f = search.get('f');
    return VALID_FILTERS.has(f) ? f : 'read';
  });
  const [wantTab, setWantTab] = useState(() => (search.get('aba') === 'colecoes' ? 'collections' : 'books'));
  const [ownedFilter, setOwnedFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [paceOpen, setPaceOpen] = useState(false);
  const [missingOpen, setMissingOpen] = useState(null);

  useEffect(() => {
    if (!query.trim()) { setDebouncedQuery(''); return undefined; }
    const timer = setTimeout(() => setDebouncedQuery(query), 120);
    return () => clearTimeout(timer);
  }, [query]);

  const searchKey = search.toString();
  useEffect(() => {
    const f = search.get('f');
    if (VALID_FILTERS.has(f)) setFilter(f);
    else if (!f) setFilter('read');
    setOwnedFilter('all');
    setWantTab(search.get('aba') === 'colecoes' ? 'collections' : 'books');
  }, [searchKey]);

  // "Quero ler" é uma fila, não uma estante: abre em capas, das mais recentes, e sem diário.
  // "Emprestados" também abre em capas para exibir quem está com cada exemplar.
  const isQueue = filter === 'want';
  const isLent = filter === 'lent';
  const showCollections = isQueue && wantTab === 'collections';
  const prefKey = (name) => `orelha.${name}${filter === 'read' ? '' : `.${filter}`}`;
  const [prefs, setPrefs] = useState(0);
  const defaultSort = filter === 'read' ? 'rating' : 'recent';
  const savedSort = readPref(prefKey('shelfSort'), defaultSort);
  const sort = SORTS[savedSort] && !(isQueue && savedSort === 'rating') ? savedSort : defaultSort;
  const view = readPref(prefKey('view'), (isQueue || isLent) ? 'covers' : 'spines');
  const [peek, setPeek] = useState(null);
  const { data: allBooks, error } = useFetch('/shelf?status=all');
  const { data: profile } = useFetch('/profile');
  const { data: allGenres } = useFetch('/genres');
  const { data: collections } = useFetch(isQueue ? '/collections' : null);

  const genreLabels = useMemo(
    () => new Map((allGenres || []).map((g) => [g.id, g.label])),
    [allGenres],
  );

  const counts = useMemo(() => {
    const c = { read: 0, want: 0, dropped: 0, unassigned: 0, lent: 0 };
    for (const b of allBooks || []) {
      if (c[b.status] !== undefined) c[b.status]++;
      else if (!b.status && (b.owned_formats?.length > 0 || b.active_loan)) c.unassigned++;
      if (b.active_loan) c.lent++;
    }
    return c;
  }, [allBooks]);

  const filters = useMemo(() => {
    const list = [...BASE_FILTERS];
    if (counts.dropped > 0 || filter === 'dropped') list.push(['dropped', 'Abandonei']);
    if (counts.unassigned > 0 || filter === 'unassigned') list.push(['unassigned', 'Sem status']);
    if (counts.lent > 0 || filter === 'lent') list.push(['lent', 'Emprestados']);
    return list;
  }, [counts.dropped, counts.unassigned, counts.lent, filter]);

  const tabBooks = useMemo(() => {
    if (!allBooks) return [];
    if (filter === 'lent') {
      return allBooks
        .filter((b) => !!b.active_loan)
        .sort((a, b) => (b.active_loan.lent_on || '').localeCompare(a.active_loan.lent_on || '') || (b.active_loan.id - a.active_loan.id));
    }
    if (filter === 'unassigned') return allBooks.filter((b) => !b.status && (b.owned_formats?.length > 0 || b.active_loan));
    return allBooks.filter((b) => b.status === filter);
  }, [allBooks, filter]);

  const ownedCounts = useMemo(() => {
    const c = { all: tabBooks.length, owned: 0, physical: 0, ebook: 0, pdf: 0, audio: 0, lent: 0, unowned: 0 };
    for (const b of tabBooks) {
      const list = b.owned_formats || [];
      if (list.length) {
        c.owned++;
        for (const f of list) if (c[f] !== undefined) c[f]++;
      } else {
        c.unowned++;
      }
      if (b.active_loan) c.lent++;
    }
    return c;
  }, [tabBooks]);

  // Capas grandes já no cache quando o livro for aberto.
  useEffect(() => { if (tabBooks.length) return prefetchCovers(tabBooks); }, [tabBooks]);

  const books = useMemo(() => {
    const needle = fold(debouncedQuery.trim());
    const filtered = tabBooks.filter((b) => {
      if (!isLent && !matchesOwnership(b, ownedFilter)) return false;
      if (!needle) return true;
      return fold(b.title).includes(needle)
        || fold((b.authors || []).join(' ')).includes(needle)
        || fold(b.active_loan?.borrower || '').includes(needle);
    });
    if (sort === 'genre') {
      const labelOf = (b) => genreLabels.get(b.genres?.[0]) || '\uffff';
      return [...filtered].sort((a, b) => labelOf(a).localeCompare(labelOf(b), 'pt') || a.title.localeCompare(b.title, 'pt'));
    }
    const fn = SORTS[sort]?.fn;
    return fn ? [...filtered].sort(fn) : filtered;
  }, [tabBooks, isLent, ownedFilter, debouncedQuery, sort, genreLabels]);

  const pickFilter = (id) => {
    setFilter(id);
    setOwnedFilter('all');
    const nextTab = id === 'want' ? wantTab : 'books';
    history.replaceState(history.state, '', shelfUrl(id, nextTab));
  };
  const pickWantTab = (tab) => {
    setWantTab(tab);
    history.replaceState(history.state, '', shelfUrl('want', tab));
  };
  const pickSort = (e) => { writePref(prefKey('shelfSort'), e.target.value); setPrefs(prefs + 1); };
  const pickView = (v) => { writePref(prefKey('view'), v); setPrefs(prefs + 1); };
  const openBook = (book, origin, kind, trigger) => { if (!peek) setPeek({ book, origin, kind, trigger }); };
  const hasQuery = !!debouncedQuery.trim();
  const hasFilter = hasQuery || ownedFilter !== 'all';

  const forecastScope = ownedFilter === 'all' && !hasQuery
    ? 'Previsão da fila'
    : `Previsão · ${[ownedFilter !== 'all' ? OWNERSHIP_LABEL[ownedFilter] : null, hasQuery ? `“${debouncedQuery.trim()}”` : null].filter(Boolean).join(' · ')}`;

  return html`<main class="page">
    <${PageHeader} title="Estante" sub=${showCollections
      ? (collections ? plural(collections.length, 'coleção', 'coleções') : '\u00a0')
      : (allBooks ? plural(hasFilter ? books.length : tabBooks.length, 'livro', 'livros') : '\u00a0')}
      right=${profile?.comic_mode && html`<a class="btn small mobile-only-inline" href="/quadrinhos"><${Icon.comic} /> Quadrinhos</a>`} />

    <div class="shelf-controls">
      <div class="shelf-primary-row">
        <div class="chips" role="group" aria-label="Filtrar estante">
          ${filters.map(([id, label]) => html`<button key=${id} class=${`chip ${filter === id ? 'on' : ''}`} aria-pressed=${filter === id} onClick=${() => pickFilter(id)}>
            <span>${label}</span>
            ${allBooks && html`<span class="chip-count">${num(counts[id])}</span>`}
          </button>`)}
        </div>
        ${isQueue && html`<div class="seg seg-compact want-tabs" role="group" aria-label="Modo de Quero ler">
          <button type="button" class=${wantTab === 'books' ? 'on' : ''} aria-pressed=${wantTab === 'books'} onClick=${() => pickWantTab('books')}>Livros</button>
          <button type="button" class=${wantTab === 'collections' ? 'on' : ''} aria-pressed=${wantTab === 'collections'} onClick=${() => pickWantTab('collections')}>
            Coleções${collections?.length ? ` (${num(collections.length)})` : ''}
          </button>
        </div>`}
      </div>

      ${isQueue && !showCollections && tabBooks.length > 0 && html`<div class="chips ownership-chips" role="group" aria-label="Filtrar por posse">
        ${OWNERSHIP_FILTERS.filter(([id]) => id !== 'lent' || ownedCounts.lent > 0 || ownedFilter === 'lent').map(([id, label]) => html`<button key=${id} type="button" class=${`chip chip-subtle ${ownedFilter === id ? 'on' : ''}`}
          aria-pressed=${ownedFilter === id} onClick=${() => setOwnedFilter(id)}>
          <span>${label}</span>
          <span class="chip-count">${num(ownedCounts[id])}</span>
        </button>`)}
      </div>`}

      <div class="shelf-tools">
        ${(showCollections || tabBooks.length > 0) && html`<div class="shelf-filter">
          <${Icon.search} />
          <input class="shelf-filter-input" type="search"
            placeholder=${showCollections ? 'Filtrar coleção ou livro…' : isLent ? 'Filtrar título, autor ou pessoa…' : 'Filtrar título ou autor…'}
            aria-label=${showCollections ? 'Filtrar coleções' : 'Filtrar na estante'}
            value=${query} onInput=${(e) => setQuery(e.target.value)} />
          ${query && html`<button type="button" class="shelf-filter-clear" onClick=${() => setQuery('')} aria-label="Limpar filtro"><${Icon.close} /></button>`}
        </div>`}
        ${!showCollections && html`<div class="shelf-tools-right">
          ${!isQueue && !isLent && tabBooks.length > 0 && html`<select class="sort-select" aria-label="Filtrar por posse" value=${ownedFilter} onChange=${(e) => setOwnedFilter(e.target.value)}>
            <option value="all">Posse: todos</option>
            <option value="owned">Posse: tenho (${num(ownedCounts.owned)})</option>
            ${OWNED_FORMATS.map(([id, label]) => html`<option key=${id} value=${id}>${label} (${num(ownedCounts[id])})</option>`)}
            ${(ownedCounts.lent > 0 || ownedFilter === 'lent') && html`<option value="lent">Emprestados (${num(ownedCounts.lent)})</option>`}
            <option value="unowned">Não tenho (${num(ownedCounts.unowned)})</option>
          </select>`}
          <select class="sort-select" aria-label="Ordenar" value=${sort} onChange=${pickSort}>
            ${Object.entries(SORTS).filter(([id]) => !(isQueue && id === 'rating')).map(([id, s]) => html`<option key=${id} value=${id}>${s.label}</option>`)}
          </select>
          <div class="view-toggle" role="group" aria-label="Visualização">
            <button class=${view === 'spines' ? 'on' : ''} aria-pressed=${view === 'spines'} aria-label="Lombadas" onClick=${() => pickView('spines')}><${Icon.shelf} /></button>
            <button class=${view === 'covers' ? 'on' : ''} aria-pressed=${view === 'covers'} aria-label="Capas" onClick=${() => pickView('covers')}><${Icon.grid} /></button>
          </div>
        </div>`}
      </div>
    </div>

    ${showCollections
      ? html`<${CollectionsPanel} query=${query} pace=${profile?.reading_pace} />`
      : html`
        ${isQueue && books.length > 0 && html`<${ForecastCard}
          books=${books}
          pace=${profile?.reading_pace}
          paceReady=${!!profile?.reading_pace}
          scopeLabel=${forecastScope}
          onEditPace=${() => setPaceOpen(true)}
          onFixPages=${(missing) => setMissingOpen(missing)} />`}

        ${error && !allBooks && html`<div style="margin-top:20px"><${ErrorBox} error=${error} onRetry=${invalidate} /></div>`}
        ${allBooks && !tabBooks.length && html`<div class="empty" style="margin-top:22px">
          <h3>${filter === 'want' ? 'Nada na fila' : filter === 'dropped' ? 'Nenhum livro abandonado' : filter === 'unassigned' ? 'Nenhum livro sem status' : filter === 'lent' ? 'Nenhum livro emprestado' : 'Prateleira vazia'}</h3>
          <p>${filter === 'want'
            ? 'Marque "Quero ler" na busca ou na página de um livro e ele espera aqui.'
            : filter === 'dropped'
              ? 'Livros que você deixou pelo caminho aparecem aqui.'
              : filter === 'unassigned'
                ? 'Livros com posse marcada e sem status de leitura aparecem aqui.'
                : filter === 'lent'
                  ? 'Quando você emprestar um exemplar físico pela página do livro, ele aparece aqui.'
                  : 'Procure um livro e diga em que pé você está com ele.'}</p>
          ${filter !== 'dropped' && filter !== 'unassigned' && filter !== 'lent' && html`<a class="btn primary" href="/buscar"><${Icon.search} /> Buscar um livro</a>`}
        </div>`}
        ${allBooks && tabBooks.length > 0 && !books.length && html`<div class="empty" style="margin-top:22px">
          <h3>Nenhum livro neste filtro</h3>
          <p>${hasQuery
            ? `Nenhum livro bateu com “${query.trim()}”.`
            : ownedFilter === 'lent'
              ? 'Nenhum livro emprestado nesta aba.'
              : `Nenhum livro marcado como ${OWNERSHIP_LABEL[ownedFilter]}.`}</p>
          <button class="btn" onClick=${() => { setQuery(''); setOwnedFilter('all'); }}>Limpar filtros</button>
        </div>`}
        ${books.length > 0 && (view === 'spines'
          ? html`<${Bookcase} books=${books} onOpen=${openBook} />`
          : html`<${CoverGrid} books=${books} onOpen=${openBook} isQueue=${isQueue} isLent=${isLent} />`)}

        ${filter === 'read' && !hasFilter && html`<${DiarySection} onOpen=${openBook} focus=${focus === 'diary'} />`}
      `}

    ${peek && html`<${BookPeek} key=${peek.book.id} ...${peek} onClosed=${() => setPeek(null)} />`}
    ${paceOpen && html`<${ReadingPaceSheet} pace=${profile?.reading_pace} onClose=${() => setPaceOpen(false)} />`}
    ${missingOpen && html`<${MissingPagesSheet} books=${missingOpen} onClose=${() => setMissingOpen(null)} />`}
  </main>`;
}
