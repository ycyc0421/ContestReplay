import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { canonical } from './serialization.js';
import { redactCredentialStream } from './credential-redaction.js';

const turnSchema = z.strictObject({
  route: z.enum(['/responses', '/responses/compact', '/chat/completions', '/messages']),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  stream: z.boolean(),
  delay_ms: z.number().int().min(0).max(2147483647),
  content_type: z.enum(['application/json', 'text/event-stream']),
  chunks: z.array(z.string().base64()).nonempty(),
});
const tapeSchema = z.strictObject({ version: z.literal(1), turns: z.array(turnSchema) });
export type ReplayTape = z.infer<typeof tapeSchema>;

export function replayDigest(body: Record<string, unknown>) {
  const { model, messages = body.input, tools = [] } = body;
  if (typeof model !== 'string' || !model || !(Array.isArray(messages) || typeof messages === 'string') || !Array.isArray(tools)) {
    throw new Error('Invalid replay request');
  }
  const normalized = { model, messages, tools, system: body.system, instructions: body.instructions };
  return createHash('sha256').update(canonical(normalized)).digest('hex');
}

export function createReplayModel(source: { tape: ReplayTape } | { record: typeof fetch }) {
  const tape: ReplayTape = 'tape' in source ? tapeSchema.parse(source.tape) : { version: 1, turns: [] };
  let cursor = 0;
  let busy = false;
  let failure: Readonly<{ turn: number; expected: string | null; actual: string | null }> | undefined;
  const fetchImpl: typeof fetch = async (input, init) => {
    if (failure) throw new Error('Replay session failed');
    const expected = tape.turns[cursor];
    let actual: string | null = null;
    const markFailed = () => {
      busy = false;
      failure ??= Object.freeze({ turn: cursor + 1, expected: expected?.digest ?? null, actual });
      return failure;
    };
    const fail = () => {
      const mismatch = markFailed();
      throw new Error(`Model replay failed at turn ${mismatch.turn}`);
    };
    if (busy) return fail();
    busy = true;
    try {
      const request = new Request(input instanceof Request ? input.clone() : input, init);
      const { signal } = request;
      signal.throwIfAborted();
      const path = new URL(request.url).pathname;
      const route = turnSchema.shape.route.options.find(option => path.endsWith(option));
      if (!route || request.method !== 'POST') return fail();
      const body = await request.json();
      actual = replayDigest(body);
      const streaming = body.stream === true;
      if ('tape' in source) {
        if (!expected || expected.digest !== actual || expected.route !== route || expected.stream !== streaming) return fail();
        await sleep(expected.delay_ms, undefined, { signal });
        let index = 0;
        return new Response(new ReadableStream({
          pull(controller) {
            if (failure || signal.aborted) return fail();
            const chunk = expected.chunks[index++];
            if (chunk !== undefined) controller.enqueue(Buffer.from(chunk, 'base64'));
            if (index >= expected.chunks.length) {
              controller.close();
              cursor++;
              busy = false;
            }
          },
          cancel() { markFailed(); },
        }, { highWaterMark: 0 }), { headers: { 'content-type': expected.content_type } });
      }
      const start = performance.now();
      const response = await source.record(input, init);
      const mediaType = turnSchema.shape.content_type.safeParse(
        response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase(),
      );
      if (!response.ok || !response.body || !mediaType.success) {
        void response.body?.cancel().catch(() => {});
        return fail();
      }
      const entry = {
        route, digest: actual, stream: streaming, delay_ms: Math.round(performance.now() - start),
        content_type: mediaType.data,
        chunks: [] as string[],
      };
      const key = request.headers.get('authorization')?.replace(/^Bearer /i, '') || request.headers.get('x-api-key');
      const redactor = redactCredentialStream(key ?? undefined, bytes => {
        if (bytes.length) entry.chunks.push(bytes.toString('base64'));
      });
      const reader = response.body.getReader();
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (failure || signal.aborted) throw new Error('Recording interrupted');
            if (!done) {
              redactor.push(Buffer.from(value));
              controller.enqueue(value);
              return;
            }
            redactor.end();
            if (!entry.chunks.length) throw new Error('Empty recording');
            controller.close();
            tape.turns.push(entry);
            cursor++;
            busy = false;
          } catch {
            void reader.cancel().catch(() => {});
            return fail();
          }
        },
        cancel(reason) {
          markFailed();
          return reader.cancel(reason);
        },
      });
      return new Response(stream, { headers: response.headers, status: response.status });
    } catch { return fail(); }
  };
  return {
    fetchImpl,
    offline: 'tape' in source,
    get firstMismatch() { return failure; },
    assertComplete() {
      if ('record' in source) return;
      if (failure || busy || cursor !== tape.turns.length) {
        failure ??= Object.freeze({ turn: cursor + 1, expected: tape.turns[cursor]?.digest ?? null, actual: null });
        throw new Error('Incomplete model replay');
      }
    },
    snapshot() {
      if (failure || busy) throw new Error('Invalid model recording');
      return tapeSchema.parse(tape);
    },
  };
}
