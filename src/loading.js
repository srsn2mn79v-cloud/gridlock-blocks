// Start-up progress bar. The game builds the whole city synchronously, so main.js calls `await tick(label)` at the
// start of each big stage: that moves the bar and lets the browser paint before the stage blocks the page.
//
// The bar is sized by TIME, not by guesswork: every stage has a weight equal to how long it usually takes, so the bar
// is where you are in the wait. Weights start from measured defaults and are replaced by what this device actually
// took on its last start-up (localStorage), so a slow phone gets its own proportions.
//
// While a stage runs the page cannot run JavaScript, so the bar cannot be updated from here. Instead each tick starts a
// CSS transform transition towards the end of the stage that lasts as long as the stage is expected to; transforms run
// on the compositor, so the bar keeps gliding through the blocking work instead of freezing and then jumping.
const $ = id => document.getElementById(id);
const t0 = performance.now();
const KEY = 'gridlock-load-v3';

// [label, typical seconds]. Order matters: it is the order main.js ticks them in.
const STAGES = [
  ['Building the city streets...', 6.1],
  ['Laying roads...', 11],
  ['Paving sidewalks...', 12.5],
  ['Raising buildings and trees...', 1.5],
  ['Shaping the terrain...', 10.7],
  ['Placing signs and rivers...', 1.6],
  ['Adding traffic and pedestrians...', 10.2],
  ['Setting up the world...', 0.5],
  ['Tuning the engine...', 0.4],
  ['Compiling shaders...', 0.8],
];
const index = new Map(STAGES.map((s, i) => [s[0], i]));

let secs = STAGES.map(s => s[1]);
try {
  const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
  if (Array.isArray(saved) && saved.length === STAGES.length && saved.every(v => v > 0 && isFinite(v))) secs = saved;
} catch (e) { /* private mode: keep the defaults */ }
const total = () => secs.reduce((a, b) => a + b, 0);
const startOf = i => secs.slice(0, i).reduce((a, b) => a + b, 0) / total();

const marks = [];                       // [stage index, performance.now()] for each tick, to learn this device's timings
let hiddenDuringLoad = false;           // a backgrounded tab pauses frames, which would make the timings meaningless
document.addEventListener('visibilitychange', () => { if (document.hidden) hiddenDuringLoad = true; });

export function tick(label) {
  const box = $('loading'); if (!box) return Promise.resolve();
  const i = index.has(label) ? index.get(label) : -1;
  const bar = $('loadingBar'), lab = $('loadingLabel'), pct = $('loadingPct');
  lab.textContent = label;
  if (i >= 0) {
    marks.push([i, performance.now()]);
    pct.textContent = 'Step ' + (i + 1) + ' of ' + STAGES.length;
    const from = startOf(i), to = startOf(i + 1) || 1;
    // jump to where this stage starts (never backwards: the last glide stopped short of it), then glide towards its end
    // over a little longer than it is expected to take; the ease-out means it slows down instead of hitting a wall.
    bar.style.transition = 'none';
    bar.style.transform = 'scaleX(' + from + ')';
    void bar.offsetWidth;
    bar.style.transition = 'transform ' + Math.round(secs[i] * 1250) + 'ms cubic-bezier(.2,.7,.3,1)';
    bar.style.transform = 'scaleX(' + (from + (to - from) * 0.92) + ')';
  }
  return new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
}

export function loadingDone() {
  const box = $('loading'); if (!box) return;
  const bar = $('loadingBar');
  bar.style.transition = 'transform .3s ease-out'; bar.style.transform = 'scaleX(1)';
  $('loadingPct').textContent = 'Done';
  box.classList.add('done');
  setTimeout(() => box.remove(), 600);
  const now = performance.now();
  try {
    const took = STAGES.map(() => 0);
    marks.forEach(([i, t], k) => { took[i] += ((k + 1 < marks.length ? marks[k + 1][1] : now) - t) / 1000; });
    if (!hiddenDuringLoad && took.every(v => v > 0)) {
      // blend with the previous run so one odd start-up does not throw the bar off
      const first = !localStorage.getItem(KEY);
      const next = took.map((v, i) => Math.max(0.05, Math.min(120, first ? v : (secs[i] + v) / 2)));
      localStorage.setItem(KEY, JSON.stringify(next.map(v => Math.round(v * 100) / 100)));
    }
    if (/[?&]perf\b/.test(location.search)) console.info('start-up stages (s): ' + STAGES.map((s, i) => s[0].replace(/\.+$/, '') + ' ' + took[i].toFixed(1)).join(' | '));
    console.info('start-up ' + Math.round(now - t0) + ' ms');
  } catch (e) { /* ignore */ }
}
