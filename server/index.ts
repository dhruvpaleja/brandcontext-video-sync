// Authoritative coordination server: owns the playback state and the server clock,
// relays commands from the Controller, collects Display status, computes drift.
import express from 'express';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { Server } from 'socket.io';
import type { ClientToServer, DisplayStatus, DisplayView, LogEntry, PlaybackState, ServerToClient } from '../shared/protocol';
import { VIDEOS } from '../shared/protocol';
import { applyCommand, driftMs, initialState, percentile, settleEnded } from '../shared/sync';

const PORT = Number(process.env.PORT ?? 3001);
const DISPLAY_FORGET_MS = 5 * 60_000; // keep a disconnected display visible (greyed) for 5 min
const DRIFT_WINDOW = 60; // ~30 s of samples at 2 Hz

interface DisplayRecord {
  clientId: string;
  sockets: Set<string>;
  lastSeenServerMs: number;
  status: DisplayStatus | null;
  driftMs: number | null;
  driftWindow: number[];
  lastSeeks: number;
  lastRateAdjust: number;
}

export function createApp() {
  const app = express();
  const http = createServer(app);
  const io = new Server<ClientToServer, ServerToClient>(http, {
    cors: { origin: true },
    // Faster dead-peer detection than the 20 s+25 s default; still tolerant of a slow mobile link.
    pingInterval: 5000,
    pingTimeout: 5000,
  });

  let state: PlaybackState = initialState(VIDEOS[0]!.id, Date.now());
  const displays = new Map<string, DisplayRecord>();
  const logs: LogEntry[] = [];

  const log = (source: string, message: string) => {
    const e = { atServerMs: Date.now(), source, message };
    logs.push(e);
    if (logs.length > 200) logs.shift();
    io.to('controllers').emit('log', e);
    console.log(`[${source}] ${message}`);
  };

  const broadcastState = () => io.emit('state', { state, serverNow: Date.now() });

  const view = (): DisplayView[] =>
    [...displays.values()]
      .sort((a, b) => a.clientId.localeCompare(b.clientId))
      .map((d) => ({
        clientId: d.clientId,
        connected: d.sockets.size > 0,
        lastSeenServerMs: d.lastSeenServerMs,
        status: d.status,
        driftMs: d.driftMs,
        p95AbsDriftMs: percentile(d.driftWindow.map(Math.abs), 95),
      }));

  io.on('connection', (socket) => {
    let role: 'controller' | 'display' | null = null;
    let clientId: string | null = null;

    socket.on('clock:ping', ({ t0 }) => socket.emit('clock:pong', { t0, serverNow: Date.now() }));

    socket.on('hello', (h) => {
      if (h.role === 'controller') {
        role = 'controller';
        socket.join('controllers');
        for (const e of logs.slice(-50)) socket.emit('log', e);
        log('server', `controller connected (${socket.id.slice(0, 6)})`);
      } else {
        role = 'display';
        clientId = String(h.clientId).slice(0, 40) || socket.id;
        const rec = displays.get(clientId) ?? {
          clientId, sockets: new Set<string>(), lastSeenServerMs: Date.now(), status: null, driftMs: null, driftWindow: [], lastSeeks: 0, lastRateAdjust: 0,
        };
        const reconnect = displays.has(clientId);
        rec.sockets.add(socket.id);
        rec.lastSeenServerMs = Date.now();
        displays.set(clientId, rec);
        log(clientId, reconnect ? 'reconnected' : 'connected');
      }
      // Every client gets the full snapshot on (re)connect, so nothing depends on having seen earlier events.
      socket.emit('state', { state, serverNow: Date.now() });
    });

    socket.on('command', (c) => {
      if (role !== 'controller') return;
      const next = applyCommand(state, c, Date.now(), VIDEOS.map((v) => v.id));
      if (next) {
        state = next;
        broadcastState();
        const detail = c.type === 'seek' ? ` to ${(state.positionMs / 1000).toFixed(1)}s` : c.type === 'select' ? ` ${state.videoId}` : '';
        log('controller', `${c.type}${detail} -> v${state.version}`);
        for (const d of displays.values()) d.driftWindow = []; // new timeline: old drift stats are meaningless
      }
      socket.emit('ack', { seq: c.seq, version: state.version });
    });

    socket.on('status', (s) => {
      if (role !== 'display' || !clientId) return;
      const rec = displays.get(clientId);
      if (!rec) return;
      rec.status = s;
      rec.lastSeenServerMs = Date.now();

      // Learn the duration from the first display that knows it.
      if (s.videoId === state.videoId && s.durationMs && state.durationMs == null) {
        state = { ...state, durationMs: Math.round(s.durationMs), version: state.version + 1, cause: 'duration' };
        broadcastState();
      }

      // Drift only means something when the display is on the current video and version.
      if (s.videoId === state.videoId && s.version === state.version && (s.playback === 'playing' || s.playback === 'paused')) {
        rec.driftMs = Math.round(driftMs(state, s.positionMs, s.sampledAtServerMs));
        if (state.playing && s.playback === 'playing') {
          rec.driftWindow.push(rec.driftMs);
          if (rec.driftWindow.length > DRIFT_WINDOW) rec.driftWindow.shift();
        }
      } else {
        rec.driftMs = null;
      }

      if (s.corrections.seeks > rec.lastSeeks && s.corrections.last) log(clientId, `auto-correct: ${s.corrections.last}`);
      rec.lastSeeks = s.corrections.seeks;
      rec.lastRateAdjust = s.corrections.rateAdjustments;
    });

    socket.on('disconnect', (reason) => {
      if (role === 'display' && clientId) {
        const rec = displays.get(clientId);
        rec?.sockets.delete(socket.id);
        if (rec && rec.sockets.size === 0) {
          rec.driftMs = null;
          log(clientId, `disconnected (${reason})`);
        }
      } else if (role === 'controller') {
        log('server', `controller disconnected (${reason})`);
      }
    });
  });

  // 4 Hz: push display table to controllers, park the session when the video ends, forget stale displays.
  const tick = setInterval(() => {
    const now = Date.now();
    const ended = settleEnded(state, now);
    if (ended) {
      state = ended;
      broadcastState();
      log('server', `reached end -> paused (v${state.version})`);
    }
    for (const [id, d] of displays) if (d.sockets.size === 0 && now - d.lastSeenServerMs > DISPLAY_FORGET_MS) displays.delete(id);
    io.to('controllers').emit('displays', { displays: view(), serverNow: now });
  }, 250);

  app.get('/healthz', (_req, res) => res.json({ ok: true, version: state.version, displays: displays.size }));
  app.get('/api/state', (_req, res) => res.json({ state, serverNow: Date.now(), displays: view() }));

  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  app.use('/media', express.static(join(root, 'media'), { maxAge: '7d', acceptRanges: true }));

  const dist = join(root, 'dist');
  if (existsSync(dist)) {
    app.use(express.static(dist, { index: false }));
    app.get('/', (_req, res) => res.sendFile(join(dist, 'index.html')));
    app.get('/controller', (_req, res) => res.sendFile(join(dist, 'controller.html')));
    app.get(['/display', '/display/:id'], (_req, res) => res.sendFile(join(dist, 'display.html')));
  }

  return { http, io, close: () => { clearInterval(tick); io.close(); http.close(); }, getState: () => state };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { http } = createApp();
  http.listen(PORT, () => console.log(`sync server on :${PORT}`));
}
