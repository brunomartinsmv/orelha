// Fila local em IndexedDB e projeção otimista para ações essenciais offline
// (progresso de página, trechos, alteração na estante e registros no diário).

const TRANSIENT_STATUSES = new Set([408, 429, 502, 503, 504]);

function normalizeReview(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  return trimmed ? trimmed.slice(0, 20_000) : null;
}

function yearOf(iso) {
  return iso ? String(iso).slice(0, 4) : null;
}

function logOrderKey(log) {
  return log.finished_on || log.created_at || '';
}

function sortLogs(logs) {
  return [...logs].sort((a, b) => {
    const ka = logOrderKey(a);
    const kb = logOrderKey(b);
    if (ka !== kb) return kb.localeCompare(ka);
    if (!!a.pending !== !!b.pending) return a.pending ? -1 : 1;
    return String(b.id).localeCompare(String(a.id), undefined, { numeric: true });
  });
}

function deriveBookFromLogs(book, logs) {
  const ordered = sortLogs(logs);
  const rated = ordered.find((l) => l.rating != null);
  let lastFinished = null;
  for (const l of ordered) {
    if (l.finished_on && (!lastFinished || l.finished_on > lastFinished)) lastFinished = l.finished_on;
  }
  return {
    ...book,
    rating: rated ? rated.rating : null,
    last_finished: lastFinished,
  };
}

function pendingLogRow(op, book = null) {
  const p = op.payload || {};
  const base = book || op.book_snapshot;
  return {
    id: `pending:${op.op_id}`,
    op_id: op.op_id,
    book_id: op.book_id,
    finished_on: p.finished_on ?? null,
    started_on: p.started_on || base?.started_on || null,
    rating: p.rating ?? null,
    review: normalizeReview(p.review),
    spoilers: !!p.spoilers,
    reread: !!p.reread,
    format: p.format ?? null,
    created_at: op.created_at,
    pending: true,
  };
}

function applyUpdateLogRow(existing, op) {
  const p = op.payload || {};
  return {
    ...existing,
    finished_on: p.finished_on ?? null,
    started_on: p.started_on ?? null,
    rating: p.rating ?? null,
    review: normalizeReview(p.review),
    spoilers: !!p.spoilers,
    reread: !!p.reread,
    format: p.format ?? null,
  };
}

function applyUpdateQuoteRow(existing, op) {
  return { ...existing, text: String(op.payload.text || '').trim().slice(0, 5000), page: op.payload.page ?? null };
}

function mapIfChanged(list, fn) {
  let changed = false;
  const next = list.map((item) => {
    const updated = fn(item);
    if (updated !== item) changed = true;
    return updated;
  });
  return changed ? next : list;
}

function patchQuoteList(quotes, op, patch) {
  return Array.isArray(quotes) ? mapIfChanged(quotes, (q) => (q.id === op.target_id ? patch(q) : q)) : quotes;
}

// A tela inicial pode estar mostrando justamente o trecho editado ou apagado.
function applyQuoteOpToHome(data, op) {
  if (!data?.quote || data.quote.quote_id !== op.target_id) return data;
  if (op.kind === 'delete_quote') return { ...data, quote: null };
  return { ...data, quote: applyUpdateQuoteRow(data.quote, op) };
}

const VOLUME_COMIC_FORMATS = new Set(['tpb', 'hardcover', 'omnibus', 'graphic_novel', 'manga']);

function isComicOp(op, serverResult = null) {
  const media = serverResult?.media_type ?? serverResult?.book?.media_type ?? op?.book_snapshot?.media_type;
  return media === 'comic';
}

function isVolumeComicOp(op, serverResult = null) {
  if (!isComicOp(op, serverResult)) return false;
  const fmt = serverResult?.comic_format ?? serverResult?.book?.comic_format ?? op?.book_snapshot?.comic_format;
  return VOLUME_COMIC_FORMATS.has(fmt);
}

function isIssueComicOp(op, serverResult = null) {
  if (!isComicOp(op, serverResult)) return false;
  const fmt = serverResult?.comic_format ?? serverResult?.book?.comic_format ?? op?.book_snapshot?.comic_format;
  return fmt === 'issue';
}

export function bookSnapshot(book) {
  if (!book) return null;
  return {
    id: book.id,
    ol_key: book.ol_key ?? null,
    media_type: book.media_type === 'comic' ? 'comic' : 'book',
    comic_format: book.comic_format ?? null,
    publisher: book.publisher ?? null,
    issues_count: book.issues_count ?? null,
    current_issue: book.current_issue ?? null,
    title: book.title ?? '',
    original_title: book.original_title ?? null,
    subtitle: book.subtitle ?? null,
    authors: Array.isArray(book.authors) ? [...book.authors] : [],
    year: book.year ?? null,
    pages: book.pages ?? null,
    isbn: book.isbn ?? null,
    color: book.color ?? null,
    cover: book.cover ?? null,
    source: book.source ?? null,
    status: book.status ?? null,
    liked: !!book.liked,
    current_page: book.current_page ?? null,
    started_on: book.started_on ?? null,
    owned_formats: Array.isArray(book.owned_formats) ? [...book.owned_formats] : [],
    active_loan: book.active_loan ? { ...book.active_loan } : null,
    rating: book.rating ?? null,
    last_finished: book.last_finished ?? null,
    ...(Array.isArray(book.genres) ? { genres: [...book.genres] } : {}),
  };
}

function readingChanged(previous, next) {
  return previous.status !== next.status || previous.started_on !== next.started_on;
}

function withoutStaleEstimate(previous, next, kind) {
  if (next.reading_estimate && (kind === 'progress' || readingChanged(previous, next) || previous.current_page !== next.current_page)) {
    return { ...next, reading_estimate: null };
  }
  return next;
}

export function applyBookOp(book, op) {
  if (!book || !op || op.book_id !== book.id) return book;
  if (op.kind === 'progress') {
    if (op.payload.duration_seconds && book.status === 'read') return book;
    return withoutStaleEstimate(book, {
      ...book,
      status: 'reading',
      current_page: op.payload.page,
      started_on: (book.status === 'read' ? null : book.started_on) || op.payload.on_day || null,
    }, op.kind);
  }
  if (op.kind === 'shelf') {
    const next = { ...book };
    if (op.payload.status !== undefined) {
      const status = op.payload.status;
      next.status = status;
      if (status === 'reading') {
        next.started_on = (book.status === 'read' ? null : book.started_on) || op.payload.on_day || null;
      } else if (status === 'want' || status === null) {
        next.started_on = null;
      }
      if (status !== 'reading' && status !== 'dropped') {
        next.current_page = null;
        if ('current_issue' in next) next.current_issue = null;
      }
    }
    if (op.payload.liked !== undefined) next.liked = !!op.payload.liked;
    if (op.payload.started_on !== undefined) next.started_on = op.payload.started_on;
    if (op.payload.owned_formats !== undefined) next.owned_formats = [...op.payload.owned_formats];
    return withoutStaleEstimate(book, next, op.kind);
  }
  if (op.kind === 'log') {
    const finished = op.payload?.finished_on ?? null;
    const nextFinished = finished && (!book.last_finished || finished > book.last_finished)
      ? finished
      : (book.last_finished ?? null);
    const nextRating = op.payload?.rating != null
      ? ((!book.last_finished || !finished || finished >= book.last_finished) ? op.payload.rating : book.rating)
      : (book.rating ?? null);
    return withoutStaleEstimate(book, {
      ...book,
      status: 'read',
      current_page: null,
      ...('current_issue' in book ? { current_issue: null } : {}),
      started_on: null,
      rating: nextRating,
      last_finished: nextFinished,
      ...(op.payload?.liked !== undefined ? { liked: !!op.payload.liked } : {}),
    }, op.kind);
  }
  if (op.kind === 'update_log') {
    const next = { ...book };
    const prevRating = op.meta?.prev_rating ?? null;
    const nextRating = op.payload?.rating ?? null;
    if (typeof op.meta?.is_latest_rated === 'boolean') {
      if (op.meta.is_latest_rated) {
        next.rating = nextRating !== null ? nextRating : (op.meta.fallback_rating ?? null);
      } else if (op.meta.was_latest_rated) {
        next.rating = op.meta.fallback_rating ?? null;
      }
    } else if (book.rating === prevRating || book.rating == null) {
      next.rating = nextRating;
    }
    const finished = op.payload?.finished_on ?? null;
    if (op.meta && 'other_last_finished' in op.meta) {
      const other = op.meta.other_last_finished ?? null;
      next.last_finished = finished && (!other || finished > other) ? finished : other;
    } else if (finished && (!book.last_finished || finished > book.last_finished)) {
      next.last_finished = finished;
    } else if (op.meta?.prev_finished_on && book.last_finished === op.meta.prev_finished_on && finished !== op.meta.prev_finished_on) {
      next.last_finished = finished;
    }
    return next;
  }
  if (op.kind === 'delete_log') {
    if (op.meta?.remaining_logs === 0) {
      return withoutStaleEstimate(book, {
        ...book,
        status: book.status === 'read' ? null : book.status,
        rating: null,
        last_finished: null,
      }, op.kind);
    }
    if (op.meta && op.meta.remaining_logs > 0) {
      const hasFallbackRating = 'fallback_rating' in op.meta;
      const hasOtherFinished = 'other_last_finished' in op.meta;
      if (hasFallbackRating || hasOtherFinished) {
        const nextRating = hasFallbackRating ? (op.meta.fallback_rating ?? null) : book.rating;
        const nextFinished = hasOtherFinished ? (op.meta.other_last_finished ?? null) : book.last_finished;
        if (nextRating === book.rating && nextFinished === book.last_finished) return book;
        return {
          ...book,
          rating: nextRating,
          last_finished: nextFinished,
        };
      }
    }
    return book;
  }
  return book;
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseApiPath(path) {
  if (!path) return null;
  const qIndex = path.indexOf('?');
  const pathname = qIndex === -1 ? path : path.slice(0, qIndex);
  const search = qIndex === -1 ? '' : path.slice(qIndex + 1);
  if (pathname === '/home') return { route: 'home' };
  if (pathname === '/diary') return { route: 'diary', year: new URLSearchParams(search).get('year') || null };
  if (pathname === '/diary/calendar') return { route: 'calendar', month: new URLSearchParams(search).get('month') };
  if (pathname === '/quotes') return { route: 'quotes' };
  if (pathname === '/profile') return { route: 'profile' };
  if (pathname === '/shelf') {
    const params = new URLSearchParams(search);
    return { route: 'shelf', status: params.get('status') || 'all', q: params.get('q') || '' };
  }
  if (pathname === '/comics/shelf') {
    const params = new URLSearchParams(search);
    return { route: 'comic_shelf', status: params.get('status') || 'all', q: params.get('q') || '' };
  }
  if (pathname === '/collections') return { route: 'collections' };
  const colMatch = pathname.match(/^\/collections\/(\d+)$/);
  if (colMatch) return { route: 'collection', collectionId: colMatch[1] };
  const bookMatch = pathname.match(/^\/books\/([^/]+)$/);
  if (bookMatch) return { route: 'book', bookId: safeDecode(bookMatch[1]) };
  return null;
}

export function isProjectedPath(path) {
  return !!parseApiPath(path);
}

function sortReading(books) {
  return [...books].sort((a, b) => {
    const aNull = !a.started_on;
    const bNull = !b.started_on;
    if (aNull !== bNull) return aNull ? 1 : -1;
    if (a.started_on !== b.started_on) return (b.started_on || '').localeCompare(a.started_on || '');
    return (a.title || '').localeCompare(b.title || '');
  });
}

function sortQuotes(quotes) {
  return [...quotes].sort((a, b) => {
    const ap = a.page ?? 999999;
    const bp = b.page ?? 999999;
    if (ap !== bp) return ap - bp;
    return String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
  });
}

function mergeConfirmedBook(existing, serverResult, kind) {
  if (!existing) return serverResult;
  return withoutStaleEstimate(existing, {
    ...existing,
    ...serverResult,
    genres: serverResult.genres ?? existing.genres,
  }, kind);
}

function patchBookPage(data, book, entry) {
  const progress = readingChanged(data.book, book) ? [] : (data.progress || []);
  if (!entry || progress.some((row) => row.id === entry.id || (entry.pending && row.confirmed_op_id === entry.op_id))) {
    return { ...data, book, progress };
  }
  const index = progress.findIndex((row) => row.on_day < entry.on_day ||
    (row.on_day === entry.on_day && (entry.pending || (!row.pending && row.id < entry.id))));
  const next = [...progress];
  next.splice(index < 0 ? next.length : index, 0, entry);
  return { ...data, book, progress: next };
}

function applyBookToHome(data, bookId, updateFn) {
  if (!data || !Array.isArray(data.reading)) return data;
  const current = data.reading.find((b) => b.id === bookId) || null;
  const updated = updateFn(current);
  if (!updated) return data;

  const rest = data.reading.filter((b) => b.id !== bookId);
  const nextReading = updated.status === 'reading' ? sortReading([...rest, updated]) : rest;
  const hasBooks = data.has_books || (updated.status !== null && updated.status !== undefined);
  return { ...data, reading: nextReading, has_books: hasBooks };
}

function applyComicToHome(data, bookId, updateFn) {
  if (!data?.comics || !Array.isArray(data.comics.reading)) return data;
  const current = data.comics.reading.find((b) => b.id === bookId) || null;
  const updated = updateFn(current);
  if (!updated) return data;

  const rest = data.comics.reading.filter((b) => b.id !== bookId);
  const nextReading = updated.status === 'reading' ? sortReading([...rest, updated]) : rest;
  return { ...data, comics: { ...data.comics, reading: nextReading } };
}

function matchesShelfQuery(book, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  const title = (book.title || '').toLowerCase();
  const authors = (book.authors || []).join(' ').toLowerCase();
  const borrower = (book.active_loan?.borrower || '').toLowerCase();
  return title.includes(needle) || authors.includes(needle) || borrower.includes(needle);
}

function shouldAppearOnShelf(book, statusFilter) {
  if (statusFilter === 'lent') return !!book.active_loan;
  if (statusFilter && statusFilter !== 'all') return book.status === statusFilter;
  if (book.status !== null && book.status !== undefined) return true;
  if (book.owned_formats?.length > 0) return true;
  if (book.active_loan) return true;
  return book.rating != null || book.last_finished != null;
}

function adjustGoal(goal, delta) {
  if (!goal || !delta) return goal;
  return { ...goal, done: Math.max(0, (goal.done || 0) + delta) };
}

function hasLog(list, row) {
  return list.some((item) => item.id === row.id || (row.pending && item.confirmed_op_id === row.op_id));
}

function upsertLogList(list, row) {
  if (!Array.isArray(list)) return list;
  if (hasLog(list, row)) return list;
  return sortLogs([...list.filter((item) => item.id !== row.id), row]);
}

function upsertCalendarFinish(finishes, row) {
  if (!Array.isArray(finishes)) return finishes;
  if (hasLog(finishes, row)) return finishes;
  return [...finishes.filter((item) => item.id !== row.id), row].sort((a, b) => {
    if (a.finished_on !== b.finished_on) return a.finished_on.localeCompare(b.finished_on);
    return String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
  });
}

function addYearDesc(years, year) {
  if (!Array.isArray(years) || !year || years.includes(year)) return years;
  return [...years, year].sort((a, b) => b - a);
}

function removeYear(years, year) {
  if (!Array.isArray(years) || !year) return years;
  const target = String(year);
  if (!years.some((y) => String(y) === target)) return years;
  return years.filter((y) => String(y) !== target);
}

function adjustBookCollectionsRead(collections, delta) {
  if (!Array.isArray(collections) || !delta) return collections;
  return collections.map((c) => ({
    ...c,
    read: Math.max(0, Math.min(c.total ?? Infinity, (c.read || 0) + delta)),
  }));
}

function applyLogToHome(data, op, logRow) {
  if (!data) return data;
  const reading = Array.isArray(data.reading) ? data.reading.filter((b) => b.id !== op.book_id) : data.reading;
  const baseBook = (Array.isArray(data.reading) ? data.reading.find((b) => b.id === op.book_id) : null) || op.book_snapshot;
  const book = baseBook ? applyBookOp(baseBook, op) : null;
  let recent = data.recent;
  let goal = data.goal;
  const alreadyPresent = Array.isArray(recent) && hasLog(recent, logRow);
  if (logRow.finished_on && book && Array.isArray(recent) && !alreadyPresent) {
    recent = sortLogs([...recent.filter((r) => r.id !== logRow.id), { ...logRow, book }]).slice(0, 10);
  }
  if (!alreadyPresent && logRow.finished_on && goal && yearOf(logRow.finished_on) === String(goal.year)) {
    goal = adjustGoal(goal, 1);
  }
  return { ...data, reading, recent, goal, has_books: true };
}

function applyUpdateLogToHome(data, op, updatedRow) {
  if (!data) return data;
  let recent = data.recent;
  let recentChanged = false;
  if (Array.isArray(recent)) {
    const existing = recent.find((r) => r.id === op.target_id);
    if (updatedRow.finished_on) {
      const baseBook = existing?.book || op.book_snapshot;
      const book = baseBook ? applyBookOp(baseBook, op) : null;
      if (book) {
        const without = existing ? recent.filter((r) => r.id !== op.target_id) : recent;
        recent = sortLogs([...without, { ...(existing || {}), ...updatedRow, book }]).slice(0, 10);
        recentChanged = true;
      } else if (existing) {
        recent = recent.filter((r) => r.id !== op.target_id);
        recentChanged = true;
      }
    } else if (existing) {
      recent = recent.filter((r) => r.id !== op.target_id);
      recentChanged = true;
    }
  }
  let goal = data.goal;
  if (goal) {
    const goalYear = String(goal.year);
    const wasIn = yearOf(op.meta?.prev_finished_on) === goalYear;
    const isIn = yearOf(updatedRow.finished_on) === goalYear;
    if (!wasIn && isIn) goal = adjustGoal(goal, 1);
    else if (wasIn && !isIn) goal = adjustGoal(goal, -1);
  }
  if (!recentChanged && goal === data.goal) return data;
  return { ...data, recent, goal };
}

function applyDeleteLogToHome(data, op) {
  if (!data) return data;
  const filtered = Array.isArray(data.recent) ? data.recent.filter((r) => r.id !== op.target_id) : data.recent;
  const recentChanged = Array.isArray(data.recent) && filtered.length !== data.recent.length;
  let goal = data.goal;
  if (goal && yearOf(op.meta?.finished_on) === String(goal.year)) {
    goal = adjustGoal(goal, -1);
  }
  if (!recentChanged && goal === data.goal) return data;
  return { ...data, recent: recentChanged ? filtered : data.recent, goal };
}

function diaryEntryDate(entry) {
  return entry.finished_on || entry.on_day || entry.created_at || '';
}

function diaryEntryRank(entry) {
  return entry.entry_type === 'progress' ? 2 : entry.entry_type === 'guide' ? 1 : 0;
}

function sortDiaryEntries(entries) {
  return [...entries].sort((a, b) => {
    const ka = diaryEntryDate(a);
    const kb = diaryEntryDate(b);
    if (ka !== kb) return kb.localeCompare(ka);
    const ra = diaryEntryRank(a);
    const rb = diaryEntryRank(b);
    if (ra !== rb) return ra - rb;
    if (!!a.pending !== !!b.pending) return a.pending ? -1 : 1;
    if (a.entry_type === 'progress' && b.entry_type === 'progress') {
      return (b.progress_id ?? 0) - (a.progress_id ?? 0);
    }
    return String(b.id).localeCompare(String(a.id), undefined, { numeric: true });
  });
}

function sortCalendarProgress(entries) {
  return [...entries].sort((a, b) => (a.on_day !== b.on_day
    ? a.on_day.localeCompare(b.on_day)
    : (a.progress_id ?? 0) - (b.progress_id ?? 0)));
}

function hasConfirmedOp(entry, opId) {
  if (!entry || !opId) return false;
  if (entry.confirmed_op_id === opId) return true;
  return Array.isArray(entry.confirmed_op_ids) && entry.confirmed_op_ids.includes(opId);
}

function buildDiaryProgressRow(existing, op, book, { pending = false, progressId = null } = {}) {
  const day = op.payload.on_day;
  const page = op.payload.page;
  const alreadyApplied = hasConfirmedOp(existing, op.op_id) || existing?.op_id === op.op_id;
  let baseline = existing ? (existing.baseline_page ?? existing.from_page ?? null) : null;
  if (!existing) {
    if (op.payload.start_page != null) baseline = op.payload.start_page;
    else if (op.book_snapshot?.status === 'reading' && op.book_snapshot.current_page != null) {
      baseline = op.book_snapshot.current_page;
    }
  }
  const pagesRead = baseline != null && page > baseline ? page - baseline : null;
  const fromPage = pagesRead != null ? baseline : null;
  const durationSeconds = op.payload.duration_seconds
    ? (alreadyApplied ? (existing?.duration_seconds ?? op.payload.duration_seconds) : (existing?.duration_seconds || 0) + op.payload.duration_seconds)
    : (existing?.duration_seconds ?? null);
  const confirmedIds = !pending && op.op_id
    ? [...new Set([...(existing?.confirmed_op_ids || []), ...(existing?.confirmed_op_id ? [existing.confirmed_op_id] : []), op.op_id])]
    : existing?.confirmed_op_ids;
  const row = {
    ...(existing || {}),
    id: `progress:${op.book_id}:${day}`,
    entry_type: 'progress',
    progress_id: progressId ?? existing?.progress_id ?? null,
    on_day: day,
    page,
    baseline_page: baseline,
    from_page: fromPage,
    pages_read: pagesRead,
    duration_seconds: durationSeconds,
    book,
    ...(pending ? { op_id: op.op_id, pending: true } : { confirmed_op_id: op.op_id }),
    ...(confirmedIds?.length ? { confirmed_op_ids: confirmedIds } : {}),
  };
  if (!pending) {
    delete row.pending;
    delete row.op_id;
  }
  return row;
}

function hasDiaryFinishOnDay(entries, bookId, day) {
  return Array.isArray(entries) && entries.some((e) => (
    e.entry_type !== 'progress' && e.finished_on === day && (e.book?.id === bookId || e.book_id === bookId)
  ));
}

function applyProgressToDiary(data, yearFilter, op, { pending = false, serverResult = null, progressId = null } = {}) {
  const day = op.payload?.on_day;
  if (!data || !day) return data;
  if (hasDiaryFinishOnDay(data.entries, op.book_id, day)) return data;
  const y = Number(day.slice(0, 4));
  const years = addYearDesc(data.years, y);
  if (yearFilter && String(yearFilter) !== String(y)) return years === data.years ? data : { ...data, years };
  if (!Array.isArray(data.entries)) return years === data.years ? data : { ...data, years };
  const id = `progress:${op.book_id}:${day}`;
  const existing = data.entries.find((e) => e.id === id);
  if (hasConfirmedOp(existing, op.op_id)) return years === data.years ? data : { ...data, years };
  if (!pending && progressId != null && existing?.progress_id != null && progressId <= existing.progress_id) {
    return years === data.years ? data : { ...data, years };
  }
  const book = serverResult
    ? mergeConfirmedBook(existing?.book || op.book_snapshot, serverResult, 'progress')
    : (existing?.book ? applyBookOp(existing.book, op) : (op.book_snapshot ? applyBookOp(op.book_snapshot, op) : null));
  if (!book) return years === data.years ? data : { ...data, years };
  const row = buildDiaryProgressRow(existing, op, book, { pending, progressId });
  const entries = sortDiaryEntries([...data.entries.filter((e) => e.id !== id), row]);
  return { ...data, years, entries };
}

function applyLogToDiary(data, yearFilter, op, logRow) {
  if (!data || !logRow.finished_on) return data;
  const y = Number(logRow.finished_on.slice(0, 4));
  const years = addYearDesc(data.years, y);
  if (yearFilter && String(yearFilter) !== String(y)) return years === data.years ? data : { ...data, years };
  const book = op.book_snapshot ? applyBookOp(op.book_snapshot, op) : null;
  if (!book || !Array.isArray(data.entries)) return years === data.years ? data : { ...data, years };
  const progressId = `progress:${op.book_id}:${logRow.finished_on}`;
  const filtered = data.entries.filter((e) => e.id !== progressId);
  const hidProgress = filtered.length !== data.entries.length;
  const nextLog = { ...logRow, book, ...(hidProgress ? { has_hidden_progress: true } : {}) };
  const base = hasLog(filtered, logRow) ? filtered : sortDiaryEntries([...filtered.filter((e) => e.id !== logRow.id), nextLog]);
  const entriesChanged = base !== data.entries && (hidProgress || !hasLog(filtered, logRow));
  if (!entriesChanged && years === data.years) return data;
  return { ...data, years, entries: base };
}

function applyUpdateLogToDiary(data, yearFilter, op, updatedRow) {
  if (!data || !Array.isArray(data.entries)) return data;
  const existing = data.entries.find((e) => e.id === op.target_id);
  const prevYear = yearOf(existing?.finished_on ?? op.meta?.prev_finished_on);
  const nextYear = yearOf(updatedRow.finished_on);
  let years = data.years;
  let entries = data.entries;
  let entriesChanged = false;
  if (updatedRow.finished_on) {
    const y = Number(nextYear);
    years = addYearDesc(years, y);
    if (!yearFilter || String(yearFilter) === nextYear) {
      const baseBook = existing?.book || op.book_snapshot;
      const book = baseBook ? applyBookOp(baseBook, op) : null;
      if (book) {
        const progressId = `progress:${op.book_id}:${updatedRow.finished_on}`;
        const hidProgress = data.entries.some((e) => e.id === progressId);
        const sameDate = existing?.finished_on === updatedRow.finished_on;
        const without = data.entries.filter((e) => e.id !== op.target_id && e.id !== progressId);
        const nextRow = { ...(existing || {}), ...updatedRow, book };
        if (hidProgress || (sameDate && existing?.has_hidden_progress)) nextRow.has_hidden_progress = true;
        else delete nextRow.has_hidden_progress;
        entries = sortDiaryEntries([...without, nextRow]);
        entriesChanged = true;
      } else if (existing) {
        entries = data.entries.filter((e) => e.id !== op.target_id);
        entriesChanged = true;
      }
    } else if (existing) {
      entries = data.entries.filter((e) => e.id !== op.target_id);
      entriesChanged = true;
    }
  } else if (existing) {
    entries = data.entries.filter((e) => e.id !== op.target_id);
    entriesChanged = true;
  }
  if (Array.isArray(years) && prevYear && prevYear !== nextYear && !existing?.has_hidden_progress) {
    if (!yearFilter && !entries.some((e) => yearOf(diaryEntryDate(e)) === prevYear)) {
      years = removeYear(years, prevYear);
    } else if (yearFilter && String(yearFilter) === prevYear && entriesChanged && entries.length === 0) {
      years = removeYear(years, prevYear);
    }
  }
  if (!entriesChanged && years === data.years) return data;
  return { ...data, years, entries };
}

function applyDeleteLogToDiary(data, yearFilter, op) {
  if (!data || !Array.isArray(data.entries)) return data;
  const existing = data.entries.find((e) => e.id === op.target_id);
  const entries = data.entries.filter((e) => e.id !== op.target_id);
  const entriesChanged = entries.length !== data.entries.length;
  let years = data.years;
  if (Array.isArray(years) && !existing?.has_hidden_progress) {
    const deletedYear = yearOf(op.meta?.finished_on);
    if (!yearFilter && deletedYear && !entries.some((e) => yearOf(diaryEntryDate(e)) === deletedYear)) {
      years = removeYear(years, deletedYear);
    } else if (yearFilter && entriesChanged && entries.length === 0) {
      years = removeYear(years, yearFilter);
    }
  }
  if (!entriesChanged && years === data.years) return data;
  return { ...data, years, entries: entriesChanged ? entries : data.entries };
}

function pruneCalendarProgressForFinish(data, bookId, finishedOn) {
  if (!finishedOn || !Array.isArray(data.progress)) return { progress: data.progress, progress_days: data.progress_days };
  const progressId = `progress:${bookId}:${finishedOn}`;
  const nextProgress = data.progress.filter((p) => p.id !== progressId);
  if (nextProgress.length === data.progress.length) {
    return { progress: data.progress, progress_days: data.progress_days };
  }
  let nextDays = data.progress_days;
  if (Array.isArray(nextDays) && !nextProgress.some((p) => p.on_day === finishedOn)) {
    nextDays = nextDays.filter((d) => d !== finishedOn);
  }
  return { progress: nextProgress, progress_days: nextDays };
}

function applyProgressToCalendar(data, month, op, { pending = false, serverResult = null, progressId = null } = {}) {
  const day = op.payload?.on_day;
  if (!data || day?.slice(0, 7) !== month) return data;
  if (Array.isArray(data.finishes) && data.finishes.some((f) => f.finished_on === day && f.book?.id === op.book_id)) {
    return data;
  }
  const id = `progress:${op.book_id}:${day}`;
  const existing = Array.isArray(data.progress) ? data.progress.find((e) => e.id === id) : null;
  const alreadyConfirmed = hasConfirmedOp(existing, op.op_id)
    || (!pending && progressId != null && existing?.progress_id != null && progressId <= existing.progress_id);

  let progressDays = data.progress_days;
  let daysChanged = false;
  if (Array.isArray(progressDays) && !progressDays.includes(day)) {
    progressDays = [...progressDays, day].sort();
    daysChanged = true;
  }
  let progress = data.progress;
  let progressChanged = false;
  if (Array.isArray(progress) && !alreadyConfirmed) {
    const book = serverResult
      ? mergeConfirmedBook(existing?.book || op.book_snapshot, serverResult, 'progress')
      : (existing?.book ? applyBookOp(existing.book, op) : (op.book_snapshot ? applyBookOp(op.book_snapshot, op) : null));
    if (book) {
      const row = buildDiaryProgressRow(existing, op, book, { pending, progressId });
      progress = sortCalendarProgress([...progress.filter((e) => e.id !== id), row]);
      progressChanged = true;
    }
  }
  if (!daysChanged && !progressChanged) return data;
  return {
    ...data,
    ...(daysChanged ? { progress_days: progressDays } : {}),
    ...(progressChanged ? { progress } : {}),
  };
}

function applyLogToCalendar(data, month, op, logRow) {
  if (!data || !Array.isArray(data.finishes) || logRow.finished_on?.slice(0, 7) !== month) return data;
  const book = op.book_snapshot ? applyBookOp(op.book_snapshot, op) : null;
  if (!book) return data;
  const pruned = pruneCalendarProgressForFinish(data, op.book_id, logRow.finished_on);
  return {
    ...data,
    ...pruned,
    finishes: upsertCalendarFinish(data.finishes, {
      id: logRow.id,
      ...(logRow.op_id ? { op_id: logRow.op_id } : {}),
      ...(logRow.confirmed_op_id ? { confirmed_op_id: logRow.confirmed_op_id } : {}),
      ...(logRow.pending ? { pending: true } : {}),
      finished_on: logRow.finished_on,
      book,
    }),
  };
}

function applyUpdateLogToCalendar(data, month, op, finishedOn, id = op.target_id) {
  if (!data || !Array.isArray(data.finishes)) return data;
  const existing = data.finishes.find((f) => f.id === op.target_id);
  const without = data.finishes.filter((f) => f.id !== op.target_id);
  if (finishedOn?.slice(0, 7) === month) {
    const baseBook = existing?.book || op.book_snapshot;
    const book = baseBook ? applyBookOp(baseBook, op) : null;
    const pruned = book ? pruneCalendarProgressForFinish(data, op.book_id, finishedOn) : { progress: data.progress, progress_days: data.progress_days };
    return { ...data, ...pruned, finishes: book ? upsertCalendarFinish(without, { id, finished_on: finishedOn, book }) : without };
  }
  return without.length !== data.finishes.length ? { ...data, finishes: without } : data;
}

function applyLogToBookPage(data, op, logRow) {
  const wasRead = data.book.status === 'read' || data.logs.length > 0;
  const logs = upsertLogList(data.logs, logRow);
  const book = deriveBookFromLogs(applyBookOp(data.book, op), logs);
  const collections = !wasRead && logs.length > data.logs.length ? adjustBookCollectionsRead(data.collections, 1) : data.collections;
  return { ...data, book, logs, progress: [], collections };
}

function patchCollectionPending(col, op) {
  const hasLog = op.kind === 'log' ? true : (op.kind === 'delete_log' && op.meta?.remaining_logs === 0 ? false : undefined);
  return applyBookToCollection(col, op.book_id, (cur) => applyBookOp(cur, op), { hasLog });
}

function patchCollectionConfirmed(col, op, serverResult, result) {
  if (op.kind === 'progress' || op.kind === 'shelf') {
    return applyBookToCollection(col, op.book_id, (cur) => mergeConfirmedBook(cur, result, op.kind));
  }
  if (op.kind === 'log' || op.kind === 'update_log') {
    return applyBookToCollection(col, op.book_id, (cur) => applyBookOp(cur, op), { hasLog: op.kind === 'log' ? true : undefined });
  }
  if (op.kind === 'delete_log') {
    if (serverResult.book) {
      return applyBookToCollection(col, op.book_id, (cur) => mergeConfirmedBook(cur, serverResult.book, 'delete_log'), { hasLog: !!serverResult.has_log });
    }
    return patchCollectionPending(col, op);
  }
  return col;
}

function applyBookToCollection(col, bookId, updateFn, { hasLog: nextHasLog } = {}) {
  if (!col || !Array.isArray(col.books)) return col;
  const idx = col.books.findIndex((b) => b.id === bookId);
  if (idx < 0) return col;
  const current = col.books[idx];
  const updated = updateFn(current);
  if (!updated) return col;
  if (updated === current && (nextHasLog === undefined || nextHasLog === current.has_log)) return col;
  const books = [...col.books];
  books[idx] = {
    ...col.books[idx],
    ...updated,
    position: col.books[idx].position,
    volume_label: col.books[idx].volume_label,
    volume_key: col.books[idx].volume_key,
    has_log: nextHasLog !== undefined ? nextHasLog : col.books[idx].has_log,
  };
  let read = 0, reading = 0, want = 0, owned = 0;
  for (const b of books) {
    if (b.status === 'read' || b.has_log || b.last_finished) read++;
    else if (b.status === 'reading') reading++;
    else if (b.status === 'want') want++;
    if (b.owned_formats?.length) owned++;
  }
  return { ...col, books, total: books.length, read, reading, want, owned };
}

function applyBookToShelf(list, bookId, statusFilter, q, updateFn) {
  if (!Array.isArray(list)) return list;
  const idx = list.findIndex((b) => b.id === bookId);
  const base = idx >= 0 ? list[idx] : null;
  const updated = updateFn(base);
  if (!updated) return list;

  const keep = shouldAppearOnShelf(updated, statusFilter) && matchesShelfQuery(updated, q);
  if (!keep) {
    return idx >= 0 ? list.filter((_, i) => i !== idx) : list;
  }
  if (idx >= 0) {
    const next = [...list];
    next[idx] = updated;
    return next;
  }
  return [updated, ...list];
}

function pendingQuoteRow(op) {
  return {
    id: `pending:${op.op_id}`,
    op_id: op.op_id,
    book_id: op.book_id,
    text: String(op.payload.text || '').trim(),
    page: op.payload.page ?? null,
    created_at: op.created_at,
    pending: true,
  };
}

function hasQuote(quotes, quote) {
  return quotes.some((q) => q.id === quote.id || (quote.pending && q.confirmed_op_id === quote.op_id));
}

function prependQuote(quotes, quote) {
  if (!Array.isArray(quotes)) return quotes;
  if (hasQuote(quotes, quote)) return quotes;
  return [quote, ...quotes];
}

function appendSortedQuote(quotes, quote) {
  if (!Array.isArray(quotes)) return quotes;
  if (hasQuote(quotes, quote)) return quotes;
  return sortQuotes([...quotes, quote]);
}

function statusDelta(prevStatus, nextStatus) {
  const delta = { want: 0, reading: 0 };
  if (prevStatus === nextStatus) return delta;
  if (prevStatus === 'want') delta.want -= 1;
  if (prevStatus === 'reading') delta.reading -= 1;
  if (nextStatus === 'want') delta.want += 1;
  if (nextStatus === 'reading') delta.reading += 1;
  return delta;
}

const FAVORITES_LIMIT = 6;

function isFavoriteEligible(op, confirmed, comicsOn) {
  const comic = isComicOp(op, confirmed);
  if (!comic) return true;
  if (!comicsOn) return false;
  const fmt = confirmed?.comic_format ?? confirmed?.book?.comic_format ?? op?.book_snapshot?.comic_format ?? null;
  return fmt !== 'issue';
}

function compareFavoriteBooks(a, b) {
  const ratingDiff = (b.rating ?? 0) - (a.rating ?? 0);
  if (ratingDiff !== 0) return ratingDiff;
  const aHasDate = a.last_finished ? 1 : 0;
  const bHasDate = b.last_finished ? 1 : 0;
  if (bHasDate !== aHasDate) return bHasDate - aHasDate;
  const dateDiff = (b.last_finished || '').localeCompare(a.last_finished || '');
  if (dateDiff !== 0) return dateDiff;
  return (a.title || '').localeCompare(b.title || '', 'pt-BR');
}

function updateProfileFavorites(favorites, op, confirmed, comicsOn) {
  if (!Array.isArray(favorites)) return favorites;
  const current = favorites.filter(Boolean);
  const existingIdx = current.findIndex((f) => f.id === op.book_id);
  const existing = existingIdx >= 0 ? current[existingIdx] : null;
  const eligible = isFavoriteEligible(op, confirmed, comicsOn);

  let nextBook = null;
  if (op.kind === 'delete_log') {
    if (!existing) return favorites;
    nextBook = confirmed?.book ? mergeConfirmedBook(existing, confirmed.book, 'delete_log') : applyBookOp(existing, op);
  } else {
    if (!existing && !eligible) return favorites;
    const base = existing || (op.book_snapshot ? { ...op.book_snapshot } : null);
    if (!base) return favorites;
    nextBook = confirmed?.book ? mergeConfirmedBook(base, confirmed.book, op.kind) : applyBookOp(base, op);
  }

  let nextList;
  if (nextBook?.rating != null && eligible) {
    nextList = existing
      ? current.map((f, idx) => (idx === existingIdx ? nextBook : f))
      : [...current, nextBook];
    nextList = [...nextList].sort(compareFavoriteBooks).slice(0, FAVORITES_LIMIT);
  } else if (existing) {
    nextList = current.filter((f) => f.id !== op.book_id);
  } else {
    return favorites;
  }

  if (nextList.length === favorites.length && nextList.every((item, idx) => item === favorites[idx])) {
    return favorites;
  }
  return nextList;
}

function applyOpsToProfile(data, ops, confirmedMap = null) {
  if (!data || !data.counts || !ops.length) return data;
  let booksDelta = 0;
  let wantDelta = 0;
  let readingDelta = 0;
  let quotesDelta = 0;
  let pagesDelta = 0;
  let goalDoneDelta = 0;
  let comicsReadDelta = 0;
  let comicsWantDelta = 0;
  let comicsReadingDelta = 0;
  const goalYear = data.goal?.year != null ? String(data.goal.year) : null;
  const statusByBook = new Map();
  const readByBook = new Map();
  const loggedByBook = new Set();
  const comicsOn = data.comic_mode !== false;
  let favorites = data.favorites;

  for (const op of ops) {
    const confirmed = confirmedMap?.get(op.op_id);
    const comic = isComicOp(op, confirmed);
    const volComic = comicsOn && isVolumeComicOp(op, confirmed);

    if (op.kind === 'quote') {
      if (!comic) quotesDelta += 1;
      continue;
    }
    if (op.kind === 'delete_quote') {
      if (!comic) quotesDelta -= 1;
      continue;
    }
    const favBook = Array.isArray(favorites) ? favorites.find((f) => f && f.id === op.book_id) : null;

    if (op.kind === 'log') {
      const prevStatus = statusByBook.has(op.book_id)
        ? statusByBook.get(op.book_id)
        : (favBook?.status ?? op.book_snapshot?.status ?? null);
      const d = statusDelta(prevStatus, 'read');
      statusByBook.set(op.book_id, 'read');

      const alreadyRead = readByBook.has(op.book_id)
        ? readByBook.get(op.book_id)
        : (prevStatus === 'read' || !!op.meta?.had_log);
      loggedByBook.add(op.book_id);
      if (comic) {
        comicsWantDelta += d.want;
        comicsReadingDelta += d.reading;
        if (!alreadyRead) {
          comicsReadDelta += 1;
          if (volComic) booksDelta += 1;
          readByBook.set(op.book_id, true);
        }
        if (comicsOn) pagesDelta += op.book_snapshot?.pages || 0;
        if (volComic) {
          const finished = confirmed?.finished_on ?? op.payload?.finished_on ?? null;
          if (goalYear && yearOf(finished) === goalYear) goalDoneDelta += 1;
        }
      } else {
        wantDelta += d.want;
        readingDelta += d.reading;
        if (!alreadyRead) {
          booksDelta += 1;
          readByBook.set(op.book_id, true);
        }
        pagesDelta += op.book_snapshot?.pages || 0;
        const finished = confirmed?.finished_on ?? op.payload?.finished_on ?? null;
        if (goalYear && yearOf(finished) === goalYear) goalDoneDelta += 1;
      }
      favorites = updateProfileFavorites(favorites, op, confirmed, comicsOn);
      continue;
    }

    if (op.kind === 'update_log') {
      if ((!comic || volComic) && goalYear) {
        const wasIn = yearOf(op.meta?.prev_finished_on) === goalYear;
        const isIn = yearOf(confirmed?.finished_on ?? op.payload?.finished_on ?? null) === goalYear;
        if (!wasIn && isIn) goalDoneDelta += 1;
        else if (wasIn && !isIn) goalDoneDelta -= 1;
      }
      favorites = updateProfileFavorites(favorites, op, confirmed, comicsOn);
      continue;
    }

    if (op.kind === 'delete_log') {
      const prevStatus = statusByBook.has(op.book_id)
        ? statusByBook.get(op.book_id)
        : (favBook?.status ?? op.book_snapshot?.status ?? null);
      const remaining = confirmed && confirmed.has_log != null ? (confirmed.has_log ? 1 : 0) : op.meta?.remaining_logs;
      if (remaining === 0) {
        if (comic) {
          comicsReadDelta -= 1;
          if (volComic) booksDelta -= 1;
        } else {
          booksDelta -= 1;
        }
        readByBook.set(op.book_id, false);
        loggedByBook.delete(op.book_id);
        statusByBook.set(op.book_id, confirmed?.book ? (confirmed.book.status ?? null) : (prevStatus === 'read' ? null : prevStatus));
      }
      if (!comic || comicsOn) {
        pagesDelta -= op.book_snapshot?.pages || 0;
      }
      if ((!comic || volComic) && goalYear && yearOf(op.meta?.finished_on) === goalYear) {
        goalDoneDelta -= 1;
      }
      favorites = updateProfileFavorites(favorites, op, confirmed, comicsOn);
      continue;
    }

    if (op.kind !== 'progress' && op.kind !== 'shelf') continue;

    const prevStatus = statusByBook.has(op.book_id)
      ? statusByBook.get(op.book_id)
      : (op.expected?.status !== undefined
        ? (op.expected.status ?? null)
        : (favBook?.status ?? op.book_snapshot?.status ?? null));

    const nextBook = confirmed
      ? mergeConfirmedBook(favBook || op.book_snapshot || { id: op.book_id }, confirmed)
      : applyBookOp({ ...(favBook || op.book_snapshot || { id: op.book_id }), status: prevStatus }, op);
    const nextStatus = nextBook.status ?? null;

    const d = statusDelta(prevStatus, nextStatus);
    if (comic) {
      comicsWantDelta += d.want;
      comicsReadingDelta += d.reading;
      const hasLog = loggedByBook.has(op.book_id) || !!op.meta?.had_log || !!op.book_snapshot?.last_finished;
      const alreadyRead = readByBook.has(op.book_id) ? readByBook.get(op.book_id) : (prevStatus === 'read' || hasLog);
      if (!alreadyRead && nextStatus === 'read') {
        comicsReadDelta += 1;
        if (volComic) booksDelta += 1;
        readByBook.set(op.book_id, true);
      } else if (prevStatus === 'read' && nextStatus !== 'read' && !hasLog) {
        comicsReadDelta -= 1;
        if (volComic) booksDelta -= 1;
        readByBook.set(op.book_id, false);
      }
    } else {
      wantDelta += d.want;
      readingDelta += d.reading;
    }
    statusByBook.set(op.book_id, nextStatus);

    if (Array.isArray(favorites)) {
      favorites = mapIfChanged(favorites, (f) => (f && f.id === op.book_id
        ? (confirmed ? mergeConfirmedBook(f, confirmed) : applyBookOp(f, op))
        : f));
    }
  }

  const nextGoal = data.goal ? adjustGoal(data.goal, goalDoneDelta) : data.goal;
  const comicCountsChanged = !!(data.comic_counts && (comicsReadDelta || comicsWantDelta || comicsReadingDelta));
  if (
    !booksDelta && !wantDelta && !readingDelta && !quotesDelta && !pagesDelta
    && !comicCountsChanged && nextGoal === data.goal && favorites === data.favorites
  ) {
    return data;
  }

  return {
    ...data,
    counts: {
      ...data.counts,
      books: Math.max(0, (data.counts.books || 0) + booksDelta),
      want: Math.max(0, (data.counts.want || 0) + wantDelta),
      reading: Math.max(0, (data.counts.reading || 0) + readingDelta),
      quotes: Math.max(0, (data.counts.quotes || 0) + quotesDelta),
      pages: Math.max(0, (data.counts.pages || 0) + pagesDelta),
    },
    ...(comicCountsChanged ? {
      comic_counts: {
        ...data.comic_counts,
        comics_read: Math.max(0, (data.comic_counts.comics_read || 0) + comicsReadDelta),
        comics_want: Math.max(0, (data.comic_counts.comics_want || 0) + comicsWantDelta),
        comics_reading: Math.max(0, (data.comic_counts.comics_reading || 0) + comicsReadingDelta),
      },
    } : {}),
    ...(data.goal ? { goal: nextGoal } : {}),
    favorites,
  };
}

export function applyPendingToPath(path, data, items) {
  if (!data || !items?.length) return data;
  const parsed = parseApiPath(path);
  if (!parsed) return data;

  if (parsed.route === 'profile') {
    return applyOpsToProfile(data, items);
  }

  let next = data;
  for (const op of items) {
    const comic = isComicOp(op);
    const volComic = isVolumeComicOp(op);
    if (parsed.route === 'home') {
      if (comic) {
        if (op.kind === 'progress' || op.kind === 'shelf' || op.kind === 'log') {
          next = applyComicToHome(next, op.book_id, (cur) => {
            const base = cur || op.book_snapshot;
            return base ? applyBookOp(base, op) : null;
          });
        }
        if (volComic && next.comics && next.goal) {
          const goalYear = String(next.goal.year);
          if (op.kind === 'log' && yearOf(op.payload?.finished_on) === goalYear) {
            next = { ...next, goal: adjustGoal(next.goal, 1) };
          } else if (op.kind === 'update_log') {
            const wasIn = yearOf(op.meta?.prev_finished_on) === goalYear;
            const isIn = yearOf(op.payload?.finished_on) === goalYear;
            if (!wasIn && isIn) next = { ...next, goal: adjustGoal(next.goal, 1) };
            else if (wasIn && !isIn) next = { ...next, goal: adjustGoal(next.goal, -1) };
          } else if (op.kind === 'delete_log' && yearOf(op.meta?.finished_on) === goalYear) {
            next = { ...next, goal: adjustGoal(next.goal, -1) };
          }
        }
        continue;
      }
      if (op.kind === 'progress' || op.kind === 'shelf') {
        next = applyBookToHome(next, op.book_id, (cur) => {
          const base = cur || op.book_snapshot;
          return base ? applyBookOp(base, op) : null;
        });
      } else if (op.kind === 'log') {
        next = applyLogToHome(next, op, pendingLogRow(op));
      } else if (op.kind === 'update_log') {
        next = applyUpdateLogToHome(next, op, applyUpdateLogRow({ id: op.target_id }, op));
      } else if (op.kind === 'delete_log') {
        next = applyDeleteLogToHome(next, op);
      } else if (op.kind === 'update_quote' || op.kind === 'delete_quote') {
        next = applyQuoteOpToHome(next, op);
      }
    } else if (parsed.route === 'diary') {
      if (op.kind === 'progress') {
        next = applyProgressToDiary(next, parsed.year, op, { pending: true });
      } else if (op.kind === 'log') {
        next = applyLogToDiary(next, parsed.year, op, pendingLogRow(op));
      } else if (op.kind === 'update_log') {
        next = applyUpdateLogToDiary(next, parsed.year, op, applyUpdateLogRow({ id: op.target_id }, op));
      } else if (op.kind === 'delete_log') {
        next = applyDeleteLogToDiary(next, parsed.year, op);
      }
    } else if (parsed.route === 'calendar') {
      if (op.kind === 'progress') {
        next = applyProgressToCalendar(next, parsed.month, op, { pending: true });
      } else if (op.kind === 'log') {
        next = applyLogToCalendar(next, parsed.month, op, pendingLogRow(op));
      } else if (op.kind === 'update_log') {
        next = applyUpdateLogToCalendar(next, parsed.month, op, op.payload?.finished_on ?? null);
      } else if (op.kind === 'delete_log' && Array.isArray(next.finishes)) {
        next = { ...next, finishes: next.finishes.filter((f) => f.id !== op.target_id) };
      }
    } else if (parsed.route === 'book') {
      if (op.book_id !== parsed.bookId) continue;
      if ((op.kind === 'progress' || op.kind === 'shelf') && next.book) {
        const book = applyBookOp(next.book, op);
        const day = op.payload.on_day;
        const start = book.started_on || '';
        const lastFinished = book.last_finished || '';
        const inCurrentReading = book.status === 'reading' && day && day >= start
          && (day > lastFinished || (day === lastFinished && start === lastFinished));
        const entry = op.kind === 'progress' && inCurrentReading ? {
          id: `pending:${op.op_id}`, op_id: op.op_id, page: op.payload.page, on_day: day, duration_seconds: op.payload.duration_seconds ?? null, pending: true,
        } : null;
        next = patchBookPage(next, book, entry);
      } else if (op.kind === 'log' && next.book && Array.isArray(next.logs)) {
        next = applyLogToBookPage(next, op, pendingLogRow(op, next.book));
      } else if (op.kind === 'update_log' && next.book && Array.isArray(next.logs)) {
        const logs = sortLogs(next.logs.map((l) => (l.id === op.target_id ? applyUpdateLogRow(l, op) : l)));
        next = { ...next, book: deriveBookFromLogs(next.book, logs), logs };
      } else if (op.kind === 'delete_log' && next.book && Array.isArray(next.logs)) {
        const logs = next.logs.filter((l) => l.id !== op.target_id);
        let book = deriveBookFromLogs(next.book, logs);
        if (logs.length === 0 && book.status === 'read') book = { ...book, status: null };
        const becameUnread = next.logs.length > 0 && logs.length === 0 && book.status !== 'read';
        const collections = becameUnread ? adjustBookCollectionsRead(next.collections, -1) : next.collections;
        next = { ...next, book, logs, collections };
      } else if (op.kind === 'quote' && Array.isArray(next.quotes)) {
        next = { ...next, quotes: appendSortedQuote(next.quotes, pendingQuoteRow(op)) };
      } else if (op.kind === 'update_quote' && Array.isArray(next.quotes)) {
        next = { ...next, quotes: sortQuotes(patchQuoteList(next.quotes, op, (q) => applyUpdateQuoteRow(q, op))) };
      } else if (op.kind === 'delete_quote' && Array.isArray(next.quotes)) {
        next = { ...next, quotes: next.quotes.filter((q) => q.id !== op.target_id) };
      }
    } else if (parsed.route === 'shelf') {
      if (comic) continue;
      if (op.kind === 'progress' || op.kind === 'shelf' || op.kind === 'log' || op.kind === 'update_log' || op.kind === 'delete_log') {
        next = applyBookToShelf(next, op.book_id, parsed.status, parsed.q, (cur) => {
          const base = cur || op.book_snapshot;
          return base ? applyBookOp(base, op) : null;
        });
      }
    } else if (parsed.route === 'comic_shelf') {
      if (!comic || isIssueComicOp(op)) continue;
      if (op.kind === 'progress' || op.kind === 'shelf' || op.kind === 'log' || op.kind === 'update_log' || op.kind === 'delete_log') {
        next = applyBookToShelf(next, op.book_id, parsed.status, parsed.q, (cur) => {
          const base = cur || op.book_snapshot;
          return base ? applyBookOp(base, op) : null;
        });
      }
    } else if (parsed.route === 'collections') {
      if (comic) continue;
      if ((op.kind === 'progress' || op.kind === 'shelf' || op.kind === 'log' || op.kind === 'update_log' || op.kind === 'delete_log') && Array.isArray(next)) {
        next = mapIfChanged(next, (col) => patchCollectionPending(col, op));
      }
    } else if (parsed.route === 'collection') {
      if (comic) continue;
      if (op.kind === 'progress' || op.kind === 'shelf' || op.kind === 'log' || op.kind === 'update_log' || op.kind === 'delete_log') {
        next = patchCollectionPending(next, op);
      }
    } else if (parsed.route === 'quotes') {
      if (op.kind === 'quote') {
        next = prependQuote(next, { ...pendingQuoteRow(op), book: op.book_snapshot });
      } else if (op.kind === 'update_quote') {
        next = patchQuoteList(next, op, (q) => applyUpdateQuoteRow(q, op));
      } else if (op.kind === 'delete_quote' && Array.isArray(next)) {
        next = next.filter((q) => q.id !== op.target_id);
      }
    }
  }
  return next;
}

export function patchDataWithConfirmed(path, data, op, serverResult) {
  if (!data || !op || !serverResult) return data;
  const parsed = parseApiPath(path);
  if (!parsed) return data;
  const { progress_entry: progressEntry, progress_id: recordedProgressId, ...result } = serverResult;
  const confirmedProgressId = recordedProgressId ?? progressEntry?.id ?? null;
  const comic = isComicOp(op, serverResult);
  const volComic = isVolumeComicOp(op, serverResult);

  if (parsed.route === 'home') {
    if (comic) {
      let next = data;
      if (op.kind === 'progress' || op.kind === 'shelf') {
        next = applyComicToHome(next, op.book_id, (cur) => mergeConfirmedBook(cur || op.book_snapshot, result, op.kind));
      } else if (op.kind === 'log') {
        next = applyComicToHome(next, op.book_id, (cur) => {
          const base = cur || op.book_snapshot;
          return base ? applyBookOp(base, op) : null;
        });
      }
      if (volComic && next.comics && next.goal) {
        const goalYear = String(next.goal.year);
        if (op.kind === 'log' && yearOf(serverResult.finished_on) === goalYear) {
          next = { ...next, goal: adjustGoal(next.goal, 1) };
        } else if (op.kind === 'update_log') {
          const wasIn = yearOf(op.meta?.prev_finished_on) === goalYear;
          const isIn = yearOf(serverResult.finished_on) === goalYear;
          if (!wasIn && isIn) next = { ...next, goal: adjustGoal(next.goal, 1) };
          else if (wasIn && !isIn) next = { ...next, goal: adjustGoal(next.goal, -1) };
        } else if (op.kind === 'delete_log' && yearOf(op.meta?.finished_on) === goalYear) {
          next = { ...next, goal: adjustGoal(next.goal, -1) };
        }
      }
      return next;
    }
    if (op.kind === 'progress' || op.kind === 'shelf') {
      return applyBookToHome(data, op.book_id, (cur) => mergeConfirmedBook(cur || op.book_snapshot, result, op.kind));
    }
    if (op.kind === 'log') return applyLogToHome(data, op, { ...serverResult, confirmed_op_id: op.op_id });
    if (op.kind === 'update_log') return applyUpdateLogToHome(data, op, serverResult);
    if (op.kind === 'delete_log') return applyDeleteLogToHome(data, op);
    if (op.kind === 'update_quote' || op.kind === 'delete_quote') return applyQuoteOpToHome(data, op);
  }
  if (parsed.route === 'diary') {
    if (op.kind === 'progress') {
      return applyProgressToDiary(data, parsed.year, op, { pending: false, serverResult: result, progressId: confirmedProgressId });
    }
    if (op.kind === 'log') return applyLogToDiary(data, parsed.year, op, { ...serverResult, confirmed_op_id: op.op_id });
    if (op.kind === 'update_log') return applyUpdateLogToDiary(data, parsed.year, op, serverResult);
    if (op.kind === 'delete_log') return applyDeleteLogToDiary(data, parsed.year, op);
  }
  if (parsed.route === 'calendar') {
    if (op.kind === 'progress') {
      return applyProgressToCalendar(data, parsed.month, op, { pending: false, serverResult: result, progressId: confirmedProgressId });
    }
    if (op.kind === 'log') return applyLogToCalendar(data, parsed.month, op, { ...serverResult, confirmed_op_id: op.op_id });
    if (op.kind === 'update_log') return applyUpdateLogToCalendar(data, parsed.month, op, serverResult.finished_on, serverResult.id);
    if (op.kind === 'delete_log' && Array.isArray(data.finishes)) {
      const finishes = data.finishes.filter((f) => f.id !== op.target_id);
      return finishes.length !== data.finishes.length ? { ...data, finishes } : data;
    }
  }
  if (parsed.route === 'book' && op.book_id === parsed.bookId) {
    if ((op.kind === 'progress' || op.kind === 'shelf') && data.book) {
      const entry = progressEntry ? { ...progressEntry, confirmed_op_id: op.op_id } : null;
      return patchBookPage(data, mergeConfirmedBook(data.book, result, op.kind), entry);
    }
    if (op.kind === 'log' && data.book && Array.isArray(data.logs)) {
      return applyLogToBookPage(data, op, { ...serverResult, confirmed_op_id: op.op_id });
    }
    if (op.kind === 'update_log' && data.book && Array.isArray(data.logs)) {
      const logs = sortLogs(data.logs.map((l) => (l.id === op.target_id ? { ...l, ...serverResult } : l)));
      return { ...data, book: deriveBookFromLogs(data.book, logs), logs };
    }
    if (op.kind === 'delete_log' && data.book && Array.isArray(data.logs)) {
      const logs = data.logs.filter((l) => l.id !== op.target_id);
      let book = serverResult.book
        ? mergeConfirmedBook(data.book, serverResult.book, 'delete_log')
        : deriveBookFromLogs(data.book, logs);
      if (!serverResult.book && logs.length === 0 && book.status === 'read') book = { ...book, status: null };
      const becameUnread = data.logs.length > 0 && logs.length === 0 && book.status !== 'read';
      const collections = becameUnread ? adjustBookCollectionsRead(data.collections, -1) : data.collections;
      return { ...data, book, logs, collections };
    }
    if (op.kind === 'quote' && Array.isArray(data.quotes)) {
      return { ...data, quotes: appendSortedQuote(data.quotes, { ...serverResult, confirmed_op_id: op.op_id }) };
    }
    if (op.kind === 'update_quote' && Array.isArray(data.quotes)) {
      const updated = patchQuoteList(data.quotes, op, (q) => ({ ...q, ...serverResult }));
      return updated === data.quotes ? data : { ...data, quotes: sortQuotes(updated) };
    }
    if (op.kind === 'delete_quote' && Array.isArray(data.quotes)) {
      const quotes = data.quotes.filter((q) => q.id !== op.target_id);
      return quotes.length !== data.quotes.length ? { ...data, quotes } : data;
    }
  }
  if (parsed.route === 'shelf' || parsed.route === 'comic_shelf') {
    if (parsed.route === 'shelf' && comic) return data;
    if (parsed.route === 'comic_shelf' && (!comic || isIssueComicOp(op, serverResult))) return data;
    if (op.kind === 'progress' || op.kind === 'shelf') {
      return applyBookToShelf(data, op.book_id, parsed.status, parsed.q, (cur) => mergeConfirmedBook(cur || op.book_snapshot, result));
    }
    if (op.kind === 'log' || op.kind === 'update_log') {
      return applyBookToShelf(data, op.book_id, parsed.status, parsed.q, (cur) => {
        const base = cur || op.book_snapshot;
        return base ? applyBookOp(base, op) : null;
      });
    }
    if (op.kind === 'delete_log') {
      return applyBookToShelf(data, op.book_id, parsed.status, parsed.q, (cur) => {
        const base = cur || op.book_snapshot;
        if (!base) return null;
        return serverResult.book ? mergeConfirmedBook(base, serverResult.book, 'delete_log') : applyBookOp(base, op);
      });
    }
  }
  if (parsed.route === 'collections' && Array.isArray(data)) {
    if (comic) return data;
    return mapIfChanged(data, (col) => patchCollectionConfirmed(col, op, serverResult, result));
  }
  if (parsed.route === 'collection') {
    if (comic) return data;
    return patchCollectionConfirmed(data, op, serverResult, result);
  }
  if (parsed.route === 'quotes') {
    if (op.kind === 'quote') {
      return prependQuote(data, { ...serverResult, confirmed_op_id: op.op_id, book: op.book_snapshot || serverResult.book });
    }
    if (op.kind === 'update_quote') return patchQuoteList(data, op, (q) => ({ ...q, ...serverResult }));
    if (op.kind === 'delete_quote' && Array.isArray(data)) {
      const quotes = data.filter((q) => q.id !== op.target_id);
      return quotes.length !== data.length ? quotes : data;
    }
  }
  if (parsed.route === 'profile') {
    const confirmedMap = new Map([[op.op_id, result]]);
    return applyOpsToProfile(data, [op], confirmedMap);
  }
  return data;
}

export function affectedPathsForOp(op) {
  const comic = isComicOp(op);
  if (op.kind === 'delete_quote' || op.kind === 'update_quote') {
    return ['/home', '/quotes', '/profile', `/books/${encodeURIComponent(op.book_id)}`];
  }
  if (comic) {
    const paths = [
      '/home',
      '/profile',
      '/comics/shelf?status=all',
      '/comics/stats?year=all',
      `/books/${encodeURIComponent(op.book_id)}`,
    ];
    if (op.kind === 'quote') paths.push('/quotes');
    if (op.kind === 'progress' && op.payload?.on_day) {
      paths.push('/diary', `/diary?year=${op.payload.on_day.slice(0, 4)}`, `/diary/calendar?month=${op.payload.on_day.slice(0, 7)}`);
      if (op.payload.duration_seconds && isVolumeComicOp(op)) {
        paths.push('/stats?year=all', `/stats?year=${op.payload.on_day.slice(0, 4)}`);
      }
    }
    if (op.kind === 'log' || op.kind === 'update_log' || op.kind === 'delete_log') {
      paths.push('/diary', '/stats', '/shelf?status=all', '/comics/guides');
      const dates = [op.payload?.finished_on, op.meta?.prev_finished_on, op.meta?.finished_on].filter(Boolean);
      for (const day of new Set(dates)) {
        paths.push(`/diary?year=${day.slice(0, 4)}`, `/diary/calendar?month=${day.slice(0, 7)}`, `/comics/stats?year=${day.slice(0, 4)}`, `/stats?year=${day.slice(0, 4)}`);
      }
    }
    return paths;
  }
  const paths = [
    '/home',
    '/shelf?status=all',
    '/shelf?status=want',
    '/profile',
    '/collections',
    `/books/${encodeURIComponent(op.book_id)}`,
  ];
  if (op.kind === 'quote') paths.push('/quotes');
  if (op.kind === 'progress' && op.payload.on_day) {
    paths.push('/diary', `/diary?year=${op.payload.on_day.slice(0, 4)}`, `/diary/calendar?month=${op.payload.on_day.slice(0, 7)}`);
    if (op.payload.duration_seconds) paths.push('/stats?year=all', `/stats?year=${op.payload.on_day.slice(0, 4)}`);
  }
  if (op.kind === 'log' || op.kind === 'update_log' || op.kind === 'delete_log') {
    paths.push('/diary', '/stats');
    const dates = [op.payload?.finished_on, op.meta?.prev_finished_on, op.meta?.finished_on].filter(Boolean);
    for (const day of new Set(dates)) {
      paths.push(`/diary?year=${day.slice(0, 4)}`, `/diary/calendar?month=${day.slice(0, 7)}`, `/stats?year=${day.slice(0, 4)}`);
    }
  }
  return paths;
}

export function loanAffectedPaths(bookId) {
  return [
    '/home',
    '/shelf?status=all',
    '/shelf?status=want',
    '/shelf?status=lent',
    '/comics/shelf?status=all',
    '/collections',
    `/books/${encodeURIComponent(bookId)}`,
  ];
}

export function createMemoryCache({ maxEntries = 200 } = {}) {
  const map = new Map();
  const touch = (path, entry) => {
    map.delete(path);
    map.set(path, entry);
    while (maxEntries > 0 && map.size > maxEntries) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  };
  return {
    get(path) {
      const entry = map.get(path);
      if (!entry) return undefined;
      touch(path, entry);
      return entry.data;
    },
    receive(path, data, { fromCache = false } = {}) {
      const prev = map.get(path);
      if (fromCache && prev && !prev.fromCache) {
        touch(path, prev);
        return prev.data;
      }
      touch(path, { data, fromCache });
      return data;
    },
    patchConfirmed(op, serverResult) {
      let changed = false;
      for (const [path, entry] of [...map.entries()]) {
        const patched = patchDataWithConfirmed(path, entry.data, op, serverResult);
        if (patched !== entry.data) {
          touch(path, { data: patched, fromCache: false });
          changed = true;
        }
      }
      return changed;
    },
    demoteAll() {
      for (const [path, entry] of map.entries()) {
        if (!entry.fromCache) map.set(path, { ...entry, fromCache: true });
      }
    },
    deleteMatching(predicate) {
      for (const path of [...map.keys()]) {
        if (predicate(path)) map.delete(path);
      }
    },
    clear() {
      map.clear();
    },
    size() {
      return map.size;
    },
  };
}

export function classifyHttpResponse(res, data) {
  if (res.headers?.get?.('X-Orelha-Offline') === '1') {
    return { ok: false, kind: 'transient', status: 503, message: 'Resposta vinda do cache offline.' };
  }
  const contentType = res.headers?.get?.('content-type') || '';
  if (res.ok) {
    if (!contentType.includes('application/json') || data === null) {
      return { ok: false, kind: 'transient', status: res.status, message: 'Resposta inesperada do servidor.' };
    }
    return { ok: true, data };
  }
  if (TRANSIENT_STATUSES.has(res.status)) {
    return { ok: false, kind: 'transient', status: res.status, message: data?.error || 'Servidor indisponível agora.' };
  }
  if (res.status === 409 && data?.code === 'conflict') {
    return {
      ok: false,
      kind: 'conflict',
      status: 409,
      code: 'conflict',
      message: data.error || 'Este livro foi alterado em outro aparelho antes da sincronização.',
      current: data.current ?? null,
    };
  }
  return {
    ok: false,
    kind: 'error',
    status: res.status,
    code: data?.code || null,
    message: data?.error || 'Não foi possível concluir a alteração.',
  };
}

// ---------- Armazenamento ----------

export function createMemoryStore(initial = []) {
  let nextSeq = initial.reduce((max, item) => Math.max(max, item.seq || 0), 0) + 1;
  const rows = initial.map((item) => ({ ...item }));

  return {
    async getAll() {
      return rows.map((item) => ({ ...item })).sort((a, b) => a.seq - b.seq);
    },
    async add(item) {
      const seq = item.seq ?? nextSeq++;
      nextSeq = Math.max(nextSeq, seq + 1);
      rows.push({ ...item, seq });
      return seq;
    },
    async put(item) {
      const idx = rows.findIndex((r) => r.seq === item.seq);
      if (idx >= 0) rows[idx] = { ...item };
      else rows.push({ ...item });
    },
    async delete(seq) {
      const idx = rows.findIndex((r) => r.seq === seq);
      if (idx >= 0) rows.splice(idx, 1);
    },
  };
}

function reqPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Erro no IndexedDB.'));
  });
}

function txPromise(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Erro na transação do IndexedDB.'));
    tx.onabort = () => reject(tx.error || new Error('Transação abortada no IndexedDB.'));
  });
}

export function createIndexedDbStore(dbName = 'orelha-offline', { indexedDB: idbOverride } = {}) {
  const STORE = 'queue';
  let opening = null;

  function openDb() {
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      const idb = idbOverride ?? globalThis.indexedDB;
      if (!idb) {
        opening = null;
        reject(new Error('IndexedDB indisponível.'));
        return;
      }
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        opening = null;
        reject(err);
      };
      let req;
      try {
        req = idb.open(dbName, 1);
      } catch (err) {
        fail(err);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'seq', autoIncrement: true });
        }
      };
      req.onblocked = () => {
        fail(new Error('IndexedDB bloqueado por outra aba.'));
      };
      req.onsuccess = () => {
        if (settled) {
          try { req.result.close(); } catch { /* ignorar */ }
          return;
        }
        settled = true;
        const db = req.result;
        db.onversionchange = () => {
          opening = null;
          try { db.close(); } catch { /* ignorar */ }
        };
        db.onclose = () => {
          opening = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        fail(req.error || new Error('Não foi possível abrir o IndexedDB.'));
      };
    });
    return opening;
  }

  function isClosedDbError(err) {
    return err?.name === 'InvalidStateError' || /closing|closed/i.test(err?.message || '');
  }

  async function withTx(mode, run) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const db = await openDb();
      try {
        const tx = db.transaction(STORE, mode);
        const result = await run(tx.objectStore(STORE), tx);
        await txPromise(tx);
        return result;
      } catch (err) {
        if (attempt === 0 && isClosedDbError(err)) {
          opening = null;
          continue;
        }
        throw err;
      }
    }
    return undefined;
  }

  return {
    async getAll() {
      const items = await withTx('readonly', (store) => reqPromise(store.getAll()));
      return items.sort((a, b) => a.seq - b.seq);
    },
    async add(item) {
      return withTx('readwrite', (store) => reqPromise(store.add(item)));
    },
    async put(item) {
      await withTx('readwrite', (store) => { store.put(item); });
    },
    async delete(seq) {
      await withTx('readwrite', (store) => { store.delete(seq); });
    },
  };
}

// ---------- Trava entre abas sem Web Locks ----------

// `localStorage` não tem escrita condicional, então a trava é tomada em duas etapas: grava o dono,
// espera `settleMs` e relê. Se duas abas gravarem quase juntas, a última escrita vence e só ela
// se confirma na releitura. Enquanto a fila drena, o prazo é renovado para não expirar no meio.
// Sem acesso ao armazenamento (modo privado) segue sem trava; o `op_id` no servidor evita duplicatas.
export function createStorageLock({
  storage,
  ownerId,
  key = 'orelha.sync.lock',
  ttlMs = 20_000,
  settleMs = 50,
  renewMs = 5_000,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  onBusy = () => {},
}) {
  const read = () => {
    const raw = storage.getItem(key);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || typeof parsed.owner !== 'string' || typeof parsed.expiresAt !== 'number') {
        try { storage.removeItem(key); } catch { /* modo privado */ }
        return null;
      }
      return parsed;
    } catch {
      try { storage.removeItem(key); } catch { /* modo privado */ }
      return null;
    }
  };
  const heldByOther = (held) => !!held && held.owner !== ownerId && held.expiresAt > now();
  const write = () => storage.setItem(key, JSON.stringify({ owner: ownerId, expiresAt: now() + ttlMs }));

  async function acquire() {
    try {
      if (heldByOther(read())) return false;
      write();
    } catch {
      return true;
    }
    await sleep(settleMs);
    try {
      return read()?.owner === ownerId;
    } catch {
      return true;
    }
  }

  function release() {
    try {
      if (read()?.owner === ownerId) storage.removeItem(key);
    } catch { /* modo privado */ }
  }

  return async function storageLock(fn) {
    if (!(await acquire())) {
      onBusy();
      return undefined;
    }
    const renew = setInterval(() => {
      try { if (read()?.owner === ownerId) write(); } catch { /* modo privado */ }
    }, renewMs);
    try {
      return await fn();
    } finally {
      clearInterval(renew);
      release();
    }
  };
}

// ---------- Motor de sincronização ----------

const defaultRandomId = () => (
  globalThis.crypto?.randomUUID?.()
  || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
);

function entityKey(item) {
  if (item.book_id) return `book:${item.book_id}`;
  return `${item.kind}:${item.target_id ?? item.seq}`;
}

function isShelfExpectedKind(kind) {
  return kind === 'progress' || kind === 'shelf';
}

function mutatedShelfFields(item) {
  if (!item) return [];
  if (item.kind === 'progress' || item.kind === 'log') return ['status', 'current_page'];
  if (item.kind === 'shelf') {
    const fields = [];
    if (item.payload && 'status' in item.payload) fields.push('status', 'current_page');
    if (item.payload && 'owned_formats' in item.payload) fields.push('owned_formats');
    if (fields.length) return fields;
    if (item.expected) return ['status', 'current_page', 'owned_formats'].filter((k) => k in item.expected);
  }
  return [];
}

function recalibrateExpectedFromSource(target, source, isServerState, allowedFields = null) {
  if (!target?.expected || !source) return null;
  const nextExpected = { ...target.expected };
  const allow = (k) => !allowedFields || allowedFields.has(k);
  let changed = false;

  if (isShelfExpectedKind(target.kind)) {
    if (allow('status') && 'status' in nextExpected && 'status' in source) {
      const val = source.status ?? null;
      if (nextExpected.status !== val) { nextExpected.status = val; changed = true; }
    }
    if (allow('current_page') && 'current_page' in nextExpected && 'current_page' in source) {
      const val = source.current_page ?? null;
      if (nextExpected.current_page !== val) { nextExpected.current_page = val; changed = true; }
    }
    if (allow('owned_formats') && 'owned_formats' in nextExpected && Array.isArray(source.owned_formats)) {
      const prev = Array.isArray(nextExpected.owned_formats) ? nextExpected.owned_formats.join(',') : '';
      const next = source.owned_formats.join(',');
      if (prev !== next) { nextExpected.owned_formats = [...source.owned_formats]; changed = true; }
    }
  } else if (target.kind === 'update_log') {
    for (const k of ['finished_on', 'started_on', 'rating', 'review', 'format']) {
      if (k in nextExpected && k in source) {
        const val = source[k] ?? null;
        if (nextExpected[k] !== val) { nextExpected[k] = val; changed = true; }
      }
    }
    for (const k of ['spoilers', 'reread']) {
      if (k in nextExpected && k in source) {
        const val = !!source[k];
        if (!!nextExpected[k] !== val) { nextExpected[k] = val; changed = true; }
      }
    }
  }

  if (target.kind === 'update_quote') {
    for (const k of ['text', 'page']) {
      if (k in nextExpected && k in source && nextExpected[k] !== (source[k] ?? null)) {
        nextExpected[k] = source[k] ?? null;
        changed = true;
      }
    }
  }

  if (!changed) return null;
  return {
    ...target,
    expected: nextExpected,
    meta: {
      ...(target.meta || {}),
      recalibrated: isServerState ? 'server' : 'discarded',
    },
  };
}

function findNextDependents(baseItem, remainingItems) {
  const key = entityKey(baseItem);
  if (isShelfExpectedKind(baseItem.kind)) {
    const tracked = new Set(mutatedShelfFields(baseItem));
    if (baseItem.expected) {
      for (const k of ['status', 'current_page', 'owned_formats']) {
        if (k in baseItem.expected) tracked.add(k);
      }
    }
    const deps = [];
    for (const candidate of remainingItems) {
      if (!tracked.size) break;
      if (candidate.seq <= baseItem.seq) continue;
      if (entityKey(candidate) !== key) continue;
      if (candidate.state === 'pending' && candidate.expected && isShelfExpectedKind(candidate.kind)) {
        const overlap = [...tracked].filter((f) => f in candidate.expected);
        if (overlap.length) deps.push({ item: candidate, fields: new Set(overlap) });
      }
      for (const f of mutatedShelfFields(candidate)) tracked.delete(f);
    }
    return deps;
  }
  if (['update_log', 'update_quote'].includes(baseItem.kind)) {
    for (const candidate of remainingItems) {
      if (candidate.seq <= baseItem.seq) continue;
      if (entityKey(candidate) !== key) continue;
      if (candidate.state !== 'pending' || !candidate.expected) continue;
      if (candidate.kind === baseItem.kind && candidate.target_id === baseItem.target_id) {
        return [{ item: candidate, fields: null }];
      }
    }
  }
  return [];
}

function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameValue(a[k], b[k]));
}

function sameItemList(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.seq !== y.seq
      || x.op_id !== y.op_id
      || x.state !== y.state
      || x.force !== y.force
      || x.error?.status !== y.error?.status
      || x.error?.code !== y.error?.code
      || x.error?.message !== y.error?.message
      || !sameValue(x.expected, y.expected)
      || !sameValue(x.error?.current, y.error?.current)
      || x.meta?.recalibrated !== y.meta?.recalibrated
    ) return false;
  }
  return true;
}

export function createSyncEngine({
  store,
  transport,
  lock = (fn) => fn(),
  broadcast = () => {},
  onStatusChange,
  onItemConfirmed,
  onDrained,
  now = () => new Date().toISOString(),
  randomId = defaultRandomId,
} = {}) {
  let items = [];
  let cachedItems = Object.freeze([]);
  let cachedSnapshot = null;
  let syncing = false;
  let activeFlush = null;
  let rerunRequested = false;
  const subs = new Set();
  const waiters = new Map();

  function replaceItems(next, { forceSnapshot = false } = {}) {
    if (!forceSnapshot && sameItemList(items, next)) return false;
    items = next;
    cachedItems = Object.freeze(items.map((i) => ({ ...i })));
    cachedSnapshot = null;
    return true;
  }

  function setSyncing(next) {
    if (syncing === next) return false;
    syncing = next;
    cachedSnapshot = null;
    return true;
  }

  function getState() {
    if (cachedSnapshot) return cachedSnapshot;
    const blockedKeys = new Set();
    let blockedItem = null;
    let runnableCount = 0;
    for (const item of cachedItems) {
      const key = entityKey(item);
      if (item.state === 'conflict' || item.state === 'error') {
        if (!blockedItem) blockedItem = item;
        blockedKeys.add(key);
      } else if (item.state === 'pending' && !blockedKeys.has(key)) {
        runnableCount += 1;
      }
    }
    cachedSnapshot = {
      items: cachedItems,
      syncing,
      blockedItem,
      pendingCount: cachedItems.length,
      runnableCount,
    };
    return cachedSnapshot;
  }

  function notify() {
    const snapshot = getState();
    subs.forEach((fn) => fn(snapshot));
  }

  function settleWaiter(opId, outcome) {
    const entry = waiters.get(opId);
    if (!entry) return;
    waiters.delete(opId);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(outcome);
  }

  function settlePendingWaiters() {
    for (const opId of [...waiters.keys()]) {
      const item = items.find((i) => i.op_id === opId);
      settleWaiter(opId, { status: 'queued', item: item || null });
    }
  }

  function buildMethod(kind) {
    if (kind === 'shelf') return 'PUT';
    if (kind === 'update_log' || kind === 'update_quote') return 'PATCH';
    if (kind === 'delete_log' || kind === 'delete_quote') return 'DELETE';
    return 'POST';
  }

  function buildPath(kind, bookId, targetId = null) {
    const encoded = encodeURIComponent(bookId);
    if (kind === 'progress') return `/books/${encoded}/progress`;
    if (kind === 'quote') return `/books/${encoded}/quotes`;
    if (kind === 'log') return `/books/${encoded}/logs`;
    if (kind === 'update_log' || kind === 'delete_log') return `/logs/${encodeURIComponent(targetId)}`;
    if (kind === 'update_quote' || kind === 'delete_quote') return `/quotes/${encodeURIComponent(targetId)}`;
    return `/books/${encoded}/shelf`;
  }

  async function init() {
    const loaded = await store.getAll();
    replaceItems(loaded, { forceSnapshot: true });
    notify();
    return getState();
  }

  async function reloadFromStore() {
    const loaded = await store.getAll();
    if (replaceItems(loaded)) notify();
    return getState();
  }

  async function sendItem(head) {
    const isDelete = head.method === 'DELETE';
    const path = isDelete
      ? `${head.path}${head.path.includes('?') ? '&' : '?'}op_id=${encodeURIComponent(head.op_id)}`
      : head.path;
    const body = isDelete ? undefined : {
      ...head.payload,
      op_id: head.op_id,
      ...(!head.force && head.expected ? { expected: head.expected } : {}),
    };
    try {
      return await transport({
        method: head.method,
        path,
        body,
        item: head,
      });
    } catch (err) {
      return { ok: false, kind: 'transient', message: err?.message || 'Sem conexão com o servidor.' };
    }
  }

  function pickNextRunnable(list) {
    const blockedKeys = new Set();
    for (const item of list) {
      const key = entityKey(item);
      if (item.state !== 'pending') {
        blockedKeys.add(key);
        settleWaiter(item.op_id, { status: item.state, item, error: item.error });
        continue;
      }
      if (blockedKeys.has(key)) continue;
      return item;
    }
    return null;
  }

  async function drainOnce() {
    const initial = await store.getAll();
    replaceItems(initial);
    if (!items.length) {
      notify();
      settlePendingWaiters();
      return;
    }

    setSyncing(true);
    notify();
    const confirmedOps = [];
    let storeChanged = false;

    try {
      while (true) {
        const current = await store.getAll();
        replaceItems(current);
        const head = pickNextRunnable(items);
        if (!head) break;

        const res = await sendItem(head);

        if (res.ok) {
          await store.delete(head.seq);
          storeChanged = true;
          let remaining = items.filter((i) => i.seq !== head.seq);
          if (head.force && res.data) {
            for (const { item: dep, fields } of findNextDependents(head, remaining)) {
              const recal = recalibrateExpectedFromSource(dep, res.data, true, fields);
              if (recal) {
                await store.put(recal);
                remaining = remaining.map((i) => (i.seq === recal.seq ? recal : i));
              }
            }
          }
          replaceItems(remaining, { forceSnapshot: true });
          const confirmed = onItemConfirmed?.(head, res.data);
          if (confirmed && typeof confirmed.then === 'function') await confirmed;
          confirmedOps.push(head);
          settleWaiter(head.op_id, { status: 'synced', item: head, result: res.data });
          notify();
          continue;
        }

        if (res.kind === 'transient') {
          onStatusChange?.({ offline: true });
          break;
        }

        const nextState = res.kind === 'conflict' ? 'conflict' : 'error';
        const errorInfo = {
          status: res.status || (nextState === 'conflict' ? 409 : 400),
          code: res.code || (nextState === 'conflict' ? 'conflict' : null),
          message: res.message || 'Não foi possível concluir a alteração.',
          ...(res.current !== undefined ? { current: res.current } : {}),
        };
        const updated = { ...head, state: nextState, error: errorInfo };
        await store.put(updated);
        storeChanged = true;
        replaceItems(items.map((i) => (i.seq === head.seq ? updated : i)), { forceSnapshot: true });
        settleWaiter(head.op_id, { status: nextState, item: updated, error: errorInfo });
        onStatusChange?.({ offline: false });
        notify();
        // Continua o loop para drenar itens pendentes de outros livros não bloqueados.
      }
    } finally {
      setSyncing(false);
      const after = await store.getAll();
      replaceItems(after);
      if (confirmedOps.length > 0) {
        onStatusChange?.({ offline: false });
        await onDrained?.(confirmedOps);
      }
      if (storeChanged) {
        broadcast({ type: 'drained', confirmed: confirmedOps.length });
      }
      notify();
    }
  }

  async function flush() {
    if (activeFlush) {
      rerunRequested = true;
      return activeFlush;
    }
    activeFlush = (async () => {
      try {
        do {
          rerunRequested = false;
          await lock(() => drainOnce());
        } while (rerunRequested);
      } finally {
        activeFlush = null;
        settlePendingWaiters();
      }
      return getState();
    })();
    return activeFlush;
  }

  async function enqueue({ kind, book, payload = {}, targetId = null, meta = null, expected = null, waitMs = 1200 }) {
    const opId = randomId();
    const record = {
      op_id: opId,
      kind,
      book_id: book.id,
      book_title: book.title || 'Livro',
      book_snapshot: bookSnapshot(book),
      ...(targetId !== null && targetId !== undefined ? { target_id: targetId } : {}),
      ...(meta ? { meta } : {}),
      method: buildMethod(kind),
      path: buildPath(kind, book.id, targetId),
      payload,
      expected,
      created_at: now(),
      state: 'pending',
      error: null,
      force: false,
    };
    const seq = await store.add(record);
    const saved = { ...record, seq };
    replaceItems([...items, saved].sort((a, b) => a.seq - b.seq), { forceSnapshot: true });
    notify();
    broadcast({ type: 'updated' });

    if (waitMs <= 0) {
      flush().catch(() => {});
      return { status: 'queued', item: saved };
    }

    const waitPromise = new Promise((resolve) => {
      const timer = setTimeout(() => settleWaiter(opId, { status: 'queued', item: saved }), waitMs);
      waiters.set(opId, { resolve, timer });
    });

    flush().catch(() => {
      settleWaiter(opId, { status: 'queued', item: saved });
    });

    return waitPromise;
  }

  async function retryItem(seq, { force = false } = {}) {
    let found = false;
    await lock(async () => {
      const all = await store.getAll();
      const current = all.find((i) => i.seq === seq);
      if (!current) {
        if (replaceItems(all)) notify();
        return;
      }
      found = true;
      const updated = { ...current, state: 'pending', error: null, force: force || current.force };
      await store.put(updated);
      replaceItems(all.map((i) => (i.seq === seq ? updated : i)), { forceSnapshot: true });
      notify();
      broadcast({ type: 'updated' });
    });
    if (!found) return getState();
    return flush();
  }

  async function discardItem(seq) {
    let shouldFlush = false;
    await lock(async () => {
      const all = await store.getAll();
      const removed = all.find((i) => i.seq === seq);
      if (!removed) {
        if (replaceItems(all)) notify();
        return;
      }
      await store.delete(seq);
      let remaining = all.filter((i) => i.seq !== seq);
      const source = removed.error?.current || removed.expected || null;
      for (const { item: dep, fields } of findNextDependents(removed, remaining)) {
        const recal = recalibrateExpectedFromSource(dep, source, !!removed.error?.current, fields);
        if (recal) {
          await store.put(recal);
          remaining = remaining.map((i) => (i.seq === recal.seq ? recal : i));
        }
      }
      replaceItems(remaining, { forceSnapshot: true });
      shouldFlush = getState().runnableCount > 0;
      notify();
      broadcast({ type: 'updated' });
    });
    await onDrained?.([]);
    if (shouldFlush) {
      return flush();
    }
    return getState();
  }

  return {
    init,
    getState,
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    enqueue,
    flush,
    retryItem,
    discardItem,
    reloadFromStore,
  };
}
