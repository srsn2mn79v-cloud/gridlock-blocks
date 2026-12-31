// The signs on the map. Every marker has a kind `k`; the same drawing is used on the small map, on the city map and in its legend, so they always match.
// Three shapes: a round pin (places), a square sign (metro stations) and a flag planted where a race starts.

export const LEGEND = [
  ['Position', [['you', 'You'], ['mycar', 'Your car'], ['route', 'Route to follow'], ['pickup', 'Pick up passenger'], ['dropoff', 'Drop off passenger'], ['busnext', 'Next bus stop'], ['checkpoint', 'Next checkpoint'], ['checkpoint2', 'Checkpoint after that']]],
  ['Races', [['race-drag', 'Drag race'], ['race-drift', 'Drift race'], ['race-circuit', 'Circuit race'], ['race-sprint', 'Sprint race']]],
  ['Getting around', [['metro', 'Metro station'], ['taxi', 'Taxi stand'], ['busstop', 'Bus stop'], ['depot', 'Bus depot'], ['airport', 'Airport'], ['tunnel', 'Tunnel entrance']]],
  ['For your car', [['fuel', 'Fuel station'], ['dealer', 'Car dealer'], ['perf', 'Performance shop'], ['paint', 'Paint shop'], ['tuning', 'Tuning shop'], ['body', 'Body shop']]],
  ['Homes', [['apt-own', 'Your apartment'], ['garage', 'Your garage'], ['apt', 'Apartment for sale'], ['agent', 'Estate agent']]],
  ['Shops and services', [['clothes', 'Clothing store'], ['gym', 'Gym'], ['hospital', 'Hospital'], ['police', 'Police station'], ['fire', 'Fire station']]]
];

const FONT = 'system-ui, sans-serif';

// draws marker m with its anchor at (x, y); r is the radius of a round pin, the other shapes follow it
export function drawMarker(ctx, m, x, y, r, flip = false) {
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
  if (m.shape === 'metro') {
    const s = r * 1.08, c = r * 0.42;
    ctx.beginPath();
    ctx.moveTo(x - s + c, y - s); ctx.arcTo(x + s, y - s, x + s, y + s, c); ctx.arcTo(x + s, y + s, x - s, y + s, c); ctx.arcTo(x - s, y + s, x - s, y - s, c); ctx.arcTo(x - s, y - s, x + s, y - s, c); ctx.closePath();
    ctx.lineWidth = r * 0.72; ctx.strokeStyle = 'rgba(15,20,28,.55)'; ctx.stroke();
    ctx.lineWidth = r * 0.46; ctx.strokeStyle = '#fff'; ctx.stroke(); ctx.fillStyle = m.color; ctx.fill();
    ctx.fillStyle = '#fff'; ctx.font = '900 ' + (r * 1.55).toFixed(1) + 'px ' + FONT; ctx.fillText('M', x, y + r * 0.1);
    return;
  }
  if (m.shape === 'flag') {
    const h = r * 2.9, w = r * (flip ? -2.5 : 2.5), ch = r * 1.65, top = y - h, wv = r * 0.28;
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, top - r * 0.1); ctx.strokeStyle = '#fff'; ctx.lineWidth = r * 0.62; ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x, top); ctx.bezierCurveTo(x + w * 0.35, top - wv, x + w * 0.65, top + wv, x + w, top); ctx.lineTo(x + w, top + ch); ctx.bezierCurveTo(x + w * 0.65, top + ch + wv, x + w * 0.35, top + ch - wv, x, top + ch); ctx.closePath();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = r * 0.42; ctx.stroke(); ctx.fillStyle = m.color; ctx.fill();
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, top - r * 0.1); ctx.strokeStyle = '#1b222c'; ctx.lineWidth = r * 0.26; ctx.stroke(); ctx.lineCap = 'butt';
    ctx.fillStyle = '#111'; ctx.font = '800 ' + (r * 1.15).toFixed(1) + 'px ' + FONT; ctx.fillText(m.label, x + w * 0.53, top + ch * 0.54);
    return;
  }
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = m.color; ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
  if (m.label) { ctx.fillStyle = '#111'; ctx.font = 'bold ' + (r * 1.1).toFixed(1) + 'px ' + FONT; ctx.fillText(m.label, x, y + 0.5); }
}

// the player's arrow, pointing along +x before rotation
export function drawArrow(ctx, k = 1) {
  ctx.fillStyle = '#2f7cf6'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(9 * k, 0); ctx.lineTo(-6 * k, 6 * k); ctx.lineTo(-3 * k, 0); ctx.lineTo(-6 * k, -6 * k); ctx.closePath(); ctx.fill(); ctx.stroke();
}

// one legend picture: a small canvas with the marker centred in it
function picture(k, m) {
  const c = document.createElement('canvas'), d = Math.min(3, Math.max(2, window.devicePixelRatio || 1)), W = 30, H = 24; c.width = W * d; c.height = H * d; c.style.width = W + 'px'; c.style.height = H + 'px';
  const x = c.getContext('2d'); x.scale(d, d);
  if (k === 'you') { x.translate(W / 2, H / 2); x.rotate(-Math.PI / 2); drawArrow(x, 1); }
  else if (k === 'route') { x.beginPath(); x.moveTo(4, H - 7); x.lineTo(13, H - 7); x.lineTo(17, 7); x.lineTo(W - 4, 7); x.strokeStyle = '#2f7cf6'; x.lineWidth = 4; x.lineJoin = x.lineCap = 'round'; x.stroke(); }
  else if (m.shape === 'flag') drawMarker(x, m, 6, H - 1.5, 7);
  else drawMarker(x, m, W / 2, H / 2, m.shape === 'metro' ? 7.5 : 8.5);
  return c;
}

// Fills the legend panel with what is on this map now (the metro gets a row per line). `body` is emptied first.
export function fillLegend(body, markers, hasRoute) {
  const by = new Map(); markers.forEach(m => { const key = m.k === 'metro' ? 'metro|' + m.line : m.k; if (!by.has(key)) by.set(key, m); });
  body.textContent = '';
  LEGEND.forEach(([title, rows]) => {
    const list = [];
    rows.forEach(([k, text]) => {
      if (k === 'you' || (k === 'route' && hasRoute)) list.push([k, null, text]);
      else if (k === 'metro') by.forEach((m, key) => { if (key.startsWith('metro|')) list.push([k, m, text, m.line]); });
      else if (k === 'busstop') list.push([k, { color: '#4aa3ff', label: 'b' }, text, 'on the small map']);         // (only drawn there, near you)
      else if (by.has(k)) list.push([k, by.get(k), text]);
    });
    if (!list.length) return;
    const sec = document.createElement('section'), h = document.createElement('h4'); h.textContent = title; sec.appendChild(h);
    list.forEach(([k, m, text, sub]) => { const row = document.createElement('div'), s = document.createElement('span'); row.className = 'fmrow'; s.textContent = text; if (sub) { const i = document.createElement('small'); i.textContent = sub; s.appendChild(i); } row.append(picture(k, m), s); sec.appendChild(row); });
    body.appendChild(sec);
  });
}
