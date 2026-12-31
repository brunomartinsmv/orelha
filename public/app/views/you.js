import { html, useState } from '/vendor/htm-preact.js';
import { authorLine, filterQuotes, invalidate, num, plural, ratingText, useFetch } from '../lib.js';
import { Cover, ErrorBox, Icon, PageHeader, Stars, ThemeToggle } from '../ui.js';
import { QuoteActions } from '../sheets.js';
import { DemoNotice } from './home.js';

function guideHref(book) {
  return `/quadrinhos/guia/${book.guide_id}${book.arc_name ? `?arco=${encodeURIComponent(book.arc_name)}` : ''}`;
}

export function Favorites({ items }) {
  const books = (items || []).filter(Boolean);
  return html`<section class="section">
    <div class="section-head"><h2 class="section-title">Meus favoritos</h2></div>
    ${books.length > 0
      ? html`<div class="fav-grid">
          ${books.map((book) => {
            const isGuide = !!book.guide_id;
            const href = isGuide ? guideHref(book) : `/livro/${encodeURIComponent(book.id)}`;
            const meta = [book.title, authorLine(book), book.rating ? `${ratingText(book.rating)} estrelas` : null].filter(Boolean).join(', ');
            return html`<a key=${book.id} class="cover-link fav-item" href=${href} title=${meta} aria-label=${meta}>
              <${Cover} book=${book} />
              ${book.rating && html`<div class="fav-rating"><${Stars} value=${book.rating} size=${13} />${isGuide && html`<span>${ratingText(book.rating)}</span>`}</div>`}
            </a>`;
          })}
        </div>`
      : html`<p class="muted fav-empty-copy">Dê nota às suas leituras para ver seus favoritos aqui.</p>`}
  </section>`;
}

export function YouView() {
  const { data, error } = useFetch('/profile');
  if (error && !data) return html`<main class="page"><${ErrorBox} error=${error} onRetry=${invalidate} /></main>`;
  if (!data) return html`<main class="page"><div class="skel" style="height:60px;margin-top:20px"></div></main>`;
  const { counts } = data;
  const year = new Date().getFullYear();
  return html`<main class="page">
    ${data.demo && html`<${DemoNotice} />`}
    <div class="topbar" style="margin-bottom:0;align-items:flex-start">
      <h1 class="you-name">${data.name}</h1>
      <div class="topbar-actions">
        <${ThemeToggle} className="mobile-only" />
        <a class="icon-btn" href="/ajustes" aria-label="Ajustes" title="Ajustes"><${Icon.gear} /></a>
      </div>
    </div>
    <div class="you-counts">
      <a href="/estante"><b>${num(counts.books)}</b>livros lidos</a>
      <a href="/numeros"><b>${num(counts.pages)}</b>páginas</a>
      <a href="/numeros"><b>${num(data.goal.done)}</b>em ${year}</a>
    </div>

    <${Favorites} items=${data.favorites} />

    <section class="section">
      <div class="menu">
        <a href="/numeros"><${Icon.chart} /> Números da leitura <span class="count"><${Icon.chevron} /></span></a>
        ${data.comic_mode && html`<a href="/quadrinhos"><${Icon.comic} /> Quadrinhos e guias <span class="count">${data.comic_counts?.guides ?? 0}<${Icon.chevron} /></span></a>`}
        <a href="/colecoes"><${Icon.collection} /> Coleções <span class="count">${counts.collections ?? 0}<${Icon.chevron} /></span></a>
        <a href="/listas"><${Icon.list} /> Listas <span class="count">${counts.lists}<${Icon.chevron} /></span></a>
        <a href="/trechos"><${Icon.quote} /> Trechos <span class="count">${counts.quotes}<${Icon.chevron} /></span></a>
      </div>
    </section>
  </main>`;
}

export function QuotesView() {
  const { data, error } = useFetch('/quotes');
  const [q, setQ] = useState('');
  const shown = filterQuotes(data || [], q);
  return html`<main class="page">
    <${PageHeader} title="Trechos" back="/voce" />
    ${error && !data && html`<${ErrorBox} error=${error} onRetry=${invalidate} />`}
    ${data && !data.length && html`<div class="empty" style="margin-top:18px">
      <h3>Nada sublinhado ainda</h3>
      <p>Na página de qualquer livro, toque em “Guardar trecho”.</p>
    </div>`}
    ${data?.length > 0 && html`<input class="input quote-search" type="search" placeholder="Palavra do trecho, livro ou autor" aria-label="Buscar nos trechos"
      autocapitalize="off" autocomplete="off" value=${q} onInput=${(e) => setQ(e.target.value)} />`}
    <p class="muted quote-count" role="status">${q.trim() ? (shown.length ? plural(shown.length, 'trecho encontrado', 'trechos encontrados') : `Nada com “${q.trim()}”.`) : ''}</p>
    <div>
      ${shown.map((q) => html`<div key=${q.id} class=${`quote-item ${q.pending ? 'pending' : ''}`}>
        <blockquote>${q.text}</blockquote>
        <div class="quote-foot">
          <a href=${`/livro/${encodeURIComponent(q.book.id)}`}>${q.book.title}${q.page ? `, p. ${q.page}` : ''}</a>
          ${q.pending ? html`<span>aguardando sincronização</span>` : html`<${QuoteActions} book=${q.book} quote=${q} />`}
        </div>
      </div>`)}
    </div>
  </main>`;
}
