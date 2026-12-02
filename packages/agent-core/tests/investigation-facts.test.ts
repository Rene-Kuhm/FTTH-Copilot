import { describe, expect, it } from 'vitest';
import type { InvestigationEvidenceRef } from '@ftth-copilot/shared';
import { computeInvestigationFacts } from '../src/investigation-facts';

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
// The optical reading extraction must stay linear: a polynomial (quadratic)
// regex on a long evidence summary is a denial-of-service vector for the
// investigation pipeline.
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
const PERF_SMALL_SUMMARY = 5_000; // 1/10 of the summary the behaviour assertion uses
const PERF_MAX_GROWTH = 30; // 10x input: ~10x when linear, ~100x when quadratic
const PERF_SLACK_MS = 5; // absorbs the fixed overhead of the small sample
const PERF_CEILING_MS = 1_000; // coarse backstop on the absolute cost

describe('computeInvestigationFacts', () => {
  const baseDate = new Date('2026-09-09T12:00:00.000Z');

  it('computes optical statistics and flags critical attenuation', () => {
    const refs: InvestigationEvidenceRef[] = [
      {
        evidenceRefId: 'ref-metric-1',
        kind: 'metric',
        source: 'telemetry:rx_power',
        observedAt: '2026-09-09T10:00:00.000Z',
        summary: 'rx_power: -19.5 dBm',
        quality: 'fresh',
        qualityReason: 'within_ttl',
      },
      {
        evidenceRefId: 'ref-metric-2',
        kind: 'metric',
        source: 'telemetry:rx_power',
        observedAt: '2026-09-09T11:00:00.000Z',
        summary: 'rx_power: -28.2 dBm',
        quality: 'fresh',
        qualityReason: 'within_ttl',
      },
    ];

    const facts = computeInvestigationFacts(refs);

    expect(facts.optical.sampleCount).toBe(2);
    expect(facts.optical.minRxPower).toBe(-28.2);
    expect(facts.optical.maxRxPower).toBe(-19.5);
    expect(facts.optical.deltaRxPower).toBeCloseTo(8.7);
    expect(facts.optical.hasCriticalAttenuation).toBe(true); // < -27 dBm
    expect(facts.optical.hasWarningAttenuation).toBe(true); // < -25 dBm
  });

  it('extracts the first dBm value from a long metric summary', () => {
    const ref: InvestigationEvidenceRef = {
      evidenceRefId: 'ref-metric-long',
      kind: 'metric',
      source: 'telemetry:rx_power',
      observedAt: baseDate.toISOString(),
      summary: `${'sample 42; '.repeat(5_000).slice(0, 50_000)} value 1-28.25 DBM; previous -19 dBm`,
      quality: 'fresh',
      qualityReason: 'within_ttl',
    };

    const { optical } = computeInvestigationFacts([ref]);

    expect(optical.sampleCount).toBe(1);
    expect(optical.minRxPower).toBe(-28.25);

    const smallRef: InvestigationEvidenceRef = {
      ...ref,
      summary: `${'sample 42; '.repeat(500).slice(0, PERF_SMALL_SUMMARY)} value 1-28.25 DBM; previous -19 dBm`,
    };
    // The results are collected so the calls cannot be optimised away: the
    // guard measures the work that actually happens.
    const results: number[] = [];
    const extractFacts = (evidence: InvestigationEvidenceRef) => {
      results.push(computeInvestigationFacts([evidence]).optical.minRxPower ?? Number.NaN);
    };

    extractFacts(smallRef); // warm-up: let the JIT settle before sampling
    extractFacts(ref);

    const { smallMs, largeMs } = measureGrowth(
      PERF_SAMPLES,
      () => extractFacts(smallRef),
      () => extractFacts(ref),
    );

    expect(results.every((result) => result === -28.25)).toBe(true);
    // The fastest small sample and the fastest large sample describe the same
    // implementation, so their ratio is its growth: ~10x for a linear parser
    // and ~100x for a polynomial one. PERF_MAX_GROWTH separates the two.
    expect(largeMs).toBeLessThan(smallMs * PERF_MAX_GROWTH + PERF_SLACK_MS);
    // Coarse backstop on the absolute cost: the linear path needs ~18 ms on a
    // CI runner, so 1 s leaves ~50x headroom. A polynomial implementation on
    // the same 50,000-character input needs ~105 s, so it cannot satisfy this
    // bound either; it trips the test timeout long before it gets there.
    expect(largeMs).toBeLessThan(PERF_CEILING_MS);

    const namedReading = { ...ref, summary: '-20 dBm; rx_power: -27.5' };
    expect(computeInvestigationFacts([namedReading]).optical.minRxPower).toBe(-27.5);
  });

  it('aggregates events and identifies power outage vs fiber alarm', () => {
    const refs: InvestigationEvidenceRef[] = [
      {
        evidenceRefId: 'ref-event-1',
        kind: 'event',
        source: 'syslog:olt-1',
        observedAt: '2026-09-09T11:15:00.000Z',
        summary: 'event: dying-gasp received from ONU',
        quality: 'fresh',
        qualityReason: 'fresh',
      },
      {
        evidenceRefId: 'ref-event-2',
        kind: 'event',
        source: 'syslog:olt-1',
        observedAt: '2026-09-09T11:16:00.000Z',
        summary: 'event: link-down reported',
        quality: 'fresh',
        qualityReason: 'fresh',
      },
    ];

    const facts = computeInvestigationFacts(refs);

    expect(facts.events.totalEvents).toBe(2);
    expect(facts.events.dyingGaspCount).toBe(1);
    expect(facts.events.losCount).toBe(0);
    expect(facts.events.indicatesPowerLoss).toBe(true);
    expect(facts.events.indicatesFiberCut).toBe(false);
  });

  it('aggregates LOS events indicating potential optical/fiber issue', () => {
    const refs: InvestigationEvidenceRef[] = [
      {
        evidenceRefId: 'ref-event-1',
        kind: 'event',
        source: 'syslog:olt-1',
        observedAt: '2026-09-09T11:15:00.000Z',
        summary: 'event: loss-of-signal (LOS) detected on port 1/1/2',
        quality: 'fresh',
        qualityReason: 'fresh',
      },
    ];

    const facts = computeInvestigationFacts(refs);

    expect(facts.events.losCount).toBe(1);
    expect(facts.events.indicatesFiberCut).toBe(true);
    expect(facts.events.indicatesPowerLoss).toBe(false);
  });

  it('summarizes topology hops and shared infrastructure', () => {
    const refs: InvestigationEvidenceRef[] = [
      {
        evidenceRefId: 'ref-topo-1',
        kind: 'topology',
        source: 'topology:path',
        observedAt: '2026-09-09T11:00:00.000Z',
        summary: 'hop 1 (olt): OLT-NORDELTA-01',
        quality: 'fresh',
        qualityReason: 'fresh',
      },
      {
        evidenceRefId: 'ref-topo-2',
        kind: 'topology',
        source: 'topology:path',
        observedAt: '2026-09-09T11:00:00.000Z',
        summary: 'hop 2 (splitter): SPLITTER-N1-04',
        quality: 'fresh',
        qualityReason: 'fresh',
      },
    ];

    const facts = computeInvestigationFacts(refs);

    expect(facts.topology.hopCount).toBe(2);
    expect(facts.topology.ancestors).toContain('OLT-NORDELTA-01');
    expect(facts.topology.ancestors).toContain('SPLITTER-N1-04');
  });

  it('detects missing optical metrics and generates missing observations', () => {
    const refs: InvestigationEvidenceRef[] = [
      {
        evidenceRefId: 'ref-event-1',
        kind: 'event',
        source: 'syslog:olt-1',
        observedAt: '2026-09-09T11:15:00.000Z',
        summary: 'event: dying-gasp received',
        quality: 'fresh',
        qualityReason: 'fresh',
      },
    ];

    const facts = computeInvestigationFacts(refs);

    expect(facts.optical.sampleCount).toBe(0);
    expect(facts.deterministicMissing.length).toBeGreaterThanOrEqual(1);
    expect(
      facts.deterministicMissing.some((m) => m.what.includes('telemetría óptica')),
    ).toBe(true);
  });

  it('characterizes hasCriticalAttenuation boundary strictly below -27 dBm', () => {
    const mkMetric = (rx: string): InvestigationEvidenceRef[] => [
      {
        evidenceRefId: 'ref-m',
        kind: 'metric',
        source: 'telemetry:rx_power',
        observedAt: baseDate.toISOString(),
        summary: `rx_power: ${rx} dBm`,
        quality: 'fresh',
        qualityReason: 'within_ttl',
      },
    ];

    expect(computeInvestigationFacts(mkMetric('-26.9')).optical.hasCriticalAttenuation).toBe(false);
    expect(computeInvestigationFacts(mkMetric('-27')).optical.hasCriticalAttenuation).toBe(false);
    expect(computeInvestigationFacts(mkMetric('-27.0')).optical.hasCriticalAttenuation).toBe(false);
    expect(computeInvestigationFacts(mkMetric('-27.1')).optical.hasCriticalAttenuation).toBe(true);
  });
});
