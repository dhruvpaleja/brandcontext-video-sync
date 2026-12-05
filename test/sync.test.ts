import { describe, expect, it } from 'vitest';
import type { PlaybackState } from '../shared/protocol';
import {
  applyCommand, bestClock, clockSample, CORRECTION, decideCorrection, driftMs, expectedPositionMs, initialState,
  median, percentile, settleEnded, START_LEAD_MS,
} from '../shared/sync';

const IDS = ['bbb', 'sintel'];
const T = 1_000_000;
const playing = (over: Partial<PlaybackState> = {}): PlaybackState => ({
  videoId: 'bbb', playing: true, positionMs: 10_000, anchorServerMs: T, durationMs: 60_000, version: 5, cause: 'play', ...over,
});

describe('expectedPositionMs', () => {
  it('advances with server time while playing', () => {
    expect(expectedPositionMs(playing(), T + 2500)).toBe(12_500);
  });
  it('holds still while paused', () => {
    const s = playing({ playing: false });
    expect(expectedPositionMs(s, T)).toBe(10_000);
    expect(expectedPositionMs(s, T + 99_999)).toBe(10_000);
  });
  it('holds at positionMs before a future (scheduled) anchor', () => {
    expect(expectedPositionMs(playing({ anchorServerMs: T + 300 }), T)).toBe(10_000);
  });
  it('clamps to the duration', () => {
    expect(expectedPositionMs(playing(), T + 10 * 60_000)).toBe(60_000);
  });
});

describe('applyCommand', () => {
  it('play schedules the start START_LEAD_MS ahead from the paused position and bumps the version', () => {
    const s = { ...initialState('bbb', T), positionMs: 4000 };
    const n = applyCommand(s, { type: 'play', seq: 1 }, T, IDS)!;
    expect(n).toMatchObject({ playing: true, positionMs: 4000, anchorServerMs: T + START_LEAD_MS, version: s.version + 1 });
  });
  it('pause freezes the position at the expected value', () => {
    const n = applyCommand(playing(), { type: 'pause', seq: 1 }, T + 1234, IDS)!;
    expect(n).toMatchObject({ playing: false, positionMs: 11_234, version: 6 });
    expect(expectedPositionMs(n, T + 50_000)).toBe(11_234);
  });
  it('seek while playing keeps playing and re-anchors in the future', () => {
    const n = applyCommand(playing(), { type: 'seek', positionMs: 30_000, seq: 1 }, T + 5000, IDS)!;
    expect(n).toMatchObject({ playing: true, positionMs: 30_000, anchorServerMs: T + 5000 + START_LEAD_MS });
  });
  it('seek is clamped to [0, duration]', () => {
    expect(applyCommand(playing(), { type: 'seek', positionMs: -50, seq: 1 }, T, IDS)!.positionMs).toBe(0);
    expect(applyCommand(playing(), { type: 'seek', positionMs: 9e9, seq: 1 }, T, IDS)!.positionMs).toBe(60_000);
  });
  it('restart plays from 0', () => {
    const n = applyCommand(playing({ playing: false }), { type: 'restart', seq: 1 }, T, IDS)!;
    expect(n).toMatchObject({ playing: true, positionMs: 0 });
  });
  it('select resets to a paused, unknown-duration state for the new video', () => {
    const n = applyCommand(playing(), { type: 'select', videoId: 'sintel', seq: 1 }, T, IDS)!;
    expect(n).toMatchObject({ videoId: 'sintel', playing: false, positionMs: 0, durationMs: null });
  });
  it('rejects unknown videos and no-ops', () => {
    expect(applyCommand(playing(), { type: 'select', videoId: 'nope', seq: 1 }, T, IDS)).toBeNull();
    expect(applyCommand(playing(), { type: 'play', seq: 1 }, T, IDS)).toBeNull(); // already playing
    expect(applyCommand(playing({ playing: false }), { type: 'pause', seq: 1 }, T, IDS)).toBeNull();
    expect(applyCommand(playing(), { type: 'seek', positionMs: NaN, seq: 1 }, T, IDS)).toBeNull();
  });
  it('play at the end starts again from 0', () => {
    const s = playing({ playing: false, positionMs: 60_000 });
    expect(applyCommand(s, { type: 'play', seq: 1 }, T, IDS)!.positionMs).toBe(0);
  });
  it('versions strictly increase across a sequence of commands', () => {
    let s = initialState('bbb', T);
    const versions = [s.version];
    for (const c of [{ type: 'play' }, { type: 'seek', positionMs: 5000 }, { type: 'pause' }, { type: 'restart' }] as const) {
      s = applyCommand(s, { ...c, seq: 0 }, T, IDS)!;
      versions.push(s.version);
    }
    expect(versions).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('settleEnded', () => {
  it('parks the session at the end once expected reaches the duration', () => {
    expect(settleEnded(playing(), T + 1000)).toBeNull();
    const e = settleEnded(playing(), T + 50_000)!;
    expect(e).toMatchObject({ playing: false, positionMs: 60_000, cause: 'ended', version: 6 });
  });
});

describe('driftMs', () => {
  it('compares against the expected position at the SAME server instant (network delay is not drift)', () => {
    const s = playing();
    // Sampled at T+2000 with position 12_000 -> perfect, even if the report arrives 800 ms later.
    expect(driftMs(s, 12_000, T + 2000)).toBe(0);
    expect(driftMs(s, 12_150, T + 2000)).toBe(150);
    expect(driftMs(s, 11_700, T + 2000)).toBe(-300);
  });
});

describe('clock sync', () => {
  it('computes offset from the round-trip midpoint', () => {
    // local sends at 1000, server stamps 6050, local receives at 1100 -> rtt 100, offset 5000
    expect(clockSample(1000, 6050, 1100)).toEqual({ rttMs: 100, offsetMs: 5000 });
  });
  it('trusts the lowest-RTT sample', () => {
    expect(bestClock([{ rttMs: 300, offsetMs: 90 }, { rttMs: 40, offsetMs: 12 }, { rttMs: 120, offsetMs: 30 }])).toEqual({ rttMs: 40, offsetMs: 12 });
    expect(bestClock([])).toBeNull();
  });
});

describe('decideCorrection', () => {
  const base = { playing: true, driftMs: 0, expectedMs: 20_000, now: T, lastSeekAt: 0, rateCorrectionSince: 0, seekLatencyMs: 150 };

  it('does nothing inside the deadband', () => {
    expect(decideCorrection({ ...base, driftMs: 39 })).toEqual({ kind: 'none', rate: 1 });
    expect(decideCorrection({ ...base, driftMs: -40 })).toEqual({ kind: 'none', rate: 1 });
  });
  it('slows down when ahead and speeds up when behind, proportionally, capped at ±8%', () => {
    const ahead = decideCorrection({ ...base, driftMs: 100 });
    const behind = decideCorrection({ ...base, driftMs: -100 });
    expect(ahead.kind).toBe('rate');
    expect(ahead.kind === 'rate' && ahead.rate).toBeLessThan(1);
    expect(behind.kind === 'rate' && behind.rate).toBeGreaterThan(1);
    const capped = decideCorrection({ ...base, driftMs: -900 });
    expect(capped).toEqual({ kind: 'rate', rate: 1 + CORRECTION.maxRateDelta });
  });
  it('hard-seeks beyond the threshold, aiming ahead by the measured seek latency', () => {
    expect(decideCorrection({ ...base, driftMs: -2000 })).toMatchObject({ kind: 'seek', toMs: 20_150 });
  });
  it('keeps nudging until within the settle band once a correction has started (hysteresis)', () => {
    expect(decideCorrection({ ...base, driftMs: 25 })).toEqual({ kind: 'none', rate: 1 }); // idle: 25 ms is fine
    expect(decideCorrection({ ...base, driftMs: 25, rateCorrectionSince: T - 1000 }).kind).toBe('rate'); // correcting: finish the job
    expect(decideCorrection({ ...base, driftMs: 10, rateCorrectionSince: T - 1000 })).toEqual({ kind: 'none', rate: 1 });
  });
  it('respects the seek cooldown', () => {
    expect(decideCorrection({ ...base, driftMs: -2000, lastSeekAt: T - 500 })).toEqual({ kind: 'none', rate: 1 });
    expect(decideCorrection({ ...base, driftMs: -2000, lastSeekAt: T - 2500 }).kind).toBe('seek');
  });
  it('falls back to a seek when rate nudging has not converged in time', () => {
    const r = decideCorrection({ ...base, driftMs: 300, rateCorrectionSince: T - CORRECTION.maxRateCorrectionMs - 1 });
    expect(r.kind).toBe('seek');
  });
  it('uses an exact seek (no latency lead, no rate change) while paused', () => {
    expect(decideCorrection({ ...base, playing: false, driftMs: 300 })).toMatchObject({ kind: 'seek', toMs: 20_000 });
    expect(decideCorrection({ ...base, playing: false, driftMs: 20 })).toEqual({ kind: 'none', rate: 1 });
  });
});

describe('helpers', () => {
  it('median ignores a single outlier', () => {
    expect(median([10, 12, 900, 11, 9])).toBe(11);
  });
  it('percentile', () => {
    expect(percentile([1, 2, 3, 4, 100], 95)).toBe(100);
    expect(percentile([], 95)).toBeNull();
  });
});
