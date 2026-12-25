# Utilitários compartilhados entre scripts/servico.sh (zsh) e scripts/servico-linux.sh (bash).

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

validar_env_backup() {
  "$NODE" "$PROJECT/scripts/servico-lib.js" validate-backup-env || exit 1
}

# Descobre a(s) porta(s) HTTPS publicada(s) para 127.0.0.1:$PORT a partir de `tailscale serve status --json`.
# Retorna 0 imprimindo uma porta por linha, 2 se PUBLIC_PORT estiver em uso por outro serviço,
# ou 3 se não for possível ler/interpretar o status do tailscale serve.
porta_publicada() {
  local json
  json="$("$TAILSCALE" serve status --json 2>/dev/null)" || return 3
  printf '%s' "$json" | "$NODE" "$PROJECT/scripts/servico-lib.js" published-port "$PORT" "$PUBLIC_PORT"
}

# Remove a(s) publicação(ões) HTTPS do Orelha no Tailscale. Retorna 0 se tudo foi removido, 1 caso contrário.
despublicar_tailscale() {
  local portas_serve="" status_porta=0
  portas_serve="$(porta_publicada)" || status_porta=$?
  if [ "$status_porta" -eq 2 ]; then
    aviso "Nenhuma publicação HTTPS do Tailscale aponta para http://127.0.0.1:$PORT, e a porta $PUBLIC_PORT está em uso por outro serviço; o tailscale serve não foi alterado. Confira com: tailscale serve status"
    return 1
  elif [ "$status_porta" -ne 0 ] || [ -z "$portas_serve" ]; then
    aviso "Não consegui ler o status do tailscale serve para confirmar qual porta pertence ao Orelha; o tailscale serve não foi alterado. Confira com 'tailscale serve status' e, se a porta $PUBLIC_PORT for do Orelha, desligue manualmente com: tailscale serve --https=$PUBLIC_PORT off"
    return 1
  fi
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
  [ "$todas_ok" -eq 1 ]
}
