import { html, useEffect, useMemo, useRef, useState } from '/vendor/htm-preact.js';
import {
  act,
  api,
  authorLine,
  COMIC_FORMAT_LABEL,
  COMIC_FORMATS,
  fold,
  formatDate,
  invalidate,
  isOffline,
  MONTHS_SHORT,
  monthName,
  navigate,
  num,
  onOffline,
  ownedSummary,
  plural,
  progressMetrics,
  ratingText,
  STATUS,
  toast,
  useFetch,
  usePageTitle,
} from '../lib.js';
import { Cover, ErrorBox, Icon, PageHeader, Sheet, StarInput, Stars, Toggle } from '../ui.js';
import { BookPeek } from '../peek.js';

export function useOfflineState() {
  const [offline, setOffline] = useState(isOffline);
  useEffect(() => {
    setOffline(isOffline);
    return onOffline(setOffline);
  }, []);
  return offline;
}

function decodeXmlText(s) {
  return String(s || '').replace(/&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (raw, ent) => {
    const low = ent.toLowerCase();
    if (low === 'amp') return '&';
    if (low === 'lt') return '<';
    if (low === 'gt') return '>';
    if (low === 'quot') return '"';
    if (low === 'apos') return "'";
    const cp = low.startsWith('#x') ? parseInt(low.slice(2), 16) : Number(low.slice(1));
    return Number.isInteger(cp) && cp >= 0 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF)
      ? String.fromCodePoint(cp)
      : raw;
  });
}

export function formatIssueRef(item) {
  if (!item) return '';
  const yr = item.series_year ? ` (${item.series_year})` : '';
  const numPart = item.issue_number ? ` #${item.issue_number}` : '';
  return `${item.series_name}${yr}${numPart}`;
}

export function IssueDetailSheet({ issue, guideId = null, onClose }) {
  const offline = useOfflineState();
  const [busyRead, setBusyRead] = useState(false);
  const [busyImport, setBusyImport] = useState(false);
  const [overrideReadAt, setOverrideReadAt] = useState(undefined);
  const [overrideRating, setOverrideRating] = useState(undefined);
  const [overrideBookId, setOverrideBookId] = useState(undefined);

  useEffect(() => {
    setOverrideReadAt(undefined);
    setOverrideRating(undefined);
    setOverrideBookId(undefined);
  }, [issue?.id, issue?.series_name, issue?.issue_number]);

  const queryPath = useMemo(() => {
    if (!issue?.series_name) return null;
    const qs = new URLSearchParams({ series: issue.series_name, number: String(issue.issue_number || '1') });
    if (issue.series_year) qs.set('year', String(issue.series_year));
    if (issue.collected_in) qs.set('collected_in', issue.collected_in);
    if (issue.publisher) qs.set('publisher', issue.publisher);
    if (issue.id && (guideId || issue.guide_id)) qs.set('item_id', String(issue.id));
    if (issue.gcd_series_id) qs.set('gcd_series_id', String(issue.gcd_series_id));
    if (issue.gcd_issue_id) qs.set('gcd_issue_id', String(issue.gcd_issue_id));
    return `/comics/issue?${qs.toString()}`;
  }, [issue?.series_name, issue?.series_year, issue?.issue_number, issue?.collected_in, issue?.publisher, issue?.id, guideId, issue?.guide_id, issue?.gcd_series_id, issue?.gcd_issue_id]);

  const { data, loading } = useFetch(queryPath);
  const effGuideId = guideId || issue?.guide_id || data?.guide_id || null;
  const effItemId = (effGuideId && (issue?.id || data?.guide_item_id)) || null;
  const localReadAt = overrideReadAt !== undefined ? overrideReadAt : (data?.read_at ?? issue?.read_at ?? null);
  const localRating = overrideRating !== undefined ? overrideRating : (data?.rating ?? issue?.rating ?? null);
  const bookId = overrideBookId !== undefined ? overrideBookId : (data?.book_id ?? issue?.book_id ?? null);
  const ref = formatIssueRef(data || issue);
  const storyTitle = data?.title || issue?.title || null;
  const publisher = data?.publisher || issue?.publisher || null;
  const collectedIn = data?.collected_in || issue?.collected_in || null;
  const note = data?.note || issue?.note || null;
  const cover = data?.cover || issue?.cover || null;
  const coverKind = data?.cover_kind || issue?.cover_kind || null;
  const credits = data?.credits || {};
  const authors = [...new Set([...(credits.writer || []), ...(credits.artist || [])])];

  const coverBook = {
    id: bookId || `issue:${ref}`,
    title: ref,
    authors: authors.length ? authors : [publisher || 'Quadrinho'],
    cover,
  };

  const toggleRead = async () => {
    if (offline || !effGuideId || !effItemId || busyRead) return;
    const nextRead = !localReadAt;
    setBusyRead(true);
    const ok = await act(
      () => api(`/comics/guides/${effGuideId}/items/${effItemId}`, { method: 'PATCH', body: { read: nextRead } }),
      nextRead ? `${ref} marcada como lida.` : `${ref} desmarcada.`,
    );
    setBusyRead(false);
    if (ok) setOverrideReadAt(nextRead ? new Date().toLocaleDateString('en-CA') : null);
  };

  const setRating = async (val) => {
    if (offline || !effGuideId || !effItemId) return;
    setOverrideRating(val);
    await act(() => api(`/comics/guides/${effGuideId}/items/${effItemId}`, { method: 'PATCH', body: { rating: val } }));
  };

  const addToShelf = async () => {
    if (offline || busyImport) return;
    setBusyImport(true);
    const created = await act(
      () => api('/comics/from-issue', {
        method: 'POST',
        body: {
          series_name: issue.series_name,
          series_year: data?.series_year || issue.series_year || null,
          issue_number: issue.issue_number || '1',
          collected_in: collectedIn,
          publisher,
          guide_item_id: effItemId,
        },
      }),
      'Página da edição criada.',
    );
    setBusyImport(false);
    if (created?.id) setOverrideBookId(created.id);
  };

  return html`<${Sheet} title=${ref} onClose=${onClose}>
    <div class="issue-sheet-hero">
      <div class="issue-sheet-cover">
        <${Cover} book=${coverBook} size="L" />
        ${coverKind === 'collected' && html`<span class="issue-cover-tag">Capa do encadernado</span>`}
      </div>
      <div class="issue-sheet-meta">
        ${storyTitle && html`<h3 class="issue-sheet-story">${storyTitle}</h3>`}
        <div class="comic-pills" style="margin-top:6px">
          ${publisher && html`<span class="comic-pill strong">${publisher}</span>`}
          ${data?.release_date && html`<span class="comic-pill">${data.release_date}</span>`}
          ${data?.pages && html`<span class="comic-pill">${data.pages} pág.</span>`}
          ${data?.book?.owned_formats?.length > 0 && html`<span class="comic-pill">${ownedSummary(data.book.owned_formats)}</span>`}
          ${issue?.optional && html`<span class="comic-pill opt">Opcional</span>`}
        </div>
        ${(issue?.arc || data?.arc || issue?.guide_title || data?.guide_title) && html`<p class="muted" style="font-size:13px;margin-top:8px">
          ${[data?.guide_title || issue?.guide_title, data?.arc || issue?.arc].filter(Boolean).join(' · ')}
        </p>`}
        ${loading && !data && html`<p class="muted" style="font-size:13px;margin-top:8px">Buscando capa e detalhes da edição…</p>`}
        ${credits.writer?.length > 0 && html`<p class="issue-sheet-credit"><strong>Roteiro:</strong> ${credits.writer.join(', ')}</p>`}
        ${credits.artist?.length > 0 && html`<p class="issue-sheet-credit"><strong>Arte:</strong> ${credits.artist.join(', ')}</p>`}
        ${credits.colorist?.length > 0 && html`<p class="issue-sheet-credit"><strong>Cores:</strong> ${credits.colorist.join(', ')}</p>`}
        ${credits.cover_artist?.length > 0 && html`<p class="issue-sheet-credit"><strong>Capa:</strong> ${credits.cover_artist.join(', ')}</p>`}
      </div>
    </div>

    ${(!cover || coverKind === 'collected') && data && html`<div class="issue-cover-hint">
      <span>${coverKind === 'collected'
        ? 'Mostrando a capa do encadernado.'
        : 'Capa desta edição avulsa indisponível sem chave de catálogo.'}</span>
      <span class="issue-cover-links">
        ${data.external_url && html`<a href=${data.external_url} target="_blank" rel="noopener noreferrer">Ver edição na wiki</a>`}
        ${!data.has_single_issue_cover_source && html`<a href="/ajustes" onClick=${onClose}>Ativar capas avulsas</a>`}
      </span>
    </div>`}

    ${collectedIn && html`<p class="comic-collects" style="margin-top:12px">Encadernado: <strong>${collectedIn}</strong></p>`}
    ${note && html`<p class="muted" style="font-size:13.5px;margin-top:8px">${note}</p>`}
    ${data?.synopsis && html`<p class="prose" style="font-size:14.5px;margin-top:12px">${data.synopsis}</p>`}

    ${data?.characters?.length > 0 && html`<div class="tags" style="margin-top:12px">
      ${data.characters.slice(0, 10).map((c) => html`<span key=${c} class="tag">${c}</span>`)}
    </div>`}

    ${effGuideId && effItemId && html`<div class="issue-sheet-guide-actions">
      <button type="button" class=${`btn ${localReadAt ? '' : 'primary'} block`} disabled=${offline || busyRead} onClick=${toggleRead}>
        <${Icon.check} /> ${busyRead ? 'Salvando…' : localReadAt ? `Lida${localReadAt ? ` em ${formatDate(localReadAt)}` : ''} · Desmarcar` : 'Marcar edição como lida'}
      </button>
      ${!offline && html`<div style="margin-top:10px">
        <${StarInput} value=${localRating} onChange=${setRating} />
      </div>`}
    </div>`}

    <div class="btn-row" style="margin-top:14px">
      ${bookId
        ? html`<a class="btn small primary" href=${`/livro/${encodeURIComponent(bookId)}`} onClick=${onClose}><${Icon.open} /> Abrir página da edição</a>`
        : html`<button type="button" class="btn small" disabled=${offline || busyImport} onClick=${addToShelf}><${Icon.plus} /> ${busyImport ? 'Salvando…' : 'Criar página da edição'}</button>`}
      ${effGuideId && !guideId && html`<a class="btn small" href=${`/quadrinhos/guia/${effGuideId}`} onClick=${onClose}><${Icon.guide} /> Abrir guia</a>`}
      <a class="btn small" href=${`/buscar?tipo=quadrinhos&gcd=1&q=${encodeURIComponent(`${issue.series_name}${issue.series_year ? ` ${issue.series_year}` : ''}`)}`} onClick=${onClose}><${Icon.search} /> Ver série</a>
    </div>
  <//>`;
}

function PresetPreviewSheet({ slug, onInstall, installing, onSelectIssue, onClose }) {
  const { data: preset, error, loading } = useFetch(slug ? `/comics/presets/${encodeURIComponent(slug)}` : null);
  const [hideOptional, setHideOptional] = useState(false);

  const groupedArcs = useMemo(() => {
    if (!preset?.items) return [];
    const map = new Map();
    for (const item of preset.items) {
      if (hideOptional && item.optional) continue;
      const name = item.arc || 'Leitura principal';
      let entry = map.get(name);
      if (!entry) {
        entry = { name, order: item.arc_order ?? 0, items: [] };
        map.set(name, entry);
      }
      entry.items.push(item);
    }
    return [...map.values()].sort((a, b) => a.order - b.order);
  }, [preset?.items, hideOptional]);

  return html`<${Sheet} title=${preset?.title || 'Prévia do guia'} onClose=${onClose}>
    ${error && !preset && html`<${ErrorBox} error=${error} onRetry=${invalidate} />`}
    ${loading && !preset && html`<p class="muted" style="padding:14px 0">Carregando edições do guia…</p>`}
    ${preset && html`
      ${preset.subtitle && html`<p class="result-meta">${preset.subtitle}</p>`}
      ${preset.description && html`<p class="preset-desc" style="margin-top:8px">${preset.description}</p>`}
      <div class="comic-pills" style="margin-top:10px">
        <span class="comic-pill strong">${plural(preset.core_total, 'edição essencial', 'edições essenciais')}</span>
        ${preset.optional_count > 0 && html`<span class="comic-pill">+${preset.optional_count} opcionais</span>`}
        <span class="comic-pill">${plural(preset.arcs?.length || 0, 'arco', 'arcos')}</span>
      </div>
      ${preset.optional_count > 0 && html`<div class="guide-opt-toggle" style="margin-top:10px">
        <${Toggle} label=${`Ocultar opcionais (${preset.optional_count})`} checked=${hideOptional} onChange=${setHideOptional} />
      </div>`}
      <p class="muted" style="font-size:12.5px;margin-top:8px">Toque em qualquer edição para ver capa e detalhes antes de começar.</p>

      <div class="preset-preview-list">
        ${groupedArcs.map((arc, idx) => html`<details key=${`${arc.name}-${hideOptional}`} class="preset-preview-arc" open=${idx === 0 || groupedArcs.length <= 3}>
          <summary class="preset-preview-head">
            <span><strong>${idx + 1}. ${arc.name}</strong></span>
            <span class="muted" style="font-size:12.5px">${plural(arc.items.length, 'edição', 'edições')}</span>
          </summary>
          <div class="preset-preview-items">
            ${arc.items.map((item, j) => html`<button key=${`${arc.name}-${j}`} type="button" class="preset-preview-row"
              onClick=${() => onSelectIssue({ ...item, publisher: preset.publisher })}>
              <span style="min-width:0;text-align:left">
                <span class="issue-title-line">
                  <span class="issue-ref" style="font-size:14px">${formatIssueRef(item)}</span>
                  ${item.optional && html`<span class="comic-pill opt">Opcional</span>`}
                </span>
                ${(item.title || item.note || item.collected_in) && html`<span class="issue-meta" style="display:block">
                  ${[item.title, item.note, item.collected_in ? `Encadernado: ${item.collected_in}` : null].filter(Boolean).join(' · ')}
                </span>`}
              </span>
              <span class="issue-open-chevron"><${Icon.chevron} /></span>
            </button>`)}
          </div>
        </details>`)}
      </div>

      <div class="sticky-save">
        <button type="button" class="btn primary block" disabled=${installing} onClick=${() => onInstall(preset)}>
          ${installing ? 'Adicionando…' : preset.installed_guide_id ? 'Abrir guia ativo' : 'Começar este guia'}
        </button>
      </div>
    `}
  <//>`;
}

export function BeginnerGlossarySheet({ glossary = [], onClose }) {
  return html`<${Sheet} title="Guia rápido de quadrinhos" onClose=${onClose}>
    <p class="muted" style="font-size:14px;margin-bottom:14px">
      Começando agora? Esses são os poucos termos que você encontra em guias e capas de HQs.
    </p>
    <dl class="comic-glossary">
      ${glossary.map((g) => html`<div key=${g.term}>
        <dt>${g.term}</dt>
        <dd>${g.summary}</dd>
      </div>`)}
    </dl>
    <div class="comic-tip-box">
      <strong>Dica para Guerras Secretas</strong>
      <p>Você pode seguir o guia da saga edição por edição e ir lendo o guia do Doutor Destino ou dos X-Men em paralelo. Itens com <code>*</code> são opcionais e podem ser ocultados no topo do guia.</p>
    </div>
  <//>`;
}

export function GcdSeriesSheet({ seriesId, initialMeta = null, onClose }) {
  const { data, error, loading } = useFetch(seriesId ? `/comics/gcd/series/${seriesId}` : null);
  const [busy, setBusy] = useState(null);
  const info = data || initialMeta;

  const importAs = async (mode) => {
    if (busy) return;
    setBusy(mode);
    const res = await act(
      () => api('/comics/from-gcd', { method: 'POST', body: { gcd_series_id: seriesId, mode } }),
      mode === 'guide' ? 'Guia de leitura criado.' : 'Série adicionada à estante de quadrinhos.',
    );
    setBusy(null);
    if (res) {
      onClose();
      navigate(mode === 'guide' ? `/quadrinhos/guia/${res.id}` : `/livro/${encodeURIComponent(res.id)}`);
    }
  };

  return html`<${Sheet} title=${info?.name || 'Série de quadrinhos'} onClose=${onClose}>
    ${error && !data && html`<${ErrorBox} error=${error} onRetry=${invalidate} />`}
    ${loading && !data && html`<p class="muted" style="padding:14px 0">Consultando edições no Grand Comics Database…</p>`}
    ${data && html`
      <div class="gcd-head">
        <div class="comic-pills">
          ${data.publisher && html`<span class="comic-pill strong">${data.publisher}</span>`}
          ${data.comic_format && html`<span class="comic-pill">${COMIC_FORMAT_LABEL[data.comic_format] || data.comic_format}</span>`}
          ${data.year_began && html`<span class="comic-pill">${data.year_began}${data.year_ended && data.year_ended !== data.year_began ? `–${data.year_ended}` : ''}</span>`}
          <span class="comic-pill">${plural(data.total_issues, 'edição', 'edições')}</span>
        </div>
        ${(data.credits?.writer?.length > 0 || data.credits?.artist?.length > 0) && html`<p class="muted" style="font-size:13px;margin-top:8px">
          ${[
            data.credits.writer?.length ? `Roteiro: ${data.credits.writer.join(', ')}` : null,
            data.credits.artist?.length ? `Arte: ${data.credits.artist.join(', ')}` : null,
          ].filter(Boolean).join(' · ')}
        </p>`}
        ${data.characters?.length > 0 && html`<div class="tags" style="margin-top:8px">
          ${data.characters.slice(0, 8).map((c) => html`<span key=${c} class="tag">${c}</span>`)}
        </div>`}
      </div>

      <div class="btn-row" style="margin:14px 0">
        ${data.issues?.length > 0 && html`<button type="button" class="btn primary small" disabled=${!!busy} onClick=${() => importAs('guide')}>
          <${Icon.guide} /> ${busy === 'guide' ? 'Criando guia…' : `Criar guia (${plural(data.issues.length, 'edição', 'edições')})`}
        </button>`}
        <button type="button" class="btn small" disabled=${!!busy} onClick=${() => importAs('book')}>
          <${Icon.plus} /> ${busy === 'book' ? 'Salvando…' : 'Adicionar à estante'}
        </button>
      </div>

      ${data.truncated && html`<p class="muted" style="font-size:12px;margin-bottom:8px">Mostrando as primeiras ${num(data.issues.length)} de ${num(data.total_issues)} edições.</p>`}

      <div class="gcd-issues">
        ${(data.issues || []).map((iss) => html`<div key=${iss.gcd_issue_id || iss.number} class="gcd-issue-row">
          <span class="gcd-issue-num">#${iss.number}</span>
          <div style="min-width:0">
            <div class="gcd-issue-title">${iss.title || `${data.name} #${iss.number}`}</div>
            <div class="result-meta">
              ${[
                iss.publication_date || iss.year,
                iss.pages ? `${iss.pages} pág.` : null,
                iss.credits?.writer?.length ? iss.credits.writer[0] : null,
                iss.credits?.artist?.length ? `arte: ${iss.credits.artist[0]}` : null,
              ].filter(Boolean).join(' · ')}
            </div>
            ${iss.synopsis && html`<p class="gcd-issue-syn">${iss.synopsis}</p>`}
          </div>
        </div>`)}
      </div>
    `}
  <//>`;
}

function NewGuideSheet({ guide = null, onClose }) {
  const editing = !!guide;
  const [mode, setMode] = useState(editing ? 'empty' : 'text');
  const [title, setTitle] = useState(guide?.title || '');
  const [subtitle, setSubtitle] = useState(guide?.subtitle || '');
  const [publisher, setPublisher] = useState(guide?.publisher || '');
  const [creator, setCreator] = useState(guide?.creator || '');
  const [characters, setCharacters] = useState((guide?.characters || []).join(', '));
  const [description, setDescription] = useState(guide?.description || '');
  const [rawText, setRawText] = useState('');
  const [cblXml, setCblXml] = useState('');
  const [cblName, setCblName] = useState('');
  const [saving, setSaving] = useState(false);
  const fileRef = useRef(null);

  const onCblFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const txt = await file.text();
      setCblXml(txt);
      setCblName(file.name);
      if (!title.trim()) {
        const m = txt.match(/<Name[^>]*>([\s\S]*?)<\/Name>/i);
        const derived = m ? decodeXmlText(m[1]).trim() : file.name.replace(/\.cbl$/i, '');
        if (derived) setTitle(derived);
      }
    } catch {
      toast('Não consegui ler o arquivo .cbl.', 'err');
    }
    e.target.value = '';
  };

  const save = async (e) => {
    e.preventDefault();
    if (saving) return;
    if (!title.trim() && !(mode === 'cbl' && cblXml)) return;
    setSaving(true);
    const body = {
      title: title.trim() || undefined,
      subtitle: subtitle.trim() || null,
      publisher: publisher.trim() || null,
      creator: creator.trim() || null,
      characters: characters.split(/[,;]/).map((s) => s.trim()).filter(Boolean),
      description: description.trim() || null,
      ...(!editing && mode === 'text' ? { raw_text: rawText } : {}),
      ...(!editing && mode === 'cbl' ? { cbl_xml: cblXml } : {}),
    };
    const res = await act(
      () => (editing
        ? api(`/comics/guides/${guide.id}`, { method: 'PATCH', body })
        : api('/comics/guides', { method: 'POST', body })),
    );
    setSaving(false);
    if (res) {
      if (res.truncated) toast('Guia salvo com as primeiras 600 edições (limite por importação).');
      else toast(editing ? 'Guia atualizado.' : 'Guia de leitura criado.');
      onClose();
      if (!editing) navigate(`/quadrinhos/guia/${res.id}`);
    }
  };

  const canSubmit = editing
    ? !!title.trim()
    : (mode === 'cbl' ? !!cblXml : mode === 'text' ? (!!title.trim() && !!rawText.trim()) : !!title.trim());

  return html`<${Sheet} title=${editing ? 'Editar guia de leitura' : 'Novo guia de leitura'} onClose=${onClose}>
    <form onSubmit=${save}>
      ${!editing && html`<div class="seg" role="group" aria-label="Como criar o guia">
        <button type="button" class=${mode === 'text' ? 'on' : ''} aria-pressed=${mode === 'text'} onClick=${() => setMode('text')}>Colar lista</button>
        <button type="button" class=${mode === 'cbl' ? 'on' : ''} aria-pressed=${mode === 'cbl'} onClick=${() => setMode('cbl')}>Arquivo .cbl</button>
        <button type="button" class=${mode === 'empty' ? 'on' : ''} aria-pressed=${mode === 'empty'} onClick=${() => setMode('empty')}>Manual</button>
      </div>`}

      <label class="field">
        <span>Nome do guia ou saga</span>
        <input class="input" required=${mode !== 'cbl'} placeholder="Ex.: Guerras Secretas, Batman: Ano Um" value=${title} onInput=${(e) => setTitle(e.target.value)} />
      </label>

      ${!editing && mode === 'text' && html`<label class="field">
        <span>Ordem de leitura (uma entrada por linha)</span>
        <textarea class="input" rows="7" required placeholder=${'# Arco: Avengers World\nAvengers (2012) #1-3\nNew Avengers (2013) #1-3\nAvengers World (2014) #1-4*'} value=${rawText} onInput=${(e) => setRawText(e.target.value)}></textarea>
        <p class="owned-hint">Use <code># Nome do arco</code> para separar fases, <code>#1-6</code> para expandir intervalos, <code>*</code> no fim para opcionais e <code>| nota</code> para lembretes.</p>
      </label>`}

      ${!editing && mode === 'cbl' && html`<div class="field">
        <span class="field-label">Arquivo ComicBookLover (.cbl)</span>
        <button type="button" class="btn block" onClick=${() => fileRef.current.click()}>
          <${Icon.upload} /> ${cblName ? `Arquivo: ${cblName}` : 'Escolher arquivo .cbl'}
        </button>
        <input ref=${fileRef} type="file" accept=".cbl,.xml,text/xml,application/xml" hidden onChange=${onCblFile} />
        <p class="owned-hint">Formato padrão usado em repositórios como CBL-ReadingLists.</p>
      </div>`}

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <label class="field"><span>Editora (opcional)</span><input class="input" placeholder="Ex.: Marvel, DC, Image" value=${publisher} onInput=${(e) => setPublisher(e.target.value)} /></label>
        <label class="field"><span>Autoria (opcional)</span><input class="input" placeholder="Ex.: Jonathan Hickman" value=${creator} onInput=${(e) => setCreator(e.target.value)} /></label>
      </div>
      <label class="field"><span>Personagens ou equipes (vírgula)</span><input class="input" placeholder="Ex.: Doutor Destino, X-Men, Vingadores" value=${characters} onInput=${(e) => setCharacters(e.target.value)} /></label>
      <label class="field"><span>Subtítulo ou período (opcional)</span><input class="input" placeholder="Ex.: Marvel · 2009–2016" value=${subtitle} onInput=${(e) => setSubtitle(e.target.value)} /></label>
      <label class="field"><span>Descrição (opcional)</span><textarea class="input" rows="2" style="min-height:70px" value=${description} onInput=${(e) => setDescription(e.target.value)}></textarea></label>

      <div class="sticky-save">
        <button class="btn primary block" disabled=${saving || !canSubmit}>${saving ? 'Salvando…' : editing ? 'Salvar alterações' : 'Criar guia'}</button>
      </div>
    </form>
  <//>`;
}

function AppendIssuesSheet({ guide, onClose }) {
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);

  const save = async (e) => {
    e.preventDefault();
    if (!text.trim() || saving) return;
    setSaving(true);
    const res = await act(
      () => api(`/comics/guides/${guide.id}`, { method: 'PATCH', body: { append_text: text } }),
    );
    setSaving(false);
    if (res) {
      toast(res.truncated ? 'Primeiras 600 edições adicionadas (limite por importação).' : 'Edições adicionadas ao guia.');
      onClose();
    }
  };

  return html`<${Sheet} title="Adicionar edições ao guia" onClose=${onClose}>
    <form onSubmit=${save}>
      <label class="field">
        <span>Edições para incluir</span>
        <textarea class="input" rows="6" autofocus required placeholder=${'# Novo arco\nBooks of Doom (2005) #1-6\nSecret Wars (2015) #1-9'} value=${text} onInput=${(e) => setText(e.target.value)}></textarea>
      </label>
      <p class="owned-hint">Aceita intervalos (<code>#1-6</code>), opcionais (<code>*</code>) e notas após <code>|</code>.</p>
      <div class="sticky-save">
        <button class="btn primary block" disabled=${saving || !text.trim()}>${saving ? 'Adicionando…' : 'Adicionar ao guia'}</button>
      </div>
    </form>
  <//>`;
}

function GuideCard({ guide, onQuickRead, busyId, offline = false }) {
  const total = guide.core_total || guide.total;
  const read = guide.core_total ? guide.core_read : guide.read;
  const progress = progressMetrics(read, total);
  const next = guide.next_item;
  const done = guide.completed || (guide.total > 0 && !next);

  return html`<article class="guide-card">
    <a class="guide-card-link" href=${`/quadrinhos/guia/${guide.id}`}>
      <div class="guide-card-top">
        <div style="min-width:0">
          <h3 class="list-title">${guide.title}</h3>
          ${(guide.subtitle || guide.publisher || guide.creator) && html`<p class="result-meta">
            ${guide.subtitle || [guide.publisher, guide.creator].filter(Boolean).join(' · ')}
          </p>`}
        </div>
        <span class="comic-pill">${progress.label || '0%'}</span>
      </div>

      <div class="progress collection-bar"><i class=${progress.hasFill ? 'filled' : ''} style=${{ width: progress.width }}></i></div>
      <div class="collection-progress-line">
        <span>${num(read)} de ${plural(total, 'edição', 'edições')}${guide.optional_count > 0 ? ' essenciais' : ''}</span>
        ${guide.rating
          ? html`<span class="guide-avg"><${Stars} value=${guide.rating} size=${12} /> ${ratingText(guide.rating)}</span>`
          : (guide.arcs?.length > 1 && html`<span>${plural(guide.arcs.length, 'arco', 'arcos')}</span>`)}
      </div>
    </a>

    ${next
      ? html`<div class="guide-card-next">
          <div style="min-width:0">
            <small>Próxima${next.arc ? ` · ${next.arc}` : ''}</small>
            <strong>${formatIssueRef(next)}</strong>
          </div>
          <button type="button" class="btn small primary" disabled=${offline || busyId === next.id} title=${offline ? 'Sem conexão com o servidor' : undefined} onClick=${() => onQuickRead(guide.id, next)}>
            <${Icon.check} /> ${busyId === next.id ? 'Salvando…' : 'Li'}
          </button>
        </div>`
      : done && html`<div class="guide-card-done"><${Icon.check} /> Guia concluído${guide.rating ? ` · média ${ratingText(guide.rating)}` : ''}</div>`}
  </article>`;
}

function GuidesTab({ onOpenGlossary }) {
  const { data: guides, error } = useFetch('/comics/guides');
  const { data: presetData } = useFetch('/comics/presets');
  const offline = useOfflineState();
  const [creating, setCreating] = useState(false);
  const [previewSlug, setPreviewSlug] = useState(null);
  const [previewIssue, setPreviewIssue] = useState(null);
  const [busyItemId, setBusyItemId] = useState(null);
  const [installingSlug, setInstallingSlug] = useState(null);

  const quickRead = async (guideId, item) => {
    if (offline || busyItemId) return;
    setBusyItemId(item.id);
    await act(
      () => api(`/comics/guides/${guideId}/items/${item.id}`, { method: 'PATCH', body: { read: true } }),
      `${formatIssueRef(item)} marcada como lida.`,
    );
    setBusyItemId(null);
  };

  const installPreset = async (preset) => {
    if (preset.installed_guide_id) {
      navigate(`/quadrinhos/guia/${preset.installed_guide_id}`);
      return;
    }
    if (installingSlug) return;
    setInstallingSlug(preset.slug);
    const created = await act(
      () => api(`/comics/guides/preset/${encodeURIComponent(preset.slug)}`, { method: 'POST' }),
      `Guia "${preset.title}" adicionado.`,
    );
    setInstallingSlug(null);
    if (created) navigate(`/quadrinhos/guia/${created.id}`);
  };

  const presets = presetData?.presets || [];

  return html`<div class="comics-tab">
    <div class="collections-bar" style="margin-top:16px">
      <p class="muted" style="font-size:14px">${guides ? plural(guides.length, 'guia ativo', 'guias ativos') : '\u00a0'}</p>
      <div class="btn-row">
        <button type="button" class="btn small" onClick=${onOpenGlossary}><${Icon.help} /> Formatos</button>
        <button type="button" class="btn small primary" onClick=${() => setCreating(true)}><${Icon.plus} /> Novo guia</button>
      </div>
    </div>

    ${offline && html`<p class="muted" style="font-size:13px;margin:8px 0">Sem conexão: marque edições nos guias quando o servidor voltar.</p>`}
    ${error && !guides && html`<${ErrorBox} error=${error} onRetry=${invalidate} />`}

    ${guides?.length > 0 && html`<div class="collections-grid">
      ${guides.map((g) => html`<${GuideCard} key=${g.id} guide=${g} onQuickRead=${quickRead} busyId=${busyItemId} offline=${offline} />`)}
    </div>`}

    ${guides && !guides.length && html`<div class="empty" style="margin-top:10px">
      <h3>Comece por uma saga ou ordem de leitura</h3>
      <p>Nos quadrinhos, grandes histórias alternam várias séries edição por edição. Escolha um guia pronto abaixo ou cole sua própria lista.</p>
    </div>`}

    ${presets.length > 0 && html`<section class="section">
      <div class="section-head">
        <h2 class="section-title">Guias prontos para começar</h2>
      </div>
      <div class="presets-grid">
        ${presets.map((p) => {
          const installed = !!p.installed_guide_id;
          return html`<article key=${p.slug} class="preset-card">
            <div class="preset-head">
              <div>
                <h3><button type="button" class="preset-title-btn" onClick=${() => setPreviewSlug(p.slug)}>${p.title}</button></h3>
                <p class="result-meta">${p.subtitle}</p>
              </div>
              <span class="comic-pill">${plural(p.core_total, 'edição', 'edições')}</span>
            </div>
            <p class="preset-desc">${p.description}</p>
            <div class="tags" style="margin-top:8px">
              ${(p.characters || []).slice(0, 5).map((c) => html`<span key=${c} class="tag">${c}</span>`)}
            </div>
            <div class="preset-foot">
              <span class="muted" style="font-size:12px">${plural(p.arcs.length, 'arco', 'arcos')}${p.optional_count > 0 ? ` · +${p.optional_count} opcionais` : ''}</span>
              <div class="btn-row" style="gap:6px">
                <button type="button" class="btn small" onClick=${() => setPreviewSlug(p.slug)}>Ver edições</button>
                <button type="button" class=${`btn small ${installed ? '' : 'primary'}`} disabled=${installingSlug === p.slug} onClick=${() => installPreset(p)}>
                  ${installingSlug === p.slug ? 'Adicionando…' : installed ? 'Abrir guia' : 'Começar guia'}
                </button>
              </div>
            </div>
          </article>`;
        })}
      </div>
    </section>`}

    ${creating && html`<${NewGuideSheet} onClose=${() => setCreating(false)} />`}
    ${previewSlug && html`<${PresetPreviewSheet} slug=${previewSlug} installing=${installingSlug === previewSlug}
      onInstall=${(p) => { setPreviewSlug(null); installPreset(p); }}
      onSelectIssue=${(it) => setPreviewIssue(it)}
      onClose=${() => setPreviewSlug(null)} />`}
    ${previewIssue && html`<${IssueDetailSheet} issue=${previewIssue} onClose=${() => setPreviewIssue(null)} />`}
  </div>`;
}

function ComicShelfTab({ initialCharacter = '' }) {
  const { data: allComics, error } = useFetch('/comics/shelf?status=all');
  const [status, setStatus] = useState('all');
  const [publisher, setPublisher] = useState('all');
  const [format, setFormat] = useState('all');
  const [character, setCharacter] = useState(initialCharacter || 'all');
  const [query, setQuery] = useState('');
  const [peek, setPeek] = useState(null);

  useEffect(() => {
    if (initialCharacter) setCharacter(initialCharacter);
  }, [initialCharacter]);

  const publishers = useMemo(() => {
    const set = new Set();
    for (const c of allComics || []) if (c.publisher) set.add(c.publisher);
    return [...set].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }, [allComics]);

  const characters = useMemo(() => {
    const counts = new Map();
    for (const c of allComics || []) {
      for (const ch of c.characters || []) counts.set(ch, (counts.get(ch) || 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'pt-BR')).slice(0, 14).map(([name]) => name);
  }, [allComics]);

  const filtered = useMemo(() => {
    const needle = fold(query.trim());
    return (allComics || []).filter((b) => {
      if (status !== 'all' && b.status !== status) return false;
      if (publisher !== 'all' && (b.publisher || '').toLowerCase() !== publisher.toLowerCase()) return false;
      if (format !== 'all' && b.comic_format !== format) return false;
      if (character !== 'all' && !(b.characters || []).some((c) => c.toLowerCase() === character.toLowerCase())) return false;
      if (!needle) return true;
      return fold([b.title, b.series_name, b.publisher, ...(b.authors || []), ...(b.characters || [])].join(' ')).includes(needle);
    });
  }, [allComics, status, publisher, format, character, query]);

  const opener = (book) => (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    e.preventDefault();
    setPeek({ book, origin: e.currentTarget.querySelector('.cover'), kind: 'cover', trigger: e.currentTarget });
  };

  return html`<div class="comics-tab" style="margin-top:16px">
    <div class="shelf-controls">
      <div class="chips" role="group" aria-label="Status dos quadrinhos">
        ${[['all', 'Todos'], ['reading', 'Lendo'], ['want', 'Quero ler'], ['read', 'Lidos'], ['dropped', 'Abandonei']].map(([id, label]) => html`<button key=${id} type="button" class=${`chip ${status === id ? 'on' : ''}`} aria-pressed=${status === id} onClick=${() => setStatus(id)}>${label}</button>`)}
      </div>

      ${(allComics?.length > 0) && html`<div class="shelf-tools">
        <div class="shelf-filter">
          <${Icon.search} />
          <input class="shelf-filter-input" type="search" placeholder="Filtrar título, série, roteiro ou personagem…" aria-label="Filtrar quadrinhos" value=${query} onInput=${(e) => setQuery(e.target.value)} />
          ${query && html`<button type="button" class="shelf-filter-clear" onClick=${() => setQuery('')} aria-label="Limpar filtro"><${Icon.close} /></button>`}
        </div>
        <div class="shelf-tools-right">
          ${publishers.length > 0 && html`<select class="sort-select" aria-label="Filtrar por editora" value=${publisher} onChange=${(e) => setPublisher(e.target.value)}>
            <option value="all">Editora: todas</option>
            ${publishers.map((p) => html`<option key=${p} value=${p}>${p}</option>`)}
          </select>`}
          <select class="sort-select" aria-label="Filtrar por formato" value=${format} onChange=${(e) => setFormat(e.target.value)}>
            <option value="all">Formato: todos</option>
            <option value="arc">Arco / Fase</option>
            ${COMIC_FORMATS.filter(([id]) => id !== 'issue').map(([id, label]) => html`<option key=${id} value=${id}>${label}</option>`)}
          </select>
        </div>
      </div>`}

      ${characters.length > 0 && html`<div class="chips ownership-chips" role="group" aria-label="Filtrar por personagem">
        <button type="button" class=${`chip chip-subtle ${character === 'all' ? 'on' : ''}`} onClick=${() => setCharacter('all')}>Todos personagens</button>
        ${characters.map((ch) => html`<button key=${ch} type="button" class=${`chip chip-subtle ${character.toLowerCase() === ch.toLowerCase() ? 'on' : ''}`} onClick=${() => setCharacter(character.toLowerCase() === ch.toLowerCase() ? 'all' : ch)}>${ch}</button>`)}
      </div>`}
    </div>

    ${error && !allComics && html`<div style="margin-top:16px"><${ErrorBox} error=${error} onRetry=${invalidate} /></div>`}

    ${allComics && !allComics.length && html`<div class="empty" style="margin-top:18px">
      <h3>Estante de quadrinhos vazia</h3>
      <p>Encadernados, graphic novels, mangás e arcos concluídos entram aqui. Edições avulsas ficam no Diário e nos Guias.</p>
      <a class="btn primary" href="/buscar?tipo=quadrinhos"><${Icon.search} /> Buscar quadrinhos</a>
    </div>`}

    ${allComics && allComics.length > 0 && !filtered.length && html`<div class="empty" style="margin-top:18px">
      <h3>Nenhum quadrinho neste filtro</h3>
      <button type="button" class="btn" onClick=${() => { setStatus('all'); setPublisher('all'); setFormat('all'); setCharacter('all'); setQuery(''); }}>Limpar filtros</button>
    </div>`}

    ${filtered.length > 0 && html`<div class="grid" style="margin-top:18px">
      ${filtered.map((b) => {
        const isArc = !!b.guide_id;
        const href = isArc
          ? `/quadrinhos/guia/${b.guide_id}${b.arc_name ? `?arco=${encodeURIComponent(b.arc_name)}` : ''}`
          : `/livro/${encodeURIComponent(b.id)}`;
        const formatLabel = isArc ? (b.subtitle || 'Arco concluído') : (b.comic_format ? COMIC_FORMAT_LABEL[b.comic_format] : null);
        return html`<a key=${b.id} class="cover-link" href=${href} onClick=${isArc ? undefined : opener(b)}
          title=${`${b.title} — ${authorLine(b)}`}>
          <${Cover} book=${b} />
          <div class="rail-caption">
            <div class="t">${b.title}</div>
            <div class="a">${[b.publisher, formatLabel].filter(Boolean).join(' · ') || authorLine(b)}</div>
          </div>
          ${b.rating && html`<div class="comic-shelf-rating"><${Stars} value=${b.rating} size=${13} />${isArc && html`<span>${ratingText(b.rating)}</span>`}</div>`}
          <div class="cover-badges">
            ${b.status && html`<span class="cover-badge">${STATUS[b.status]}</span>`}
            ${isArc && b.issues_count > 0 && html`<span class="cover-badge">${plural(b.issues_count, 'edição', 'edições')}</span>`}
            ${!isArc && b.issues_count > 1 && b.current_issue > 0 && b.status === 'reading' && html`<span class="cover-badge alert-badge">Ed. ${b.current_issue}/${b.issues_count}</span>`}
            ${b.owned_formats?.length > 0 && html`<span class="cover-badge">${ownedSummary(b.owned_formats)}</span>`}
          </div>
        </a>`;
      })}
    </div>`}

    ${peek && html`<${BookPeek} key=${peek.book.id} ...${peek} onClosed=${() => setPeek(null)} />`}
  </div>`;
}

function ComicRankList({ title, items, unit = ['item', 'itens'] }) {
  if (!items?.length) return null;
  const max = Math.max(1, ...items.map((i) => i.count));
  return html`<div>
    <h2 class="chart-title" style="margin-bottom:8px">${title}</h2>
    ${items.map((item) => html`<div key=${item.id} class="author-row">
      <span class="name">${item.label}</span>
      <span class="val">${plural(item.count, unit[0], unit[1])}</span>
      <div class="track"><i style=${{ width: `${(item.count / max) * 100}%` }}></i></div>
    </div>`)}
  </div>`;
}

function ComicStatsTab() {
  const [year, setYear] = useState(new Date().getFullYear());
  const { data, error } = useFetch(`/comics/stats?year=${year}`);
  if (error && !data) return html`<div style="margin-top:16px"><${ErrorBox} error=${error} onRetry=${invalidate} /></div>`;
  if (!data) return html`<div class="skel" style="height:180px;margin-top:16px"></div>`;

  const allTime = data.year === 'all';
  const chips = [...new Set([new Date().getFullYear(), ...data.years])].sort((a, b) => b - a);
  const hasData = data.total_issues > 0 || data.comics_finished > 0;
  const maxMonth = Math.max(1, ...data.months.map((m) => m.issues));

  return html`<div class="comics-tab" style="margin-top:16px">
    <div class="chips" role="group" aria-label="Período">
      ${chips.map((y) => html`<button key=${y} type="button" class=${`chip ${data.year === y ? 'on' : ''}`} aria-pressed=${data.year === y} onClick=${() => setYear(y)}>${y}</button>`)}
      <button type="button" class=${`chip ${allTime ? 'on' : ''}`} aria-pressed=${allTime} onClick=${() => setYear('all')}>Sempre</button>
    </div>

    ${!hasData
      ? html`<div class="empty" style="margin-top:18px">
          <h3>Nenhuma edição lida ${allTime ? 'ainda' : `em ${data.year}`}</h3>
          <p>Marque edições nos guias de leitura ou registre uma HQ lida para acompanhar seus números aqui, sem misturar com a meta de livros.</p>
        </div>`
      : html`
        <section class="stats-hero" style="margin-top:18px">
          <div>
            <div class="big-stat">${num(data.total_issues)}</div>
            <p class="big-label">${data.total_issues === 1 ? 'edição lida' : 'edições lidas'}${allTime ? '' : ` em ${data.year}`}</p>
            ${data.guide_issues_read > 0 && data.shelf_issues_read > 0 && html`<p class="muted" style="font-size:13px;margin-top:4px">${num(data.guide_issues_read)} em guias · ${num(data.shelf_issues_read)} na estante</p>`}
            <div class="stat-ledger">
              <div><b>${num(data.comics_finished)}</b><span>HQs / encadernados</span></div>
              <div><b>${num(data.pages)}</b><span>páginas registradas</span></div>
              <div><b>${data.average_rating ? data.average_rating.toFixed(1).replace('.', ',') : '–'}</b><span>nota média</span></div>
            </div>
          </div>
        </section>

        <div class="stats-cols">
          ${!allTime && html`<div>
            <h2 class="chart-title" style="margin-bottom:8px">Edições por mês</h2>
            <div class="bars" role="list">
              ${data.months.map((m, i) => html`<div key=${i} role="listitem" class=${`bar-col ${m.issues === 0 ? 'zero' : ''}`} title=${`${monthName(i)}: ${plural(m.issues, 'edição', 'edições')}`}>
                <i style=${{ height: m.issues === 0 ? undefined : `${(m.issues / maxMonth) * 100}%` }}></i>
              </div>`)}
            </div>
            <div class="bar-axis" aria-hidden="true">${MONTHS_SHORT.map((m, i) => html`<span key=${i}>${m[0].toUpperCase()}</span>`)}</div>
          </div>`}

          <${ComicRankList} title="Editoras" items=${data.publishers} unit=${['edição', 'edições']} />
          <${ComicRankList} title="Personagens e equipes" items=${data.characters} unit=${['edição', 'edições']} />
          <${ComicRankList} title="Roteiro e arte" items=${data.creators} unit=${['edição', 'edições']} />
          <${ComicRankList} title="Formatos na estante" items=${data.formats} unit=${['HQ', 'HQs']} />
        </div>
      `}
  </div>`;
}

export function ComicsView({ search }) {
  const { data: profile, error } = useFetch('/profile');
  const { data: presetData } = useFetch('/comics/presets');
  const [tab, setTab] = useState(() => {
    const t = search.get('aba');
    return ['guides', 'estante', 'numeros'].includes(t) ? t : 'guides';
  });
  const [glossaryOpen, setGlossaryOpen] = useState(false);
  const [enabling, setEnabling] = useState(false);

  const searchKey = search.toString();
  useEffect(() => {
    const t = search.get('aba');
    if (['guides', 'estante', 'numeros'].includes(t)) setTab(t);
  }, [searchKey]);

  const pickTab = (next) => {
    setTab(next);
    history.replaceState(history.state, '', next === 'guides' ? '/quadrinhos' : `/quadrinhos?aba=${next}`);
  };

  if (error && !profile) {
    return html`<main class="page"><${PageHeader} title="Quadrinhos" /><div style="margin-top:16px"><${ErrorBox} error=${error} onRetry=${invalidate} /></div></main>`;
  }
  if (!profile) {
    return html`<main class="page"><${PageHeader} title="Quadrinhos" /><div class="skel" style="height:140px;margin-top:20px"></div></main>`;
  }

  if (!profile.comic_mode) {
    const enable = async () => {
      if (enabling) return;
      setEnabling(true);
      await act(() => api('/settings', { method: 'PUT', body: { comic_mode: true } }), 'Modo quadrinhos ativado.');
      setEnabling(false);
    };
    return html`<main class="page">
      <${PageHeader} title="Modo quadrinhos" back="/ajustes" />
      <div class="empty" style="margin-top:24px">
        <h3>O modo quadrinhos está desligado</h3>
        <p>Ative em Ajustes para acompanhar sagas edição por edição, buscar no catálogo de HQs e separar quadrinhos da sua estante de livros.</p>
        <div class="btn-row" style="justify-content:center;margin-top:16px">
          <button type="button" class="btn primary" disabled=${enabling} onClick=${enable}>${enabling ? 'Ativando…' : 'Ativar modo quadrinhos'}</button>
          <a class="btn" href="/ajustes">Ir para Ajustes</a>
        </div>
      </div>
    </main>`;
  }

  const cc = profile.comic_counts || {};
  const sub = [
    cc.guide_issues_read ? plural(cc.guide_issues_read, 'edição lida', 'edições lidas') : null,
    cc.guides ? plural(cc.guides, 'guia', 'guias') : null,
    cc.comics_read ? plural(cc.comics_read, 'HQ lida', 'HQs lidas') : null,
  ].filter(Boolean).join(' · ') || 'Sagas, guias de leitura e estante de HQs';

  return html`<main class="page">
    <${PageHeader} title="Quadrinhos" sub=${sub}
      right=${html`<div class="topbar-actions">
        <a class="btn small" href="/buscar?tipo=quadrinhos"><${Icon.search} /> Buscar HQ</a>
      </div>`} />

    <div class="seg" role="group" aria-label="Seções de quadrinhos" style="margin-top:16px;max-width:420px">
      <button type="button" class=${tab === 'guides' ? 'on' : ''} aria-pressed=${tab === 'guides'} onClick=${() => pickTab('guides')}>Guias e sagas</button>
      <button type="button" class=${tab === 'estante' ? 'on' : ''} aria-pressed=${tab === 'estante'} onClick=${() => pickTab('estante')}>Estante</button>
      <button type="button" class=${tab === 'numeros' ? 'on' : ''} aria-pressed=${tab === 'numeros'} onClick=${() => pickTab('numeros')}>Números</button>
    </div>

    ${tab === 'guides' && html`<${GuidesTab} onOpenGlossary=${() => setGlossaryOpen(true)} />`}
    ${tab === 'estante' && html`<${ComicShelfTab} initialCharacter=${search.get('personagem') || ''} />`}
    ${tab === 'numeros' && html`<${ComicStatsTab} />`}

    ${glossaryOpen && html`<${BeginnerGlossarySheet} glossary=${presetData?.glossary || []} onClose=${() => setGlossaryOpen(false)} />`}
  </main>`;
}

export function ComicGuideView({ id, search }) {
  const { data: guide, error } = useFetch(`/comics/guides/${id}`);
  usePageTitle(guide?.title);
  const offline = useOfflineState();
  const targetArc = search?.get?.('arco') || null;
  const scrolledArcRef = useRef(null);
  const [filter, setFilter] = useState('all'); // all | unread | read
  const [hideOptional, setHideOptional] = useState(false);
  const [editing, setEditing] = useState(false);
  const [appending, setAppending] = useState(false);
  const [selectedIssue, setSelectedIssue] = useState(null);
  const [busyIds, setBusyIds] = useState(() => new Set());
  const [busyArc, setBusyArc] = useState(null);

  const arcMetaMap = useMemo(() => new Map((guide?.arcs || []).map((a) => [a.name, a])), [guide?.arcs]);

  const groupedArcs = useMemo(() => {
    if (!guide?.items) return [];
    const map = new Map();
    for (const item of guide.items) {
      if (hideOptional && item.optional) continue;
      if (filter === 'unread' && item.read_at) continue;
      if (filter === 'read' && !item.read_at) continue;
      const name = item.arc || 'Leitura principal';
      let entry = map.get(name);
      if (!entry) {
        const meta = arcMetaMap.get(name);
        entry = {
          name,
          order: item.arc_order ?? 0,
          items: [],
          total: 0,
          read: 0,
          rating: meta?.rating ?? null,
          rated_count: meta?.rated_count ?? 0,
          completed: !!meta?.completed,
        };
        map.set(name, entry);
      }
      entry.items.push(item);
      entry.total++;
      if (item.read_at) entry.read++;
    }
    return [...map.values()].sort((a, b) => a.order - b.order);
  }, [guide?.items, arcMetaMap, filter, hideOptional]);

  useEffect(() => {
    if (!targetArc || !groupedArcs.length || scrolledArcRef.current === `${id}:${targetArc}`) return;
    const idx = groupedArcs.findIndex((a) => a.name === targetArc);
    if (idx < 0) return;
    scrolledArcRef.current = `${id}:${targetArc}`;
    requestAnimationFrame(() => {
      const el = document.getElementById(`arco-${idx}`);
      if (!el) return;
      el.open = true;
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }, [id, targetArc, groupedArcs]);

  if (error && !guide) {
    return html`<main class="page">
      <${PageHeader} title="Guia de leitura" back="/quadrinhos" />
      <div style="margin-top:16px"><${ErrorBox} error=${error} onRetry=${invalidate} /></div>
    </main>`;
  }
  if (!guide) {
    return html`<main class="page"><${PageHeader} title="Guia de leitura" back="/quadrinhos" /><div class="skel" style="height:120px;margin-top:18px"></div></main>`;
  }

  const totalCount = hideOptional ? guide.core_total : guide.total;
  const readCount = hideOptional ? guide.core_read : guide.read;
  const progress = progressMetrics(readCount, totalCount);
  const nextItem = hideOptional
    ? (guide.items || []).find((i) => !i.read_at && !i.optional)
    : guide.next_item;
  const activeArcName = nextItem ? (nextItem.arc || 'Leitura principal') : null;

  const toggleItem = async (item) => {
    if (offline || busyIds.has(item.id)) return;
    setBusyIds((prev) => new Set(prev).add(item.id));
    try {
      await act(() => api(`/comics/guides/${guide.id}/items/${item.id}`, {
        method: 'PATCH',
        body: { read: !item.read_at },
      }));
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  };

  const toggleArc = async (arc) => {
    if (offline || busyArc) return;
    const allRead = arc.read >= arc.total && arc.total > 0;
    setBusyArc(arc.name);
    await act(
      () => api(`/comics/guides/${guide.id}/items/batch`, {
        method: 'POST',
        body: { arc: arc.name, read: !allRead, include_optional: !hideOptional },
      }),
      allRead ? `Arco "${arc.name}" desmarcado.` : `Arco "${arc.name}" marcado como lido.`,
    );
    setBusyArc(null);
  };

  const jumpToArc = (index) => {
    const el = document.getElementById(`arco-${index}`);
    if (!el) return;
    el.open = true;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const removeItem = async (item) => {
    if (!confirm(`Remover ${formatIssueRef(item)} deste guia?`)) return;
    await act(() => api(`/comics/guides/${guide.id}/items/${item.id}`, { method: 'DELETE' }), 'Edição removida.');
  };

  const destroyGuide = async () => {
    if (!confirm(`Apagar o guia "${guide.title}"?`)) return;
    const ok = await act(() => api(`/comics/guides/${guide.id}`, { method: 'DELETE' }), 'Guia apagado.');
    if (ok) navigate('/quadrinhos', { replace: true });
  };

  return html`<main class="page">
    <${PageHeader} title=${guide.title} sub=${guide.subtitle || [guide.publisher, guide.creator].filter(Boolean).join(' · ') || null} back="/quadrinhos"
      right=${html`<div class="topbar-actions">
        <button type="button" class="icon-btn" onClick=${() => setEditing(true)} aria-label="Editar guia" title="Editar guia"><${Icon.edit} /></button>
        <button type="button" class="icon-btn" onClick=${destroyGuide} aria-label="Apagar guia" title="Apagar guia"><${Icon.trash} /></button>
      </div>`} />

    ${guide.description && html`<p class="prose" style="margin-top:12px;max-width:68ch">${guide.description}</p>`}
    ${guide.characters?.length > 0 && html`<div class="tags" style="margin-top:10px">
      ${guide.characters.map((c) => html`<span key=${c} class="tag">${c}</span>`)}
    </div>`}

    ${offline && html`<p class="muted" style="font-size:13px;margin-top:10px">Sem conexão: marque ou edite as edições deste guia quando o servidor voltar.</p>`}

    ${nextItem && html`<section class="guide-next-hero" aria-label="Próxima edição">
      <button type="button" class="guide-next-open" onClick=${() => setSelectedIssue({ ...nextItem, publisher: guide.publisher, guide_title: guide.title })}>
        <p class="forecast-kicker">Próxima da ordem${nextItem.arc ? ` · ${nextItem.arc}` : ''}</p>
        <h2 class="guide-next-title">${formatIssueRef(nextItem)}</h2>
        ${nextItem.title && html`<p class="guide-next-sub">${nextItem.title}</p>`}
        ${nextItem.note && html`<p class="guide-next-note">${nextItem.note}</p>`}
        ${nextItem.collected_in && html`<p class="muted" style="font-size:12px;margin-top:4px">Encadernado: ${nextItem.collected_in}</p>`}
      </button>
      <div class="btn-row" style="flex:none">
        <button type="button" class="btn primary" disabled=${offline || busyIds.has(nextItem.id)} title=${offline ? 'Sem conexão com o servidor' : undefined} onClick=${() => toggleItem(nextItem)}>
          <${Icon.check} /> ${busyIds.has(nextItem.id) ? 'Salvando…' : 'Marcar como lida'}
        </button>
        <button type="button" class="btn" onClick=${() => setSelectedIssue({ ...nextItem, publisher: guide.publisher, guide_title: guide.title })}>
          Ver capa e detalhes
        </button>
      </div>
    </section>`}

    <section class="collection-summary">
      <div class="collection-summary-top">
        <div>
          <strong>${num(readCount)} de ${plural(totalCount, 'edição lida', 'edições lidas')}${hideOptional && guide.optional_count > 0 ? ' (essenciais)' : ''}</strong>
          <span class="muted">${progress.label || '0%'} concluído · ${plural(guide.arcs?.length || 0, 'arco', 'arcos')}${guide.optional_count > 0 ? ` · ${plural(guide.optional_count, 'opcional', 'opcionais')}` : ''}</span>
        </div>
        <button type="button" class="btn small" onClick=${() => setAppending(true)}><${Icon.plus} /> Adicionar edições</button>
      </div>
      ${guide.rating && html`<div class="guide-summary-rating">
        <${Stars} value=${guide.rating} size=${15} />
        <span>Média <strong>${ratingText(guide.rating)}</strong> · ${plural(guide.rated_count, 'edição avaliada', 'edições avaliadas')}</span>
      </div>`}
      <div class="progress collection-bar"><i class=${progress.hasFill ? 'filled' : ''} style=${{ width: progress.width }}></i></div>
      <div class="guide-controls">
        <div class="chips" style="margin:0;padding:0" role="group" aria-label="Filtrar edições">
          ${[['all', 'Todas'], ['unread', 'Pendentes'], ['read', 'Lidas']].map(([fid, label]) => html`<button key=${fid} type="button" class=${`chip ${filter === fid ? 'on' : ''}`} aria-pressed=${filter === fid} onClick=${() => setFilter(fid)}>${label}</button>`)}
        </div>
        ${guide.optional_count > 0 && html`<div class="guide-opt-toggle">
          <${Toggle} label=${`Ocultar opcionais (${guide.optional_count})`} checked=${hideOptional} onChange=${setHideOptional} />
        </div>`}
      </div>
    </section>

    ${groupedArcs.length > 1 && html`<div class="chips" style="margin-top:12px" role="group" aria-label="Ir para o arco">
      ${groupedArcs.map((arc, i) => html`<button key=${arc.name} type="button" class=${`chip ${arc.name === activeArcName ? 'on' : ''}`} onClick=${() => jumpToArc(i)}>
        <span>${i + 1}. ${arc.name}</span>
        <span class="chip-count">${arc.read}/${arc.total}</span>
      </button>`)}
    </div>`}

    ${!groupedArcs.length && html`<div class="empty" style="margin-top:18px">
      <h3>Nenhuma edição neste filtro</h3>
      <p>${filter === 'unread' ? 'Você já concluiu todas as edições visíveis deste guia.' : 'Nenhuma edição corresponde aos filtros escolhidos.'}</p>
    </div>`}

    <div class="guide-arcs">
      ${groupedArcs.map((arc, idx) => {
        const arcProgress = progressMetrics(arc.read, arc.total);
        const arcDone = arc.total > 0 && arc.read >= arc.total;
        const defaultOpen = groupedArcs.length <= 2 || arc.name === targetArc || arc.name === activeArcName || filter !== 'all';
        return html`<details key=${`${arc.name}-${filter}-${hideOptional}`} id=${`arco-${idx}`} class="arc-card" open=${defaultOpen}>
          <summary class="arc-head">
            <div class="arc-head-main">
              <span class="arc-index">${idx + 1}</span>
              <div style="min-width:0">
                <strong class="arc-title">${arc.name}</strong>
                <small class="arc-sub">
                  ${arc.read} de ${plural(arc.total, 'edição', 'edições')} · ${arcProgress.label || '0%'}
                  ${arc.rating && html` · <span class="guide-avg"><${Stars} value=${arc.rating} size=${11} /> ${ratingText(arc.rating)}</span>`}
                  ${arc.completed && html` · na estante`}
                </small>
              </div>
            </div>
            <div class="arc-head-actions">
              <button type="button" class="btn small" disabled=${offline || busyArc === arc.name} title=${offline ? 'Sem conexão com o servidor' : undefined} onClick=${(e) => { e.preventDefault(); e.stopPropagation(); toggleArc(arc); }}>
                ${busyArc === arc.name ? 'Salvando…' : arcDone ? 'Desmarcar arco' : 'Marcar arco'}
              </button>
            </div>
          </summary>
          <div class="progress arc-bar"><i class=${arcProgress.hasFill ? 'filled' : ''} style=${{ width: arcProgress.width }}></i></div>
          <div class="arc-items">
            ${arc.items.map((item) => {
              const checked = !!item.read_at;
              const isNext = nextItem?.id === item.id;
              return html`<div key=${item.id} class=${`issue-row ${checked ? 'done' : ''} ${isNext ? 'next' : ''}`}>
                <button type="button" class=${`issue-check ${checked ? 'on' : ''}`} role="checkbox" aria-checked=${String(checked)}
                  aria-label=${`${checked ? 'Desmarcar' : 'Marcar'} ${formatIssueRef(item)} como lida`}
                  disabled=${offline || busyIds.has(item.id)}
                  title=${offline ? 'Sem conexão com o servidor' : undefined}
                  onClick=${() => toggleItem(item)}>
                  ${checked && html`<${Icon.check} />`}
                </button>
                <button type="button" class="issue-open-btn"
                  aria-label=${`Ver capa e detalhes de ${formatIssueRef(item)}`}
                  onClick=${() => setSelectedIssue({ ...item, publisher: guide.publisher, guide_title: guide.title })}>
                  <span class="issue-body">
                    <span class="issue-title-line">
                      <span class="issue-ref">${formatIssueRef(item)}</span>
                      ${item.optional && html`<span class="comic-pill opt">Opcional</span>`}
                      ${isNext && html`<span class="comic-pill next-pill">Próxima</span>`}
                      ${item.rating && html`<${Stars} value=${item.rating} size=${11} />`}
                    </span>
                    ${item.title && html`<span class="issue-sub" style="display:block">${item.title}</span>`}
                    ${(item.note || item.collected_in || item.read_at) && html`<span class="issue-meta" style="display:block">
                      ${[
                        item.note,
                        item.collected_in ? `Encadernado: ${item.collected_in}` : null,
                        item.read_at ? `Lida em ${formatDate(item.read_at)}` : null,
                      ].filter(Boolean).join(' · ')}
                    </span>`}
                  </span>
                  <span class="issue-open-chevron"><${Icon.chevron} /></span>
                </button>
                <div class="issue-actions">
                  ${item.book_id && html`<a class="icon-btn" href=${`/livro/${encodeURIComponent(item.book_id)}`} aria-label="Abrir HQ vinculada" title="Abrir HQ"><${Icon.open} /></a>`}
                  <button type="button" class="icon-btn" onClick=${() => removeItem(item)} aria-label=${`Remover ${formatIssueRef(item)}`} title="Remover do guia"><${Icon.close} /></button>
                </div>
              </div>`;
            })}
          </div>
        </details>`;
      })}
    </div>

    ${editing && html`<${NewGuideSheet} guide=${guide} onClose=${() => setEditing(false)} />`}
    ${appending && html`<${AppendIssuesSheet} guide=${guide} onClose=${() => setAppending(false)} />`}
    ${selectedIssue && html`<${IssueDetailSheet} issue=${selectedIssue} guideId=${guide.id} onClose=${() => setSelectedIssue(null)} />`}
  </main>`;
}
