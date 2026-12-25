import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { freePort } from './free-port.js';
import { isValidAllowedIp, normalizeIp, selectPublishedPort, validateAllowedDevices, validateBackupEnv } from '../scripts/servico-lib.js';

const ROOT = join(import.meta.dirname, '..');
const LINUX_SCRIPT = join(ROOT, 'scripts', 'servico-linux.sh');
const MAC_SCRIPT = join(ROOT, 'scripts', 'servico.sh');
const COMMON_SCRIPT = join(ROOT, 'scripts', 'servico-common.sh');
const LIB_SCRIPT = join(ROOT, 'scripts', 'servico-lib.js');

const dataDir = mkdtempSync(join(tmpdir(), 'orelha-servico-app-'));
process.env.ORELHA_DATA_DIR = dataDir;
process.env.ORELHA_NO_ENRICH = '1';
process.env.ORELHA_NO_QUOTES = '1';

const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db.js');

after(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const HAS_ZSH = spawnSync('zsh', ['--version'], { stdio: 'ignore' }).status === 0;
const HAS_SYSTEMD_ANALYZE = spawnSync('systemd-analyze', ['--version'], { stdio: 'ignore' }).status === 0;
const MAC_SHELL = HAS_ZSH ? 'zsh' : 'bash';

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content, 'utf8');
  chmodSync(filePath, 0o755);
}

// Monta um projeto temporário isolado com mocks de binários para testar os scripts sem tocar o host.
function createSandboxProject({ config, mocks = {}, macScript = false }) {
  const root = mkdtempSync(join(tmpdir(), 'orelha-servico-sb-'));
  const proj = join(root, 'proj');
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  mkdirSync(join(proj, 'scripts'), { recursive: true });
  mkdirSync(join(proj, 'data'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });

  writeFileSync(join(proj, 'package.json'), JSON.stringify({ name: 'orelha', version: '1.4.0', type: 'module' }));
  writeFileSync(join(proj, 'config.json'), JSON.stringify(config, null, 2));
  copyFileSync(LIB_SCRIPT, join(proj, 'scripts', 'servico-lib.js'));
  copyFileSync(COMMON_SCRIPT, join(proj, 'scripts', 'servico-common.sh'));
  copyFileSync(LINUX_SCRIPT, join(proj, 'scripts', 'servico-linux.sh'));
  chmodSync(join(proj, 'scripts', 'servico-linux.sh'), 0o755);

  if (macScript && !HAS_ZSH) {
    // No Linux sem zsh, adapta só a resolução de PROJECT e desativa patsub_replacement do Bash 5.2+
    // para manter a semântica literal de `&` do zsh em xml().
    const rawMac = readFileSync(MAC_SCRIPT, 'utf8')
      .replace('set -euo pipefail', 'set -euo pipefail\nshopt -u patsub_replacement 2>/dev/null || true')
      .replace('PROJECT="${0:A:h:h}"', 'PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"');
    writeExecutable(join(proj, 'scripts', 'servico.sh'), rawMac);
  } else {
    copyFileSync(MAC_SCRIPT, join(proj, 'scripts', 'servico.sh'));
    chmodSync(join(proj, 'scripts', 'servico.sh'), 0o755);
  }

  for (const [name, content] of Object.entries(mocks)) {
    writeExecutable(join(bin, name), content);
  }

  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
  };
  delete env.ORELHA_BACKUP_DIR;
  delete env.ORELHA_BACKUP_MANTER;
  return {
    root,
    proj,
    bin,
    home,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

// ---- 1. orelha-pr1-1: seleção da porta publicada no tailscale serve e comportamento de remover() ----

test('selectPublishedPort acha a porta HTTPS do Orelha, ignora outros serviços e protege contra conflito', () => {
  // Orelha publicado na 9443, outro serviço na 443, config.json alterado para 8443.
  const multi = {
    TCP: {
      '443': { HTTPS: true },
      '9443': { HTTPS: true },
      '9000': { HTTPS: true },
    },
    Web: {
      'host.tailnet.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
      'host.tailnet.ts.net:9443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4173/' } } },
      'host.tailnet.ts.net:9000': { Handlers: { '/': { Proxy: 'http://127.0.0.1:41730' } } },
    },
  };
  assert.deepEqual(selectPublishedPort(JSON.stringify(multi), 4173, 8443), {
    port: '9443',
    ports: ['9443'],
    source: 'detected',
  });

  // Orelha publicado exclusivamente em mais de uma porta -> retorna todas (com PUBLIC_PORT primeiro), sem tocar 443.
  const twoPorts = {
    TCP: { '443': { HTTPS: true }, '8443': { HTTPS: true }, '9443': { HTTPS: true } },
    Web: {
      'host.tailnet.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
      'host.tailnet.ts.net:9443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4173' } } },
      'host.tailnet.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4173' } } },
    },
  };
  assert.deepEqual(selectPublishedPort(twoPorts, 4173, 8443), {
    port: '8443',
    ports: ['8443', '9443'],
    source: 'detected',
  });

  // Ignora porta HTTP simples (não HTTPS) e encaminhamento TCP bruto.
  const httpAndTcp = {
    TCP: {
      '80': { HTTP: true },
      '8443': { TCPForward: '127.0.0.1:4173' },
    },
    Web: {
      'host.tailnet.ts.net:80': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4173' } } },
    },
  };
  assert.deepEqual(selectPublishedPort(httpAndTcp, 4173, 8443), { port: null, ports: [], source: 'conflict' });

  // Porta compartilhada com outro caminho (/admin) não é considerada exclusiva do Orelha.
  const sharedPort = {
    TCP: { '8443': { HTTPS: true } },
    Web: {
      'host.tailnet.ts.net:8443': {
        Handlers: {
          '/': { Proxy: 'http://127.0.0.1:4173' },
          '/admin': { Proxy: 'http://127.0.0.1:9999' },
        },
      },
    },
  };
  assert.deepEqual(selectPublishedPort(sharedPort, 4173, 8443), { port: null, ports: [], source: 'conflict' });

  // PUBLIC_PORT ocupada por outro serviço e Orelha não encontrado -> não desliga a porta alheia.
  const otherOnPublicPort = {
    TCP: { '8443': { HTTPS: true } },
    Web: {
      'host.tailnet.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
    },
  };
  assert.deepEqual(selectPublishedPort(otherOnPublicPort, 4173, 8443), { port: null, ports: [], source: 'conflict' });

  // Outro serviço apenas na 443, nada na 8443 -> fallback para PUBLIC_PORT (8443), nunca toca 443.
  const otherOn443Only = {
    TCP: { '443': { HTTPS: true } },
    Web: {
      'host.tailnet.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
    },
  };
  assert.deepEqual(selectPublishedPort(otherOn443Only, 4173, 8443), {
    port: '8443',
    ports: ['8443'],
    source: 'fallback',
  });

  // JSON válido vazio (`{}` ou `null`) -> fallback seguro para PUBLIC_PORT.
  assert.deepEqual(selectPublishedPort('{}', 4173, 8443), { port: '8443', ports: ['8443'], source: 'fallback' });
  assert.deepEqual(selectPublishedPort('null', 4173, 8443), { port: '8443', ports: ['8443'], source: 'fallback' });
  assert.deepEqual(selectPublishedPort(null, 4173, 8443), { port: '8443', ports: ['8443'], source: 'fallback' });

  // Saída vazia, JSON inválido ou tipo inesperado -> não cai em fallback (não arrisca desligar outro serviço).
  assert.deepEqual(selectPublishedPort('', 4173, 8443), { port: null, ports: [], source: 'invalid' });
  assert.deepEqual(selectPublishedPort('   ', 4173, 8443), { port: null, ports: [], source: 'invalid' });
  assert.deepEqual(selectPublishedPort('não-é-json', 4173, 8443), { port: null, ports: [], source: 'invalid' });
  assert.deepEqual(selectPublishedPort('[]', 4173, 8443), { port: null, ports: [], source: 'invalid' });

  // Named Tailscale Service (svc:*) é ignorado.
  const namedService = {
    Services: {
      'svc:outro': {
        TCP: { '9443': { HTTPS: true } },
        Web: { 'outro.ts.net:9443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4173' } } } },
      },
    },
  };
  assert.deepEqual(selectPublishedPort(namedService, 4173, 8443), {
    port: '8443',
    ports: ['8443'],
    source: 'fallback',
  });
});

test('remover() nos dois scripts usa a porta detectada no tailscale, protege porta alheia e avisa se off falhar', () => {
  const cases = [
    { name: 'linux', scriptRel: 'scripts/servico-linux.sh', shell: 'bash', macScript: false },
    { name: 'macos', scriptRel: 'scripts/servico.sh', shell: MAC_SHELL, macScript: true },
  ];

  for (const variant of cases) {
    const logFileName = 'tailscale.log';
    const sb = createSandboxProject({
      config: {
        port: 4173,
        publicPort: 8443,
        tailnetHost: 'host.tailnet.ts.net',
        allowedDevices: { mac: ['100.64.0.10'] },
      },
      macScript: variant.macScript,
      mocks: {
        systemctl: '#!/usr/bin/env bash\nexit 0\n',
        launchctl: '#!/usr/bin/env bash\nexit 0\n',
        tailscale: `#!/usr/bin/env bash
echo "$*" >> "$TS_LOG"
if [ "$1" = "serve" ] && [ "$2" = "status" ] && [ "$3" = "--json" ]; then
  if [ "\${TS_FAIL_STATUS:-0}" = "1" ]; then
    echo "erro ao consultar status" >&2
    exit 1
  fi
  printf '%s' "$TS_STATUS_JSON"
  exit 0
fi
if [ "$1" = "serve" ]; then
  if [ "\${TS_FAIL_OFF:-0}" = "1" ]; then
    echo "erro simulado do tailscale" >&2
    exit 1
  fi
  exit 0
fi
exit 0
`,
      },
    });
    const tsLog = join(sb.root, logFileName);
    try {
      // Caso A: Orelha está na porta 9443 (config.json tem 8443) e outro serviço está na 443.
      const detectedJson = JSON.stringify({
        TCP: { '443': { HTTPS: true }, '9443': { HTTPS: true } },
        Web: {
          'host.tailnet.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
          'host.tailnet.ts.net:9443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4173' } } },
        },
      });
      const okRun = spawnSync(variant.shell, [join(sb.proj, variant.scriptRel), 'remover'], {
        env: { ...sb.env, TS_LOG: tsLog, TS_STATUS_JSON: detectedJson, TS_FAIL_OFF: '0' },
        encoding: 'utf8',
      });
      assert.equal(okRun.status, 0, `${variant.name} Caso A stderr: ${okRun.stderr}`);
      const callsA = readFileSync(tsLog, 'utf8');
      assert.match(callsA, /serve --https=9443 off/, `${variant.name} deveria desligar 9443`);
      assert.doesNotMatch(callsA, /--https=443|--https=8443/, `${variant.name} não deveria desligar 443 nem 8443`);
      assert.match(okRun.stdout, /Publicação HTTPS na porta 9443 removida/);
      assert.match(okRun.stdout, /Serviço e publicação removidos/);

      // Caso B: `tailscale serve --https=9443 off` falha -> avisa com porta e comando manual e não diz que removeu.
      writeFileSync(tsLog, '');
      const failRun = spawnSync(variant.shell, [join(sb.proj, variant.scriptRel), 'remover'], {
        env: { ...sb.env, TS_LOG: tsLog, TS_STATUS_JSON: detectedJson, TS_FAIL_OFF: '1' },
        encoding: 'utf8',
      });
      assert.equal(failRun.status, 0, `${variant.name} Caso B`);
      assert.match(failRun.stderr, /9443/);
      assert.match(failRun.stderr, /tailscale serve --https=9443 off/);
      assert.doesNotMatch(failRun.stdout, /Serviço e publicação removidos/);
      assert.match(failRun.stdout, /publicação do Tailscale não foi removida/);

      // Caso C: PUBLIC_PORT (8443) está ocupada por outro serviço -> não chama `serve ... off`.
      writeFileSync(tsLog, '');
      const conflictJson = JSON.stringify({
        TCP: { '8443': { HTTPS: true } },
        Web: { 'host.tailnet.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } },
      });
      const conflictRun = spawnSync(variant.shell, [join(sb.proj, variant.scriptRel), 'remover'], {
        env: { ...sb.env, TS_LOG: tsLog, TS_STATUS_JSON: conflictJson, TS_FAIL_OFF: '0' },
        encoding: 'utf8',
      });
      assert.equal(conflictRun.status, 0, `${variant.name} Caso C`);
      const callsC = readFileSync(tsLog, 'utf8');
      assert.doesNotMatch(callsC, /--https=.*off/, `${variant.name} não deve desligar porta de outro serviço`);
      assert.match(conflictRun.stderr, /porta 8443 está em uso por outro serviço/);
      assert.match(conflictRun.stdout, /publicação do Tailscale não foi removida/);

      // Caso D: falha ao ler status ou JSON inválido/vazio -> não chama `serve ... off` e avisa com comando manual.
      for (const badStatus of [
        { label: 'exit 1', envExtra: { TS_FAIL_STATUS: '1', TS_STATUS_JSON: '' } },
        { label: 'vazio', envExtra: { TS_FAIL_STATUS: '0', TS_STATUS_JSON: '' } },
        { label: 'json inválido', envExtra: { TS_FAIL_STATUS: '0', TS_STATUS_JSON: '{quebrado' } },
      ]) {
        writeFileSync(tsLog, '');
        const badRun = spawnSync(variant.shell, [join(sb.proj, variant.scriptRel), 'remover'], {
          env: { ...sb.env, TS_LOG: tsLog, TS_FAIL_OFF: '0', ...badStatus.envExtra },
          encoding: 'utf8',
        });
        assert.equal(badRun.status, 0, `${variant.name} Caso D (${badStatus.label})`);
        const callsD = readFileSync(tsLog, 'utf8');
        assert.doesNotMatch(callsD, /--https=.*off/, `${variant.name} (${badStatus.label}) não pode desligar porta sem status válido`);
        assert.match(badRun.stderr, /tailscale serve --https=8443 off/);
        assert.match(badRun.stdout, /publicação do Tailscale não foi removida/);
      }

      // Caso E: status válido `{}` ou `null` -> fallback para PUBLIC_PORT (8443).
      for (const emptyValid of ['{}', 'null']) {
        writeFileSync(tsLog, '');
        const fallbackRun = spawnSync(variant.shell, [join(sb.proj, variant.scriptRel), 'remover'], {
          env: { ...sb.env, TS_LOG: tsLog, TS_STATUS_JSON: emptyValid, TS_FAIL_STATUS: '0', TS_FAIL_OFF: '0' },
          encoding: 'utf8',
        });
        assert.equal(fallbackRun.status, 0, `${variant.name} Caso E (${emptyValid})`);
        assert.match(readFileSync(tsLog, 'utf8'), /serve --https=8443 off/);
      }

      // Caso F: Orelha publicado exclusivamente em duas portas (8443 e 9443), outro serviço na 443 -> desliga ambas do Orelha.
      writeFileSync(tsLog, '');
      const multiOrelhaJson = JSON.stringify({
        TCP: { '443': { HTTPS: true }, '8443': { HTTPS: true }, '9443': { HTTPS: true } },
        Web: {
          'host.tailnet.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
          'host.tailnet.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4173' } } },
          'host.tailnet.ts.net:9443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4173' } } },
        },
      });
      const multiRun = spawnSync(variant.shell, [join(sb.proj, variant.scriptRel), 'remover'], {
        env: { ...sb.env, TS_LOG: tsLog, TS_STATUS_JSON: multiOrelhaJson, TS_FAIL_STATUS: '0', TS_FAIL_OFF: '0' },
        encoding: 'utf8',
      });
      assert.equal(multiRun.status, 0, `${variant.name} Caso F`);
      const callsF = readFileSync(tsLog, 'utf8');
      assert.match(callsF, /serve --https=8443 off/);
      assert.match(callsF, /serve --https=9443 off/);
      assert.doesNotMatch(callsF, /--https=443/);
      assert.match(multiRun.stdout, /Serviço e publicação removidos/);
    } finally {
      sb.cleanup();
    }
  }
});

// ---- 2. orelha-pr1-2: validação de IPs em verificar() e paridade com normalizeIp de server/app.js ----

test('validateAllowedDevices valida IPv4, IPv6 e ::ffff: e falha citando aparelho e valor inválido', () => {
  assert.equal(isValidAllowedIp('100.64.0.10'), true);
  assert.equal(isValidAllowedIp(' 100.64.0.10 '), true);
  assert.equal(isValidAllowedIp('fd7a:115c:a1e0::10'), true);
  assert.equal(isValidAllowedIp('FD7A:115C:A1E0::10'), true);
  assert.equal(isValidAllowedIp('::ffff:100.64.0.10'), true);
  assert.equal(isValidAllowedIp('::FFFF:100.64.0.10'), true);
  assert.equal(normalizeIp(' ::FFFF:100.64.0.10 '), '100.64.0.10');
  assert.equal(normalizeIp(' FD7A:115C:A1E0::10 '), 'fd7a:115c:a1e0::10');

  for (const bad of ['', '   ', '100.64.0.999', '100.64.0.10/32', 'iphone.local', '::ffff:fe80::1', '::ffff:6440:a', 123, null]) {
    assert.equal(isValidAllowedIp(bad), false, `deveria rejeitar ${JSON.stringify(bad)}`);
  }

  const ok = validateAllowedDevices({
    mac: ['100.64.0.10', 'FD7A:115C:A1E0::10'],
    iphone: [' ::ffff:100.64.0.11 '],
  });
  assert.deepEqual(ok, { ok: true, count: 3 });

  const badIp = validateAllowedDevices({
    mac: ['100.64.0.10'],
    iphone: ['100.64.0.999'],
  });
  assert.equal(badIp.ok, false);
  assert.match(badIp.error, /iphone/);
  assert.match(badIp.error, /100\.64\.0\.999/);

  const empty = validateAllowedDevices({});
  assert.equal(empty.ok, false);
  assert.match(empty.error, /vazio/);

  const emptyList = validateAllowedDevices({ mac: [] });
  assert.equal(emptyList.ok, false);
  assert.match(emptyList.error, /vazio/);
});

test('normalização de allowedDevices bate com server/app.js e loopback sem X-Forwarded-For segue aceito', async () => {
  const port = await freePort();
  const host = 'mac.example.ts.net';
  const server = createApp({
    port,
    publicPort: 8443,
    tailnetHost: host,
    allowedDevices: {
      mac: [' ::FFFF:100.64.0.10 ', ' FD7A:115C:A1E0::10 '],
    },
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  try {
    const v4 = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Host: `${host}:8443`, 'X-Forwarded-For': '100.64.0.10' },
    });
    assert.equal(v4.status, 200);

    const v6 = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Host: `${host}:8443`, 'X-Forwarded-For': 'fd7a:115c:a1e0::10' },
    });
    assert.equal(v6.status, 200);

    const loopbackNoXff = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(loopbackNoXff.status, 200);

    const denied = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Host: `${host}:8443`, 'X-Forwarded-For': '100.64.0.99' },
    });
    assert.equal(denied.status, 403);
  } finally {
    server.close();
  }
});

test('verificar() nos dois scripts aceita IPv4/IPv6 válidos e rejeita IP inválido ou allowedDevices vazio', () => {
  const variants = [
    { name: 'linux', scriptRel: 'scripts/servico-linux.sh', shell: 'bash', macScript: false },
    { name: 'macos', scriptRel: 'scripts/servico.sh', shell: MAC_SHELL, macScript: true },
  ];

  const baseMocks = {
    systemctl: '#!/usr/bin/env bash\nexit 0\n',
    loginctl: '#!/usr/bin/env bash\necho yes\n',
    tailscale: `#!/usr/bin/env bash
if [ "$1" = "status" ]; then exit 0; fi
if [ "$1" = "debug" ] && [ "$2" = "prefs" ]; then printf '{"OperatorUser":"%s"}' "\${USER:-}"; exit 0; fi
exit 0
`,
  };

  for (const variant of variants) {
    // 1) Config válido (IPv4 + IPv6): passa pela checagem de config.json (testa também um teste mínimo em proj/test).
    const sbOk = createSandboxProject({
      config: {
        port: 4173,
        publicPort: 8443,
        tailnetHost: 'meu-pc.tailnet.ts.net',
        allowedDevices: {
          mac: ['100.64.0.10', 'fd7a:115c:a1e0::10'],
          iphone: ['::ffff:100.64.0.11'],
        },
      },
      macScript: variant.macScript,
      mocks: baseMocks,
    });
    mkdirSync(join(sbOk.proj, 'test'), { recursive: true });
    writeFileSync(join(sbOk.proj, 'test', 'ok.test.js'), "import { test } from 'node:test'; test('ok', () => {});\n");
    try {
      const res = spawnSync(variant.shell, [join(sbOk.proj, variant.scriptRel), 'verificar'], {
        env: sbOk.env,
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, `${variant.name} válido falhou: ${res.stderr}`);
      assert.match(res.stdout, /config\.json: meu-pc\.tailnet\.ts\.net:8443, 3 IP\(s\) liberado\(s\)/);
    } finally {
      sbOk.cleanup();
    }

    // 2) IP inválido: falha citando aparelho e valor inválido.
    const sbBad = createSandboxProject({
      config: {
        port: 4173,
        publicPort: 8443,
        tailnetHost: 'meu-pc.tailnet.ts.net',
        allowedDevices: {
          mac: ['100.64.0.10'],
          tablet: ['nao-e-ip'],
        },
      },
      macScript: variant.macScript,
      mocks: baseMocks,
    });
    try {
      const res = spawnSync(variant.shell, [join(sbBad.proj, variant.scriptRel), 'verificar'], {
        env: sbBad.env,
        encoding: 'utf8',
      });
      assert.notEqual(res.status, 0, `${variant.name} deveria falhar para IP inválido`);
      assert.match(res.stderr, /tablet/);
      assert.match(res.stderr, /nao-e-ip/);
    } finally {
      sbBad.cleanup();
    }

    // 3) allowedDevices vazio: falha informando que está vazio.
    const sbEmpty = createSandboxProject({
      config: {
        port: 4173,
        publicPort: 8443,
        tailnetHost: 'meu-pc.tailnet.ts.net',
        allowedDevices: {},
      },
      macScript: variant.macScript,
      mocks: baseMocks,
    });
    try {
      const res = spawnSync(variant.shell, [join(sbEmpty.proj, variant.scriptRel), 'verificar'], {
        env: sbEmpty.env,
        encoding: 'utf8',
      });
      assert.notEqual(res.status, 0, `${variant.name} deveria falhar para allowedDevices vazio`);
      assert.match(res.stderr, /allowedDevices está vazio/);
    } finally {
      sbEmpty.cleanup();
    }
  }
});

// ---- 3. orelha-pr1-3: repasse de ORELHA_BACKUP_DIR e ORELHA_BACKUP_MANTER em unit e plist ----

test('escrever_units() gera unit idêntica sem variáveis e repassa ORELHA_BACKUP_DIR e ORELHA_BACKUP_MANTER com quoting', () => {
  const sb = createSandboxProject({
    config: { port: 4173, publicPort: 8443, tailnetHost: 'host.ts.net', allowedDevices: { mac: ['100.64.0.10'] } },
    mocks: { rclone: '#!/usr/bin/env bash\nexit 0\n' },
  });
  const outDefault = join(sb.root, 'units-default');
  const outCustom = join(sb.root, 'units-custom');
  mkdirSync(outDefault, { recursive: true });
  mkdirSync(outCustom, { recursive: true });

  const invokeEscreverUnits = (outDir, extraEnv = {}, { expectFail = false } = {}) => {
    const scriptBody = readFileSync(join(sb.proj, 'scripts', 'servico-linux.sh'), 'utf8')
      .replace(/\ncase "\$\{1:-\}" in[\s\S]*$/, '\n');
    const runner = join(sb.proj, 'scripts', 'run-units.sh');
    writeFileSync(runner, `${scriptBody}\nescrever_units "$1"\n`);
    const env = { ...sb.env, ...extraEnv };
    if (!('ORELHA_BACKUP_DIR' in extraEnv)) delete env.ORELHA_BACKUP_DIR;
    if (!('ORELHA_BACKUP_MANTER' in extraEnv)) delete env.ORELHA_BACKUP_MANTER;
    // scripts/servico-linux.sh usa BASH_SOURCE e sempre deve rodar sob bash (inclusive no macOS).
    const res = spawnSync('bash', [runner, outDir], { env, encoding: 'utf8' });
    if (expectFail) {
      assert.notEqual(res.status, 0, `escrever_units deveria falhar para ${JSON.stringify(extraEnv)}`);
      return res;
    }
    assert.equal(res.status, 0, `escrever_units falhou: ${res.stderr}`);
    return res;
  };

  try {
    mkdirSync(join(sb.proj, 'server'), { recursive: true });
    writeFileSync(join(sb.proj, 'server', 'index.js'), '');
    writeFileSync(join(sb.proj, 'scripts', 'backup.js'), '');

    invokeEscreverUnits(outDefault);
    const serviceDefault = readFileSync(join(outDefault, 'orelha.service'), 'utf8');
    const unitDefault = readFileSync(join(outDefault, 'orelha-backup.service'), 'utf8');
    const envLinesDefault = unitDefault.split('\n').filter((l) => l.startsWith('Environment='));
    assert.equal(envLinesDefault.length, 1);
    assert.match(envLinesDefault[0], /^Environment="ORELHA_RCLONE=/);
    assert.doesNotMatch(unitDefault, /ORELHA_BACKUP_DIR|ORELHA_BACKUP_MANTER/);
    // WorkingDirectory não deve levar aspas (o systemd exige caminho absoluto sem aspas).
    assert.match(serviceDefault, /^WorkingDirectory=\//m);
    assert.match(unitDefault, /^WorkingDirectory=\//m);
    assert.doesNotMatch(serviceDefault, /^WorkingDirectory="/m);
    assert.doesNotMatch(unitDefault, /^WorkingDirectory="/m);
    // Confirma que $HARDENING não usa ProtectHome/ReadWritePaths que bloqueariam diretório customizado.
    assert.doesNotMatch(unitDefault, /ProtectHome|ProtectSystem|ReadWritePaths/);
    // Sem linhas em branco extras entre Environment= e WorkingDirectory=.
    assert.match(unitDefault, /Environment="ORELHA_RCLONE=[^"]*"\nWorkingDirectory=/);

    invokeEscreverUnits(outCustom, {
      ORELHA_BACKUP_DIR: '/var/backups/orelha 100% "ok"',
      ORELHA_BACKUP_MANTER: '45',
    });
    const unitCustom = readFileSync(join(outCustom, 'orelha-backup.service'), 'utf8');
    const envLinesCustom = unitCustom.split('\n').filter((l) => l.startsWith('Environment='));
    assert.equal(envLinesCustom.length, 3);
    assert.equal(envLinesCustom[1], 'Environment="ORELHA_BACKUP_DIR=/var/backups/orelha 100%% \\"ok\\""');
    assert.equal(envLinesCustom[2], 'Environment="ORELHA_BACKUP_MANTER=45"');

    if (HAS_SYSTEMD_ANALYZE) {
      for (const dir of [outDefault, outCustom]) {
        const verify = spawnSync(
          'systemd-analyze',
          ['verify', join(dir, 'orelha.service'), join(dir, 'orelha-backup.service'), join(dir, 'orelha-backup.timer')],
          { encoding: 'utf8' },
        );
        assert.equal(verify.status, 0, `systemd-analyze verify falhou em ${dir}: ${verify.stderr}`);
      }
    }

    // Rejeita ORELHA_BACKUP_DIR com quebra de linha ou relativo, e ORELHA_BACKUP_MANTER inválido.
    for (const badEnv of [
      { ORELHA_BACKUP_DIR: '/tmp/ok\nExecStart=/bin/sh' },
      { ORELHA_BACKUP_DIR: '/tmp/ok\rExecStart=/bin/sh' },
      { ORELHA_BACKUP_DIR: 'backups/relativo' },
      { ORELHA_BACKUP_MANTER: '0' },
      { ORELHA_BACKUP_MANTER: '00' },
      { ORELHA_BACKUP_MANTER: '-5' },
      { ORELHA_BACKUP_MANTER: 'abc' },
      { ORELHA_BACKUP_MANTER: '1.5' },
    ]) {
      invokeEscreverUnits(outCustom, badEnv, { expectFail: true });
    }
  } finally {
    sb.cleanup();
  }
});

test('escrever_plists() mantém plist idêntico sem variáveis e inclui ORELHA_BACKUP_DIR/MANTER escapados em XML', () => {
  const sb = createSandboxProject({
    config: { port: 4173, publicPort: 8443, tailnetHost: 'host.ts.net', allowedDevices: { mac: ['100.64.0.10'] } },
    macScript: true,
    mocks: { rclone: '#!/usr/bin/env bash\nexit 0\n' },
  });
  const outNoVars = join(sb.root, 'plist-default');
  const outNoRclone = join(sb.root, 'plist-no-rclone');
  const outCustom = join(sb.root, 'plist-custom');
  const outCustomNoRclone = join(sb.root, 'plist-custom-no-rclone');
  for (const d of [outNoVars, outNoRclone, outCustom, outCustomNoRclone]) mkdirSync(d, { recursive: true });

  const invokeEscreverPlists = (outDir, { withRclone = true, extraEnv = {}, expectFail = false } = {}) => {
    const scriptBody = readFileSync(join(sb.proj, 'scripts', 'servico.sh'), 'utf8')
      .replace(/\ncase "\$\{1:-\}" in[\s\S]*$/, '\n');
    const runner = join(sb.proj, 'scripts', 'run-plists.sh');
    writeFileSync(runner, `${scriptBody}\n${withRclone ? '' : 'RCLONE=""\n'}escrever_plists "$1"\n`);
    const env = { ...sb.env, ...extraEnv };
    if (!('ORELHA_BACKUP_DIR' in extraEnv)) delete env.ORELHA_BACKUP_DIR;
    if (!('ORELHA_BACKUP_MANTER' in extraEnv)) delete env.ORELHA_BACKUP_MANTER;
    const res = spawnSync(MAC_SHELL, [runner, outDir], { env, encoding: 'utf8' });
    if (expectFail) {
      assert.notEqual(res.status, 0, `escrever_plists deveria falhar para ${JSON.stringify(extraEnv)}`);
      return res;
    }
    assert.equal(res.status, 0, `escrever_plists falhou: ${res.stderr}`);
    return res;
  };

  try {
    // 1) Sem as variáveis, com rclone: exatamente igual ao formato anterior.
    invokeEscreverPlists(outNoVars, { withRclone: true });
    const plistWithRclone = readFileSync(join(outNoVars, 'com.orelha.backup.plist'), 'utf8');
    assert.match(
      plistWithRclone,
      /<key>EnvironmentVariables<\/key><dict><key>ORELHA_RCLONE<\/key><string>[^<]+<\/string><\/dict>/,
    );
    assert.doesNotMatch(plistWithRclone, /ORELHA_BACKUP_DIR|ORELHA_BACKUP_MANTER/);

    // 2) Sem as variáveis e sem rclone: sem bloco EnvironmentVariables.
    invokeEscreverPlists(outNoRclone, { withRclone: false });
    const plistNoEnv = readFileSync(join(outNoRclone, 'com.orelha.backup.plist'), 'utf8');
    assert.doesNotMatch(plistNoEnv, /EnvironmentVariables/);

    // 3) Com as duas variáveis (incluindo &, <, >) e com rclone.
    invokeEscreverPlists(outCustom, {
      withRclone: true,
      extraEnv: {
        ORELHA_BACKUP_DIR: '/Volumes/Livros & Backups/<Orelha>',
        ORELHA_BACKUP_MANTER: '60',
      },
    });
    const plistCustom = readFileSync(join(outCustom, 'com.orelha.backup.plist'), 'utf8');
    assert.match(
      plistCustom,
      /<key>EnvironmentVariables<\/key><dict><key>ORELHA_RCLONE<\/key><string>[^<]+<\/string><key>ORELHA_BACKUP_DIR<\/key><string>\/Volumes\/Livros &amp; Backups\/&lt;Orelha&gt;<\/string><key>ORELHA_BACKUP_MANTER<\/key><string>60<\/string><\/dict>/,
    );

    // 4) Com as variáveis e sem rclone: monta EnvironmentVariables mesmo sem rclone.
    invokeEscreverPlists(outCustomNoRclone, {
      withRclone: false,
      extraEnv: {
        ORELHA_BACKUP_DIR: '/Volumes/Backups',
        ORELHA_BACKUP_MANTER: '14',
      },
    });
    const plistCustomNoRclone = readFileSync(join(outCustomNoRclone, 'com.orelha.backup.plist'), 'utf8');
    assert.match(
      plistCustomNoRclone,
      /<key>EnvironmentVariables<\/key><dict><key>ORELHA_BACKUP_DIR<\/key><string>\/Volumes\/Backups<\/string><key>ORELHA_BACKUP_MANTER<\/key><string>14<\/string><\/dict>/,
    );

    // 5) Rejeita ORELHA_BACKUP_DIR com quebra de linha ou relativo, e ORELHA_BACKUP_MANTER inválido.
    for (const badEnv of [
      { ORELHA_BACKUP_DIR: '/Volumes/ok\ninvalido' },
      { ORELHA_BACKUP_DIR: '/Volumes/ok\rinvalido' },
      { ORELHA_BACKUP_DIR: 'backups/relativo' },
      { ORELHA_BACKUP_MANTER: '0' },
      { ORELHA_BACKUP_MANTER: '-2' },
      { ORELHA_BACKUP_MANTER: 'abc' },
    ]) {
      invokeEscreverPlists(outCustom, { extraEnv: badEnv, expectFail: true });
    }
  } finally {
    sb.cleanup();
  }
});

test('validateBackupEnv valida ORELHA_BACKUP_DIR e ORELHA_BACKUP_MANTER', () => {
  assert.deepEqual(validateBackupEnv({}), { ok: true });
  assert.deepEqual(validateBackupEnv({ ORELHA_BACKUP_DIR: '/var/backups/orelha', ORELHA_BACKUP_MANTER: '30' }), { ok: true });
  for (const bad of [
    { ORELHA_BACKUP_DIR: 'relativo/dir' },
    { ORELHA_BACKUP_DIR: '/ok\nExecStart=/bin/sh' },
    { ORELHA_BACKUP_DIR: '/ok\rExecStart=/bin/sh' },
    { ORELHA_BACKUP_MANTER: '0' },
    { ORELHA_BACKUP_MANTER: '00' },
    { ORELHA_BACKUP_MANTER: '-1' },
    { ORELHA_BACKUP_MANTER: '1.5' },
    { ORELHA_BACKUP_MANTER: 'abc' },
    { ORELHA_BACKUP_MANTER: '999999999999999999999' },
  ]) {
    assert.equal(validateBackupEnv(bad).ok, false, `deveria rejeitar ${JSON.stringify(bad)}`);
  }
});

test('sintaxe de scripts/servico-common.sh, scripts/servico-linux.sh e scripts/servico.sh passa em bash -n', () => {
  execFileSync('bash', ['-n', COMMON_SCRIPT]);
  execFileSync('bash', ['-n', LINUX_SCRIPT]);
  execFileSync('bash', ['-n', MAC_SCRIPT]);
});
