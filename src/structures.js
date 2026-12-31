// Solid concrete for every raised road: deck slabs, bridge piers (a single pillar in the freeway median where a
// street crosses it), and walls along the sides of a ramp while it is still low enough to drive under. All of it
// is also returned as collision polygons (with a `ymax`, so a car riding the deck itself is never blocked).
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { buildEdgesByNode, buildVerticalCurves, elevationAlongEdge, buildHorizontalCurve, buildBanks, edgeCentreline, rightHalf } from './roadMath.js';
import { isMain, LANE_W, auxOpen } from './hwLanes.js';
import { createRiverField } from './rivers.js';

export const WALL_MIN_Y = 0.25, WALL_MAX_Y = 3.0;     // walls stand where the deck is between these heights
const concrete = new THREE.MeshStandardMaterial({ color: 0x9c9a94, roughness: 0.92, metalness: 0.02 });
const concreteDark = new THREE.MeshStandardMaterial({ color: 0x7d7b76, roughness: 0.95 });

// a prism along a segment: lateral interval [l0, l1] (perp to the segment), bottoms yb0/yb1 and tops yt0/yt1 at its two ends
function prism(a, b, l0, l1, yb0, yb1, yt0, yt1) {
  // l0 / l1 may be pairs [at a, at b]; where the points carry their own heading the ends are mitred, so consecutive pieces follow a bend without gaps
  const h = Math.atan2(b.z - a.z, b.x - a.x), ha = a.h ?? h, hb = b.h ?? h, L = (l, e) => (Array.isArray(l) ? l[e] : l);
  const P0 = (p, hh, l, y) => [p.x + Math.sin(hh) * l, y, p.z - Math.cos(hh) * l], la = [L(l0, 0), L(l1, 0)], lb = [L(l0, 1), L(l1, 1)];
  const P = (p, l, y) => { const at = p === a, k = l === l0 ? 0 : 1; return P0(p, at ? ha : hb, (at ? la : lb)[k], y); };
  const v = [P(a, l0, yb0), P(a, l1, yb0), P(b, l1, yb1), P(b, l0, yb1), P(a, l0, yt0), P(a, l1, yt0), P(b, l1, yt1), P(b, l0, yt1)];
  const f = [[0, 1, 2, 3], [4, 7, 6, 5], [0, 4, 5, 1], [3, 2, 6, 7], [0, 3, 7, 4], [1, 5, 6, 2]];
  const pos = [];
  f.forEach(([i, j, k, m]) => { [i, j, k, i, k, m].forEach(q => pos.push(...v[q])); });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}
function segInter(a, b, c, d) {
  const r = [b[0] - a[0], b[1] - a[1]], s = [d[0] - c[0], d[1] - c[1]], den = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(den) < 1e-9) return null;
  const t = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / den, u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? { t, u } : null;
}

export function buildStructures(city) {
  const riverField = createRiverField(city.rivers);
  const group = new THREE.Group(), colliders = [], piers = [], walls = [], parapets = [];
  const nodes = city.roadNodes, edges = city.roadEdges;
  const vc = buildVerticalCurves(nodes, buildEdgesByNode(edges));
  const light = [], dark = [], rail = [], post = [], railCol = [];
  const byNode = buildEdgesByNode(edges);
  const quad = (cx, cz, ux, uz, hl, hw) => [[cx + ux * hl - uz * hw, cz + uz * hl + ux * hw], [cx + ux * hl + uz * hw, cz + uz * hl - ux * hw],
    [cx - ux * hl + uz * hw, cz - uz * hl - ux * hw], [cx - ux * hl - uz * hw, cz - uz * hl + ux * hw]];
  const hwLine = city.hwLine || [];
  const curveInfo = {}; for (const id in nodes) { const c = buildHorizontalCurve(id, nodes, byNode); if (c) curveInfo[id] = c; }
  const bankFor = buildBanks(nodes, byNode), deg = id => (byNode[id] || []).filter(q => !q.link).length;

  // a barrier must not stand inside another road's deck: where a slip road merges onto a raised highway, each one's parapet would otherwise
  // cut across the other's lanes. A grid of the road segments answers "is this point on another road at about this height?"
  const GRID = 40, segGrid = new Map();
  edges.forEach(e2 => {
    if (e2.structure === 'tunnel' || e2.link) return;
    const A2 = nodes[e2.from], B2 = nodes[e2.to], r = (e2.width || 9) / 2 + 2 + (e2.aux ? LANE_W : 0);
    const x0 = Math.floor((Math.min(A2.x, B2.x) - r) / GRID), x1 = Math.floor((Math.max(A2.x, B2.x) + r) / GRID), z0 = Math.floor((Math.min(A2.z, B2.z) - r) / GRID), z1 = Math.floor((Math.max(A2.z, B2.z) + r) / GRID);
    for (let a = x0; a <= x1; a++) for (let b = z0; b <= z1; b++) { const k = a + ',' + b; (segGrid.get(k) || segGrid.set(k, []).get(k)).push(e2); }
  });
  function onOtherRoad(e, x, z, y, margin = -0.5) {
    const l = segGrid.get(Math.floor(x / GRID) + ',' + Math.floor(z / GRID)); if (!l) return false;
    for (const e2 of l) {
      if (e2 === e) continue;
      const A2 = nodes[e2.from], B2 = nodes[e2.to], dx = B2.x - A2.x, dz = B2.z - A2.z, L2 = Math.hypot(dx, dz); if (L2 < 1) continue;
      const t = Math.max(0, Math.min(1, ((x - A2.x) * dx + (z - A2.z) * dz) / (L2 * L2))), d = Math.hypot(x - (A2.x + dx * t), z - (A2.z + dz * t));
      const right = e2.aux && (x - A2.x - dx * t) * -dz + (z - A2.z - dz * t) * dx > 0;
      if (d < (right ? rightHalf(e2, t * L2) : (e2.width || 9) / 2) + margin && Math.abs(elevationAlongEdge(e2, t * L2, nodes, vc) - y) < 2.5) return true;
    }
    return false;
  }

  edges.forEach(e => {
    if (e.structure === 'tunnel' || e.link || e.throat) return;
    const A = nodes[e.from], B = nodes[e.to];
    const len = Math.hypot(B.x - A.x, B.z - A.z); if (len < 2) return;
    const ux = (B.x - A.x) / len, uz = (B.z - A.z) / len, hw = e.width / 2;
    const at = s => ({ x: A.x + ux * s, z: A.z + uz * s, y: elevationAlongEdge(e, s, nodes, vc) });
    const raised = Math.max(A.elevation, B.elevation) > WALL_MIN_Y;
    // everything beside the road is set out along its true centre line, so rails and parapets follow the bends
    const line = () => edgeCentreline(e, nodes, byNode, curveInfo, vc, bankFor, 2).map(p => ({ ...p, y: p.y + hw * Math.abs(Math.sin(p.bank)) }));
    // (sideways positions here: + is LEFT of travel) how far out the pavement ends on each side
    const edgeAt = (side, p) => (side > 0 ? hw : rightHalf(e, p.s));
    // guard rails along both sides of a freeway on the ground; they stop where a slip road branches off
    if (!raised && isMain(e) && (e.structure || 'surface') === 'surface') {
      const pts = line().filter((p, i, l) => i % 2 === 0 || i === l.length - 1);
      [1, -1].forEach(side => {
        for (let i = 0; i + 1 < pts.length; i++) {
          const pa = pts[i], pb = pts[i + 1], g = side > 0 ? 0.2 : 0.9, la = edgeAt(side, pa) + g, lb = edgeAt(side, pb) + g, mx = (pa.x + pb.x) / 2, mz = (pa.z + pb.z) / 2, hm = Math.atan2(pb.z - pa.z, pb.x - pa.x), lm = (la + lb) / 2 * side;
          const cx = mx + Math.sin(hm) * lm, cz = mz - Math.cos(hm) * lm;
          if (onOtherRoad(e, cx, cz, pa.y, 0.7) || onOtherRoad(e, pa.x + Math.sin(pa.h) * la * side, pa.z - Math.cos(pa.h) * la * side, pa.y, 0.7) || onOtherRoad(e, pb.x + Math.sin(pb.h) * lb * side, pb.z - Math.cos(pb.h) * lb * side, pb.y, 0.7)) continue;
          rail.push(prism(pa, pb, [side * la, side * lb], [side * (la + 0.12), side * (lb + 0.12)], pa.y + 0.5, pb.y + 0.5, pa.y + 0.82, pb.y + 0.82));                       // the W-beam
          const pe = { x: pa.x + Math.cos(pa.h) * 0.14, z: pa.z + Math.sin(pa.h) * 0.14, h: pa.h };
          post.push(prism(pa, pe, side * (la + 0.13), side * (la + 0.25), pa.y, pa.y, pa.y + 0.9, pa.y + 0.9));   // post
          const dl = Math.hypot(pb.x - pa.x, pb.z - pa.z) || 1;
          railCol.push({ kind: 'parcel', footprint: quad(cx, cz, (pb.x - pa.x) / dl, (pb.z - pa.z) / dl, dl / 2 + 0.1, 0.22), blocksCar: true, destructible: false, response: 'bounce', destroyed: false });
        }
      });
    }
    if (!raised || e.drawbridge) return;                           // (the drawbridge brings its own deck, leaves and abutments: drawbridge.js)
    const cl = line(), n = cl.length - 1;
    const bridge = e.structure === 'bridge';
    let prev = cl[0];
    for (let i = 1; i <= n; i++) {
      const cur = cl[i], my = (prev.y + cur.y) / 2, r0 = edgeAt(-1, prev), r1 = edgeAt(-1, cur), rm = (r0 + r1) / 2, R = o => [-r0 - o, -r1 - o];      // R(o): o beyond the pavement on the right
      if (bridge) {
        if (my > 0.6) light.push(prism(prev, cur, R(0.35), hw + 0.35, prev.y - 0.95, cur.y - 0.95, prev.y - 0.04, cur.y - 0.04));   // deck slab
        // crash barrier along both sides
        if (my > 0.6) { const dxb = cur.x - prev.x, dzb = cur.z - prev.z, dlb = Math.hypot(dxb, dzb) || 1, mxb = (prev.x + cur.x) / 2, mzb = (prev.z + cur.z) / 2;
          if (!onOtherRoad(e, mxb + dzb / dlb * (hw + 0.1), mzb - dxb / dlb * (hw + 0.1), my)) dark.push(prism(prev, cur, hw - 0.1, hw + 0.35, prev.y, cur.y, prev.y + 0.75, cur.y + 0.75));
          if (!onOtherRoad(e, mxb - dzb / dlb * (rm + 0.1), mzb + dxb / dlb * (rm + 0.1), my)) dark.push(prism(prev, cur, R(0.35), R(-0.1), prev.y, cur.y, prev.y + 0.75, cur.y + 0.75)); }
      }
      // parapet: a solid barrier along both edges of every raised deck, high enough that a car can neither drive through nor jump over it
      const sMid = (prev.s + cur.s) / 2, nearJunction = (deg(e.from) >= 3 && sMid < 18) || (deg(e.to) >= 3 && sMid > len - 18);      // a side street or slip road joins here: the barrier gives way
      if (my > 0.5 && !nearJunction) {
        const dx = cur.x - prev.x, dz = cur.z - prev.z, dl = Math.hypot(dx, dz) || 1, cx = (prev.x + cur.x) / 2, cz = (prev.z + cur.z) / 2;
        [1, -1].forEach(side => {
          const hs = side > 0 ? hw : rm;
          if (onOtherRoad(e, cx + dz / dl * side * (hs + 0.1), cz - dx / dl * side * (hs + 0.1), my)) return;       // another road's lanes are here: no barrier
          if (!bridge) { const l0 = side > 0 ? hw - 0.1 : R(0.35), l1 = side > 0 ? hw + 0.35 : R(-0.1); dark.push(prism(prev, cur, l0, l1, prev.y, cur.y, prev.y + 0.75, cur.y + 0.75)); }
          {
            const lc = side * (hs + 0.12), px0 = cx + dz / dl * lc * 1, pz0 = cz - dx / dl * lc * 1;
            parapets.push({ kind: 'parcel', footprint: quad(px0, pz0, dx / dl, dz / dl, dl / 2 + 0.2, 0.4), blocksCar: true, destructible: false, response: 'bounce', destroyed: false, ymin: my - 0.7, ymax: my + 6, parapet: true, edgeId: e.id, y: my, ex: px0, ez: pz0 });
          }
        });
      }
      // solid sides while the deck is low
      if (my > WALL_MIN_Y && my < WALL_MAX_Y && !(bridge && my > 2.2 && false)) {
        [1, -1].forEach(side => {
          { const dw = cur.x - prev.x, zw = cur.z - prev.z, lw = Math.hypot(dw, zw) || 1; const hs = side > 0 ? hw : rm; if (onOtherRoad(e, (prev.x + cur.x) / 2 + zw / lw * side * (hs + 0.1), (prev.z + cur.z) / 2 - dw / lw * side * (hs + 0.1), my)) return; }
          const l0 = side > 0 ? hw - 0.15 : -rm - 0.55, l1 = side > 0 ? hw + 0.55 : -rm + 0.15;
          light.push(prism(prev, cur, l0, l1, 0, 0, Math.max(prev.y - 0.04, 0.05), Math.max(cur.y - 0.04, 0.05)));
          const cx = (prev.x + cur.x) / 2, cz = (prev.z + cur.z) / 2, sl = Math.hypot(cur.x - prev.x, cur.z - prev.z) / 2 + 0.2;
          const lc = (l0 + l1) / 2, ex = Math.sin(Math.atan2(cur.z - prev.z, cur.x - prev.x)), ez = -Math.cos(Math.atan2(cur.z - prev.z, cur.x - prev.x));
          const dx = (cur.x - prev.x), dz = (cur.z - prev.z), dl = Math.hypot(dx, dz) || 1;
          colliders.push({ kind: 'parcel', footprint: quad(cx + ex * lc, cz + ez * lc, dx / dl, dz / dl, sl, (l1 - l0) / 2 + 0.3), blocksCar: true, destructible: false, response: 'bounce', destroyed: false, ymax: my - 0.12, wall: true });
          walls.push({ x: cx + ex * lc, z: cz + ez * lc, y0: prev.y, y1: cur.y });
        });
      }
      prev = cur;
    }
    if (!bridge) return;

    // ---- piers ---------------------------------------------------------------------------------------------------
    const pillar = (x, z, ux2, uz2, hl, hwid, deckY, kind) => {
      const top = deckY - 0.95;
      if (top < 0.8) return;
      const base = Math.min(0, riverField.groundY(x, z)), ph = top - base;          // a pier standing in a river goes down to the river bed
      const g = new THREE.BoxGeometry(hl * 2, ph, hwid * 2);
      g.rotateY(-Math.atan2(uz2, ux2)); g.translate(x, base + ph / 2, z);
      light.push(g);
      // hammerhead beam under the slab, across the full deck width
      const beam = new THREE.BoxGeometry(2.6, 1.2, e.width + 0.2);
      beam.rotateY(-Math.atan2(uz, ux)); beam.translate(x, top - 0.1, z);
      dark.push(beam);
      colliders.push({ kind: 'parcel', footprint: quad(x, z, ux2, uz2, hl + 0.15, hwid + 0.15), blocksCar: true, destructible: false, response: 'bounce', destroyed: false, ymax: deckY - 0.3, pier: true });
      piers.push({ x, z, hl, hw: hwid, ux: ux2, uz: uz2, deckY, kind });
    };
    // where it crosses the freeway: one pillar in the median, on the freeway's centre line
    let crossed = false;
    for (let j = 1; j < hwLine.length && !crossed; j++) {
      const r = segInter([A.x, A.z], [B.x, B.z], hwLine[j - 1], hwLine[j]);
      if (!r) continue;
      crossed = true;
      const x = A.x + (B.x - A.x) * r.t, z = A.z + (B.z - A.z) * r.t, hl = Math.hypot(hwLine[j][0] - hwLine[j - 1][0], hwLine[j][1] - hwLine[j - 1][1]) || 1;
      const tx = (hwLine[j][0] - hwLine[j - 1][0]) / hl, tz = (hwLine[j][1] - hwLine[j - 1][1]) / hl;
      pillar(x, z, tx, tz, 1.7, 1.2, elevationAlongEdge(e, len * r.t, nodes, vc), 'median');
    }
    if (crossed) return;
    // elsewhere (over the river): a wall pier about every 26 units
    const count = Math.floor(len / 26);
    for (let k = 1; k <= count; k++) {
      const s = len * k / (count + 1), p = at(s);
      pillar(p.x, p.z, ux, uz, 1.1, Math.max(1.5, e.width * 0.3), p.y, 'river');
    }
  });

  const addMerged = (list, mat) => {
    if (!list.length) return;
    const parts = list.map(g => { const q = g.index ? g.toNonIndexed() : g; q.deleteAttribute('uv'); return q; });
    const m = new THREE.Mesh(mergeGeometries(parts, false), mat);
    m.castShadow = true; m.receiveShadow = true; group.add(m);
  };
  addMerged(light, concrete); addMerged(dark, concreteDark);
  addMerged(rail, new THREE.MeshStandardMaterial({ color: 0xc4c8cc, roughness: 0.45, metalness: 0.7 })); addMerged(post, concreteDark);
  colliders.push(...railCol, ...parapets);
  return { group, colliders, piers, walls, parapets, onOtherRoad };
}
