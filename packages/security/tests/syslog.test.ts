import { describe, it, expect } from 'vitest';
import { parseSyslogMessage } from '../src/syslog';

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
// Field extraction must stay linear: a polynomial (quadratic) regex on a long
// syslog line is a denial-of-service vector for the ingest pipeline.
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
const PERF_SMALL_PADDING = 5_000; // 1/10 of the padding the behaviour assertion uses
const PERF_MAX_GROWTH = 30; // 10x input: ~10x when linear, ~100x when quadratic
const PERF_SLACK_MS = 5; // absorbs the fixed overhead of the small sample
const PERF_CEILING_MS = 1_000; // coarse backstop on the absolute cost

describe('parseSyslogMessage', () => {
  it('parses a full RFC3164 line', () => {
    const line = '<134>Aug 30 10:00:00 olt-01 sshd[1234]: Failed password for admin from 1.2.3.4 port 22 ssh2';
    const ev = parseSyslogMessage(line);
    expect(ev).not.toBeNull();
    expect(ev!.priority).toBe(134);
    expect(ev!.facility).toBe(16); // local0
    expect(ev!.severity).toBe(6); // informational
    expect(ev!.timestamp).toBe('Aug 30 10:00:00');
    expect(ev!.hostname).toBe('olt-01');
    expect(ev!.tag).toBe('sshd[1234]');
    expect(ev!.message).toBe('Failed password for admin from 1.2.3.4 port 22 ssh2');
  });

  it('extracts timestamp and hostname across long whitespace runs', () => {
    const padding = ' '.repeat(50_000);
    const line = `<134>Aug 30 10:00:00${padding}olt-01${padding}sshd: session opened`;
    const event = parseSyslogMessage(line);

    expect(event).toMatchObject({
      timestamp: 'Aug 30 10:00:00',
      hostname: 'olt-01',
      tag: 'sshd',
      message: 'session opened',
    });

    const smallPadding = ' '.repeat(PERF_SMALL_PADDING);
    const smallLine = `<134>Aug 30 10:00:00${smallPadding}olt-01${smallPadding}sshd: session opened`;
    // The results are collected so the calls cannot be optimised away: the
    // guard measures the work that actually happens.
    const results: unknown[] = [];
    const parseLine = (text: string) => {
      results.push(parseSyslogMessage(text));
    };

    parseLine(smallLine); // warm-up: let the JIT settle before sampling
    parseLine(line);

    const { smallMs, largeMs } = measureGrowth(
      PERF_SAMPLES,
      () => parseLine(smallLine),
      () => parseLine(line),
    );

    expect(results).toHaveLength(PERF_SAMPLES * 2 + 2);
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

  it('parses a minimal line with only PRI and a single-token message', () => {
    const ev = parseSyslogMessage('<13>somemessage');
    expect(ev).not.toBeNull();
    expect(ev!.facility).toBe(1); // user
    expect(ev!.severity).toBe(5); // notice
    expect(ev!.timestamp).toBeNull();
    expect(ev!.hostname).toBeNull();
    expect(ev!.tag).toBeNull();
    expect(ev!.message).toBe('somemessage');
  });

  it('returns null for a line without a PRI prefix', () => {
    expect(parseSyslogMessage('no priority here')).toBeNull();
  });

  it('returns null for an invalid PRI', () => {
    expect(parseSyslogMessage('<abc>message')).toBeNull();
    expect(parseSyslogMessage('<999>message')).toBeNull();
  });

  it('parses a line without a timestamp', () => {
    const ev = parseSyslogMessage('<86>router-01 interface GigabitEthernet0/1 changed state to up');
    expect(ev).not.toBeNull();
    expect(ev!.facility).toBe(10); // security/auth
    expect(ev!.severity).toBe(6);
    expect(ev!.hostname).toBe('router-01');
    expect(ev!.tag).toBeNull(); // no "tag:" colon in this message
    expect(ev!.message).toBe('interface GigabitEthernet0/1 changed state to up');
  });

  it('parses a tag without a message body', () => {
    const ev = parseSyslogMessage('<14>host sshd:');
    expect(ev).not.toBeNull();
    expect(ev!.hostname).toBe('host');
    expect(ev!.tag).toBe('sshd');
    expect(ev!.message).toBe('');
  });
});
