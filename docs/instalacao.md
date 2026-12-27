# Instalação e acesso

Como abrir o Orelha em outros aparelhos e mantê-lo rodando como serviço. Para só experimentar, basta o [README](../README.md#comece).

## Acesso pela Tailnet

O servidor HTTP escuta **exclusivamente em `127.0.0.1`**. Para abrir o Orelha do celular sem expor nada à internet pública, o projeto usa o `tailscale serve` com HTTPS somado a uma lista explícita de aparelhos autorizados.

O Orelha roda em **um único computador** (o servidor), que guarda o único banco de dados. Os outros aparelhos (celular, tablet, outro notebook) são apenas clientes: acessam o endereço da tailnet no navegador ou como PWA, sem instalar nada. Subir o servidor em duas máquinas criaria dois bancos separados, sem sincronização entre eles.

> **Já tem o Orelha rodando nesse computador?** Não clone de novo: seus dados ficam em `data/` dentro da instalação atual, e um clone novo começa vazio. Entre na pasta existente e rode `scripts/servico-linux.sh atualizar` (ou `scripts/servico.sh atualizar` no macOS). O comando `instalar` recusa continuar quando detecta esse caso.

1. No computador que vai servir, faça um clone fixo (por exemplo `~/orelha` — evite worktrees, pois `data/` fica dentro da pasta) e crie a configuração a partir do modelo:

   ```sh
   cp config.example.json config.json
   ```

2. Edite o `config.json` com o domínio da máquina servidora na tailnet e os IPs Tailscale (IPv4 e/ou IPv6) de cada aparelho autorizado, incluindo outros computadores que vão abrir o Orelha. Você pode consultá-los com `tailscale status --json`:

   ```json
   {
     "port": 4173,
     "publicPort": 8443,
     "tailnetHost": "seu-mac.tailnet-exemplo.ts.net",
     "allowedDevices": {
       "mac": ["100.64.0.10", "fd7a:115c:a1e0::10"],
       "iphone": ["100.64.0.11", "fd7a:115c:a1e0::11"]
     }
   }
   ```

3. Instale o serviço em segundo plano. Os scripts de macOS e Linux oferecem exatamente os mesmos comandos:

   | Comando | O que faz |
   | --- | --- |
   | `verificar` | confere Node 24+, Tailscale, `config.json` e testes, sem alterar nada |
   | `instalar` | verifica, registra o serviço, espera o servidor responder e ativa HTTPS na `publicPort` |
   | `atualizar` | testa a versão nova numa cópia isolada, faz backup, avança o branch e reinicia; se não subir, volta para a anterior |
   | `backup` | copia o banco e as capas enviadas para fora do projeto (o `instalar` já ativa um backup diário) |
   | `reiniciar` | reinicia e confere se o servidor voltou a responder |
   | `status` | mostra estado do processo, versão no ar e configuração do `tailscale serve` |
   | `logs` | acompanha o log do servidor |
   | `remover` | desativa o serviço preservando todos os dados em `data/` |

   **macOS** (LaunchAgent, log em `data/orelha.log`):

   ```sh
   scripts/servico.sh instalar
   ```

   **Linux** (serviço de usuário do systemd, log no `journalctl`):

   ```sh
   sudo tailscale set --operator=$USER   # uma vez: permite configurar o tailscale serve sem sudo
   scripts/servico-linux.sh instalar     # também ativa o linger, para o Orelha subir no boot sem login
   ```

   Num notebook servindo o Orelha, impeça que ele suspenda ao fechar a tampa: em `/etc/systemd/logind.conf`, defina `HandleLidSwitch=ignore` e `HandleLidSwitchExternalPower=ignore`, e depois rode `sudo systemctl restart systemd-logind`.

4. Abra `https://<tailnetHost>:<publicPort>` no Safari do iPhone (ou Chrome no Android) e use **Compartilhar → Adicionar à Tela de Início** para usá-lo como aplicativo nativo.

## Segurança, backups e privacidade

- **Acesso restrito por aparelho:** requisições vindas do `tailscale serve` trazem o IP real do cliente no final de `X-Forwarded-For`; dispositivos fora de `allowedDevices`, `Host` desconhecidos (proteção contra *DNS rebinding*) ou escritas de outras origens recebem `403 Forbidden`.
- **Backups automáticos (e espelho na nuvem, se quiser):** ficam em `~/.local/share/orelha/backups` no Linux e em `~/Library/Application Support/Orelha/backups` no macOS, guardando as últimas 30 cópias. Para personalizar a pasta ou a retenção também no backup diário agendado, defina `ORELHA_BACKUP_DIR` e/ou `ORELHA_BACKUP_MANTER` ao rodar `scripts/servico.sh instalar` ou `scripts/servico-linux.sh instalar` (para mudar depois, rode `instalar` novamente com os novos valores). Para manter uma cópia fora do computador, configure um remoto no [rclone](https://rclone.org) (ex.: Google Drive com `scope = drive.file`) e adicione `"backupRemoto": "gdrive:Orelha/backups"` no `config.json`: cada backup diário espelha a pasta lá.
- **Seus dados ficam com você:** o banco reside em `data/orelha.sqlite` e as capas em `data/covers/` (ambos ignorados pelo Git).
- **Komga (opcional):** no modo quadrinhos, o Orelha só lê do servidor que você informar em Ajustes. A chave de API fica no banco local, fora do backup JSON.
- **Aviso de mudança (opcional):** com `changeWebhook` no `config.json`, o Orelha faz um `POST` para o endereço indicado depois de cada gravação pela API. Gravações em sequência geram um aviso só, e uma falha no destino não afeta o Orelha. O corpo enviado é o que você configurar, sem dados de leitura; leituras trazidas pela sincronização automática do Komga não avisam. Exemplo: `"changeWebhook": { "url": "http://127.0.0.1:9000/aviso", "headers": { "X-Exemplo": "1" }, "body": { "source": "orelha" } }`.
- **Consultas externas mínimas:** metadados e capas vêm da **Open Library** (e da **BrasilAPI** para ISBNs nacionais ausentes lá), sempre cacheados localmente. O texto digitado na busca também vai para a **Apple Books** (`itunes.apple.com`). Se você ligar *Capas da Apple Books* em Ajustes, o título, o autor e o ISBN dos livros sem capa também vão para lá; a opção vem desligada porque a Apple libera as imagens só para divulgar a loja. A descoberta e atualização de coleções/séries consulta apenas títulos, autores e chaves da Open Library no **Wikidata** (`query.wikidata.org`) e na Open Library (também com cache local). A epígrafe da página inicial consulta apenas títulos e nomes de autores no **Wikiquote em português** (cache de 30 dias). No modo quadrinhos, as buscas também podem consultar o **Grand Comics Database** e, se você cadastrar credenciais, o **Metron** ou o **Comic Vine**. Suas notas, resenhas, datas, empréstimos e trechos pessoais nunca saem da sua máquina.
