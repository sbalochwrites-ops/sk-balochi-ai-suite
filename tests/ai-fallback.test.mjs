import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createLocalRunner } from '../ai-fallback.mjs';

const model = 'qwen2.5:1.5b';
const ok = (text = 'آداب', name = model) => Response.json({
  done: true, model: name, message: { content: text },
});
const input = { prompt: 'Urdu mein jawab dein.' };
function fixture(handler = () => ok(), env = {}) {
  const calls = [];
  const runner = createLocalRunner({ env, fetchImpl: async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return handler(url, init);
  }});
  return { ...runner, calls };
}
test('default works without Gemini API key and preserves legacy response fields', async () => {
  const f = fixture();
  const r = await f.run(input);
  assert.equal(r.status, 200);
  assert.equal(r.body.success, true);
  assert.equal(r.body.text, 'آداب');
  assert.equal(r.body.provider, 'ollama');
  assert.equal(r.body.fallbackReason, 'gemini_disabled');
  assert.equal(r.body.model, model);
  assert.ok(!Number.isNaN(Date.parse(r.body.generatedAt)));
  assert.equal(f.calls.length, 1);
});
test('existing key and cloud-enable environment cannot cause cloud calls', async () => {
  const f = fixture(undefined, { GEMINI_API_KEY: 'dummy-secret', GEMINI_ENABLED: 'true', OLLAMA_HOST: 'https://example.invalid' });
  await f.run({ ...input, model: 'gemini-4-hydrogen', apiKey: 'attacker', url: 'https://example.invalid', tools: [{}] });
  assert.equal(f.calls[0].url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(f.calls[0].init.redirect, 'error');
  assert.equal(f.calls[0].body.model, model);
  assert.equal(f.calls[0].body.tools, undefined);
  assert.equal(f.calls[0].init.headers.Authorization, undefined);
  assert.ok(!JSON.stringify(f.calls).includes('dummy-secret'));
});
test('system instruction preserved and token budget bounded', async () => {
  const f = fixture();
  await f.run({ ...input, systemInstruction: 'Be concise' });
  assert.deepEqual(f.calls[0].body.messages, [{role:'system', content:'Be concise'},{role:'user',content:input.prompt}]);
  assert.equal(f.calls[0].body.stream, false);
  assert.equal(f.calls[0].body.options.num_predict, 1024);
});
for (const bad of [null, [], {}, {prompt:' '}, {prompt:42}, {prompt:'x'.repeat(8001)}, {...input,systemInstruction:[]}, {...input,systemInstruction:'x'.repeat(2001)}]) {
  test('reject invalid input: ' + JSON.stringify(bad)?.slice(0,45), async () => {
    const f = fixture();
    assert.equal((await f.run(bad)).status, 400);
    assert.equal(f.calls.length, 0);
  });
}
test('allowlisted larger model works and reports actual model', async () => {
  const f = fixture(() => ok('answer', 'qwen2.5:7b'), { OLLAMA_MODEL:'qwen2.5:7b' });
  assert.equal((await f.run(input)).body.model, 'qwen2.5:7b');
});
test('cloud model rejected before network', async () => {
  const f = fixture(undefined, { OLLAMA_MODEL:'some-model:cloud' });
  assert.equal((await f.run(input)).status, 503);
  assert.equal(f.calls.length, 0);
});
for (const [status, expected] of [[404,503],[429,503],[503,503],[401,502],[500,502]]) {
  test('provider HTTP '+status+' is sanitized without retry', async () => {
    const f = fixture(() => new Response('secret-provider-detail', { status }));
    const r = await f.run(input);
    assert.equal(r.status, expected);
    assert.equal(r.body.success, false);
    assert.ok(!JSON.stringify(r).includes('secret-provider-detail'));
    assert.equal(f.calls.length, 1);
  });
}
for (const data of [{}, {done:false,model,message:{content:'partial'}}, {done:true,model,message:{content:' '}},{done:true,model:'wrong',message:{content:'answer'}}]) {
  test('reject invalid output '+JSON.stringify(data), async () => {
    const f = fixture(() => Response.json(data));
    assert.equal((await f.run(input)).status, 502);
  });
}
test('malformed JSON is not a successful response', async () => {
  const f = fixture(() => new Response('{'));
  assert.equal((await f.run(input)).status, 502);
});
test('connection failure is sanitized; no retry', async () => {
  const f = fixture(() => { throw new Error('private detail'); });
  const r = await f.run(input);
  assert.equal(r.status, 503);
  assert.ok(!JSON.stringify(r).includes('private detail'));
  assert.equal(f.calls.length, 1);
});
test('concurrent request rejected, lock released after success', async () => {
  let release;
  const f = fixture(() => new Promise(resolve => { release = resolve; }));
  const first = f.run(input);
  assert.equal((await f.run(input)).status, 429);
  release(ok());
  assert.equal((await first).status, 200);
  const next = f.run(input);
  release(ok());
  assert.equal((await next).status, 200);
});
test('timeout aborts request and releases lock', async () => {
  let calls = 0;
  const runner = createLocalRunner({ env:{}, timeoutMs:10, fetchImpl: async (_, {signal}) => {
    if (++calls > 1) return ok();
    await new Promise((_,reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {once:true});
      setTimeout(() => reject(new Error('test guard')), 100);
    });
  }});
  assert.equal((await runner.run(input)).status, 504);
  assert.equal((await runner.run(input)).status, 200);
});
test('client cancellation handled before and during request', async () => {
  const c = new AbortController();
  const f = fixture((_, {signal}) => new Promise((_,reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true})));
  const r = f.run(input,c.signal); c.abort();
  assert.equal((await r).status,499);
  assert.equal((await f.run(input,c.signal)).status,499);
  assert.equal(f.calls.length,1);
});
test('real HTTP transport to local mock only', async () => {
  const server = createServer(async (req,res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    assert.equal(req.url, '/api/chat');
    assert.equal(JSON.parse(payload).model,model);
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({done:true,model,message:{content:'mock local transport'}}));
  });
  server.listen(11434,'127.0.0.1');
  await once(server,'listening');
  try {
    const runner = createLocalRunner({env:{},timeoutMs:2000});
    assert.equal((await runner.run(input)).body.text,'mock local transport');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('server preserves route and delegates to local runner without Gemini client', async () => {
  const { readFile } = await import('node:fs/promises');
  const code = await readFile(new URL('../server.ts', import.meta.url), 'utf8');
  assert.match(code, /app\.post\('\/api\/gemini\/run-prompt'/);
  assert.match(code, /localRunner\.run\(req\.body, controller\.signal\)/);
  assert.doesNotMatch(code, /GoogleGenAI|generateContent\(/);
  assert.match(code, /geminiEnabled: false/);
});
test('frontend uses legacy route but displays local provider and reported model', async () => {
  const { readFile } = await import('node:fs/promises');
  const code = await readFile(new URL('../src/screens/DatasetStudioScreen.tsx', import.meta.url), 'utf8');
  assert.ok(code.includes("fetch('/api/gemini/run-prompt'"));
  assert.ok(code.includes('Local AI Generated Output'));
  assert.ok(code.includes("setUsedModel(data.model || 'Unknown model')"));
  assert.ok(!code.includes("model: 'gemini-4-hydrogen'"));
});
