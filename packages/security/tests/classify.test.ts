import { describe, it, expect } from 'vitest';
import { classifyEvent } from '../src/classify';
import { parseSyslogMessage } from '../src/syslog';

function classify(line: string) {
  const ev = parseSyslogMessage(line);
  expect(ev).not.toBeNull();
  return classifyEvent(ev!);
}

/**
 * Measures the same work with a small and a 10x larger input.
 *
 * The samples of both sizes are interleaved so they observe the same machine
 * load, and the fastest sample of each size is returned. The minimum is the
 * observation closest to the true cost of the work: a GC pause, a scheduler
 * preemption or a busy runner can only inflate a sample, never shrink it.
 *
 * The ratio of those two fastest samples is the growth of the implementation.
 * It has to be built that way: a per-iteration ratio is dominated by noise
 * (the same work measured twice can differ by an order of magnitude), so one
 * unlucky iteration can hide a real blow-up.
 */
function measureGrowth(
  runs: number,
  small: () => void,
  large: () => void,
): { smallMs: number; largeMs: number } {
  let smallMs = Number.POSITIVE_INFINITY;
  let largeMs = Number.POSITIVE_INFINITY;
  for (let run = 0; run < runs; run += 1) {
    const smallStart = performance.now();
    small();
    const smallElapsed = performance.now() - smallStart;
    if (smallElapsed < smallMs) smallMs = smallElapsed;

    const largeStart = performance.now();
    large();
    const largeElapsed = performance.now() - largeStart;
    if (largeElapsed < largeMs) largeMs = largeElapsed;
  }
  return { smallMs, largeMs };
}

// --- Linear-time performance guard (regression guard for #423) --------------
// The user/entered lookup must stay linear: a polynomial (quadratic) regex on
// a long line is a denial-of-service vector for a syslog pipeline.
//
// A wall-clock budget ("50k characters must be parsed in under 15 ms")
// measures the runner, not the code. The same linear scan takes ~1-2 ms cold
// on a developer machine and ~18 ms on a GitHub Actions runner, so the budget
// is either flaky or, once loosened until it stops flaking, too loose to catch
// anything.
//
// What matters is the shape of the cost curve, so the guard measures the same
// work with a 10x larger input inside the same test run:
//
//   * a linear implementation costs ~10x more for 10x more input;
//   * a polynomial one costs ~100x more, because the number of backtracking
//     steps grows with the square of the input length.
//
// PERF_MAX_GROWTH sits between the two, so the assertion fires on polynomial
// behaviour no matter how fast the machine is: it compares two samples of the
// same run instead of comparing against a constant.
//
// The two samples the assertion compares are the fastest observed for each
// input size, taken from interleaved runs: the fastest sample is the closest
// to the true cost of that size, so their ratio is the growth of the
// implementation. A per-iteration ratio is not usable here, because the same
// work measured twice can differ by an order of magnitude and one unlucky
// iteration could hide a real blow-up.
const PERF_SAMPLES = 5;
const PERF_SMALL_INPUT = 5_000; // 1/10 of the input the behaviour assertion uses
const PERF_MAX_GROWTH = 30; // 10x input: ~10x when linear, ~100x when quadratic
const PERF_SLACK_MS = 5; // absorbs the fixed overhead of the small sample
const PERF_CEILING_MS = 1_000; // coarse backstop on the absolute cost

describe('classifyEvent', () => {
  it('classifies failed auth as auth_failure', () => {
    expect(classify('<86>sshd[1]: Failed password for admin')).toBe('auth_failure');
    expect(classify('<86>sshd[1]: invalid user root')).toBe('auth_failure');
    expect(classify('<86>sshd[1]: authentication failure')).toBe('auth_failure');
  });

  it('classifies successful logins as access', () => {
    expect(classify('<86>sshd[1]: Accepted publickey for admin')).toBe('access');
    expect(classify('<86>login[1]: session opened for user root')).toBe('access');
  });

  it('looks for a user entry on the same line', () => {
    const event = parseSyslogMessage('<86>host cli: idle')!;
    expect(classifyEvent({ ...event, message: 'User Ada\nentered' })).toBe('other');
    expect(classifyEvent({ ...event, message: 'User Ada\u2028 entered' })).toBe('other');
    expect(classifyEvent({ ...event, message: 'User entered' })).toBe('other');

    const message = `USER ${'a'.repeat(50_000)} ENTERED`;
    const category = classifyEvent({ ...event, message });

    expect(category).toBe('access');

    const smallMessage = `USER ${'a'.repeat(PERF_SMALL_INPUT)} ENTERED`;
    // The results are collected so the calls cannot be optimised away: the
    // guard measures the work that actually happens.
    const results: string[] = [];
    const classifyMessage = (text: string) => {
      results.push(classifyEvent({ ...event, message: text }));
    };

    classifyMessage(smallMessage); // warm-up: let the JIT settle before sampling
    classifyMessage(message);

    const { smallMs, largeMs } = measureGrowth(
      PERF_SAMPLES,
      () => classifyMessage(smallMessage),
      () => classifyMessage(message),
    );

    expect(results.every((result) => result === 'access')).toBe(true);
    // The fastest small sample and the fastest large sample describe the same
    // implementation, so their ratio is its growth: ~10x for a linear parser
    // and ~100x for a polynomial one. PERF_MAX_GROWTH separates the two.
    expect(largeMs).toBeLessThan(smallMs * PERF_MAX_GROWTH + PERF_SLACK_MS);
    // Coarse backstop on the absolute cost: the linear path needs ~18 ms on a
    // CI runner, so 1 s leaves ~50x headroom. A polynomial implementation on
    // the same 50,000-character input needs ~105 s, so it cannot satisfy this
    // bound either; it trips the test timeout long before it gets there.
    expect(largeMs).toBeLessThan(PERF_CEILING_MS);
  });

  it('classifies config changes as config_change', () => {
    expect(classify('<86>cli[1]: configure terminal')).toBe('config_change');
    expect(classify('<86>cli[1]: commit confirmed')).toBe('config_change');
    expect(classify('<86>cli[1]: write memory')).toBe('config_change');
  });

  it('classifies unknown messages as other', () => {
    expect(classify('<86>system[1]: temperature 42C')).toBe('other');
    expect(classify('<86>ntp[1]: clock synchronized')).toBe('other');
  });

  it('prefers auth_failure over access for ambiguous text', () => {
    // "password" appears in both failed and accepted contexts; failure wins.
    expect(classify('<86>sshd[1]: Failed password accepted')).toBe('auth_failure');
  });
});
