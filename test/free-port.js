// Porta livre abaixo da faixa efêmera do Linux (32768+), onde conexões de saída de outros
// testes em paralelo podem ocupar uma porta sorteada e derrubar o servidor com EADDRINUSE.
import { createServer } from 'node:net';

const isFree = (port) => new Promise((resolve) => {
  const probe = createServer();
  probe.once('error', () => resolve(false));
  probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
});

export async function freePort() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const port = 10000 + Math.floor(Math.random() * 20000);
    if (await isFree(port)) return port;
  }
  throw new Error('Nenhuma porta livre para o teste.');
}
