// The interstate, lane by lane. One carriageway is the same everywhere: three lanes of 3.7 u (1 u = 1.25 m) with a shoulder on both sides,
// 13.4 u of pavement, from the junction where it starts to the junction where it ends. It never gets narrower and its lanes never shift.
//
//   lateral position, + = right of travel, 0 = middle of the carriageway
//   -6.7 pavement edge | -5.7 line | lane 0 | -2 | lane 1 | 1.7 | lane 2 | 5.4 line | 6.7 pavement edge | ... auxiliary lane ... | 9.1 line | 10.4 edge
//
// A slip road leaves and joins through an AUXILIARY LANE on the right (lane 3): pavement that is added to the right-hand side only, over a taper.
//   exit:   the lane opens (TAPER), runs on (DECEL) and simply becomes the slip road at the gore: `link` is the last bit of it
//   entry:  the slip road becomes the lane at the gore, runs beside the through lanes (ACCEL) and closes over a taper
// Where an entry is followed by an exit before the lane has closed, it stays open between them (a weaving lane).
//
// In the road graph a slip road is tied to the carriageway by a short edge with `link: true`. It is never drawn and has no surface of its own (it lies
// on the auxiliary lane); it only tells the traffic and the route finder that the two are connected. `throat: true` marks the short funnel at each end of
// the interstate, between its three lanes and the three (narrower) lanes of the city street it runs into.
export const LANE_W = 3.7, HALF = 6.7, WIDTH = 13.4;
export const LINE_L = -5.7, LINE_R = 5.4;                                  // the solid lines left and right of the through lanes
export const LANES = [-3.85, -0.15, 3.55, 7.25], AUX = 3;                   // lane centres; [3] is the auxiliary lane
export const AUX_LAT = LANES[AUX];
export const RAMP_WIDTH = 6.2, LINK = 12;                                   // slip road pavement; length of the link
export const DECEL = 140, ACCEL = 170, TAPER = 55;
export const THROAT = 30, THROAT_OFF = 7.0;                                 // the funnel at the ends; how far each carriageway is from the median line there
export const CAR_OFF = 11.5, SPREAD = 150;                                  // ... and further on (reached SPREAD units from the end)

export const smooth = k => { k = Math.max(0, Math.min(1, k)); return k * k * (3 - 2 * k); };
export const medianOffset = (s, total) => { const e = Math.min(s, total - s); return THROAT_OFF + (CAR_OFF - THROAT_OFF) * smooth((e - THROAT) / (SPREAD - THROAT)); };
export const isMain = e => e.type === 'highway' && !e.ramp && !e.throat;    // a through carriageway

// Point + smoothed direction at any distance along a polyline: the direction turns gradually along each piece instead of jumping at the vertices,
// so everything set out beside the line (carriageways, slip roads, signs) lines up.
export function smoothLine(pts) {
  const n = pts.length, cum = [0], d = [];
  for (let i = 1; i < n; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  for (let i = 0; i < n; i++) { const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)], l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; d.push([(b[0] - a[0]) / l, (b[1] - a[1]) / l]); }
  const total = cum[n - 1];
  const at = s => {
    s = Math.max(0, Math.min(total, s)); let i = 1; while (i < n - 1 && cum[i] < s) i++;
    const t = (s - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1), dx = d[i - 1][0] + (d[i][0] - d[i - 1][0]) * t, dz = d[i - 1][1] + (d[i][1] - d[i - 1][1]) * t, l = Math.hypot(dx, dz) || 1;
    return { x: pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, z: pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t, dx: dx / l, dz: dz / l };
  };
  return { at, total, side: (s, lat) => { const p = at(s); return [p.x - p.dz * lat, p.z + p.dx * lat]; } };     // side(): `lat` to the right of the direction of the line
}

// Works out the auxiliary lanes and writes them on the carriageway edges as e.aux = [{ a, b, ta, tb, exit, entry }]: open from a to b (distance from the
// edge's `from` node, may lie outside the edge), opening over ta and closing over tb. Returns the number of edges with one.
export function layoutAuxLanes(nodes, edges) {
  const len = e => Math.hypot(nodes[e.to].x - nodes[e.from].x, nodes[e.to].z - nodes[e.from].z);
  const into = {}, outof = {}, exits = {}, entries = {};
  edges.forEach(e => { delete e.aux; if (isMain(e)) { (into[e.to] ||= []).push(e); (outof[e.from] ||= []).push(e); } if (e.link) { if (e.entry) entries[e.to] = e; else exits[e.from] = e; } });
  const put = (e, r) => { (e.aux ||= []).push(r); };
  Object.entries(exits).forEach(([node, lk]) => {
    // upstream from the gore: list the edges with the distance of their start from the gore (negative = before it)
    const list = []; let d = 0, cur = (outof[node] || [])[0]; if (cur) list.push([cur, 0]);
    let nd = node, start = -(DECEL + TAPER), ta = TAPER;
    for (let k = 0; k < 40; k++) { const up = (into[nd] || [])[0]; if (!up) { if (d > start) { start = d; ta = Math.min(TAPER, -d * 0.4); } break; } d -= len(up); list.push([up, d]); nd = up.from;
      if (entries[nd] && d > start) { start = d - LINK; ta = 0; break; }                                    // a slip road joins here: its lane is ours
      if (d < start) break; }
    list.forEach(([e, at]) => put(e, { a: start - at, b: LINK + 4 - at, ta, tb: 0, exit: lk.id }));
  });
  Object.entries(entries).forEach(([node, lk]) => {
    const list = []; const up = (into[node] || [])[0]; if (up) list.push([up, -len(up)]);
    let d = 0, nd = node, end = ACCEL + TAPER, tb = TAPER;
    for (let k = 0; k < 40; k++) { const dn = (outof[nd] || [])[0]; if (!dn) { if (d < end) { end = d; tb = Math.min(TAPER, d * 0.4); } break; } list.push([dn, d]); d += len(dn); nd = dn.to;
      if (exits[nd] && d < end) { end = d + LINK; tb = 0; const nx = (outof[nd] || [])[0]; if (nx) list.push([nx, d]); break; }
      if (d > end) break; }
    list.forEach(([e, at]) => put(e, { a: -LINK - 4 - at, b: end - at, ta: 0, tb, entry: lk.id }));
  });
  return edges.filter(e => e.aux).length;
}
// how far the auxiliary lane is open at distance s along the edge: 0 .. 1
export function auxOpen(e, s) {
  if (!e.aux) return 0; let k = 0;
  for (const r of e.aux) { if (s < r.a - 1e-6 || s > r.b + 1e-6) continue; k = Math.max(k, Math.min(r.ta ? smooth((s - r.a) / r.ta) : 1, r.tb ? smooth((r.b - s) / r.tb) : 1)); }
  return k;
}
export const rightExtra = (e, s) => LANE_W * auxOpen(e, s);                  // extra pavement on the right, u
// how much further the lane stays fully open from s on (used by a car that has to leave it)
export function auxLeft(e, s) { let k = 0; if (e.aux) for (const r of e.aux) if (s >= r.a + r.ta * 0.6 && s <= r.b) k = Math.max(k, r.b - r.tb * 0.7 - s); return k; }
