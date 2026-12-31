// Shared road-curve math used by both the 3D mesh builder (roads.js) and the ground
// sampler (terrain.js), so the two can never drift apart — the car always rolls to
// match the surface it's actually standing on because both read from this one place.
//
// Horizontal curves are built as real spiral-arc-spiral (clothoid) alignments, the
// same three-piece structure actual highway design uses:
//   1. Entrance spiral — curvature ramps linearly from 0 up to 1/R, while bank angle
//      ramps from flat up to the full superelevation over the same distance.
//   2. Circular arc — constant radius R, full bank held.
//   3. Exit spiral — the mirror image of the entrance spiral, unwinding back to 0.
// A clothoid's defining property is that curvature is linear in arc length, which means
// heading (its integral) is an exact closed-form piecewise quadratic/linear function of
// arc length — no approximation needed there. Position (the integral of cos/sin of that
// heading) has no elementary closed form (this is the Fresnel-integral situation), so
// it's integrated numerically (trapezoidal rule over many samples) instead of using the
// textbook's truncated power-series approximation.
//
// Vertical curves use the standard civil-engineering parabola: at any node where two
// edges meet at different grades, elevation is blended through a parabolic curve
// centered on that node rather than snapping straight from one slope to the other.
//
// Same simplified, game-appropriate numbers as the city editor (not an exact
// civil-engineering spec) — see the editor's comments for the reasoning.
import { isMain, rightExtra, HALF, LANES } from './hwLanes.js';
export const designSpeedKmh = { local: 40, avenue: 70, highway: 120 };
export const frictionAssumed = { local: 0.17, avenue: 0.14, highway: 0.09 };
// Highway corners are sized for a real sweeping bend (a 90-degree turn at the 60-unit trim
// below comes out at roughly a 60-unit radius), not the tight joint a street corner is.
export const cornerTrim = { local: 4, avenue: 7, highway: 60 };
// How long (in world units) the entrance/exit spirals are allowed to run, capped per
// road type — a faster road gets a longer, gentler transition, same idea as a real
// design-speed-based spiral length table.
const spiralCap = { local: 6, avenue: 10, highway: 24 };
// Vertical-curve "K value" stand-in: bigger means a longer, gentler grade transition
// for a given change in slope, scaled up for faster roads same as the horizontal side.
const vcK = { local: 3, avenue: 6, highway: 14 };

export function angleBetween(ax, az, bx, bz) { return Math.atan2(bz - az, bx - ax); }
export function dist(x1, z1, x2, z2) { return Math.hypot(x1 - x2, z1 - z2); }

export function easeInOut(t) { return t * t * (3 - 2 * t); }

export function buildEdgesByNode(edges) {
  const byNode = {};
  edges.forEach(e => {
    (byNode[e.from] ||= []).push(e);
    (byNode[e.to] ||= []).push(e);
  });
  return byNode;
}

// How far back from `nodeId`, measured along `edge`, the *crossing street's* pavement
// ends — i.e. where a crosswalk (and the sidewalk that leads to it) can sit without being
// on top of the intersecting road. Based on the widest *other* road meeting at that node
// (not this edge's own width): a narrow street meeting a wide avenue has to clear the
// avenue's full half-width, which a clearance computed from its own width never did.
// Shared by roads.js (markings + crosswalks) and sidewalks.js (where pedestrians wait and
// cross) so the painted crossing and the walkable one are always the same place.
export function intersectionClearance(nodeId, edge, edgesByNode) {
  let maxHalf = 0;
  (edgesByNode[nodeId] || []).forEach(o => {
    if (o !== edge && !o.link) maxHalf = Math.max(maxHalf, o.throat ? 9 : (o.width || 9) / 2);        // (the two funnels of an interstate's end are together a little wider than one of them)
  });
  return maxHalf + 1.5;
}

export function pointAt(nodes, nodeId, towardId, distance) {
  const n = nodes[nodeId], o = nodes[towardId];
  const ang = angleBetween(n.x, n.z, o.x, o.z);
  return { x: n.x + Math.cos(ang) * distance, y: n.elevation || 0, z: n.z + Math.sin(ang) * distance };
}

// Integrates the unsigned (turnSign = +1) spiral-arc-spiral shape: curvature ramps
// 0 -> 1/R over [0, Ls], holds at 1/R over [Ls, Ls+Lc], then ramps back to 0 over the
// final Ls. Heading is exact (closed-form integral of a piecewise-linear curvature);
// position (u = forward progress, v = lateral progress) is accumulated with the
// trapezoidal rule since cos/sin of a quadratic heading has no elementary antiderivative.
function integrateProfile(Ls, Lc, R, steps) {
  const Ltotal = 2 * Ls + Lc;
  const thetaS = Ls > 0 ? Ls / (2 * R) : 0;
  function headingAt(l) {
    if (Ls <= 1e-6) return Lc > 0 ? l / R : 0;
    if (l <= Ls) return (l * l) / (2 * R * Ls);
    if (l <= Ls + Lc) return thetaS + (l - Ls) / R;
    const l2 = l - (Ls + Lc);
    return thetaS + Lc / R + (1 / R) * (l2 - (l2 * l2) / (2 * Ls));
  }
  const n = Math.max(8, Math.round(steps));
  const dl = Ltotal / n;
  const points = [{ l: 0, u: 0, v: 0, theta: 0 }];
  let u = 0, v = 0, thPrev = 0;
  for (let i = 1; i <= n; i++) {
    const l1 = i * dl;
    const th1 = headingAt(l1);
    u += dl * 0.5 * (Math.cos(thPrev) + Math.cos(th1));
    v += dl * 0.5 * (Math.sin(thPrev) + Math.sin(th1));
    points.push({ l: l1, u, v, theta: th1 });
    thPrev = th1;
  }
  return { points, Ltotal, thetaS };
}

// Integrates a single one-way spiral on its own: curvature ramps linearly from 0 to
// 1/R over its whole length Ls and *keeps going* at that curvature — it does not
// unwind back down. This is distinct from calling integrateProfile(Ls, 0, R, ...): that
// builds entry-spiral-then-exit-spiral (curvature ramps up then straight back down
// again, an S-shaped double spiral of total length 2*Ls), which is the wrong shape for
// deriving a single spiral's own endpoint/shift parameters below.
function integrateSpiralOnly(Ls, R, steps) {
  function headingAt(l) { return (l * l) / (2 * R * Ls); }
  const n = Math.max(8, Math.round(steps));
  const dl = Ls / n;
  let u = 0, v = 0, thPrev = 0;
  for (let i = 1; i <= n; i++) {
    const l1 = i * dl;
    const th1 = headingAt(l1);
    u += dl * 0.5 * (Math.cos(thPrev) + Math.cos(th1));
    v += dl * 0.5 * (Math.sin(thPrev) + Math.sin(th1));
    thPrev = th1;
  }
  return { u, v };
}

// Builds the full spiral-arc-spiral curve at a 2-edge node, returning everything
// roads.js / terrain.js need to draw and sample it. Returns null where no real curve is
// needed (a near-straight pass-through, or a node that isn't a simple 2-way joint).
export function buildHorizontalCurve(nodeId, nodes, edgesByNode) {
  const connected = (edgesByNode[nodeId] || []).filter(e => !e.link);       // the ties between the interstate and its slip roads are not roads
  if (connected.length !== 2 || connected.some(e => e.throat)) return null;
  const n = nodes[nodeId];
  const otherIds = connected.map(e => (e.from === nodeId ? e.to : e.from));
  const o1 = nodes[otherIds[0]], o2 = nodes[otherIds[1]];
  if (!o1 || !o2) return null;

  const h1 = angleBetween(n.x, n.z, o1.x, o1.z);
  const h2 = angleBetween(n.x, n.z, o2.x, o2.z);
  const deflect = Math.atan2(Math.sin(h2 - h1 - Math.PI), Math.cos(h2 - h1 - Math.PI));
  const deflectAbs = Math.abs(deflect);
  if (deflectAbs * 180 / Math.PI < 3) return null;
  const turnSign = deflect >= 0 ? 1 : -1;

  const type = connected[0].type;
  const d1 = dist(o1.x, o1.z, n.x, n.z), d2 = dist(o2.x, o2.z, n.x, n.z);

  // Base radius, same spirit as the old circular-corner model: enough to keep tight
  // intersections from demanding absurdly long transitions. Scaled by the road's own
  // width, not just its type — a corner on a wide multi-lane street needs a visibly
  // bigger turning radius than a narrow one-lane-each-way street, the same way a real
  // road does; using only the fixed per-type constant made every "local" corner the
  // same tight radius regardless of how wide the road actually was, which read as an
  // abrupt, too-sharp turn on anything wider than the original single-lane streets.
  const cornerWidth = Math.max(connected[0].width || 9, connected[1].width || 9);
  const trimBase = Math.min(Math.max(cornerTrim[type] || 6, cornerWidth * 0.8), Math.min(d1, d2) * 0.4);
  const halfTurn = deflectAbs / 2;
  let R = halfTurn > 0.01 ? trimBase / Math.tan(halfTurn) : 999;
  R = Math.max(R, 4);

  let Ls = Math.max(1.5, Math.min(R * 0.5, spiralCap[type] || 8));
  let thetaS = Ls / (2 * R);
  let Lc;
  if (2 * thetaS >= deflectAbs) {
    // The two spirals alone already cover the whole deflection — shrink them to match
    // exactly instead of overshooting (a "spiral-only"/S-S curve: common for a tight
    // angle on a slower road, no constant-radius middle section at all).
    Ls = deflectAbs * R;
    thetaS = Ls / (2 * R);
    Lc = 0;
  } else {
    Lc = (deflectAbs - 2 * thetaS) * R;
  }

  // Integrate just the entry spiral on its own (length Ls, no arc) to get its endpoint
  // offset from the circle it's tangent to — the standard shift parameters k, p — from
  // which the usual tangent-length formula T = (R+p)*tan(deflect/2) + k follows. Using
  // our own numeric integration here (rather than the textbook's truncated series for
  // k/p) keeps this exactly consistent with the samples actually drawn below. This must
  // be the spiral *alone* (l in [0, Ls]), not the full spiral-arc-spiral curve — k and p
  // describe where the spiral itself ends up relative to the circle it hands off to.
  let end = integrateSpiralOnly(Ls, R, 20);
  let k = end.u - R * Math.sin(thetaS);
  let p = end.v - R * (1 - Math.cos(thetaS));
  let T = (R + p) * Math.tan(deflectAbs / 2) + k;

  // If the curve doesn't fit in the straight run available on either side, scale the
  // whole thing down uniformly. Curvature is defined as a fraction of (R, Ls) throughout
  // (theta(l) only depends on l/Ls and R together, not their absolute sizes), so scaling
  // R, Ls and Lc by the same factor scales every length that falls out of the
  // integration (T, k, p, the drawn samples) by that same factor, without re-integrating.
  const maxReach = Math.min(d1, d2) * 0.49;   // at most half of the shorter edge: two neighbouring corners must never overlap (cars would loop back along the path)
  if (T > maxReach && T > 0.0001) {
    const scale = maxReach / T;
    R *= scale; Ls *= scale; Lc *= scale; T *= scale; k *= scale; p *= scale;
  }

  // Superelevation from the *final* radius — a sharper corner banks harder, same
  // side-friction formula as before.
  const v = designSpeedKmh[type] || 50;
  const f = frictionAssumed[type] || 0.14;
  const ef = (v * v) / (127 * Math.max(R, 5));
  const eVal = Math.max(0, ef - f);
  // Superelevation (road banking) is a highway thing only: on ordinary city streets a
  // tilted corner just reads as a road that's broken, so local/avenue corners stay flat
  // (and the car stays level through them — terrain.js reads the same bank value).
  // Highways bank by tan(theta) = v^2 / (r g) (v design speed, r radius in metres, g = 9.81), capped at 10 degrees; the
  // ribbon is lifted by half its width x sin(bank) (roads.js / terrain.js) so the low edge never dips under the ground.
  const bankMax = 0;      // per-corner banking made a bump at every vertex: banking is continuous now, see buildBanks / cornerBanks

  // Re-integrate at the final (possibly scaled) R/Ls/Lc for the actual drawable samples.
  const Ltotal0 = 2 * Ls + Lc;
  const steps = Math.max(16, Math.round(Ltotal0 * 1.5));
  const finalProfile = integrateProfile(Ls, Lc, R, steps);
  const Ltotal = finalProfile.Ltotal;

  const phi = h1 + Math.PI; // world heading of the incoming tangent at TS
  const TS = pointAt(nodes, nodeId, otherIds[0], T);
  const cosPhi = Math.cos(phi), sinPhi = Math.sin(phi);

  const samples = finalProfile.points.map(pt => {
    const vv = pt.v * turnSign;
    const theta = pt.theta * turnSign;
    const worldX = TS.x + pt.u * cosPhi - vv * sinPhi;
    const worldZ = TS.z + pt.u * sinPhi + vv * cosPhi;
    const heading = phi + theta;
    const frac = Ls > 0
      ? (pt.l < Ls ? pt.l / Ls : (pt.l < Ls + Lc ? 1 : (Ltotal - pt.l) / Ls))
      : 1;
    return { x: worldX, z: worldZ, heading, bankRad: bankMax * frac * turnSign, l: pt.l };
  });

  return { trim: T, radius: R, bankMax, turnSign, otherIds, type, samples, length: Ltotal };
}

// --- Vertical curves (parabolic grade blending) ---------------------------------

// The standard symmetric parabolic vertical curve: at distance d from the node (the
// PVI), positive toward the "o2" neighbor, elevation follows
//   elev(d) = nodeElevation + A*Lvc/8 + d*(g1+g2)/2 + (A/(2*Lvc))*d^2      (|d| <= Lvc/2)
// where A = g2-g1 is the grade change and Lvc is the curve length. The A*Lvc/8 term is
// the usual "middle ordinate" offset — the curve passes below (sag) or above (crest)
// the point where the two straight grade lines would otherwise have met. Outside the
// curve it's just the plain tangent grade, continued linearly from the curve's edge.
function vcElevationAt(vc, nodeElevation, d) {
  const half = vc.Lvc / 2;
  const mid = nodeElevation + (vc.Adiff * vc.Lvc) / 8;
  if (Math.abs(d) <= half) {
    return mid + d * (vc.g1 + vc.g2) / 2 + (vc.Adiff / (2 * vc.Lvc)) * d * d;
  }
  const sign = d >= 0 ? 1 : -1;
  const edgeD = sign * half;
  const edgeElev = mid + edgeD * (vc.g1 + vc.g2) / 2 + (vc.Adiff / (2 * vc.Lvc)) * edgeD * edgeD;
  const g = sign >= 0 ? vc.g2 : vc.g1;
  return edgeElev + g * (d - edgeD);
}

// the same parabola with another length, inside the curve (called for every wheel of every car: no temporary objects)
const vcBlend = (vc, L, nodeElevation, d) => nodeElevation + (vc.Adiff * L) / 8 + d * (vc.g1 + vc.g2) / 2 + (vc.Adiff / (2 * L)) * d * d;

// Detects a grade change at a 2-edge node and sizes its vertical curve. Independent of
// whether the node also has a horizontal curve — a straight road can still have a
// crest/sag, and a horizontal bend can sit on constant grade.
export function computeVerticalCurve(nodeId, nodes, edgesByNode) {
  const connected = (edgesByNode[nodeId] || []).filter(e => !e.link);
  if (connected.length !== 2) return null;
  const n = nodes[nodeId];
  const otherIds = connected.map(e => (e.from === nodeId ? e.to : e.from));
  const o1 = nodes[otherIds[0]], o2 = nodes[otherIds[1]];
  if (!o1 || !o2) return null;
  const d1 = dist(o1.x, o1.z, n.x, n.z), d2 = dist(o2.x, o2.z, n.x, n.z);
  if (d1 < 0.01 || d2 < 0.01) return null;

  const g1 = ((n.elevation || 0) - (o1.elevation || 0)) / d1; // grade arriving at n from o1
  const g2 = ((o2.elevation || 0) - (n.elevation || 0)) / d2; // grade leaving n toward o2
  const Adiff = g2 - g1;
  // No grade break AND level: nothing to do. No grade break but on a slope: still return a (degenerate, straight) curve, so that
  // curveElevationAt() carries the slope through a rounded corner; without it a corner on a steady slope came out level, and a
  // sloped bend (a cloverleaf loop) turned into a staircase of level corners joined by short steep pieces.
  if (Math.abs(Adiff) < 0.001 && Math.abs(g1) < 0.001 && Math.abs(g2) < 0.001) return null;

  const type = connected[0].type;
  const Lvc = Math.max(4, Math.min((vcK[type] || 5) * Math.abs(Adiff) * 100, 0.9 * Math.min(d1, d2)));
  return { o1Id: otherIds[0], o2Id: otherIds[1], g1, g2, Adiff, Lvc };
}

export function buildVerticalCurves(nodes, edgesByNode) {
  const map = {};
  for (const id in nodes) {
    const vc = computeVerticalCurve(id, nodes, edgesByNode);
    if (vc) map[id] = vc;
  }
  return map;
}

// Elevation at distance `s` from edge.from along a straight edge, blending in either
// endpoint's vertical curve near that endpoint (each one's influence tapers to exactly
// zero at its own curve boundary, so it never affects the far end of a long edge).
export function elevationAlongEdge(edge, s, nodes, vcByNode) {
  const A = nodes[edge.from], B = nodes[edge.to];
  const Len = Math.max(0.0001, dist(A.x, A.z, B.x, B.z));
  const gradeAB = ((B.elevation || 0) - (A.elevation || 0)) / Len;
  let elev = (A.elevation || 0) + gradeAB * s;

  const vcA = vcByNode[edge.from];
  if (vcA && (vcA.o2Id === edge.to || vcA.o1Id === edge.to)) {
    const sign = vcA.o2Id === edge.to ? 1 : -1;
    const half = Math.min(vcA.Lvc / 2, 0.45 * Len);
    const d = sign * s;
    if (Math.abs(d) <= half) elev = vcBlend(vcA, half * 2, A.elevation || 0, d);
  }
  const vcB = vcByNode[edge.to];
  if (vcB && (vcB.o2Id === edge.from || vcB.o1Id === edge.from)) {
    const sign = vcB.o2Id === edge.from ? 1 : -1;
    const half = Math.min(vcB.Lvc / 2, 0.45 * Len);
    const d = sign * (Len - s);
    if (Math.abs(d) <= half) elev = vcBlend(vcB, half * 2, B.elevation || 0, d);
  }
  return elev;
}

// Elevation at arc-length `l` along a horizontal curve built by buildHorizontalCurve
// (l=0 at TS, l=trim at the node itself, l=length at ST) — station-based, same as real
// alignments keep horizontal and vertical geometry independently parameterized.
export function curveElevationAt(nodeId, l, trim, nodes, vcByNode) {
  const n = nodes[nodeId];
  const vc = vcByNode[nodeId];
  if (!vc) return n.elevation || 0;
  return vcElevationAt(vc, n.elevation || 0, l - trim);
}

// ---- continuous superelevation for the interstate -------------------------------------------------------------------------------
// The bank angle is a property of the road, not of each vertex: it is worked out per node from the radius of the interstate over a
// +-BANK_BASE stretch (tan(theta) = v^2 / (r g), v = design speed, r in metres, g = 9.81, capped), then blended linearly along every
// edge and corner, so the surface tilts smoothly into a bend and back out. It is stored per (node, edge) because the sign is
// relative to the edge's own from->to heading ("left" side rises when positive).
export const BANK_CAP = 0.08, BANK_BASE = 180;         // 4.6 degrees max (8 % cross-fall), 180 u (225 m) baseline
export function buildBanks(nodes, edgesByNode) {
  const V2 = (designSpeedKmh.highway / 3.6) ** 2, bankFor = {};
  const hw = id => (edgesByNode[id] || []).filter(isMain);
  const other = (e, id) => (e.from === id ? e.to : e.from);
  const walk = (id, e) => {                                  // point BANK_BASE along the interstate away from `id` via `e` (null if it ends sooner)
    let prev = id, via = e, cur = other(e, id), acc = dist(nodes[id].x, nodes[id].z, nodes[cur].x, nodes[cur].z);
    while (acc < BANK_BASE) {
      const nx = hw(cur).filter(q => q !== via);
      if (nx.length !== 1) return null;
      const nn = other(nx[0], cur); acc += dist(nodes[cur].x, nodes[cur].z, nodes[nn].x, nodes[nn].z); prev = cur; via = nx[0]; cur = nn;
    }
    const a = nodes[prev], b = nodes[cur], d = dist(a.x, a.z, b.x, b.z) || 1, over = acc - BANK_BASE, t = 1 - over / d;
    return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
  };
  // a banked carriageway is lifted (see roads.js), so the bank fades out before the auxiliary lane of every slip road, where the carriageway has to meet a
  // flat ramp: no step, no kerb between the two
  const rampNodes = Object.keys(nodes).filter(id => (edgesByNode[id] || []).some(e => e.ramp || e.throat) && (edgesByNode[id] || []).some(isMain));
  const fade = id => { let d = 1e9; for (const r of rampNodes) d = Math.min(d, dist(nodes[id].x, nodes[id].z, nodes[r].x, nodes[r].z)); const k = Math.max(0, Math.min(1, (d - 215) / 120)); return k * k * (3 - 2 * k); };
  for (const id in nodes) {
    const es = hw(id); if (es.length !== 2) continue;
    const n = nodes[id], p = walk(id, es[0]), q = walk(id, es[1]); if (!p || !q) continue;
    const ab = dist(p.x, p.z, n.x, n.z), bc = dist(n.x, n.z, q.x, q.z), ca = dist(q.x, q.z, p.x, p.z);
    const cr = (n.x - p.x) * (q.z - p.z) - (n.z - p.z) * (q.x - p.x);
    if (Math.abs(cr) < 1e-6) continue;
    const r = (ab * bc * ca) / (2 * Math.abs(cr));
    const bn = Math.sign(cr) * Math.min(BANK_CAP, Math.atan(V2 / (r * 1.25 * 9.81))) * fade(id);
    // traversal p -> n -> q: es[0] is the p side, es[1] the q side
    bankFor[id + '|' + es[0].id] = es[0].to === id ? bn : -bn;
    bankFor[id + '|' + es[1].id] = es[1].from === id ? bn : -bn;
  }
  return bankFor;
}
// bank at distance s from the edge's `from` node (0 where the edge has no banked ends)
export function edgeBank(edge, s, len, bankFor) {
  let k = edge._bk; if (!k || k.src !== bankFor) k = edge._bk = { src: bankFor, a: bankFor[edge.from + '|' + edge.id] || 0, b: bankFor[edge.to + '|' + edge.id] || 0 };
  const a = k.a, b = k.b; if (!a && !b) return 0;
  return a + (b - a) * Math.max(0, Math.min(1, s / (len || 1)));
}
// bank of each sample of a corner (traversal other0 -> node -> other1), blended between the two edges' banks at the trim points
export function cornerBanks(nodeId, c, edgesByNode, nodes, bankFor) {
  const es = edgesByNode[nodeId] || [], e1 = es.find(e => (e.from === nodeId ? e.to : e.from) === c.otherIds[0]), e2 = es.find(e => (e.from === nodeId ? e.to : e.from) === c.otherIds[1]);
  const out = new Array(c.samples.length).fill(0);
  if (!e1 || !e2) return out;
  const len = e => dist(nodes[e.from].x, nodes[e.from].z, nodes[e.to].x, nodes[e.to].z);
  const L1 = len(e1), L2 = len(e2);
  const b1 = edgeBank(e1, e1.to === nodeId ? L1 - c.trim : c.trim, L1, bankFor) * (e1.to === nodeId ? 1 : -1);
  const b2 = edgeBank(e2, e2.from === nodeId ? c.trim : L2 - c.trim, L2, bankFor) * (e2.from === nodeId ? 1 : -1);
  if (!b1 && !b2) return out;
  return c.samples.map(s => b1 + (b2 - b1) * (c.length > 0 ? s.l / c.length : 0));
}


// ---- the true centre line of an edge ------------------------------------------------------------------------------------------------------
// From node to node, but along the rounded corners instead of across them: the half of the corner at each end that belongs to this edge plus the straight
// run between. Points are { x, z, y, bank, h (heading from -> to), s (distance along the straight edge the point corresponds to) }.
// Barriers, bridge decks and the interstate's surface and paint are set out along this, so they follow the curve of the road.
export function edgeCentreline(e, nodes, edgesByNode, curveInfo, vcByNode, bankFor, step = 4) {
  const a = nodes[e.from], b = nodes[e.to], L = dist(a.x, a.z, b.x, b.z) || 0.01, out = [];
  const half = (id, other, atStart) => {
    const c = curveInfo[id]; if (!c || !c.otherIds.includes(other)) return [];
    const n = c.samples.length, m = Math.round((n - 1) / 2), first = other === c.otherIds[0], bk = cornerBanks(id, c, edgesByNode, nodes, bankFor || {});
    let l = []; for (let i = first ? 0 : m; i <= (first ? m : n - 1); i++) l.push(i);
    // samples run from the first neighbour to the second; this edge leaves the node (atStart) or arrives at it
    const forward = atStart ? !first : first;                    // does increasing l run along the edge's own direction?
    if (!forward) l = l.reverse();
    const kstep = Math.max(1, Math.floor(l.length / Math.max(2, Math.ceil(c.length / 2 / step))));
    l = l.filter((q, i) => i % kstep === 0 || i === l.length - 1);
    return l.map(i => { const p = c.samples[i], fromNode = Math.abs(p.l - c.length / 2) / (c.length / 2 || 1) * c.trim;
      return { x: p.x, z: p.z, y: curveElevationAt(id, p.l, c.trim, nodes, vcByNode), bank: forward ? bk[i] : -bk[i], h: p.heading + (forward ? 0 : Math.PI), s: atStart ? fromNode : L - fromNode }; });
  };
  const A = half(e.from, e.to, true), B = half(e.to, e.from, false), t0 = A.length ? curveInfo[e.from].trim : 0, t1 = B.length ? curveInfo[e.to].trim : 0;
  const h = Math.atan2(b.z - a.z, b.x - a.x), run = L - t0 - t1, n = Math.max(1, Math.round(run / step));
  out.push(...A);
  for (let i = A.length ? 1 : 0; i <= n - (B.length ? 1 : 0); i++) { const s = t0 + run * i / n; out.push({ x: a.x + (b.x - a.x) * s / L, z: a.z + (b.z - a.z) * s / L, y: elevationAlongEdge(e, s, nodes, vcByNode), bank: edgeBank(e, s, L, bankFor || {}), h, s }); }
  out.push(...B);
  return out;
}

// The funnel at an end of the interstate: its lanes do not run to the end node (the middle of the street) but to the street's own three lanes on that side.
// `street` is half the width of that street. Returns { pts: [{x, z, h, w (lane width), hl, hr (pavement left / right of the point)}] }.
const ST_LANE = 2.8;
export function throatPath(e, nodes, edgesByNode) {
  const main = id => (edgesByNode[id] || []).find(isMain), out = !!main(e.to);                  // out: from the street onto the highway
  const J = nodes[out ? e.from : e.to], Nid = out ? e.to : e.from, N = nodes[Nid], m = main(Nid);
  if (!m) return null;
  const o = nodes[m.from === Nid ? m.to : m.from], dir = m.from === Nid ? { x: o.x - N.x, z: o.z - N.z } : { x: N.x - o.x, z: N.z - o.z }, dl = Math.hypot(dir.x, dir.z) || 1, ux = dir.x / dl, uz = dir.z / dl;
  // at the street end the carriageway sits right of the median line: 1.5 street lanes from the middle of the street
  const L = dist(J.x, J.z, N.x, N.z), Jx = J.x - uz * ST_LANE * 1.5, Jz = J.z + ux * ST_LANE * 1.5, P0 = out ? { x: Jx, z: Jz } : N, P1 = out ? N : { x: Jx, z: Jz }, pts = [], n = 10;
  for (let i = 0; i <= n; i++) {
    const t = i / n, k = out ? t : 1 - t;                          // k: 0 at the street, 1 at the highway
    const f = easeInOut(t), al = t;                                 // sideways it eases over, lengthways it runs on evenly
    const bx = P0.x + ux * L * al, bz = P0.z + uz * L * al, ex = P1.x - (P0.x + ux * L), ez = P1.z - (P0.z + uz * L);
    const w = ST_LANE + (LANES[1] - LANES[0] - ST_LANE) * easeInOut(k);
    pts.push({ x: bx + ex * f, z: bz + ez * f, w, k, s: L * t, y: 0, half: 4.2 + (HALF - 4.2) * easeInOut(k) });
  }
  pts.forEach((p, i) => { const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n, i + 1)]; p.h = Math.atan2(b.z - a.z, b.x - a.x); });
  if (out) pts[n].h = Math.atan2(uz, ux); else pts[0].h = Math.atan2(uz, ux);
  return { pts, out, L };
}
// pavement to the right of the centre line at distance s along an edge (to the left it is always half the width)
export const rightHalf = (e, s) => (e.width || 9) / 2 + (e.aux ? rightExtra(e, s) : 0);
