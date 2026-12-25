import { html, useEffect, useRef, useState } from '/vendor/htm-preact.js';
import { act, api, authorLine, navigate, ownedSummary, STATUS, useFetch } from '../lib.js';
import { Cover, ErrorBox, Icon, Sheet, Stars } from '../ui.js';
import { AddBookSheet, GenrePicker, OwnedPicker } from '../sheets.js';

function ManualSheet({ initialTitle, onClose }) {
  const { data: allGenres } = useFetch('/genres');
  const [form, setForm] = useState({ title: initialTitle, authors: '', year: '', pages: '', isbn: '', description: '' });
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
    setSaving(true);
    const book = await act(() => api('/books', { method: 'POST', body: { ...form, subjects, status, owned_formats: owned } }), 'Livro criado.');
    setSaving(false);
    if (book) { onClose(); navigate(`/livro/${encodeURIComponent(book.id)}`); }
  };
  return html`<${Sheet} title="Adicionar à mão" onClose=${onClose}>
    <form onSubmit=${save}>
      <label class="field"><span>Título</span><input class="input" required value=${form.title} onInput=${set('title')} /></label>
      <label class="field"><span>Autoria (separe por vírgula)</span><input class="input" value=${form.authors} onInput=${set('authors')} /></label>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <label class="field"><span>Páginas</span><input class="input" type="number" inputmode="numeric" min="1" value=${form.pages} onInput=${set('pages')} /></label>
        <label class="field"><span>Ano</span><input class="input" type="number" inputmode="numeric" min="1" value=${form.year} onInput=${set('year')} /></label>
      </div>
      <div class="field">
        <span class="field-label">Onde entra</span>
        <div class="seg" role="group" aria-label="Status inicial">
          ${[['want', 'Quero ler'], ['reading', 'Lendo'], [null, 'Só cadastrar']].map(([id, label]) => html`<button key=${label} type="button" class=${status === id ? 'on' : ''} aria-pressed=${status === id} onClick=${() => setStatus(id)}>${label}</button>`)}
        </div>
      </div>
      <${OwnedPicker} value=${owned} onChange=${setOwned} />
      <label class="field"><span>ISBN (opcional)</span><input class="input" placeholder="10 ou 13 dígitos" value=${form.isbn} onInput=${set('isbn')} /></label>
      <label class="field"><span>Sinopse (opcional)</span><textarea class="input" rows="3" value=${form.description} onInput=${set('description')}></textarea></label>
      <${GenrePicker} genres=${allGenres} selected=${genres} onToggle=${toggleGenre} other=${otherSubjects} onOther=${setOtherSubjects} />
      <p class="muted" style="font-size:13px;margin-top:12px;text-align:center">A capa você pode fotografar depois, na página do livro.</p>
      <div class="sticky-save">
        <button class="btn primary block" disabled=${saving || !form.title.trim()}>${saving ? 'Criando…' : 'Criar livro'}</button>
      </div>
    </form>
  <//>`;
}

function Result({ book, onAdd }) {
  const href = `/livro/${encodeURIComponent(book.id)}`;
  const hasOwned = book.owned_formats?.length > 0;
  return html`<div class="result">
    <a href=${href} aria-hidden="true" tabindex="-1"><${Cover} book=${book} /></a>
    <a href=${href} style="min-width:0">
      <div class="result-title">${book.title}</div>
      <div class="result-meta">${authorLine(book)}${book.year ? ` · ${book.year}` : ''}</div>
      ${book.original_title && html`<div class="result-orig">${book.original_title}</div>`}
      ${(book.status || hasOwned) && html`<div class="status-tag">
        ${book.status && html`<${Icon.check} /> ${STATUS[book.status]}`}
        ${book.rating ? html` · <${Stars} value=${book.rating} size=${11} />` : ''}
        ${hasOwned && html`${book.status ? ' · ' : ''}${ownedSummary(book.owned_formats)}`}
      </div>`}
    </a>
    <button class="icon-btn" onClick=${() => onAdd(book)} aria-label=${book.status ? `Ajustar ${book.title} ou adicionar coleção` : `Adicionar ${book.title}`} title=${book.status ? 'Posse / coleção' : 'Adicionar à estante'}>
      ${book.status ? html`<${Icon.collection} />` : html`<${Icon.plus} />`}
    </button>
  </div>`;
}

export function SearchView({ search }) {
  const [q, setQ] = useState(search.get('q') || '');
  const [retryCount, setRetryCount] = useState(0);
  const [state, setState] = useState({ results: null, loading: false, error: null, query: '' });
  const [manual, setManual] = useState(false);
  const [adding, setAdding] = useState(null);
  const input = useRef(null);

  useEffect(() => { input.current?.focus(); }, []);

  useEffect(() => {
    const query = q.trim();
    history.replaceState(history.state, '', query ? `/buscar?q=${encodeURIComponent(query)}` : '/buscar');
    if (query.length < 2) { setState({ results: null, loading: false, error: null, query: '' }); return undefined; }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setState((s) => ({ ...s, loading: true, error: null }));
      try {
        const results = await api(`/search?q=${encodeURIComponent(query)}`, { signal: controller.signal });
        setState({ results, loading: false, error: null, query });
      } catch (error) {
        if (error.name !== 'AbortError') setState({ results: null, loading: false, error, query });
      }
    }, 320);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [q, retryCount]);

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

  return html`<main class="page flush-top">
    <div class="search-box">
      <div class="search-input-wrap">
        <${Icon.search} />
        <input ref=${input} class="input" type="search" enterkeyhint="search" placeholder="Título, autor ou ISBN" aria-label="Buscar livro"
          autocapitalize="off" autocomplete="off" value=${q} onInput=${(e) => setQ(e.target.value)}
          onKeyDown=${(e) => { if (e.key === 'Enter') e.target.blur(); }} />
      </div>
    </div>

    ${state.error && html`<${ErrorBox} error=${state.error} onRetry=${() => setRetryCount((n) => n + 1)} />`}
    ${state.loading && html`<p class="muted" role="status" style="padding:12px 0">Procurando nas estantes…</p>`}
    ${!q.trim() && html`<div class="empty" style="margin-top:12px;border:0;padding-top:40px">
      <h3>Qual é o livro?</h3>
      <p>Títulos em português aparecem com a edição brasileira quando existe. Procure também pelo ISBN do verso.</p>
      <button type="button" class="btn" onClick=${() => setManual(true)}><${Icon.plus} /> Adicionar à mão</button>
    </div>`}

    ${state.results && state.results.map((book) => html`<${Result} key=${book.id} book=${book} onAdd=${setAdding} />`)}

    ${q.trim() && !state.loading && (state.error || state.results || q.trim().length < 2) && html`<div class=${state.results && !state.results.length ? 'empty' : ''} style=${state.results && !state.results.length ? 'margin-top:12px' : 'padding:20px 0;text-align:center'}>
      ${state.results && !state.results.length && html`<h3>Não achei “${state.query}”</h3><p>A Open Library não conhece todo livro brasileiro. Você pode cadastrar este.</p>`}
      <button type="button" class="btn" onClick=${() => setManual(true)}><${Icon.plus} /> Adicionar à mão</button>
    </div>`}

    ${manual && html`<${ManualSheet} initialTitle=${state.query || q.trim()} onClose=${() => setManual(false)} />`}
    ${adding && html`<${AddBookSheet} book=${adding} onClose=${() => setAdding(null)} onSaved=${(u) => handleSaved(adding.id, u)} />`}
  </main>`;
}
