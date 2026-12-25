// Utilitários compartilhados entre scripts/servico.sh e scripts/servico-linux.sh.
import { readFileSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Mesma normalização de server/app.js (mantida aqui sem importar app.js para não abrir o SQLite).
export const normalizeIp = (ip) => ip.trim().toLowerCase().replace(/^::ffff:/, '');

export function isValidAllowedIp(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || !isIP(trimmed)) return false;
  return isIP(normalizeIp(trimmed)) !== 0;
}

export function validateAllowedDevices(allowedDevices) {
  if (allowedDevices === undefined || allowedDevices === null) {
    return {
      ok: false,
      count: 0,
      error: 'allowedDevices está vazio no config.json: nenhum aparelho conseguiria entrar.',
    };
  }
  if (typeof allowedDevices !== 'object' || Array.isArray(allowedDevices)) {
    return {
      ok: false,
      count: 0,
      error: 'allowedDevices inválido no config.json: informe um objeto mapeando cada aparelho para seus IPs.',
    };
  }

  let count = 0;
  for (const [device, rawEntries] of Object.entries(allowedDevices)) {
    const entries = Array.isArray(rawEntries) ? rawEntries : [rawEntries];
    for (const value of entries) {
      if (!isValidAllowedIp(value)) {
        return {
          ok: false,
          count: 0,
          device,
          value,
          error: `IP inválido em allowedDevices para "${device}": ${JSON.stringify(value)}.`,
        };
      }
      count += 1;
    }
  }

  if (count === 0) {
    return {
      ok: false,
      count: 0,
      error: 'allowedDevices está vazio no config.json: nenhum aparelho conseguiria entrar.',
    };
  }
  return { ok: true, count };
}

export function validateBackupEnv(env = process.env) {
  const dir = env.ORELHA_BACKUP_DIR;
  if (dir) {
    if (/[\r\n]/.test(dir)) {
      return { ok: false, error: 'ORELHA_BACKUP_DIR não pode conter quebras de linha.' };
    }
    if (!dir.startsWith('/')) {
      return { ok: false, error: `ORELHA_BACKUP_DIR deve ser um caminho absoluto (começando com '/'): ${dir}` };
    }
  }
  const rawManter = env.ORELHA_BACKUP_MANTER;
  if (rawManter !== undefined && rawManter !== '') {
    const manter = /^\d+$/.test(rawManter) ? Number(rawManter) : NaN;
    if (!Number.isSafeInteger(manter) || manter < 1) {
      return { ok: false, error: `ORELHA_BACKUP_MANTER inválido (${rawManter}): informe um número inteiro >= 1.` };
    }
  }
  return { ok: true };
}

function normalizePort(value) {
  const s = String(value ?? '').trim();
  return /^\d+$/.test(s) ? s : '';
}

function pointsToLocalPort(proxy, localPort) {
  if (typeof proxy !== 'string') return false;
  const trimmed = proxy.trim();
  if (!trimmed) return false;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') return false;
  if (url.hostname !== '127.0.0.1') return false;
  if ((url.port || '80') !== localPort) return false;
  return (url.pathname === '/' || url.pathname === '') && !url.search && !url.hash;
}

// Descobre qual(is) porta(s) HTTPS em `tailscale serve status --json` aponta(m) exclusivamente
// para http://127.0.0.1:<localPort>. Só usa fallbackPort quando o JSON é válido (incluindo `{}` ou `null`)
// e fallbackPort não está ocupada por outro serviço; se a saída for vazia ou inválida, retorna `invalid`.
export function selectPublishedPort(serveStatus, localPort, fallbackPort) {
  const targetPort = normalizePort(localPort);
  const fallback = normalizePort(fallbackPort) || null;

  let parsed = serveStatus;
  if (typeof serveStatus === 'string') {
    const trimmed = serveStatus.trim();
    if (!trimmed) return { port: null, ports: [], source: 'invalid' };
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { port: null, ports: [], source: 'invalid' };
    }
  }
  if (parsed === null) {
    return { port: fallback, ports: fallback ? [fallback] : [], source: 'fallback' };
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { port: null, ports: [], source: 'invalid' };
  }

  const web = parsed.Web && typeof parsed.Web === 'object'
    ? parsed.Web
    : (parsed.Services?.['']?.Web && typeof parsed.Services[''].Web === 'object' ? parsed.Services[''].Web : null);
  const tcp = parsed.TCP && typeof parsed.TCP === 'object'
    ? parsed.TCP
    : (parsed.Services?.['']?.TCP && typeof parsed.Services[''].TCP === 'object' ? parsed.Services[''].TCP : null);

  const webByPort = new Map();
  if (web) {
    for (const [hostPort, serverCfg] of Object.entries(web)) {
      const m = String(hostPort).match(/:(\d+)$/);
      if (!m) continue;
      const port = m[1];
      if (!webByPort.has(port)) webByPort.set(port, []);
      webByPort.get(port).push(serverCfg);
    }
  }

  const matches = [];
  const otherPorts = new Set();

  if (tcp) {
    for (const [port, cfg] of Object.entries(tcp)) {
      if (!/^\d+$/.test(port)) continue;
      if (!cfg?.HTTPS || !webByPort.has(port)) otherPorts.add(port);
    }
  }

  for (const [port, configs] of webByPort) {
    const isHttps = !tcp || tcp[port]?.HTTPS === true;
    const allHandlersMatch = !!targetPort && configs.length > 0 && configs.every((cfg) => {
      const handlers = cfg?.Handlers;
      if (!handlers || typeof handlers !== 'object') return false;
      const entries = Object.entries(handlers);
      return entries.length > 0 && entries.every(([, handler]) =>
        handler && typeof handler === 'object'
        && !handler.Path && !handler.Text && !handler.Redirect
        && pointsToLocalPort(handler.Proxy, targetPort),
      );
    });
    if (isHttps && allHandlersMatch) {
      matches.push(port);
    } else {
      otherPorts.add(port);
    }
  }

  if (matches.length > 0) {
    const ordered = fallback && matches.includes(fallback)
      ? [fallback, ...matches.filter((p) => p !== fallback)]
      : matches;
    return { port: ordered[0], ports: ordered, source: 'detected' };
  }
  if (fallback && otherPorts.has(fallback)) {
    return { port: null, ports: [], source: 'conflict' };
  }
  return { port: fallback, ports: fallback ? [fallback] : [], source: 'fallback' };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
}

if (isDirectRun()) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'validate-devices') {
    const configPath = args[0];
    let config;
    try {
      config = JSON.parse(readFileSync(configPath, 'utf8'));
    } catch (err) {
      console.error(`✗ Não consegui ler config.json: ${err.message}`);
      process.exit(1);
    }
    const result = validateAllowedDevices(config?.allowedDevices);
    if (!result.ok) {
      console.error(`✗ ${result.error}`);
      process.exit(1);
    }
    console.log(result.count);
  } else if (cmd === 'published-port') {
    const [localPort, fallbackPort] = args;
    const input = readFileSync(0, 'utf8');
    const result = selectPublishedPort(input, localPort, fallbackPort);
    if (result.source === 'conflict') {
      process.exit(2);
    }
    if (result.source === 'invalid') {
      process.exit(3);
    }
    if (result.ports.length > 0) console.log(result.ports.join('\n'));
  } else if (cmd === 'validate-backup-env') {
    const result = validateBackupEnv(process.env);
    if (!result.ok) {
      console.error(`✗ ${result.error}`);
      process.exit(1);
    }
  } else {
    console.error('Uso: node scripts/servico-lib.js validate-devices <config.json> | published-port <porta-local> <porta-publica> | validate-backup-env');
    process.exit(1);
  }
}
