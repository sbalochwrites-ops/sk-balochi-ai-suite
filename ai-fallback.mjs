// Local-only provider. Never read the Gemini key or make a cloud request.
const endpoint = 'http://127.0.0.1:11434/api/chat';
const allowedModels = new Set(['qwen2.5:1.5b', 'qwen2.5:7b']);
const defaultModel = 'qwen2.5:1.5b';
const failure = (status, error) => ({ status, body: { success: false, error } });

export function createLocalRunner({
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = 90_000,
} = {}) {
  const model = env.OLLAMA_MODEL || defaultModel;
  const configured = allowedModels.has(model);
  let busy = false;

  async function run(body, clientSignal) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        typeof body.prompt !== 'string' || !body.prompt.trim() ||
        body.prompt.length > 8000 ||
        (body.systemInstruction !== undefined &&
          (typeof body.systemInstruction !== 'string' || body.systemInstruction.length > 2000))) {
      return failure(400, 'Provide a nonempty prompt (max 8000 characters) and optional system instruction (max 2000).');
    }
    if (!configured) return failure(503, 'Local model configuration is invalid.');
    if (clientSignal?.aborted) return failure(499, 'Request cancelled.');
    if (busy) return failure(429, 'Local AI is busy. Try again after the current request finishes.');

    busy = true;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = clientSignal ? AbortSignal.any([timeout, clientSignal]) : timeout;
      const messages = [];
      if (body.systemInstruction?.trim()) messages.push({ role: 'system', content: body.systemInstruction });
      messages.push({ role: 'user', content: body.prompt });
      // Client-supplied model, URL, tools, API keys and thinking controls are ignored.
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirect: 'error',
        signal,
        body: JSON.stringify({
          model, messages, stream: false,
          options: { num_ctx: 8192, num_predict: 1024 },
          keep_alive: '5m',
        }),
      });
      if (response.status === 404) return failure(503, 'Local model missing. Install the configured Ollama model.');
      if (response.status === 429 || response.status === 503) return failure(503, 'Local AI temporarily unavailable. Try again later.');
      if (!response.ok) return failure(502, 'Local AI request failed.');
      let data;
      try {
        data = await response.json();
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        return failure(502, 'Local AI returned invalid JSON.');
      }
      if (data?.done !== true || data?.model !== model ||
          typeof data?.message?.content !== 'string' || !data.message.content.trim()) {
        return failure(502, 'Local AI returned an incomplete or invalid response.');
      }
      return { status: 200, body: {
        success: true, text: data.message.content, model,
        provider: 'ollama', fallbackReason: 'gemini_disabled',
        generatedAt: new Date().toISOString(),
      }};
    } catch (error) {
      if (clientSignal?.aborted) return failure(499, 'Request cancelled.');
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return failure(504, 'Local AI timed out.');
      return failure(503, 'Local AI unavailable. Start Ollama on this computer and try again.');
    } finally {
      busy = false;
    }
  }

  return { run, model, configured };
}
