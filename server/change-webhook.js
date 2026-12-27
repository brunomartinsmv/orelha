// Aviso opcional a outro serviço local quando algo muda no Orelha (`changeWebhook` no config.json).
const DEBOUNCE_MS = 300;
const TIMEOUT_MS = 5_000;

export function createChangeNotifier(webhook, fetchImpl = fetch) {
  if (!webhook?.url) return () => {};
  let timer = null;

  async function send() {
    timer = null;
    try {
      const res = await fetchImpl(webhook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...webhook.headers },
        body: JSON.stringify(webhook.body ?? { event: 'changed' }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await res.body?.cancel();
      if (!res.ok) console.error(`changeWebhook: HTTP ${res.status}`);
    } catch (err) {
      console.error('changeWebhook:', err.message);
    }
  }

  // Gravações em sequência (fila offline, por exemplo) viram um aviso só.
  return () => {
    timer ??= setTimeout(send, DEBOUNCE_MS).unref();
  };
}
