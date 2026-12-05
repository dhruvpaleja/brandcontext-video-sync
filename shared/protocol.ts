// Wire protocol shared by server, controller and displays.

export interface Video {
  id: string;
  title: string;
  url: string;
}

/** The predefined list the Controller can pick from (public, range-request friendly MP4s). */
// Open films by the Blender Foundation (CC BY 3.0), cut to 3 minutes at 480p and served by our own
// server with range requests, so loading and seeking don't depend on a slow third-party CDN.
export const VIDEOS: Video[] = [
  { id: 'sintel', title: 'Sintel', url: '/media/sintel.mp4' },
  { id: 'tears', title: 'Tears of Steel', url: '/media/tears-of-steel.mp4' },
  { id: 'caminandes', title: 'Caminandes: Gran Dillama', url: '/media/caminandes.mp4' },
];

/**
 * Authoritative playback state. The position is stored as an anchor, not a ticking number:
 *   expected(now) = playing ? positionMs + (now - anchorServerMs) : positionMs
 * (clamped to [positionMs, durationMs]; before a future anchor the position holds still).
 */
export interface PlaybackState {
  videoId: string;
  playing: boolean;
  /** Media position (ms) at the anchor instant. */
  positionMs: number;
  /** Server-clock time (ms since epoch) at which positionMs is true. May be slightly in the future for scheduled starts. */
  anchorServerMs: number;
  /** Video length once a Display has reported it; null until then. */
  durationMs: number | null;
  /** Increments on every mutation. Clients ignore any state with a version <= the one they hold. */
  version: number;
  /** Which command produced this version (for logs). */
  cause: CommandType | 'init' | 'ended' | 'duration';
}

export type CommandType = 'select' | 'play' | 'pause' | 'seek' | 'restart';

export interface Command {
  type: CommandType;
  videoId?: string;
  positionMs?: number;
  /** Controller-local sequence number, echoed in the ack. */
  seq: number;
}

export type DisplayPlayback = 'playing' | 'paused' | 'loading' | 'ended' | 'error' | 'blocked' | 'background';

export interface DisplayStatus {
  clientId: string;
  videoId: string;
  /** State version the display was applying when it sampled. */
  version: number;
  playback: DisplayPlayback;
  /** video.currentTime in ms at the moment of sampling. */
  positionMs: number;
  /** Display's estimate of the SERVER clock at the moment of sampling (local clock + measured offset). */
  sampledAtServerMs: number;
  playbackRate: number;
  durationMs: number | null;
  /** Clock-sync quality. */
  rttMs: number;
  offsetMs: number;
  corrections: { seeks: number; rateAdjustments: number; last: string | null };
  /** Simulated network delay currently injected on this display (debug tool), ms. */
  simulatedLatencyMs: number;
  autoCorrect: boolean;
}

export interface DisplayView {
  clientId: string;
  connected: boolean;
  lastSeenServerMs: number;
  status: DisplayStatus | null;
  /** positionMs - expected(sampledAtServerMs). Positive = display is ahead. */
  driftMs: number | null;
  /** 95th percentile of |drift| over the last ~60 samples while playing. */
  p95AbsDriftMs: number | null;
}

export interface ServerToClient {
  'state': (s: { state: PlaybackState; serverNow: number }) => void;
  'displays': (d: { displays: DisplayView[]; serverNow: number }) => void;
  'clock:pong': (p: { t0: number; serverNow: number }) => void;
  'ack': (a: { seq: number; version: number }) => void;
  'log': (e: LogEntry) => void;
}

export interface ClientToServer {
  'hello': (h: { role: 'controller' } | { role: 'display'; clientId: string }) => void;
  'command': (c: Command) => void;
  'status': (s: DisplayStatus) => void;
  'clock:ping': (p: { t0: number }) => void;
}

export interface LogEntry {
  atServerMs: number;
  source: string;
  message: string;
}
