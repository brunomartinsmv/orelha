// Folhas de ação compartilhadas: registrar leitura, página atual, trecho, lista, seletor de livro.
import { html, useEffect, useRef, useState } from '/vendor/htm-preact.js';
import {
  act,
  api,
  authorLine,
  COMIC_OWNED_FORMATS,
  discardSyncItem,
  formatDate,
  invalidate,
  localDate,
  num,
  OWNED_FORMATS,
  ownedSummary,
  plural,
  progressMetrics,
  queueCreateLog,
  queueDeleteLog,
  queueDeleteQuote,
  queueProgress,
  queueQuote,
  queueShelfUpdate,
  queueUpdateLog,
  queueUpdateQuote,
  ratingText,
  refreshLoanCaches,
  retrySyncItem,
  STATUS,
  syncNow,
  toast,
  useFetch,
  useSyncState,
} from './lib.js';
import { formatDailyPace, formatMinutesPerPage } from './forecast.js';
import { GO_TO, setSingleKeysEnabled, singleKeysEnabled } from './shortcuts.js';
import { clockText, createTimer, durationText, elapsedMs } from './timer.js';
import { Cover, ErrorBox, Icon, Sheet, StarInput, Toggle } from './ui.js';

const FORMATS = [['paper', 'Papel'], ['ebook', 'E-book'], ['audio', 'Áudio']];

function initialDateMode(value, today, yesterday, allowNone) {
  if (!value) return allowNone ? 'none' : 'other';
  if (value === today) return 'today';
  if (value === yesterday) return 'yesterday';
  return 'other';
}

function DateChoiceField({ label, groupLabel, inputLabel, value, onChange, today, yesterday, max, required = false, allowNone = false }) {
  const [mode, setMode] = useState(() => initialDateMode(value, today, yesterday, allowNone));
  const pick = (nextMode, nextValue) => {
    setMode(nextMode);
    onChange(nextValue);
  };
  return html`<div class="field">
    <span class="field-label">${label}</span>
    <div class="seg" role="group" aria-label=${groupLabel}>
      <button type="button" class=${mode === 'today' ? 'on' : ''} aria-pressed=${mode === 'today'} onClick=${() => pick('today', today)}>Hoje</button>
      <button type="button" class=${mode === 'yesterday' ? 'on' : ''} aria-pressed=${mode === 'yesterday'} onClick=${() => pick('yesterday', yesterday)}>Ontem</button>
      <button type="button" class=${mode === 'other' ? 'on' : ''} aria-pressed=${mode === 'other'} onClick=${() => pick('other', mode === 'other' ? value : (value && value !== today && value !== yesterday ? value : localDate(-2)))}>Outro dia</button>
      ${allowNone && html`<button type="button" class=${mode === 'none' ? 'on' : ''} aria-pressed=${mode === 'none'} onClick=${() => pick('none', null)}>Não sei</button>`}
    </div>
    ${mode === 'other' && html`<input class="input" style="margin-top:8px" type="date" required=${required} aria-label=${inputLabel} max=${max} value=${value || ''} onInput=${(e) => onChange(allowNone ? (e.target.value || null) : e.target.value)} />`}
  </div>`;
}

function suggestedLogFormat(book) {
  const owned = book?.owned_formats;
  if (!Array.isArray(owned) || owned.length !== 1) return null;
  if (owned[0] === 'physical') return 'paper';
  if (owned[0] === 'ebook' || owned[0] === 'pdf') return 'ebook';
  if (owned[0] === 'audio') return 'audio';
  return null;
}

export function buildUpdateLogMeta(log, logs, finishedOn = log?.finished_on ?? null) {
  if (!log || !Array.isArray(logs)) return {};
  const otherLogs = logs.filter((l) => l.id !== log.id);
  const otherRated = otherLogs.find((l) => l.rating != null) || null;
  const editedKey = finishedOn || log.created_at || '';
  const otherKey = otherRated ? (otherRated.finished_on || otherRated.created_at || '') : '';
  const isLatestRated = !otherRated || editedKey > otherKey || (editedKey === otherKey && Number(log.id) >= Number(otherRated.id));
  const wasLatestRated = logs.find((l) => l.rating != null)?.id === log.id;
  const otherLastFinished = otherLogs.reduce((max, l) => (l.finished_on && (!max || l.finished_on > max) ? l.finished_on : max), null);
  return { isLatestRated, wasLatestRated, fallbackRating: otherRated?.rating ?? null, otherLastFinished };
}

export async function rateExistingLog(book, log, logs, nextRating) {
  if (!log || log.pending) {
    return { status: 'error', error: { message: 'Aguarde a sincronização deste registro para dar nota.' } };
  }
  const payload = {
    rating: nextRating,
    finished_on: log.finished_on ?? null,
    started_on: log.started_on ?? null,
    review: log.review ?? '',
    spoilers: !!log.spoilers,
    reread: !!log.reread,
    format: log.format ?? null,
  };
  return queueUpdateLog(book, log, payload, buildUpdateLogMeta(log, logs, log.finished_on ?? null));
}

export function LogSheet({ book, log, logs = null, onClose, onSaved }) {
  const editing = !!log;
  const [rating, setRating] = useState(log?.rating ?? null);
  const [finished, setFinished] = useState(editing ? log.finished_on : localDate());
  const [started, setStarted] = useState(log?.started_on ?? book.started_on ?? null);
  const [review, setReview] = useState(log?.review ?? '');
  const [spoilers, setSpoilers] = useState(!!log?.spoilers);
  const [reread, setReread] = useState(
    log ? !!log.reread : (Array.isArray(logs) ? logs.length > 0 : (book.status === 'read' || book.last_finished != null)),
  );
  const [format, setFormat] = useState(editing ? (log?.format ?? null) : suggestedLogFormat(book));
  const [saving, setSaving] = useState(false);

  const today = localDate();
  const yesterday = localDate(-1);

  const save = async (e) => {
    e.preventDefault();
    if (saving) return;
    if (started && finished && started > finished) {
      toast('O início não pode ser depois do fim.', 'err');
      return;
    }
    setSaving(true);
    const body = { rating, finished_on: finished, started_on: started, review, spoilers, reread, format };
    const updateMeta = editing ? buildUpdateLogMeta(log, logs, finished) : {};
    const hadLog = Array.isArray(logs) ? logs.length > 0 : (book.status === 'read' || book.last_finished != null);
    const res = editing
      ? await queueUpdateLog(book, log, body, updateMeta)
      : await queueCreateLog(book, body, { hadLog });
    setSaving(false);
    if (res.status === 'synced') {
      toast(editing ? 'Registro atualizado.' : 'Está no seu diário.');
      onClose();
      onSaved?.();
    } else if (res.status === 'queued') {
      toast(editing ? 'Alteração salva na fila de sincronização.' : 'Leitura salva na fila de sincronização.');
      onClose();
      onSaved?.();
    } else {
      toast(res.error?.code === 'log_deleted'
        ? 'Este registro foi apagado em outro aparelho. Abra a fila para descartar a edição.'
        : (res.error?.message || (editing ? 'Não foi possível atualizar o registro.' : 'Não foi possível registrar a leitura.')), 'err');
      if (res.status === 'conflict' || res.error?.code === 'log_deleted') onClose();
    }
  };

  const remove = async () => {
    if (saving || !confirm('Apagar este registro do diário?')) return;
    setSaving(true);
    let deleteMeta = { remainingLogs: null };
    if (Array.isArray(logs)) {
      const otherLogs = logs.filter((l) => l.id !== log.id);
      const otherRated = otherLogs.find((l) => l.rating != null) || null;
      const otherLastFinished = otherLogs.reduce(
        (max, l) => (l.finished_on && (!max || l.finished_on > max) ? l.finished_on : max),
        null,
      );
      deleteMeta = {
        remainingLogs: otherLogs.length,
        fallbackRating: otherRated?.rating ?? null,
        otherLastFinished,
      };
    }
    const res = await queueDeleteLog(book, log, deleteMeta);
    setSaving(false);
    if (res.status === 'synced') {
      toast('Registro apagado.');
      onClose();
    } else if (res.status === 'queued') {
      toast('Exclusão salva na fila de sincronização.');
      onClose();
    } else {
      toast(res.error?.message || 'Não foi possível apagar o registro.', 'err');
    }
  };

  return html`<${Sheet} title=${editing ? 'Editar registro' : 'Registrar leitura'} onClose=${onClose}>
    <form onSubmit=${save}>
      <div class="sheet-log-book">
        <${Cover} book=${book} />
        <div><div class="t">${book.title}</div><div class="muted" style="font-size:14px">${authorLine(book)}</div></div>
      </div>
      <div class="sheet-rate"><${StarInput} value=${rating} onChange=${setRating} /></div>

      <${DateChoiceField}
        label="Terminei"
        groupLabel="Quando terminou"
        inputLabel="Data em que terminou"
        value=${finished}
        onChange=${setFinished}
        today=${today}
        yesterday=${yesterday}
        max=${today}
        allowNone=${true} />

      <label class="field">
        <span>O que ficou? (opcional)</span>
        <textarea class="input" rows="4" placeholder="Escreva como quem conversa com um amigo." value=${review} onInput=${(e) => setReview(e.target.value)}></textarea>
      </label>

      <div style="margin-top:8px">
        <${Toggle} label="É uma releitura" checked=${reread} onChange=${setReread} />
        ${review.trim() && html`<${Toggle} label="Tem spoiler" checked=${spoilers} onChange=${setSpoilers} />`}
      </div>

      <div class="field">
        <span class="field-label">Formato</span>
        <div class="seg" role="group" aria-label="Formato de leitura">
          ${FORMATS.map(([id, label]) => html`<button key=${id} type="button" class=${format === id ? 'on' : ''} aria-pressed=${format === id} onClick=${() => setFormat(format === id ? null : id)}>${label}</button>`)}
        </div>
      </div>

      <label class="field">
        <span>Comecei em (opcional)</span>
        <input class="input" type="date" max=${finished || today} value=${started || ''} onInput=${(e) => setStarted(e.target.value || null)} />
      </label>

      ${editing && html`<button type="button" class="btn danger block" style="margin-top:18px" disabled=${saving} onClick=${remove}><${Icon.trash} /> Apagar registro</button>`}
      <div class="sticky-save">
        <button class="btn primary block" disabled=${saving}>${saving ? 'Salvando…' : editing ? 'Salvar alterações' : 'Salvar no diário'}</button>
      </div>
    </form>
  <//>`;
}

export function ProgressSheet({ book, onClose, onFinish }) {
  const [page, setPage] = useState(book.current_page ?? '');
  const [totalPages, setTotalPages] = useState('');
  const [saving, setSaving] = useState(false);
  const needsTotal = !book.pages;
  const hasPage = page !== '';
  const hasNewTotal = needsTotal && totalPages !== '';
  const parsedTotal = hasNewTotal ? Number(totalPages) : null;
  const effectivePages = book.pages || (Number.isInteger(parsedTotal) && parsedTotal > 0 ? parsedTotal : null);
  const progress = progressMetrics(hasPage ? Number(page) : 0, effectivePages);

  const save = async (e) => {
    e.preventDefault();
    if ((!hasPage && !hasNewTotal) || saving) return;
    let numTotal = book.pages || null;
    if (hasNewTotal) {
      if (!Number.isInteger(parsedTotal) || parsedTotal < 1) {
        toast('Total de páginas inválido.', 'err');
        return;
      }
      numTotal = parsedTotal;
    }
    let numPage = null;
    if (hasPage) {
      numPage = Number(page);
      if (!Number.isInteger(numPage) || numPage < 0) {
        toast('Página inválida.', 'err');
        return;
      }
      if (numTotal && numPage > numTotal) {
        if (!hasNewTotal && onFinish) { onClose(); onFinish(); return; }
        toast(hasNewTotal ? 'A página atual não pode passar do total de páginas.' : `Este livro tem ${num(numTotal)} páginas.`, 'err');
        return;
      }
      if (!hasNewTotal && numTotal && numPage === numTotal && onFinish) {
        onClose();
        onFinish();
        return;
      }
    }
    setSaving(true);
    let targetBook = book;
    if (hasNewTotal) {
      try {
        await api(`/books/${encodeURIComponent(book.id)}`, { method: 'PATCH', body: { pages: numTotal } });
        invalidate();
        targetBook = { ...book, pages: numTotal };
      } catch (err) {
        setSaving(false);
        toast(err.message || 'Não foi possível salvar o total de páginas.', 'err');
        return;
      }
    }
    if (!hasPage || (hasNewTotal && numPage === book.current_page)) {
      setSaving(false);
      if (hasPage && numTotal && numPage >= numTotal && onFinish) {
        onClose();
        onFinish();
        return;
      }
      toast('Total de páginas salvo.');
      onClose();
      return;
    }
    if (numTotal && numPage >= numTotal && onFinish) {
      setSaving(false);
      onClose();
      onFinish();
      return;
    }
    const res = await queueProgress(targetBook, { page: numPage, on_day: localDate() });
    setSaving(false);
    if (res.status === 'synced') {
      toast('Página atualizada.');
      onClose();
    } else if (res.status === 'queued') {
      toast('Página salva na fila de sincronização.');
      onClose();
    } else {
      toast(res.error?.message || 'Não foi possível atualizar a página.', 'err');
      if (res.status === 'conflict') onClose();
    }
  };

  return html`<${Sheet} title="Em que página você está?" onClose=${onClose}>
    <form onSubmit=${save}>
      <p class="muted" style="font-size:14px">${book.title}${effectivePages ? ` · ${num(effectivePages)} páginas` : ''}</p>
      ${needsTotal
        ? html`<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <label class="field"><span>Página atual</span>
              <input class="input" type="number" inputmode="numeric" min="0" max=${effectivePages || undefined} autofocus value=${page} onInput=${(e) => setPage(e.target.value)} />
            </label>
            <label class="field"><span>Total de páginas</span>
              <input class="input" type="number" inputmode="numeric" min="1" placeholder="Opcional" value=${totalPages} onInput=${(e) => setTotalPages(e.target.value)} />
            </label>
          </div>`
        : html`<label class="field"><span>Página atual</span>
            <input class="input" type="number" inputmode="numeric" min="0" max=${book.pages || undefined} autofocus value=${page} onInput=${(e) => setPage(e.target.value)} />
          </label>`}
      ${effectivePages
        ? html`<div class="progress" role="progressbar" aria-valuenow=${progress.ariaValue} aria-valuetext=${progress.label} aria-valuemin="0" aria-valuemax="100"><i class=${progress.hasFill ? 'filled' : ''} style=${{ width: progress.width }}></i></div>
          <p class="muted" style="font-size:13px">${progress.label} do livro</p>`
        : html`<p class="muted" style="font-size:13px;margin-top:8px">Informe o total de páginas para acompanhar a barra e o percentual.</p>`}
      <button class="btn primary block" style="margin-top:16px" disabled=${saving || (!hasPage && !hasNewTotal)}>Salvar</button>
      ${onFinish && html`<button type="button" class="btn block" style="margin-top:8px" onClick=${() => { onClose(); onFinish(); }}><${Icon.check} /> Terminei este livro</button>`}
    </form>
  <//>`;
}

const readingTimer = createTimer();

export function useReadingSession() {
  const [session, setSession] = useState(readingTimer.get);
  useEffect(() => readingTimer.subscribe(setSession), []);
  return session;
}

export const discardReadingSession = () => readingTimer.clear();

// Encerra a sessão: a página e a duração vão juntas, pela mesma fila offline do progresso.
function SessionSheet({ book, session, onClose, onFinish }) {
  const seconds = Math.max(1, Math.round(elapsedMs(session) / 1000));
  const initialMinutes = String(Math.max(1, Math.round(seconds / 60)));
  const [page, setPage] = useState(book.current_page ?? '');
  const [minutes, setMinutes] = useState(initialMinutes);
  const [saving, setSaving] = useState(false);

  const save = async (numPage) => {
    if (saving) return;
    const numMinutes = Number(minutes);
    if (!Number.isInteger(numPage) || numPage < 0) { toast('Página inválida.', 'err'); return; }
    if (book.pages && numPage > book.pages) { toast(`Este livro tem ${book.pages} páginas.`, 'err'); return; }
    if (!Number.isInteger(numMinutes) || numMinutes < 1 || numMinutes > 1440) { toast('Informe de 1 a 1440 minutos.', 'err'); return; }
    setSaving(true);
    const res = await queueProgress(book, {
      page: numPage,
      on_day: localDate(),
      start_page: session.start_page,
      duration_seconds: minutes === initialMinutes ? Math.min(seconds, 86_400) : numMinutes * 60,
    });
    setSaving(false);
    if (res.status === 'error') { toast(res.error?.message || 'Não foi possível salvar a sessão.', 'err'); return; }
    // Em conflito, a sessão também já está na fila, à espera de uma decisão.
    readingTimer.clear();
    onClose();
    if (res.status === 'conflict') {
      toast(res.error?.message || 'A sessão ficou na fila com um conflito.', 'err');
      return;
    }
    toast(res.status === 'queued' ? 'Sessão salva na fila de sincronização.' : 'Sessão de leitura salva.');
    if (book.pages && numPage === book.pages && book.status !== 'read') onFinish();
  };
  const discard = () => {
    if (!confirm('Descartar esta sessão? O tempo não será salvo.')) return;
    readingTimer.clear();
    onClose();
  };

  return html`<${Sheet} title="Encerrar sessão" onClose=${onClose}>
    <form onSubmit=${(e) => { e.preventDefault(); if (page !== '') save(Number(page)); }}>
      <p class="muted" style="font-size:14px">${book.title}, a partir da página ${num(session.start_page)}</p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <label class="field"><span>Parou na página</span>
          <input class="input" type="number" inputmode="numeric" min="0" max=${book.pages || undefined} autofocus value=${page} onInput=${(e) => setPage(e.target.value)} />
        </label>
        <label class="field"><span>Minutos lidos</span>
          <input class="input" type="number" inputmode="numeric" min="1" max="1440" value=${minutes} onInput=${(e) => setMinutes(e.target.value)} />
        </label>
      </div>
      <button class="btn primary block" style="margin-top:16px" disabled=${saving || page === ''}>${saving ? 'Salvando…' : 'Salvar sessão'}</button>
      ${book.pages && html`<button type="button" class="btn block" style="margin-top:8px" disabled=${saving} onClick=${() => save(book.pages)}><${Icon.check} /> Terminei este livro</button>`}
      <button type="button" class="link-btn" style="display:block;margin:10px auto 0" onClick=${discard}>Descartar sessão</button>
    </form>
  <//>`;
}

export function TimerControl({ book, onFinish }) {
  const session = useReadingSession();
  const [ending, setEnding] = useState(false);
  const [, tick] = useState(0);
  const mine = session?.book_id === book.id;
  const running = mine && !!session.running_since;
  useEffect(() => {
    if (!running) return undefined;
    const interval = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(interval);
  }, [running]);

  if (session && !mine) {
    return html`<p class="timer-row timer-other">Sessão aberta em <a href=${`/livro/${encodeURIComponent(session.book_id)}`}>${session.title}</a></p>`;
  }
  if (!session) {
    return html`<div class="timer-row"><button type="button" class="timer-btn" onClick=${() => readingTimer.start(book)}><${Icon.timer} /> Cronometrar leitura</button></div>`;
  }
  return html`<div class="timer-row">
    <span class="timer-clock" role="timer" aria-label="Tempo de leitura"><${Icon.timer} /> ${clockText(elapsedMs(session))}</span>
    <button type="button" class="timer-btn" onClick=${running ? readingTimer.pause : readingTimer.resume}>${running ? 'Pausar' : 'Retomar'}</button>
    <button type="button" class="timer-btn" onClick=${() => { readingTimer.pause(); setEnding(true); }}>Encerrar</button>
    ${ending && html`<${SessionSheet} book=${book} session=${session} onClose=${() => setEnding(false)} onFinish=${onFinish} />`}
  </div>`;
}

export function ReadingTime({ time }) {
  if (!time) return null;
  const pace = time.pages_per_hour && time.pages_per_hour.toLocaleString('pt-BR', { maximumFractionDigits: time.pages_per_hour < 10 ? 1 : 0 });
  return html`<p class="reading-time"><b>${durationText(time.seconds)}</b> em ${plural(time.sessions, 'sessão cronometrada', 'sessões cronometradas')}${pace ? ` · ${pace} páginas por hora` : ''}</p>`;
}

function GoalSheet({ goal, onClose }) {
  const [target, setTarget] = useState(goal.target ?? '');
  const [saving, setSaving] = useState(false);
  const write = async (value) => {
    if (saving) return;
    setSaving(true);
    const ok = await act(() => api('/settings', { method: 'PUT', body: { goal: value } }), value ? 'Meta salva.' : 'Meta removida.');
    setSaving(false);
    if (ok) onClose();
  };
  return html`<${Sheet} title=${`Meta de ${goal.year}`} onClose=${onClose}>
    <form onSubmit=${(e) => { e.preventDefault(); write(Number(target)); }}>
      <p class="muted" style="font-size:14px">Até agora, ${plural(goal.done, 'livro terminado', 'livros terminados')} em ${goal.year}.</p>
      <label class="field"><span>Quantos livros quer terminar?</span>
        <input class="input" type="number" inputmode="numeric" min="1" max="1000" step="1" required autofocus value=${target} onInput=${(e) => setTarget(e.target.value)} />
      </label>
      <button class="btn primary block" style="margin-top:16px" disabled=${saving || target === ''}>Salvar</button>
      ${goal.target && html`<button type="button" class="btn danger block" style="margin-top:8px" disabled=${saving} onClick=${() => write(null)}>Remover meta</button>`}
    </form>
  <//>`;
}

// A meta do ano, editável onde ela aparece. Sem meta, vira um convite para criar uma.
// Meta como rodapé: o número leva aos Números da leitura (onde pedir), o lápis muda a meta.
export function GoalLine({ goal, statsLink = false }) {
  const [open, setOpen] = useState(false);
  const progress = progressMetrics(goal.done, goal.target);
  const edit = () => setOpen(true);
  const label = html`<span>Meta de ${goal.year}</span><span class="goal-count"><b>${goal.done}</b> de ${goal.target} livros</span>`;
  return html`<div class=${`goal ${goal.target ? 'has-target' : 'no-target'}`}>
    ${goal.target
      ? html`<div class="goal-line">
          ${statsLink
            ? html`<a class="goal-label" href="/numeros" aria-label=${`Meta de ${goal.year}: ${goal.done} de ${goal.target} livros. Ver números da leitura`}>${label}</a>`
            : html`<span class="goal-label">${label}</span>`}
          <button class="goal-edit" onClick=${edit} aria-label="Alterar meta" title="Alterar meta"><${Icon.edit} /></button>
        </div>
        <span class="progress goal-bar" role="progressbar" aria-valuenow=${progress.ariaValue} aria-valuetext=${progress.label} aria-valuemin="0" aria-valuemax="100"><i class=${progress.hasFill ? 'filled' : ''} style=${{ width: progress.width }}></i></span>`
      : html`<button class="goal-set" onClick=${edit}><${Icon.edit} /><span>Definir meta de livros para ${goal.year}</span></button>`}
    ${open && html`<${GoalSheet} goal=${goal} onClose=${() => setOpen(false)} />`}
  </div>`;
}

export function QuoteSheet({ book, quote = null, onClose }) {
  const [text, setText] = useState(quote?.text ?? '');
  const [page, setPage] = useState((quote ? quote.page : book.current_page) ?? '');
  const [saving, setSaving] = useState(false);
  const save = async (e) => {
    e.preventDefault();
    if (!text.trim() || saving) return;
    const fields = { text: text.trim(), page: page === '' ? null : Number(page) };
    if (quote && fields.text === quote.text && fields.page === (quote.page ?? null)) { onClose(); return; }
    setSaving(true);
    const res = await (quote ? queueUpdateQuote(book, quote, fields) : queueQuote(book, fields));
    setSaving(false);
    if (res.status === 'synced') {
      toast(quote ? 'Trecho atualizado.' : 'Trecho guardado.');
      onClose();
    } else if (res.status === 'queued') {
      toast('Trecho salvo na fila de sincronização.');
      onClose();
    } else {
      toast(res.error?.message || 'Não foi possível guardar o trecho.', 'err');
      if (res.status === 'conflict') onClose();
    }
  };
  return html`<${Sheet} title=${quote ? 'Editar trecho' : 'Guardar um trecho'} onClose=${onClose}>
    <form onSubmit=${save}>
      <label class="field"><span>Trecho de ${book.title}</span>
        <textarea class="input" rows="5" autofocus required value=${text} onInput=${(e) => setText(e.target.value)}></textarea>
      </label>
      <label class="field"><span>Página (opcional)</span>
        <input class="input" type="number" inputmode="numeric" min="0" value=${page} onInput=${(e) => setPage(e.target.value)} />
      </label>
      <button class="btn primary block" style="margin-top:16px" disabled=${saving || !text.trim()}>${saving ? 'Guardando…' : quote ? 'Salvar' : 'Guardar'}</button>
    </form>
  <//>`;
}

export function QuoteActions({ book, quote }) {
  const [editing, setEditing] = useState(false);
  const remove = async () => {
    if (!confirm('Apagar este trecho?')) return;
    const res = await queueDeleteQuote(book, quote);
    if (res.status === 'synced') toast('Trecho apagado.');
    else if (res.status === 'queued') toast('Exclusão salva na fila de sincronização.');
    else toast(res.error?.message || 'Não foi possível apagar o trecho.', 'err');
  };
  return html`<span class="quote-actions">
    <button type="button" class="link-btn" onClick=${() => setEditing(true)}>Editar</button>
    <button type="button" class="link-btn" onClick=${remove}>Apagar</button>
    ${editing && html`<${QuoteSheet} book=${book} quote=${quote} onClose=${() => setEditing(false)} />`}
  </span>`;
}

export function ShortcutsSheet({ onClose }) {
  const { data: profile } = useFetch('/profile');
  const [singleKeys, setSingleKeys] = useState(singleKeysEnabled);
  const change = (enabled) => { setSingleKeysEnabled(enabled); setSingleKeys(enabled); };
  const row = (keys, label) => html`<div key=${label}><dt>${keys.map((k) => html`<kbd key=${k}>${k}</kbd>`)}</dt><dd>${label}</dd></div>`;
  return html`<${Sheet} title="Atalhos de teclado" onClose=${onClose}>
    <dl class="shortcuts">
      ${row(['Ctrl K', '⌘ K'], 'Buscar um livro')}
      ${row(['Esc'], 'Fechar o que está aberto')}
      ${singleKeys && [
        row(['/'], 'Buscar um livro'),
        row(['?'], 'Mostrar esta lista'),
        ...Object.entries(GO_TO).map(([key, [, label]]) => row(['g', key], label)),
        ...(profile?.comic_mode ? [row(['g', 'q'], 'Quadrinhos')] : []),
      ]}
    </dl>
    <${Toggle} label="Atalhos de uma tecla só" checked=${singleKeys} onChange=${change} />
  <//>`;
}

function shorten(text) {
  const clean = String(text || '').trim();
  return clean.length > 72 ? `${clean.slice(0, 69)}…` : clean;
}

function describeOp(item) {
  if (item.kind === 'progress') return `Página ${num(item.payload.page)}`;
  if (item.kind === 'quote') {
    const clean = String(item.payload.text || '').trim();
    const preview = clean.length > 80 ? `${clean.slice(0, 77)}…` : clean;
    const prefix = item.payload.page != null ? `Trecho (p. ${num(item.payload.page)}): ` : 'Trecho: ';
    return `${prefix}“${preview}”`;
  }
  if (item.kind === 'update_quote') return `Editar trecho: “${shorten(item.payload.text)}”`;
  if (item.kind === 'delete_quote') {
    const clean = String(item.meta?.text || '').trim();
    return clean ? `Apagar trecho: “${shorten(clean)}”` : 'Apagar trecho';
  }
  if (item.kind === 'log') {
    return [
      item.payload?.reread ? 'Registrar releitura' : 'Registrar leitura',
      item.payload?.rating ? `${ratingText(item.payload.rating)} estrelas` : null,
      item.payload?.finished_on ? formatDate(item.payload.finished_on) : null,
    ].filter(Boolean).join(' · ');
  }
  if (item.kind === 'update_log') {
    return [
      'Editar registro do diário',
      item.payload?.rating ? `${ratingText(item.payload.rating)} estrelas` : null,
      item.payload?.finished_on ? formatDate(item.payload.finished_on) : null,
    ].filter(Boolean).join(' · ');
  }
  if (item.kind === 'delete_log') {
    return [
      'Apagar registro do diário',
      item.meta?.finished_on ? formatDate(item.meta.finished_on) : null,
    ].filter(Boolean).join(' · ');
  }
  if (item.payload.status !== undefined) {
    const statusText = item.payload.status
      ? `Status: ${STATUS[item.payload.status] || item.payload.status}`
      : 'Remover status da estante';
    if (item.payload.owned_formats !== undefined) {
      return `${statusText} · Posse: ${ownedSummary(item.payload.owned_formats)}`;
    }
    return statusText;
  }
  if (item.payload.owned_formats !== undefined) {
    return `Posse: ${ownedSummary(item.payload.owned_formats)}`;
  }
  return 'Atualizar estante';
}

function describeServerState(current, item = null) {
  if (!current) return 'Alterado em outro aparelho';
  if (item?.kind === 'update_quote') return `“${shorten(current.text)}”${current.page != null ? `, p. ${num(current.page)}` : ''}`;
  if (item?.kind === 'update_log') {
    return [
      current.finished_on ? formatDate(current.finished_on) : 'sem data',
      current.rating ? `${ratingText(current.rating)} estrelas` : null,
      current.review ? 'com resenha' : null,
    ].filter(Boolean).join(' · ');
  }
  const parts = [current.status ? (STATUS[current.status] || current.status) : 'Sem status na estante'];
  if (current.current_page != null) parts.push(`pág. ${num(current.current_page)}`);
  if (item?.payload?.owned_formats !== undefined) {
    parts.push(`posse: ${ownedSummary(current.owned_formats)}`);
  }
  return parts.join(' · ');
}

function firstRunnableSeq(items) {
  const blockedEntities = new Set();
  for (const item of items) {
    const key = item.book_id ?? item.target_id ?? item.seq;
    if (item.state === 'conflict' || item.state === 'error') {
      blockedEntities.add(key);
      continue;
    }
    if (item.state === 'pending' && !blockedEntities.has(key)) return item.seq;
  }
  return null;
}

function stateBadge(item, isActive, syncing) {
  if (item.state === 'conflict') return 'Conflito';
  if (item.state === 'error') return item.error?.code === 'log_deleted' ? 'Apagado' : 'Falhou';
  if (syncing && isActive) return 'Sincronizando…';
  return 'Aguardando';
}

export function SyncSheet({ onClose }) {
  const { items, syncing, blockedItem, runnableCount } = useSyncState();
  const activeSeq = firstRunnableSeq(items);
  const canSync = typeof runnableCount === 'number' ? runnableCount > 0 : (!blockedItem && items.length > 0);
  const discard = (item) => {
    const hasText = item.kind === 'log' || item.kind === 'update_log' || item.kind === 'quote' || item.kind === 'update_quote';
    const msg = hasText
      ? `Descartar "${item.book_title}" da fila? Os dados registrados offline serão perdidos.`
      : `Descartar a alteração pendente de "${item.book_title}"?`;
    if (!confirm(msg)) return;
    discardSyncItem(item.seq);
  };

  return html`<${Sheet} title="Fila de sincronização" onClose=${onClose}>
    ${items.length === 0
      ? html`<p class="muted" style="padding:12px 0">Nenhuma alteração aguardando sincronização.</p>`
      : html`
        <div class="sync-summary">
          <p class="muted" style="font-size:14px">${plural(items.length, 'alteração pendente', 'alterações pendentes')}. Elas são enviadas em ordem assim que o servidor responder.</p>
          ${canSync && html`<button type="button" class="btn small primary" disabled=${syncing} onClick=${() => syncNow()}>
            ${syncing ? 'Sincronizando…' : 'Sincronizar agora'}
          </button>`}
        </div>
        <div class="sync-list">
          ${items.map((item) => {
            const isActive = item.seq === activeSeq;
            return html`<article key=${item.seq} class=${`sync-item ${item.state}`}>
              <div class="sync-item-head">
                <strong class="sync-item-title">${item.book_title}</strong>
                <span class=${`sync-badge ${item.state}`}>${stateBadge(item, isActive, syncing)}</span>
              </div>
              <p class="sync-item-meta">${describeOp(item)}</p>
              ${item.state === 'conflict' && html`<div class="sync-item-error">
                <p>${item.error?.message || 'Este livro foi alterado em outro aparelho antes da sincronização.'}</p>
                <p class="muted" style="margin-top:4px">No servidor agora: ${describeServerState(item.error?.current, item)}</p>
              </div>`}
              ${item.state === 'error' && html`<div class="sync-item-error">
                <p>${item.error?.code === 'log_deleted'
                  ? 'Este registro do diário foi apagado em outro aparelho. Descarte a edição para liberar a fila deste livro.'
                  : (item.error?.message || 'Não foi possível concluir a alteração.')}</p>
              </div>`}
              <div class="sync-item-actions">
                ${item.state === 'conflict' && html`<button type="button" class="btn small primary" disabled=${syncing} onClick=${() => retrySyncItem(item.seq, { force: true })}>Aplicar mesmo assim</button>`}
                ${item.state === 'error' && item.error?.code !== 'log_deleted' && html`<button type="button" class="btn small primary" disabled=${syncing} onClick=${() => retrySyncItem(item.seq)}>Tentar de novo</button>`}
                <button type="button" class="btn small danger" disabled=${syncing && isActive} onClick=${() => discard(item)}>${item.error?.code === 'log_deleted' ? 'Descartar edição' : 'Descartar'}</button>
              </div>
            </article>`;
          })}
        </div>
      `}
  <//>`;
}

export function ListPickerSheet({ book, memberOf = [], onClose }) {
  const { data: lists, error, loading } = useFetch('/lists');
  const [title, setTitle] = useState('');
  const [saving, setSaving] = useState(false);
  const member = new Set(memberOf.map((l) => l.id));

  const toggle = async (list) => {
    if (saving) return;
    setSaving(true);
    const has = member.has(list.id);
    const ok = await act(() => (has
      ? api(`/lists/${list.id}/items/${encodeURIComponent(book.id)}`, { method: 'DELETE' })
      : api(`/lists/${list.id}/items`, { method: 'POST', body: { book_id: book.id } })),
    has ? 'Removido da lista.' : `Adicionado a ${list.title}.`);
    setSaving(false);
    if (ok) onClose();
  };
  const create = async (e) => {
    e.preventDefault();
    if (!title.trim() || saving) return;
    setSaving(true);
    const list = await act(() => api('/lists', { method: 'POST', body: { title: title.trim() } }));
    if (list) {
      const added = await act(() => api(`/lists/${list.id}/items`, { method: 'POST', body: { book_id: book.id } }), `Adicionado a ${list.title}.`);
      setSaving(false);
      if (added) onClose();
      return;
    }
    setSaving(false);
  };

  return html`<${Sheet} title="Adicionar à lista" onClose=${onClose}>
    ${error && !lists && html`<${ErrorBox} error=${error} onRetry=${invalidate} />`}
    ${loading && !lists && html`<p class="muted" style="padding:12px 0;font-size:14px">Carregando listas…</p>`}
    ${(lists || []).map((list) => html`<button key=${list.id} type="button" class="picker-row" style="grid-template-columns:1fr auto;min-height:50px" disabled=${saving} onClick=${() => toggle(list)}>
      <span>${list.title} <span class="muted" style="font-size:13px"> · ${plural(list.count, 'livro', 'livros')}</span></span>
      ${member.has(list.id) ? html`<span style="width:20px;color:var(--brass)"><${Icon.check} /></span>` : null}
    </button>`)}
    <form onSubmit=${create} style="display:flex;gap:8px;margin-top:14px">
      <input class="input" placeholder="Nova lista" aria-label="Nome da nova lista" value=${title} onInput=${(e) => setTitle(e.target.value)} />
      <button class="btn" disabled=${saving || !title.trim()}>${saving ? 'Criando…' : 'Criar'}</button>
    </form>
  <//>`;
}

export function GenrePicker({ genres, selected, onToggle, other, onOther }) {
  const set = new Set(selected);
  return html`
    ${genres?.length > 0 && html`<div class="field">
      <span class="field-label">Gêneros</span>
      <div class="genre-picker" role="group" aria-label="Gêneros">
        ${genres.map((g) => {
          const on = set.has(g.id);
          return html`<button key=${g.id} type="button" class=${`chip ${on ? 'on' : ''}`} aria-pressed=${on} onClick=${() => onToggle(g.id)}>${g.label}</button>`;
        })}
      </div>
    </div>`}
    <label class="field">
      <span>Outros assuntos (separe por vírgula)</span>
      <input class="input" placeholder="Ex.: Sertão, Memória, Viagem" value=${other} onInput=${(e) => onOther(e.target.value)} />
    </label>
  `;
}

// Escolhe um livro: primeiro os seus; ao digitar, busca no catálogo também.
export function BookPickerSheet({ title, onPick, onClose }) {
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 350);
    return () => clearTimeout(t);
  }, [q]);
  const { data: mine, error: mineError } = useFetch(`/shelf?status=all${debounced ? `&q=${encodeURIComponent(debounced)}` : ''}`);
  const { data: remote, loading, error: remoteError } = useFetch(debounced.length >= 2 ? `/search?q=${encodeURIComponent(debounced)}` : null);
  const mineBooks = (mine || []).filter((b) => !b.guide_id);
  const mineIds = new Set(mineBooks.map((b) => b.id));
  const rows = [...mineBooks.slice(0, 30), ...(remote || []).filter((b) => !mineIds.has(b.id))];
  const pickerError = (debounced.length >= 2 && remoteError && !remote) ? remoteError : (mineError && !mine ? mineError : null);

  return html`<${Sheet} title=${title} onClose=${onClose}>
    <input class="input" type="search" placeholder="Título, autor ou ISBN" aria-label="Buscar livro" autofocus value=${q} onInput=${(e) => setQ(e.target.value)} style="margin-bottom:8px" />
    ${rows.map((b) => html`<button key=${b.id} type="button" class="picker-row" onClick=${() => onPick(b)}>
      <${Cover} book=${b} />
      <span style="min-width:0">
        <span class="result-title" style="font-size:15px">${b.title}</span>
        <span class="result-meta" style="display:block">${authorLine(b)}</span>
      </span>
    </button>`)}
    ${loading && debounced.length >= 2 && html`<p class="muted" style="padding:12px 0;font-size:14px">Procurando no catálogo…</p>`}
    ${pickerError && html`<div style="margin-top:10px"><${ErrorBox} error=${pickerError} onRetry=${invalidate} /></div>`}
    ${!loading && !pickerError && !rows.length && html`<p class="muted" style="padding:12px 0;font-size:14px">${debounced ? 'Nada encontrado.' : 'Digite para buscar.'}</p>`}
  <//>`;
}

export function OwnedPicker({ value = [], onChange, label = 'Você já tem este livro?', formats = OWNED_FORMATS, lockedFormats = [], onLocked }) {
  const set = new Set(value);
  const locked = new Set(lockedFormats);
  const toggle = (id) => {
    if (set.has(id) && locked.has(id)) {
      onLocked?.(id);
      return;
    }
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(formats.map(([f]) => f).filter((f) => next.has(f)));
  };
  return html`<div class="field">
    <span class="field-label">${label}</span>
    <div class="genre-picker" role="group" aria-label=${label}>
      ${formats.map(([id, text]) => {
        const on = set.has(id);
        const isLocked = on && locked.has(id);
        return html`<button key=${id} type="button" class=${`chip ${on ? 'on' : ''}`} aria-pressed=${on} aria-disabled=${isLocked ? 'true' : undefined} onClick=${() => toggle(id)}>${text}</button>`;
      })}
    </div>
    <p class="owned-hint">${value.length ? `Marcado como: ${ownedSummary(value)}.` : 'Nenhum marcado: entra como Ainda não tenho.'}</p>
  </div>`;
}

const ADD_STATUSES = [
  ['want', 'Quero ler'],
  ['reading', 'Lendo'],
  ['dropped', 'Abandonei'],
];

export function AddBookSheet({ book, initialMode = 'book', onClose, onSaved }) {
  const bookRef = useRef(book);
  const propOwnedKey = (book.owned_formats || []).join(',');
  useEffect(() => {
    bookRef.current = book;
  }, [book.id, book.status, book.current_page, propOwnedKey]);
  const isRead = bookRef.current.status === 'read';
  const [status, setStatus] = useState(isRead ? 'read' : (book.status || 'want'));
  const [owned, setOwned] = useState(() => (Array.isArray(book.owned_formats) ? [...book.owned_formats] : []));
  const [mode, setMode] = useState(initialMode);
  const [colTitle, setColTitle] = useState('');
  const [selectedIds, setSelectedIds] = useState(null);
  const [applyOwnedToAll, setApplyOwnedToAll] = useState(false);
  const [targetCollectionId, setTargetCollectionId] = useState('');
  const [saving, setSaving] = useState(false);

  const isComic = book.media_type === 'comic';
  const { data: series, loading: seriesLoading, error: seriesError } = useFetch(
    !isComic && book.ol_key ? `/books/${encodeURIComponent(book.id)}/series` : null,
  );
  const { data: existingCollections, error: collectionsError } = useFetch('/collections');
  const discovered = series?.discovered?.books?.length >= 2 ? series.discovered : null;

  useEffect(() => {
    if (!discovered) return;
    const savedCol = discovered.existing_collection;
    setColTitle((prev) => prev || savedCol?.title || discovered.title);
    setSelectedIds((prev) => {
      if (prev) return prev;
      if (!savedCol) return new Set(discovered.books.map((b) => b.id));
      const dismissed = new Set(savedCol.dismissed_keys || []);
      const savedIds = new Set(savedCol.book_ids || []);
      return new Set(
        discovered.books
          .filter((b) => {
            if (b.id === book.id || savedIds.has(b.id)) return true;
            const keys = [b.volume_key, b.ol_key ? `ol:${b.ol_key}` : null].filter(Boolean);
            return !keys.some((k) => dismissed.has(k));
          })
          .map((b) => b.id),
      );
    });
  }, [discovered?.external_key, discovered?.title, discovered?.existing_collection_id]);

  const effectiveMode = discovered ? mode : 'book';
  const toggleVol = (id) => {
    if (id === book.id) return;
    setSelectedIds((prev) => {
      const next = new Set(prev || []);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectedBooks = discovered
    ? discovered.books.filter((b) => (selectedIds ? selectedIds.has(b.id) : true))
    : [];

  const save = async (e) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      if (effectiveMode === 'collection' && discovered) {
        const items = selectedBooks.map((b) => ({
          book_id: b.id,
          volume_label: b.volume_label ?? null,
          volume_key: b.volume_key ?? null,
        }));
        const dismissedKeys = [...new Set(
          discovered.books
            .filter((b) => !(selectedIds ? selectedIds.has(b.id) : true))
            .flatMap((b) => [b.volume_key, b.ol_key ? `ol:${b.ol_key}` : null])
            .filter(Boolean),
        )];
        const created = await act(() => api('/collections', {
          method: 'POST',
          body: {
            title: colTitle.trim() || discovered.title,
            source: discovered.source,
            external_key: discovered.external_key,
            author: discovered.author,
            items,
            dismissed_keys: dismissedKeys,
            apply_shelf: {
              primary_book_id: book.id,
              ...(isRead ? {} : { status }),
              collection_status: 'want',
              owned_formats: owned,
              apply_ownership_to_all: applyOwnedToAll,
            },
          },
        }), `Coleção "${colTitle.trim() || discovered.title}" salva (${plural(items.length, 'livro', 'livros')}).`);
        if (created) {
          const primaryUpdated = created.books?.find((b) => b.id === book.id);
          const nextStatus = primaryUpdated ? primaryUpdated.status : bookRef.current.status;
          const nextPage = primaryUpdated
            ? (primaryUpdated.current_page ?? null)
            : (bookRef.current.current_page ?? null);
          onSaved?.({
            status: nextStatus,
            current_page: nextPage,
            owned_formats: primaryUpdated?.owned_formats
              ? [...primaryUpdated.owned_formats]
              : [...(bookRef.current.owned_formats || [])],
            collection: created,
          });
          onClose();
        }
        return;
      }

      const currentBook = bookRef.current;
      const targetStatus = isRead ? currentBook.status : status;
      const sameStatus = (currentBook.status ?? null) === (targetStatus ?? null);
      const sameOwned = (currentBook.owned_formats || []).join(',') === owned.join(',');
      let shelfRes = { status: 'synced' };

      if (!sameStatus || !sameOwned) {
        shelfRes = await queueShelfUpdate(currentBook, {
          ...(isRead ? {} : { status }),
          owned_formats: owned,
        });
        if (shelfRes.status === 'conflict' || shelfRes.status === 'error') {
          toast(shelfRes.error?.message || 'Não foi possível salvar na estante.', 'err');
          return;
        }
        bookRef.current = shelfRes.status === 'synced' && shelfRes.result
          ? shelfRes.result
          : {
              ...currentBook,
              status: targetStatus,
              current_page: (targetStatus === 'reading' || targetStatus === 'dropped') ? (currentBook.current_page ?? null) : null,
              owned_formats: [...owned],
            };
      }

      const savedSnapshot = () => ({
        status: bookRef.current.status,
        current_page: bookRef.current.current_page ?? null,
        owned_formats: [...(bookRef.current.owned_formats || owned)],
      });

      if (targetCollectionId) {
        const addedToCol = await act(() => api(`/collections/${targetCollectionId}/items`, {
          method: 'POST',
          body: { book_id: book.id },
        }));
        if (!addedToCol) {
          onSaved?.(savedSnapshot());
          return;
        }
      }
      const msg = shelfRes.status === 'queued'
        ? 'Salvo na fila de sincronização.'
        : (sameStatus && sameOwned && targetCollectionId)
          ? 'Adicionado à coleção.'
          : isRead ? 'Posse atualizada.' : `Guardado em ${STATUS[status] || 'Estante'}.`;
      toast(msg);
      onSaved?.(savedSnapshot());
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return html`<${Sheet} title=${book.status ? 'Ajustar na estante' : 'Adicionar à estante'} onClose=${onClose}>
    <form onSubmit=${save}>
      <div class="sheet-log-book">
        <${Cover} book=${book} />
        <div style="min-width:0">
          <div class="t">${book.title}</div>
          <div class="muted" style="font-size:14px">${authorLine(book)}</div>
          <div class="muted" style="font-size:13px;margin-top:2px">
            ${[book.year, book.pages ? `${num(book.pages)} pág.` : 'sem páginas'].filter(Boolean).join(' · ')}
          </div>
        </div>
      </div>

      ${isRead
        ? html`<p class="muted" style="font-size:13px;margin-top:10px">Este livro já está em Lidos. O status dele será mantido.</p>`
        : html`<div class="field">
            <span class="field-label">Onde entra</span>
            <div class="seg" role="group" aria-label="Status na estante">
              ${ADD_STATUSES.map(([id, label]) => html`<button key=${id} type="button" class=${status === id ? 'on' : ''} aria-pressed=${status === id} onClick=${() => setStatus(id)}>${label}</button>`)}
            </div>
          </div>`}

      <${OwnedPicker}
        value=${owned}
        onChange=${setOwned}
        label=${isComic ? 'Você já tem este quadrinho?' : 'Você já tem este livro?'}
        formats=${isComic ? COMIC_OWNED_FORMATS : OWNED_FORMATS}
        lockedFormats=${book.active_loan ? ['physical'] : []}
        onLocked=${() => toast('Registre a devolução antes de remover a posse física.', 'err')} />

      <div class="field">
        <span class="field-label">Coleção</span>
        ${seriesLoading && !discovered && html`<p class="muted" style="font-size:13px">Verificando se faz parte de uma série…</p>`}
        ${discovered && html`
          <div class="seg" role="group" aria-label="Escopo da adição">
            <button type="button" class=${effectiveMode === 'book' ? 'on' : ''} aria-pressed=${effectiveMode === 'book'} onClick=${() => setMode('book')}>Só este livro</button>
            <button type="button" class=${effectiveMode === 'collection' ? 'on' : ''} aria-pressed=${effectiveMode === 'collection'} onClick=${() => setMode('collection')}>Livro + coleção (${discovered.books.length})</button>
          </div>
          ${effectiveMode === 'collection' && html`<div class="series-box">
            <label class="field" style="margin-top:10px">
              <span>Nome da coleção</span>
              <input class="input" value=${colTitle} onInput=${(e) => setColTitle(e.target.value)} />
            </label>
            <p class="muted" style="font-size:13px;margin-top:10px">
              Volumes marcados entram em Quero ler (livros já lidos, em leitura ou abandonados não mudam de status).
              ${discovered.truncated ? ` Mostrando ${discovered.books.length} de ${discovered.total_in_series} volumes da série.` : ''}
            </p>
            <div class="series-checklist">
              ${discovered.books.map((vol, i) => {
                const checked = selectedIds ? selectedIds.has(vol.id) : true;
                const isSeed = vol.id === book.id;
                const keepStatus = !isSeed && (vol.status === 'read' || vol.status === 'reading' || vol.status === 'dropped');
                return html`<label key=${vol.id} class=${`series-check-row ${checked ? 'on' : ''}`}>
                  <input type="checkbox" checked=${checked} disabled=${isSeed} onChange=${() => toggleVol(vol.id)} />
                  <span class="series-vol-num">${vol.volume_label ? `#${vol.volume_label}` : `${i + 1}`}</span>
                  <span class="series-vol-cover"><${Cover} book=${vol} /></span>
                  <span class="series-vol-info">
                    <span class="series-vol-title">${vol.title}</span>
                    <span class="series-vol-meta">
                      ${[vol.year, vol.pages ? `${num(vol.pages)} pág.` : 'sem pág.'].filter(Boolean).join(' · ')}
                      ${keepStatus ? ` · ${STATUS[vol.status]} (mantido)` : vol.status === 'want' && !isSeed ? ' · já em Quero ler' : ''}
                    </span>
                  </span>
                </label>`;
              })}
            </div>
            ${owned.length > 0 && html`<div style="margin-top:8px">
              <${Toggle} label="Aplicar essa posse a todos os volumes marcados" checked=${applyOwnedToAll} onChange=${setApplyOwnedToAll} />
            </div>`}
          </div>`}
        `}
        ${effectiveMode === 'book' && existingCollections?.length > 0 && html`
          <select class="input" style=${discovered ? 'margin-top:10px' : undefined} aria-label="Incluir em coleção existente" value=${targetCollectionId} onChange=${(e) => setTargetCollectionId(e.target.value)}>
            <option value="">Não incluir em coleção existente</option>
            ${existingCollections.map((c) => html`<option key=${c.id} value=${c.id}>${c.title} (${plural(c.total, 'livro', 'livros')})</option>`)}
          </select>
        `}
        ${seriesError && !discovered && html`<div class="err-box" role="alert" style="margin-top:8px">
          <p>Não foi possível verificar séries no catálogo agora. ${seriesError.message}</p>
          <button type="button" class="btn small" style="margin-top:8px" onClick=${invalidate}>Tentar de novo</button>
        </div>`}
        ${collectionsError && !existingCollections && html`<div style="margin-top:8px"><${ErrorBox} error=${collectionsError} onRetry=${invalidate} /></div>`}
        ${!seriesLoading && !seriesError && !collectionsError && !discovered && !existingCollections?.length && html`<p class="muted" style="font-size:13px">Nenhuma série encontrada no catálogo para este livro. Você pode criar coleções na aba Quero ler.</p>`}
      </div>

      <div class="sticky-save">
        <button class="btn primary block" disabled=${saving}>
          ${saving
            ? 'Salvando…'
            : effectiveMode === 'collection' && discovered
              ? `Adicionar coleção (${plural(selectedBooks.length, 'livro', 'livros')})`
              : book.status ? 'Salvar alterações' : 'Adicionar à estante'}
        </button>
      </div>
    </form>
  <//>`;
}

export function ReadingPaceSheet({ pace, onClose }) {
  const [mpp, setMpp] = useState(String(pace?.minutes_per_page ?? 2).replace('.', ','));
  const [daily, setDaily] = useState(String(pace?.daily_minutes ?? 30));
  const [saving, setSaving] = useState(false);

  const parsedMpp = Number(String(mpp).replace(',', '.'));
  const parsedDaily = Number(daily);
  const pagesPerDay = Number.isFinite(parsedMpp) && parsedMpp > 0 && Number.isFinite(parsedDaily) && parsedDaily > 0
    ? Math.round((parsedDaily / parsedMpp) * 10) / 10
    : null;

  const save = async (e) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    const ok = await act(() => api('/settings', {
      method: 'PUT',
      body: {
        minutes_per_page: Number(String(mpp).replace(',', '.')),
        daily_minutes: Number(daily),
      },
    }), 'Ritmo de leitura salvo.');
    setSaving(false);
    if (ok) onClose();
  };

  return html`<${Sheet} title="Ritmo de leitura" onClose=${onClose}>
    <form onSubmit=${save}>
      <p class="muted" style="font-size:14px">Usado para calcular quanto tempo falta na fila de Quero ler e nas coleções.</p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <label class="field">
          <span>Minutos por página</span>
          <input class="input" type="number" inputmode="decimal" step="0.1" min="0.2" max="30" required value=${String(mpp).replace(',', '.')} onInput=${(e) => setMpp(e.target.value)} />
        </label>
        <label class="field">
          <span>Minutos por dia</span>
          <input class="input" type="number" inputmode="numeric" step="1" min="5" max="720" required value=${daily} onInput=${(e) => setDaily(e.target.value)} />
        </label>
      </div>
      <div class="pace-presets" role="group" aria-label="Atalhos de tempo por dia">
        ${[15, 30, 45, 60, 90, 120].map((m) => html`<button key=${m} type="button" class=${`chip ${Number(daily) === m ? 'on' : ''}`} aria-pressed=${Number(daily) === m} onClick=${() => setDaily(String(m))}>${formatDailyPace(m).replace('/dia', '')}</button>`)}
      </div>
      ${pagesPerDay !== null && html`<p class="muted" style="font-size:13px;margin-top:12px">
        Nesse ritmo (${formatMinutesPerPage(parsedMpp)} · ${formatDailyPace(parsedDaily)}), são cerca de <b>${pagesPerDay.toLocaleString('pt-BR')} páginas por dia</b>.
      </p>`}
      <div class="sticky-save">
        <button class="btn primary block" disabled=${saving}>${saving ? 'Salvando…' : 'Salvar ritmo'}</button>
      </div>
    </form>
  <//>`;
}

export function MissingPagesSheet({ books, onClose }) {
  const [values, setValues] = useState({});
  const [saving, setSaving] = useState(false);

  const parsedEntries = books
    .map((b) => {
      const raw = values[b.id];
      const text = raw === undefined ? '' : String(raw).trim();
      if (!text) return null;
      const pages = Number(text);
      const valid = Number.isInteger(pages) && pages >= 1 && pages <= 50000;
      return { book: b, pages, valid };
    })
    .filter(Boolean);
  const filledEntries = parsedEntries.filter((e) => e.valid);
  const invalidIds = new Set(parsedEntries.filter((e) => !e.valid).map((e) => e.book.id));

  const saveAll = async (e) => {
    e.preventDefault();
    if (invalidIds.size > 0 || !filledEntries.length || saving) return;
    setSaving(true);
    const succeeded = [];
    const failed = [];
    try {
      for (const { book, pages } of filledEntries) {
        try {
          await api(`/books/${encodeURIComponent(book.id)}`, { method: 'PATCH', body: { pages } });
          succeeded.push(book.id);
        } catch (err) {
          failed.push({ book, message: err?.message });
        }
      }
      if (succeeded.length > 0) invalidate();
      if (failed.length > 0) {
        setValues((prev) => {
          const next = { ...prev };
          for (const id of succeeded) delete next[id];
          return next;
        });
        toast(
          succeeded.length > 0
            ? `${plural(succeeded.length, 'livro salvo', 'livros salvos')}, mas ${plural(failed.length, 'falhou', 'falharam')}.`
            : (failed[0].message || 'Não foi possível salvar as páginas.'),
          'err',
        );
      } else if (succeeded.length > 0) {
        toast(`${plural(succeeded.length, 'livro atualizado', 'livros atualizados')}.`);
        onClose();
      }
    } finally {
      setSaving(false);
    }
  };

  return html`<${Sheet} title="Livros sem número de páginas" onClose=${onClose}>
    <form onSubmit=${saveAll}>
      <p class="muted" style="font-size:14px">Estes livros ficaram fora da previsão. Preencha as páginas para incluí-los no cálculo.</p>
      <div class="missing-pages-list">
        ${books.map((b) => {
          const invalid = invalidIds.has(b.id);
          return html`<div key=${b.id} class="missing-pages-row">
            <a href=${`/livro/${encodeURIComponent(b.id)}`} onClick=${onClose}><${Cover} book=${b} /></a>
            <div style="min-width:0">
              <a href=${`/livro/${encodeURIComponent(b.id)}`} onClick=${onClose} class="result-title" style="font-size:15px">${b.title}</a>
              <div class="result-meta">${authorLine(b)}</div>
            </div>
            <input class="input missing-pages-input" type="number" inputmode="numeric" min="1" max="50000" step="1" placeholder="Pág."
              aria-label=${`Páginas de ${b.title}`}
              aria-invalid=${invalid ? 'true' : undefined}
              value=${values[b.id] ?? ''}
              onInput=${(e) => setValues((prev) => ({ ...prev, [b.id]: e.target.value }))} />
          </div>`;
        })}
      </div>
      ${invalidIds.size > 0 && html`<p class="field-error" role="alert">Informe um número inteiro entre 1 e 50.000 páginas.</p>`}
      <div class="sticky-save">
        <button class="btn primary block" disabled=${saving || !filledEntries.length || invalidIds.size > 0}>
          ${saving
            ? 'Salvando…'
            : invalidIds.size > 0
              ? 'Corrija os valores inválidos'
              : filledEntries.length
                ? `Salvar ${plural(filledEntries.length, 'livro', 'livros')}`
                : 'Preencha ao menos um livro'}
        </button>
      </div>
    </form>
  <//>`;
}

export function LoanSheet({ book, loan = null, onClose }) {
  const editing = !!loan;
  const today = localDate();
  const yesterday = localDate(-1);
  const [borrower, setBorrower] = useState(loan?.borrower ?? '');
  const [lentOn, setLentOn] = useState(loan?.lent_on ?? today);
  const [returnedOn, setReturnedOn] = useState(loan?.returned_on ?? '');
  const [notes, setNotes] = useState(loan?.notes ?? '');
  const [saving, setSaving] = useState(false);

  const save = async (e) => {
    e.preventDefault();
    if (!borrower.trim() || !lentOn || saving) return;
    if (editing && loan.returned_on && returnedOn && returnedOn < lentOn) {
      toast('A devolução não pode ser antes da data do empréstimo.', 'err');
      return;
    }
    setSaving(true);
    const body = {
      borrower: borrower.trim(),
      lent_on: lentOn,
      notes: notes.trim() || null,
      ...(editing && loan.returned_on ? { returned_on: returnedOn || null } : {}),
    };
    const result = await act(
      () => (editing
        ? api(`/loans/${loan.id}`, { method: 'PATCH', body })
        : api(`/books/${encodeURIComponent(book.id)}/loans`, { method: 'POST', body })),
      editing ? 'Empréstimo atualizado.' : 'Empréstimo registrado.',
    );
    setSaving(false);
    if (result) {
      refreshLoanCaches(book.id);
      onClose();
    }
  };

  const reopen = async () => {
    if (!borrower.trim() || !lentOn || saving) return;
    setSaving(true);
    const body = {
      borrower: borrower.trim(),
      lent_on: lentOn,
      notes: notes.trim() || null,
      returned_on: null,
    };
    const ok = await act(
      () => api(`/loans/${loan.id}`, { method: 'PATCH', body }),
      'Empréstimo reaberto.',
    );
    setSaving(false);
    if (ok) {
      refreshLoanCaches(book.id);
      onClose();
    }
  };

  const remove = async () => {
    if (saving || !confirm('Apagar este registro de empréstimo?')) return;
    setSaving(true);
    const ok = await act(() => api(`/loans/${loan.id}`, { method: 'DELETE' }), 'Registro de empréstimo apagado.');
    setSaving(false);
    if (ok) {
      refreshLoanCaches(book.id);
      onClose();
    }
  };

  const canReopen = editing && !!loan.returned_on && !book.active_loan && (book.owned_formats || []).includes('physical');

  return html`<${Sheet} title=${editing ? 'Editar empréstimo' : 'Emprestar exemplar'} onClose=${onClose}>
    <form onSubmit=${save}>
      <div class="sheet-log-book">
        <${Cover} book=${book} />
        <div><div class="t">${book.title}</div><div class="muted" style="font-size:14px">${authorLine(book)}</div></div>
      </div>

      <label class="field">
        <span>Para quem</span>
        <input class="input" required maxlength="120" autofocus=${!editing} placeholder="Nome de quem pegou o livro" value=${borrower} onInput=${(e) => setBorrower(e.target.value)} />
      </label>

      <${DateChoiceField}
        label="Emprestado em"
        groupLabel="Quando emprestou"
        inputLabel="Data do empréstimo"
        value=${lentOn}
        onChange=${setLentOn}
        today=${today}
        yesterday=${yesterday}
        max=${loan?.lent_on && loan.lent_on > today ? loan.lent_on : today}
        required=${true} />

      ${editing && loan.returned_on && html`<label class="field">
        <span>Devolvido em</span>
        <input class="input" type="date" required min=${lentOn} max=${loan.returned_on > today ? loan.returned_on : today} value=${returnedOn} onInput=${(e) => setReturnedOn(e.target.value)} />
      </label>`}

      <label class="field">
        <span>Observação (opcional)</span>
        <textarea class="input" rows="3" maxlength="500" placeholder="Ex.: combinado devolver no próximo encontro." value=${notes} onInput=${(e) => setNotes(e.target.value)}></textarea>
      </label>

      ${canReopen && html`<button type="button" class="btn block" style="margin-top:16px" disabled=${saving || !borrower.trim() || !lentOn} onClick=${reopen}><${Icon.loan} /> Desfazer devolução</button>`}
      ${editing && html`<button type="button" class="btn danger block" style=${canReopen ? 'margin-top:8px' : 'margin-top:18px'} disabled=${saving} onClick=${remove}><${Icon.trash} /> Apagar registro</button>`}
      <div class="sticky-save">
        <button class="btn primary block" disabled=${saving || !borrower.trim() || !lentOn || (editing && loan.returned_on && !returnedOn)}>
          ${saving ? 'Salvando…' : editing ? 'Salvar alterações' : 'Registrar empréstimo'}
        </button>
      </div>
    </form>
  <//>`;
}
