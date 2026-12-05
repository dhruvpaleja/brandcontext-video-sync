// Integration tests: real server, real Socket.IO clients standing in for the Controller and Displays.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { io as ioc, type Socket } from 'socket.io-client';
import type { DisplayStatus, DisplayView, PlaybackState } from '../shared/protocol';
import { expectedPositionMs } from '../shared/sync';
import { createApp } from '../server/index';

let app: ReturnType<typeof createApp>;
let url = '';
const sockets: Socket[] = [];

beforeAll(async () => {
  app = createApp();
  await new Promise<void>((r) => app.http.listen(0, r));
  url = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
});
afterAll(() => { sockets.forEach((s) => s.close()); app.close(); });

function client(): Socket {
  const s = ioc(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(s);
  return s;
}
const next = <T>(s: Socket, ev: string, pred: (x: T) => boolean = () => true) =>
  new Promise<T>((resolve) => { const h = (x: T) => { if (pred(x)) { s.off(ev, h); resolve(x); } }; s.on(ev, h); });

function status(state: PlaybackState, clientId: string, positionMs: number, sampledAtServerMs: number, over: Partial<DisplayStatus> = {}): DisplayStatus {
  return {
    clientId, videoId: state.videoId, version: state.version, playback: state.playing ? 'playing' : 'paused', positionMs, sampledAtServerMs,
    playbackRate: 1, durationMs: 600_000, rttMs: 5, offsetMs: 0, corrections: { seeks: 0, rateAdjustments: 0, last: null }, simulatedLatencyMs: 0, autoCorrect: true, ...over,
  };
}

describe('coordination server', () => {
  it('sends a full snapshot on hello, applies commands with increasing versions, and acks them', async () => {
    const ctl = client();
    const first = next<{ state: PlaybackState }>(ctl, 'state');
    ctl.emit('hello', { role: 'controller' });
    const v0 = (await first).state.version;

    const played = next<{ state: PlaybackState }>(ctl, 'state', (m) => m.state.version > v0);
    const ack = next<{ seq: number; version: number }>(ctl, 'ack');
    ctl.emit('command', { type: 'play', seq: 7 });
    const s = (await played).state;
    expect(s.playing).toBe(true);
    expect(s.version).toBe(v0 + 1);
    expect(await ack).toEqual({ seq: 7, version: v0 + 1 });
  });

  it('computes display drift against the expected position at the reported server instant', async () => {
    const d = client();
    const ctl = client();
    const snap = next<{ state: PlaybackState }>(d, 'state');
    d.emit('hello', { role: 'display', clientId: 'screen-a' });
    ctl.emit('hello', { role: 'controller' });
    let state = (await snap).state;
    // the server learns the duration from the first status -> version bump; use the latest state
    d.emit('status', status(state, 'screen-a', 0, Date.now()));
    state = (await next<{ state: PlaybackState }>(d, 'state', (m) => m.state.durationMs != null)).state;

    const at = Math.max(Date.now(), state.anchorServerMs) + 50;
    const exp = expectedPositionMs(state, at);
    d.emit('status', status(state, 'screen-a', exp + 120, at)); // 120 ms ahead
    const view = await next<{ displays: DisplayView[] }>(ctl, 'displays', (m) => m.displays.some((x) => x.clientId === 'screen-a' && x.driftMs != null));
    const row = view.displays.find((x) => x.clientId === 'screen-a')!;
    expect(row.connected).toBe(true);
    expect(row.driftMs).toBe(120);
  });

  it('ignores drift from a display still on an old state version', async () => {
    const d = client();
    const ctl = client();
    d.emit('hello', { role: 'display', clientId: 'screen-old' });
    ctl.emit('hello', { role: 'controller' });
    const s = app.getState();
    d.emit('status', status({ ...s, version: s.version - 1 }, 'screen-old', 999_999, Date.now()));
    const view = await next<{ displays: DisplayView[] }>(ctl, 'displays', (m) => m.displays.some((x) => x.clientId === 'screen-old' && x.status != null));
    expect(view.displays.find((x) => x.clientId === 'screen-old')!.driftMs).toBeNull();
  });

  it('keeps a display identity across reconnects and marks it offline in between', async () => {
    const ctl = client();
    ctl.emit('hello', { role: 'controller' });
    const d1 = client();
    d1.emit('hello', { role: 'display', clientId: 'screen-r' });
    await next<{ displays: DisplayView[] }>(ctl, 'displays', (m) => m.displays.some((x) => x.clientId === 'screen-r' && x.connected));
    d1.close();
    await next<{ displays: DisplayView[] }>(ctl, 'displays', (m) => m.displays.some((x) => x.clientId === 'screen-r' && !x.connected));
    const d2 = client();
    const snap = next<{ state: PlaybackState }>(d2, 'state');
    d2.emit('hello', { role: 'display', clientId: 'screen-r' });
    expect((await snap).state.version).toBe(app.getState().version); // fresh snapshot on reconnect
    const v = await next<{ displays: DisplayView[] }>(ctl, 'displays', (m) => m.displays.some((x) => x.clientId === 'screen-r' && x.connected));
    expect(v.displays.filter((x) => x.clientId === 'screen-r')).toHaveLength(1);
  });

  it('only controllers can send commands', async () => {
    const d = client();
    d.emit('hello', { role: 'display', clientId: 'screen-x' });
    await next(d, 'state');
    const before = app.getState().version;
    d.emit('command', { type: 'pause', seq: 1 });
    await new Promise((r) => setTimeout(r, 150));
    expect(app.getState().version).toBe(before);
  });

  it('answers clock pings with the server time', async () => {
    const c = client();
    const t0 = Date.now();
    const pong = next<{ t0: number; serverNow: number }>(c, 'clock:pong');
    c.emit('clock:ping', { t0 });
    const p = await pong;
    expect(p.t0).toBe(t0);
    expect(Math.abs(p.serverNow - Date.now())).toBeLessThan(1000);
  });
});
