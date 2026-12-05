import type { Command, DisplayView, LogEntry, PlaybackState } from '../shared/protocol';
import { VIDEOS } from '../shared/protocol';
import { expectedPositionMs } from '../shared/sync';
import { connect, driftClass, fmt, fmtClock, fmtDrift, ServerClock } from './net';
import { drawNetwork, drawSpark } from './ui';

drawNetwork(document.getElementById('net') as unknown as SVGSVGElement);

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const socket = connect();
const clock = new ServerClock(socket);

let state: PlaybackState | null = null;
let displays: DisplayView[] = [];
let seq = 0;
const pending = new Map<number, number>(); // seq -> sent at (for ack latency)
let lastAckMs: number | null = null;

const setConn = (s: string, cls: string) => { const el = $('conn'); el.textContent = s; el.className = `tag ${cls}`; };
socket.on('connect', () => { setConn('connected', 'ok'); socket.emit('hello', { role: 'controller' }); });
socket.on('disconnect', (r) => setConn(`disconnected (${r})`, 'bad'));
socket.io.on('reconnect_attempt', (n) => setConn(`reconnecting… (${n})`, 'warn'));

socket.on('state', ({ state: s }) => { if (!state || s.version > state.version) state = s; syncControls(); });
socket.on('displays', ({ displays: d }) => { displays = d; record(); renderDisplays(); });
socket.on('ack', ({ seq: n }) => { const t = pending.get(n); if (t != null) { lastAckMs = Date.now() - t; pending.delete(n); } });
socket.on('log', (e) => addLog(e));

function send(c: Omit<Command, 'seq'>) {
  const cmd = { ...c, seq: ++seq } as Command;
  pending.set(cmd.seq, Date.now());
  socket.emit('command', cmd);
}

// ---------- controls
const select = $<HTMLSelectElement>('video');
for (const v of VIDEOS) select.add(new Option(v.title, v.id));
select.addEventListener('change', () => send({ type: 'select', videoId: select.value }));
$('play').addEventListener('click', () => send({ type: 'play' }));
$('pause').addEventListener('click', () => send({ type: 'pause' }));
$('restart').addEventListener('click', () => send({ type: 'restart' }));
const seekRange = $<HTMLInputElement>('seek');
let scrubbing = false;
seekRange.addEventListener('input', () => { scrubbing = true; $('seek-label').textContent = fmt(Number(seekRange.value)); });
seekRange.addEventListener('change', () => { scrubbing = false; send({ type: 'seek', positionMs: Number(seekRange.value) }); });
$('seek-go').addEventListener('click', () => {
  const s = Number($<HTMLInputElement>('seek-sec').value);
  if (Number.isFinite(s)) send({ type: 'seek', positionMs: s * 1000 });
});
$('open-display').addEventListener('click', () => openDisplay(displays.length + 1));

function syncControls() {
  if (!state) return;
  select.value = state.videoId;
  seekRange.max = String(state.durationMs ?? 600_000);
}

// ---------- display cards (drift history kept client-side from the 4 Hz display feed)
const HISTORY = 120; // 30 s at 4 Hz
const history = new Map<string, (number | null)[]>();
const spreadHistory: (number | null)[] = [];
let spreadNow: number | null = null;
let playingCount = 0;
const push = <T>(arr: T[], v: T) => { arr.push(v); if (arr.length > HISTORY) arr.shift(); };

function record() {
  const live: number[] = [];
  for (const d of displays) {
    const h = history.get(d.clientId) ?? [];
    const ok = d.connected && d.driftMs != null && d.status?.playback === 'playing';
    push(h, ok ? d.driftMs : null);
    history.set(d.clientId, h);
    if (ok) live.push(d.driftMs!);
  }
  playingCount = live.length;
  // The number that matters to a viewer: how far apart the screens are from each other.
  spreadNow = live.length >= 2 ? Math.max(...live) - Math.min(...live) : null;
  push(spreadHistory, spreadNow);
}

const cards = new Map<string, HTMLElement>();
function card(id: string): HTMLElement {
  let el = cards.get(id);
  if (el) return el;
  el = document.createElement('article');
  el.className = 'dcard';
  el.innerHTML = `
    <div class="who"><b>${esc(id)}</b><div class="tags"><span data-k="conn" class="tag"></span><span data-k="pb" class="tag"></span></div></div>
    <div class="drift"><span data-k="drift" class="v">–</span><span class="l">drift now<br><span data-k="p95">p95 –</span></span></div>
    <canvas></canvas>
    <div class="dstats">
      <div><small>Position</small><span data-k="pos">–</span></div>
      <div><small>Rate</small><span data-k="rate">–</span></div>
      <div><small>RTT</small><span data-k="rtt">–</span></div>
      <div><small>Seeks</small><span data-k="seeks">–</span></div>
      <div><small>Rate nudges</small><span data-k="nudges">–</span></div>
      <div><small>Auto-correct</small><span data-k="auto">–</span></div>
    </div>`;
  cards.set(id, el);
  return el;
}
const set = (el: HTMLElement, k: string, html: string, cls?: string) => {
  const t = el.querySelector<HTMLElement>(`[data-k="${k}"]`)!;
  if (t.innerHTML !== html) t.innerHTML = html;
  if (cls != null && t.className !== cls) t.className = cls;
};

function renderDisplays() {
  const grid = $('displays');
  if (displays.length === 0) {
    if (!grid.querySelector('.empty')) {
      grid.innerHTML = '<div class="empty">No displays yet. Open one here, or visit <code>/display/&lt;name&gt;</code> on any device.<br><button class="pill outline sm" id="empty-open">+ Open two displays</button></div>';
      $('empty-open').addEventListener('click', () => { openDisplay(1); openDisplay(2); });
      cards.clear();
    }
  } else {
    grid.querySelector('.empty')?.remove();
    const seen = new Set<string>();
    for (const d of displays) {
      seen.add(d.clientId);
      const el = card(d.clientId);
      if (el.parentElement !== grid) grid.appendChild(el);
      const s = d.status;
      el.classList.toggle('gone', !d.connected);
      set(el, 'conn', d.connected ? 'online' : `offline ${Math.round((Date.now() - d.lastSeenServerMs) / 1000)}s`, `tag ${d.connected ? 'ok' : 'bad'}`);
      set(el, 'pb', s ? s.playback : 'waiting', `tag ${!s ? 'muted' : s.playback === 'playing' ? 'brand' : s.playback === 'paused' ? 'muted' : (s.playback === 'loading' || s.playback === 'background') ? 'warn' : 'bad'}`);
      set(el, 'drift', fmtDrift(d.driftMs), `v ${driftClass(d.driftMs)}`);
      set(el, 'p95', d.p95AbsDriftMs == null ? 'p95 –' : `p95 ${Math.round(d.p95AbsDriftMs)} ms`);
      set(el, 'pos', s ? fmt(s.positionMs) : '–');
      set(el, 'rate', s ? `${s.playbackRate.toFixed(3)}x` : '–');
      set(el, 'rtt', s ? `${s.rttMs} ms${s.simulatedLatencyMs ? ` <span class="warn">+${s.simulatedLatencyMs}</span>` : ''}` : '–');
      set(el, 'seeks', s ? String(s.corrections.seeks) : '–');
      set(el, 'nudges', s ? String(s.corrections.rateAdjustments) : '–');
      set(el, 'auto', s ? (s.autoCorrect ? 'on' : '<span class="warn">off</span>') : '–');
      drawSpark(el.querySelector('canvas')!, history.get(d.clientId) ?? [], { slots: HISTORY });
    }
    for (const [id, el] of cards) if (!seen.has(id)) { el.remove(); cards.delete(id); history.delete(id); }
  }

  const sp = $('spread');
  sp.innerHTML = spreadNow == null ? '–' : `${Math.round(spreadNow)}<small>ms</small>`;
  sp.className = `val ${spreadNow == null ? '' : driftClass(spreadNow)}`;
  $('spread-n').textContent = `${playingCount} playing`;
  drawSpark($<HTMLCanvasElement>('spread-spark'), spreadHistory, { slots: HISTORY, positive: true });
}

function openDisplay(n: number) {
  window.open(`/display/screen-${n}`, `display-${n}`, `width=760,height=720,left=${40 + (n - 1) * 780},top=60`);
}

// ---------- log
function addLog(e: LogEntry) {
  const li = document.createElement('li');
  const t = new Date(e.atServerMs).toLocaleTimeString();
  li.innerHTML = `<span class="t">${t}</span><span class="s">${esc(e.source)}</span><span>${esc(e.message)}</span>`;
  const ul = $('log');
  ul.prepend(li);
  while (ul.children.length > 80) ul.lastChild?.remove();
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

// ---------- live session panel
function render() {
  if (state) {
    const exp = expectedPositionMs(state, clock.now());
    $('expected').textContent = fmtClock(exp);
    const mode = state.playing ? (state.anchorServerMs > clock.now() ? 'starting' : 'playing') : state.cause === 'ended' ? 'ended' : 'paused';
    const m = $('mode');
    if (m.textContent !== mode) { m.textContent = mode; m.className = `tag ${mode === 'playing' ? 'ok' : mode === 'starting' ? 'brand' : 'muted'}`; }
    $('version').textContent = `v${state.version} · ${state.cause}`;
    $('duration').textContent = fmt(state.durationMs);
    if (!scrubbing) { seekRange.value = String(Math.round(exp)); $('seek-label').textContent = fmt(exp); }
    seekRange.style.setProperty('--p', `${(Number(seekRange.value) / Number(seekRange.max || 1)) * 100}%`);
  }
  $('clock').textContent = clock.synced ? `clock rtt ${Math.round(clock.best.rttMs)} ms · offset ${Math.round(clock.best.offsetMs)} ms` : 'syncing clock…';
  $('ack').textContent = lastAckMs == null ? '–' : `${lastAckMs} ms`;
  requestAnimationFrame(render);
}
requestAnimationFrame(render);
