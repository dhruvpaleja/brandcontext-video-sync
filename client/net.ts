// Client-side connection + server-clock estimate, used by both Controller and Display.
import { io, type Socket } from 'socket.io-client';
import type { ClientToServer, ServerToClient } from '../shared/protocol';
import { bestClock, clockSample, type ClockSample } from '../shared/sync';

export type SyncSocket = Socket<ServerToClient, ClientToServer>;

export function connect(): SyncSocket {
  // Same origin in production; Vite dev server proxies /socket.io to :3001.
  return io({ transports: ['websocket', 'polling'], reconnectionDelay: 500, reconnectionDelayMax: 3000 });
}

/**
 * Keeps an estimate of (serverClock - localClock). Burst of pings on connect, then one every 2 s;
 * the estimate uses the lowest-RTT sample of the last 10.
 */
export class ServerClock {
  private samples: ClockSample[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Optional extra one-way delay injected by the display's network simulator. */
  delay: () => number = () => 0;

  constructor(private socket: SyncSocket) {
    socket.on('clock:pong', ({ t0, serverNow }) => {
      const d = this.delay();
      const handle = () => {
        this.samples.push(clockSample(t0, serverNow, Date.now()));
        if (this.samples.length > 10) this.samples.shift();
      };
      d > 0 ? setTimeout(handle, d) : handle();
    });
    socket.on('connect', () => this.burst());
    this.timer = setInterval(() => this.ping(), 2000);
  }

  private ping() {
    if (!this.socket.connected) return;
    const d = this.delay();
    const t0 = Date.now();
    const send = () => this.socket.emit('clock:ping', { t0 });
    d > 0 ? setTimeout(send, d) : send();
  }

  burst() {
    this.samples = [];
    for (let i = 0; i < 5; i++) setTimeout(() => this.ping(), i * 120);
  }

  get best(): ClockSample { return bestClock(this.samples) ?? { rttMs: 0, offsetMs: 0 }; }
  get synced(): boolean { return this.samples.length > 0; }
  now(): number { return Date.now() + this.best.offsetMs; }
  stop() { if (this.timer) clearInterval(this.timer); }
}

export const fmt = (ms: number | null | undefined) => (ms == null ? '–' : `${(ms / 1000).toFixed(2)}s`);
export const fmtDrift = (ms: number | null | undefined) => (ms == null ? '–' : `${ms > 0 ? '+' : ''}${Math.round(ms)} ms`);
export const driftClass = (ms: number | null | undefined) => (ms == null ? 'muted' : Math.abs(ms) <= 40 ? 'ok' : Math.abs(ms) <= 250 ? 'warn' : 'bad');
/** Big clock face: m:ss.cc */
export const fmtClock = (ms: number | null | undefined) => {
  if (ms == null) return '–:––.––';
  const t = Math.max(0, ms) / 1000;
  return `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, '0')}`;
};
