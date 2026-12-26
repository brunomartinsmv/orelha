// Preferências do leitor: validação, gravação e cópia no backup JSON.
import { EventEmitter } from 'node:events';
import { getSetting, setSetting, transaction } from '../db.js';
import { HttpError } from './shared.js';

// Avisa quem mantém conexão aberta com o Komga que endereço, chave ou modo quadrinhos mudaram.
export const settingsEvents = new EventEmitter();

export const HOME_QUOTE_SOURCES = ['wikiquote', 'own'];

// Chaves desligadas por padrão. O backup guarda '1'.
const parseFlag = (v) => {
  if (v === null || v === false) return null;
  if (v !== true && v !== '1') throw new HttpError(400, 'Opção inválida.');
  return '1';
};

// Campo da API -> chave em `settings` e validação. `null` volta ao padrão.
const FIELDS = {
  name: {
    key: 'name',
    parse: (v) => String(v ?? '').trim().slice(0, 60) || null,
  },
  goal: {
    key: 'goal',
    parse: (v) => {
      if (v === null) return null;
      if (typeof v === 'boolean' || (typeof v === 'string' && !v.trim())) throw new HttpError(400, 'Meta inválida.');
      const goal = Number(v);
      if (!Number.isInteger(goal) || goal < 1 || goal > 1000) throw new HttpError(400, 'Meta inválida.');
      return goal;
    },
  },
  minutes_per_page: {
    key: 'reading_min_per_page',
    parse: (v) => {
      if (v === null || v === '') return null;
      const minutes = Number(String(v).replace(',', '.'));
      if (!Number.isFinite(minutes) || minutes < 0.2 || minutes > 30) throw new HttpError(400, 'Minutos por página inválidos (use entre 0,2 e 30).');
      return Math.round(minutes * 10) / 10;
    },
  },
  daily_minutes: {
    key: 'reading_daily_minutes',
    parse: (v) => {
      if (v === null || v === '') return null;
      const daily = Number(v);
      if (!Number.isInteger(daily) || daily < 5 || daily > 720) throw new HttpError(400, 'Tempo diário inválido (use entre 5 e 720 minutos).');
      return daily;
    },
  },
  home_quote: {
    key: 'home_quote',
    parse: (v) => {
      if (v === null) return null;
      if (!HOME_QUOTE_SOURCES.includes(v)) throw new HttpError(400, 'Origem do trecho inválida.');
      return v;
    },
  },
  reading_timer: { key: 'reading_timer', parse: parseFlag },
  apple_covers: { key: 'apple_covers', parse: parseFlag },
  comic_mode: { key: 'comic_mode', parse: parseFlag },
  comicvine_api_key: {
    key: 'comicvine_api_key',
    secret: true,
    parse: (v) => {
      if (v === null || v === '') return null;
      if (typeof v !== 'string') throw new HttpError(400, 'Chave da Comic Vine inválida.');
      const clean = v.trim();
      if (!clean) return null;
      if (clean.length > 120 || /\s/.test(clean)) throw new HttpError(400, 'Chave da Comic Vine inválida.');
      return clean;
    },
  },
  // Sem `secret`, o endereço iria para o backup JSON e voltaria sem a chave.
  komga_url: {
    key: 'komga_url',
    secret: true,
    parse: (v) => {
      if (v === null || v === '') return null;
      let url;
      try { url = new URL(String(v).trim()); } catch { throw new HttpError(400, 'Endereço do Komga inválido.'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new HttpError(400, 'Endereço do Komga inválido.');
      }
      return url.href.replace(/\/+$/, '');
    },
  },
  komga_api_key: {
    key: 'komga_api_key',
    secret: true,
    parse: (v) => {
      if (v === null || v === '') return null;
      const clean = typeof v === 'string' ? v.trim() : '';
      if (!/^[\x21-\x7e]{1,200}$/.test(clean)) throw new HttpError(400, 'Chave de API do Komga inválida.');
      return clean;
    },
  },
  metron_username: {
    key: 'metron_username',
    secret: true,
    parse: (v) => {
      if (v === null || v === '') return null;
      if (typeof v !== 'string') throw new HttpError(400, 'Usuário do Metron inválido.');
      return v.trim().slice(0, 120) || null;
    },
  },
  metron_password: {
    key: 'metron_password',
    secret: true,
    parse: (v) => {
      if (v === null || v === '') return null;
      if (typeof v !== 'string') throw new HttpError(400, 'Senha do Metron inválida.');
      return v.slice(0, 200) || null;
    },
  },
};

export const readingTimerEnabled = () => getSetting('reading_timer') === '1';
export const appleCoversEnabled = () => getSetting('apple_covers') === '1';
export const comicModeEnabled = () => getSetting('comic_mode') === '1';
export const comicVineApiKey = () => getSetting('comicvine_api_key') || process.env.COMICVINE_API_KEY || null;
export const metronCredentials = () => {
  const username = getSetting('metron_username') || process.env.METRON_USER || null;
  const password = getSetting('metron_password') || process.env.METRON_PASS || null;
  return username && password ? { username, password } : null;
};
export const komgaCredentials = () => {
  const url = getSetting('komga_url');
  const apiKey = getSetting('komga_api_key');
  return url && apiKey ? { url, apiKey } : null;
};

export function updateSettings(body) {
  const updates = Object.entries(FIELDS)
    .filter(([field]) => body[field] !== undefined)
    .map(([field, { key, parse }]) => [key, parse(body[field])]);
  if (!updates.length) return;
  transaction(() => {
    // A chave vale só para o servidor em que foi criada: trocar o endereço sem reenviá-la a descarta.
    const komgaUrl = updates.find(([key]) => key === 'komga_url');
    if (komgaUrl && body.komga_api_key === undefined && komgaUrl[1] !== getSetting('komga_url')) setSetting('komga_api_key', null);
    if (body.komga_url !== undefined || body.komga_api_key !== undefined) setSetting('komga_sync_status', null);
    for (const [key, value] of updates) setSetting(key, value);
    if (body.goal !== undefined) setSetting('goal_is_demo', null);
  });
  if (updates.some(([key]) => key === 'comic_mode' || key.startsWith('komga_'))) settingsEvents.emit('komga');
}

export const homeQuoteSource = () => {
  const source = getSetting('home_quote');
  return HOME_QUOTE_SOURCES.includes(source) ? source : HOME_QUOTE_SOURCES[0];
};

const isDemoGoal = (field) => field === 'goal' && !!getSetting('goal_is_demo');

export function exportSettings() {
  return Object.fromEntries(Object.entries(FIELDS)
    .filter(([field, def]) => !def.secret && !isDemoGoal(field))
    .map(([field, { key }]) => [field, getSetting(key)])
    .filter(([, value]) => value !== null));
}

// Restaurar um backup só preenche o que ainda não foi escolhido neste banco.
export function importSettings(settings) {
  if (!settings || typeof settings !== 'object') return;
  const missing = {};
  for (const [field, { key, parse, secret }] of Object.entries(FIELDS)) {
    if (secret) continue;
    if (settings[field] === undefined || settings[field] === null) continue;
    if (getSetting(key) !== null && !isDemoGoal(field)) continue;
    try {
      missing[field] = parse(settings[field]);
    } catch { /* valor inválido no backup: mantém o padrão */ }
  }
  updateSettings(missing);
}
