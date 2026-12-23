// Cronômetro de leitura: uma sessão por vez, guardada em localStorage e igual em todas as abas.
// O tempo sai dos horários, não de um contador, então recarregar ou minimizar não perde nada.
const KEY = 'orelha.timer';

export function elapsedMs(session, now = Date.now()) {
  if (!session) return 0;
  return session.accumulated_ms + (session.running_since ? Math.max(0, now - session.running_since) : 0);
}

export function createTimer({ storage = globalThis.localStorage, target = globalThis, now = Date.now } = {}) {
  const listeners = new Set();
  // Sem armazenamento (modo privado), a sessão vive só na memória desta aba.
  let memory = null;

  const get = () => {
    let raw;
    try { raw = storage.getItem(KEY); } catch { return memory; }
    try {
      const saved = JSON.parse(raw);
      return saved?.book_id && Number.isFinite(saved.accumulated_ms) ? saved : null;
    } catch {
      return null;
    }
  };
  const set = (session) => {
    memory = session;
    try {
      if (session) storage.setItem(KEY, JSON.stringify(session));
      else storage.removeItem(KEY);
    } catch { /* continua na memória */ }
    listeners.forEach((fn) => fn(session));
    return session;
  };
  target.addEventListener?.('storage', (e) => {
    if (e.key === KEY || e.key === null) listeners.forEach((fn) => fn(get()));
  });

  return {
    get,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    start: (book) => get() || set({
      book_id: book.id, title: book.title, start_page: book.current_page ?? 0, accumulated_ms: 0, running_since: now(),
    }),
    pause: () => {
      const session = get();
      return session?.running_since ? set({ ...session, accumulated_ms: elapsedMs(session, now()), running_since: null }) : session;
    },
    resume: () => {
      const session = get();
      return session && !session.running_since ? set({ ...session, running_since: now() }) : session;
    },
    clear: () => set(null),
  };
}

export function clockText(ms) {
  const total = Math.floor(ms / 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const rest = `${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
  return hours ? `${hours}:${rest}` : rest;
}

export function durationText(seconds) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  return minutes % 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes / 60} h`;
}
