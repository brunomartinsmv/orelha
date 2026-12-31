import { html, useEffect, useRef, useState } from '/vendor/htm-preact.js';
import { act, api, authorLine, COMIC_FORMAT_LABEL, COMIC_FORMATS, COMIC_OWNED_FORMATS, formatDate, goBack, invalidate, localDate, navigate, num, OWNED_FORMATS, plural, progressMetrics, queueShelfUpdate, ratingText, refreshLoanCaches, toast, useBookTone, useFetch, usePageTitle } from '../lib.js';
import { durationText } from '../timer.js';
import { Cover, ErrorBox, Icon, Rail, ReadingEstimate, Sheet, StarInput, Stars } from '../ui.js';
import { AddBookSheet, ListPickerSheet, LoanSheet, LogSheet, ProgressSheet, QuoteActions, QuoteSheet, GenrePicker, ReadingTime, TimerControl, rateExistingLog, useReadingSession } from '../sheets.js';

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
  const isComic = book.media_type === 'comic';
  const characters = isComic ? (book.characters || []) : [];
  if (!book.description && !tags.length && !characters.length && !(isComic && book.collects)) return null;
  const isLong = (book.description || '').length > 340;
  return html`<section class="section">
    <h2 class="section-title" style="margin-bottom:8px">${isComic ? 'Sobre o quadrinho' : 'Sobre o livro'}</h2>
    ${isComic && book.collects && html`<p class="comic-collects"><strong>Reúne:</strong> ${book.collects}</p>`}
    ${book.description && html`<p class=${`prose ${isLong && !open ? 'clamped' : ''}`}>${book.description}</p>`}
    ${isLong && html`<button class="more-btn" onClick=${() => setOpen(!open)}>${open ? 'Mostrar menos' : 'Continuar lendo'}</button>`}
    ${characters.length > 0 && html`<div class="comic-chars">
      <small class="muted">Personagens e equipes</small>
      <div class="tags">${characters.map((c) => html`<a key=${c} class="tag tag-link" href=${`/quadrinhos?aba=estante&personagem=${encodeURIComponent(c)}`}>${c}</a>`)}</div>
    </div>`}
    ${tags.length > 0 && html`<div class="tags">${tags.slice(0, 8).map((s) => html`<span key=${s} class="tag">${s}</span>`)}</div>`}
  </section>`;
}

function EditSheet({ book, comicMode = false, onClose }) {
  const { data: allGenres } = useFetch('/genres');
  const initialForm = {
    media_type: book.media_type || 'book',
    title: book.title,
    authors: book.authors.join(', '),
    pages: book.pages ?? '',
    year: book.year ?? '',
    isbn: book.isbn ?? '',
    description: book.description ?? '',
    comic_format: book.comic_format || 'tpb',
    publisher: book.publisher ?? '',
    writer: (book.credits?.writer || []).join(', '),
    artist: (book.credits?.artist || []).join(', '),
    colorist: (book.credits?.colorist || []).join(', '),
    series_name: book.series_name ?? '',
    series_year: book.series_year ?? '',
    issue_number: book.issue_number ?? '',
    issues_count: book.issues_count ?? '',
    collects: book.collects ?? '',
    characters: (book.characters || []).join(', '),
    universe: book.universe ?? '',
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
  const isComic = form.media_type === 'comic';
  const showTypeSwitch = comicMode || book.media_type === 'comic';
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
    if (form.media_type !== initialForm.media_type) body.media_type = form.media_type;
    if (isComic) {
      for (const k of ['comic_format', 'publisher', 'series_name', 'series_year', 'issue_number', 'issues_count', 'collects', 'universe']) {
        if (String(form[k]) !== String(initialForm[k]) || form.media_type !== initialForm.media_type) {
          body[k] = form[k] === '' ? null : form[k];
        }
      }
      if (form.characters !== initialForm.characters) body.characters = form.characters;
      if (form.writer !== initialForm.writer || form.artist !== initialForm.artist || form.colorist !== initialForm.colorist) {
        const nextCredits = {};
        if (form.writer.trim()) nextCredits.writer = form.writer;
        if (form.artist.trim()) nextCredits.artist = form.artist;
        if (form.colorist.trim()) nextCredits.colorist = form.colorist;
        body.credits = Object.keys(nextCredits).length ? nextCredits : null;
      }
    }
    const genresChanged = genres.length !== initialGenres.length || genres.some((g) => !initialGenres.includes(g));
    const otherChanged = otherSubjects !== initialOther;
    if (genresChanged || otherChanged) {
      body.subjects = rebuildSubjects(book, { genres, initialGenres, allGenres, otherSubjects, otherChanged });
    }
    if (!Object.keys(body).length) { onClose(); return; }
    setSaving(true);
    const ok = await act(() => api(`/books/${encodeURIComponent(book.id)}`, { method: 'PATCH', body }), isComic ? 'Quadrinho atualizado.' : 'Livro atualizado.');
    setSaving(false);
    if (ok) onClose();
  };
  const destroy = async () => {
    if (saving || uploading || !confirm(`Apagar "${book.title}"? Diário, trechos e tudo o que você registrou nele somem junto.`)) return;
    setSaving(true);
    const ok = await act(() => api(`/books/${encodeURIComponent(book.id)}`, { method: 'DELETE' }), isComic ? 'Quadrinho apagado.' : 'Livro apagado.');
    setSaving(false);
    if (ok) navigate(isComic ? '/quadrinhos' : '/estante', { replace: true });
  };
  return html`<${Sheet} title=${isComic ? 'Ajustar quadrinho' : 'Ajustar livro'} onClose=${onClose}>
    <button type="button" class="btn block" disabled=${uploading || saving} onClick=${() => fileRef.current.click()}><${Icon.camera} /> ${uploading ? 'Enviando foto…' : 'Usar foto da minha edição'}</button>
    <input ref=${fileRef} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange=${upload} />
    <form onSubmit=${save}>
      ${showTypeSwitch && html`<div class="field">
        <span class="field-label">Tipo na estante</span>
        <div class="seg" role="group" aria-label="Tipo de obra">
          <button type="button" class=${!isComic ? 'on' : ''} aria-pressed=${!isComic} onClick=${() => setForm({ ...form, media_type: 'book' })}>Livro</button>
          <button type="button" class=${isComic ? 'on' : ''} aria-pressed=${isComic} onClick=${() => setForm({ ...form, media_type: 'comic' })}>Quadrinho</button>
        </div>
      </div>`}
      <label class="field"><span>Título</span><input class="input" required value=${form.title} onInput=${set('title')} /></label>
      <label class="field"><span>Autoria (separe por vírgula)</span><input class="input" value=${form.authors} onInput=${set('authors')} /></label>
      ${isComic && html`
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
          <label class="field"><span>Roteiro</span><input class="input" value=${form.writer} onInput=${set('writer')} /></label>
          <label class="field"><span>Arte</span><input class="input" value=${form.artist} onInput=${set('artist')} /></label>
        </div>
        <label class="field"><span>Cores (opcional)</span><input class="input" value=${form.colorist} onInput=${set('colorist')} /></label>
        <div style="display:grid;grid-template-columns:2fr 1fr;gap:10px">
          <label class="field"><span>Série</span><input class="input" value=${form.series_name} onInput=${set('series_name')} /></label>
          <label class="field"><span>Ano da série</span><input class="input" type="number" inputmode="numeric" min="1900" max=${new Date().getFullYear() + 5} value=${form.series_year} onInput=${set('series_year')} /></label>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          <label class="field"><span>Edição / Faixa</span><input class="input" value=${form.issue_number} onInput=${set('issue_number')} /></label>
          <label class="field"><span>Total de edições</span><input class="input" type="number" inputmode="numeric" min="1" value=${form.issues_count} onInput=${set('issues_count')} /></label>
        </div>
        <label class="field"><span>Edições reunidas</span><input class="input" placeholder="Ex.: S.H.I.E.L.D. (2010) #1-6" value=${form.collects} onInput=${set('collects')} /></label>
        <label class="field"><span>Personagens ou equipes (vírgula)</span><input class="input" value=${form.characters} onInput=${set('characters')} /></label>
        <label class="field"><span>Universo / Selo</span><input class="input" value=${form.universe} onInput=${set('universe')} /></label>
      `}
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <label class="field"><span>Páginas</span><input class="input" type="number" inputmode="numeric" min="1" value=${form.pages} onInput=${set('pages')} /></label>
        <label class="field"><span>Ano</span><input class="input" type="number" inputmode="numeric" min="1" max=${new Date().getFullYear() + 5} value=${form.year} onInput=${set('year')} /></label>
      </div>
      <label class="field"><span>ISBN</span><input class="input" placeholder="10 ou 13 dígitos" value=${form.isbn} onInput=${set('isbn')} /></label>
      <label class="field"><span>Sinopse</span><textarea class="input" rows="4" value=${form.description} onInput=${set('description')}></textarea></label>
      <${GenrePicker} genres=${allGenres} selected=${genres} onToggle=${toggleGenre} other=${otherSubjects} onOther=${setOtherSubjects} />
      <div class="sticky-save">
        <button class="btn primary block" disabled=${saving}>${saving ? 'Salvando…' : 'Salvar'}</button>
      </div>
    </form>
    ${book.source === 'manual' && html`<button type="button" class="btn block danger sheet-delete" disabled=${saving || uploading} onClick=${destroy}><${Icon.trash} /> Apagar da biblioteca</button>`}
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
  const { book, community, logs, loans = [], progress, quotes, lists, collections = [], guides = [], comic_mode: comicMode = false, favorite_slot: favoriteSlot } = data;
  const isComic = book.media_type === 'comic';
  const ownedChoices = isComic ? COMIC_OWNED_FORMATS : OWNED_FORMATS;
  const tone = useBookTone(book);
  const session = useReadingSession();
  const [editLog, setEditLog] = useState(null);
  const [editLoan, setEditLoan] = useState(null);
  const [savingStatus, setSavingStatus] = useState(false);
  const [savingRating, setSavingRating] = useState(false);
  const [savingIssue, setSavingIssue] = useState(false);
  const [returningLoan, setReturningLoan] = useState(false);
  const latestLog = logs[0] || null;
  const latestEditableLog = latestLog && !latestLog.pending ? latestLog : null;
  const hasPendingRead = book.status === 'read' && !latestEditableLog && !!latestLog?.pending;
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
    if (status === 'read') {
      if (book.status === 'read' && latestEditableLog) setEditLog(latestEditableLog);
      else if (hasPendingRead) toast('Aguarde a sincronização do registro para editar esta leitura.');
      else setSheet('log');
      return;
    }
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
    const next = ownedChoices.map(([f]) => f).filter((f) => cur.has(f));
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

  const stepIssue = async (delta) => {
    if (savingIssue || !book.issues_count) return;
    const nextIssue = Math.max(0, Math.min(book.issues_count, (book.current_issue || 0) + delta));
    if (nextIssue === (book.current_issue || 0)) return;
    setSavingIssue(true);
    await act(() => api(`/books/${encodeURIComponent(book.id)}`, { method: 'PATCH', body: { current_issue: nextIssue } }));
    setSavingIssue(false);
    if (nextIssue >= book.issues_count) setSheet('log');
  };

  const quickRate = async (nextRating) => {
    if (!latestEditableLog || savingRating || nextRating === (latestEditableLog.rating ?? null)) return;
    setSavingRating(true);
    const res = await rateExistingLog(book, latestEditableLog, logs, nextRating);
    setSavingRating(false);
    if (res.status === 'synced') {
      toast(nextRating ? `Nota ${ratingText(nextRating)} salva.` : 'Nota removida.');
    } else if (res.status === 'queued') {
      toast('Nota salva na fila de sincronização.');
    } else {
      toast(res.error?.code === 'log_deleted'
        ? 'Este registro foi apagado em outro aparelho. Abra a fila para descartar a edição.'
        : (res.error?.message || 'Não foi possível salvar a nota.'), 'err');
    }
  };

  const pageProgress = progressMetrics(book.current_page, book.pages);
  const issueProgress = progressMetrics(book.current_issue, isComic && book.issues_count > 1 ? book.issues_count : 0);
  const ownedSet = new Set(ownedLocal);
  const showCommunity = community && (!isComic || (community.count || 0) >= 10);
  const credits = isComic ? book.credits : null;
  const hasCredits = !!(credits && (credits.writer?.length || credits.artist?.length || credits.colorist?.length));

  return html`<main class="page flush-top" style=${{ '--tone': tone }}>
    <div class="book-hero">
      <${BookNav} onEdit=${() => setSheet('edit')} />
      <div class="book-head">
        <div class="book-cover"><${Cover} book=${book} size="L" /></div>
        <div class="book-summary">
          ${isComic && html`<div class="comic-pills" style="margin-bottom:8px">
            <span class="comic-pill strong">${book.comic_format ? COMIC_FORMAT_LABEL[book.comic_format] : 'Quadrinho'}</span>
            ${book.publisher && html`<span class="comic-pill">${book.publisher}</span>`}
            ${book.universe && html`<span class="comic-pill">${book.universe}</span>`}
          </div>`}
          <h1 class="book-title">${book.title}</h1>
          ${book.subtitle && html`<p class="book-sub">${book.subtitle}</p>`}
          ${book.original_title && html`<p class="book-sub">${book.original_title}</p>`}
          ${hasCredits
            ? html`<p class="book-author comic-credits-line">
                ${[
                  credits.writer?.length ? `Roteiro: ${credits.writer.join(', ')}` : null,
                  credits.artist?.length ? `Arte: ${credits.artist.join(', ')}` : null,
                  credits.colorist?.length ? `Cores: ${credits.colorist.join(', ')}` : null,
                ].filter(Boolean).join(' · ')}
              </p>`
            : html`<p class="book-author">${authorLine(book)}</p>`}
          ${(() => {
            const metaParts = [
              isComic && book.series_name ? `${book.series_name}${book.series_year ? ` (${book.series_year})` : ''}${book.issue_number ? ` ${book.issue_number.startsWith('#') ? book.issue_number : `#${book.issue_number}`}` : ''}` : null,
              isComic && book.issues_count > 1 ? plural(book.issues_count, 'edição', 'edições') : null,
              book.year,
              book.pages ? `${num(book.pages)} páginas` : null,
              book.isbn ? `ISBN ${book.isbn}` : null,
            ].filter(Boolean);
            return html`<p class="book-meta">
              ${metaParts.join(' · ')}
              ${!book.pages && html`${metaParts.length ? ' · ' : ''}<button type="button" class="meta-alert-btn" onClick=${() => setSheet('edit')}><${Icon.alert} /> sem páginas</button>`}
            </p>`;
          })()}
          ${latestEditableLog
            ? html`<div class="my-rating">
                <${StarInput}
                  inline=${true}
                  value=${latestEditableLog.rating ?? null}
                  disabled=${savingRating}
                  emptyHint=${book.rating ? `Nota anterior: ${ratingText(book.rating)} · dar nota` : 'Toque para dar nota'}
                  onChange=${quickRate} />
              </div>`
            : book.rating && html`<div class="my-rating"><${Stars} value=${book.rating} size=${20} /><span class="muted" style="font-size:14px">${ratingText(book.rating)}, sua nota</span></div>`}

          <div class="book-actions">
            <div class="action-row">
              ${book.status === 'read' && latestEditableLog
                ? html`
                    <button class="btn primary" onClick=${() => setEditLog(latestEditableLog)}>${latestEditableLog.rating || latestEditableLog.review ? 'Editar leitura' : 'Avaliar leitura'}</button>
                    <button class="ear-btn" onClick=${() => setSheet('log')} aria-label="Registrar releitura" title="Registrar releitura"><${Icon.reread} /></button>
                  `
                : hasPendingRead
                  ? html`<button class="btn primary" disabled>Aguardando sincronização</button>`
                  : html`<button class="btn primary" onClick=${() => setSheet('log')}>${logs.length ? 'Registrar releitura' : 'Registrar leitura'}</button>`}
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
                ${ownedChoices.map(([id, label]) => {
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
            ${!isComic && html`<${SeriesBanner} book=${book} savedCollections=${collections} onAddCollection=${() => setSheet('add-collection')} />`}
            ${guides.length > 0 && html`<div class="book-series-block">
              ${guides.map((g) => html`<a key=${g.id} class="series-pill" href=${`/quadrinhos/guia/${g.id}`}>
                <${Icon.guide} />
                <span><strong>${g.title}</strong><small>Guia de leitura</small></span>
                <${Icon.chevron} />
              </a>`)}
            </div>`}
            ${isComic && book.status === 'reading' && book.issues_count > 1 && html`<div class="issue-stepper">
              <div class="progress" role="progressbar" aria-valuenow=${issueProgress.ariaValue} aria-valuetext=${issueProgress.label} aria-valuemin="0" aria-valuemax="100"><i class=${issueProgress.hasFill ? 'filled' : ''} style=${{ width: issueProgress.width }}></i></div>
              <div class="progress-row">
                <span>${book.current_issue ? `Edição ${num(book.current_issue)} de ${num(book.issues_count)} · ${issueProgress.label}` : `0 de ${num(book.issues_count)} edições`}</span>
                <div class="btn-row">
                  <button type="button" class="btn small" disabled=${savingIssue || !(book.current_issue > 0)} onClick=${() => stepIssue(-1)}>−1</button>
                  <button type="button" class="btn small primary" disabled=${savingIssue} onClick=${() => stepIssue(1)}>+1 edição</button>
                </div>
              </div>
            </div>`}
            ${book.status === 'reading' && (!isComic || !(book.issues_count > 1) || book.pages) && html`<div>
              ${pageProgress.known && html`<div class="progress" role="progressbar" aria-valuenow=${pageProgress.ariaValue} aria-valuetext=${pageProgress.label} aria-valuemin="0" aria-valuemax="100"><i class=${pageProgress.hasFill ? 'filled' : ''} style=${{ width: pageProgress.width }}></i></div>`}
              <div class="progress-row">
                <span>${book.current_page ? `pág. ${num(book.current_page)}${pageProgress.known ? ` de ${num(book.pages)} · ${pageProgress.label}` : ''}` : 'Ainda no começo'}</span>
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
          <div class="section-head">
            <h2 class="section-title">Seu diário</h2>
            <button class="section-link" onClick=${() => setSheet('log')}>+ Registrar releitura</button>
          </div>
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
        ${showCommunity && html`<div class="section"><${Community} data=${community} /></div>`}
        <div class="section" style="display:grid;gap:8px">
          ${!isComic && (favoriteSlot
            ? html`<button class="btn" onClick=${removeFavorite}>Tirar dos 4 favoritos</button>`
            : html`<button class="btn" onClick=${() => setSheet('favorite')}>Adicionar aos 4 favoritos</button>`)}
          ${lists.length > 0 && html`<p class="muted" style="font-size:13px;text-align:center">Nas listas: ${lists.map((l, i) => html`${i ? ', ' : ''}<a href=${`/listas/${l.id}`} style="text-decoration:underline">${l.title}</a>`)}</p>`}
        </div>
      </aside>
    </div>

    ${!isComic && html`<${Related} id=${book.id} />`}

    ${sheet === 'log' && html`<${LogSheet} book=${book} logs=${logs} onClose=${() => setSheet(null)} />`}
    ${editLog && html`<${LogSheet} book=${book} log=${editLog} logs=${logs} onClose=${() => setEditLog(null)} />`}
    ${sheet === 'loan' && html`<${LoanSheet} book=${book} onClose=${() => setSheet(null)} />`}
    ${editLoan && html`<${LoanSheet} book=${book} loan=${editLoan} onClose=${() => setEditLoan(null)} />`}
    ${sheet === 'progress' && html`<${ProgressSheet} book=${book} onClose=${() => setSheet(null)} onFinish=${() => setSheet('log')} />`}
    ${sheet === 'quote' && html`<${QuoteSheet} book=${book} onClose=${() => setSheet(null)} />`}
    ${sheet === 'list' && html`<${ListPickerSheet} book=${book} memberOf=${lists} onClose=${() => setSheet(null)} />`}
    ${sheet === 'edit' && html`<${EditSheet} book=${book} comicMode=${comicMode} onClose=${() => setSheet(null)} />`}
    ${sheet === 'favorite' && html`<${FavoritePicker} book=${book} onClose=${() => setSheet(null)} />`}
    ${(sheet === 'add' || sheet === 'add-collection') && html`<${AddBookSheet} book=${book} initialMode=${sheet === 'add-collection' ? 'collection' : 'book'} onClose=${() => setSheet(null)} />`}
  </main>`;
}

