import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveContestChannels } from '../dist/codex.js';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { loadInputs } from '../dist/config.js';
import { attachHostBroker, BrokerFrameDecoder, createBrokerRelayInfer, encodeBrokerFrame } from '../dist/executor/broker-fd.js';
import { createReplayModel, replayDigest } from '../dist/replay-model.js';

const model = 'gpt-4.1-2025-04-14';
const messages = [{ role: 'user', content: 'hello' }];
const request = { model, turn: 1, messages, locked_max_output_tokens: 100 };
const signal = new AbortController().signal;
const usage = { input_tokens: 12, output_tokens: 3 };
const relay = (session, api) => createBrokerRelayInfer({ model, api, baseUrl: 'https://mock.invalid/v1',
  apiKey: 'host-only', fetchImpl: session.fetchImpl });
const chat = content => Response.json({ model, choices: [{ message: { content }, finish_reason: 'stop' }], usage });
const sse = events => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
  { headers: { 'content-type': 'text/event-stream' } });

test('canonical digest and repeated prompts replay in order with independent cursors', async () => {
  assert.equal(replayDigest(request), replayDigest({ model, input: [{ content: 'hello', role: 'user' }], tools: [] }));
  assert.notEqual(replayDigest(request), replayDigest({ ...request, tools: [{ type: 'function' }] }));
  let count = 0;
  const recorder = createReplayModel({ record: async (url, init) => {
    assert.equal(init.headers.authorization, 'Bearer host-only');
    assert.equal(JSON.parse(init.body).max_tokens, 100);
    return chat(String(++count));
  } });
  for (const turn of [1, 2]) await relay(recorder)({ ...request, turn }, signal);
  const tape = recorder.snapshot();
  assert.doesNotMatch(JSON.stringify(tape), /hello|host-only/);
  await Promise.all(Array.from({ length: 8 }, async () => {
    const player = createReplayModel({ tape });
    assert.equal((await relay(player)(request, signal)).text, '1');
    assert.equal((await relay(player)({ ...request, turn: 2 }, signal)).text, '2');
    player.assertComplete();
    await assert.rejects(relay(player)(request, signal));
  }));
  assert.equal(count, 2);
});

test('first divergence is sticky; cancellation interrupts delay; invalid tapes rejected', async () => {
  const recorder = createReplayModel({ record: async () => chat('ok') });
  await relay(recorder)(request, signal);
  const tape = recorder.snapshot();
  const short = createReplayModel({ tape });
  assert.throws(() => short.assertComplete());
  await assert.rejects(relay(short)(request, signal));
  const player = createReplayModel({ tape });
  const changed = { ...request, messages: ['private'] };
  await assert.rejects(relay(player)(changed, signal));
  await assert.rejects(relay(player)(request, signal));
  assert.deepEqual(player.firstMismatch, { turn: 1, expected: replayDigest(request), actual: replayDigest(changed) });
  tape.turns[0].delay_ms = 5000;
  const slow = createReplayModel({ tape });
  await assert.rejects(relay(slow)(request, AbortSignal.timeout(10)), /turn 1/);
  assert.throws(() => slow.assertComplete());
  tape.turns[0].delay_ms = -1;
  assert.throws(() => createReplayModel({ tape }));
});

test('streaming protocols preserve tool arguments and cumulative usage across playback', async () => {
  const tool = { id: 'call1', type: 'function', function: { name: 'submit', arguments: '{"answer":7}' } };
  for (const [api, events] of [
    ['responses', [{ type: 'response.completed', response: { status: 'completed', model, usage,
      output: [{ type: 'function_call', call_id: tool.id, ...tool.function }] } }]],
    ['chat-completions', [
      { model, choices: [{ delta: { tool_calls: [{ index: 0, id: tool.id, function: { name: 'submit', arguments: '{"answer":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '7}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage },
    ]],
    ['anthropic-messages', [
      { type: 'message_start', message: { model, usage: { input_tokens: 12, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: tool.id, name: 'submit' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: tool.function.arguments } },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }, { type: 'message_stop' },
    ]],
  ]) {
    const recorder = createReplayModel({ record: async () => sse(events) });
    const result = await relay(recorder, api)({ ...request, stream: true }, signal);
    assert.deepEqual(result.tool_calls, [tool]);
    assert.deepEqual(result.usage, usage);
    const player = createReplayModel({ tape: recorder.snapshot() });
    assert.deepEqual(await relay(player, api)({ ...request, stream: true }, signal), result);
    player.assertComplete();
  }
});

test('HTTP errors, corrupt payloads and truncated streams reject', async () => {
  for (const response of [new Response('private', { status: 500 }), Response.json({}),
    sse([{ choices: [{ delta: { content: 'partial' } }] }]), sse([{ type: 'error' }])]) {
    await assert.rejects(relay({ fetchImpl: async () => response })(request, signal));
  }
});

test('Codex model socket plays broker Responses tape without upstream credentials', async () => {
  const events = [{ type: 'response.completed', response: { status: 'completed', model, usage,
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }] } }];
  const recorder = createReplayModel({ record: async () => sse(events) });
  await relay(recorder, 'responses')({ ...request, stream: true }, signal);
  const player = createReplayModel({ tape: recorder.snapshot() });
  const root = await mkdtemp(join(tmpdir(), 'cr-replay-'));
  const dir = join(root, 'channels');
  const audit = [];
  const close = await serveContestChannels({ dir, signal, key: '', fetchImpl: player.fetchImpl,
    profile: { model, harness: 'codex', api: 'responses', base_url: 'https://mock.invalid/v1' },
    contest: { close() {} }, event: entry => audit.push(entry), fault: reason => audit.push({ reason }), finish() {} });
  try {
    const client = httpRequest({ socketPath: join(dir, 'model.sock'), method: 'POST', path: '/v1/responses' });
    const received = once(client, 'response');
    client.end(JSON.stringify({ model, input: messages, stream: true }));
    const [response] = await received;
    assert.equal(response.statusCode, 200);
    let data = '';
    for await (const chunk of response) data += chunk;
    assert.equal(data, await sse(events).text());
    assert.deepEqual(audit.find(entry => entry.type === 'model_usage').usage, usage);
    player.assertComplete();
  } finally { await close(); await rm(root, { recursive: true }); }
});

test('reflected credentials cannot enter a broker result or saved tape', async () => {
  const recorder = createReplayModel({ record: async () => chat('echo host-only') });
  await assert.rejects(relay(recorder)(request, signal), /Unsafe model response/);
  const recorded = recorder.snapshot().turns[0].chunks.map(chunk => Buffer.from(chunk, 'base64').toString()).join('');
  assert.doesNotMatch(recorded, /host-only/);
});

test('broker-fd-v1 emits one response per turn, accounts usage and voids mismatch', async () => {
  const inputs = await loadInputs('examples/demo/contest.json', 'examples/demo/agent.json');
  const recorder = createReplayModel({ record: async () => chat('answer') });
  await relay(recorder)(request, signal);
  const player = createReplayModel({ tape: recorder.snapshot() });
  const readable = new PassThrough();
  const writable = new PassThrough();
  const broker = attachHostBroker({ readable, writable }, { inputs, signal, runId: 'test', event() {}, infer: relay(player) });
  let seq = 0;
  const send = async (op, params) => {
    await new Promise(resolve => setImmediate(resolve));
    const received = once(writable, 'data', { signal: AbortSignal.timeout(1500) });
    readable.write(encodeBrokerFrame({ v: 1, kind: 'req', seq: ++seq, req_id: `r${seq}`, op, params }));
    const [bytes] = await received;
    const [frame] = new BrokerFrameDecoder().push(bytes);
    assert.equal(frame.message.req_id, `r${seq}`);
    return frame.message;
  };
  try {
    assert.ok((await send('session.init', { agent_name: 'demo', agent_version: '1' })).ok);
    const reply = await send('model.infer', { messages });
    assert.equal(reply.result.text, 'answer');
    assert.equal(reply.result.turn, 1);
    assert.equal(broker.stats().total_input_tokens, 12);
    assert.equal(broker.stats().total_output_tokens, 3);
    assert.equal((await send('model.infer', { messages })).error.code, 'model_request_failed');
    assert.deepEqual(await broker.terminal, { status: 'void', reason: 'model_request_failed' });
  } finally { readable.end(); await broker.close(); }
});
