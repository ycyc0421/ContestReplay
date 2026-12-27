import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkModelRequest, checkResponsesCompactRequest, serveContestChannels } from '../dist/codex.js';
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
      { choices: [], prompt_filter_results: [] },
      { model, choices: [{ delta: { tool_calls: [{ index: 0, id: tool.id, function: { name: 'submit', arguments: '{"answer":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: tool.id, function: { name: 'submit', arguments: '7}' } }] }, finish_reason: 'tool_calls' }] },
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

async function withBroker(infer, check) {
  const inputs = await loadInputs('examples/demo/contest.json', 'examples/demo/agent.json');
  const readable = new PassThrough();
  const writable = new PassThrough();
  const broker = attachHostBroker({ readable, writable }, { inputs, signal, runId: 'test', event() {}, infer });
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
    await check(send, broker);
  } finally { readable.end(); await broker.close(); }
}

test('broker-fd-v1 emits one response per turn, accounts usage and voids mismatch', async () => {
  const prompts = { system: [{ type: 'text', text: 'rules' }], instructions: 'solve' };
  const recorder = createReplayModel({ record: async () => chat('answer') });
  await relay(recorder)({ ...request, ...prompts }, signal);
  const player = createReplayModel({ tape: recorder.snapshot() });
  await withBroker(relay(player), async (send, broker) => {
    const reply = await send('model.infer', { messages, ...prompts });
    assert.equal(reply.result.text, 'answer');
    assert.equal(reply.result.turn, 1);
    assert.equal(broker.stats().total_input_tokens, 12);
    assert.equal(broker.stats().total_output_tokens, 3);
    assert.equal((await send('model.infer', { messages })).error.code, 'model_request_failed');
    assert.deepEqual(await broker.terminal, { status: 'void', reason: 'model_request_failed' });
  });
});

const post = { method: 'POST', body: JSON.stringify({ model, messages, stream: true }) };
const endpoint = 'https://mock.invalid/chat/completions';

test('last playback chunk commits before immediate abort and cancel', async () => {
  const chunk = Buffer.from(await sse([{ type: 'response.completed', response: { status: 'completed' } }]).text()).toString('base64');
  const turn = { digest: replayDigest(request), route: '/responses', stream: true,
    chunks: [chunk], delay_ms: 0, content_type: 'text/event-stream' };
  const player = createReplayModel({ tape: { version: 1, turns: [turn, turn] } });
  for (let i = 0; i < 2; i++) {
    const ac = new AbortController();
    const reader = (await player.fetchImpl('https://mock.invalid/responses', {
      method: 'POST', body: JSON.stringify({ model, input: messages, stream: true }), signal: ac.signal,
    })).body.getReader();
    assert.equal((await reader.read()).done, false);
    ac.abort();
    await reader.cancel();
  }
  player.assertComplete();
});

test('recording releases rejected bodies and marks interrupted reads immediately', async () => {
  for (const mode of ['status', 'type', 'cancel', 'error']) {
    let cancelled = false;
    let source;
    const body = new ReadableStream({
      start(controller) { source = controller; controller.enqueue(Buffer.from('partial')); },
      cancel() { cancelled = true; },
    });
    const recorder = createReplayModel({ record: async () => new Response(body, {
      status: mode === 'status' ? 500 : 200,
      headers: { 'content-type': mode === 'type' ? 'text/plain' : 'application/json' },
    }) });
    const pending = recorder.fetchImpl(endpoint, post);
    if (mode === 'status' || mode === 'type') await assert.rejects(pending);
    else {
      const reader = (await pending).body.getReader();
      await reader.read();
      if (mode === 'cancel') await reader.cancel();
      else {
        source.error(new Error('broken'));
        await assert.rejects(reader.read());
      }
    }
    assert.equal(cancelled, mode !== 'error');
    assert.equal(recorder.firstMismatch.turn, 1);
    assert.throws(() => recorder.snapshot());
  }
});

test('deadline cancels a stalled custom SSE body', { timeout: 2000 }, async () => {
  let cancelled = false;
  const ac = new AbortController();
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const pending = relay({ fetchImpl: async () => new Response(body, {
    headers: { 'content-type': 'text/event-stream' },
  }) })({ ...request, stream: true }, ac.signal);
  await new Promise(resolve => setImmediate(resolve));
  ac.abort();
  await assert.rejects(pending);
  assert.ok(cancelled);
});

test('provider prompts survive broker wire normalization and mixed-case SSE recording', async () => {
  for (const [api, prompt, response] of [
    ['responses', { instructions: 'solve' }, sse([{ type: 'response.completed', response: {
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
    } }])],
    ['anthropic-messages', { system: [{ type: 'text', text: 'rules' }] },
      Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' })],
  ]) {
    const stream = api === 'responses';
    response.headers.set('content-type', stream ? 'Text/Event-Stream ; charset=utf-8' : 'Application/JSON ; charset=utf-8');
    const recorder = createReplayModel({ record: async () => response });
    assert.equal((await relay(recorder, api)({ ...request, ...prompt, stream }, signal)).text, 'ok');
    assert.equal(recorder.snapshot().turns[0].digest, replayDigest({ ...request, ...prompt }));
  }
});

test('socket completion follows route, status and finish reason across large chunks', async () => {
  const large = JSON.stringify({ object: 'response', status: 'completed', output: ['x'.repeat(1000100)] });
  const split = new Response(new ReadableStream({ start(controller) {
    controller.enqueue(Buffer.from(large.slice(0, -5)));
    controller.enqueue(Buffer.from(large.slice(-5)));
    controller.close();
  } }), { headers: { 'content-type': 'application/json' } });
  for (const [api, response, valid] of [
    ['chat-completions', chat('ok'), true],
    ['chat-completions', sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]), true],
    ['chat-completions', Response.json({ object: 'chat.completion', choices: [] }), false],
    ['responses', split, true],
    ['responses', Response.json({ object: 'response', status: 'failed' }), false],
    ['responses', Response.json({ object: 'response', status: 'incomplete' }), false],
  ]) {
    const faults = await socketTurn(api, async () => response);
    assert.deepEqual(faults, valid ? [] : ['model_request_failed']);
  }
});

async function socketTurn(api, fetchImpl, params = {}, expectAbort = false) {
  const root = await mkdtemp(join(tmpdir(), 'cr-gate-'));
  const dir = join(root, 'channels');
  const faults = [];
  const close = await serveContestChannels({ dir, signal, key: '', fetchImpl,
    profile: { model, harness: 'codex', api, base_url: 'https://mock.invalid/v1' },
    contest: { close() {} }, event() {}, fault: reason => faults.push(reason), finish() {} });
  try {
    const path = api === 'responses' ? '/v1/responses' : api === 'anthropic-messages' ? '/v1/messages' : '/v1/chat/completions';
    const client = httpRequest({ socketPath: join(dir, 'model.sock'), method: 'POST', path });
    const received = once(client, 'response');
    client.end(JSON.stringify({ model, ...(api === 'responses' ? { input: messages } : { messages }), ...params }));
    const [res] = await received;
    assert.equal(res.statusCode, 200);
    res.resume();
    if (expectAbort) await once(res, 'aborted');
    else await once(res, 'end');
  } finally { await close(); await rm(root, { recursive: true }); }
  return faults;
}

test('socket recordings replay through broker-fd-v1 with the same prompt digest', async () => {
  const system = [{ type: 'text', text: 'rules' }];
  for (const [api, params, response] of [
    ['responses', { instructions: 'solve' }, Response.json({ model, status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] })],
    ['anthropic-messages', { system }, Response.json({ model, type: 'message',
      content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' })],
    ['chat-completions', { system, instructions: 'solve' }, chat('ok')],
  ]) {
    const recorder = createReplayModel({ record: async () => response });
    assert.deepEqual(await socketTurn(api, recorder.fetchImpl, params), []);
    const tape = recorder.snapshot();
    for (const key of Object.keys(params)) {
      assert.notEqual(tape.turns[0].digest, replayDigest({ model, messages, ...params, [key]: 'changed' }));
    }
    const player = createReplayModel({ tape });
    await withBroker(relay(player, api), async send => {
      const reply = await send('model.infer', { messages, ...params });
      assert.equal(reply.result.text, 'ok');
    });
    player.assertComplete();
  }
});

test('Anthropic nullable usage deltas preserve known counts in recording and playback', async () => {
  for (const output of [null, 3]) {
    const events = [
      { type: 'message_start', message: { model, usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 4 } } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {
        input_tokens: null, output_tokens: output, cache_read_input_tokens: null, cache_creation_input_tokens: null,
      } },
      { type: 'message_stop' },
    ];
    const recorder = createReplayModel({ record: async () => sse(events) });
    const infer = session => relay(session, 'anthropic-messages')({ ...request, stream: true }, signal);
    const result = await infer(recorder);
    assert.deepEqual(result.usage, { input_tokens: 12, output_tokens: output ?? 1, cache_read_input_tokens: 4 });
    const player = createReplayModel({ tape: recorder.snapshot() });
    assert.deepEqual(await infer(player), result);
    player.assertComplete();
  }
});

test('Anthropic distinguishes explicitly unavailable counts from malformed usage', async () => {
  const infer = usage => relay({ fetchImpl: async () => sse([
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage },
    { type: 'message_stop' },
  ]) }, 'anthropic-messages')({ ...request, stream: true }, signal);
  assert.deepEqual((await infer({ input_tokens: null, output_tokens: 3 })).usage, { output_tokens: 3 });
  await assert.rejects(infer({ output_tokens: 3 }), /Incomplete usage/);
  await assert.rejects(infer({ input_tokens: null, output_tokens: -1 }));
});

test('unexpected_model survives broker error mapping and pinned Codex socket validation', async () => {
  const wrong = { model: 'wrong', status: 'completed', output: [] };
  assert.deepEqual(await socketTurn('responses', async () => Response.json(wrong)), ['unexpected_model']);
  for (const [api, response] of [
    ['responses', Response.json(wrong)],
    ['anthropic-messages', sse([{ type: 'message_start', message: wrong }])],
    ['chat-completions', Response.json({ model: 'wrong', choices: [] })],
  ]) {
    await withBroker(relay({ fetchImpl: async () => response }, api), async (send, broker) => {
      const reply = await send('model.infer', { messages, stream: api === 'anthropic-messages' });
      assert.equal(reply.error.code, 'unexpected_model');
      assert.deepEqual(await broker.terminal, { status: 'void', reason: 'unexpected_model' });
    });
  }
});

test('recording completeness checks cannot poison an in-flight recording', async () => {
  const recorder = createReplayModel({ record: async () => chat('ok') });
  const response = await recorder.fetchImpl(endpoint, post);
  recorder.assertComplete();
  assert.equal(recorder.firstMismatch, undefined);
  assert.throws(() => recorder.snapshot());
  await response.json();
  recorder.assertComplete();
  assert.equal(recorder.snapshot().turns.length, 1);
  assert.throws(() => createReplayModel({ tape: recorder.snapshot() }).assertComplete());
});

test('Responses and compact inspect guest system blocks and nested tools before forwarding', async () => {
  let forwarded = false;
  const infer = relay({ fetchImpl: async () => { forwarded = true; return chat('unexpected'); } }, 'responses');
  for (const block of [{ image_url: 'https://example.invalid/image' }, { source: { type: 'file', file_id: 'remote' } }]) {
    for (const extra of [{ system: [{ content: [block] }] }, { tools: [{ type: 'function', parameters: block }] }]) {
      for (const check of [checkModelRequest, checkResponsesCompactRequest]) {
        assert.throws(() => check({ model, input: messages, ...extra }, model), /Remote files/);
      }
      await assert.rejects(infer({ ...request, ...extra }, signal), /Remote files/);
    }
  }
  assert.equal(forwarded, false);
});

test('Responses accepts Codex media argument declarations only inside tool schemas', () => {
  const declaration = { type: 'string', description: 'Media input' };
  const parameters = properties => ({
    type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties } } },
  });
  const body = properties => ({ model, input: messages, tools: [
    { type: 'function', name: 'send_input', parameters: parameters(properties) },
  ] });
  for (const check of [checkModelRequest, checkResponsesCompactRequest]) {
    const valid = body({ audio_url: declaration, image_url: declaration });
    assert.deepEqual(check(valid, model).tools, valid.tools);
    for (const key of ['audio_url', 'image_url']) {
      const url = 'https://example.invalid/media';
      assert.throws(() => check(body({ [key]: url }), model), /Remote files/);
      assert.throws(() => check(body({ [key]: { ...declaration, url } }), model), /Remote files/);
      const system = [parameters({ [key]: declaration })];
      assert.throws(() => check({ ...valid, system }, model), /Remote files/);
    }
  }
});

test('broker cancels non-success HTTP bodies before reporting failure', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 503 });
  await assert.rejects(relay({ fetchImpl: async () => response })(request, signal), /HTTP 503/);
  assert.equal(cancelled, true);
});

test('VM guest exit aborts and drains a delayed replay before mismatch inspection', { timeout: 3000 }, async () => {
  const recorder = createReplayModel({ record: async () => chat('answer') });
  await relay(recorder)(request, signal);
  const tape = recorder.snapshot();
  tape.turns[0].delay_ms = 5000;
  const player = createReplayModel({ tape });
  const started = Promise.withResolvers();
  let settled = false;
  const infer = async (req, reqSignal) => {
    const pending = relay(player)(req, reqSignal);
    started.resolve(reqSignal);
    try { return await pending; }
    finally {
      await new Promise(resolve => setImmediate(resolve));
      settled = true;
    }
  };
  await withBroker(infer, async (send, broker) => {
    const reply = send('model.infer', { messages });
    const reqSignal = await started.promise;
    await new Promise(resolve => setImmediate(resolve));
    broker.stopInference();
    broker.match.close();
    assert.ok(reqSignal.aborted);
    await broker.drainRequests();
    assert.ok(settled);
    assert.deepEqual(player.firstMismatch, { turn: 1, expected: tape.turns[0].digest, actual: tape.turns[0].digest });
    assert.throws(() => player.assertComplete(), /Incomplete model replay/);
    assert.equal((await reply).error.code, 'model_request_failed');
    await broker.match.settle(signal);
  });
});

test('socket faults on oversized JSON bodies and unterminated SSE lines', { timeout: 10000 }, async () => {
  const chunk = Buffer.alloc(1024 * 1024, 97);
  for (const type of ['application/json', 'text/event-stream']) {
    let sent = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (sent++ < 33) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const faults = await socketTurn('responses', async () => new Response(body, {
      headers: { 'content-type': type },
    }), {}, true);
    assert.deepEqual(faults, ['model_request_failed']);
  }
});

test('VM guest exit cancels stalled recording before the broker drain returns', { timeout: 3000 }, async () => {
  const started = Promise.withResolvers();
  let cancelled = false;
  const recorder = createReplayModel({ record: async () => new Response(new ReadableStream({
    pull() { started.resolve(); },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'text/event-stream' } }) });
  await withBroker(relay(recorder), async (send, broker) => {
    const reply = send('model.infer', { messages, stream: true });
    await started.promise;
    await new Promise(resolve => setImmediate(resolve));
    broker.stopInference();
    await broker.drainRequests();
    assert.ok(cancelled);
    assert.equal(recorder.firstMismatch.turn, 1);
    assert.throws(() => recorder.snapshot(), /Invalid model recording/);
    assert.equal((await reply).error.code, 'model_request_failed');
  });
});
