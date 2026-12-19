import { html, useMemo, useState } from '/vendor/htm-preact.js';
import { act, api, authorLine, invalidate, navigate, num, ownedSummary, plural, queueShelfStatus, STATUS, toast, useFetch } from '../lib.js';
import { computeForecast, formatCalendarSpan, formatFinishDate, formatReadingTime } from '../forecast.js';
import { Cover, ErrorBox, Icon, PageHeader, Sheet } from '../ui.js';
import { BookPickerSheet, MissingPagesSheet } from '../sheets.js';

export function CollectionFormSheet({ collection = null, onClose, onSaved }) {
  const editing = !!collection;
  const [title, setTitle] = useState(collection?.title || '');
  const [author, setAuthor] = useState(collection?.author || '');
  const [description, setDescription] = useState(collection?.description || '');
  const [saving, setSaving] = useState(false);

  const save = async (e) => {
    e.preventDefault();
    if (!title.trim() || saving) return;
    setSaving(true);
    const body = { title: title.trim(), author: author.trim() || null, description: description.trim() || null };
    const result = await act(
      () => (editing
        ? api(`/collections/${collection.id}`, { method: 'PATCH', body })
        : api('/collections', { method: 'POST', body })),
      editing ? 'Coleção atualizada.' : 'Coleção criada.',
    );
    setSaving(false);
    if (result) {
      onClose();
      if (onSaved) onSaved(result);
      else if (!editing) navigate(`/colecoes/${result.id}`);
    }
  };

  return html`<${Sheet} title=${editing ? 'Editar coleção' : 'Nova coleção'} onClose=${onClose}>
    <form onSubmit=${save}>
      <label class="field">
        <span>Nome da coleção</span>
        <input class="input" required autofocus placeholder="Ex.: Jogos Vorazes, Fundação" value=${title} onInput=${(e) => setTitle(e.target.value)} />
      </label>
      <label class="field">
        <span>Autoria (opcional)</span>
        <input class="input" placeholder="Ex.: Suzanne Collins" value=${author} onInput=${(e) => setAuthor(e.target.value)} />
      </label>
      <label class="field">
        <span>Nota ou descrição (opcional)</span>
        <textarea class="input" rows="2" style="min-height:70px" value=${description} onInput=${(e) => setDescription(e.target.value)}></textarea>
      </label>
      <div class="sticky-save">
        <button class="btn primary block" disabled=${saving || !title.trim()}>${saving ? 'Salvando…' : editing ? 'Salvar' : 'Criar coleção'}</button>
      </div>
    </form>
  <//>`;
}

function remainingBooksForForecast(books) {
  const out = [];
  for (const b of books || []) {
    if (b.status === 'read' || b.has_log || b.last_finished || b.status === 'dropped') continue;
    if (b.status === 'reading' && b.pages > 0 && b.current_page > 0) {
      const left = Math.max(0, b.pages - b.current_page);
      if (left > 0) out.push({ ...b, pages: left });
      continue;
    }
    out.push(b);
  }
  return out;
}

function CollectionCard({ collection, pace }) {
  const unread = useMemo(() => remainingBooksForForecast(collection.books), [collection.books]);
  const forecast = useMemo(
    () => computeForecast(unread, { minutesPerPage: pace?.minutes_per_page, dailyMinutes: pace?.daily_minutes }),
    [unread, pace?.minutes_per_page, pace?.daily_minutes],
  );
  const pct = collection.total > 0 ? Math.round((collection.read / collection.total) * 100) : 0;
  const preview = (collection.books || []).slice(0, 5);

  return html`<a class="collection-card" href=${`/colecoes/${collection.id}`}>
    ${preview.length > 0 && html`<div class="fan">
      ${preview.map((b, i) => html`<span key=${b.id} class="cover-frame" style=${{ '--i': i, position: 'relative' }}><${Cover} book=${b} /></span>`)}
    </div>`}
    <div class="collection-card-body">
      <div class="collection-card-head">
        <div class="list-title">${collection.title}</div>
        ${collection.author && html`<div class="result-meta">${collection.author}</div>`}
      </div>
      <div class="collection-progress-line">
        <span>${collection.read} de ${plural(collection.total, 'livro lido', 'livros lidos')}</span>
        ${collection.want > 0 && html`<span>${plural(collection.want, 'em Quero ler', 'em Quero ler')}</span>`}
        ${collection.owned > 0 && html`<span>${plural(collection.owned, 'possuído', 'possuídos')}</span>`}
      </div>
      <div class="progress collection-bar"><i style=${{ width: `${pct}%` }}></i></div>
      <div class="collection-card-foot">
        ${unread.length === 0 && collection.total > 0
          ? html`<span>${collection.read >= collection.total ? 'Coleção concluída' : 'Sem volumes pendentes'}</span>`
          : forecast.totalPages > 0
            ? html`<span>Faltam ${num(forecast.totalPages)} pág. · ${formatReadingTime(forecast.totalMinutes)}</span>`
            : unread.length > 0
              ? html`<span class="meta-alert-inline"><${Icon.alert} /> Faltam páginas para prever o tempo</span>`
              : html`<span>Coleção vazia</span>`}
        ${forecast.missingBooks.length > 0 && forecast.totalPages > 0 && html`<span class="meta-alert-inline">
          <${Icon.alert} /> ${plural(forecast.missingBooks.length, 'sem pág.', 'sem pág.')}
        </span>`}
      </div>
    </div>
  </a>`;
}

export function CollectionsPanel({ query = '', pace = null }) {
  const { data: collections, error } = useFetch('/collections');
  const [creating, setCreating] = useState(false);

  const filtered = useMemo(() => {
    const list = collections || [];
    const needle = String(query || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    if (!needle) return list;
    return list.filter((c) => {
      const hay = `${c.title} ${c.author || ''} ${(c.books || []).map((b) => b.title).join(' ')}`
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      return hay.includes(needle);
    });
  }, [collections, query]);

  return html`<div class="collections-panel">
    <div class="collections-bar">
      <p class="muted" style="font-size:14px">
        ${collections ? plural(filtered.length, 'coleção', 'coleções') : '\u00a0'}
      </p>
      <button type="button" class="btn small" onClick=${() => setCreating(true)}><${Icon.plus} /> Nova coleção</button>
    </div>

    ${error && !collections && html`<${ErrorBox} error=${error} onRetry=${invalidate} />`}

    ${collections && !collections.length && html`<div class="empty" style="margin-top:14px">
      <h3>Nenhuma coleção ainda</h3>
      <p>Ao adicionar um livro na busca, escolha "Livro + coleção" para acompanhar a série inteira, ou crie uma coleção à mão.</p>
      <div class="btn-row" style="justify-content:center;margin-top:16px">
        <a class="btn primary" style="margin-top:0" href="/buscar"><${Icon.search} /> Buscar um livro</a>
        <button type="button" class="btn" style="margin-top:0" onClick=${() => setCreating(true)}><${Icon.plus} /> Criar coleção</button>
      </div>
    </div>`}

    ${collections && collections.length > 0 && !filtered.length && html`<div class="empty" style="margin-top:14px">
      <h3>Nenhuma coleção com “${query.trim()}”</h3>
      <p>Tente outro título ou autor.</p>
    </div>`}

    ${filtered.length > 0 && html`<div class="collections-grid">
      ${filtered.map((c) => html`<${CollectionCard} key=${c.id} collection=${c} pace=${pace} />`)}
    </div>`}

    ${creating && html`<${CollectionFormSheet} onClose=${() => setCreating(false)} />`}
  </div>`;
}

export function CollectionsView() {
  const { data: profile } = useFetch('/profile');
  return html`<main class="page">
    <${PageHeader} title="Coleções" sub="Séries e sagas acompanhadas na sua estante" back=${true} />
    <div style="margin-top:14px">
      <${CollectionsPanel} pace=${profile?.reading_pace} />
    </div>
  </main>`;
}

export function CollectionView({ id }) {
  const { data: collection, error } = useFetch(`/collections/${id}`);
  const { data: profile } = useFetch('/profile');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  const [fixingPages, setFixingPages] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [reordering, setReordering] = useState(false);
  const [wantingAll, setWantingAll] = useState(false);
  const [savingIds, setSavingIds] = useState(() => new Set());

  const unread = useMemo(() => remainingBooksForForecast(collection?.books), [collection?.books]);
  const pace = profile?.reading_pace;
  const forecast = useMemo(
    () => computeForecast(unread, { minutesPerPage: pace?.minutes_per_page, dailyMinutes: pace?.daily_minutes }),
    [unread, pace?.minutes_per_page, pace?.daily_minutes],
  );

  if (error && !collection) {
    return html`<main class="page">
      <${PageHeader} title="Coleção" back=${true} />
      <div style="margin-top:16px"><${ErrorBox} error=${error} onRetry=${invalidate} /></div>
    </main>`;
  }
  if (!collection) return html`<main class="page"><${PageHeader} title="Coleção" back=${true} /><div class="skel" style="height:80px;margin-top:20px"></div></main>`;

  const missingFromShelf = collection.books.filter((b) => !b.status && !b.has_log).length;
  const pct = collection.total > 0 ? Math.round((collection.read / collection.total) * 100) : 0;
  const finishText = formatFinishDate(forecast.finishDate, forecast.daysNeeded);
  const spanText = formatCalendarSpan(forecast.daysNeeded);

  const addBook = async (book) => {
    setAdding(false);
    await act(() => api(`/collections/${id}/items`, { method: 'POST', body: { book_id: book.id, add_to_want: true } }), 'Livro adicionado à coleção.');
  };
  const removeBook = async (book) => {
    if (savingIds.has(book.id)) return;
    if (!confirm(`Tirar "${book.title}" desta coleção? O livro continua na sua estante.`)) return;
    setSavingIds((prev) => new Set(prev).add(book.id));
    try {
      await act(() => api(`/collections/${id}/items/${encodeURIComponent(book.id)}`, { method: 'DELETE' }), 'Livro removido da coleção.');
    } finally {
      setSavingIds((prev) => {
        const next = new Set(prev);
        next.delete(book.id);
        return next;
      });
    }
  };
  const move = async (index, delta) => {
    if (reordering) return;
    const order = collection.books.map((b) => b.id);
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    [order[index], order[target]] = [order[target], order[index]];
    setReordering(true);
    try {
      await act(() => api(`/collections/${id}`, { method: 'PATCH', body: { order } }));
    } finally {
      setReordering(false);
    }
  };
  const wantAllMissing = async () => {
    if (wantingAll) return;
    setWantingAll(true);
    try {
      const res = await act(() => api(`/collections/${id}/want-missing`, { method: 'POST' }));
      if (res) toast(res.added_count ? `${plural(res.added_count, 'livro colocado', 'livros colocados')} em Quero ler.` : 'Todos os volumes já estão na estante.');
    } finally {
      setWantingAll(false);
    }
  };
  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    const res = await act(() => api(`/collections/${id}/refresh`, { method: 'POST' }));
    setRefreshing(false);
    if (res) {
      toast(res.added?.length
        ? `${plural(res.added.length, 'volume novo adicionado', 'volumes novos adicionados')} em Quero ler.`
        : 'Coleção em dia. Nenhum volume novo encontrado.');
    }
  };
  const quickWant = async (book) => {
    if (savingIds.has(book.id)) return;
    setSavingIds((prev) => new Set(prev).add(book.id));
    try {
      const res = await queueShelfStatus(book, 'want');
      if (res.status === 'synced' || res.status === 'queued') {
        toast(res.status === 'synced' ? 'Guardado em Quero ler.' : 'Salvo na fila de sincronização.');
      } else {
        toast(res.error?.message || 'Não foi possível guardar em Quero ler.', 'err');
      }
    } finally {
      setSavingIds((prev) => {
        const next = new Set(prev);
        next.delete(book.id);
        return next;
      });
    }
  };
  const destroy = async () => {
    if (!confirm(`Apagar a coleção "${collection.title}"? Os livros continuam na sua estante.`)) return;
    const ok = await act(() => api(`/collections/${id}`, { method: 'DELETE' }), 'Coleção apagada.');
    if (ok) navigate('/estante?f=want&aba=colecoes', { replace: true });
  };

  return html`<main class="page">
    <${PageHeader} title=${collection.title} sub=${[collection.author, collection.description].filter(Boolean).join(' · ') || null} back=${true}
      right=${html`<div class="topbar-actions">
        <button class="icon-btn" onClick=${() => setEditing(true)} aria-label="Editar coleção" title="Editar coleção"><${Icon.edit} /></button>
        <button class="icon-btn" onClick=${destroy} aria-label="Apagar coleção" title="Apagar coleção"><${Icon.trash} /></button>
      </div>`} />

    <section class="collection-summary">
      <div class="collection-summary-top">
        <div>
          <strong>${collection.read} de ${plural(collection.total, 'livro lido', 'livros lidos')}</strong>
          <span class="muted">
            ${[
              collection.want ? `${collection.want} em Quero ler` : null,
              collection.reading ? `${collection.reading} lendo` : null,
              collection.owned ? `${collection.owned} em posse` : null,
            ].filter(Boolean).join(' · ') || 'Sem livros na estante ainda'}
          </span>
        </div>
        ${finishText && html`<div class="collection-summary-eta">
          <b>${formatReadingTime(forecast.totalMinutes)}</b>
          <span>${spanText ? `${spanText} · ${finishText}` : finishText}</span>
        </div>`}
      </div>
      <div class="progress collection-bar"><i style=${{ width: `${pct}%` }}></i></div>
      ${forecast.missingBooks.length > 0 && html`<div class="forecast-alert" style="margin-top:12px">
        <span class="forecast-alert-copy"><${Icon.alert} /> ${plural(forecast.missingBooks.length, 'volume não lido sem páginas', 'volumes não lidos sem páginas')} fora da previsão.</span>
        <button type="button" class="btn small" onClick=${() => setFixingPages(true)}>Preencher</button>
      </div>`}
    </section>

    <div class="btn-row" style="margin:14px 0 10px">
      <button type="button" class="btn small" onClick=${() => setAdding(true)}><${Icon.plus} /> Adicionar livro</button>
      ${collection.external_key && html`<button type="button" class="btn small" disabled=${refreshing} onClick=${refresh}>
        <${Icon.refresh} /> ${refreshing ? 'Verificando…' : 'Verificar novos volumes'}
      </button>`}
      ${missingFromShelf > 0 && html`<button type="button" class="btn small primary" disabled=${wantingAll} onClick=${wantAllMissing}>
        ${wantingAll ? 'Salvando…' : `Colocar ${missingFromShelf} em Quero ler`}
      </button>`}
    </div>

    ${!collection.books.length && html`<div class="empty" style="margin-top:12px">
      <h3>Coleção vazia</h3>
      <p>Adicione os volumes na ordem em que você quer acompanhar.</p>
    </div>`}

    ${collection.books.map((book, i) => html`<div key=${book.id} class="list-row">
      <div class="rank">${book.volume_label ? `#${book.volume_label}` : i + 1}</div>
      <a href=${`/livro/${encodeURIComponent(book.id)}`} aria-hidden="true" tabindex="-1"><${Cover} book=${book} /></a>
      <a href=${`/livro/${encodeURIComponent(book.id)}`} style="min-width:0">
        <div class="diary-title">${book.title}</div>
        <div class="result-meta">
          ${[
            book.year,
            book.pages ? `${num(book.pages)} pág.` : null,
            book.status ? STATUS[book.status] : 'Fora da estante',
          ].filter(Boolean).join(' · ')}
        </div>
        <div class="collection-book-badges">
          ${book.owned_formats?.length > 0
            ? html`<span class="owned-pill">${ownedSummary(book.owned_formats)}</span>`
            : html`<span class="owned-pill muted-pill">Ainda não tenho</span>`}
          ${book.active_loan && html`<span class="alert-pill"><${Icon.loan} /> Emprestado · ${book.active_loan.borrower}</span>`}
          ${!book.pages && book.status !== 'read' && !book.has_log && !book.last_finished && book.status !== 'dropped' && html`<span class="alert-pill"><${Icon.alert} /> Sem páginas</span>`}
        </div>
      </a>
      <div class="row-actions">
        ${!book.status && !book.has_log && html`<button type="button" class="icon-btn" disabled=${savingIds.has(book.id)} onClick=${() => quickWant(book)} aria-label=${`Colocar ${book.title} em Quero ler`} title="Quero ler"><${Icon.bookmark} /></button>`}
        <button type="button" class="icon-btn" disabled=${reordering || i === 0} onClick=${() => move(i, -1)} aria-label=${`Subir ${book.title}`}><${Icon.up} /></button>
        <button type="button" class="icon-btn" disabled=${reordering || i === collection.books.length - 1} onClick=${() => move(i, 1)} aria-label=${`Descer ${book.title}`}><${Icon.down} /></button>
        <button type="button" class="icon-btn" disabled=${savingIds.has(book.id)} onClick=${() => removeBook(book)} aria-label=${`Tirar ${book.title} da coleção`}><${Icon.close} /></button>
      </div>
    </div>`)}

    ${adding && html`<${BookPickerSheet} title="Adicionar livro à coleção" onPick=${addBook} onClose=${() => setAdding(false)} />`}
    ${editing && html`<${CollectionFormSheet} collection=${collection} onClose=${() => setEditing(false)} />`}
    ${fixingPages && html`<${MissingPagesSheet} books=${forecast.missingBooks} onClose=${() => setFixingPages(false)} />`}
  </main>`;
}
