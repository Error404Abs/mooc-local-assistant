import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { createService, DEFAULTS, validateQuestion, validateAnswer, askModel, loadConfig } from '../server.mjs';

const TOKEN = 'a'.repeat(48);
const QUESTION = { course: '中国文化传承与科技创新', type: 'multiple', stem: 'Which philosophies influenced TCM?',
  options: [{ id: 'A', text: 'Taoism' }, { id: 'B', text: 'Confucianism' }, { id: 'C', text: 'Buddhism' }, { id: 'D', text: 'Mohism' }] };
const remoteAnswer = (answer = { status: 'answered', optionIds: ['A', 'B', 'C'], reason: '三种思想' }) =>
  new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }] }), { status: 200 });
async function fixture(t, fetchImpl = async () => remoteAnswer(), overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'mooc-tests-'));
  const service = await createService({ dataDir: dir, apiKey: 'test-secret-do-not-print', config: DEFAULTS, token: TOKEN, fetchImpl, ...overrides });
  await new Promise(ok => service.server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${service.server.address().port}`;
  t.after(async () => { service.server.closeAllConnections(); await new Promise(ok => service.server.close(ok)); await rm(dir, { recursive: true, force: true }); });
  return { dir, service, base, async send(path, data, headers = {}) {
    const response = await fetch(base + path, { method: data ? 'POST' : 'GET',
      headers: { 'X-MOOC-Token': TOKEN, ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: data ? JSON.stringify(data) : undefined });
    return { status: response.status, data: await response.json() };
  } };
}
test('validates question and invalid option structures', () => {
  assert.equal(validateQuestion(QUESTION).options.length, 4);
  for (const bad of [null, { ...QUESTION, type: 'fill' }, { ...QUESTION, options: [] },
    { ...QUESTION, options: [{ id: 'A', text: 'same' }, { id: 'B', text: 'same' }] }]) assert.throws(() => validateQuestion(bad));
});
test('answer validation rejects wrong IDs, duplicates, empty and invalid single cardinality', () => {
  for (const ids of [[], ['X'], ['A', 'A']]) assert.throws(() => validateAnswer({ status: 'answered', optionIds: ids, reason: '' }, QUESTION));
  assert.throws(() => validateAnswer({ status: 'answered', optionIds: ['A', 'B'], reason: '' }, { ...QUESTION, type: 'single' }));
  assert.deepEqual(validateAnswer({ status: 'uncertain', optionIds: ['A'], reason: '缺少视频上下文' }, QUESTION).optionIds, []);
});
test('Responses request uses configured model, disabled storage, and correct endpoint', async () => {
  let seen;
  const answer = await askModel(QUESTION, { config: DEFAULTS, apiKey: 'secret', fetchImpl: async (url, request) => {
    seen = { url, request, body: JSON.parse(request.body) }; return remoteAnswer();
  } });
  assert.equal(seen.url, 'https://api-cn.mofluxapi.com/v1/responses');
  assert.equal(seen.body.model, 'gpt-6.1-sol'); assert.equal(seen.body.store, false);
  assert.equal(seen.request.redirect, 'error'); assert.equal(answer.source, 'ai');
});
test('Chat Completions sends standard messages and keeps the course identifier local', async () => {
  const courseId = 'icourse163:learn:sample-123';
  const config = { ...DEFAULTS, apiProtocol: 'chat-completions', apiBaseUrl: 'https://api.example.net/v1/', model: 'test-chat' };
  const answer = await askModel({ ...QUESTION, courseId }, { config, apiKey: 'test-key',
    fetchImpl: async (url, request) => {
      assert.equal(url, 'https://api.example.net/v1/chat/completions');
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.Authorization, 'Bearer test-key');
      const body = JSON.parse(request.body);
      assert.equal(body.model, 'test-chat');
      assert.equal(body.messages[0].role, 'system');
      assert.equal(body.messages[1].role, 'user');
      assert.deepEqual(JSON.parse(body.messages[1].content), QUESTION);
      return Response.json({ choices: [{ finish_reason: 'stop', message: {
        content: '```json\n{"status":"answered","optionIds":["A"],"reason":"模拟答案"}\n```',
      } }] });
    } });
  assert.deepEqual(answer.optionIds, ['A']);
  assert.equal(answer.source, 'ai');
});
test('Chat Completions rejects truncated, refused, or malformed replies', async () => {
  const config = { ...DEFAULTS, apiProtocol: 'chat-completions' };
  const content = '{"status":"answered","optionIds":["A"],"reason":"模拟答案"}';
  const samples = [
    [{ choices: [{ finish_reason: 'length', message: { content } }] }, 'INCOMPLETE_ANSWER'],
    [{ choices: [{ finish_reason: 'stop', message: { refusal: '拒绝', content } }] }, 'INVALID_ANSWER'],
    [{ choices: [{ finish_reason: 'stop', message: { content: 'A' } }] }, 'INVALID_ANSWER'],
    [null, 'INVALID_ANSWER'],
  ];
  for (const [data, code] of samples) {
    await assert.rejects(askModel(QUESTION, { config, apiKey: 'test', fetchImpl: async () => Response.json(data) }), { code });
  }
});
test('health is authenticated and does not expose API key', async t => {
  const f = await fixture(t);
  const ok = await f.send('/health'); assert.equal(ok.status, 200); assert.equal(ok.data.ready, true);
  assert.ok(!JSON.stringify(ok.data).includes('test-secret'));
  assert.equal((await f.send('/health', null, { 'X-MOOC-Token': 'wrong' })).status, 401);
  assert.equal((await f.send('/health', null, { Origin: 'https://malicious.example' })).status, 403);
  const maliciousHostStatus = await new Promise((ok, fail) => {
    const req = httpRequest(f.base + '/health', { headers: { Host: 'malicious.example', 'X-MOOC-Token': TOKEN } }, res => {
      res.resume(); res.once('end', () => ok(res.statusCode));
    }); req.once('error', fail); req.end();
  });
  assert.equal(maliciousHostStatus, 403);
  assert.equal((await f.send('/health', null, { Origin: 'https://www.icourse163.org' })).status, 200);
});
for (const apiProtocol of ['responses', 'chat-completions']) test(`API connection test uses only the fixed sample with ${apiProtocol}`, async t => {
  const config = { ...DEFAULTS, apiProtocol };
  let calls = 0;
  const f = await fixture(t, async (_url, request) => {
    calls++;
    const body = JSON.parse(request.body);
    const question = JSON.parse(apiProtocol === 'responses' ? body.input[1].content[0].text : body.messages[1].content);
    assert.equal(question.course, 'API 连接测试');
    assert.deepEqual(question.options, [{ id: 'A', text: '2' }, { id: 'B', text: '3' }]);
    const answer = { status: 'answered', optionIds: ['A'], reason: '2' };
    return apiProtocol === 'responses' ? remoteAnswer(answer) :
      Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(answer) } }] });
  }, { config });
  assert.equal((await f.send('/test-api', {}, { 'X-MOOC-Token': 'wrong' })).status, 401);
  assert.equal((await f.send('/test-api', { question: QUESTION })).status, 400);
  assert.equal(calls, 0);
  assert.deepEqual((await f.send('/test-api', {})).data, { ok: true, model: config.model, apiProtocol });
  assert.equal(calls, 1);
  await assert.rejects(readFile(join(f.dir, 'answers-cache.json')), { code: 'ENOENT' });
});
test('API connection test reports auth errors and rejects an incorrect sample answer', async t => {
  const denied = await fixture(t, async () => new Response('provider auth error', { status: 401 }));
  const incorrect = await fixture(t, async () => remoteAnswer({ status: 'answered', optionIds: ['B'], reason: '3' }));
  assert.equal((await denied.send('/test-api', {})).data.error.code, 'AUTH_FAILED');
  assert.equal((await incorrect.send('/test-api', {})).data.error.code, 'API_TEST_FAILED');
});
test('AI answer is returned but is not cached until platform feedback', async t => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return remoteAnswer(); });
  assert.equal((await f.send('/solve', { question: QUESTION })).data.source, 'ai');
  await f.send('/solve', { question: QUESTION }); assert.equal(calls, 2);
});
test('cache matches option content when order and letters change, persists confirmed answers', async t => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return remoteAnswer(); });
  assert.equal((await f.send('/feedback', { question: QUESTION, correctOptionIds: ['A', 'B', 'C'] })).data.saved, true);
  const reordered = { ...QUESTION, options: [
    { id: 'A', text: 'Mohism' }, { id: 'B', text: 'Buddhism' }, { id: 'C', text: 'Taoism' }, { id: 'D', text: 'Confucianism' }] };
  const hit = await f.send('/solve', { question: reordered });
  assert.equal(hit.data.source, 'cache'); assert.deepEqual(hit.data.optionIds, ['B', 'C', 'D']); assert.equal(calls, 0);
  const saved = await readFile(join(f.dir, 'answers-cache.json'), 'utf8');
  assert.ok(saved.includes('Taoism')); assert.ok(!saved.includes('test-secret'));
  const changed = { ...reordered, stem: 'A different question?' };
  assert.equal((await f.send('/solve', { question: changed })).data.source, 'ai');
});
test('cache isolates two same-named courses and keeps hits if a named course is renamed', async t => {
  const f = await fixture(t);
  const first = { ...QUESTION, courseId: 'icourse163:learn:alpha-123' };
  const second = { ...QUESTION, courseId: 'icourse163:learn:beta-456' };
  await f.send('/feedback', { question: first, correctOptionIds: ['A'] });
  assert.equal((await f.send('/solve', { question: second })).data.source, 'ai');
  assert.equal((await f.send('/solve', { question: { ...first, course: '新课名' } })).data.source, 'cache');
});
test('old title-keyed answers are reusable only on the explicitly bound original course', async t => {
  const courseId = 'icourse163:learn:original-123';
  const f = await fixture(t, undefined, { config: { ...DEFAULTS, legacyCourseId: courseId } });
  await f.send('/feedback', { question: QUESTION, correctOptionIds: ['A'] });
  assert.equal((await f.send('/solve', { question: QUESTION })).data.source, 'cache');
  assert.equal((await f.send('/solve', { question: { ...QUESTION, courseId } })).data.source, 'cache');
  const anotherCourse = { ...QUESTION, courseId: 'icourse163:learn:other-123' };
  assert.equal((await f.send('/solve', { question: anotherCourse })).data.source, 'ai');
});
for (const [status, code] of [[401, 'AUTH_FAILED'], [403, 'AUTH_FAILED'], [402, 'NO_BALANCE'], [429, 'API_LIMIT'], [503, 'API_FAILED']]) {
  test(`upstream HTTP ${status} becomes safe pause error`, async t => {
    const f = await fixture(t, async () => new Response('private error data', { status }));
    const result = await f.send('/solve', { question: QUESTION });
    assert.equal(result.status, 502); assert.equal(result.data.error.code, code);
    assert.ok(!JSON.stringify(result.data).includes('private error'));
  });
}
test('uncertain answer has no selected options', async t => {
  const f = await fixture(t, async () => remoteAnswer({ status: 'uncertain', optionIds: ['A'], reason: '缺少上下文' }));
  const result = await f.send('/solve', { question: QUESTION });
  assert.equal(result.data.status, 'uncertain'); assert.deepEqual(result.data.optionIds, []);
});
test('malformed/incomplete AI answers fail closed', async () => {
  for (const data of [{ status: 'incomplete', output: [] }, { output: [{ type: 'message', content: [{ type: 'output_text', text: 'probably A' }] }] }]) {
    await assert.rejects(askModel(QUESTION, { config: DEFAULTS, apiKey: 'test', fetchImpl: async () => new Response(JSON.stringify(data)) }));
  }
});
test('request timeout aborts upstream instead of giving an answer', async t => {
  const f = await fixture(t, async (_url, { signal }) => new Promise((_, fail) => {
    signal.addEventListener('abort', () => fail(new Error('aborted')), { once: true });
  }), { config: { ...DEFAULTS, timeoutMs: 20 } });
  const result = await f.send('/solve', { question: QUESTION });
  assert.equal(result.status, 504); assert.equal(result.data.error.code, 'API_TIMEOUT');
});
test('parallel solves cannot cause concurrent paid requests', async t => {
  let release, started, calls = 0;
  const ready = new Promise(ok => { started = ok; });
  const f = await fixture(t, async () => {
    if (++calls === 1) { started(); await new Promise(ok => { release = ok; }); }
    return remoteAnswer();
  });
  const first = f.send('/solve', { question: QUESTION }); await ready;
  try {
    assert.equal((await f.send('/solve', { question: QUESTION })).status, 409);
    assert.equal((await f.send('/test-api', {})).status, 409);
  } finally { release(); }
  assert.equal((await first).status, 200);
  assert.equal(calls, 1);
});
test('invalid request body and content type are rejected', async t => {
  const f = await fixture(t);
  assert.equal((await f.send('/solve', { question: null })).status, 400);
  assert.equal((await f.send('/solve', { question: QUESTION }, { 'Content-Type': 'text/plain' })).status, 415);
  const r = await fetch(f.base + '/solve', { method: 'POST', headers: { 'X-MOOC-Token': TOKEN, 'Content-Type': 'application/json' }, body: 'not json' });
  assert.equal(r.status, 400);
});
test('config validates HTTPS and permits model changes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mooc-config-')); t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal((await loadConfig(dir)).model, DEFAULTS.model);
  await writeFile(join(dir, 'config.json'), JSON.stringify({ apiBaseUrl: 'http://unsafe.example/v1' }));
  await assert.rejects(loadConfig(dir));
  await writeFile(join(dir, 'config.json'), JSON.stringify({ model: 'configured-model' }));
  assert.equal((await loadConfig(dir)).model, 'configured-model');
});
test('config selects the API protocol and key environment variable and rejects invalid values', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mooc-provider-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const settings = { apiBaseUrl: 'https://api.example.net/v1/', apiProtocol: 'chat-completions',
    apiKeyEnv: 'OTHER_AI_KEY', model: ' chat-model ' };
  await writeFile(path, JSON.stringify(settings));
  const cfg = await loadConfig(dir);
  assert.equal(cfg.apiProtocol, 'chat-completions');
  assert.equal(cfg.apiKeyEnv, 'OTHER_AI_KEY');
  assert.equal(cfg.apiBaseUrl, 'https://api.example.net/v1');
  assert.equal(cfg.model, 'chat-model');
  for (const invalid of [{ apiProtocol: 'anthropic' }, { apiProtocol: '__proto__' }, { apiKeyEnv: 'not valid' },
    { apiBaseUrl: 'https://api.example.net/v1/chat/completions' }, { legacyCourseId: 'wrong-id' }]) {
    await writeFile(path, JSON.stringify({ ...settings, ...invalid }));
    await assert.rejects(loadConfig(dir), { code: 'CONFIG_INVALID' });
  }
});
