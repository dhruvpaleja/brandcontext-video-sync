import type { DisplayPlayback, DisplayStatus, PlaybackState } from '../shared/protocol';
import { VIDEOS } from '../shared/protocol';
import { CORRECTION, decideCorrection, expectedPositionMs, median } from '../shared/sync';
import { connect, driftClass, fmt, fmtDrift, ServerClock } from './net';
import { drawSpark } from './ui';

// ---------- identity: /display/:id, ?id=, or a per-tab id kept in sessionStorage
function resolveId(): string {
  const fromPath = location.pathname.match(/^\/display\/([^/]+)/)?.[1];
  const fromQuery = new URLSearchParams(location.search).get('id');
  const stored = sessionStorage.getItem('displayId');
  const id = decodeURIComponent(fromPath ?? fromQuery ?? stored ?? `display-${Math.random().toString(36).slice(2, 6)}`);
  sessionStorage.setItem('displayId', id);
  return id;
}
const clientId = resolveId();
document.title = `${clientId} · Video Sync`;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const video = $<HTMLVideoElement>('video');
video.muted = true; // muted autoplay is allowed everywhere; the user can unmute
video.playsInline = true;
$('client-id').textContent = clientId;

// ---------- network simulator (debug): delays inbound state + outbound status/pings
let simLatency = 0;
let simJitter = 0;
const simDelay = () => (simLatency > 0 ? Math.max(0, simLatency + (Math.random() * 2 - 1) * simJitter) : 0);

const socket = connect();
const clock = new ServerClock(socket);
clock.delay = simDelay;

let state: PlaybackState | null = null;
let autoCorrect = true;
let playTimer: ReturnType<typeof setTimeout> | null = null;
let blocked = false;
let lastError: string | null = null;

// correction bookkeeping
const driftSamples: number[] = [];
let lastSeekAt = 0;
let rateCorrectionSince = 0;
let seekLatencyMs = 150; // EMA of how long a seek takes to land while playing
const corrections = { seeks: 0, rateAdjustments: 0, last: null as string | null };
let smoothedDrift: number | null = null;
let stallUntil = 0;

// ---------- connection
const setConn = (s: string, cls: string) => { const el = $('conn'); el.textContent = s; el.className = `tag ${cls}`; };
socket.on('connect', () => { setConn('connected', 'ok'); socket.emit('hello', { role: 'display', clientId }); });
socket.on('disconnect', (r) => setConn(`disconnected (${r})`, 'bad'));
socket.io.on('reconnect_attempt', (n) => setConn(`reconnecting… (${n})`, 'warn'));

socket.on('state', ({ state: s }) => {
  const d = simDelay();
  d > 0 ? setTimeout(() => onState(s), d) : onState(s);
});

function onState(s: PlaybackState) {
  if (state && s.version <= state.version) return; // stale or duplicate (e.g. delayed packet arriving late)
  const prev = state;
  state = s;
  driftSamples.length = 0;
  rateCorrectionSince = 0;
  if (!prev || prev.videoId !== s.videoId) loadVideo(s.videoId);
  reconcile();
}

function loadVideo(videoId: string) {
  const v = VIDEOS.find((x) => x.id === videoId);
  if (!v) return;
  lastError = null;
  video.src = v.url;
  video.load();
  $('video-title').textContent = v.title;
}

/** Bring the element in line with the authoritative state (called on every new state and after metadata loads). */
function reconcile() {
  if (!state) return;
  if (playTimer) { clearTimeout(playTimer); playTimer = null; }
  video.playbackRate = 1;
  if (video.readyState < HTMLMediaElement.HAVE_METADATA) return; // 'loadedmetadata' will call us again

  const now = clock.now();
  const expected = expectedPositionMs(state, now);
  const offBy = video.currentTime * 1000 - expected;

  if (!state.playing) {
    video.pause();
    if (Math.abs(offBy) > CORRECTION.deadbandMs) video.currentTime = expected / 1000;
    return;
  }

  const waitMs = state.anchorServerMs - now;
  if (waitMs > 15) {
    // Scheduled start: park on the start frame, then press play on the shared instant.
    video.pause();
    video.currentTime = state.positionMs / 1000;
    playTimer = setTimeout(() => { playTimer = null; startPlayback(); }, waitMs);
  } else {
    if (Math.abs(offBy) > CORRECTION.deadbandMs) video.currentTime = (expected + seekLatencyMs) / 1000;
    startPlayback();
  }
}

function startPlayback() {
  video.play().then(() => { blocked = false; }).catch((e: Error) => {
    if (e.name === 'NotAllowedError') blocked = true; // autoplay policy: wait for a tap
    else if (e.name !== 'AbortError') lastError = e.message;
  });
}

video.addEventListener('loadedmetadata', reconcile);
// Coming back from a hidden tab: throw away stale samples and snap straight back onto the timeline.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  driftSamples.length = 0;
  rateCorrectionSince = 0;
  lastSeekAt = 0;
  reconcile();
});
video.addEventListener('error', () => { lastError = video.error?.message || `media error ${video.error?.code}`; });
video.addEventListener('ended', () => { /* server parks the session at the end on its own */ });

function playbackState(): DisplayPlayback {
  if (lastError) return 'error';
  if (blocked) return 'blocked';
  if (document.hidden) return 'background'; // browsers throttle hidden tabs: don't report that as drift
  if (video.ended) return 'ended';
  if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || video.seeking) return 'loading';
  return video.paused ? 'paused' : 'playing';
}

// ---------- drift measurement + correction loop (4 Hz)
function measureAndCorrect() {
  if (!state || !clock.synced) { smoothedDrift = null; return; }
  const pb = playbackState();
  if (pb !== 'playing' && pb !== 'paused') { smoothedDrift = null; return; }
  if (playTimer) { smoothedDrift = null; return; } // waiting for the scheduled start
  if (Date.now() < stallUntil) return; // simulated freeze in progress: let the drift build up

  // Element disagrees with the session (paused by the OS/browser, or playing when it shouldn't): fix the mode first.
  if (state.playing && pb === 'paused' && expectedPositionMs(state, clock.now()) < (state.durationMs ?? Infinity)) { startPlayback(); return; }
  if (!state.playing && pb === 'playing') { video.pause(); return; }

  const now = clock.now();
  const expected = expectedPositionMs(state, now);
  driftSamples.push(video.currentTime * 1000 - expected);
  if (driftSamples.length > CORRECTION.medianWindow) driftSamples.shift();
  smoothedDrift = median(driftSamples);
  if (!autoCorrect) { video.playbackRate = 1; return; }
  if (driftSamples.length < 3) return; // need a few samples before acting

  const action = decideCorrection({
    playing: state.playing,
    driftMs: smoothedDrift, expectedMs: expected, now: Date.now(), lastSeekAt, rateCorrectionSince, seekLatencyMs,
  });

  if (action.kind === 'seek') {
    const target = action.toMs;
    const before = performance.now();
    video.playbackRate = 1;
    video.currentTime = target / 1000;
    lastSeekAt = Date.now();
    rateCorrectionSince = 0;
    driftSamples.length = 0;
    corrections.seeks++;
    corrections.last = `seek (${action.reason})`;
    if (state.playing) {
      // Learn the real cost of a seek so the next one aims further ahead.
      video.addEventListener('seeked', () => {
        const took = performance.now() - before;
        seekLatencyMs = Math.round(0.7 * seekLatencyMs + 0.3 * Math.min(1500, took));
      }, { once: true });
    }
  } else if (action.kind === 'rate') {
    if (video.playbackRate === 1) { corrections.rateAdjustments++; rateCorrectionSince = Date.now(); }
    video.playbackRate = action.rate;
    corrections.last = `rate ${action.rate.toFixed(3)}x (drift ${Math.round(smoothedDrift)} ms)`;
  } else {
    video.playbackRate = 1;
    rateCorrectionSince = 0;
  }
}

// ---------- status reports (2 Hz)
function sendStatus() {
  if (!socket.connected || !state) return;
  const status: DisplayStatus = {
    clientId,
    videoId: state.videoId,
    version: state.version,
    playback: playbackState(),
    positionMs: Math.round(video.currentTime * 1000),
    sampledAtServerMs: Math.round(clock.now()),
    playbackRate: video.playbackRate,
    durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : null,
    rttMs: Math.round(clock.best.rttMs),
    offsetMs: Math.round(clock.best.offsetMs),
    corrections: { ...corrections },
    simulatedLatencyMs: simLatency,
    autoCorrect,
  };
  const d = simDelay();
  d > 0 ? setTimeout(() => socket.emit('status', status), d) : socket.emit('status', status);
}

// drift history for the on-screen sparkline (30 s at 4 Hz)
const driftHistory: (number | null)[] = [];
setInterval(() => {
  measureAndCorrect();
  const pb = playbackState();
  driftHistory.push(pb === 'playing' ? smoothedDrift : null);
  if (driftHistory.length > 120) driftHistory.shift();
  drawSpark($<HTMLCanvasElement>('spark'), driftHistory, { slots: 120 });
}, 250);
setInterval(sendStatus, 500);

// ---------- on-screen diagnostics
function render() {
  const pb = playbackState();
  const exp = state ? expectedPositionMs(state, clock.now()) : null;
  $('pb').textContent = pb;
  $('pb').className = `tag ${pb === 'playing' ? 'brand' : pb === 'paused' ? 'muted' : pb === 'loading' ? 'warn' : 'bad'}`;
  $('local').textContent = fmt(video.currentTime * 1000);
  $('expected').textContent = fmt(exp);
  const dr = $('drift');
  dr.textContent = fmtDrift(smoothedDrift);
  dr.className = `v ${driftClass(smoothedDrift)}`;
  $('rate').textContent = `${video.playbackRate.toFixed(3)}x`;
  $('version').textContent = state ? `v${state.version}` : '–';
  $('clock').textContent = clock.synced ? `rtt ${Math.round(clock.best.rttMs)} ms` : 'syncing…';
  $('corr').textContent = `${corrections.seeks} seeks · ${corrections.rateAdjustments} nudges`;
  $('last').textContent = corrections.last ?? '–';
  $('err').textContent = lastError ?? '';
  $('tap').hidden = !blocked;
  requestAnimationFrame(render);
}
requestAnimationFrame(render);

// ---------- debug controls
$('tap').addEventListener('click', () => { blocked = false; reconcile(); });
$('unmute').addEventListener('click', () => { video.muted = !video.muted; $('unmute').textContent = video.muted ? '🔇 Unmute' : '🔊 Mute'; });
$<HTMLInputElement>('auto').addEventListener('change', (e) => { autoCorrect = (e.target as HTMLInputElement).checked; if (!autoCorrect) video.playbackRate = 1; });
$('stall').addEventListener('click', () => {
  // Simulate a decoder hiccup / tab throttling: freeze locally for 2 s without telling anyone.
  if (video.paused) return;
  stallUntil = Date.now() + 2000;
  video.pause();
  setTimeout(() => { if (state?.playing) startPlayback(); }, 2000);
});
$('jump').addEventListener('click', () => { video.currentTime += 0.4; }); // small drift: should be fixed by rate nudging
$('drop').addEventListener('click', () => { socket.disconnect(); setTimeout(() => socket.connect(), 5000); });
const lat = $<HTMLSelectElement>('latency');
lat.addEventListener('change', () => { simLatency = Number(lat.value); simJitter = simLatency / 2; clock.burst(); });
