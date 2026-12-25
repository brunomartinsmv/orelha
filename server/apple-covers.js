// Fila das capas da Apple Books: um livro por vez e chamadas espaçadas, porque o limite da API é baixo.
import { appleCountryOf, appleIdOf, findArtwork } from './applebooks.js';

const SPACING_MS = 4000;
const WAIT_MS = 2500;
const MAX_PENDING = 300;

const pending = new Map();
let tail = Promise.resolve();
let lastStart = 0;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); });

async function pace() {
  const wait = lastStart + SPACING_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastStart = Date.now();
}

function enqueue(key, job) {
  if (pending.has(key)) return pending.get(key);
  const task = tail.then(job).finally(() => pending.delete(key));
  tail = task.catch(() => {});
  pending.set(key, task);
  return task;
}

// true: salva em disco. false: a loja não tem. null: ainda na fila ou sem rede, tentar depois.
// `onMiss` avisa que a loja não tem mesmo quando a resposta sai depois do prazo.
export async function fetchAppleCover(book, size, save, onMiss) {
  const key = `${book.id}-${size}`;
  if (!pending.has(key) && pending.size >= MAX_PENDING) return null;
  const crowded = pending.size >= 2;
  const task = enqueue(key, async () => {
    const url = await findArtwork({
      appleId: appleIdOf(book.id), country: appleCountryOf(book.id), isbn: book.isbn, title: book.title, authors: JSON.parse(book.authors || '[]'),
    }, size, pace);
    const saved = url ? await save(url) : false;
    if (!saved) onMiss();
    return saved;
  }).catch(() => null);
  // Com fila, não segura a conexão: o navegador abre poucas por vez e a tela inteira esperaria.
  return crowded ? null : Promise.race([task, sleep(WAIT_MS).then(() => null)]);
}
