# Desenvolvimento

```sh
npm run dev      # recarrega a cada mudança (node --watch)
npm test         # testes automatizados (node:test)
```

## Lançar uma versão

1. Mova as entradas de **[Não publicado]** no [CHANGELOG.md](../CHANGELOG.md) para uma nova seção com número e data.
2. Atualize `version` no `package.json` — é a única fonte da versão (o `User-Agent` e o `/api/health` a leem dali).
3. Se a lista de arquivos do app mudou, ajuste `SHELL_FILES` e suba `VERSION` em `public/sw.js`.
4. Faça o commit, crie a tag anotada (`git tag -a v1.2.3 -m v1.2.3`) e envie com `git push --follow-tags` (tags leves, sem `-a`, não acompanham).

## Estrutura do projeto

```text
├── CHANGELOG.md                 # Histórico de versões (Keep a Changelog)
├── config.example.json          # Modelo de configuração de portas e IPs da tailnet
├── server/
│   ├── index.js                 # Ponto de entrada (escuta apenas em 127.0.0.1) e encerramento gracioso
│   ├── version.js               # Versão lida do package.json (User-Agent e /api/health)
│   ├── app.js                   # Roteador HTTP, controle de acesso, upload e cache de capas
│   ├── change-webhook.js        # Aviso opcional a outro serviço depois de cada gravação
│   ├── db.js                    # Esquema SQLite nativo (node:sqlite), migrações versionadas e transações
│   ├── library.js               # Fachada de domínio: estante, progresso, tela inicial e descoberta
│   ├── library/                 # Submódulos de domínio (books, diary, loans, collections, comics, komga, stats, settings, shared)
│   ├── text.js                  # Normalização Unicode-safe de títulos/autores, ISBN-10/13 e chaves OL
│   ├── openlibrary.js           # Busca e normalização de catálogo (Open Library + BrasilAPI + Apple Books)
│   ├── applebooks.js            # Catálogo brasileiro da Apple Books, para o que falta na Open Library
│   ├── apple-covers.js          # Fila das capas da Apple Books (opcional)
│   ├── comics-catalog.js        # Catálogo de quadrinhos (Grand Comics Database, Metron, Comic Vine)
│   ├── comic-guides.js          # Guias de leitura prontos
│   ├── fetch-json.js            # GET de JSON com cache em SQLite e nova tentativa
│   ├── kindle.js                # Importação dos destaques do Kindle
│   ├── series.js                # Descoberta e resolução de séries/coleções (Wikidata + Open Library)
│   ├── recommend.js             # Motor local de recomendações por perfil de leitura
│   ├── quotations.js            # Extração e cache diário de citações do Wikiquote
│   └── importers.js             # Importação (Skoob, Goodreads, StoryGraph, Orelha CSV/JSON) e enriquecimento
├── public/
│   ├── index.html               # Shell da aplicação PWA
│   ├── styles.css               # Sistema visual, temas claro/escuro, livros 3D e estante
│   ├── sw.js                    # Service Worker para cache e uso offline
│   └── app/                     # Interface em Preact + htm (ES Modules nativos, sem bundler)
│       ├── shortcuts.js        # Atalhos de teclado do computador
│       ├── timer.js            # Cronômetro de leitura, guardado em localStorage
│       └── sync.js              # Fila local em IndexedDB e sincronização offline idempotente
├── scripts/
│   ├── seed-demo.js             # Popula dados de demonstração
│   ├── backup.js                # Backup íntegro do SQLite + capas e espelhamento via rclone
│   ├── import-home-catalogue.js # Utilitário de importação de catálogo JSON em lote
│   ├── servico-lib.js           # Validação de allowedDevices e detecção da porta do tailscale serve
│   ├── servico.sh               # Implantação no macOS: LaunchAgent, tailscale serve, atualização
│   └── servico-linux.sh         # Implantação no Linux: systemd de usuário, tailscale serve, atualização
├── docs/                        # Guias, imagens e vídeo do site
├── site/                        # Landing page estática publicada no GitHub Pages
└── test/                        # Testes automatizados com node:test
```
