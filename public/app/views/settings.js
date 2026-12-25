import { html, useEffect, useRef, useState } from '/vendor/htm-preact.js';
import { act, api, invalidate, num, onTheme, plural, savedTheme, setTheme, toast, useFetch } from '../lib.js';
import { ErrorBox, PageHeader, Toggle } from '../ui.js';
import { discardReadingSession, ShortcutsSheet, useReadingSession } from '../sheets.js';

export function SettingsView() {
  const { data, error } = useFetch('/profile');
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [minutesPerPage, setMinutesPerPage] = useState('2');
  const [dailyMinutes, setDailyMinutes] = useState('30');
  const [importing, setImporting] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingPace, setSavingPace] = useState(false);
  const [cvKey, setCvKey] = useState('');
  const [metronUser, setMetronUser] = useState('');
  const [metronPass, setMetronPass] = useState('');
  const [savingComicKeys, setSavingComicKeys] = useState(false);
  const [ambiguous, setAmbiguous] = useState([]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const session = useReadingSession();
  const fileRef = useRef(null);
  const [theme, setThemeState] = useState(savedTheme);
  useEffect(() => onTheme(setThemeState), []);

  useEffect(() => {
    if (data) {
      setName(data.name);
      setGoal(data.goal.target ?? '');
    }
  }, [data?.name, data?.goal?.target]);

  useEffect(() => {
    if (data?.reading_pace) {
      setMinutesPerPage(String(data.reading_pace.minutes_per_page ?? 2));
      setDailyMinutes(String(data.reading_pace.daily_minutes ?? 30));
    }
  }, [data?.reading_pace?.minutes_per_page, data?.reading_pace?.daily_minutes]);

  if (error && !data) {
    return html`<main class="page">
      <${PageHeader} title="Ajustes" back="/voce" />
      <div style="margin-top:16px"><${ErrorBox} error=${error} onRetry=${invalidate} /></div>
    </main>`;
  }
  if (!data) {
    return html`<main class="page">
      <${PageHeader} title="Ajustes" back="/voce" />
      <div class="settings-list" aria-hidden="true">
        <div class="skel" style="height:180px;margin-top:16px"></div>
        <div class="skel" style="height:140px;margin-top:16px"></div>
      </div>
    </main>`;
  }

  const save = async (e) => {
    e.preventDefault();
    if (savingProfile) return;
    setSavingProfile(true);
    await act(() => api('/settings', { method: 'PUT', body: { name, goal: goal === '' ? null : Number(goal) } }), 'Salvo.');
    setSavingProfile(false);
  };
  const savePace = async (e) => {
    e.preventDefault();
    if (savingPace) return;
    setSavingPace(true);
    await act(() => api('/settings', {
      method: 'PUT',
      body: {
        minutes_per_page: minutesPerPage === '' ? null : Number(String(minutesPerPage).replace(',', '.')),
        daily_minutes: dailyMinutes === '' ? null : Number(dailyMinutes),
      },
    }), 'Ritmo de leitura salvo.');
    setSavingPace(false);
  };

  const saveOption = (body) => act(() => api('/settings', { method: 'PUT', body }), 'Salvo.');
  const setTimer = async (on) => {
    if (!on && session && !confirm(`Há uma sessão aberta em ${session.title}. Desligar e descartar o tempo?`)) return;
    if (await saveOption({ reading_timer: on }) && !on) discardReadingSession();
  };

  const importFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImporting(true);
    let result = null;
    try {
      // Lê os bytes antes de limpar o campo: no WebKit, um File de campo limpo falha ao enviar.
      const bytes = await file.arrayBuffer();
      e.target.value = '';
      result = await act(() => api('/import', { method: 'POST', raw: bytes }));
    } catch {
      e.target.value = '';
      toast('Não consegui ler o arquivo selecionado.', 'err');
    } finally {
      setImporting(false);
    }
    if (result?.format === 'Kindle') {
      const parts = [
        plural(result.quotes_added, 'trecho novo', 'trechos novos'),
        ...(result.quotes_updated ? [plural(result.quotes_updated, 'trecho estendido', 'trechos estendidos')] : []),
        ...(result.books_added ? [plural(result.books_added, 'livro novo', 'livros novos')] : []),
        ...(result.quotes_known ? [`${num(result.quotes_known)} já importados`] : []),
      ];
      toast(`Kindle: ${parts.join(', ')}.`);
      setAmbiguous(result.ambiguous);
    } else if (result) {
      const parts = [
        plural(result.books_added, 'livro novo', 'livros novos'),
        plural(result.logs_added, 'registro', 'registros'),
        ...(result.progress_added ? [plural(result.progress_added, 'progresso', 'progressos')] : []),
        ...(result.quotes_added ? [plural(result.quotes_added, 'trecho', 'trechos')] : []),
        ...(result.lists_added ? [plural(result.lists_added, 'lista', 'listas')] : []),
        ...(result.skipped ? [plural(result.skipped, 'ignorado', 'ignorados')] : []),
      ];
      const suffix = result.books_added > 0 && !result.format.includes('JSON') ? ' As capas chegam aos poucos.' : '';
      toast(`${result.format}: ${parts.join(', ')}.${suffix}`);
      setAmbiguous([]);
    }
  };

  const saveComicKeys = async (e) => {
    e.preventDefault();
    if (savingComicKeys) return;
    const body = {};
    if (cvKey.trim()) body.comicvine_api_key = cvKey.trim();
    if (metronUser.trim() && metronPass) {
      body.metron_username = metronUser.trim();
      body.metron_password = metronPass;
    }
    if (!Object.keys(body).length) return;
    setSavingComicKeys(true);
    const ok = await act(() => api('/settings', { method: 'PUT', body }), 'Credenciais salvas localmente.');
    setSavingComicKeys(false);
    if (ok) {
      setCvKey('');
      setMetronUser('');
      setMetronPass('');
    }
  };

  const clearComicSource = (which) => {
    const body = which === 'comicvine'
      ? { comicvine_api_key: null }
      : { metron_username: null, metron_password: null };
    saveOption(body);
  };

  const currentYear = new Date().getFullYear();

  return html`<main class="page">
    <${PageHeader} title="Ajustes" back="/voce" />

    <div class="settings-list">
      <form class="setting-block" onSubmit=${save}>
        <h2>Você</h2>
        <label class="field"><span>Nome</span><input class="input" value=${name} onInput=${(e) => setName(e.target.value)} /></label>
        <label class="field"><span>Meta de livros em ${currentYear}</span>
          <input class="input" type="number" inputmode="numeric" min="1" max="1000" placeholder="Sem meta" value=${goal} onInput=${(e) => setGoal(e.target.value)} />
        </label>
        <button class="btn primary" style="margin-top:14px" disabled=${savingProfile}>${savingProfile ? 'Salvando…' : 'Salvar'}</button>
      </form>

      <form class="setting-block" onSubmit=${savePace}>
        <h2>Ritmo de leitura</h2>
        <p>Usado para estimar o prazo de leitura na fila de Quero ler e nas coleções.</p>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          <label class="field">
            <span>Minutos por página</span>
            <input class="input" type="number" inputmode="decimal" step="0.1" min="0.2" max="30" value=${minutesPerPage} onInput=${(e) => setMinutesPerPage(e.target.value)} />
          </label>
          <label class="field">
            <span>Minutos por dia</span>
            <input class="input" type="number" inputmode="numeric" step="1" min="5" max="720" value=${dailyMinutes} onInput=${(e) => setDailyMinutes(e.target.value)} />
          </label>
        </div>
        <button class="btn primary" style="margin-top:14px" disabled=${savingPace}>${savingPace ? 'Salvando…' : 'Salvar ritmo'}</button>
      </form>

      <div class="setting-block">
        <h2>Aparência</h2>
        <div class="seg" role="group" aria-label="Tema">
          ${[[null, 'Automático'], ['light', 'Claro'], ['dark', 'Escuro']].map(([id, label]) => html`<button key=${label} type="button" class=${theme === id ? 'on' : ''} aria-pressed=${theme === id} onClick=${() => setTheme(id)}>${label}</button>`)}
        </div>
      </div>

      <div class="setting-block">
        <h2>Trecho na tela inicial</h2>
        <p>Um por dia. Enquanto o seu caderno estiver vazio, vale o Wikiquote.</p>
        <div class="seg" role="group" aria-label="Origem do trecho na tela inicial">
          ${[['wikiquote', 'Wikiquote'], ['own', 'Meus trechos']].map(([id, label]) => html`<button key=${id} type="button" class=${data.home_quote === id ? 'on' : ''} aria-pressed=${data.home_quote === id} onClick=${() => saveOption({ home_quote: id })}>${label}</button>`)}
        </div>
      </div>

      <div class="setting-block">
        <h2>Cronômetro de leitura</h2>
        <p>Mede quanto tempo você lê e calcula as páginas por hora. Aparece nos livros que você está lendo.</p>
        <${Toggle} label="Mostrar cronômetro" checked=${data.reading_timer} onChange=${setTimer} />
      </div>

      <div class="setting-block">
        <h2>Capas da Apple Books</h2>
        <p>Procura na Apple as capas que a Open Library não tem, enviando título, autor e ISBN desses livros. A Apple libera essas imagens para divulgar a loja, então use só no seu Orelha particular.</p>
        <${Toggle} label="Buscar capas na Apple Books" checked=${data.apple_covers} onChange=${(on) => saveOption({ apple_covers: on })} />
      </div>

      <div class="setting-block">
        <h2>Modo quadrinhos</h2>
        <p>Libera busca em catálogo de HQs (Grand Comics Database e Apple Books), guias de leitura de sagas edição por edição, créditos de roteiro e arte, editora e personagens. Livros e quadrinhos ficam separados na estante e na meta anual.</p>
        <${Toggle} label="Ativar modo quadrinhos" checked=${data.comic_mode} onChange=${(on) => saveOption({ comic_mode: on })} />
        ${data.comic_mode && html`
          <div style="margin-top:10px"><a class="btn small" href="/quadrinhos">Abrir quadrinhos</a></div>
          <details class="comic-keys-box">
            <summary>Capas de cada edição avulsa (opcional)</summary>
            <p class="muted" style="font-size:13px;margin:8px 0">Sem chave, o Orelha mostra detalhes das edições e a capa do encadernado quando existe. Para baixar e guardar localmente a capa exata de cada edição (#1, #2, #13…), informe uma conta gratuita do <a href="https://metron.cloud" style="text-decoration:underline" target="_blank" rel="noreferrer">Metron</a> ou uma chave gratuita da <a href="https://comicvine.gamespot.com/api/" style="text-decoration:underline" target="_blank" rel="noreferrer">Comic Vine</a>. Elas ficam só no seu banco local e não entram no backup JSON.</p>
            <div class="comic-pills" style="margin-bottom:8px">
              <span class=${`comic-pill ${data.comic_cover_sources?.metron ? 'strong' : ''}`}>Metron: ${data.comic_cover_sources?.metron ? 'configurado' : 'desligado'}</span>
              ${data.comic_cover_sources?.metron && html`<button type="button" class="link-btn" onClick=${() => clearComicSource('metron')}>Remover</button>`}
              <span class=${`comic-pill ${data.comic_cover_sources?.comicvine ? 'strong' : ''}`}>Comic Vine: ${data.comic_cover_sources?.comicvine ? 'configurada' : 'desligada'}</span>
              ${data.comic_cover_sources?.comicvine && html`<button type="button" class="link-btn" onClick=${() => clearComicSource('comicvine')}>Remover</button>`}
            </div>
            <form onSubmit=${saveComicKeys}>
              <label class="field"><span>Chave da Comic Vine (opcional)</span><input class="input" type="password" autocomplete="off" placeholder="Cole sua API key da Comic Vine" value=${cvKey} onInput=${(e) => setCvKey(e.target.value)} /></label>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                <label class="field"><span>Usuário Metron</span><input class="input" autocomplete="off" placeholder="usuário" value=${metronUser} onInput=${(e) => setMetronUser(e.target.value)} /></label>
                <label class="field"><span>Senha Metron</span><input class="input" type="password" autocomplete="off" placeholder="senha" value=${metronPass} onInput=${(e) => setMetronPass(e.target.value)} /></label>
              </div>
              <button class="btn small primary" style="margin-top:10px" disabled=${savingComicKeys || (!cvKey.trim() && !(metronUser.trim() && metronPass))}>${savingComicKeys ? 'Salvando…' : 'Salvar credenciais'}</button>
            </form>
          </details>
        `}
      </div>

      <div class="setting-block">
        <h2>Importar leituras</h2>
        <p>Traga seu histórico em CSV do Skoob, Goodreads ou StoryGraph, os destaques do Kindle, ou restaure um backup do Orelha (JSON ou CSV).</p>
        <button class="btn" disabled=${importing} onClick=${() => fileRef.current.click()}>${importing ? 'Importando…' : 'Escolher arquivo'}</button>
        <input ref=${fileRef} type="file" accept=".csv,.json,.txt,text/csv,application/json,text/plain" hidden onChange=${importFile} />
        ${ambiguous.length > 0 && html`<p role="status" style="margin-top:12px">Ficaram de fora os destaques de ${ambiguous.join('; ')}, porque há mais de um livro parecido na estante. Ajuste o título do que não é e envie o arquivo de novo.</p>`}
        <p class="muted" style="font-size:13px;margin:10px 0 0">No Skoob, exporte sua estante em CSV por uma extensão de navegador (como Skoob para Goodreads) e envie o arquivo aqui.</p>
        <p class="muted" style="font-size:13px;margin:6px 0 0">No Kindle, ligue o aparelho ao computador e envie o arquivo <code>My Clippings.txt</code>, da pasta <code>documents</code>. Pode reenviar quando quiser: só entram os destaques novos.</p>
      </div>

      <div class="setting-block">
        <h2>Retrospectiva anual</h2>
        <p>Para qualquer ano fechado ou em curso, reveja os favoritos, os extremos de tamanho e o ritmo mês a mês.</p>
        ${data.recap_years?.length > 0
          ? html`<div class="btn-row">
              ${data.recap_years.map((y) => html`<a key=${y} class="btn small" href=${y === currentYear ? '/numeros?modo=retrospectiva' : `/numeros?ano=${y}&modo=retrospectiva`} aria-label=${`Abrir retrospectiva de ${y}`}>${y}</a>`)}
            </div>`
          : html`<a class="btn small" href="/numeros?modo=retrospectiva">Abrir retrospectiva</a>`}
      </div>

      <div class="setting-block">
        <h2>Seus dados</h2>
        <p>Guarde uma cópia completa da estante e do diário.</p>
        <div class="btn-row">
          <a class="btn small" href="/api/export.csv" download>Baixar CSV</a>
          <a class="btn small" href="/api/export.json" download>Baixar JSON</a>
        </div>
      </div>

      <div class="desktop-only">
        <div class="setting-block">
          <h2>Teclado</h2>
          <button type="button" class="btn small" onClick=${() => setShortcutsOpen(true)}>Ver atalhos de teclado</button>
        </div>
      </div>
    </div>

    ${shortcutsOpen && html`<${ShortcutsSheet} onClose=${() => setShortcutsOpen(false)} />`}
    <p class="muted" style="font-size:13px;margin-top:24px;max-width:540px">Dados de livros e capas: <a href="https://openlibrary.org" style="text-decoration:underline" target="_blank" rel="noreferrer">Open Library</a>, BrasilAPI e <a href="https://www.apple.com/br/apple-books/" style="text-decoration:underline" target="_blank" rel="noreferrer">Apple Books</a>.${data.comic_mode ? html` Catálogo de quadrinhos: <a href="https://www.comics.org" style="text-decoration:underline" target="_blank" rel="noreferrer">Grand Comics Database</a> (CC-BY-SA).` : ''}</p>
  </main>`;
}
