// Lays out every road of the Chicago map (arterials, grids, the interstate and its interchanges)
// and returns the road graph. See map.js for the coordinates this is transcribed from.
// Lays out every road of the map (the traced streets, the interstate and its interchanges) and returns the road graph.
// The streets come from the map data (mapdata.json / the studio); see map.js.
import { buildNetwork, CLASSES } from './network.js';
import { MAP, T, TP, RIVERS, HIGHWAY_PX, STREETS, IXS, X0, Y0, fromWorld, OUTROAD } from './map.js';
import { CAR_OFF, AUX_LAT, LINK, THROAT, medianOffset, smoothLine, smooth } from '../hwLanes.js';
import { spline, nearestOnPoly, pointInPoly, distToSeg, dist, polyLen, atLen, segInter } from './geom.js';

export function generateRoads() {
  const warnings = [];
  // ---- the interstate --------------------------------------------------------------------------------------------
  const hasHW = HIGHWAY_PX.length >= 2;
  let H = hasHW ? spline(TP(HIGHWAY_PX), 25) : [];
  const cityPt = T(X0, Y0);
  const citySide = hasHW ? nearestOnPoly(cityPt[0], cityPt[1], H).side : 1;
  const hwBarrier = { kind: 'highway', half: 19, pts: H };      // the interstate: hwLanes.js describes its cross-section

  // ---- the streets: every traced line of the map ------------------------------------------------------------------------------
  const lines = [];
  STREETS.forEach((s, i) => {
    if (!s.pts || s.pts.length < 2) return;
    const pts = TP(s.pts);
    lines.push({ id: 'L' + i, cls: CLASSES[s.cls] ? s.cls : 'two', pts: pts.map(p => [p[0], p[1]]), bridge: true, noBridge: 'highway', name: s.name, ...(s.oneWay ? { oneWay: true } : {}), ...(s.trees ? { trees: s.trees } : {}), ...(s.tram ? { tram: true } : {}), ...(s.ped ? { ped: true } : {}), ...(s.speed ? { speed: s.speed } : {}), ...(s.loop ? { loop: true } : {}), ...(s.elevs ? { elevs: s.elevs, fixedEnds: true, noJoin: true } : {}), ...(s.ring ? { ring: true, noJoin: false } : {}) });
  });
  // ---- bridges and tunnels marked on the map: map.structs = [{at:[X,Y], len, h}] (h > 0 a bridge that high, h < 0 a tunnel that deep, in units)
  //      or {line:'name', from, to, h} to span part of a named road (to < 0 counts back from its end) ----
  {
    const plen = pts => pts.reduce((t, q, i) => i ? t + Math.hypot(q[0] - pts[i - 1][0], q[1] - pts[i - 1][1]) : 0, 0);
    (MAP.structs || []).forEach(st => {
      if (st.line) { const L = lines.find(l => l.name === st.line); if (!L) { warnings.push('structure road not found: ' + st.line); return; } const tot = plen(L.pts); (L.structs ||= []).push({ s0: st.from, s1: st.to < 0 ? tot + st.to : st.to, h: st.h }); return; }
      const [x, z] = T(st.at[0], st.at[1]); let best = null;
      lines.forEach(L => { let acc = 0; for (let i = 1; i < L.pts.length; i++) { const l = Math.hypot(L.pts[i][0] - L.pts[i - 1][0], L.pts[i][1] - L.pts[i - 1][1]), r = distToSeg(x, z, L.pts[i - 1][0], L.pts[i - 1][1], L.pts[i][0], L.pts[i][1]); if (!best || r.d < best.d) best = { d: r.d, L, s: acc + r.t * l, tot: 0 }; acc += l; } });
      if (!best || best.d > 40) { warnings.push('no road at the structure at ' + st.at); return; }
      const tot = plen(best.L.pts), s0 = Math.max(0, best.s - st.len / 2), s1 = Math.min(tot, best.s + st.len / 2);
      (best.L.structs ||= []).push({ s0, s1, h: st.h, ...(st.plat ? { plat: st.plat } : {}) });
    });
  }
  // ---- river bridges: arterials that stop on one bank and line up with another arterial on the far bank get joined ---------------------------
  {
    // 1. arterials that already span the river but are too short for approach ramps: borrow road from the streets at both ends
    // each bridge line borrows the last PAD units of both streets so the approach ramps have room on the bank
    const PAD = 70, pathLen = pts => pts.reduce((t, q, i) => i ? t + Math.hypot(q[0] - pts[i - 1][0], q[1] - pts[i - 1][1]) : 0, 0);
    const take = (L, front) => {   // cut PAD off one end of L; returns the cut-off path ordered from the cut point to the old end
      const pts = front ? L.pts : L.pts.slice().reverse();
      // cut at the first junction at least 50 u along (so the bridge starts at a real junction), else PAD from the end
      let pad = PAD;
      { let best = Infinity, run = 0;
        for (let i = 1; i < pts.length; i++) {
          const seg = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
          lines.forEach(M => { if (M === L || M.cls === 'ramp') return; for (let j = 1; j < M.pts.length; j++) { const r = segInter(pts[i - 1], pts[i], M.pts[j - 1], M.pts[j]); if (r) { const d = run + r.t * seg; if (d >= 50 && d < best) best = d; } } });
          run += seg;
        }
        if (best <= 150) pad = best; }
      let acc = 0, k = 1;
      while (k < pts.length && acc + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]) < pad) { acc += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]); k++; }
      if (k >= pts.length) return null;
      const a = pts[k - 1], b = pts[k], t = (pad - acc) / (Math.hypot(b[0] - a[0], b[1] - a[1]) || 1);
      const cut = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      const removed = [...pts.slice(0, k).map(q => [q[0], q[1]]), cut];                       // river end ... cut point
      const rest = [cut, ...pts.slice(k).map(q => [q[0], q[1]])];                              // what stays of the street
      L.pts = front ? rest : rest.slice().reverse();
      return removed;   // from the old (river-side) end back to the cut point
    };
    // streets that used to end at the river bank now end where the bridge ramp starts (on the ground), so they can still join it
    const rehome = (from, to, except) => lines.forEach(M => {
      if (except.includes(M) || M.lowBridge) return;
      [0, M.pts.length - 1].forEach(i => { if (M.pts.length > 1 && Math.hypot(M.pts[i][0] - from[0], M.pts[i][1] - from[1]) < 2.5) M.pts[i] = [to[0], to[1]]; });
    });
    const sideAt = (x, z) => { for (const r of RIVERS) { const nn = nearestOnPoly(x, z, r.pts); if (nn.d < r.half + 170) return { id: r.id, side: nn.side, half: r.half }; } return null; };
    let spans = 0, cIdx = 0;
    const RB_ALLOW = [0, 2, 5];   // the crossings that came out clean in tools/check.mjs (the others leave a dead-end side street: see README)
    const allowed = idx => (globalThis.__RB_ONLY || (process.env.RB_ONLY ? JSON.parse(process.env.RB_ONLY) : RB_ALLOW)).includes(idx);
    lines.slice().forEach(L => {
      if ((L.cls !== 'six' && L.cls !== 'four') || L.pts.length < 2) return;
      const p0 = L.pts[0], p1 = L.pts[L.pts.length - 1], s0 = sideAt(p0[0], p0[1]), s1 = sideAt(p1[0], p1[1]);
      if (!s0 || !s1 || s0.id !== s1.id || s0.side === s1.side) return;
      const nb = pt => lines.filter(o => o !== L && (o.cls === 'six' || o.cls === 'four') && !o.lowBridge && [o.pts[0], o.pts[o.pts.length - 1]].some(q => Math.hypot(q[0] - pt[0], q[1] - pt[1]) < 1.5))
        .sort((x, y) => pathLen(y.pts) - pathLen(x.pts))[0];
      const na = nb(p0), nbb = nb(p1);
      if (!na || !nbb || pathLen(na.pts) < PAD + 30 || pathLen(nbb.pts) < PAD + 30) return;
      if (process.env.DBGRB) console.error('ARTERIAL', cIdx, L.cls, Math.round(p0[0]), Math.round(p0[1]), '->', Math.round(p1[0]), Math.round(p1[1]));
      if (!allowed(cIdx++)) return;
      const ea = Math.hypot(na.pts[0][0] - p0[0], na.pts[0][1] - p0[1]) < 1.5, eb = Math.hypot(nbb.pts[0][0] - p1[0], nbb.pts[0][1] - p1[1]) < 1.5;
      const ta = take(na, ea), tb = take(nbb, eb);
      if (!ta || !tb) return;
      rehome(ta[0], ta[ta.length - 1], [L, na, nbb]); rehome(tb[0], tb[tb.length - 1], [L, na, nbb]);
      L.pts = [...ta.slice().reverse().slice(0, -1), ...L.pts, ...tb.slice(1)];
      L.lowBridge = true; L.anchors = [pathLen(ta), pathLen(L.pts) - pathLen(tb)]; spans++;
    });
    warnings.push('arterial river crossings lengthened: ' + spans);
    const eps = [];
    lines.forEach(L => {
      if ((L.cls !== 'six' && L.cls !== 'four') || L.lowBridge) return;
      [[0, 1], [L.pts.length - 1, L.pts.length - 2]].forEach(([a, b]) => {
        const dx = L.pts[a][0] - L.pts[b][0], dz = L.pts[a][1] - L.pts[b][1], l = Math.hypot(dx, dz) || 1;
        RIVERS.forEach(r => { const n = nearestOnPoly(L.pts[a][0], L.pts[a][1], r.pts); if (n.d < r.half + 170) eps.push({ L, a, x: L.pts[a][0], z: L.pts[a][1], dx: dx / l, dz: dz / l, river: r.id, side: n.side, half: r.half, d: n.d }); });
      });
    });
    const cand = [];
    for (let i = 0; i < eps.length; i++) for (let j = i + 1; j < eps.length; j++) {
      const A = eps[i], B = eps[j];
      if (A.river !== B.river || A.side === B.side || A.L === B.L) continue;
      const vx = B.x - A.x, vz = B.z - A.z, len = Math.hypot(vx, vz);
      if (len > 300 || len < A.half * 2 + 8) continue;
      const ux = vx / len, uz = vz / len;
      if (A.dx * ux + A.dz * uz < 0.93 || -(B.dx * ux + B.dz * uz) < 0.93) continue;
      cand.push({ A, B, len });
    }
    cand.sort((p, q) => p.len - q.len);
    const used = new Set(); let n = 0;
    cand.forEach(({ A, B }) => {
      if (used.has(A) || used.has(B)) return;
      if (pathLen(A.L.pts) < PAD + 30 || pathLen(B.L.pts) < PAD + 30) return;
      if (process.env.DBGRB) console.error('CAND', cIdx, A.L.cls, Math.round(A.x), Math.round(A.z), '->', Math.round(B.x), Math.round(B.z));
      if (!allowed(cIdx++)) return;
      eps.forEach(e => { if (e.L === A.L && e.a === A.a || e.L === B.L && e.a === B.a) used.add(e); });
      const ta = take(A.L, A.a === 0), tb = take(B.L, B.a === 0);
      if (!ta || !tb) return;
      rehome(ta[0], ta[ta.length - 1], [A.L, B.L]); rehome(tb[0], tb[tb.length - 1], [A.L, B.L]);
      // ta runs from the river end of A back to its cut point; the bridge goes cutA -> A -> B -> cutB
      lines.push({ id: 'RB' + (n++), cls: A.L.cls === 'six' || B.L.cls === 'six' ? 'six' : 'four', pts: [...ta.slice().reverse(), ...tb], anchors: [pathLen(ta), pathLen(ta) + Math.hypot(A.x - B.x, A.z - B.z)], bridge: true, lowBridge: true, noBridge: 'highway', name: A.L.name || B.L.name });
    });
    warnings.push('river bridges added: ' + n);
  }
  // a point on the nearest street (used to hook the interstate and the interchange streets into the network)
  const hook = (p, maxD) => {
    let best = null;
    lines.forEach(L => { for (let j = 1; j < L.pts.length; j++) {
      const r = distToSeg(p[0], p[1], L.pts[j - 1][0], L.pts[j - 1][1], L.pts[j][0], L.pts[j][1]);
      if (r.d < maxD && (!best || r.d < best.d)) best = { d: r.d, L, j, q: [L.pts[j - 1][0] + (L.pts[j][0] - L.pts[j - 1][0]) * r.t, L.pts[j - 1][1] + (L.pts[j][1] - L.pts[j - 1][1]) * r.t] };
    } });
    if (!best) return null;
    const a = best.L.pts[best.j - 1], b = best.L.pts[best.j];
    if (dist(best.q, a) > 4 && dist(best.q, b) > 4) best.L.pts.splice(best.j, 0, best.q);
    return best.q;
  };
  { // the drawbridge: the street that crosses the north river between (651, 558) and (566, 642) becomes a low movable bridge (see drawbridge.js)
    const L = lines.find(l => l.pts.length === 2 && Math.hypot(l.pts[0][0] - 651, l.pts[0][1] - 557.75) < 3 && Math.hypot(l.pts[1][0] - 565.75, l.pts[1][1] - 642.25) < 3);
    if (L) { L.drawbridge = true; L.name = 'Drawbridge'; } else warnings.push('drawbridge street not found');
  }
  if (hasHW) { // the interstate runs from one end of the lake-shore drive to the other
    const s0 = hook(H[0], 45), s1 = hook(H[H.length - 1], 45);
    // the end moves onto the street; the last 260 u of the line follow it by a decreasing share, so the highway does not get a kink there
    const ease = (to, rev) => { const h = rev ? H.slice().reverse() : H, dx = to[0] - h[0][0], dz = to[1] - h[0][1]; let acc = 0, prev = h[0].slice(); h.forEach((q, i) => { if (i) { acc += dist(prev, q); prev = q.slice(); } const k = 1 - smooth(acc / 260); q[0] += dx * k; q[1] += dz * k; }); };
    H = H.map(q => q.slice());
    if (s0) ease(s0, false); else warnings.push('the interstate does not reach the street map at its first end');
    if (s1) ease(s1, true); else warnings.push('the interstate does not reach the street map at its last end');
  }

  // ---- interchanges: a street goes over the interstate; slip roads (with a deceleration lane on the way off and a
  // merge lane on the way on) leave from the right-hand side of each direction and meet that street 66 units away.
  // The side away from the city has no street of its own, so the street carries on over the interstate on a bridge
  // to meet the outside ramps - that is how the "outside lane" gets its exits.
  // the road out of town (outroads.js). With `clover: '<interchange label>'` it takes that interchange over: instead of a street on a bridge
  // with slip roads, the road out of town itself crosses the interstate there and the two are joined by a full cloverleaf (see below).
  const OR = (OUTROAD && OUTROAD.pts && OUTROAD.pts.length >= 2 && !(typeof process !== 'undefined' && process.env && process.env.NO_OUTROAD)) ? OUTROAD : null;
  const IX = IXS.map((ix, k) => {
    const sw = TP(ix.pts); let q = hook(sw[sw.length - 1], 60); if (q) sw[sw.length - 1] = q;
    else {      // the street stops in a field: carry it on to the nearest place in the street map it can reach without crossing water or the interstate
      const E = sw[sw.length - 1]; let best = null;
      lines.forEach(L => { if (L.ped || L.lowBridge || L.drawbridge) return; [0, L.pts.length - 1].forEach(i => { const p = L.pts[i], d = dist(p, E); if (d > 480 || (best && d > best.d)) return;
        for (let t = 0.03; t < 0.98; t += 0.04) { const x = E[0] + (p[0] - E[0]) * t, z = E[1] + (p[1] - E[1]) * t; if (RIVERS.some(r => nearestOnPoly(x, z, r.pts).d < r.half + 25) || nearestOnPoly(x, z, H).d < 45) return; }
        best = { d, p }; }); });
      if (best) { sw.push(best.p.slice()); q = best.p; } else warnings.push('interchange street does not reach the city: ' + ix.label);
    }
    const clover = !!(OR && OR.clover && hasHW && ix.label === OR.clover);
    return { sw, loops: /cloverleaf/i.test(ix.template || ''), ramps: clover ? [] : (ix.ramps || []).map(r => TP(r)), cls: ix.cls || 'six', no: k + 1, clover,
      label: clover ? (OR.exit || OR.name) : (ix.label || ('Interchange ' + (k + 1))) };
  });
  const ramps = [];
  const ENTRY_END = 45, D_GORE = 230, J_MIN = 122;       // ENTRY_END: where the 'next exits' signs go; a slip road leaves / joins D_GORE before / after the crossing; its junction with the street is J_MIN from the crossing, clear of the bridge's approach ramps
  // arclength of the interstate at the point nearest to p, and which side of it p is on (+1 = right of the path)
  const along = p => {
    let best = null, acc = 0;
    for (let i = 1; i < H.length; i++) {
      const l = dist(H[i - 1], H[i]), r = distToSeg(p[0], p[1], H[i - 1][0], H[i - 1][1], H[i][0], H[i][1]);
      if (!best || r.d < best.d) { const dx = (H[i][0] - H[i - 1][0]) / l, dz = (H[i][1] - H[i - 1][1]) / l; best = { d: r.d, s: acc + r.t * l, side: ((p[0] - H[i - 1][0]) * -dz + (p[1] - H[i - 1][1]) * dx) > 0 ? 1 : -1 }; }
      acc += l;
    }
    return best;
  };
  IX.forEach(ix => {
    const sw = ix.sw;
    let P = null, hs = 0;
    for (let j = 1; j < sw.length && !P; j++) for (let i = 1; i < H.length && !P; i++) {
      const r = segInter(sw[j - 1], sw[j], H[i - 1], H[i]);
      if (r) { P = [sw[j - 1][0] + (sw[j][0] - sw[j - 1][0]) * r.t, sw[j - 1][1] + (sw[j][1] - sw[j - 1][1]) * r.t]; hs = 0; for (let k = 1; k < i; k++) hs += dist(H[k - 1], H[k]); hs += dist(H[i - 1], P); }
    }
    if (!P) { warnings.push('interchange street misses the highway: ' + ix.label); return; }
    Object.assign(ix, { P, hs });
    if (ix.clover) return;
    // the street crosses on a bridge whose approach ramps are about 106 u long: a junction closer than that would lie on the slope (it used to be
    // swallowed by it, and the bridge with it), so both junctions move out along the street until they are on level ground
    const old = [sw[0].slice(), sw[1].slice()];
    { const d0 = dist(sw[0], P); if (d0 < J_MIN) { const k = J_MIN / d0; sw[0] = [P[0] + (sw[0][0] - P[0]) * k, P[1] + (sw[0][1] - P[1]) * k]; } }
    { let acc = dist(P, sw[1]), i = 1; while (i < sw.length - 1 && acc < J_MIN) { acc += dist(sw[i], sw[i + 1]); i++; }
      if (acc >= J_MIN && i > 1) { const t = (acc - J_MIN) / (dist(sw[i - 1], sw[i]) || 1), q = [sw[i][0] + (sw[i - 1][0] - sw[i][0]) * t, sw[i][1] + (sw[i - 1][1] - sw[i][1]) * t]; sw.splice(1, i - 1, q); if (dist(sw[1], sw[2] || [1e9, 1e9]) < 14) sw.splice(1, 1); } }
    old.forEach((o, k) => { if (dist(o, sw[k]) > 2) lines.forEach(M => [0, M.pts.length - 1].forEach(i => { if (dist(M.pts[i], o) < 2.5) M.pts[i] = sw[k].slice(); })); });       // streets that ended there follow
    const mid0 = old[0], mid1 = old[1];
    ix.ramps.forEach(r => {
      const e = along(r[0]); r.info = e; r.outer = dist(r[r.length - 1], mid0) < dist(r[r.length - 1], mid1); r.junction = r.outer ? sw[0] : sw[1];
      const f = e.side, up = (f > 0 ? e.s < hs : e.s > hs);   // the right-hand carriageway of the side the arc is on; upstream of the street = diagonal exit
      const turning = (() => { let t = 0, ph = null; for (let i = 1; i < r.length; i++) { const h = Math.atan2(r[i][1] - r[i - 1][1], r[i][0] - r[i - 1][0]); if (ph !== null) t += Math.abs(Math.atan2(Math.sin(h - ph), Math.cos(h - ph))); ph = h; } return t; })();
      const isLoop = turning > 3.4, exitKind = isLoop ? !up : up;                      // a cloverleaf's loops are the other way round: traffic leaves AFTER the crossing and loops round 270 degrees back to the street, and joins BEFORE it
      r.f = f; r.isLoop = isLoop; r.kind = exitKind ? 'exit' : 'entry';
      // the gore: where the auxiliary lane becomes the slip road, D_GORE from the crossing, nearer when there is no room (the end of the interstate, or a
      // river: the slip road has to leave at ground level, clear of the bridge's own approach)
      const total = polyLen(H), way = (exitKind ? -1 : 1) * f; let D = D_GORE;
      const bad = d => { const g = hs + way * d; if (g < THROAT + 60 || g > total - THROAT - 60) return true;
        for (let x = -LINK; x <= 60; x += 10) { const q = atLen(H, Math.max(0, Math.min(total, g - way * x))); if (RIVERS.some(rv => nearestOnPoly(q.x, q.z, rv.pts).d < rv.half + 72)) return true; } return false; };
      while (D > 130 && bad(D)) D -= 10;
      r.plan = { gore: hs + way * D, D };
    });
  });
  // ---- the road out of town, part 1: its path, and where its cloverleaf's slip roads touch the interstate ---------------------------------
  const CL = { E0: 45, FL: 45, R: 67, V: 330, RHO: 60, CS: 290, ARC: 14 };     // cloverleaf: loops leave E0 past the crossing on a FL-long lane and turn on radius R (= E0 + FL - 23) in ARC pieces; the outer ramps start V out; the city side's meet the interstate CS out.
  // Keep the pieces long (15 u or more): every bend in a road is rounded and levelled, so short pieces on a slope turn into steps (tools/check.mjs smooth).
  let OP = null;
  if (OR) {
    const px = TP(OR.pts), cl = IX.find(x => x.clover && x.P);
    if (cl) {                                                  // the cloverleaf's road starts 30 u on the city side of the old interchange's inner junction (room for the bridge to come down)
      const a = cl.sw[1], b = cl.sw[2] || cl.sw[1], l = dist(a, b) || 1, k = Math.min(30, l - 20) / l;
      cl.start = [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]; px[0] = cl.start.slice();
    }
    const P = spline(px, 25);
    if (!cl) { const q0 = hook(P[0], 60); if (q0) P[0] = q0.slice(); else warnings.push('the road out of town does not reach the street map'); }
    OP = { P, cl, ps: 0, hs: 0 };
    if (cl) {
      let hit = null, pa = 0;
      for (let j = 1; j < P.length && !hit; j++) { let ha = 0; for (let i = 1; i < H.length && !hit; i++) {
        const r = segInter(P[j - 1], P[j], H[i - 1], H[i]);
        if (r) hit = { ps: pa + r.t * dist(P[j - 1], P[j]), hs: ha + r.u * dist(H[i - 1], H[i]) };
        ha += dist(H[i - 1], H[i]); } pa += dist(P[j - 1], P[j]); }
      if (!hit) { warnings.push('the road out of town misses the interstate: no cloverleaf'); OP.cl = null; }
      else Object.assign(OP, hit);
    }
  }
  hwBarrier.pts = H;
  // the freeway: two one-way carriageways either side of a median, each the same three lanes from one end to the other (hwLanes.js). They start and end at
  // the street they come out of through a short funnel (`hwEnd`), so the first metre of highway already has highway lanes.
  const HL = hasHW ? smoothLine(H) : null, hOff = s => medianOffset(s, HL.total);
  const stationsOf = (total, extra) => {                       // vertices of the carriageways: every ~50 u, plus the places slip roads are tied to
    const must = [THROAT, total - THROAT, ...extra].filter(v => v >= THROAT && v <= total - THROAT).sort((a, b) => a - b).filter((v, i, a) => !i || v - a[i - 1] > 3.5), out = [];
    must.forEach((v, i) => { out.push(v); const nx = must[i + 1]; if (nx === undefined) return; const n = Math.max(1, Math.round((nx - v) / 50)); for (let k = 1; k < n; k++) out.push(v + (nx - v) * k / n); });
    return out;
  };
  const hwKeep = [];
  if (hasHW) {
    const at = [];
    IX.forEach(ix => { if (ix.P && !ix.clover) ix.ramps.forEach(r => { const ex = r.kind === 'exit'; r.tie = r.plan.gore + (ex ? -1 : 1) * r.f * LINK; at.push(r.tie); }); });
    if (OP && OP.cl) [-1, 1].forEach(sg => at.push(OP.hs + sg * (CL.E0 - LINK), OP.hs + sg * (CL.V + CL.FL + LINK), OP.hs + sg * (CL.CS + LINK)));
    const sl = stationsOf(HL.total, at), side = f => sl.map(s => HL.side(s, f * hOff(s)));
    const fw = side(1), bw = side(-1).reverse(), A = H[0], B = H[H.length - 1], one = { keepEnds: true, oneWay: true, name: 'Interstate', noJoin: true, fixedEnds: true };
    lines.push({ id: 'HWFa', cls: 'hwEnd', pts: [A.slice(), fw[0]], ...one }, { id: 'HWF', cls: 'hw', pts: fw, keepXZ: hwKeep, ...one }, { id: 'HWFb', cls: 'hwEnd', pts: [fw[fw.length - 1], B.slice()], ...one });
    lines.push({ id: 'HWBa', cls: 'hwEnd', pts: [B.slice(), bw[0]], ...one }, { id: 'HWB', cls: 'hw', pts: bw, keepXZ: hwKeep, ...one }, { id: 'HWBb', cls: 'hwEnd', pts: [bw[bw.length - 1], A.slice()], ...one });
  }
  IX.forEach(ix => {
    if (!ix.P) return;
    ix.ramps.forEach(r => {
      // x: distance along the carriageway in the slip road's direction away from the gore. It leaves as the auxiliary lane, eases over to 23 u from the median
      // line and then swings to its junction with the street in one smooth curve, arriving at about 60 degrees.
      const { f, kind } = r, ex = kind === 'exit', g = r.plan.gore, u = ex ? f : -f, LL = 2 * CAR_OFF, X1 = Math.min(90, r.plan.D * 0.42);
      const at = (x, l) => HL.side(g + u * x, f * l), out = [];
      const n1 = Math.max(4, Math.round(X1 / 15)); for (let k = 0; k <= n1; k++) { const x = X1 * k / n1, l0 = hOff(g + u * x) + AUX_LAT; out.push(at(x, l0 + (LL - l0) * smooth(x / X1))); }
      const e = HL.at(g + u * X1), T0 = [e.dx * u, e.dz * u], J = r.junction, A = out[out.length - 1], P = ix.P, od = dist(J, P) || 1, O = [(J[0] - P[0]) / od, (J[1] - P[1]) / od];
      let T1 = [T0[0] * 0.85 + O[0] * 0.55, T0[1] * 0.85 + O[1] * 0.55]; const tl = Math.hypot(T1[0], T1[1]); T1 = [T1[0] / tl, T1[1] / tl];
      let pts;
      if (r.isLoop) pts = out.concat(r.slice(1, -1), [J]);                      // a loop traced on the map keeps its traced shape
      else {
        const ch = dist(A, J), B1 = [A[0] + T0[0] * ch * 0.42, A[1] + T0[1] * ch * 0.42], B2 = [J[0] - T1[0] * ch * 0.38, J[1] - T1[1] * ch * 0.38], n = Math.max(5, Math.round(ch / 17)); pts = out.slice();
        for (let k = 1; k <= n; k++) { const t = k / n, q = 1 - t; pts.push([0, 1].map(j => q * q * q * A[j] + 3 * q * q * t * B1[j] + 3 * q * t * t * B2[j] + t * t * t * J[j])); }
      }
      const tie = HL.side(r.tie, f * hOff(r.tie)); hwKeep.push(tie);
      ramps.push({ pts: ex ? pts : pts.slice().reverse(), kind, f, ix, inside: true, tie, tieAt: ex ? 'start' : 'end', gore: g, on: 'H', no: String(50 + ix.no), label: ix.label });
    });
    // the street: outer junction -> over the interstate -> inner junction -> into the city
    const d0 = [ix.sw[0][0] - ix.sw[1][0], ix.sw[0][1] - ix.sw[1][1]], l0 = Math.hypot(d0[0], d0[1]) || 1;   // a short tail beyond the outer junction gives the bridge room (the tail itself is pruned as a stub)
    if (ix.clover && OP && OP.cl) { lines.push({ id: 'IXS' + ix.no, cls: ix.cls, pts: [ix.start, ix.sw[ix.sw.length - 1]], bridge: true, noBridge: 'highway' }); return; }   // only the stub from the junction into the city is left
    lines.push({ id: 'IXS' + ix.no, cls: ix.cls, pts: [[ix.sw[0][0] + d0[0] / l0 * 70, ix.sw[0][1] + d0[1] / l0 * 70], ...ix.sw], bridge: true, crossHW: true, ixStreet: true });
  });
  // ---- the road out of town, part 2 (OUTROADS in outroads.js: { to, name, pts, clover? }) -------------------------------------------------
  // A long interstate from the edge of the city (pts[0]) out to a tunnel mouth (the last point), where interstate.js sends the player on
  // to the city named in `to`. It is built like the city's own interstate: two one-way carriageways either side of a median that come
  // together into the street they start from. At the far end they do not stop: hidden inside the tunnel's hill the outbound carriageway
  // swings round in a wide loop and comes back as the inbound one, so AI traffic drives into the tunnel and a steady stream comes back
  // out of it, with no dead end.
  let OUT = null;
  if (OP) {
    const io = OR, P = OP.P, cl = OP.cl;
    const total = polyLen(P), LOOP_R = 48, LOOP_L = 110, sm = smooth, DECK = 25, PLAT = 86, APP = 144, PL = smoothLine(P);
    const at = s => { const p = PL.at(s); return { x: p.x, z: p.z, rx: -p.dz, rz: p.dx, dx: p.dx, dz: p.dz }; };
    const offAt = s => medianOffset(s, 1e9);
    const sl = stationsOf(total + THROAT, cl ? [OP.ps - (CL.E0 - LINK), OP.ps + CL.E0 - LINK, OP.ps + CL.V + CL.FL + LINK, total] : [total]).filter(v => v <= total + 0.01);
    const side = f => sl.map(s => PL.side(s, f * offAt(s)));
    const out = side(1), back = side(-1).reverse();
    const M = at(total), lp = (s, lat) => [M.x + M.dx * s + M.rx * lat, M.z + M.dz * s + M.rz * lat], loop = [];
    const TUBE = 72;                                             // straight on for the length of the tunnel tubes, so nothing is seen to turn inside them
    loop.push(lp(TUBE, CAR_OFF));
    for (let k = 1; k <= 6; k++) loop.push(lp(TUBE + LOOP_L * k / 6, CAR_OFF + (LOOP_R - CAR_OFF) * sm(k / 6)));
    for (let k = 1; k <= 12; k++) { const a = Math.PI * k / 12; loop.push(lp(TUBE + LOOP_L + LOOP_R * Math.sin(a), LOOP_R * Math.cos(a))); }
    for (let k = 5; k >= 1; k--) loop.push(lp(TUBE + LOOP_L * k / 6, -(CAR_OFF + (LOOP_R - CAR_OFF) * sm(k / 6))));
    loop.push(lp(TUBE, -CAR_OFF));
    const name = io.name || 'Interstate';

    // ---- the cloverleaf: the road out of town bridges the interstate; in each of the four quarters a loop (the left turn, 270 degrees
    // to the right) and an outer ramp (the right turn) join the two. On the city side there is no room for a long outer ramp, so those
    // two start and end at the junction where the road out of town begins, as the old interchange's slip roads did.
    const keepXZ = [], cramps = [];
    if (cl) {
      // the bridge: level at 4.6 over the interstate and on to PLAT (the loops join it there: a junction needs level road), then down to the ground at APP
      const elP = d => d <= PLAT ? 4.6 : d >= APP ? 0 : 4.6 * (1 - (d - PLAT) / (APP - PLAT));
      const elR = d => d <= PLAT ? 4.6 : Math.max(elP(d), 4.6 - 0.05 * (d - PLAT));        // a slip road beside the slope comes down a little more gently than the bridge does
      const RH = { sc: OP.hs, at: s => HL.at(s), off: s => hOff(s), el: () => 0, isH: true };
      const RP = { sc: OP.ps, at: s => PL.at(s), off: offAt, el: elR, isH: false };
      const LL = 2 * CAR_OFF, ARC_N = CL.ARC, TOP = 4.6;
      const quarter = (A, sa, B) => {
        const ta = A.at(A.sc), tb = B.at(B.sc), da = [sa * ta.dx, sa * ta.dz], sb = (da[1] * tb.dx - da[0] * tb.dz) > 0 ? 1 : -1;    // b = left of a
        const onA = (u, lat) => { const p = A.at(A.sc + sa * u); return [p.x - sa * p.dz * lat, p.z + sa * p.dx * lat]; };
        const onB = (v, lat) => { const p = B.at(B.sc - sb * v); return [p.x - sb * p.dz * lat, p.z + sb * p.dx * lat]; };
        const map = (u, v) => { const pa = onA(u, v), pb = onB(v, u), w = u * u / ((u * u + v * v) || 1); return [pa[0] * w + pb[0] * (1 - w), pa[1] * w + pb[1] * (1 - w)]; };
        const offA = u => A.off(A.sc + sa * u), offB = v => B.off(B.sc - sb * v);
        return { A, B, sa, sb, onA, onB, map, offA, offB };
      };
      const push = (pts, elevs, rec) => { cramps.push({ pts, elevs, ...rec }); };
      // the loop: leaves A just past the crossing, runs beside it for FL, turns three quarters of a circle and joins B before the crossing
      const loopRamp = Q => {
        // Beside the interstate (on the ground) the slip road's own lane is FL long. Beside the bridge it is short (FLB) and level with the
        // bridge, so that where the two still overlap they are at one height; from there it runs on beside the bridge to where the circle
        // starts and comes down steadily all the way round the loop.
        const { E0, FL, R } = CL, FLB = 36, cu = E0 + FL, cv = LL + R, pts = [], el = [], fa = Q.A.isH ? FL : FLB, fb = Q.B.isH ? FL : FLB;
        const head = [], mid = [], tail = [];
        for (let k = 0; k <= 4; k++) { const u = E0 + fa * k / 4; head.push(k === 0 ? Q.onA(u, Q.offA(u) + AUX_LAT) : Q.map(u, Q.offA(u) + AUX_LAT + (LL - Q.offA(u) - AUX_LAT) * sm(k / 4))); }
        if (fa < FL) mid.push(Q.map(cu, LL));
        for (let k = 1; k < ARC_N; k++) { const th = 1.5 * Math.PI * k / ARC_N; mid.push(Q.map(cu + R * Math.sin(th), cv - R * Math.cos(th))); }
        if (fb < FL) mid.push(Q.map(LL, cv));
        for (let k = 0; k <= 4; k++) { const v = E0 + fb - fb * k / 4; tail.push(k === 4 ? Q.onB(v, Q.offB(v) + AUX_LAT) : Q.map(LL - (LL - Q.offB(v) - AUX_LAT) * sm(k / 4), v)); }
        const eA = Q.A.isH ? 0 : TOP, eB = Q.B.isH ? 0 : TOP;
        // heights: level along both lanes, a steady slope (by distance) between the end of one and the start of the other
        const run = [head[head.length - 1], ...mid, tail[0]], acc = [0]; for (let i = 1; i < run.length; i++) acc.push(acc[i - 1] + dist(run[i - 1], run[i]));
        head.forEach(p => { pts.push(p); el.push(eA); });
        mid.forEach((p, i) => { pts.push(p); el.push(eA + (eB - eA) * acc[i + 1] / acc[acc.length - 1]); });
        tail.forEach(p => { pts.push(p); el.push(eB); });
        return { pts, el, ties: [[Q.onA(E0 - LINK, Q.offA(E0 - LINK)), 'start'], [Q.onB(E0 - LINK, Q.offB(E0 - LINK)), 'end']] };
      };
      // the outer ramp: leaves B a long way before the crossing, cuts the corner outside the loop and joins A well past the crossing
      const outerRamp = Q => {
        const { V, FL, RHO } = CL, pts = [];
        for (let k = 0; k <= 4; k++) { const v = V + FL - FL * k / 4; pts.push(k === 0 ? Q.onB(v, Q.offB(v) + AUX_LAT) : Q.map(Q.offB(v) + AUX_LAT + (LL - Q.offB(v) - AUX_LAT) * sm(k / 4), v)); }
        for (let k = 1; k <= 3; k++) { const f = Math.PI / 4 * k / 3; pts.push(Q.map(LL + RHO - RHO * Math.cos(f), V - RHO * Math.sin(f))); }
        for (let k = 3; k >= 0; k--) { const f = Math.PI / 4 * k / 3; pts.push(Q.map(V - RHO * Math.sin(f), LL + RHO - RHO * Math.cos(f))); }
        for (let k = 1; k <= 4; k++) { const u = V + FL * k / 4; pts.push(k === 4 ? Q.onA(u, Q.offA(u) + AUX_LAT) : Q.map(u, LL - (LL - Q.offA(u) - AUX_LAT) * sm(k / 4))); }
        const w = V + FL + LINK; return { pts, el: pts.map(() => 0), ties: [[Q.onB(w, Q.offB(w)), 'start'], [Q.onA(w, Q.offA(w)), 'end']] };
      };
      // the city side's outer ramp: between the interstate (p along it) and the junction at the start of the road out of town (q = OP.ps along that)
      const cityRamp = (Q, hIsA) => {
        const J = OP.ps, C0 = CL.CS - 46, way = [[0, J], [50, J - 6], [105, J - 17], [148, 152], [172, 112], [188, 70], [206, 40], [C0 - 16, LL + 0.8], [C0, LL]];
        const sp = spline(way, 18), pq = sp.concat([1, 2, 3, 4].map(k => [C0 + 46 * k / 4, LL - (LL - CAR_OFF - AUX_LAT) * sm(k / 4)]));
        const pts = pq.map(([p, q], i) => i === 0 ? (hIsA ? Q.onB(J, 0) : Q.onA(J, 0)) : i === pq.length - 1 ? (hIsA ? Q.onA(p, CAR_OFF + AUX_LAT) : Q.onB(p, CAR_OFF + AUX_LAT)) : (hIsA ? Q.map(p, q) : Q.map(q, p)));
        const w = CL.CS + LINK; return { pts: hIsA ? pts : pts.reverse(), el: pts.map(() => 0), ties: [hIsA ? [Q.onA(w, CAR_OFF), 'end'] : [Q.onB(w, CAR_OFF), 'start']] };
      };
      [[RH, 1, RP], [RH, -1, RP], [RP, 1, RH], [RP, -1, RH]].forEach(([A, sa, B]) => {
        const Q = quarter(A, sa, B);
        // which side of the interstate this quarter is on: the city (where the road out of town starts, OP.ps before the crossing) or the open country
        const city = A.isH ? Q.sb > 0 : sa < 0;
        const lr = loopRamp(Q);
        const name = (R2, dir) => R2.isH ? (dir > 0 ? 'I-90 South' : 'I-90 North') : (dir > 0 ? (OR.exit || OR.name) : 'Downtown'), no = 50 + cl.no;
        push(lr.pts, lr.el, { ties: lr.ties, kind: 'exit', on: A.isH ? 'H' : 'P', f: sa, gore: A.sc + sa * CL.E0, no: no + 'B', label: name(B, Q.sb), ix: cl, inside: true });
        const orr = city ? cityRamp(Q, A.isH) : outerRamp(Q);
        push(orr.pts, orr.el, { ties: orr.ties, kind: city && !B.isH ? 'entry' : 'exit', on: B.isH ? 'H' : 'P', f: Q.sb, gore: B.sc - Q.sb * (city ? CL.CS : CL.V + CL.FL), no: no + 'A', label: name(A, sa), ix: cl, inside: true });    // the outer ramp runs B -> A
        [lr, orr].forEach(r => r.ties.forEach(t => { keepXZ.push(t[0]); hwKeep.push(t[0]); }));
      });
    }
    const one = { keepEnds: true, oneWay: true, name, outroad: true, noJoin: true, fixedEnds: true }, J0 = P[0].slice();
    lines.push({ id: 'OUTa', cls: 'hwEnd', pts: [J0, out[0]], ...one });
    lines.push({ id: 'OUT', cls: 'hw', pts: [...out, ...loop, ...back], ...one, crossHW: !!cl, crossProf: { d1: DECK, plat: PLAT, d2: APP, h: 4.6 }, keepXZ });
    lines.push({ id: 'OUTb', cls: 'hwEnd', pts: [back[back.length - 1], J0.slice()], ...one });
    cramps.forEach((r, i) => { ramps.push(r); r.custom = true; });
    OUT = { to: io.to, name, sign: io.sign || String(io.to).toUpperCase(), pts: P, total, mouth: { x: M.x, z: M.z, dx: M.dx, dz: M.dz }, loopR: LOOP_R, loopL: LOOP_L, tube: TUBE, off: CAR_OFF,
      start: cl ? OP.ps + CL.V + CL.FL + 30 : 150 };       // where the open road begins (beyond the cloverleaf, if there is one)
  }
  ramps.forEach((r, i) => {
    lines.push({ id: 'RP' + i, cls: 'ramp', pts: r.pts, noJoin: true, ramp: r, fixedEnds: true, ...(r.custom ? { elevs: r.elevs } : {}) });
    (r.ties || (r.tie ? [[r.tie, r.tieAt]] : [])).forEach(([q, end], k) => {                 // the invisible tie between the carriageway and the slip road
      const st = end === 'start', p = st ? r.pts[0] : r.pts[r.pts.length - 1], el = r.elevs ? (st ? r.elevs[0] : r.elevs[r.elevs.length - 1]) : 0;
      lines.push({ id: 'LK' + i + '_' + k, cls: 'link', pts: st ? [q, p] : [p, q], elevs: [el, el], noJoin: true, fixedEnds: true, keepEnds: true, oneWay: true, ramp: r, entry: !st });
    });
  });

  // ---- barriers for the bridge builder -----------------------------------------------------------------------------------------------------
  const barriers = RIVERS.map(r => ({ kind: 'river', half: r.half, pts: r.pts })).concat(hasHW ? [hwBarrier] : []);
  const net = buildNetwork(lines, barriers, { warn: m => warnings.push(m), minEdge: 13, stubLen: hasHW ? 90 : (+process.env.STUB || 320) });
  return { net, lines, H, warnings, IX, ramps, CAR_OFF, ENTRY_END, OUT, cloverAt: OP && OP.cl ? atLen(H, OP.hs) && [atLen(H, OP.hs).x, atLen(H, OP.hs).z] : null };
}
