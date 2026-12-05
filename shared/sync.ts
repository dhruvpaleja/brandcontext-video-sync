// Pure synchronisation logic. No I/O here, so every rule below is unit-tested.
import type { Command, PlaybackState } from './protocol';

/** How far in the future a play/seek-while-playing is scheduled, so every display can start on the same instant. */
export const START_LEAD_MS = 300;

/**
 * Expected media position at server time `now`.
 * - paused: fixed at positionMs
 * - playing: positionMs + elapsed since the anchor (0 before a future anchor)
 * - clamped to the known duration
 */
export function expectedPositionMs(s: PlaybackState, now: number): number {
  const elapsed = s.playing ? Math.max(0, now - s.anchorServerMs) : 0;
  const pos = s.positionMs + elapsed;
  return s.durationMs != null ? Math.min(pos, s.durationMs) : pos;
}

export function initialState(videoId: string, now: number): PlaybackState {
  return { videoId, playing: false, positionMs: 0, anchorServerMs: now, durationMs: null, version: 1, cause: 'init' };
}

function clampPos(ms: number, durationMs: number | null): number {
  const lo = Math.max(0, Math.round(ms));
  return durationMs != null ? Math.min(lo, durationMs) : lo;
}

/**
 * Apply a controller command to the authoritative state. Returns a NEW state with version + 1,
 * or null when the command is invalid / a no-op (the server then sends no update).
 */
export function applyCommand(s: PlaybackState, c: Command, now: number, knownVideoIds: string[]): PlaybackState | null {
  const at = expectedPositionMs(s, now);
  const next = (patch: Partial<PlaybackState>): PlaybackState => ({ ...s, ...patch, version: s.version + 1, cause: c.type });

  switch (c.type) {
    case 'select':
      if (!c.videoId || !knownVideoIds.includes(c.videoId)) return null;
      return next({ videoId: c.videoId, playing: false, positionMs: 0, anchorServerMs: now, durationMs: null });
    case 'play': {
      // Restart from 0 if we're parked at the end.
      const from = s.durationMs != null && at >= s.durationMs - 50 ? 0 : at;
      if (s.playing) return null;
      return next({ playing: true, positionMs: from, anchorServerMs: now + START_LEAD_MS });
    }
    case 'pause':
      if (!s.playing) return null;
      return next({ playing: false, positionMs: clampPos(at, s.durationMs), anchorServerMs: now });
    case 'seek': {
      if (c.positionMs == null || !Number.isFinite(c.positionMs)) return null;
      const pos = clampPos(c.positionMs, s.durationMs);
      return next({ positionMs: pos, anchorServerMs: s.playing ? now + START_LEAD_MS : now });
    }
    case 'restart':
      return next({ playing: true, positionMs: 0, anchorServerMs: now + START_LEAD_MS });
  }
}

/** When playback reaches the end, park the session there (paused) so expected stops advancing. */
export function settleEnded(s: PlaybackState, now: number): PlaybackState | null {
  if (!s.playing || s.durationMs == null) return null;
  if (expectedPositionMs(s, now) < s.durationMs) return null;
  return { ...s, playing: false, positionMs: s.durationMs, anchorServerMs: now, version: s.version + 1, cause: 'ended' };
}

/** Drift of a status sample: reported position minus where it should have been at the same server instant. */
export function driftMs(s: PlaybackState, positionMs: number, sampledAtServerMs: number): number {
  return positionMs - expectedPositionMs(s, sampledAtServerMs);
}

// ---------------------------------------------------------------- clock sync

export interface ClockSample { rttMs: number; offsetMs: number }

/** NTP-style sample: offset = serverTime - midpoint of the round trip. */
export function clockSample(t0: number, serverNow: number, t1: number): ClockSample {
  const rttMs = Math.max(0, t1 - t0);
  return { rttMs, offsetMs: serverNow - (t0 + rttMs / 2) };
}

/** Keep the sample with the smallest RTT from a recent window: least queueing delay = least asymmetric error. */
export function bestClock(samples: ClockSample[]): ClockSample | null {
  if (samples.length === 0) return null;
  return samples.reduce((a, b) => (b.rttMs < a.rttMs ? b : a));
}

// ---------------------------------------------------------------- drift correction

/** Thresholds (see README "Drift correction" for the reasoning). */
export const CORRECTION = {
  /** Within ±40 ms (~1 frame at 25 fps) do nothing: below what people notice on side-by-side screens. */
  deadbandMs: 40,
  /** Hysteresis: once a rate nudge has started, keep going until within ±12 ms, so screens don't park at the band edge. */
  settleMs: 12,
  /** Beyond ±1000 ms a rate nudge would take too long (>12 s at 8%), so hard-seek. */
  hardSeekMs: 1000,
  /** Max playback-rate change. Browsers keep pitch, and ±8% is not noticeable on these videos. */
  maxRateDelta: 0.08,
  /** rate = 1 - drift / gainMs (500 ms ahead -> 0.92x until it closes). */
  gainMs: 2500,
  /** After a hard seek, wait before deciding again: the decoder needs time to settle and fresh samples. */
  seekCooldownMs: 2000,
  /** If rate nudging has run this long without getting inside the deadband, fall back to a seek. */
  maxRateCorrectionMs: 15_000,
  /** Median of the last N drift samples, so one jittery sample never triggers a seek. */
  medianWindow: 5,
} as const;

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export type CorrectionAction =
  | { kind: 'none'; rate: 1 }
  | { kind: 'rate'; rate: number }
  | { kind: 'seek'; toMs: number; reason: string };

export interface CorrectionInput {
  playing: boolean;
  /** Smoothed drift (median), ms. Positive = ahead. */
  driftMs: number;
  expectedMs: number;
  now: number;
  lastSeekAt: number;
  /** When the current run of rate correction started (0 if not correcting). */
  rateCorrectionSince: number;
  /** Measured cost of a seek (EMA) — we aim ahead by this much while playing. */
  seekLatencyMs: number;
}

/**
 * The correction policy:
 *  1. paused: any drift beyond the deadband is fixed with an exact seek (nothing is moving, so a seek is invisible).
 *  2. playing, |drift| <= deadband: play at 1.0x.
 *  3. playing, deadband < |drift| <= hardSeek: nudge playbackRate proportionally (smooth, no visible jump).
 *  4. playing, |drift| > hardSeek, or nudging has not converged in 10 s: hard seek to expected + seek latency,
 *     then a 2 s cooldown with no further seeks.
 */
export function decideCorrection(i: CorrectionInput): CorrectionAction {
  const abs = Math.abs(i.driftMs);
  const inCooldown = i.now - i.lastSeekAt < CORRECTION.seekCooldownMs;

  if (!i.playing) {
    if (abs > CORRECTION.deadbandMs && !inCooldown) return { kind: 'seek', toMs: i.expectedMs, reason: `paused drift ${Math.round(i.driftMs)}ms` };
    return { kind: 'none', rate: 1 };
  }
  const correcting = i.rateCorrectionSince > 0;
  if (abs <= (correcting ? CORRECTION.settleMs : CORRECTION.deadbandMs)) return { kind: 'none', rate: 1 };

  const stuck = i.rateCorrectionSince > 0 && i.now - i.rateCorrectionSince > CORRECTION.maxRateCorrectionMs;
  if ((abs > CORRECTION.hardSeekMs || stuck) && !inCooldown) {
    return { kind: 'seek', toMs: i.expectedMs + i.seekLatencyMs, reason: stuck ? `rate nudge did not converge (${Math.round(i.driftMs)}ms)` : `drift ${Math.round(i.driftMs)}ms > ${CORRECTION.hardSeekMs}ms` };
  }
  if (inCooldown && abs > CORRECTION.hardSeekMs) return { kind: 'none', rate: 1 };

  const delta = Math.max(-CORRECTION.maxRateDelta, Math.min(CORRECTION.maxRateDelta, -i.driftMs / CORRECTION.gainMs));
  return { kind: 'rate', rate: Math.round((1 + delta) * 1000) / 1000 };
}

export function percentile(xs: number[], p: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx]!;
}
