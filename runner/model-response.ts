import { Stream } from 'openai/core/streaming';
import { z } from 'zod';
import type { BrokerModelInferResult } from './executor/broker-fd.js';

const object = z.record(z.string(), z.unknown());
const string = z.string();
const nonempty = string.min(1);
const count = z.number().int().nonnegative();
const usageSchema = z.object({
  input_tokens: count.optional(), output_tokens: count.optional(), total_tokens: count.optional(),
  prompt_tokens: count.optional(), completion_tokens: count.optional(),
  cache_creation_input_tokens: count.optional(), cache_read_input_tokens: count.optional(),
});

export class UnexpectedModelError extends Error {
  readonly code = 'unexpected_model';

  constructor() { super('Unexpected model'); }
}

export async function decodeModelResponse(response: Response, route: '/responses' | '/messages' | '/chat/completions',
  model: string, signal: AbortSignal): Promise<BrokerModelInferResult> {
  let text = '';
  let reason = '';
  let responseId: string | null = null;
  let complete = false;
  let usage: z.infer<typeof usageSchema> | undefined;
  let inputUnavailable = false;
  let outputUnavailable = false;
  const calls = new Map<number, { id: string; name: string; args: string }>();
  const streaming = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'text/event-stream';
  const observe = (value: Record<string, unknown>) => {
    if (value.model !== undefined && value.model !== model) throw new UnexpectedModelError();
    if (value.id !== undefined) responseId = nonempty.parse(value.id);
    if (value.usage != null) {
      const counters = object.parse(value.usage);
      if (route === '/messages' && streaming) {
        // Null deltas leave earlier counts intact. Never substitute zero for unknown usage.
        inputUnavailable ||= counters.input_tokens === null;
        outputUnavailable ||= counters.output_tokens === null;
        for (const key of Object.keys(counters)) {
          if (counters[key] === null) delete counters[key];
        }
      }
      usage = { ...usage, ...usageSchema.parse(counters) };
    }
  };
  const block = (value: Record<string, unknown>, index: number) => {
    if (value.type === 'text' || value.type === 'output_text') text += string.parse(value.text);
    else if (value.type === 'function_call' || value.type === 'tool_use') {
      const args = value.type === 'function_call' ? string.parse(value.arguments) : streaming ? '' : JSON.stringify(object.parse(value.input));
      calls.set(index, { id: nonempty.parse(value.call_id ?? value.id), name: nonempty.parse(value.name), args });
    }
  };
  const consume = (raw: unknown) => {
    signal.throwIfAborted();
    const event = object.parse(raw);
    if (event.error || event.type === 'error' || event.type === 'response.failed') throw new Error('Inference failed');
    if (route === '/responses') {
      if (streaming && event.type !== 'response.completed') return;
      const result = streaming ? object.parse(event.response) : event;
      observe(result);
      if (result.status !== 'completed') throw new Error('Incomplete response');
      for (const item of object.array().parse(result.output)) {
        if (item.type === 'message') object.array().parse(item.content).forEach(block);
        else block(item, calls.size);
      }
      reason = calls.size ? 'tool_calls' : 'stop';
      complete = true;
    } else if (route === '/chat/completions') {
      observe(event);
      const [choice] = object.array().max(1).parse(event.choices);
      if (!choice && streaming) return;
      if (!choice || complete) throw new Error('Invalid choice');
      const message = object.parse(streaming ? choice.delta : choice.message);
      if (message.content != null) text += string.parse(message.content);
      object.array().parse(message.tool_calls ?? []).forEach((tool, index) => {
        const key = streaming ? count.parse(tool.index) : index;
        const call = calls.get(key) ?? { id: '', name: '', args: '' };
        const fn = object.parse(tool.function);
        const id = string.parse(tool.id ?? '');
        const name = string.parse(fn.name ?? '');
        if (id !== call.id) call.id += id;
        if (name !== call.name) call.name += name;
        call.args += string.parse(fn.arguments ?? '');
        calls.set(key, call);
      });
      if (choice.finish_reason != null) { reason = nonempty.parse(choice.finish_reason); complete = true; }
    } else if (!streaming) {
      observe(event);
      object.array().parse(event.content).forEach(block);
      reason = nonempty.parse(event.stop_reason);
      complete = true;
    } else if (event.type === 'message_start') observe(object.parse(event.message));
    else if (event.type === 'content_block_start') block(object.parse(event.content_block), count.parse(event.index));
    else if (event.type === 'content_block_delta') {
      const delta = object.parse(event.delta);
      if (delta.type === 'text_delta') text += string.parse(delta.text);
      if (delta.type === 'input_json_delta') {
        const call = calls.get(count.parse(event.index));
        if (!call) throw new Error('Missing tool call');
        call.args += string.parse(delta.partial_json);
      }
    } else if (event.type === 'message_delta') {
      observe(event);
      reason = nonempty.parse(object.parse(event.delta).stop_reason);
    } else if (event.type === 'message_stop') complete = true;
  };
  if (streaming) {
    signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      // The SDK reads the body directly, including for custom fetch implementations.
      const body = response.body?.pipeThrough(new TransformStream(), { signal: controller.signal });
      for await (const event of Stream.fromSSEResponse(new Response(body), controller)) consume(event);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  } else consume(await response.json());
  signal.throwIfAborted();
  if (!complete || !reason || (!text && !calls.size)) throw new Error('Incomplete inference');
  if (usage) {
    const missingInput = (usage.input_tokens ?? usage.prompt_tokens) === undefined && !inputUnavailable;
    const missingOutput = (usage.output_tokens ?? usage.completion_tokens) === undefined && !outputUnavailable;
    if (missingInput || missingOutput) throw new Error('Incomplete usage');
  }
  const tool_calls = Array.from(calls.values(), call => {
    const args = call.args || (route === '/messages' ? '{}' : '');
    object.parse(JSON.parse(args));
    return { type: 'function' as const, id: nonempty.parse(call.id), function: { name: nonempty.parse(call.name), arguments: args } };
  });
  return { model, text, finish_reason: reason, usage, response_id: responseId,
    request_id: response.headers.get('x-request-id'), ...(tool_calls.length && { tool_calls }) };
}
