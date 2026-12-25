import { Component, html, render, useEffect, useLayoutEffect, useState } from '/vendor/htm-preact.js';
import {
  initRouter,
  initSync,
  isMemoryFallback,
  isOffline,
  navigate,
  onOffline,
  onStorageFallback,
  plural,
  setPageTitle,
  syncNow,
  useRoute,
  useSyncState,
  useFetch,
} from './lib.js';
import { ShortcutsSheet, SyncSheet } from './sheets.js';
import { createShortcuts, singleKeysEnabled } from './shortcuts.js';
import { Icon, ThemeToggle, Toaster } from './ui.js';
import { HomeView } from './views/home.js';
import { SearchView } from './views/search.js';
import { BookView } from './views/book.js';
import { ShelfView } from './views/shelf.js';
import { DiscoverView } from './views/discover.js';
import { YouView, QuotesView } from './views/you.js';
import { StatsView } from './views/stats.js';
import { ListsView, ListView } from './views/lists.js';
import { CollectionsView, CollectionView } from './views/collections.js';
import { ComicsView, ComicGuideView } from './views/comics.js';
import { SettingsView } from './views/settings.js';

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function match(path) {
  const m = (re) => path.match(re);
  let r;
  if (path === '/') return { view: HomeView, title: '', tab: 'home' };
  if (path === '/buscar') return { view: SearchView, title: 'Buscar', tab: 'search' };
  if ((r = m(/^\/livro\/([^/]+)$/))) return { view: BookView, title: 'Livro', props: { id: safeDecode(r[1]) }, key: r[1] };
  if (path === '/estante') return { view: ShelfView, title: 'Estante', tab: 'shelf' };
  if (path === '/diario') return { view: ShelfView, title: 'Diário', props: { focus: 'diary' }, tab: 'shelf' };
  if (path === '/descobrir') return { view: DiscoverView, title: 'Descobrir', tab: 'discover' };
  if (path === '/voce') return { view: YouView, title: 'Você', tab: 'you' };
  if (path === '/numeros') return { view: StatsView, title: 'Números', tab: 'you' };
  if (path === '/trechos') return { view: QuotesView, title: 'Trechos', tab: 'you' };
  if (path === '/listas') return { view: ListsView, title: 'Listas', tab: 'you' };
  if ((r = m(/^\/listas\/(\d+)$/))) return { view: ListView, title: 'Lista', props: { id: r[1] }, tab: 'you', key: r[1] };
  if (path === '/colecoes') return { view: CollectionsView, title: 'Coleções', tab: 'shelf' };
  if ((r = m(/^\/colecoes\/(\d+)$/))) return { view: CollectionView, title: 'Coleção', props: { id: r[1] }, tab: 'shelf', key: `col:${r[1]}` };
  if (path === '/quadrinhos') return { view: ComicsView, title: 'Quadrinhos', tab: 'comics' };
  if ((r = m(/^\/quadrinhos\/guia\/(\d+)$/))) return { view: ComicGuideView, title: 'Guia de leitura', props: { id: r[1] }, tab: 'comics', key: `guide:${r[1]}` };
  if (path === '/ajustes') return { view: SettingsView, title: 'Ajustes', tab: 'you' };
  return { view: NotFound, title: 'Página não encontrada' };
}

function NotFound() {
  return html`<main class="page"><div class="empty" style="margin-top:40px"><h3>Esta página caiu atrás da estante</h3><a class="btn" href="/">Voltar ao início</a></div></main>`;
}

class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error) {
    console.error('Erro na interface do Orelha:', error);
  }

  render() {
    if (this.state.error) {
      return html`<main class="page">
        <div class="empty" style="margin-top:40px">
          <h3>Algo saiu do lugar</h3>
          <p class="muted" style="margin:8px 0 16px">${this.state.error?.message || 'Não foi possível exibir esta tela.'}</p>
          <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">
            <button type="button" class="btn primary" onClick=${() => this.setState({ error: null })}>Tentar de novo</button>
            <button type="button" class="btn" onClick=${() => { this.setState({ error: null }); navigate('/'); }}>Voltar ao início</button>
          </div>
        </div>
      </main>`;
    }
    return this.props.children;
  }
}

function TabBar({ tab, comicMode = false }) {
  const item = (id, href, label, icon) => html`<a class=${`tab ${tab === id ? 'active' : ''}`} href=${href} aria-current=${tab === id ? 'page' : undefined}>${icon}<span>${label}</span></a>`;
  const isSearch = tab === 'search';
  return html`<nav class="tabbar" aria-label="Principal">
    <a class="logo desktop-logo" href="/"><${Icon.logo} /> orelha</a>
    ${item('home', '/', 'Início', html`<${Icon.home} />`)}
    ${item('shelf', '/estante', 'Livros', html`<${Icon.shelf} />`)}
    ${comicMode && html`<a class=${`tab desktop-only-tab ${tab === 'comics' ? 'active' : ''}`} href="/quadrinhos" aria-current=${tab === 'comics' ? 'page' : undefined}><${Icon.comic} /><span>Quadrinhos</span></a>`}
    <a class=${`tab-add ${isSearch ? 'active' : ''}`} href=${tab === 'comics' ? '/buscar?tipo=quadrinhos' : '/buscar'} aria-label="Buscar e registrar um livro ou quadrinho" aria-current=${isSearch ? 'page' : undefined}><${Icon.plus} /><span>Registrar</span></a>
    ${item('discover', '/descobrir', 'Descobrir', html`<${Icon.compass} />`)}
    ${item('you', '/voce', 'Você', html`<${Icon.you} />`)}
    <${ThemeToggle} className="desktop-only" />
  </nav>`;
}

// No iPhone (PWA standalone com viewport-fit=cover), o WebKit na abertura às vezes posiciona
// elementos fixed/bottom:0 descontando a barra de status até o primeiro scrollTo(0, 0).
function settleViewport() {
  if (window.innerWidth >= 820 || window.scrollY !== 0) return;
  if (document.body.classList.contains('locked')) return;
  if (document.activeElement?.matches?.('input, textarea, select')) return;
  window.scrollTo(0, 0);
  const bar = document.querySelector('.tabbar');
  if (bar) {
    bar.style.bottom = '-0.5px';
    requestAnimationFrame(() => { bar.style.bottom = ''; });
  }
}

function SyncStatusPill({ offline, memoryFallback, onOpen }) {
  const { syncing, blockedItem, pendingCount, runnableCount = 0 } = useSyncState();
  if (!offline && !pendingCount && !memoryFallback) return null;

  const hasError = !!blockedItem;
  const canSyncNow = runnableCount > 0 && !syncing;
  const cls = `offline-pill sync-pill ${hasError ? 'has-error' : pendingCount ? 'has-pending' : ''}`;

  let label;
  if (blockedItem?.state === 'conflict') {
    label = runnableCount > 0
      ? `Conflito na fila · ${plural(runnableCount, 'outro pendente', 'outros pendentes')}`
      : 'Conflito na sincronização · revisar';
  } else if (blockedItem?.state === 'error') {
    label = blockedItem.error?.code === 'log_deleted'
      ? (runnableCount > 0
        ? `Registro apagado na fila · ${plural(runnableCount, 'outro pendente', 'outros pendentes')}`
        : 'Registro apagado em outro aparelho · revisar')
      : (runnableCount > 0
        ? `Falha em 1 item · ${plural(runnableCount, 'outro pendente', 'outros pendentes')}`
        : 'Falha ao sincronizar · revisar');
  } else if (syncing) {
    label = 'Sincronizando…';
  } else if (pendingCount > 0) {
    const suffix = memoryFallback ? ' (só nesta aba)' : '';
    label = offline
      ? `Sem conexão · ${plural(pendingCount, 'pendente', 'pendentes')}${suffix}`
      : `${plural(pendingCount, 'alteração aguardando', 'alterações aguardando')} sincronização${suffix}`;
  } else if (offline) {
    label = memoryFallback
      ? 'Sem conexão · armazenamento local indisponível nesta aba'
      : 'Sem conexão · leituras, páginas, trechos e status ficam na fila';
  } else {
    label = 'Armazenamento offline indisponível · pendentes ficam só nesta aba';
  }

  if (!pendingCount) {
    return html`<div class=${cls} role="status">${label}</div>`;
  }

  return html`<div class=${cls} role="status">
    <button type="button" class="sync-pill-main" onClick=${onOpen}>
      <span class="sync-dot" aria-hidden="true"></span>
      <span>${label}</span>
    </button>
    ${canSyncNow && html`<button type="button" class="sync-pill-btn" onClick=${() => syncNow()}>Sincronizar</button>`}
  </div>`;
}

// Com a busca já aberta, só devolve o foco: a consulta digitada continua lá.
function openSearch() {
  const input = location.pathname === '/buscar' && document.querySelector('.search-box input');
  if (input) input.focus();
  else navigate(location.pathname.startsWith('/quadrinhos') ? '/buscar?tipo=quadrinhos' : '/buscar');
}

function App() {
  const { path, search } = useRoute();
  const { data: profile } = useFetch('/profile');
  const comicMode = !!profile?.comic_mode;
  const [offline, setOffline] = useState(() => isOffline);
  const [memoryFallback, setMemoryFallback] = useState(() => isMemoryFallback);
  const [syncOpen, setSyncOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  useEffect(() => {
    setOffline(isOffline);
    return onOffline(setOffline);
  }, []);
  useEffect(() => {
    setMemoryFallback(isMemoryFallback);
    return onStorageFallback(setMemoryFallback);
  }, []);
  useEffect(() => {
    const kick = () => requestAnimationFrame(settleViewport);
    kick();
    const t1 = setTimeout(settleViewport, 100);
    const t2 = setTimeout(settleViewport, 360);
    document.fonts?.ready?.then(settleViewport);
    window.addEventListener('pageshow', kick);
    document.addEventListener('visibilitychange', kick);
    window.visualViewport?.addEventListener('resize', kick);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
      window.removeEventListener('pageshow', kick);
      document.removeEventListener('visibilitychange', kick);
      window.visualViewport?.removeEventListener('resize', kick);
    };
  }, []);
  useEffect(() => {
    const resolve = createShortcuts({
      singleKeys: singleKeysEnabled,
      blocked: () => document.body.classList.contains('locked'),
      comicMode: () => comicMode,
    });
    const onKey = (event) => {
      const action = resolve(event);
      if (!action) return;
      event.preventDefault();
      if (action.type === 'help') setHelpOpen(true);
      else if (action.type === 'search') openSearch();
      else if (action.path !== location.pathname) navigate(action.path);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [comicMode]);
  const { view: View, title, props, tab, key } = match(path);
  // Antes dos efeitos da tela, que podem trocar pelo nome do livro, da lista ou da coleção.
  useLayoutEffect(() => setPageTitle(title), [path]);
  return html`<div class="app">
    <${SyncStatusPill} offline=${offline} memoryFallback=${memoryFallback} onOpen=${() => setSyncOpen(true)} />
    <${View} key=${key || path} search=${search} ...${props} />
    <${TabBar} tab=${tab} comicMode=${comicMode} />
    ${syncOpen && html`<${SyncSheet} onClose=${() => setSyncOpen(false)} />`}
    ${helpOpen && html`<${ShortcutsSheet} onClose=${() => setHelpOpen(false)} />`}
    <${Toaster} />
  </div>`;
}

initRouter();
initSync().catch(() => {});
render(html`<${ErrorBoundary}><${App} /><//>`, document.getElementById('root'));

if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  let pendingReload = false;
  const tryReload = () => {
    if (reloading) return;
    const busy = document.body.classList.contains('locked')
      || document.activeElement?.matches?.('input, textarea, select');
    if (busy) {
      pendingReload = true;
      return;
    }
    reloading = true;
    location.reload();
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return;
    tryReload();
  });
  document.addEventListener('visibilitychange', () => {
    if (pendingReload && document.visibilityState === 'visible') tryReload();
  });
  navigator.serviceWorker.register('/sw.js').catch(() => { /* só disponível em HTTPS ou localhost */ });
}
