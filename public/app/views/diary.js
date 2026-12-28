import { html, useEffect, useMemo, useRef, useState } from '/vendor/htm-preact.js';
import { invalidate, localDate, monthName, num, parseDate, plural, useFetch } from '../lib.js';
import { durationText } from '../timer.js';
import { Cover, ErrorBox, Icon, Stars } from '../ui.js';

const WEEKDAYS = [
  ['dom', 'domingo'], ['seg', 'segunda-feira'], ['ter', 'terça-feira'], ['qua', 'quarta-feira'],
  ['qui', 'quinta-feira'], ['sex', 'sexta-feira'], ['sáb', 'sábado'],
];

function monthStart(month) {
  return new Date(`${month}-01T00:00:00Z`);
}

function shiftMonth(month, offset) {
  const date = monthStart(month);
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.toISOString().slice(0, 7);
}

function entryDate(entry) {
  return entry.finished_on || entry.on_day;
}

function progressSummary(entry) {
  const pageText = `pág. ${num(entry.page)}${entry.book?.pages ? ` de ${num(entry.book.pages)}` : ''}`;
  const parts = [pageText];
  if (entry.pages_read > 0) {
    parts.push(`+${num(entry.pages_read)} ${entry.pages_read === 1 ? 'pág.' : 'págs.'}`);
  } else if (entry.book?.pages > 0 && entry.page > 0) {
    parts.push(`${Math.min(100, Math.round((entry.page / entry.book.pages) * 100))}%`);
  }
  if (entry.duration_seconds > 0) {
    const dur = durationText(entry.duration_seconds);
    if (dur) parts.push(dur);
  }
  return parts.join(' · ');
}

function CalendarDayDetail({ date, finishes, progress, onClose, open }) {
  const { d, m, weekday } = parseDate(date);
  return html`<section class="calendar-detail" id="calendar-day-detail" aria-live="polite">
    <div class="calendar-detail-head">
      <h4>${d} de ${monthName(m).toLowerCase()} <small>${weekday}</small></h4>
      <button type="button" class="icon-btn calendar-detail-close" aria-label="Fechar resumo do dia" onClick=${onClose}><${Icon.close} /></button>
    </div>
    ${finishes.length === 0 && progress.length === 0
      ? html`<p class="muted" style="font-size:13px">Progresso registrado neste dia.</p>`
      : html`<div class="calendar-detail-list">
        ${finishes.map(({ id, book, guide_id, guide_title, issues_count, pending }) => {
          const isGuide = !!guide_id;
          const href = isGuide ? `/quadrinhos/guia/${guide_id}` : `/livro/${encodeURIComponent(book.id)}`;
          const meta = isGuide
            ? `${guide_title}${issues_count > 1 ? ` · ${plural(issues_count, 'edição', 'edições')}` : ''}`
            : (book.media_type === 'comic' ? 'Quadrinho concluído' : 'Livro concluído');
          return html`<a key=${`finish:${id}`} class=${`calendar-detail-item ${pending ? 'pending' : ''}`} href=${href} onClick=${isGuide ? undefined : open(book)}>
            <${Cover} book=${book} />
            <div style="min-width:0">
              <div class="calendar-detail-title">${book.title}</div>
              <div class="calendar-detail-meta">${meta}</div>
              ${pending && html`<div class="muted" style="font-size:12px;margin-top:2px">aguardando sincronização</div>`}
            </div>
            <span class="calendar-detail-mark" title="Concluído" aria-label="Concluído"><${Icon.check} /></span>
          </a>`;
        })}
        ${progress.map((entry) => {
          const isComic = entry.book?.media_type === 'comic';
          const guideLabel = entry.guides?.length ? entry.guides.map((g) => g.title).join(' · ') : null;
          return html`<a key=${entry.id} class=${`calendar-detail-item calendar-detail-progress ${entry.pending ? 'pending' : ''}`} href=${`/livro/${encodeURIComponent(entry.book.id)}`} onClick=${open(entry.book)}>
            <${Cover} book=${entry.book} />
            <div style="min-width:0">
              <div class="calendar-detail-title">${entry.book.title}</div>
              ${isComic && html`<div class="diary-comic-meta">
                <span class="diary-hq-tag">HQ</span>
                ${guideLabel
                  ? html`<span>${guideLabel}</span>`
                  : (entry.book.publisher && html`<span>${entry.book.publisher}</span>`)}
              </div>`}
              <div class="calendar-detail-meta">${progressSummary(entry)}</div>
              ${entry.pending && html`<div class="muted" style="font-size:12px;margin-top:2px">aguardando sincronização</div>`}
            </div>
            <span class="calendar-detail-mark" title="Página anotada" aria-label="Página anotada"><${Icon.open} /></span>
          </a>`;
        })}
      </div>`}
  </section>`;
}

function CalendarGrid({ month, open }) {
  const [selectedDay, setSelectedDay] = useState(null);
  const gridRef = useRef(null);
  const { data, error } = useFetch(`/diary/calendar?month=${month}`);
  if (!data) return error
    ? html`<${ErrorBox} error=${error} onRetry=${invalidate} />`
    : html`<p class="calendar-status muted" role="status">Carregando calendário…</p>`;

  const first = monthStart(month);
  const start = first.getUTCDay();
  first.setUTCMonth(first.getUTCMonth() + 1, 0);
  const days = first.getUTCDate();
  const weeks = Math.ceil((start + days) / 7);
  const today = localDate();
  const progressByDay = new Map();
  for (const entry of data.progress || []) {
    if (!progressByDay.has(entry.on_day)) progressByDay.set(entry.on_day, []);
    progressByDay.get(entry.on_day).push(entry);
  }
  const progressDays = new Set(data.progress_days || []);
  for (const day of progressByDay.keys()) progressDays.add(day);
  const finishes = new Map();
  for (const entry of data.finishes) {
    if (!finishes.has(entry.finished_on)) finishes.set(entry.finished_on, []);
    finishes.get(entry.finished_on).push(entry);
  }
  const activeDay = selectedDay && (finishes.has(selectedDay) || progressDays.has(selectedDay)) ? selectedDay : null;
  const closeDetail = () => {
    const dayToFocus = activeDay;
    setSelectedDay(null);
    if (dayToFocus) {
      gridRef.current?.querySelector(`.calendar-day-btn[data-date="${dayToFocus}"]`)?.focus();
    }
  };

  return html`<div ref=${gridRef}>
    <table class="diary-calendar" aria-labelledby="diary-calendar-month">
      <thead><tr>${WEEKDAYS.map(([short, full]) => html`<th key=${short} scope="col" aria-label=${full}>${short}</th>`)}</tr></thead>
      <tbody>
        ${Array.from({ length: weeks }, (_, week) => html`<tr key=${week}>
          ${WEEKDAYS.map(([weekday], column) => {
            const day = week * 7 + column - start + 1;
            if (day < 1 || day > days) return html`<td key=${weekday} class="calendar-blank"></td>`;
            const date = `${month}-${String(day).padStart(2, '0')}`;
            const dayFinishes = finishes.get(date) || [];
            const dayProgress = progressByDay.get(date) || [];
            const hasProgress = progressDays.has(date);
            const hasActivity = dayFinishes.length > 0 || hasProgress;
            const isSelected = activeDay === date;
            const toggleDay = () => setSelectedDay((cur) => (cur === date ? null : date));
            const summaryParts = [];
            if (dayFinishes.length) summaryParts.push(plural(dayFinishes.length, 'conclusão', 'conclusões'));
            if (dayProgress.length) {
              const hasComicProgress = dayProgress.some((p) => p.book?.media_type === 'comic');
              summaryParts.push(hasComicProgress
                ? plural(dayProgress.length, 'obra com progresso', 'obras com progresso')
                : plural(dayProgress.length, 'livro com progresso', 'livros com progresso'));
            } else if (hasProgress) {
              summaryParts.push('progresso registrado');
            }
            const titleText = dayProgress.length
              ? dayProgress.map((p) => `${p.book.title}: pág. ${num(p.page)}`).join(' · ')
              : (hasProgress ? 'Progresso registrado' : undefined);
            const tdClass = [hasActivity ? 'calendar-active' : '', isSelected ? 'calendar-selected' : ''].filter(Boolean).join(' ') || undefined;

            return html`<td key=${weekday} class=${tdClass}
              onClick=${hasActivity ? (e) => { if (!e.target?.closest?.('a, button')) toggleDay(); } : undefined}>
              <div class="calendar-day">
                ${hasActivity
                  ? html`<button type="button" class="calendar-day-btn"
                      data-date=${date}
                      aria-expanded=${isSelected}
                      aria-controls="calendar-day-detail"
                      aria-label=${`${day} de ${monthName(first.getUTCMonth()).toLowerCase()}: ${summaryParts.join(', ')}`}
                      title=${titleText}
                      onClick=${toggleDay}>
                    <time datetime=${date} aria-current=${date === today ? 'date' : undefined}>${day}</time>
                    ${hasProgress && html`<span class="calendar-dot" aria-hidden="true"></span>`}
                  </button>`
                  : html`<time datetime=${date} aria-current=${date === today ? 'date' : undefined}>${day}</time>`}
              </div>
              ${dayFinishes.map(({ id, book, guide_id }) => (guide_id
                ? html`<a key=${id} class="calendar-cover" href=${`/quadrinhos/guia/${guide_id}`}
                    aria-label=${`Quadrinho lido: ${book.title}`} title=${book.title}>
                  <${Cover} book=${book} />
                </a>`
                : html`<a key=${id} class="calendar-cover" href=${`/livro/${encodeURIComponent(book.id)}`}
                    onClick=${open(book)} aria-label=${`${book.media_type === 'comic' ? 'Quadrinho terminado' : 'Livro terminado'}: ${book.title}`} title=${book.title}>
                  <${Cover} book=${book} />
                </a>`))}
            </td>`;
          })}
        </tr>`)}
      </tbody>
    </table>
    ${activeDay && html`<${CalendarDayDetail}
      date=${activeDay}
      finishes=${finishes.get(activeDay) || []}
      progress=${progressByDay.get(activeDay) || []}
      onClose=${closeDetail}
      open=${open} />`}
  </div>`;
}

function DiaryCalendar({ month, setMonth, open }) {
  const date = monthStart(month);
  return html`<div class="calendar">
    <div class="calendar-nav">
      <button class="icon-btn" aria-label="Mês anterior" disabled=${month === '0001-01'} onClick=${() => setMonth(shiftMonth(month, -1))}><${Icon.back} /></button>
      <h3 id="diary-calendar-month" aria-live="polite">${monthName(date.getUTCMonth())} de ${date.getUTCFullYear()}</h3>
      <button class="icon-btn" aria-label="Próximo mês" disabled=${month === '9999-12'} onClick=${() => setMonth(shiftMonth(month, 1))}><${Icon.chevron} /></button>
    </div>
    <${CalendarGrid} key=${month} month=${month} open=${open} />
    <p class="calendar-legend"><span class="calendar-dot" aria-hidden="true"></span> Progresso registrado · toque no dia para ver detalhes</p>
  </div>`;
}

// O diário mora embaixo da estante: a estante mostra os melhores, o diário mostra os mais recentes.
export function DiarySection({ onOpen, focus }) {
  const [year, setYear] = useState(null);
  const [{ calendar, month, onlyFinishes = false }, setDiary] = useState(() => ({
    calendar: false,
    month: localDate().slice(0, 7),
    onlyFinishes: false,
    ...(history.state?.diary || {}),
  }));
  const { data, error } = useFetch(calendar ? null : `/diary${year ? `?year=${year}` : ''}`);
  const ref = useRef(null);
  const focused = useRef(false);
  const ready = calendar || Boolean(data || error);

  const updateDiary = (next) => {
    history.replaceState({ ...history.state, diary: next }, '');
    setDiary(next);
  };

  useEffect(() => {
    if (data && year !== null && !data.years?.includes(year)) setYear(null);
  }, [data, year]);

  // Quem chega por /diario cai direto aqui.
  useEffect(() => {
    if (!focus || !ready || focused.current) return;
    focused.current = true;
    requestAnimationFrame(() => ref.current?.scrollIntoView({ block: 'start' }));
  }, [focus, ready]);

  const allEntries = data?.entries || [];
  const hasProgress = useMemo(() => allEntries.some((e) => e.entry_type === 'progress'), [allEntries]);
  const visibleEntries = useMemo(
    () => (onlyFinishes ? allEntries.filter((e) => e.entry_type !== 'progress') : allEntries),
    [allEntries, onlyFinishes],
  );
  const finishCount = useMemo(
    () => visibleEntries.filter((e) => e.entry_type !== 'progress').length,
    [visibleEntries],
  );
  const progressCount = visibleEntries.length - finishCount;

  const groups = useMemo(() => {
    const map = new Map();
    for (const entry of visibleEntries) {
      const { y, m } = parseDate(entryDate(entry));
      const key = `${y}-${m}`;
      if (!map.has(key)) map.set(key, { key, y, m, entries: [] });
      map.get(key).entries.push(entry);
    }
    return [...map.values()];
  }, [visibleEntries]);

  const open = (book) => (e) => {
    if (!onOpen || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    e.preventDefault();
    onOpen(book, e.currentTarget.querySelector('.cover'), 'cover', e.currentTarget);
  };

  const headSummary = finishCount > 0
    ? plural(finishCount, 'leitura', 'leituras')
    : (progressCount > 0 ? plural(progressCount, 'anotação de página', 'anotações de página') : null);

  return html`<section class="section diary-section" id="diario" ref=${ref} aria-labelledby="diario-title">
    <div class="section-head">
      <h2 class="section-title" id="diario-title">Diário</h2>
      ${!calendar && headSummary && html`<span class="muted" style="font-size:14px">${headSummary}</span>`}
    </div>
    <div class="diary-toolbar">
      <div class="chips diary-views" role="group" aria-label="Visualização do diário">
        <button class=${`chip ${calendar ? '' : 'on'}`} aria-pressed=${!calendar} onClick=${() => updateDiary({ calendar: false, month, onlyFinishes })}>Lista</button>
        <button class=${`chip ${calendar ? 'on' : ''}`} aria-pressed=${calendar} onClick=${() => updateDiary({ calendar: true, month, onlyFinishes })}>Calendário</button>
      </div>
      ${!calendar && (hasProgress || onlyFinishes) && html`<div class="seg seg-compact diary-filter" role="group" aria-label="Tipo de registro">
        <button type="button" class=${!onlyFinishes ? 'on' : ''} aria-pressed=${!onlyFinishes} onClick=${() => updateDiary({ calendar: false, month, onlyFinishes: false })}>Todas</button>
        <button type="button" class=${onlyFinishes ? 'on' : ''} aria-pressed=${onlyFinishes} onClick=${() => updateDiary({ calendar: false, month, onlyFinishes: true })}>Concluídas</button>
      </div>`}
    </div>
    ${calendar ? html`<${DiaryCalendar} month=${month} setMonth=${(next) => updateDiary({ calendar: true, month: next, onlyFinishes })} open=${open} />` : html`
      ${(data?.years?.length > 1 || year !== null) && html`<div class="chips" role="group" aria-label="Ano">
        <button class=${`chip ${!year ? 'on' : ''}`} aria-pressed=${!year} onClick=${() => setYear(null)}>Tudo</button>
        ${(data?.years || []).map((y) => html`<button key=${y} class=${`chip ${year === y ? 'on' : ''}`} aria-pressed=${year === y} onClick=${() => setYear(y)}>${y}</button>`)}
      </div>`}

      ${error && !data && html`<${ErrorBox} error=${error} onRetry=${invalidate} />`}
      ${data && !allEntries.length && html`<p class="muted" style="font-size:14px">Cada leitura terminada ou página anotada vira uma linha aqui.</p>`}
      ${data && allEntries.length > 0 && !visibleEntries.length && html`<p class="muted" style="font-size:14px">Nenhuma leitura concluída neste período.</p>`}

      <div>
        ${groups.map((g) => {
          const monthFinishes = g.entries.filter((e) => e.entry_type !== 'progress');
          const monthProgressCount = g.entries.length - monthFinishes.length;
          const hasComics = monthFinishes.some((e) => e.book?.media_type === 'comic' || e.guide_id);
          const monthCount = monthFinishes.length > 0
            ? (hasComics ? plural(monthFinishes.length, 'leitura', 'leituras') : plural(monthFinishes.length, 'livro', 'livros'))
            : plural(monthProgressCount, 'anotação', 'anotações');
          return html`<section key=${g.key}>
          <h3 class="month-head">${monthName(g.m)} ${g.y} <small>${monthCount}</small></h3>
          ${g.entries.map((entry) => {
            const { d, weekday } = parseDate(entryDate(entry));
            const isProgress = entry.entry_type === 'progress';
            const isGuide = !!entry.guide_id;
            const isComic = isGuide || entry.book?.media_type === 'comic';
            const href = isGuide ? `/quadrinhos/guia/${entry.guide_id}` : `/livro/${encodeURIComponent(entry.book.id)}`;
            const guideLabel = isGuide
              ? `${entry.guide_title}${entry.issues_count > 1 ? ` · ${plural(entry.issues_count, 'edição', 'edições')}` : ''}`
              : (entry.guides?.length ? entry.guides.map((g) => g.title).join(' · ') : null);
            if (isProgress) {
              return html`<a key=${entry.id} class=${`diary-row diary-row-progress ${entry.pending ? 'pending' : ''}`} href=${href} onClick=${open(entry.book)}>
                <div class="diary-day">${d}<small>${weekday}</small></div>
                <div class="diary-progress-cover"><${Cover} book=${entry.book} /></div>
                <div style="min-width:0">
                  <div class="diary-title">${entry.book.title}</div>
                  ${isComic && html`<div class="diary-comic-meta">
                    <span class="diary-hq-tag">HQ</span>
                    ${guideLabel
                      ? html`<span>${guideLabel}</span>`
                      : (entry.book.publisher && html`<span>${entry.book.publisher}</span>`)}
                  </div>`}
                  <div class="diary-progress-meta">${progressSummary(entry)}</div>
                  ${entry.pending && html`<div class="muted" style="font-size:12px;margin-top:2px">aguardando sincronização</div>`}
                </div>
                <div class="diary-marks">
                  <span class="diary-progress-mark" title="Página anotada" aria-label="Página anotada"><${Icon.open} /></span>
                </div>
              </a>`;
            }
            return html`<a key=${entry.id} class=${`diary-row ${entry.pending ? 'pending' : ''}`} href=${href} onClick=${isGuide ? undefined : open(entry.book)}>
              <div class="diary-day">${d}<small>${weekday}</small></div>
              <${Cover} book=${entry.book} />
              <div style="min-width:0">
                <div class="diary-title">${entry.book.title}</div>
                ${isComic && html`<div class="diary-comic-meta">
                  <span class="diary-hq-tag">HQ</span>
                  ${guideLabel
                    ? html`<span>${guideLabel}</span>`
                    : (entry.book.publisher && html`<span>${entry.book.publisher}</span>`)}
                </div>`}
                <${Stars} value=${entry.rating} size=${13} />
                ${entry.pending && html`<div class="muted" style="font-size:12px;margin-top:2px">aguardando sincronização</div>`}
              </div>
              <div class="diary-marks">
                ${entry.reread && html`<span title="Releitura" aria-label="Releitura"><${Icon.reread} /></span>`}
                ${entry.review && html`<span title="Com resenha" aria-label="Com resenha"><${Icon.note} /></span>`}
              </div>
            </a>`;
          })}
        </section>`;
        })}
      </div>
    `}
  </section>`;
}
