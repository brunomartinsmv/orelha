import { html, useEffect, useRef, useState } from '/vendor/htm-preact.js';
import { act, api, authorLine, formatDate, goBack, invalidate, localDate, num, OWNED_FORMATS, plural, queueShelfUpdate, ratingText, refreshLoanCaches, toast, useBookTone, useFetch, usePageTitle } from '../lib.js';
import { durationText } from '../timer.js';
import { Cover, ErrorBox, Icon, Rail, ReadingEstimate, Sheet, Stars } from '../ui.js';
import { AddBookSheet, ListPickerSheet, LoanSheet, LogSheet, ProgressSheet, QuoteActions, QuoteSheet, GenrePicker, ReadingTime, TimerControl, useReadingSession } from '../sheets.js';

const FORMAT_LABEL = { paper: 'papel', ebook: 'e-book', audio: 'áudio' };

function Community({ data }) {
  if (!data || (!data.count && !data.read && !data.want)) return null;
  const max = Math.max(1, ...Object.values(data.counts || {}));
  return html`<section class="community" aria-label="Comunidade Open Library">
    <div class="community-top">
      <span class="muted" style="font-size:13px">Leitores da Open Library</span>
      ${data.average != null && html`<span class="community-avg">${data.average.toFixed(1).replace('.', ',')}</span>`}
    </div>
    ${data.counts && data.count > 0 && html`<div class="bars5">
      ${[1, 2, 3, 4, 5].map((n) => html`<i key=${n} title=${`${n} estrela${n > 1 ? 's' : ''}: ${num(data.counts[n])}`} style=${{ height: `${((data.counts[n] || 0) / max) * 100}%` }}></i>`)}
    </div>
    <div class="bars5-axis" aria-hidden="true">${[1, 2, 3, 4, 5].map((n) => html`<span key=${n}>${n}</span>`)}</div>`}
    <div class="community-foot">
      <div><b>${num(data.read)}</b>leram</div>
      <div><b>${num(data.reading)}</b>lendo</div>
      <div><b>${num(data.want)}</b>querem</div>
    </div>
  </section>`;
}

function Review({ log }) {
  const [shown, setShown] = useState(false);
  if (!log.review) return null;
  if (log.spoilers && !shown) {
    return html`<div class="entry-review">
      <button type="button" class="spoiler-btn" aria-expanded="false" onClick=${() => setShown(true)}>
        <span class="spoiler-label">Tem spoiler · revelar resenha</span>
        <span class="prose spoiler" aria-hidden="true">${log.review}</span>
      </button>
    </div>`;
  }
  return html`<div class="entry-review">
    <p class="prose">${log.review}</p>
  </div>`;
}

export function visibleBookSubjects(book) {
  const subjects = book?.subjects || [];
  if (!Array.isArray(book?.other_subjects) || !Array.isArray(book?.subject_genres)) return subjects;
  const visibleOther = new Set(book.other_subjects.map((s) => String(s).toLowerCase()));
  return subjects.filter((term, i) => (book.subject_genres[i]?.length > 0) || visibleOther.has(String(term).toLowerCase()));
}

export function rebuildSubjects(book, { genres, initialGenres, allGenres, otherSubjects, otherChanged }) {
  const selectedSet = new Set(genres);
  const removedSet = new Set(initialGenres.filter((g) => !selectedSet.has(g)));
  const origSubjects = book.subjects || [];
  const origMatches = book.subject_genres || [];
  const hasOtherList = Array.isArray(book.other_subjects);
  const visibleOther = new Set((book.other_subjects || []).map((s) => String(s).toLowerCase()));
  // Preserva as etiquetas originais dos gêneros mantidos (ex.: múltiplas etiquetas da OL)
  // e etiquetas técnicas ocultas de other_subjects.
  const keptGenreTerms = [];
  const hiddenTerms = [];
  const covered = new Set();
  origSubjects.forEach((term, i) => {
    const ids = origMatches[i] || [];
    if (!ids.length) {
      if (hasOtherList && !visibleOther.has(String(term).toLowerCase())) hiddenTerms.push(term);
      return;
    }
    if (ids.some((id) => removedSet.has(id))) return;
    if (ids.some((id) => selectedSet.has(id))) {
      keptGenreTerms.push(term);
      ids.forEach((id) => covered.add(id));
    }
  });
  const labelById = new Map((allGenres || []).map((g) => [g.id, g.label]));
  const addedGenreTerms = genres.filter((id) => !covered.has(id)).map((id) => labelById.get(id)).filter(Boolean);
  const extras = otherChanged
    ? otherSubjects.split(/[,;]/).map((s) => s.trim()).filter(Boolean)
    : (book.other_subjects || []);
  return [...keptGenreTerms, ...addedGenreTerms, ...extras, ...hiddenTerms];
}

function About({ book }) {
  const [open, setOpen] = useState(false);
  const tags = visibleBookSubjects(book);
  if (!book.description && !tags.length) return null;
  const isLong = (book.description || '').length > 340;
  return html`<section class="section">
    <h2 class="section-title" style="margin-bottom:8px">Sobre o livro</h2>
    ${book.description && html`<p class=${`prose ${isLong && !open ? 'clamped' : ''}`}>${book.description}</p>`}
    ${isLong && html`<button class="more-btn" onClick=${() => setOpen(!open)}>${open ? 'Mostrar menos' : 'Continuar lendo'}</button>`}
    ${tags.length > 0 && html`<div class="tags">${tags.slice(0, 8).map((s) => html`<span key=${s} class="tag">${s}</span>`)}</div>`}
  </section>`;
}

function EditSheet({ book, onClose }) {
  const { data: allGenres } = useFetch('/genres');
  const initialForm = {
    title: book.title,
    authors: book.authors.join(', '),
    pages: book.pages ?? '',
    year: book.year ?? '',
    isbn: book.isbn ?? '',
    description: book.description ?? '',
  };
  const initialGenres = book.genres || [];
  const initialOther = (book.other_subjects || []).join(', ');
  const [form, setForm] = useState(initialForm);
  const [genres, setGenres] = useState(() => initialGenres);
  const [otherSubjects, setOtherSubjects] = useState(initialOther);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const toggleGenre = (id) => setGenres((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const fileRef = useRef(null);
  const upload = async (e) => {
    const file = e.target.files?.[0];
    if (!file || uploading) return;
    setUploading(true);
    let ok = false;
    try {
      const bytes = await file.arrayBuffer();
      e.target.value = '';
      ok = await act(() => api(`/books/${encodeURIComponent(book.id)}/cover`, { method: 'POST', raw: bytes }), 'Capa trocada.');
    } catch {
      e.target.value = '';
      toast('Não consegui ler a imagem selecionada.', 'err');
    } finally {
      setUploading(false);
    }
    if (ok) onClose();
  };
  const save = async (e) => {
    e.preventDefault();
    if (saving || uploading) return;
    const body = {};
    for (const k of ['title', 'authors', 'pages', 'year', 'isbn', 'description']) {
      if (String(form[k]) !== String(initialForm[k])) body[k] = form[k];
    }
    const genresChanged = genres.length !== initialGenres.length || genres.some((g) => !initialGenres.includes(g));
    const otherChanged = otherSubjects !== initialOther;
    if (genresChanged || otherChanged) {
      body.subjects = rebuildSubjects(book, { genres, initialGenres, allGenres, otherSubjects, otherChanged });
    }
    if (!Object.keys(body).length) { onClose(); return; }
    setSaving(true);
    const ok = await act(() => api(`/books/${encodeURIComponent(book.id)}`, { method: 'PATCH', body }), 'Livro atualizado.');
    setSaving(false);
    if (ok) onClose();
  };
  return html`<${Sheet} title="Ajustar livro" onClose=${onClose}>
    <button type="button" class="btn block" disabled=${uploading || saving} onClick=${() => fileRef.current.click()}><${Icon.camera} /> ${uploading ? 'Enviando foto…' : 'Usar foto da minha edição'}</button>
    <input ref=${fileRef} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange=${upload} />
    <form onSubmit=${save}>
      <label class="field"><span>Título</span><input class="input" required value=${form.title} onInput=${set('title')} /></label>
      <label class="field"><span>Autoria (separe por vírgula)</span><input class="input" value=${form.authors} onInput=${set('authors')} /></label>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <label class="field"><span>Páginas</span><input class="input" type="number" inputmode="numeric" min="1" value=${form.pages} onInput=${set('pages')} /></label>
        <label class="field"><span>Ano</span><input class="input" type="number" inputmode="numeric" min="1" value=${form.year} onInput=${set('year')} /></label>
      </div>
      <label class="field"><span>ISBN</span><input class="input" placeholder="10 ou 13 dígitos" value=${form.isbn} onInput=${set('isbn')} /></label>
      <label class="field"><span>Sinopse</span><textarea class="input" rows="4" value=${form.description} onInput=${set('description')}></textarea></label>
      <${GenrePicker} genres=${allGenres} selected=${genres} onToggle=${toggleGenre} other=${otherSubjects} onOther=${setOtherSubjects} />
      <div class="sticky-save">
        <button class="btn primary block" disabled=${saving}>${saving ? 'Salvando…' : 'Salvar'}</button>
      </div>
    </form>
  <//>`;
}

function FavoritePicker({ book, onClose }) {
  const { data } = useFetch('/profile');
  const slots = data?.favorites || [null, null, null, null];
  const pick = async (i) => {
    const ok = await act(() => api(`/favorites/${i + 1}`, { method: 'PUT', body: { book_id: book.id } }), 'Agora está nos seus 4 favoritos.');
    if (ok) onClose();
  };
  return html`<${Sheet} title="Qual dos 4 favoritos ele substitui?" onClose=${onClose}>
    <div class="fav-grid" style="grid-template-columns:repeat(4,1fr)">
      ${slots.map((b, i) => html`<button key=${i} onClick=${() => pick(i)} aria-label=${b ? `Substituir ${b.title}` : `Lugar ${i + 1}`}>
        ${b ? html`<${Cover} book=${b} />` : html`<span class="fav-empty"><${Icon.plus} /></span>`}
      </button>`)}
    </div>
  <//>`;
}

function Related({ id }) {
  const { data } = useFetch(`/books/${encodeURIComponent(id)}/related`);
  return (data || []).map((rail) => html`<${Rail} key=${rail.title} title=${rail.title} books=${rail.books} />`);
}

function BookNav({ onEdit }) {
  return html`<div class="book-nav">
    <button class="icon-btn" onClick=${() => goBack()} aria-label="Voltar"><${Icon.back} /></button>
    ${onEdit && html`<button class="icon-btn" onClick=${onEdit} aria-label="Ajustar livro"><${Icon.edit} /></button>`}
  </div>`;
}

const STATUS_BUTTONS = [
  ['want', 'Quero ler', Icon.bookmark],
  ['reading', 'Lendo', Icon.open],
  ['read', 'Lido', Icon.check],
  ['dropped', 'Abandonei', Icon.drop],
];

export function BookView({ id }) {
  const { data, error } = useFetch(`/books/${encodeURIComponent(id)}`);
  const [sheet, setSheet] = useState(null);
  usePageTitle(data?.book.title);

  if (error && !data) {
    return html`<main class="page flush-top"><${BookNav} /><${ErrorBox} error=${error} onRetry=${invalidate} /></main>`;
  }
  if (!data) {
    return html`<main class="page flush-top">
      <${BookNav} />
      <div class="book-head"><div class="skel book-cover" style="aspect-ratio:2/3"></div><div class="skel" style="height:34px;width:70%;margin-top:20px"></div></div>
    </main>`;
  }
  return html`<${BookLoaded} data=${data} sheet=${sheet} setSheet=${setSheet} />`;
}

function SeriesBanner({ book, savedCollections, onAddCollection }) {
  const { data: series } = useFetch(book.ol_key ? `/books/${encodeURIComponent(book.id)}/series?summary=1` : null);
  const discovered = series?.discovered && (series.discovered.count >= 2 || series.discovered.books?.length >= 2)
    ? series.discovered
    : null;
  const alreadySaved = !!discovered?.existing_collection_id
    || (discovered?.external_key && (savedCollections || []).some((c) => c.external_key === discovered.external_key));
  if (!savedCollections?.length && !discovered) return null;

  const discoveredCount = discovered ? (discovered.count ?? discovered.books?.length ?? 0) : 0;
  return html`<div class="book-series-block">
    ${(savedCollections || []).map((c) => html`<a key=${c.id} class="series-pill" href=${`/colecoes/${c.id}`}>
      <${Icon.collection} />
      <span>
        <strong>${c.title}</strong>
        <small>${c.volume_label ? `Livro #${c.volume_label} · ` : ''}${c.read} de ${plural(c.total, 'livro lido', 'livros lidos')}</small>
      </span>
      <${Icon.chevron} />
    </a>`)}
    ${!alreadySaved && discovered && html`<button type="button" class="series-pill discover" onClick=${onAddCollection}>
      <${Icon.collection} />
      <span>
        <strong>Série ${discovered.title}</strong>
        <small>${plural(discoveredCount, 'livro', 'livros')} · adicionar coleção</small>
      </span>
      <${Icon.plus} />
    </button>`}
  </div>`;
}

function BookLoaded({ data, sheet, setSheet }) {
  const { book, community, logs, loans = [], progress, quotes, lists, collections = [], favorite_slot: favoriteSlot } = data;
  const tone = useBookTone(book);
  const session = useReadingSession();
  const [editLog, setEditLog] = useState(null);
  const [editLoan, setEditLoan] = useState(null);
  const [savingStatus, setSavingStatus] = useState(false);
  const [returningLoan, setReturningLoan] = useState(false);
  const ownedKey = (book.owned_formats || []).join(',');
  const [ownedLocal, setOwnedLocal] = useState(() => [...(book.owned_formats || [])]);
  const ownedRef = useRef(ownedLocal);
  const ownedSeqRef = useRef(0);
  const activeLoan = book.active_loan || loans.find((l) => !l.returned_on) || null;
  const pastLoans = loans.filter((l) => l.returned_on);
  useEffect(() => {
    const next = [...(book.owned_formats || [])];
    ownedRef.current = next;
    setOwnedLocal(next);
  }, [book.id, ownedKey]);

  const setStatus = async (status) => {
    if (status === 'read') { setSheet('log'); return; }
    if (savingStatus) return;
    const next = book.status === status ? null : status;
    setSavingStatus(true);
    const res = await queueShelfUpdate(book, { status: next });
    setSavingStatus(false);
    if (res.status === 'queued') {
      toast('Status salvo na fila de sincronização.');
    } else if (res.status === 'conflict' || res.status === 'error') {
      toast(res.error?.message || 'Não foi possível alterar o status.', 'err');
    }
  };
  const toggleOwned = async (formatId) => {
    const prevOwned = [...(ownedRef.current || [])];
    const cur = new Set(prevOwned);
    if (formatId === 'physical' && cur.has('physical') && activeLoan) {
      toast('Registre a devolução antes de remover a posse física.', 'err');
      return;
    }
    if (cur.has(formatId)) cur.delete(formatId);
    else cur.add(formatId);
    const next = OWNED_FORMATS.map(([f]) => f).filter((f) => cur.has(f));
    const reqSeq = ++ownedSeqRef.current;
    ownedRef.current = next;
    setOwnedLocal(next);
    const res = await queueShelfUpdate({ ...book, owned_formats: prevOwned }, { owned_formats: next });
    if (res.status === 'queued') {
      toast('Posse salva na fila de sincronização.');
    } else if (res.status === 'error' || res.status === 'conflict') {
      if (!res.item && ownedSeqRef.current === reqSeq) {
        ownedRef.current = prevOwned;
        setOwnedLocal(prevOwned);
      }
      toast(res.error?.message || 'Não foi possível atualizar a posse.', 'err');
    }
  };
  const markReturned = async () => {
    if (!activeLoan || returningLoan) return;
    setReturningLoan(true);
    const today = localDate();
    const ok = await act(
      () => api(`/loans/${activeLoan.id}/return`, { method: 'POST', body: today >= activeLoan.lent_on ? { returned_on: today } : {} }),
      'Devolução registrada.',
    );
    setReturningLoan(false);
    if (ok) refreshLoanCaches(book.id);
  };
  const removeFavorite = () => act(() => api(`/favorites/${favoriteSlot}`, { method: 'PUT', body: { book_id: null } }), 'Saiu dos 4 favoritos.');

  const pct = book.pages && book.current_page ? Math.min(100, Math.round((book.current_page / book.pages) * 100)) : 0;
  const ownedSet = new Set(ownedLocal);

  return html`<main class="page flush-top" style=${{ '--tone': tone }}>
    <div class="book-hero">
      <${BookNav} onEdit=${() => setSheet('edit')} />
      <div class="book-head">
        <div class="book-cover"><${Cover} book=${book} size="L" /></div>
        <div class="book-summary">
          <h1 class="book-title">${book.title}</h1>
          ${book.subtitle && html`<p class="book-sub">${book.subtitle}</p>`}
          ${book.original_title && html`<p class="book-sub">${book.original_title}</p>`}
          <p class="book-author">${authorLine(book)}</p>
          <p class="book-meta">
            ${[book.year, book.pages ? `${num(book.pages)} páginas` : null, book.isbn ? `ISBN ${book.isbn}` : null].filter(Boolean).join(' · ')}
            ${!book.pages && html`${book.year || book.isbn ? ' · ' : ''}<button type="button" class="meta-alert-btn" onClick=${() => setSheet('edit')}><${Icon.alert} /> sem páginas</button>`}
          </p>
          ${book.rating && html`<div class="my-rating"><${Stars} value=${book.rating} size=${20} /><span class="muted" style="font-size:14px">${ratingText(book.rating)}, sua nota</span></div>`}

          <div class="book-actions">
            <div class="action-row">
              <button class="btn primary" onClick=${() => setSheet('log')}>${logs.length ? 'Registrar releitura' : 'Registrar leitura'}</button>
              <button class="ear-btn" onClick=${() => setSheet('add')} aria-label="Posse e coleção" title="Posse e coleção"><${Icon.collection} /></button>
              <button class="ear-btn" onClick=${() => setSheet('list')} aria-label="Adicionar à lista" title="Adicionar à lista"><${Icon.list} /></button>
            </div>
            <div class="status-row" role="group" aria-label="Status">
              ${STATUS_BUTTONS.map(([id, label, I]) => html`<button key=${id} class=${`status-btn ${book.status === id ? 'on' : ''}`} aria-pressed=${book.status === id} onClick=${() => setStatus(id)}><${I} />${label}</button>`)}
            </div>
            <div class="book-owned">
              <div class="book-owned-head">
                <span>Posse</span>
                <small>${ownedSet.size ? `${ownedSet.size === 1 ? '1 formato' : `${ownedSet.size} formatos`}${activeLoan ? ' · emprestado' : ''}` : 'Ainda não tenho'}</small>
              </div>
              <div class="genre-picker" role="group" aria-label="Formatos que você possui">
                ${OWNED_FORMATS.map(([id, label]) => {
                  const on = ownedSet.has(id);
                  const locked = id === 'physical' && !!activeLoan;
                  return html`<button key=${id} type="button" class=${`chip ${on ? 'on' : ''}`} aria-pressed=${on}
                    aria-disabled=${locked ? 'true' : undefined}
                    aria-describedby=${locked ? 'book-loan-status' : undefined}
                    title=${locked ? 'Registre a devolução antes de remover a posse física' : undefined}
                    onClick=${() => toggleOwned(id)}>${label}</button>`;
                })}
              </div>
              ${activeLoan
                ? html`<div class="book-loan-box" id="book-loan-status">
                    <div class="book-loan-copy">
                      <span class="book-loan-line"><${Icon.loan} /> <span>Emprestado para <strong>${activeLoan.borrower}</strong></span></span>
                      <small>desde ${formatDate(activeLoan.lent_on)}</small>
                      ${activeLoan.notes && html`<p class="book-loan-note">${activeLoan.notes}</p>`}
                    </div>
                    <div class="book-loan-actions">
                      <button type="button" class="btn small primary" disabled=${returningLoan} onClick=${markReturned}>${returningLoan ? 'Salvando…' : 'Marcar devolvido'}</button>
                      <button type="button" class="link-btn" onClick=${() => setEditLoan(activeLoan)}>Editar</button>
                    </div>
                  </div>`
                : ownedSet.has('physical') && html`<div class="book-loan-bar">
                    <button type="button" class="book-loan-trigger" onClick=${() => setSheet('loan')}><${Icon.loan} /> Emprestar exemplar</button>
                  </div>`}
            </div>
            <${SeriesBanner} book=${book} savedCollections=${collections} onAddCollection=${() => setSheet('add-collection')} />
            ${book.status === 'reading' && html`<div>
              <div class="progress"><i style=${{ width: `${pct}%` }}></i></div>
              <div class="progress-row">
                <span>${book.current_page ? `pág. ${num(book.current_page)}${book.pages ? ` de ${num(book.pages)} · ${pct}%` : ''}` : 'Ainda no começo'}</span>
                <button class="btn small" onClick=${() => setSheet('progress')}>Atualizar página</button>
              </div>
              <${ReadingEstimate} estimate=${book.reading_estimate} />
            </div>`}
            ${data.reading_timer && (book.status === 'reading' || session?.book_id === book.id) && html`<${TimerControl} book=${book} onFinish=${() => setSheet('log')} />`}
            <${ReadingTime} time=${data.reading_time} />
          </div>
        </div>
      </div>
    </div>

    <div class="book-columns">
      <div style="min-width:0">
        ${book.status === 'reading' && progress?.length > 0 && html`<details class="section progress-history">
          <summary>Histórico de progresso</summary>
          <ul>
            ${progress.map((entry) => html`<li key=${entry.id}>
              <time datetime=${entry.on_day}>${formatDate(entry.on_day)}</time>
              <span>Página ${num(entry.page)}${entry.duration_seconds ? ` · ${durationText(entry.duration_seconds)}` : ''}${entry.pending ? ' · aguardando sincronização' : ''}</span>
            </li>`)}
          </ul>
        </details>`}
        ${pastLoans.length > 0 && html`<details class="section progress-history loan-history">
          <summary>Histórico de empréstimos (${num(pastLoans.length)})</summary>
          <ul>
            ${pastLoans.map((ln) => html`<li key=${ln.id}>
              <div class="loan-history-main">
                <strong>${ln.borrower}</strong>
                ${ln.notes && html`<span class="loan-history-note">${ln.notes}</span>`}
              </div>
              <div class="loan-history-meta">
                <span>${formatDate(ln.lent_on)} a ${formatDate(ln.returned_on)}</span>
                <button type="button" class="link-btn" onClick=${() => setEditLoan(ln)}>Editar</button>
              </div>
            </li>`)}
          </ul>
        </details>`}
        <${About} book=${book} />

        ${logs.length > 0 && html`<section class="section">
          <h2 class="section-title">Seu diário</h2>
          ${logs.map((log) => html`<article key=${log.id} class=${`entry ${log.pending ? 'pending' : ''}`}>
            <div class="entry-top">
              <span>${log.reread ? 'Releu' : 'Leu'} em ${formatDate(log.finished_on)}${log.format ? ` · ${FORMAT_LABEL[log.format]}` : ''}${log.pending ? ' · aguardando sincronização' : ''}</span>
              <span style="display:flex;align-items:center;gap:6px">
                <${Stars} value=${log.rating} />
                ${!log.pending && html`<button class="link-btn" onClick=${() => setEditLog(log)}>Editar</button>`}
              </span>
            </div>
            <${Review} log=${log} />
          </article>`)}
        </section>`}

        <section class="section">
          <div class="section-head">
            <h2 class="section-title">Trechos</h2>
            <button class="section-link" onClick=${() => setSheet('quote')}>+ Guardar trecho</button>
          </div>
          ${quotes.length === 0 && html`<p class="muted" style="font-size:14px">Aquela frase que você sublinhou mora aqui.</p>`}
          ${quotes.map((q) => html`<div key=${q.id} class=${`quote-item ${q.pending ? 'pending' : ''}`}>
            <blockquote>${q.text}</blockquote>
            <div class="quote-foot">
              <span>${[q.page ? `p. ${q.page}` : null, q.pending ? 'aguardando sincronização' : null].filter(Boolean).join(' · ')}</span>
              ${!q.pending && html`<${QuoteActions} book=${book} quote=${q} />`}
            </div>
          </div>`)}
        </section>
      </div>

      <aside style="min-width:0">
        ${community && html`<div class="section"><${Community} data=${community} /></div>`}
        <div class="section" style="display:grid;gap:8px">
          ${favoriteSlot
            ? html`<button class="btn" onClick=${removeFavorite}>Tirar dos 4 favoritos</button>`
            : html`<button class="btn" onClick=${() => setSheet('favorite')}>Adicionar aos 4 favoritos</button>`}
          ${lists.length > 0 && html`<p class="muted" style="font-size:13px;text-align:center">Nas listas: ${lists.map((l, i) => html`${i ? ', ' : ''}<a href=${`/listas/${l.id}`} style="text-decoration:underline">${l.title}</a>`)}</p>`}
        </div>
      </aside>
    </div>

    <${Related} id=${book.id} />

    ${sheet === 'log' && html`<${LogSheet} book=${book} logs=${logs} onClose=${() => setSheet(null)} />`}
    ${editLog && html`<${LogSheet} book=${book} log=${editLog} logs=${logs} onClose=${() => setEditLog(null)} />`}
    ${sheet === 'loan' && html`<${LoanSheet} book=${book} onClose=${() => setSheet(null)} />`}
    ${editLoan && html`<${LoanSheet} book=${book} loan=${editLoan} onClose=${() => setEditLoan(null)} />`}
    ${sheet === 'progress' && html`<${ProgressSheet} book=${book} onClose=${() => setSheet(null)} onFinish=${() => setSheet('log')} />`}
    ${sheet === 'quote' && html`<${QuoteSheet} book=${book} onClose=${() => setSheet(null)} />`}
    ${sheet === 'list' && html`<${ListPickerSheet} book=${book} memberOf=${lists} onClose=${() => setSheet(null)} />`}
    ${sheet === 'edit' && html`<${EditSheet} book=${book} onClose=${() => setSheet(null)} />`}
    ${sheet === 'favorite' && html`<${FavoritePicker} book=${book} onClose=${() => setSheet(null)} />`}
    ${(sheet === 'add' || sheet === 'add-collection') && html`<${AddBookSheet} book=${book} initialMode=${sheet === 'add-collection' ? 'collection' : 'book'} onClose=${() => setSheet(null)} />`}
  </main>`;
}

