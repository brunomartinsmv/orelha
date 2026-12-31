# Changelog

Todas as mudanças relevantes deste projeto são registradas neste arquivo.

O formato segue o [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/)
e o projeto adota o [Versionamento Semântico](https://semver.org/lang/pt-BR/).

## [Não publicado]

### Adicionado

- Estrelas interativas e atalho *Editar* direto no preview aberto pelo Diário/Estante (`BookPeek`) e no topo da página do livro/HQ, permitindo dar nota ou editar a leitura concluída sem marcar como releitura.
- Cada arco/edição concluída de um guia de quadrinhos (como *S.H.I.E.L.D.*, *Fantastic Four & FF* ou *Secret Wars*) agora entra nas duas estantes (Livros e Quadrinhos > Estante) com a média das edições avaliadas daquele arco, em vez de colocar edições avulsas nem o guia inteiro como bloco único.
- `changeWebhook` no `config.json` (opcional) avisa outro serviço por `POST` quando algo é gravado no Orelha.
- Páginas anotadas manualmente (e sessões cronometradas) agora aparecem na Lista do Diário agrupadas por livro e dia, com página final, avanço e filtro rápido para ver só leituras concluídas, sem somar nos contadores de livros lidos, meta anual ou estatísticas.
- No Calendário do Diário, tocar em um dia com progresso ou conclusão abre o resumo daquele dia com os livros e a página em que você parou.

### Modificado

- A seção de favoritos em *Você* passa a se chamar *Meus favoritos* e exibe automaticamente as obras com maior nota (incluindo volumes e arcos concluídos de quadrinhos quando o modo quadrinhos estiver ligado), preenchendo a largura da tela em uma linha responsiva (4 no celular, 5 em telas médias e 6 no desktop) sem escolha manual em espaços fixos.
- Edições avulsas de quadrinhos (`issue`) podem receber nota (sincronizada nos dois sentidos entre Diário, página da HQ e Guia) e continuam no Diário, nos Guias e nos Números, sem entrar na Estante de livros nem em Quadrinhos > Estante.
- Na página de uma obra já lida, o botão principal e o botão de status *Lido* passam a abrir a edição da leitura atual (*Avaliar leitura* / *Editar leitura*), mantendo *Registrar releitura* em botão dedicado ao lado e no cabeçalho de *Seu diário*.
- Busca interativa de livros (`/api/search`) deixa de pedir o bloco pesado de edições na consulta geral da Open Library e usa prazo total curto entre tentativas (inclusive para ISBN e buscas de quadrinhos na Open Library), mantendo o modo completo e o prazo por tentativa no enriquecimento em segundo plano.
- `GET /api/export.csv` agora sai comprimido em gzip quando o cliente aceita e o arquivo passa de 1 KB.
- Service Worker atualizado para `orelha-v33`.

### Corrigido

- `POST /api/books`, `PATCH /api/books/:id`, consultas/cadastros de séries de quadrinhos, importações (`/api/import`) e fontes externas passam a recusar ou descartar anos acima de 5 anos no futuro (como `99999`).
- Concluir um livro, iniciar releitura e anotar avanço de página no mesmo segundo (inclusive ao drenar a fila offline) não oculta mais o primeiro progresso: `logs` e `progress` agora gravam timestamps UTC em milissegundos em ordem monotônica por livro, preservando os milissegundos na exportação e restauração do backup JSON.

## [1.6.0] - 2026-12-27

### Adicionado

- Livros e quadrinhos cadastrados à mão podem ser apagados em *Ajustar livro* ou por `DELETE /api/books/:id`, junto com diário, trechos e demais registros. Obras vindas de catálogo continuam apenas saindo da estante.

### Modificado

- Arquivos de texto do app e respostas JSON a partir de 1 KB saem em gzip, e os estáticos ganham `ETag` para responder 304 quando não mudaram.
- O Descobrir abre com a última cópia guardada, vencida há até 7 dias, e a atualiza em segundo plano em vez de esperar a Open Library.
- HQs vinculadas a guias/sagas agora exibem o nome da saga no Diário no lugar da editora, mantendo o clique abrindo a página da HQ.
- A sincronização do Komga agora salva também as edições de guias na Estante de HQs com capa, número de páginas e posse (`PDF` ou `CBZ/CBR`), completando edições já marcadas sem sobrescrever capas nem desfazer edições manuais.
- O total de páginas em Você, em Números da leitura e na projeção offline passa a somar todas as HQs lidas (inclusive edições avulsas) quando o modo quadrinhos está ativo, mantendo "livros lidos" e a meta restritos a volumes fechados e guias concluídos.
- Vídeo novo no site, de 30 segundos, que acompanha um livro da busca aos números do ano.
- README reduzido ao essencial. A instalação como serviço, a segurança e os backups passam para `docs/instalacao.md`; a estrutura do código e o lançamento de versões, para `docs/desenvolvimento.md`.
- Service Worker atualizado para `orelha-v28`.

### Corrigido

- `PATCH /api/books/:id` responde 400 a campos que não edita (como `status`, `current_page` e `rating`) em vez de ignorá-los com 200.
- Desmarcar uma edição avulsa no guia ou apagar seu registro do Diário mantém guia e histórico sincronizados sem recriar entradas duplicadas; a ficha da edição no guia agora mostra páginas e posse da HQ vinculada, e a página da HQ exibe o atalho "sem páginas" quando o campo estiver vazio.
- `npm run demo` não encerra mais no meio quando a Open Library pede para esperar (respostas 429 e 503).

## [1.5.0] - 2026-12-26

### Adicionado

- Modo quadrinhos opcional em Ajustes (`comic_mode`, desligado por padrão) com aba dedicada `/quadrinhos` (Guias e sagas, Estante de HQs e Números), atalho `g q`, glossário para iniciantes e isolamento da estante de livros e dos trechos da tela inicial; enquanto o modo estiver ligado, o Diário inclui e conta quadrinhos e guias lidos, e "livros lidos", meta anual e Números da leitura passam a somar encadernados/capa dura/omnibus/graphic novels/mangás concluídos e guias/sagas totalmente finalizadas (deixando edições avulsas só nos números de quadrinhos).
- Guias de leitura por arco e edição (incluindo os presets da Saga Guerras Secretas de Jonathan Hickman, Doutor Destino e X-Men), prévia completa das edições antes de iniciar (`GET /api/comics/presets/:slug`), ficha clicável de cada edição com capa em cache local, créditos, sinopse e avaliação (`GET /api/comics/issue`, `POST /api/comics/from-issue`), importação via texto ou arquivos `.cbl`, marcação rápida de próxima edição e marcação de arco em lote.
- Busca dedicada de quadrinhos com alternância `Livros | Quadrinhos`, detecção automática de buscas com `#número` a partir de qualquer tela, mapeamento de títulos em português (como `guerras secretas #2` -> `Secret Wars #2`), encadernados da Apple Books (BR/US) e Open Library, busca sob demanda de séries no Grand Comics Database (API pública CC-BY-SA, sem chave) e suporte opcional a credenciais locais do Metron ou Comic Vine em Ajustes para capas exatas de cada edição avulsa.
- Metadados de quadrinhos (`comic_format`, editora, série, edição/faixa, progresso por edição, `collects`, créditos separados de roteiro/arte/cores, personagens, universo/selo), formatos de posse `cbz` e `subscription`, conversão entre Livro e Quadrinho na edição e exportação/restauração completa em JSON e CSV (`Tipo de obra`).
- Sincronização opcional com um servidor [Komga](https://komga.org) no modo quadrinhos (Ajustes, *Leituras do Komga*): segundos depois do aviso de leitura enviado pelo Komga (com conferência ao conectar e a cada hora), ou por *Sincronizar agora* (`POST /api/comics/komga/sync`), edições concluídas são marcadas nos guias por série, ano e número, aceitando nomes em português, e as que não estão em guia nenhum entram como edição avulsa na estante de HQs e no Diário. O Orelha só lê do Komga, não refaz o que for desmarcado aqui e lista o que não conseguiu identificar. A chave de API fica no banco local, fora do backup JSON.

### Modificado

- O banco passa para a versão 5 do esquema, com colunas de quadrinhos em `books` e as tabelas `reading_guides`, `reading_guide_items` e `komga_reads` (leituras do Komga já aplicadas). A migração é automática e preserva todos os livros existentes.
- Projeção otimista da fila offline (`public/app/sync.js`) mantém edições avulsas isoladas de `livros lidos`, páginas e meta em `/profile` e `/home`, enquanto volumes encadernados/omnibus/graphic novels/mangás concluídos atualizam `livros lidos`, meta e Diário; HQs continuam fora de `/shelf` e coleções de livros.
- Service Worker atualizado para `orelha-v25`.

### Corrigido

- Entidades HTML numéricas/hexadecimais (como `&#xa0;`) vindas da Apple Books passam a ser decodificadas em `stripHtml`, evitando texto corrompido na sinopse e em `Reúne:` (`extractCollects`).
- Busca na Open Library com siglas pontuadas (como `s.h.i.e.l.d.`) deixa de retornar clássicos em português sem relação com a consulta, preservando consultas normais em português por radical (como `conto` -> `Contos fluminenses`).

## [1.4.1] - 2026-12-24

### Modificado

- O banco passa para a versão 3 do esquema, com coluna anulável `created_at` em `progress` (exportada e restaurada no backup JSON). A migração é automática e a 1.4.0 continua abrindo o banco migrado.
- Acesso à Retrospectiva anual movido para Ajustes; landing page otimizada para celular e workflow do GitHub Pages separado entre build e deploy.
- `scripts/servico.sh` e `scripts/servico-linux.sh`: `instalar` passa a validar e repassar `ORELHA_BACKUP_DIR` e `ORELHA_BACKUP_MANTER`, quando definidos, ao agendamento de backup diário.
- Service Worker atualizado para `orelha-v19`.

### Corrigido

- Progresso registrado em releitura iniciada no mesmo dia da conclusão volta a aparecer no histórico, na previsão e na projeção offline sem vazar anotações da leitura anterior.
- `GET /api/books/:id` devolve `confirmed_op_id` nas linhas de progresso gravadas via fila, evitando duplicata visual quando a resposta do `POST /progress` se perde.
- Previsão de leitura inclui `valid_until` para expirar em respostas offline em cache após 14 dias e evita arredondar 1 dia para cima por divisão em ponto flutuante antes de `Math.ceil`.
- Restauração de backup JSON soma `progress_added` na resposta e exibe a contagem de progressos importados no aviso da tela de Ajustes.
- Exclusão offline de registro do diário atualiza nota e última data de conclusão usando os demais registros do livro; editar um registro já apagado em outro aparelho devolve `code: 'log_deleted'` e orienta o descarte explícito na fila sem apagar a edição em silêncio.
- `patchConfirmed` não promove mais entradas antigas de cache quando não houve mudança real em coleções ou diário, e editar/limpar a data do último registro de um ano poda o ano vazio de `diary.years`.
- Restauração JSON deduplica empréstimos editados ou devolvidos por `created_at` (com fallback para `borrower` + `lent_on` em backups sem horário), e desfazer devolução na folha de empréstimo salva também os campos editados.
- `OwnedPicker` marca `aria-disabled` no formato físico bloqueado por empréstimo mantendo o clique informativo, e `revalidateCachePaths` atualiza o cache em memória mesmo sem Cache Storage ou cache `-data`.
- `scripts/servico.sh` e `scripts/servico-linux.sh`: `verificar` valida os IPs de `allowedDevices` com `net.isIP` (citando aparelho e valor inválido), `remover` detecta e desliga as portas HTTPS exclusivas do Orelha via `tailscale serve status --json` sem tocar portas alheias nem cair em fallback quando o status falha ou é inválido, e `scripts/servico-linux.sh` grava `WorkingDirectory=` sem aspas para passar em `systemd-analyze verify`.
- Etiquetas técnicas da Open Library (como `nyt:*`, `Accessible book` e `Protected DAISY`) deixam de aparecer em "Outros assuntos" e na lista de etiquetas do livro, sendo preservadas ao editar gêneros e assuntos via `PATCH /api/books/:id`.
- Interação de puxar lombada em 3D na landing page.

## [1.4.0] - 2026-12-23

### Adicionado

- Edição de trechos (`PATCH /api/quotes/:id`) na página do livro e em Trechos, com suporte na fila offline, idempotência por `op_id` e detecção de conflito (`409`).
- Busca em Trechos por texto, livro ou autor, sem distinguir acentos, e exclusão direto da lista.
- Opção em Ajustes para mostrar na tela inicial um trecho por dia do próprio caderno, no lugar do Wikiquote.
- Atalhos de teclado no computador: `/` e `Ctrl+K`/`⌘K` para buscar, `g` seguido de uma letra para navegar e `?` para ver a lista. Os de uma tecla só podem ser desligados.
- Edição de nome, descrição e numeração de uma lista já criada.
- Título de cada tela na aba do navegador e no histórico.
- Busca por título e autor complementada pelo catálogo brasileiro da Apple Books, sem chave, para livros nacionais que a Open Library não tem.
- Opção em Ajustes, desligada por padrão, para buscar na Apple Books as capas que faltam. As imagens ficam guardadas em `data/covers/`.
- Importação dos destaques do Kindle (`My Clippings.txt`, em português e inglês), que liga cada um ao livro da estante ou cria o que falta. Reenviar o arquivo não repete trechos, nem os editados ou apagados.
- Cronômetro de leitura opcional, desligado por padrão, na tela inicial e na página do livro. Grava página e duração juntas, funciona offline e mostra tempo total e páginas por hora no livro e em Números.
- Licença MIT para o código e `THIRD_PARTY_LICENSES.md` com as licenças das fontes e do bundle do Preact.
- Testes automáticos no GitHub Actions a cada PR e push no `main`.

### Modificado

- O banco passa para a versão 2 do esquema, com colunas novas em `progress` e `quotes`. A migração é automática e a 1.3.0 continua abrindo o banco migrado.
- A busca por ISBN usa a BrasilAPI para completar páginas ausentes na Open Library.

### Corrigido

- O backup JSON passa a incluir nome, meta, ritmo de leitura e origem do trecho inicial. A restauração só preenche o que ainda não foi definido no banco de destino.
- O botão de voltar leva à tela de cima quando o app foi aberto por um link direto, em vez de não fazer nada ou sair do Orelha.
- Falha intermitente dos testes quando a porta sorteada já estava em uso.

## [1.3.0] - 2026-12-19

### Adicionado

- Controle de empréstimos de exemplares físicos (`loans`), com registro de destinatário, data e observação na página do livro, devolução em um toque com histórico recolhido, bloqueio de remoção da posse física enquanto emprestado, aba e filtros de Emprestados com indicadores nas lombadas, capas e BookPeek, além de exportação/restauração JSON e CSV (com proteção contra fórmulas).
- Suporte offline na fila de sincronização em IndexedDB para criar, editar e apagar registros do diário (`POST /api/books/:id/logs`, `PATCH /api/logs/:id`, `DELETE /api/logs/:id`) e apagar trechos (`DELETE /api/quotes/:id`), com idempotência por `op_id`, detecção de conflito (`409`) na edição de registros e projeção otimista em Home, livro, Estante, Diário, calendário, Coleções, Trechos e Perfil.

### Modificado

- Núcleo backend modularizado em `server/library/*` e utilitário compartilhado `server/text.js`, com migrações versionadas por `PRAGMA user_version`, índices adicionais no SQLite (`quotes`, `list_items`, `shelf`, `sync_ops`, `api_cache`), `PRAGMA busy_timeout`, `BEGIN IMMEDIATE`, eliminação de queries N+1 e encerramento gracioso em `SIGTERM`/`SIGINT`.
- Service Worker atualizado para `orelha-v15` com app shell cache-first atômico, alinhamento completo de ícones e manifest no pré-cache, timeout em `/covers/` e eviction LRU nos caches de dados e capas.
- `README.md` atualizado com o uso do Wikidata na seção de privacidade, nova estrutura de módulos e recursos recentes.

### Corrigido

- Detecção imediata do estado offline na interface (leitura inicial de `navigator.onLine`, evento `offline` do navegador e revalidação ao retornar ao app visível) e rebaixamento do cache em memória em abas secundárias após sincronizações em outra aba.
- Normalização Unicode-safe para títulos e autores não-latinos em recomendações, busca e citações; validação rigorosa em `PATCH /api/logs/:id` parcial, `createLog`, `createManualBook`, `asInt`, `PUT /api/settings`, `expected.owned_formats` e `ol_key`; proteção CSRF (`Sec-Fetch-Site`, protocolo de `Origin`, `Content-Type: application/json`), resposta `413` intacta em `readBody`, métodos/limites/tratamento de erro em `serveCover` e escrita atômica com limpeza de capas `up-*` órfãs.
- Importadores e integrações externas: correção de releituras/intervalos ISO no StoryGraph, deduplicação ISBN-10/ISBN-13, `parseCsv` com `\r` solto, validação de título/autor e aproveitamento da BrasilAPI em `enrichImported`, proteção contra `unhandledRejection`, escape de `:` no Solr, coalescing e retry em 429/503 na Open Library, eliminação de full table scans em `series.js`, regras de gênero e exclusão de abandonados em `recommend.js`, e paginação/prazo curto no Wikiquote.
- Sincronização offline e PWA: tratamento de `onclose`/`onblocked` e fallback para memória no IndexedDB sem travar o primeiro render, isolamento de bloqueios na fila por livro (`runnableCount`), recuperação de trava corrompida entre abas, `ErrorBoundary` e `decodeURIComponent` seguro.
- Interface, acessibilidade e scripts: correção do crash em lombadas iniciadas por `:` e do recálculo excessivo de fontes ao filtrar a estante; campo de data estável no `LogSheet` e `LoanSheet`; contraste WCAG AA no tema claro (compatível com Safari/iOS 16.2+); foco/teclado em `BookPeek`, `Sheet`, spoilers e landing page; botão "Adicionar à mão" sempre visível na busca; correções de layout em 360 px e desktop; proteção contra sobrescrita de dados pessoais em `seed-demo.js` e `import-home-catalogue.js`; e endurecimento de `backup.js`, `servico.sh` e `servico-linux.sh`.

## [1.2.0] - 2026-12-10

### Adicionado

- Posse por formato na estante (`Físico`, `E-book`, `PDF`, `Áudio`, com múltipla escolha e "Ainda não tenho" quando nenhum estiver marcado), migração automática dos livros da lista "Em casa" para posse física, filtros por posse em Estante (com suporte na fila offline e backup/importação CSV e JSON).
- Coleções/séries de livros com descoberta automática via Wikidata e Open Library (com cache em SQLite), painel ao adicionar livro para escolher entre "Só este livro" ou "Livro + coleção" preservando livros já lidos ou em leitura, aba própria de Coleções dentro de Quero ler, visão detalhada em `/colecoes/:id` com edição manual, reordenação e verificação de novos volumes.
- Previsão de leitura na fila de Quero ler (e nas coleções), com ritmo manual configurável (minutos por página e minutos por dia, padrão 2 min/pág. e 30 min/dia), recálculo dinâmico com os filtros de posse, ordenação por Mais curtos, Ano de lançamento e Tema, e alerta com preenchimento rápido para livros sem número de páginas cadastrado.
- Calendário mensal no Diário, com capas de livros terminados e marcações nos dias com progresso registrado.
- Histórico da leitura atual na página do livro e previsão de término na Home e no livro. O ritmo usa os registros dos 14 dias anteriores à última anotação. Quando há só um dia anotado nesse intervalo, aceita uma referência de até 28 dias. A previsão some após 14 dias sem novos registros.

### Modificado

- Landing page redesenhada e vídeo de demonstração regravado em modo escuro, com cache-busting automático no deploy do GitHub Pages.

## [1.1.0] - 2026-11-22

### Adicionado

- Este changelog.
- `scripts/servico.sh verificar`: confere Node 24+, Tailscale conectado, `config.json` preenchido e testes passando, sem mudar nada.
- `scripts/servico.sh atualizar`: puxa o branch atual (`git pull --ff-only`), roda as verificações e reinicia o serviço; recusa seguir com alterações não commitadas.
- `scripts/servico.sh reiniciar` e `scripts/servico.sh logs`.
- `scripts/servico-linux.sh`, com os mesmos comandos, para servir pelo Linux com um serviço de usuário do systemd: liga o linger para subir no boot sem login e exige que o usuário seja operador do Tailscale.
- `/api/health` passa a informar a versão e o pid em execução.
- `scripts/backup.js` e o comando `backup` dos dois scripts: copiam o banco (pela API de backup do SQLite, com o servidor rodando) e as capas enviadas para fora da pasta do projeto, conferem a integridade da cópia e guardam as últimas 30, um backup por vez na mesma pasta. Com `backupRemoto` no `config.json`, espelham a pasta num remoto do rclone, como o Google Drive, e recusam o envio se a pasta local tiver menos da metade dos backups do remoto; o backup agendado recebe o caminho completo do rclone, porque o launchd e o systemd não carregam o PATH do shell. `instalar` liga um backup diário (timer do systemd no Linux, LaunchAgent às 4h no macOS).
- Edição de ISBN, sinopse e gêneros/assuntos no formulário "Ajustar livro" e no cadastro manual (`GET /api/genres`, `PATCH /api/books/:id`, `POST /api/books`), preservando alterações manuais contra sobrescrita pela Open Library.
- Importação de CSVs exportados do Skoob (formato Goodreads com `Bookshelves` ou colunas em português, datas `DD/MM/YYYY`, notas com vírgula e separador `;`), reimportação do CSV exportado pelo Orelha e restauração idempotente de backups JSON (`/api/export.json`) pela tela de Ajustes.
- Números da leitura expandidos (`GET /api/stats` e `/numeros`): alternância Livros/Páginas na linha do tempo com eixo Y, distribuição por gênero literário e por formato (`papel`, `e-book`, `áudio`), títulos por década ao interagir, contagem de releituras e histórico datado de abandonos (`drops`), notas de favoritos calculadas pela maior nota no período selecionado e modo **Retrospectiva** ("Seu ano em livros") para anos específicos.
- Fila local em IndexedDB no PWA (`public/app/sync.js`) para atualizar página atual, guardar trechos e alterar status na estante offline ou quando o servidor está indisponível, com atualização otimista na interface, sincronização automática em ordem e idempotente (`op_id` na tabela `sync_ops`), detecção de conflitos entre aparelhos (`409`) e folha para revisar, forçar ou descartar pendências.
- Vídeo de demonstração em 1440p @ 60 fps (`docs/demo.mp4` e `docs/demo.webp`), `README.md` reescrito e landing page estática para o GitHub Pages (`site/` e `.github/workflows/pages.yml`).

### Modificado

- `scripts/servico.sh instalar` roda as verificações antes de instalar, valida o plist gerado e só publica no `tailscale serve` depois que o servidor responde com a versão do disco.
- O script encontra a CLI do Tailscale dentro do app da Mac App Store quando ela não está no `PATH`.
- A instalação a partir de um worktree do Git é bloqueada, pois `data/` sumiria junto com o worktree (`ORELHA_PERMITIR_WORKTREE=1` libera).
- O LaunchAgent espera 10 s entre reinícios após falha e roda com prioridade de segundo plano.
- `atualizar` testa a versão nova num worktree temporário antes de mexer no checkout em uso, faz backup do banco e, se a versão nova não subir, volta para a anterior.
- `instalar` gera e valida a unit ou o plist numa pasta à parte antes de trocar os atuais, e volta os anteriores se o serviço novo não subir. Caminhos com `&`, `<` ou `>` não quebram mais o plist.
- O teste de saúde confere pelo pid que quem responde é o processo do serviço. `instalar` recusa seguir se outro processo ocupa a porta, ou se o serviço atual roda de outra pasta que tem o banco e este clone não tem (`ORELHA_BANCO_NOVO=1` libera).
- O serviço roda com `UMask=0077` e, no Linux, com `NoNewPrivileges`, filtro de chamadas de sistema e famílias de socket restritas. `instalar` deixa `data/` em `700` e o banco em `600`.
- A versão do app vem só do `package.json`; o `User-Agent` enviado à Open Library, à BrasilAPI e ao Wikiquote acompanha.

## [1.0.0] - 2026-11-18

### Adicionado

- Estante de lombadas proporcionais ao número de páginas, com cor extraída da capa, tipografia por gênero e abertura do livro em 3D.
- Diário de leitura com notas de ½ a 5 estrelas, datas de início e término, formato (papel, e-book, áudio), releituras e resenhas com spoilers ocultáveis.
- Progresso por página, meta anual e fila de *Quero ler* na tela inicial.
- 4 livros favoritos, listas comuns e ranqueadas e caderno de trechos com número de página.
- Números da leitura por ano ou de todo o histórico, incluindo **A pilha**.
- Recomendações locais por perfil de leitura via Open Library, com BrasilAPI para ISBNs brasileiros.
- Epígrafe diária do Wikiquote em português, com cache de 30 dias.
- Importação idempotente de CSV do Goodreads e do StoryGraph e exportação em CSV ou JSON.
- PWA instalável com tema claro/escuro e leitura offline pelo Service Worker.
- Acesso pela tailnet com `tailscale serve`, lista de aparelhos permitidos e proteção contra DNS rebinding.
- Serviço em segundo plano no macOS via LaunchAgent (`scripts/servico.sh`).

[Não publicado]: https://github.com/brunomartinsmv/orelha/compare/v1.6.0...HEAD
[1.6.0]: https://github.com/brunomartinsmv/orelha/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/brunomartinsmv/orelha/compare/v1.4.1...v1.5.0
[1.4.1]: https://github.com/brunomartinsmv/orelha/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/brunomartinsmv/orelha/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/brunomartinsmv/orelha/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/brunomartinsmv/orelha/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/brunomartinsmv/orelha/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/brunomartinsmv/orelha/releases/tag/v1.0.0
