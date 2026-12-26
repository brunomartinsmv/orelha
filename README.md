# <img src="public/icons/icon.svg" width="32" height="32" alt="" align="top"> Orelha

**Um lugar quieto para os seus livros.** [Veja como funciona no site](https://brunomartinsmv.github.io/orelha/).

O Orelha é um diário de leitura e uma estante virtual que rodam no seu computador, sem rede social, anúncios ou nuvem de terceiros. Os dados ficam num banco SQLite local. No celular, ele funciona como app (PWA) pela sua rede privada [Tailscale](https://tailscale.com), mesmo com o computador desligado.

| Página do livro | No celular |
| :---: | :---: |
| ![Página de Torto Arado no modo escuro](docs/livro.png) | <img src="docs/mobile-estante.png" width="48%" alt="Estante de lombadas no celular"> <img src="docs/mobile-voce.png" width="48%" alt="Perfil e 4 livros favoritos no celular"> |

## O que ele faz

- **Estante:** cada livro vira uma lombada com a espessura das páginas e a cor da capa. Clique para puxá-lo da prateleira.
- **Diário:** notas de meia em meia estrela, resenhas, datas, releituras, trechos e calendário mensal.
- **Leitura atual:** progresso por página, previsão de término, meta anual e cronômetro opcional.
- **Organização:** listas, coleções, formatos que você possui e empréstimos.
- **Números:** gráficos por mês e ano, a pilha de livros lidos em centímetros e uma retrospectiva anual.
- **Quadrinhos (opcional):** guias de leitura por edição e leituras trazidas do [Komga](https://komga.org).
- **Importação e exportação:** Skoob, Goodreads, StoryGraph e destaques do Kindle entram. Tudo sai em CSV ou JSON.
- **Offline:** o que você registra sem conexão entra numa fila e sincroniza depois.

## Comece

Você precisa do **Node.js 24 ou superior**. Não há `npm install` nem etapa de build.

```sh
git clone https://github.com/brunomartinsmv/orelha.git
cd orelha
npm start        # abre em http://localhost:4173
```

Para ver a estante cheia antes de cadastrar seus livros, rode `npm run demo`. O botão **Começar do zero** apaga só os exemplos.

## Use no celular e mantenha sempre ligado

O [guia de instalação](docs/instalacao.md) mostra como abrir o Orelha nos seus aparelhos pela Tailscale e deixá-lo rodando como serviço no macOS ou no Linux, com backup diário. Se ele já está instalado, atualize com:

```sh
scripts/servico.sh atualizar        # macOS
scripts/servico-linux.sh atualizar  # Linux
```

## Privacidade

Notas, resenhas, datas, empréstimos e trechos ficam no seu computador. Para achar livros, capas e séries, o Orelha consulta serviços como a Open Library e a Apple Books. O guia lista [o que cada um recebe](docs/instalacao.md#segurança-backups-e-privacidade).

## Desenvolvimento

`npm run dev` recarrega o servidor a cada mudança e `npm test` roda os testes. A estrutura do código e o passo a passo de uma versão nova estão em [docs/desenvolvimento.md](docs/desenvolvimento.md). As mudanças de cada versão estão no [CHANGELOG](CHANGELOG.md).

## Licença

Código sob a licença [MIT](LICENSE). As fontes e o Preact incluídos mantêm as próprias licenças, listadas em [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
