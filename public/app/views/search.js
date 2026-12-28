import { html, useEffect, useRef, useState } from '/vendor/htm-preact.js';
import { act, api, authorLine, COMIC_FORMAT_LABEL, COMIC_FORMATS, COMIC_OWNED_FORMATS, navigate, OWNED_FORMATS, ownedSummary, plural, STATUS, useFetch } from '../lib.js';
import { Cover, ErrorBox, Icon, Sheet, Stars } from '../ui.js';
import { AddBookSheet, GenrePicker, OwnedPicker } from '../sheets.js';
import { GcdSeriesSheet, IssueDetailSheet, formatIssueRef } from './comics.js';

const HAS_ISSUE_RE = /#\s*\d+(?:\.\d+)?\b/;

function ManualSheet({ initialTitle, initialComic = false, comicMode = false, onClose }) {
  const { data: allGenres } = useFetch('/genres');
  const [mediaType, setMediaType] = useState(initialComic ? 'comic' : 'book');
  const isComic = mediaType === 'comic';
  const [form, setForm] = useState({
    title: initialTitle,
    authors: '',
    year: '',
    pages: '',
    isbn: '',
    description: '',
    comic_format: 'tpb',
    publisher: '',
    writer: '',
    artist: '',
    series_name: '',
    series_year: '',
    issue_number: '',
    issues_count: '',
    collects: '',
    characters: '',
    universe: '',
  });
  const [genres, setGenres] = useState([]);
  const [otherSubjects, setOtherSubjects] = useState('');
  const [status, setStatus] = useState('want');
  const [owned, setOwned] = useState([]);
  const [saving, setSaving] = useState(false);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const toggleGenre = (id) => setGenres((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const save = async (e) => {
    e.preventDefault();
    if (saving || !form.title.trim()) return;
    const labelById = new Map((allGenres || []).map((g) => [g.id, g.label]));
    const subjects = [
      ...genres.map((id) => labelById.get(id)).filter(Boolean),
      ...otherSubjects.split(/[,;]/).map((s) => s.trim()).filter(Boolean),
    ];
    const body = {
      title: form.title,
      authors: form.authors,
      year: form.year,
      pages: form.pages,
      isbn: form.isbn,
      description: form.description,
      subjects,
      status,
      owned_formats: owned,
      media_type: mediaType,
    };
    if (isComic) {
      body.comic_format = form.comic_format || null;
      body.publisher = form.publisher || null;
      body.series_name = form.series_name || null;
      body.series_year = form.series_year || null;
      body.issue_number = form.issue_number || null;
      body.issues_count = form.issues_count || null;
      body.collects = form.collects || null;
      body.characters = form.characters;
      body.universe = form.universe || null;
      const credits = {};
      if (form.writer.trim()) credits.writer = form.writer;
      if (form.artist.trim()) credits.artist = form.artist;
      if (Object.keys(credits).length) body.credits = credits;
    }
    setSaving(true);
    const book = await act(() => api('/books', { method: 'POST', body }), isComic ? 'Quadrinho criado.' : 'Livro criado.');
    setSaving(false);
    if (book) { onClose(); navigate(`/livro/${encodeURIComponent(book.id)}`); }
  };
  return html`<${Sheet} title=${isComic ? 'Adicionar quadrinho à mão' : 'Adicionar à mão'} onClose=${onClose}>
    <form onSubmit=${save}>
      ${comicMode && html`<div class="seg" role="group" aria-label="Tipo de obra" style="margin-bottom:4px">
        <button type="button" class=${!isComic ? 'on' : ''} aria-pressed=${!isComic} onClick=${() => setMediaType('book')}>Livro</button>
        <button type="button" class=${isComic ? 'on' : ''} aria-pressed=${isComic} onClick=${() => setMediaType('comic')}>Quadrinho</button>
      </div>`}
      <label class="field"><span>Título</span><input class="input" required value=${form.title} onInput=${set('title')} /></label>
      ${isComic
        ? html`
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <label class="field">
              <span>Formato</span>
              <select class="input" value=${form.comic_format} onChange=${set('comic_format')}>
                ${COMIC_FORMATS.map(([id, label]) => html`<option key=${id} value=${id}>${label}</option>`)}
              </select>
            </label>
            <label class="field"><span>Editora</span><input class="input" placeholder="Ex.: Marvel, DC, Panini" value=${form.publisher} onInput=${set('publisher')} /></label>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <label class="field"><span>Roteiro</span><input class="input" placeholder="Ex.: Jonathan Hickman" value=${form.writer} onInput=${set('writer')} /></label>
            <label class="field"><span>Arte</span><input class="input" placeholder="Ex.: Dustin Weaver" value=${form.artist} onInput=${set('artist')} /></label>
          </div>
          <div style="display:grid;grid-template-columns:2fr 1fr;gap:10px">
            <label class="field"><span>Série (opcional)</span><input class="input" placeholder="Ex.: S.H.I.E.L.D." value=${form.series_name} onInput=${set('series_name')} /></label>
            <label class="field"><span>Ano da série</span><input class="input" type="number" inputmode="numeric" min="1900" max=${new Date().getFullYear() + 5} placeholder="2010" value=${form.series_year} onInput=${set('series_year')} /></label>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <label class="field"><span>Edição / Faixa</span><input class="input" placeholder="Ex.: #1-6 ou Vol. 1" value=${form.issue_number} onInput=${set('issue_number')} /></label>
            <label class="field"><span>Quantas edições</span><input class="input" type="number" inputmode="numeric" min="1" placeholder="6" value=${form.issues_count} onInput=${set('issues_count')} /></label>
          </div>
          <label class="field"><span>Edições reunidas (opcional)</span><input class="input" placeholder="Ex.: S.H.I.E.L.D. (2010) #1-6" value=${form.collects} onInput=${set('collects')} /></label>
          <label class="field"><span>Personagens ou equipes (vírgula)</span><input class="input" placeholder="Ex.: Doutor Destino, Quarteto Fantástico" value=${form.characters} onInput=${set('characters')} /></label>
          <label class="field"><span>Universo / Selo (opcional)</span><input class="input" placeholder="Ex.: Universo 616, Ultimate, Vertigo" value=${form.universe} onInput=${set('universe')} /></label>
        `
        : html`<label class="field"><span>Autoria (separe por vírgula)</span><input class="input" value=${form.authors} onInput=${set('authors')} /></label>`}
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <label class="field"><span>Páginas</span><input class="input" type="number" inputmode="numeric" min="1" value=${form.pages} onInput=${set('pages')} /></label>
        <label class="field"><span>Ano</span><input class="input" type="number" inputmode="numeric" min="1" max=${new Date().getFullYear() + 5} value=${form.year} onInput=${set('year')} /></label>
      </div>
      <div class="field">
        <span class="field-label">Onde entra</span>
        <div class="seg" role="group" aria-label="Status inicial">
          ${[['want', 'Quero ler'], ['reading', 'Lendo'], [null, 'Só cadastrar']].map(([id, label]) => html`<button key=${label} type="button" class=${status === id ? 'on' : ''} aria-pressed=${status === id} onClick=${() => setStatus(id)}>${label}</button>`)}
        </div>
      </div>
      <${OwnedPicker} value=${owned} onChange=${setOwned} label=${isComic ? 'Você já tem este quadrinho?' : 'Você já tem este livro?'} formats=${isComic ? COMIC_OWNED_FORMATS : OWNED_FORMATS} />
      <label class="field"><span>ISBN (opcional)</span><input class="input" placeholder="10 ou 13 dígitos" value=${form.isbn} onInput=${set('isbn')} /></label>
      <label class="field"><span>Sinopse (opcional)</span><textarea class="input" rows="3" value=${form.description} onInput=${set('description')}></textarea></label>
      ${!isComic && html`<${GenrePicker} genres=${allGenres} selected=${genres} onToggle=${toggleGenre} other=${otherSubjects} onOther=${setOtherSubjects} />`}
      <p class="muted" style="font-size:13px;margin-top:12px;text-align:center">A capa você pode enviar depois, na página ${isComic ? 'do quadrinho' : 'do livro'}.</p>
      <div class="sticky-save">
        <button class="btn primary block" disabled=${saving || !form.title.trim()}>${saving ? 'Criando…' : isComic ? 'Criar quadrinho' : 'Criar livro'}</button>
      </div>
    </form>
  <//>`;
}

function Result({ book, onAdd }) {
  const href = `/livro/${encodeURIComponent(book.id)}`;
  const hasOwned = book.owned_formats?.length > 0;
  const isComic = book.media_type === 'comic';
  return html`<div class="result">
    <a href=${href} aria-hidden="true" tabindex="-1"><${Cover} book=${book} /></a>
    <a href=${href} style="min-width:0">
      <div class="result-title">${book.title}</div>
      <div class="result-meta">${[
        authorLine(book),
        book.year,
        isComic && book.publisher ? book.publisher : null,
        isComic && book.comic_format ? COMIC_FORMAT_LABEL[book.comic_format] : null,
      ].filter(Boolean).join(' · ')}</div>
      ${book.original_title && html`<div class="result-orig">${book.original_title}</div>`}
      ${isComic && book.collects && html`<div class="result-orig">Reúne: ${book.collects}</div>`}
      ${(book.status || hasOwned) && html`<div class="status-tag">
        ${book.status && html`<${Icon.check} /> ${STATUS[book.status]}`}
        ${book.rating ? html` · <${Stars} value=${book.rating} size=${11} />` : ''}
        ${hasOwned && html`${book.status ? ' · ' : ''}${ownedSummary(book.owned_formats)}`}
      </div>`}
    </a>
    <button class="icon-btn" onClick=${() => onAdd(book)} aria-label=${book.status ? `Ajustar ${book.title}` : `Adicionar ${book.title}`} title=${book.status ? 'Posse / estante' : 'Adicionar à estante'}>
      ${book.status ? html`<${Icon.collection} />` : html`<${Icon.plus} />`}
    </button>
  </div>`;
}

function SeriesResult({ series, onOpen }) {
  const years = series.year_began
    ? `${series.year_began}${series.year_ended && series.year_ended !== series.year_began ? `–${series.year_ended}` : ''}`
    : null;
  return html`<button type="button" class="gcd-series-row" onClick=${() => onOpen(series)}>
    <span class="gcd-series-badge"><${Icon.comic} /></span>
    <span style="min-width:0;text-align:left">
      <span class="result-title">${series.name}${series.year_began ? ` (${series.year_began})` : ''}</span>
      <span class="result-meta" style="display:block">
        ${[
          series.publisher,
          series.comic_format ? COMIC_FORMAT_LABEL[series.comic_format] : null,
          series.issues_count ? plural(series.issues_count, 'edição', 'edições') : null,
          years,
          series.country === 'br' ? 'Brasil' : null,
        ].filter(Boolean).join(' · ')}
      </span>
    </span>
    <span class="btn small" style="flex:none">Ver edições</span>
  </button>`;
}

function IssueResult({ issue, onOpen }) {
  const ref = formatIssueRef(issue);
  const coverBook = {
    id: `issue:${ref}`,
    title: ref,
    authors: [issue.publisher || 'HQ'],
    cover: issue.cover || null,
  };
  return html`<button type="button" class="issue-search-row" onClick=${() => onOpen(issue)}>
    <span class="issue-search-cover"><${Cover} book=${coverBook} /></span>
    <span style="min-width:0;text-align:left">
      <span class="result-title">${ref}</span>
      <span class="result-meta" style="display:block">
        ${[issue.title, issue.publisher, issue.release_date].filter(Boolean).join(' · ') || 'Edição avulsa'}
      </span>
      ${(issue.guide_title || issue.preset_title) && html`<span class="status-tag">
        <${Icon.guide} /> ${issue.guide_title ? `No guia: ${issue.guide_title}` : `Guia pronto: ${issue.preset_title}`}
        ${issue.read_at ? ' · Lida' : ''}
      </span>`}
    </span>
    <span class="btn small" style="flex:none">Ver edição</span>
  </button>`;
}

export function SearchView({ search }) {
  const { data: profile } = useFetch('/profile');
  const comicMode = !!profile?.comic_mode;
  const [kind, setKind] = useState(() => (search.get('tipo') === 'quadrinhos' ? 'comic' : 'book'));
  const [manualBookMode, setManualBookMode] = useState(false);
  const [q, setQ] = useState(search.get('q') || '');
  const [gcdRequested, setGcdRequested] = useState(() => search.get('gcd') === '1');
  const [retryCount, setRetryCount] = useState(0);
  const [state, setState] = useState({ issues: [], results: null, series: [], gcdLoaded: false, gcdWarning: null, loading: false, error: null, query: '' });
  const [manual, setManual] = useState(false);
  const [adding, setAdding] = useState(null);
  const [gcdSeries, setGcdSeries] = useState(null);
  const [selectedIssue, setSelectedIssue] = useState(null);
  const input = useRef(null);

  const autoComicForIssue = comicMode && !manualBookMode && HAS_ISSUE_RE.test(q);
  const effectiveKind = comicMode && (kind === 'comic' || autoComicForIssue) ? 'comic' : 'book';

  useEffect(() => { input.current?.focus(); }, []);
  const searchKey = search.toString();
  useEffect(() => {
    setKind(search.get('tipo') === 'quadrinhos' ? 'comic' : 'book');
    if (search.get('gcd') === '1') setGcdRequested(true);
  }, [searchKey]);

  useEffect(() => {
    const query = q.trim();
    const params = new URLSearchParams();
    if (effectiveKind === 'comic') params.set('tipo', 'quadrinhos');
    if (effectiveKind === 'comic' && gcdRequested) params.set('gcd', '1');
    if (query) params.set('q', query);
    const qs = params.toString();
    history.replaceState(history.state, '', qs ? `/buscar?${qs}` : '/buscar');
    if (query.length < 2) {
      setState({ issues: [], results: null, series: [], gcdLoaded: false, gcdWarning: null, loading: false, error: null, query: '' });
      return undefined;
    }
    const controller = new AbortController();
    const delay = effectiveKind === 'comic' && gcdRequested ? 0 : 320;
    const timer = setTimeout(async () => {
      setState((s) => ({ ...s, loading: true, error: null }));
      try {
        if (effectiveKind === 'comic') {
          const data = await api(`/comics/search?q=${encodeURIComponent(query)}&gcd=${gcdRequested ? '1' : '0'}`, { signal: controller.signal });
          setState({
            issues: data?.issues || [],
            results: data?.collected || [],
            series: data?.series || [],
            gcdLoaded: gcdRequested,
            gcdWarning: data?.gcd_warning || null,
            loading: false,
            error: null,
            query,
          });
        } else {
          const results = await api(`/search?q=${encodeURIComponent(query)}`, { signal: controller.signal });
          setState({ issues: [], results, series: [], gcdLoaded: false, gcdWarning: null, loading: false, error: null, query });
        }
      } catch (error) {
        if (error.name !== 'AbortError') {
          setState({ issues: [], results: null, series: [], gcdLoaded: false, gcdWarning: null, loading: false, error, query });
        }
      }
    }, delay);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [q, retryCount, effectiveKind, gcdRequested]);

  const handleSaved = (bookId, update) => {
    const colBooks = update?.collection?.books
      ? new Map(update.collection.books.map((b) => [b.id, b]))
      : null;
    const { collection: _ignored, ...bookUpdate } = update || {};
    setState((s) => ({
      ...s,
      results: s.results
        ? s.results.map((b) => {
            if (colBooks?.has(b.id)) {
              const refreshed = colBooks.get(b.id);
              return {
                ...b,
                status: refreshed.status,
                current_page: refreshed.current_page ?? null,
                owned_formats: refreshed.owned_formats,
              };
            }
            return b.id === bookId ? { ...b, ...bookUpdate } : b;
          })
        : s.results,
    }));
    setAdding((cur) => (cur && cur.id === bookId ? { ...cur, ...bookUpdate } : cur));
  };

  const hasAnyResult = (state.issues?.length || 0) + (state.results?.length || 0) + (state.series?.length || 0) > 0;
  const nothingFound = state.results !== null && !hasAnyResult && (effectiveKind === 'book' || state.gcdLoaded);

  const triggerGcdSearch = () => {
    if (q.trim().length < 2) return;
    if (gcdRequested) setRetryCount((n) => n + 1);
    else setGcdRequested(true);
  };

  return html`<main class="page flush-top">
    <div class="search-box">
      <div class="search-input-wrap">
        <${Icon.search} />
        <input ref=${input} class="input" type="search" enterkeyhint="search"
          placeholder=${effectiveKind === 'comic' ? 'Série, edição (#2), encadernado ou ISBN (ex.: Guerras Secretas #2)' : comicMode ? 'Título, autor, ISBN ou HQ (ex.: Guerras Secretas #2)' : 'Título, autor ou ISBN'}
          aria-label=${effectiveKind === 'comic' ? 'Buscar quadrinho' : 'Buscar livro'}
          autocapitalize="off" autocomplete="off" value=${q}
          onInput=${(e) => {
            const val = e.target.value;
            setGcdRequested(false);
            if (!val.trim()) setManualBookMode(false);
            setQ(val);
          }}
          onKeyDown=${(e) => {
            if (e.key === 'Enter') {
              if (effectiveKind === 'comic') triggerGcdSearch();
              e.target.blur();
            }
          }} />
      </div>
      ${comicMode && html`<div class="seg seg-compact search-kind-seg" role="group" aria-label="Buscar em">
        <button type="button" class=${effectiveKind === 'book' ? 'on' : ''} aria-pressed=${effectiveKind === 'book'} onClick=${() => { setKind('book'); setManualBookMode(true); }}>Livros</button>
        <button type="button" class=${effectiveKind === 'comic' ? 'on' : ''} aria-pressed=${effectiveKind === 'comic'} onClick=${() => { setKind('comic'); setManualBookMode(false); }}>Quadrinhos</button>
      </div>`}
    </div>

    ${state.error && html`<${ErrorBox} error=${state.error} onRetry=${() => setRetryCount((n) => n + 1)} />`}
    ${state.loading && html`<p class="muted" role="status" style="padding:12px 0">${effectiveKind === 'comic' ? (gcdRequested ? 'Procurando edições e séries no GCD…' : 'Procurando edições e encadernados…') : 'Procurando nas estantes…'}</p>`}
    ${!q.trim() && html`<div class="empty" style="margin-top:12px;border:0;padding-top:40px">
      <h3>${effectiveKind === 'comic' ? 'Qual quadrinho ou saga?' : 'Qual é o livro?'}</h3>
      <p>${effectiveKind === 'comic'
        ? 'Busque uma edição específica (como Guerras Secretas #2 ou Batman #1), encadernados ou séries inteiras. Aperte Enter ou clique para consultar o GCD.'
        : comicMode
          ? 'Procure livros por título, autor ou ISBN. Para achar uma edição de HQ direto daqui, inclua o número com # (ex.: Guerras Secretas #2).'
          : 'Títulos em português aparecem com a edição brasileira quando existe. Procure também pelo ISBN do verso.'}</p>
      <div class="btn-row" style="justify-content:center;margin-top:16px">
        <button type="button" class="btn" style="margin-top:0" onClick=${() => setManual(true)}><${Icon.plus} /> ${effectiveKind === 'comic' ? 'Cadastrar HQ à mão' : 'Adicionar à mão'}</button>
        ${effectiveKind === 'comic' && html`<a class="btn primary" style="margin-top:0" href="/quadrinhos"><${Icon.guide} /> Guias prontos</a>`}
      </div>
    </div>`}

    ${effectiveKind === 'comic' && state.gcdWarning && !state.loading && html`<div class="notice" style="margin-top:12px">
      <span>${state.gcdWarning}</span>
    </div>`}

    ${effectiveKind === 'comic' && state.issues?.length > 0 && html`<section class="section" style="margin-top:14px">
      <div class="section-head"><h2 class="section-title">Edições avulsas</h2></div>
      ${state.issues.map((iss, idx) => html`<${IssueResult} key=${`${iss.series_name}-${iss.series_year || ''}-${iss.issue_number}-${idx}`} issue=${iss} onOpen=${setSelectedIssue} />`)}
    </section>`}

    ${effectiveKind === 'comic' && q.trim().length >= 2 && !state.gcdLoaded && !state.loading && html`<div class="gcd-prompt-bar">
      <span class="muted">Quer procurar séries completas no Grand Comics Database?</span>
      <button type="button" class="btn small" onClick=${triggerGcdSearch}><${Icon.comic} /> Buscar séries (GCD)</button>
    </div>`}

    ${effectiveKind === 'comic' && state.series?.length > 0 && html`<section class="section" style="margin-top:14px">
      <div class="section-head"><h2 class="section-title">Séries e edições avulsas</h2></div>
      <p class="muted" style="font-size:13px;margin:-6px 0 10px">Abra uma série para ver todas as edições e transformar em guia de leitura ou colocar na estante.</p>
      ${state.series.map((s) => html`<${SeriesResult} key=${s.gcd_series_id} series=${s} onOpen=${setGcdSeries} />`)}
    </section>`}

    ${state.results?.length > 0 && html`<section class=${effectiveKind === 'comic' ? 'section' : ''} style=${effectiveKind === 'comic' ? 'margin-top:20px' : undefined}>
      ${effectiveKind === 'comic' && html`<div class="section-head"><h2 class="section-title">Encadernados e graphic novels</h2></div>`}
      ${state.results.map((book) => html`<${Result} key=${book.id} book=${book} onAdd=${setAdding} />`)}
    </section>`}

    ${q.trim() && !state.loading && (state.error || state.results !== null || q.trim().length < 2) && html`<div class=${nothingFound ? 'empty' : ''} style=${nothingFound ? 'margin-top:12px' : 'padding:20px 0;text-align:center'}>
      ${nothingFound && html`<h3>Não achei “${state.query}”</h3><p>${effectiveKind === 'comic'
        ? (state.gcdWarning ? 'A busca de séries no GCD está limitada agora, mas você pode cadastrar este quadrinho à mão ou montar um guia.' : 'Você pode cadastrar este quadrinho à mão ou montar um guia de leitura.')
        : 'A Open Library não conhece todo livro brasileiro. Você pode cadastrar este.'}</p>`}
      <div class="btn-row" style="justify-content:center">
        ${effectiveKind === 'book' && comicMode && q.trim().length >= 2 && html`<button type="button" class="btn primary" onClick=${() => { setKind('comic'); setManualBookMode(false); }}>
          <${Icon.comic} /> Buscar em Quadrinhos
        </button>`}
        <button type="button" class="btn" onClick=${() => setManual(true)}><${Icon.plus} /> ${effectiveKind === 'comic' ? 'Cadastrar HQ à mão' : 'Adicionar à mão'}</button>
      </div>
    </div>`}

    ${manual && html`<${ManualSheet} initialTitle=${state.query || q.trim()} initialComic=${effectiveKind === 'comic'} comicMode=${comicMode} onClose=${() => setManual(false)} />`}
    ${adding && html`<${AddBookSheet} book=${adding} onClose=${() => setAdding(null)} onSaved=${(u) => handleSaved(adding.id, u)} />`}
    ${gcdSeries && html`<${GcdSeriesSheet} seriesId=${gcdSeries.gcd_series_id} initialMeta=${gcdSeries} onClose=${() => setGcdSeries(null)} />`}
    ${selectedIssue && html`<${IssueDetailSheet} issue=${selectedIssue} guideId=${selectedIssue.guide_id || null} onClose=${() => setSelectedIssue(null)} />`}
  </main>`;
}
