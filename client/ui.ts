// Shared UI bits: the dot-network background (a nod to brandcontext.ai's hero) and drift sparklines.

/** Deterministic constellation of dots and links, drawn into an <svg class="net">. */
export function drawNetwork(svg: SVGSVGElement | null, count = 70) {
  if (!svg) return;
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pts = Array.from({ length: count }, () => [rnd() * 1400, rnd() * 820] as const);
  let d = '';
  pts.forEach(([x, y], i) => pts.slice(i + 1).forEach(([a, b]) => {
    if (Math.hypot(x - a, y - b) < 150) d += `M${x.toFixed(0)} ${y.toFixed(0)}L${a.toFixed(0)} ${b.toFixed(0)}`;
  }));
  svg.setAttribute('viewBox', '0 0 1400 820');
  svg.setAttribute('preserveAspectRatio', 'xMidYMid slice');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = `<path d="${d}" stroke="rgba(67,56,224,.10)" stroke-width="1" fill="none"/>` +
    pts.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="6" fill="rgba(67,56,224,.05)"/><circle cx="${x}" cy="${y}" r="2.4" fill="rgba(67,56,224,.28)"/>`).join('');
}

const SEVERITY = { ok: '#0f9d6b', warn: '#c98a12', bad: '#d4364b' };
const SEVERITY_NIGHT = { ok: '#3fd69a', warn: '#f5b546', bad: '#ff6b7d' };

/**
 * Drift sparkline. Shades the ±band (the "in sync" deadband), draws a zero line and the series.
 * `positive` mode (for spread, which is never negative) puts 0 at the bottom.
 */
export function drawSpark(
  cv: HTMLCanvasElement,
  vals: (number | null)[],
  opts: { night?: boolean; slots?: number; band?: number; positive?: boolean; cap?: number } = {},
) {
  const { night = false, slots = vals.length, band = 40, positive = false, cap = 1500 } = opts;
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const g = cv.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);

  const finite = vals.filter((v): v is number => v != null);
  const peak = Math.min(cap, Math.max(band * 3, ...finite.map(Math.abs)) * 1.15);
  const pad = 4;
  const y = (v: number) => {
    const c = Math.max(positive ? 0 : -peak, Math.min(peak, v));
    return positive ? h - pad - (c / peak) * (h - pad * 2) : h / 2 - (c / peak) * (h / 2 - pad);
  };

  g.fillStyle = night ? 'rgba(157,151,255,.13)' : 'rgba(67,56,224,.07)';
  const top = y(band), bottom = positive ? y(0) : y(-band);
  g.fillRect(0, top, w, bottom - top);

  g.strokeStyle = night ? 'rgba(170,165,255,.28)' : 'rgba(14,15,19,.14)';
  g.setLineDash([3, 4]);
  g.lineWidth = 1;
  g.beginPath(); g.moveTo(0, y(0) + 0.5); g.lineTo(w, y(0) + 0.5); g.stroke();
  g.setLineDash([]);

  const step = w / Math.max(1, slots - 1);
  const x0 = w - (vals.length - 1) * step;
  g.strokeStyle = night ? '#9d97ff' : '#4338e0';
  g.lineWidth = 1.6;
  g.lineJoin = 'round';
  g.beginPath();
  let pen = false;
  vals.forEach((v, i) => {
    if (v == null) { pen = false; return; }
    const px = x0 + i * step, py = y(v);
    pen ? g.lineTo(px, py) : g.moveTo(px, py);
    pen = true;
  });
  g.stroke();

  const last = vals[vals.length - 1];
  if (last != null) {
    const a = Math.abs(last);
    const pal = night ? SEVERITY_NIGHT : SEVERITY;
    g.fillStyle = a <= band ? pal.ok : a <= 250 ? pal.warn : pal.bad;
    g.beginPath(); g.arc(x0 + (vals.length - 1) * step, y(last), 3.2, 0, Math.PI * 2); g.fill();
  }
}
