// Plans every overhead sign of the interstates. For each carriageway: a list of what lies ahead (exits, bridges over it), then the signs, with these rules:
//   - an exit is announced 1/2 mile and 1/4 mile ahead and once more where its lane has opened; what a sign says is the distance from where it really stands
//   - a sign never stands right behind a bridge, where you would only see it at the last moment: 300 ft (75 u) clear. If its place is there, it hangs on the
//     bridge itself, facing the traffic, and the distance on it is worked out again from there
//   - signs on one carriageway stand at least GAP apart; the more important one stays
import { smoothLine, CAR_OFF, medianOffset, auxOpen, isMain, LANE_W, HALF, DECEL } from '../hwLanes.js';
import { segInter } from './geom.js';

const CLEAR_BRIDGE = 75, GAP = 85, MILE = 1609.34 / 1.25;
export function distanceText(u) {
  const ft = u * 1.25 * 3.28084;
  if (ft < 1150) return Math.max(200, Math.round(ft / 100) * 100) + ' FT';
  const q = Math.max(1, Math.round(u / MILE * 4)), w = Math.floor(q / 4), r = ['', '1/4', '1/2', '3/4'][q % 4];
  return (w ? w + (r ? ' ' + r : '') : r) + (q > 4 ? ' MILES' : ' MILE');
}

export function planHighwaySigns({ R, nodes, edges, cityName }) {
  const out = [], roads = [];
  const elevAt = (e, t) => (nodes[e.from].elevation || 0) * (1 - t) + (nodes[e.to].elevation || 0) * t;
  if (R.H.length >= 2) roads.push({ id: 'H', pts: R.H, both: true });
  if (R.OUT) roads.push({ id: 'P', pts: R.OUT.pts, out: R.OUT });
  roads.forEach(road => {
    const L = smoothLine(road.pts), total = L.total, offAt = s => medianOffset(s, road.both ? total : 1e9);
    // bridges over this road: { s, half } along it
    const over = [];
    edges.forEach(e => {
      const a = nodes[e.from], b = nodes[e.to]; if (Math.max(a.elevation || 0, b.elevation || 0) < 3) return;
      let acc = 0;
      for (let i = 1; i < road.pts.length; i++) {
        const l = Math.hypot(road.pts[i][0] - road.pts[i - 1][0], road.pts[i][1] - road.pts[i - 1][1]), r = segInter([a.x, a.z], [b.x, b.z], road.pts[i - 1], road.pts[i]);
        if (r && elevAt(e, r.t) > 3) { const el = Math.hypot(b.x - a.x, b.z - a.z), sin = Math.abs(((b.x - a.x) * (road.pts[i][1] - road.pts[i - 1][1]) - (b.z - a.z) * (road.pts[i][0] - road.pts[i - 1][0])) / (el * l)); over.push({ s: acc + r.u * l, half: e.width / 2 / Math.max(0.5, sin), y: elevAt(e, r.t), ux: (b.x - a.x) / el, uz: (b.z - a.z) / el, w: e.width / 2 }); }
        acc += l;
      }
    });
    [1, -1].forEach(f => {
      const toT = s => (f > 0 ? s : total - s), toS = t => (f > 0 ? t : total - t);          // t: distance along the carriageway in the direction of travel
      const bridges = over.map(o => ({ ...o, t: toT(o.s) })).sort((a, b) => a.t - b.t);
      const exits = R.ramps.filter(r => r.kind === 'exit' && (r.on || 'H') === road.id && r.f === f).map(r => ({ t: toT(r.gore), no: r.no, label: r.label })).sort((a, b) => a.t - b.t);
      const wish = [];
      exits.forEach(x => {
        wish.push({ t: x.t - DECEL * 0.75, pr: 5, exit: x, now: true });
        wish.push({ t: x.t - MILE / 4, pr: 4, exit: x }, { t: x.t - MILE / 2, pr: 3, exit: x, next: true });
      });
      if (road.both) { wish.push({ t: 175, pr: 2, list: true }); exits.forEach(x => wish.push({ t: x.t + 2 * 230 + 130, pr: 2, list: true })); }
      if (road.out) {                                                      // the road out of town: the city ahead, counting down
        const O = road.out, here = cityName, S0 = O.start, shield = (O.name.match(/\d+/) || [''])[0], km = u => { const k = u * 1.25 / 1000; return k < 0.95 ? Math.round(k * 10) * 100 + ' m' : (Math.round(k * 2) / 2) + ' km'; };
        const slot = s => S0 + 46 * Math.round((s - S0) / 46) + 23;        // half way between two median lamps
        const add = (s, mk) => { s = slot(s); wish.push({ t: toT(s), pr: 2, dest: { ...mk(s), shield } }); };
        if (f > 0) { [0.04, 0.4, 0.72].forEach(k => add(S0 + (total - S0) * k, s => ({ title: O.sign, sub: O.name + '   ' + km(total - s) }))); add(total - 210, () => ({ title: O.sign, sub: 'Tunnel   ' + km(210) })); }
        else { add(total - 330, () => ({ title: here, sub: O.name + '   ' + km(total - 330) })); add(S0 + (total - S0) * 0.45, () => ({ title: here, sub: 'City centre   ' + km(total * 0.45) })); }
      }
      const placed = [];
      wish.sort((a, b) => b.pr - a.pr || a.t - b.t).forEach(w => {
        let t = w.t, bridge = null; if (t < 60 || t > total - 60) return;
        const hide = bridges.find(b => t > b.t - b.half - 16 && t < b.t + b.half + CLEAR_BRIDGE);
        const near = !hide && !w.now && !w.dest && bridges.find(b => Math.abs(b.t - b.half - t) < 130 && (!w.exit || w.exit.t - b.t > 150));      // a bridge close by saves a gantry
        if (near) { bridge = near; t = near.t - near.half; }
        if (hide) { bridge = hide; t = hide.t - hide.half; if (t < 60) return; }
        if (w.exit && w.exit.t - t < 40) return;
        const same = placed.find(q => Math.abs(q.t - t) < 4);
        if (placed.some(q => q !== same && Math.abs(q.t - t) < GAP) || (same && same.panels.length > 1) || (w.list && placed.some(q => Math.abs(q.t - t) < 260))) return;
        const ahead = exits.filter(x => x.t > t + 30).slice(0, 2);
        let panel = null;
        if (w.exit) panel = { kind: 'exit', no: w.exit.no, label: w.exit.label, dist: w.now && !bridge ? '' : distanceText(w.exit.t - t) };
        else if (w.list) { if (!ahead.length) return; panel = { kind: 'next', list: ahead.map(x => ({ no: x.no, label: x.label, dist: distanceText(x.t - t) })) }; }
        else panel = { kind: 'dest', ...w.dest };
        if (same) { same.panels.push(panel); return; }
        const q = { t, panels: [panel], bridge, s: toS(t) };
        const more = ahead.filter(x => x !== w.exit); if (w.next && more.length) q.panels.push({ kind: 'next', list: more.map(x => ({ no: x.no, label: x.label, dist: distanceText(x.t - t) })) });
        placed.push(q);
      });
      placed.forEach(q => {
        const p = L.at(q.s), off = offAt(q.s), c = L.side(q.s, f * off), d = { x: f * p.dx, z: f * p.dz };
        // how wide the pavement is here (the auxiliary lane)
        let open = 0; edges.forEach(e => { if (!isMain(e) || !e.aux) return; const a = nodes[e.from], b = nodes[e.to], l = Math.hypot(b.x - a.x, b.z - a.z) || 1, ux = (b.x - a.x) / l, uz = (b.z - a.z) / l, al = (c[0] - a.x) * ux + (c[1] - a.z) * uz; if (al < 0 || al > l || Math.abs((c[0] - a.x) * uz - (c[1] - a.z) * ux) > 4) return; open = Math.max(open, auxOpen(e, al)); });
        const rec = { x: c[0], z: c[1], d, left: -HALF - 1.3, right: HALF + 1.5 + (open > 0.02 ? LANE_W : 0), panels: q.panels, road: road.id, f, t: q.t };
        if (q.bridge) { const b = q.bridge, n = { x: -b.uz, z: b.ux }, sg = n.x * d.x + n.z * d.z > 0 ? 1 : -1; rec.bridge = { y: b.y, nx: n.x * sg, nz: n.z * sg, half: b.w, s: b.s }; }
        out.push(rec);
      });
    });
  });
  return out;
}
