#!/usr/bin/env bash
# Implanta e mantém o Orelha no ar no Linux: serviço de usuário do systemd + tailscale serve na porta pública do config.json.
# Uso: scripts/servico-linux.sh verificar | instalar | atualizar | reiniciar | backup | status | logs | remover
set -euo pipefail

UNIT="orelha.service"
BACKUP_UNIT="orelha-backup.service"
BACKUP_TIMER="orelha-backup.timer"
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_FILE="$UNIT_DIR/$UNIT"
NODE_MIN=24

falha() { echo "✗ $*" >&2; exit 1; }
aviso() { echo "! $*" >&2; }
ok() { echo "✓ $*"; }

NODE="$(command -v node || true)"
[ -n "$NODE" ] || falha "Node.js não encontrado no PATH. Instale o Node $NODE_MIN ou superior."
TAILSCALE="$(command -v tailscale || true)"
# O systemd roda o backup diário com um PATH mínimo; a unit leva o caminho completo do rclone (vazio: procura no PATH).
RCLONE="$(command -v rclone || true)"

[ -f "$PROJECT/config.json" ] || falha "config.json não encontrado. Copie config.example.json para config.json e configure sua tailnet."
config() { "$NODE" -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(c[process.argv[2]] ?? "")' "$PROJECT/config.json" "$1"; }
PORT="$(config port)"; PORT="${PORT:-4173}"
PUBLIC_PORT="$(config publicPort)"; PUBLIC_PORT="${PUBLIC_PORT:-8443}"
TAILNET_HOST="$(config tailnetHost)"

versao_local() { "$NODE" -p 'require(process.argv[1]).version' "$PROJECT/package.json"; }

# Pastas temporárias e worktrees de teste somem ao sair, com sucesso ou falha.
TMP=""
limpar() {
  [ -n "$TMP" ] || return 0
  if [ -d "$TMP/candidata" ]; then git -C "$PROJECT" worktree remove --force "$TMP/candidata" 2>/dev/null || true; fi
  rm -rf "$TMP"
}
trap limpar EXIT
tmpdir() { [ -n "$TMP" ] || TMP="$(mktemp -d)"; }

# Confere tudo o que a implantação precisa, sem mudar nada.
verificar() {
  local major
  major="$("$NODE" -p 'process.versions.node.split(".")[0]')"
  (( major >= NODE_MIN )) || falha "Node $("$NODE" --version) em $NODE; o Orelha precisa do Node $NODE_MIN ou superior."
  ok "Node $("$NODE" --version) em $NODE"
  case "$NODE" in
    */.nvm/*|*/fnm*|*/.asdf/*|*/mise/*)
      aviso "Esse Node vem de um gerenciador de versões. Ao trocar ou apagar essa versão, rode 'scripts/servico-linux.sh instalar' de novo." ;;
  esac

  command -v systemctl >/dev/null || falha "systemctl não encontrado: este script precisa do systemd."
  systemctl --user show-environment >/dev/null 2>&1 \
    || falha "O systemd de usuário não está acessível. Entre por uma sessão normal ou SSH (não 'su') e tente de novo."
  ok "systemd de usuário disponível"
  if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || true)" != "yes" ]; then
    aviso "Linger desligado: o serviço só roda enquanto você estiver logado. 'instalar' tenta ligar (loginctl enable-linger)."
  fi

  [ -n "$TAILSCALE" ] || falha "CLI do Tailscale não encontrada. Instale com https://tailscale.com/download/linux."
  "$TAILSCALE" status >/dev/null 2>&1 || falha "Tailscale não está conectado. Rode 'sudo tailscale up'."
  ok "Tailscale conectado ($TAILSCALE)"
  # No Linux, só root ou o operador configurado pode mudar o tailscale serve.
  if [ "$(id -u)" -ne 0 ]; then
    local operador
    operador="$("$TAILSCALE" debug prefs 2>/dev/null | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).OperatorUser||"")}catch{console.log("")}})' || true)"
    [ "$operador" = "$USER" ] \
      || falha "Seu usuário não é operador do Tailscale. Rode uma vez: sudo tailscale set --operator=$USER"
    ok "$USER é operador do Tailscale"
  fi

  [ -n "$TAILNET_HOST" ] && [ "$TAILNET_HOST" != "seu-mac.tailnet-exemplo.ts.net" ] \
    || falha "Preencha tailnetHost no config.json com o nome da máquina na tailnet."
  local aparelhos
  aparelhos="$("$NODE" "$PROJECT/scripts/servico-lib.js" validate-devices "$PROJECT/config.json")" || exit 1
  ok "config.json: $TAILNET_HOST:$PUBLIC_PORT, $aparelhos IP(s) liberado(s)"
  validar_env_backup

  # Um worktree some quando é removido, e os dados em data/ iriam junto.
  if git -C "$PROJECT" rev-parse --git-dir >/dev/null 2>&1; then
    local gitdir common
    gitdir="$(git -C "$PROJECT" rev-parse --absolute-git-dir)"
    common="$(cd "$PROJECT" && cd "$(git rev-parse --git-common-dir)" && pwd -P)"
    if [ "$gitdir" != "$common" ] && [ -z "${ORELHA_PERMITIR_WORKTREE:-}" ]; then
      falha "$PROJECT é um worktree do Git. Instale a partir de um clone fixo (ex.: ~/orelha) ou defina ORELHA_PERMITIR_WORKTREE=1."
    fi
  fi

  (cd "$PROJECT" && "$NODE" --test >/dev/null 2>&1) || falha "Os testes falharam. Rode 'npm test' para ver o motivo."
  ok "Testes passaram (versão $(versao_local))"
}

# Imprime "versão pid" de quem responde na porta local, ou nada.
health() {
  "$NODE" -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(2000) }).then((r) => r.json()).then((j) => console.log(`${j.version ?? "?"} ${j.pid ?? "?"}`)).catch(() => {})' "http://127.0.0.1:$PORT/api/health"
}
pid_do_servico() { systemctl --user show -p MainPID --value "$UNIT" 2>/dev/null || echo 0; }

# Espera o processo do serviço responder e confere que é ele (pelo pid) e que roda a versão do disco.
# Devolve erro em vez de sair, para quem chamou poder desfazer.
saude() {
  local esperada resposta="" servico=0
  esperada="$(versao_local)"
  for _ in $(seq 1 20); do
    servico="$(pid_do_servico)"
    resposta="$(health)"
    [ -n "$resposta" ] && [ "$servico" != 0 ] && [ "${resposta#* }" = "$servico" ] && break
    sleep 0.5
  done
  if [ -z "$resposta" ]; then
    aviso "O servidor não respondeu em http://127.0.0.1:$PORT. Veja 'scripts/servico-linux.sh logs'."; return 1
  fi
  if [ "${resposta#* }" != "$servico" ]; then
    aviso "Quem responde em :$PORT é o processo ${resposta#* }, não o serviço (pid $servico). Outro programa ocupa a porta."; return 1
  fi
  if [ "${resposta% *}" != "$esperada" ]; then
    aviso "No ar está a versão ${resposta% *}, mas o disco tem $esperada."; return 1
  fi
  ok "Orelha $esperada respondendo em http://127.0.0.1:$PORT (pid $servico)"
}

# Um clone novo vem sem data/. Se o serviço atual roda de outra pasta que tem o banco, instalar daqui mostraria a estante vazia.
checar_dados() {
  [ -f "$UNIT_FILE" ] || return 0
  local antigo
  antigo="$(sed -n 's/^WorkingDirectory=//p' "$UNIT_FILE" | head -n 1 | sed 's/^"//; s/"$//; s/%%/%/g; s/\\"/"/g; s/\\\\/\\/g')"
  [ -n "$antigo" ] && [ "$antigo" != "$PROJECT" ] || return 0
  if [ -f "$antigo/data/orelha.sqlite" ] && [ ! -f "$PROJECT/data/orelha.sqlite" ] && [ -z "${ORELHA_BANCO_NOVO:-}" ]; then
    falha "O serviço atual roda de $antigo, onde estão seus dados, e este clone não tem banco. Para atualizar aquela instalação: cd $antigo && scripts/servico-linux.sh atualizar. Para mudar de pasta, pare o serviço e copie $antigo/data para $PROJECT/data antes. Para começar do zero de propósito: ORELHA_BANCO_NOVO=1."
  fi
}

# Se algo já responde na porta e não é este serviço, o teste de saúde poderia conversar com o processo errado.
checar_porta() {
  local resposta
  resposta="$(health)"
  [ -n "$resposta" ] || return 0
  if ! systemctl --user is-active --quiet "$UNIT"; then
    falha "A porta $PORT já está em uso por outro processo (pid ${resposta#* }), e o $UNIT não está rodando. Pare esse processo ou mude 'port' no config.json."
  fi
}

# Restrições que valem num serviço de usuário. ProtectSystem, ProtectHome e PrivateTmp ficam de fora: dependem de
# namespaces de usuário, que o Ubuntu restringe, e o systemd as ignora sem avisar. @chown volta à lista porque o
# Node chama fchown ao copiar arquivos (o backup copia as capas).
HARDENING='NoNewPrivileges=yes
UMask=0077
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictRealtime=yes
RestrictNamespaces=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallFilter=~@privileged @resources
SystemCallFilter=@chown
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX'

# Escapa `%` (specifiers do systemd), barras invertidas e aspas para diretivas de unit file.
sd_quote() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//%/%%}"
  printf '"%s"' "$s"
}

validar_env_backup() {
  if [ -n "${ORELHA_BACKUP_DIR:-}" ]; then
    case "$ORELHA_BACKUP_DIR" in
      *$'\n'*|*$'\r'*) falha "ORELHA_BACKUP_DIR não pode conter quebras de linha." ;;
      /*) ;;
      *) falha "ORELHA_BACKUP_DIR deve ser um caminho absoluto (começando com '/'): $ORELHA_BACKUP_DIR" ;;
    esac
  fi
  if [ -n "${ORELHA_BACKUP_MANTER:-}" ]; then
    case "$ORELHA_BACKUP_MANTER" in
      *[!0-9]*|0) falha "ORELHA_BACKUP_MANTER inválido ($ORELHA_BACKUP_MANTER): informe um número inteiro >= 1." ;;
      *[1-9]*) ;;
      *) falha "ORELHA_BACKUP_MANTER inválido ($ORELHA_BACKUP_MANTER): informe um número inteiro >= 1." ;;
    esac
  fi
}

escrever_units() {
  validar_env_backup
  local dir="$1"
  local node_q proj_wd entry_q backup_q env_rclone_q env_lines
  node_q="$(sd_quote "$NODE")"
  proj_wd="${PROJECT//%/%%}"
  entry_q="$(sd_quote "$PROJECT/server/index.js")"
  backup_q="$(sd_quote "$PROJECT/scripts/backup.js")"
  env_rclone_q="$(sd_quote "ORELHA_RCLONE=$RCLONE")"
  env_lines="Environment=$env_rclone_q"
  if [ -n "${ORELHA_BACKUP_DIR:-}" ]; then
    env_lines+=$'\n'"Environment=$(sd_quote "ORELHA_BACKUP_DIR=$ORELHA_BACKUP_DIR")"
  fi
  if [ -n "${ORELHA_BACKUP_MANTER:-}" ]; then
    env_lines+=$'\n'"Environment=$(sd_quote "ORELHA_BACKUP_MANTER=$ORELHA_BACKUP_MANTER")"
  fi
  cat > "$dir/$UNIT" <<UNIT
[Unit]
Description=Orelha, diário de leitura
After=network-online.target

[Service]
ExecStart=$node_q $entry_q
WorkingDirectory=$proj_wd
Restart=always
RestartSec=10
$HARDENING

[Install]
WantedBy=default.target
UNIT
  cat > "$dir/$BACKUP_UNIT" <<UNIT
[Unit]
Description=Orelha, backup diário do banco

[Service]
Type=oneshot
ExecStart=$node_q $backup_q
$env_lines
WorkingDirectory=$proj_wd
Nice=10
$HARDENING
UNIT
  cat > "$dir/$BACKUP_TIMER" <<UNIT
[Unit]
Description=Orelha, backup diário do banco

[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
UNIT
}

# Volta as units anteriores (ou remove as novas, se não havia nenhuma) e tenta subir o serviço antigo.
desfazer_units() {
  local anterior="$1" nome
  for nome in "$UNIT" "$BACKUP_UNIT" "$BACKUP_TIMER"; do
    if [ -f "$anterior/$nome" ]; then install -m 644 "$anterior/$nome" "$UNIT_DIR/$nome"; else rm -f "$UNIT_DIR/$nome"; fi
  done
  systemctl --user daemon-reload
  if [ -f "$anterior/$UNIT" ]; then systemctl --user restart "$UNIT" || true; else systemctl --user disable --now "$UNIT" 2>/dev/null || true; fi
}

instalar() {
  verificar
  checar_dados
  checar_porta
  mkdir -p "$PROJECT/data" "$UNIT_DIR"
  chmod 700 "$PROJECT/data"
  find "$PROJECT/data" -maxdepth 1 -name 'orelha.sqlite*' -exec chmod 600 {} +

  # Gera e valida as units numa pasta à parte; as atuais só são trocadas depois.
  tmpdir
  mkdir -p "$TMP/novas" "$TMP/anteriores"
  escrever_units "$TMP/novas"
  if command -v systemd-analyze >/dev/null; then
    systemd-analyze --user verify "$TMP/novas/$UNIT" "$TMP/novas/$BACKUP_UNIT" "$TMP/novas/$BACKUP_TIMER" \
      || falha "As units geradas são inválidas; nada foi mudado. Veja $TMP/novas."
  fi
  local nome
  for nome in "$UNIT" "$BACKUP_UNIT" "$BACKUP_TIMER"; do
    if [ -f "$UNIT_DIR/$nome" ]; then cp -p "$UNIT_DIR/$nome" "$TMP/anteriores/$nome"; fi
  done

  # Sem linger, o systemd de usuário para quando você sai e não sobe no boot.
  if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || true)" != "yes" ]; then
    loginctl enable-linger "$USER" \
      || falha "Não consegui ligar o linger. Rode: sudo loginctl enable-linger $USER"
    ok "Linger ligado: o Orelha sobe no boot, mesmo sem login"
  fi

  for nome in "$UNIT" "$BACKUP_UNIT" "$BACKUP_TIMER"; do install -m 644 "$TMP/novas/$nome" "$UNIT_DIR/$nome"; done
  systemctl --user daemon-reload
  if ! { systemctl --user enable "$UNIT" >/dev/null && systemctl --user restart "$UNIT" && saude; }; then
    desfazer_units "$TMP/anteriores"
    falha "O serviço novo não subiu; voltei a configuração anterior. Veja 'scripts/servico-linux.sh logs'."
  fi
  systemctl --user enable --now "$BACKUP_TIMER" >/dev/null
  ok "Backup diário ligado ($BACKUP_TIMER)"
  # Só acrescenta esta porta; a configuração do serve em outras portas fica como está.
  "$TAILSCALE" serve --bg --https="$PUBLIC_PORT" "http://127.0.0.1:$PORT" \
    || falha "O serviço está no ar em http://127.0.0.1:$PORT, mas o tailscale serve falhou. Rode de novo: tailscale serve --bg --https=$PUBLIC_PORT http://127.0.0.1:$PORT"
  ok "Publicado em https://$TAILNET_HOST:$PUBLIC_PORT"
}

# Traz a versão mais nova do branch atual. Testa numa cópia à parte, faz backup, troca e reinicia;
# se a versão nova não subir, volta para a anterior.
atualizar() {
  [ -f "$UNIT_FILE" ] || falha "Serviço não instalado. Rode 'scripts/servico-linux.sh instalar' primeiro."
  [ -z "$(git -C "$PROJECT" status --porcelain --untracked-files=no)" ] \
    || falha "Há alterações não commitadas em $PROJECT. Faça commit ou descarte antes de atualizar."
  git -C "$PROJECT" fetch --quiet
  local antes alvo versao_antes copia
  antes="$(git -C "$PROJECT" rev-parse HEAD)"
  alvo="$(git -C "$PROJECT" rev-parse '@{u}' 2>/dev/null)" || falha "O branch atual não segue nenhum branch remoto."
  if [ "$antes" = "$alvo" ]; then ok "Já está na versão mais nova ($(versao_local))."; return 0; fi
  git -C "$PROJECT" merge-base --is-ancestor "$antes" "$alvo" \
    || falha "O branch local divergiu do remoto; resolva à mão antes de atualizar."

  tmpdir
  git -C "$PROJECT" worktree add --quiet --detach "$TMP/candidata" "$alvo"
  (cd "$TMP/candidata" && "$NODE" --test >/dev/null 2>&1) \
    || falha "Os testes da versão nova (${alvo:0:7}) falharam; nada foi mudado. Rode 'npm test' num clone dela para ver o motivo."
  ok "Testes da versão nova passaram"

  copia="$(ORELHA_BACKUP_REMOTO= "$NODE" "$PROJECT/scripts/backup.js")" || falha "O backup falhou; atualização cancelada, nada foi mudado."
  echo "$copia"
  copia="${copia#*Backup em }"; copia="${copia%% (*}"
  versao_antes="$(versao_local)"
  git -C "$PROJECT" merge --ff-only --quiet "$alvo"
  if ! { systemctl --user restart "$UNIT" && saude; }; then
    aviso "A versão nova não subiu. Voltando para ${antes:0:7}."
    git -C "$PROJECT" reset --hard --quiet "$antes"
    systemctl --user restart "$UNIT" || true
    saude || falha "A versão anterior também não subiu. Veja 'scripts/servico-linux.sh logs'. Backup do banco: $copia"
    falha "Atualização desfeita; o Orelha voltou para $versao_antes. Se a versão nova chegou a mexer no banco, a cópia de antes está em $copia"
  fi
  echo "Versão $versao_antes → $(versao_local). Veja o que mudou em CHANGELOG.md."
}

reiniciar() {
  systemctl --user restart "$UNIT"
  saude || exit 1
}

backup() { "$NODE" "$PROJECT/scripts/backup.js"; }

# Descobre a(s) porta(s) HTTPS publicada(s) para 127.0.0.1:$PORT a partir de `tailscale serve status --json`.
# Retorna 0 imprimindo uma porta por linha, 2 se PUBLIC_PORT estiver em uso por outro serviço,
# ou 3 se não for possível ler/interpretar o status do tailscale serve.
porta_publicada() {
  local json="${1-}"
  if [ "$#" -eq 0 ]; then
    if ! json="$("$TAILSCALE" serve status --json 2>/dev/null)"; then
      return 3
    fi
  fi
  printf '%s' "$json" | "$NODE" "$PROJECT/scripts/servico-lib.js" published-port "$PORT" "$PUBLIC_PORT"
}

remover() {
  systemctl --user disable --now "$UNIT" "$BACKUP_TIMER" 2>/dev/null || true
  rm -f "$UNIT_FILE" "$UNIT_DIR/$BACKUP_UNIT" "$UNIT_DIR/$BACKUP_TIMER"
  systemctl --user daemon-reload
  local publicacao_removida=0
  if [ -n "$TAILSCALE" ]; then
    local portas_serve="" status_porta=0
    portas_serve="$(porta_publicada)" || status_porta=$?
    if [ "$status_porta" -eq 2 ]; then
      aviso "Nenhuma publicação HTTPS do Tailscale aponta para http://127.0.0.1:$PORT, e a porta $PUBLIC_PORT está em uso por outro serviço; o tailscale serve não foi alterado. Confira com: tailscale serve status"
    elif [ "$status_porta" -ne 0 ] || [ -z "$portas_serve" ]; then
      aviso "Não consegui ler o status do tailscale serve para confirmar qual porta pertence ao Orelha; o tailscale serve não foi alterado. Confira com 'tailscale serve status' e, se a porta $PUBLIC_PORT for do Orelha, desligue manualmente com: tailscale serve --https=$PUBLIC_PORT off"
    else
      local porta_serve todas_ok=1
      while IFS= read -r porta_serve; do
        [ -n "$porta_serve" ] || continue
        if "$TAILSCALE" serve --https="$porta_serve" off; then
          ok "Publicação HTTPS na porta $porta_serve removida do Tailscale"
        else
          aviso "Não consegui remover a publicação HTTPS na porta $porta_serve no Tailscale. Desligue manualmente com: tailscale serve --https=$porta_serve off"
          todas_ok=0
        fi
      done <<< "$portas_serve"
      if [ "$todas_ok" -eq 1 ]; then publicacao_removida=1; fi
    fi
  fi
  if [ "$publicacao_removida" -eq 1 ]; then
    echo "Serviço e publicação removidos. Seus dados continuam em $PROJECT/data. O linger continua ligado (sudo loginctl disable-linger $USER desliga)."
  elif [ -n "$TAILSCALE" ]; then
    echo "Serviço local removido, mas a publicação do Tailscale não foi removida. Seus dados continuam em $PROJECT/data. O linger continua ligado (sudo loginctl disable-linger $USER desliga)."
  else
    echo "Serviço local removido. Seus dados continuam em $PROJECT/data. O linger continua ligado (sudo loginctl disable-linger $USER desliga)."
  fi
}

status() {
  systemctl --user --no-pager status "$UNIT" 2>/dev/null | head -n 5 || echo "Serviço não está carregado."
  "$NODE" -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(2000) }).then((r) => r.text()).then(console.log).catch(() => console.log("Sem resposta em " + process.argv[1]))' "http://127.0.0.1:$PORT/api/health"
  systemctl --user list-timers --no-pager "$BACKUP_TIMER" 2>/dev/null | head -n 2 || true
  if [ -n "$TAILSCALE" ]; then "$TAILSCALE" serve status; fi
}

logs() {
  journalctl --user -u "$UNIT" -u "$BACKUP_UNIT" -n 100 -f
}

case "${1:-}" in
  verificar) verificar ;;
  instalar) instalar ;;
  atualizar) atualizar ;;
  reiniciar) reiniciar ;;
  backup) backup ;;
  status) status ;;
  logs) logs ;;
  remover) remover ;;
  *) echo "Uso: $0 verificar | instalar | atualizar | reiniciar | backup | status | logs | remover"; exit 1 ;;
esac
