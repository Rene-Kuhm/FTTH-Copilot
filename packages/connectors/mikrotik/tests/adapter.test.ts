import { describe, it, expect } from 'vitest';
import { MikrotikNmsAdapter, parseMikrotikUptimeSeconds } from '../src/adapter';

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
// The uptime parser must stay linear: a polynomial (quadratic) regex on a long
// uptime string is a denial-of-service vector for a NMS connector.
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

describe('parseMikrotikUptimeSeconds', () => {
  it('parses standard letter-based uptimes', () => {
    expect(parseMikrotikUptimeSeconds('1w2d3h4m5s')).toBe(1 * 7 * 86400 + 2 * 86400 + 3 * 3600 + 4 * 60 + 5);
    expect(parseMikrotikUptimeSeconds('15m30s')).toBe(15 * 60 + 30);
    expect(parseMikrotikUptimeSeconds('4h')).toBe(4 * 3600);
  });

  it('parses colon-based uptimes', () => {
    expect(parseMikrotikUptimeSeconds('04:12:30')).toBe(4 * 3600 + 12 * 60 + 30);
    expect(parseMikrotikUptimeSeconds('2d05:10:00')).toBe(2 * 86400 + 5 * 3600 + 10 * 60);
  });

  it('extracts the first value per unit from a long uptime string', () => {
    const padding = ' '.repeat(50_000);
    const letterUptime = `1W${padding}2d3H999ms4M5s6s`;
    const colonUptime = `1w${padding}2d05:10:00`;
    const letterSeconds = parseMikrotikUptimeSeconds(letterUptime);
    const colonSeconds = parseMikrotikUptimeSeconds(colonUptime);

    expect(letterSeconds).toBe(9 * 86400 + 3 * 3600 + 4 * 60 + 5);
    expect(colonSeconds).toBe(9 * 86400 + 5 * 3600 + 10 * 60);

    const smallPadding = ' '.repeat(PERF_SMALL_PADDING);
    const smallLetterUptime = `1W${smallPadding}2d3H999ms4M5s6s`;
    const smallColonUptime = `1w${smallPadding}2d05:10:00`;
    // The results are collected so the calls cannot be optimised away: the
    // guard measures the work that actually happens.
    const results: number[] = [];
    const parseBoth = (letter: string, colon: string) => {
      results.push(parseMikrotikUptimeSeconds(letter), parseMikrotikUptimeSeconds(colon));
    };

    parseBoth(smallLetterUptime, smallColonUptime); // warm-up: let the JIT settle before sampling
    parseBoth(letterUptime, colonUptime);

    const { smallMs, largeMs } = measureGrowth(
      PERF_SAMPLES,
      () => parseBoth(smallLetterUptime, smallColonUptime),
      () => parseBoth(letterUptime, colonUptime),
    );

    expect(results.every((result) => result === letterSeconds || result === colonSeconds)).toBe(true);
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

  it('handles empty or undefined strings gracefully', () => {
    expect(parseMikrotikUptimeSeconds('')).toBe(0);
    expect(parseMikrotikUptimeSeconds(undefined)).toBe(0);
  });
});

describe('MikrotikNmsAdapter (Mock/Fixtures)', () => {
  const adapter = new MikrotikNmsAdapter({
    useMock: true,
    host: '192.168.88.1',
  });

  it('pings the mock router successfully', async () => {
    const res = await adapter.ping();
    expect(res.ok).toBe(true);
    expect(res.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('lists OLTs derived from system resource', async () => {
    const olts = await adapter.listOlts();
    expect(olts).toHaveLength(1);
    expect(olts[0].name).toContain('MikroTik');
    expect(olts[0].ip).toBe('192.168.88.1');
    expect(olts[0].status).toBe('online');
  });

  it('returns OLT detail with connected interfaces count', async () => {
    const detail = await adapter.getOltDetail('mt-main');
    expect(detail.id).toBeDefined();
    expect(detail.onusConnected).toBeGreaterThanOrEqual(0);
  });

  it('computes network overview from resources and interfaces', async () => {
    const overview = await adapter.getNetworkOverview();
    expect(overview.totalOlts).toBe(1);
    expect(overview.oltsOnline).toBe(1);
    expect(overview.totalOnus).toBeGreaterThan(0);
  });

  it('lists ONUs / interfaces with status mapping', async () => {
    const onus = await adapter.listOnus();
    expect(onus.length).toBeGreaterThan(0);
    const onlineOnus = await adapter.listOnus({ status: 'online' });
    expect(onlineOnus.every((o) => o.status === 'online')).toBe(true);
  });

  it('retrieves ONU detail including SFP optical metrics when available', async () => {
    const detail = await adapter.getOnuDetail('sfp-sfpplus1');
    expect(detail).not.toBeNull();
    if (detail) {
      expect(detail.id).toBe('sfp-sfpplus1');
      expect(detail.rxPowerDbm).toBeDefined();
      expect(detail.txPowerDbm).toBeDefined();
    }
  });

  it('returns null for non-existent interface/ONU', async () => {
    const detail = await adapter.getOnuDetail('non-existent-port');
    expect(detail).toBeNull();
  });

  it('filters ONUs with low optical signal', async () => {
    const lowSignal = await adapter.getOnusWithLowSignal(-10);
    expect(Array.isArray(lowSignal)).toBe(true);
  });

  it('searches by customer name in comments or PPPoE sessions', async () => {
    const res = await adapter.searchByCustomerName('uplink');
    expect(Array.isArray(res)).toBe(true);
  });
});
