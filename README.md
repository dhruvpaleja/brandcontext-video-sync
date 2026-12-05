# Dual-App Video Sync

A Controller drives video playback on any number of Displays. One server clock keeps every screen on the same frame, and each screen corrects its own drift.

Built by Dhruv Paleja for the BrandContext assignment ("Dual-App Video Sync Challenge"). I used AI coding tools, as the brief allows. I made the design calls and measured everything below myself.

**Live:** https://brandcontext-video-sync-lw64.onrender.com (free tier, so the first load after a quiet spell can take ~30 s)

| Page | URL |
| --- | --- |
| Overview | `/` |
| Controller | `/controller` |
| Display | `/display/<any-name>`, e.g. `/display/screen-1` |

## Try it in 30 seconds

1. Open `/` and press **Open Controller + 2 Displays**. That opens three windows. Or open `/display/<name>` on a phone or another laptop.
2. Press **Play**. Both displays start on the same server instant. The Controller shows each display's drift live, plus the **screen-to-screen spread**.
3. Under any display, press **Freeze 2 s**, **Jump +0.4 s** or **Drop connection 5 s**, or add simulated network delay. Then watch it correct itself.

## Measured (Chrome, 5 Dec 2026, two displays on one machine)

| Scenario | Result |
| --- | --- |
| Steady state | p95 drift per display **11 ms** vs the server clock. The two screens were **2 ms** apart (p95), 3 ms at worst |
| Freeze 2 s (decoder stall) | Fell 2 s behind. Back inside 40 ms **0.7 s** after the freeze ended, with one hard seek |
| Jump +0.4 s | Rate dropped to ~0.95x. Back inside 40 ms in **2.8 s** and inside 12 ms in 4.6 s. No seek |
| 300 ms ± 150 ms simulated latency on one display | Spread stayed under 27 ms (median 14 ms) |
| Deployed on Render (Singapore), ~80 ms RTT from Mumbai | p95 drift **8 ms** per display, spread 1 ms (short sample) |
| Drop connection 5 s | Shown offline on the Controller. Rejoined under the same name with a fresh snapshot, and kept playing the whole time |

## Architecture

```
 Controller ──command──►  Server (authoritative)  ──state──►  Display 1..N
     ▲                    • playback state + version            │
     └──displays/log───── • server clock (ping/pong)  ◄─status──┘
                          • drift per display, p95
```

- **Server** (`server/index.ts`): Node, Express and Socket.IO. It owns the playback state and the clock. It accepts commands only from controllers, collects display status, computes drift and pushes a display table to controllers at 4 Hz. It also serves the built pages and the video files (with range requests).
- **Shared logic** (`shared/sync.ts`): pure functions for state transitions, expected position, drift, clock maths and the correction policy. Both sides use them, and they are unit-tested.
- **Clients** (`client/`): vanilla TypeScript built with Vite. No framework. The display loop is small, and I wanted every timing decision visible.

### The state is an anchor, not a ticking counter

```ts
{ videoId, playing, positionMs, anchorServerMs, durationMs, version, cause }

expected(now) = playing ? positionMs + max(0, now - anchorServerMs) : positionMs   // clamped to duration
```

Every command (select, play, pause, seek, restart) produces a new state with `version + 1`. Nothing ticks on the server. Any client can work out where playback should be at any server instant, and a client that missed messages only needs the latest snapshot. Each one gets that snapshot on every (re)connect.

### One clock

Each client runs NTP-style pings: `offset = serverNow - (t0 + rtt/2)`. It keeps the lowest-RTT sample of the last 10, sends a burst of 5 on connect, then one every 2 s. Every timestamp a client sends or compares is in server time.

### Scheduled starts

Play, restart and seek-while-playing set `anchorServerMs = now + 300 ms`. Displays park on the start frame and press play on that shared instant. They don't start in whatever order their packets arrived.

### Drift

A display reports `positionMs` together with `sampledAtServerMs`, and the server computes `drift = position - expected(sampledAtServerMs)`. So a status packet that arrives 800 ms late still measures the right thing: network delay is never counted as drift. Reports from an old state version are ignored.

### Correction policy (each display corrects itself)

Four times a second, each display takes the median of its last 5 drift samples, then:

| Drift | Action | Why |
| --- | --- | --- |
| ≤ 40 ms | nothing | About a frame. Touching the decoder costs more than it saves |
| 40 ms – 1 s | `playbackRate = 1 - drift/2500`, capped at ±8% | Invisible, no jump, and audio pitch is preserved |
| once nudging | keep going until ≤ 12 ms | Hysteresis. Without it, screens rest at the band edge and two of them can sit about 70 ms apart |
| > 1 s | hard seek to `expected + measuredSeekLatency`, then 2 s cooldown | A nudge would take more than 12 s. Seek latency is learned with an EMA on the `seeked` event |
| nudging > 15 s without converging | hard seek | Covers a slow decoder or a throttled tab |
| paused | exact seek if off by > 40 ms | No rate tricks needed |

The server never pushes corrections. Each display fixes itself against the shared clock, so one slow screen can't hold the others back, and the server stays simple.

### Imperfect networks

- Versioned state: stale or duplicate packets are dropped (`version <= current`).
- Full snapshot on every hello, so reconnects need no replay.
- Display identity comes from the URL (`/display/<id>`), so a reconnecting display keeps its row on the Controller. Offline displays stay visible (greyed out) for 5 minutes.
- Socket.IO ping interval and timeout are both 5 s, so dead peers show up fast.
- Hidden tabs: browsers throttle timers and video in background tabs. A hidden display reports `background` instead of polluting the drift stats, and snaps back onto the timeline when it becomes visible again.

## Debug tools (on every display)

Auto-correct on/off · Freeze 2 s · Jump +0.4 s · Drop connection 5 s · Simulated network delay (100/300/800 ms ± 50% jitter, applied to inbound state and to outbound status and pings)

## Trade-offs and what I'd do next

- **One server, in memory.** Simple to reason about. Next: Redis for state and the Socket.IO Redis adapter, for several instances and surviving restarts.
- **A single global session.** Next: rooms per session code, so many groups of screens can run at once.
- **Progressive MP4.** Works with any URL. Next: HLS, with buffer-aware starts so a display that hasn't buffered says so before the group presses play.
- **No auth.** Anyone with the link can control playback. Next: a session code and a controller token.
- **Muted autoplay.** Browsers block autoplay with sound, so displays start muted. There's an Unmute button and a tap-to-play fallback.
- **Videos.** Open films by the Blender Foundation (CC BY 3.0): *Sintel*, *Tears of Steel*, *Caminandes: Gran Dillama*. Each is cut to 3 minutes at 480p and served by this app, because public sample-video CDNs were slow or returning 403s.

## Run it

```bash
npm install
npm run dev        # server on :3001 + Vite on :5173 (open http://localhost:5173)
npm test           # 32 tests: sync logic + real Socket.IO integration
npm run build && npm start   # production: one process on $PORT (default 3001)
```

Node 20+.

## Deploy

`render.yaml` is included. It runs as one Node web service: `npm install --include=dev && npm run build`, then `npm start`. It needs a host that keeps WebSockets open (Render, Railway, Fly). Serverless platforms like Vercel won't work for the socket server.

## Tests

- `test/sync.test.ts`: expected position, every command transition, end-of-video handling, drift, clock maths, and the correction policy (deadband, proportional nudge, cap, hard seek, cooldown, hysteresis, fallback).
- `test/server.test.ts`: real server with real Socket.IO clients. Covers snapshots, versions and acks, drift at the reported server instant, stale versions ignored, identity kept across reconnects, controller-only commands, and the clock pong.
