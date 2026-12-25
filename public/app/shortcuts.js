// Atalhos de teclado do computador. Só decide o que a tecla significa; quem navega é o main.js.

export const GO_TO = {
  i: ['/', 'Início'],
  e: ['/estante', 'Estante'],
  d: ['/descobrir', 'Descobrir'],
  n: ['/numeros', 'Números'],
  t: ['/trechos', 'Trechos'],
  v: ['/voce', 'Você'],
};

const SEQUENCE_MS = 1500;
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

// `singleKeys` desligado mantém apenas Ctrl+K / Cmd+K: teclas soltas atrapalham quem usa controle por voz.
export function createShortcuts({ now = () => Date.now(), singleKeys = () => true, blocked = () => false, comicMode = () => false } = {}) {
  let goUntil = 0;

  return function resolve(event) {
    const pendingGo = now() < goUntil;
    // Shift sozinho não encerra a sequência: ainda não é a segunda tecla.
    if (event.key === 'Shift') return null;
    goUntil = 0;
    if (event.defaultPrevented || event.isComposing || event.repeat) return null;
    if (event.target?.closest?.(EDITABLE) || blocked()) return null;

    const key = String(event.key || '').toLowerCase();
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && key === 'k') return { type: 'search' };
    if (event.ctrlKey || event.metaKey || event.altKey || !singleKeys()) return null;

    if (pendingGo && key === 'q' && comicMode()) return { type: 'go', path: '/quadrinhos' };
    if (pendingGo && Object.hasOwn(GO_TO, key)) return { type: 'go', path: GO_TO[key][0] };
    if (key === '/') return { type: 'search' };
    if (key === '?') return { type: 'help' };
    if (key === 'g') goUntil = now() + SEQUENCE_MS;
    return null;
  };
}

const STORAGE_KEY = 'orelha.shortcuts';

export function singleKeysEnabled() {
  try { return localStorage.getItem(STORAGE_KEY) !== 'off'; } catch { return true; }
}

export function setSingleKeysEnabled(enabled) {
  try {
    if (enabled) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, 'off');
  } catch { /* sem armazenamento: vale o padrão */ }
}
