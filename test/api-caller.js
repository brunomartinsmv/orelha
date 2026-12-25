// Helper compartilhado de requisições HTTP contra /api nos testes.
export function createApiCaller(apiBase) {
  return async function call(method, path, body, headers = {}) {
    const res = await fetch(`${apiBase}${path}`, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* resposta não JSON */ }
    return { status: res.status, json, text, headers: res.headers };
  };
}
