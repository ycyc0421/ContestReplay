import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadInputs } from '../dist/config.js';
import { createContest } from '../dist/contest.js';
import { JudgeInfrastructureError } from '../dist/judges/types.js';
import { match } from '../dist/match.js';

const sample = () => loadInputs('examples/demo/contest.json', 'examples/demo/agent.json');

test('loads the example with relative paths and pinned hashes', async () => {
  const input = await sample();
  assert.equal(input.judge.problems.length, 2);
  assert.equal(input.profile.model, 'gpt-4.1-2025-04-14');
});

test('records mistakes before first acceptance and never scores twice', async () => {
  const { judge } = await sample();
  let clock = 1000;
  const events = [];
  const c = createContest(judge, event => events.push(event), { maxSubmissions: 3, timeLimitMs: 100 }, () => clock);
  assert.equal(c.submit('1', '2').verdict, 'wrong_answer');
  clock += 30;
  assert.equal(c.submit('1', ' 3 ').verdict, 'accepted');
  assert.equal(c.submit('1', '3').verdict, 'already_accepted');
  assert.equal(c.submit('2', '12').verdict, 'submission_limit');
  assert.equal(events[2].elapsed_ms, 30);
  assert.equal(c.score(), 3);
  assert.equal(c.finish().status, 'finished');
  assert.equal(c.submit('2', '12').verdict, 'contest_closed');
});

test('does not accept submissions on or after the deadline', async () => {
  const { judge } = await sample();
  let clock = 0;
  const c = createContest(judge, () => assert.fail('No late events'), { maxSubmissions: 3, timeLimitMs: 100 }, () => clock);
  clock = 100;
  assert.equal(c.submit('1', '3').verdict, 'contest_closed');
  assert.equal(c.score(), 0);
});

function makeRemoteInputs(base) {
  return {
    ...base,
    contest: {
      ...base.contest,
      judge: {
        kind: 'codeforces',
        contest_id: 1900,
        handle: 'bot',
        languages: { cpp20: 89 },
      },
    },
  };
}

test('match() tolerates bounded transient verdicts() poll errors and resets streak on success (F-09)', async () => {
  const inputs = makeRemoteInputs(await sample());
  const events = [];
  let faultCalls = 0;
  let pollAttempt = 0;

  const judge = {
    kind: 'codeforces',
    settlementMs: 5_000,
    async submit() {
      return '9001';
    },
    async verdicts() {
      pollAttempt++;
      // 3 consecutive transient errors (429, 503, network timeout)
      if (pollAttempt === 1) throw new JudgeInfrastructureError('rate_limited', 'HTTP 429', { status: 429 });
      if (pollAttempt === 2) throw new JudgeInfrastructureError('upstream_unavailable', 'HTTP 503', { status: 503 });
      if (pollAttempt === 3) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      // Success resets consecutive error streak (still pending)
      if (pollAttempt === 4) {
        return new Map([['9001', { remote_submission_id: '9001', verdict: 'pending', raw_verdict: 'TESTING', final: false }]]);
      }
      // 2 more transient errors after reset must still be tolerated
      if (pollAttempt === 5) throw new Error('Codeforces API HTTP 502');
      if (pollAttempt === 6) throw new JudgeInfrastructureError('rate_limited', 'HTTP 429', { status: 429 });
      return new Map([['9001', { remote_submission_id: '9001', verdict: 'accepted', raw_verdict: 'OK', final: true }]]);
    },
  };

  const m = match(inputs, e => events.push(e), judge, undefined, 15, {
    onFault: () => { faultCalls++; },
  });
  try {
    const res = m.submit({ problem_id: '1', language: 'cpp20', source: 'int main(){}' });
    assert.equal(res.verdict, 'pending');
    await m.settle(AbortSignal.timeout(5_000));
    assert.equal(m.failed(), false);
    assert.equal(faultCalls, 0);
    assert.equal(m.score(), 3);
    assert.ok(events.some(e => e.type === 'submission_judged' && e.verdict === 'accepted'));
    assert.equal(events.some(e => e.type === 'judge_error'), false);
  } finally {
    await m.dispose();
  }
});

test('match() faults immediately on auth_expired/captcha_required and after persistent transient cap, invoking onFault once (F-09)', async () => {
  const inputs = makeRemoteInputs(await sample());

  // 1. Non-transient auth_expired faults immediately with 0 retries
  for (const code of ['auth_expired', 'captcha_required']) {
    let calls = 0;
    let faultedWith;
    let faultCount = 0;
    const judge = {
      kind: 'codeforces',
      settlementMs: 5_000,
      async submit() { return '1001'; },
      async verdicts() {
        calls++;
        throw new JudgeInfrastructureError(code, `Fatal ${code}`);
      },
    };
    const m = match(inputs, () => {}, judge, undefined, 15, {
      onFault: err => {
        faultCount++;
        faultedWith = err;
      },
    });
    try {
      m.submit({ problem_id: '1', language: 'cpp20', source: 'int main(){}' });
      await assert.rejects(m.settle(AbortSignal.timeout(2_000)), /Judge did not settle/);
      assert.equal(calls, 1, `${code} must not retry`);
      assert.equal(m.failed(), true);
      assert.equal(faultCount, 1);
      assert.ok(faultedWith instanceof JudgeInfrastructureError && faultedWith.code === code);
    } finally {
      await m.dispose();
    }
  }

  // 2. Persistent transient errors past cap (default 4 retries -> fault on 5th failure) trigger onFault and end terminal race promptly
  let persistentCalls = 0;
  let endReason;
  let resolveTerminal;
  const terminal = new Promise(resolve => { resolveTerminal = resolve; });
  const persistentJudge = {
    kind: 'codeforces',
    settlementMs: 5_000,
    async submit() { return '2002'; },
    async verdicts() {
      persistentCalls++;
      throw new JudgeInfrastructureError('upstream_unavailable', 'HTTP 503', { status: 503 });
    },
  };
  const m = match(inputs, () => {}, persistentJudge, undefined, 15, {
    onFault: () => {
      endReason = 'judge_error';
      resolveTerminal('judge_error');
    },
  });
  try {
    m.submit({ problem_id: '1', language: 'cpp20', source: 'int main(){}' });
    const winner = await Promise.race([
      terminal,
      new Promise(resolve => setTimeout(() => resolve('timeout'), 3_000)),
    ]);
    assert.equal(winner, 'judge_error');
    assert.equal(endReason, 'judge_error');
    assert.equal(persistentCalls, 5, 'should tolerate 4 transient failures and fault on the 5th');
    assert.equal(m.failed(), true);
  } finally {
    await m.dispose();
  }
});
