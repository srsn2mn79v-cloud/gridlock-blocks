// AI traffic: a handful of cars that drive the same road graph the player does,
// stopping for red signals and slowing for whatever's physically ahead of them. No real
// vehicle physics — each car advances a distance `s` along a precomputed centerline path
// for its current edge. That path follows the same spiral-arc-spiral corner curves
// roads.js draws (via roadMath.js's buildHorizontalCurve) rather than cutting straight
// from node to node, which matters now that highway bends are wide, sweeping ones — a
// straight lerp would drive 25 units off the road at each corner.
//
// Coordinate convention note: `heading` in this file is `Math.atan2(dz, dx)` — the
// ordinary math-angle convention, where the forward direction is `(cos h, sin h)` and
// "right of travel" (US-style right-hand traffic) is `(sin h, -cos h)`. That's the
// same convention roads.js/sidewalks.js use for their perpX/perpZ. It is *not* the
// same convention car.js uses for the player's own heading, where forward is
// `(sin h, cos h)` instead — the two files just happen to both use a variable named
// `heading` for different angle origins. Mixing the two up here (treating this file's
// heading as if it were car.js's) is what previously put AI traffic in the middle of
// the road instead of its lane, and made the "something's ahead of me" check look at
// the wrong cone entirely.
import * as THREE from 'three';
import { LANES, AUX, AUX_LAT, DECEL, TAPER, isMain, auxLeft, auxOpen } from './hwLanes.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { buildEdgesByNode, intersectionClearance, buildHorizontalCurve, buildVerticalCurves, elevationAlongEdge, throatPath } from './roadMath.js';
import { findSignalForApproach, phaseAt } from './signals.js';
import { computeStopApproaches, stopKey, roadRank } from './junctionRules.js';
import { createGroundGlow, createHalo, setGlow } from './glow.js';

function dist(x1, z1, x2, z2) { return Math.hypot(x1 - x2, z1 - z2); }

// Wraps an angle into (-PI, PI] — needed wherever a heading difference is computed,
// since a raw subtraction can come back as e.g. -359° instead of +1° right at the wrap.
function normalizeAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

// Cruising speeds in world units/s; the HUD shows units*6.2 as km/h, so these sit just under
// the posted limits of 40 / 60 / 100 (see junctionRules.js).
const typeSpeed = { local: 40 / KMH_PER_U, avenue: 60 / KMH_PER_U, highway: 98 / KMH_PER_U };   // the posted limits of junctionRules.js
const bodyColors = [0x3a6ea5, 0x8a8a8a, 0x5a9e5a, 0xb5543a, 0xcac35a, 0x6a4a8a];

import { KMH_PER_U, SPEED_SCALE } from './units.js';
import { bodyLift } from './bodyLift.js';
import { resolveKnockAgainstWorld } from './aiCollide.js';
import { addServiceGear, SERVICE_BASE, SERVICE_COLOR, isService } from './serviceVehicles.js';
import { buildTrafficBody, TRAFFIC_DIMS } from './vehicleModels.js';

// Vehicle classes: size, weight, how fast they cruise relative to the road's pace, how hard
// they accelerate / brake (units/s^2), and the circles that make up their collision shape
// (offsets along the vehicle, so buses and trucks are not one big round blob).
const VEH = {
  sedan: { mass: 1300, speedMul: 1.0,  accel: 4.7, brake: 17.9,  circles: [-0.75, 0.75], r: 1.0 },
  taxi:  { mass: 1500, speedMul: 1.1,  accel: 5.2, brake: 17.9,  circles: [-0.75, 0.75], r: 1.02 },
  van:   { mass: 2400, speedMul: 0.92, accel: 3.6, brake: 15.2,  circles: [-1.3, 1.3], r: 1.0 },
  truck: { mass: 7500, speedMul: 0.8,  accel: 2.1, brake: 11.7, circles: [-2.6, 0, 2.6], r: 1.2 },
  bus:   { mass: 11000, speedMul: 0.74, accel: 2.3, brake: 12.4,  circles: [-3.8, -1.3, 1.3, 3.8], r: 1.2 },
  tram:  { mass: 28000, speedMul: 0.7, accel: 1.8, brake: 11.5, circles: [-6.2, -3.1, 0, 3.1, 6.2], r: 1.2 },
  police:    { mass: 1700, speedMul: 1.2,  accel: 6.3, brake: 19.3, circles: [-0.75, 0.75], r: 1.0 },
  ambulance: { mass: 2900, speedMul: 1.12, accel: 4.7, brake: 16.5, circles: [-1.3, 1.3], r: 1.0 },
  fire:      { mass: 9000, speedMul: 1.0,  accel: 3.0, brake: 12.4,  circles: [-2.6, 0, 2.6], r: 1.2 },
  plow:      { mass: 8500, speedMul: 0.5,  accel: 2.2, brake: 12.4,  circles: [-2.6, 0, 2.6], r: 1.2 }
};
// mix that repeats down the pool so any density slider position gets a believable blend
const TYPE_CYCLE = ['sedan', 'sedan', 'taxi', 'sedan', 'van', 'sedan', 'bus', 'sedan', 'truck', 'sedan', 'taxi', 'van', 'sedan', 'sedan', 'truck', 'bus'];

function trafficCarMesh(svcType, color) {
  const g = new THREE.Group();
  const type = SERVICE_BASE[svcType] || svcType;      // a police car is built on the sedan body, a plough on the truck...
  const body = buildTrafficBody(type, isService(svcType) ? SERVICE_COLOR[svcType] : color);
  g.add(body);
  const d = body.userData.dims || TRAFFIC_DIMS[type];
  const hl = d.len / 2;
  const hw = d.wid / 2 - 0.3;
  const lampY = type === 'bus' || type === 'tram' ? 0.9 : type === 'truck' ? 0.85 : 0.52;
  const headMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, emissive: 0xfff2c8, emissiveIntensity: 1.1 });
  const tailMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, emissive: 0xff2a2a, emissiveIntensity: 1.0 });
  const hGeo = new THREE.BoxGeometry(0.22, 0.14, 0.05), tGeo = new THREE.BoxGeometry(0.2, 0.14, 0.05);
  [-1, 1].forEach(sx => {
    const h = new THREE.Mesh(hGeo, headMat); h.position.set(sx * hw, lampY, hl + 0.02); g.add(h);
    const t = new THREE.Mesh(tGeo, tailMat); t.position.set(sx * hw, lampY + 0.05, -hl - 0.02); g.add(t);
  });
  // Light spilling onto the road: a pool ahead of the headlights, a red one behind the
  // taillights that brightens when braking (driven per frame; real THREE.Lights per car
  // would cost far too much).
  const headPool = createGroundGlow(0xfff0c8, 5.2, 10);
  headPool.position.set(0, 0.07, hl + 5.4);
  const tailPool = createGroundGlow(0xff2a1a, 3.4, 2.6);
  tailPool.position.set(0, 0.07, -hl - 1.3);
  const tailHalos = [-hw, hw].map(x => { const h = createHalo(0xff2a1a, 1.3); h.position.set(x, lampY + 0.05, -hl - 0.1); g.add(h); return h; });
  // Hazard lights: an amber lamp + bloom at each corner, flashed together after a crash.
  // (the car faces +z, so its left-hand side is +x). The two sides have their own lamps: together they are the hazards, alone the indicators.
  const sideMat = [0, 1].map(() => new THREE.MeshStandardMaterial({ color: 0x1a1a1a, emissive: 0xffa726, emissiveIntensity: 0 }));
  const hazardHalos = [];
  [[-hw - 0.1, hl], [hw + 0.1, hl], [-hw - 0.1, -hl], [hw + 0.1, -hl]].forEach(([x, z]) => {
    const sd = x > 0 ? 0 : 1, lamp = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.13, 0.06), sideMat[sd]);
    lamp.position.set(x, lampY - 0.02, z); g.add(lamp);
    const h = createHalo(0xffa726, 1.3); h.position.set(x, lampY - 0.02, z + Math.sign(z) * 0.1); g.add(h);
    h.userData.sd = sd; hazardHalos.push(h);
  });
  g.add(headPool, tailPool);
  g.userData.sideMat = sideMat;
  g.userData.hazardHalos = hazardHalos;
  g.userData.wheels = body.userData.wheels;
  g.userData.wheelR = body.userData.wheelR || 0.4;
  g.userData.headPool = headPool;
  g.userData.tailPool = tailPool;
  g.userData.tailHalos = tailHalos;
  g.userData.tailMat = tailMat;
  g.userData.dims = d;
  if (isService(svcType)) { g.userData.svc = addServiceGear(g, svcType, d); }
  // LOD: everything above moves into `full`; a single-draw-call box model (`lite`) stands in for the car when it is far from the player
  const full = new THREE.Group(); while (g.children.length) full.add(g.children[0]); g.add(full);
  const lite = new THREE.Mesh(liteGeo(type, d), new THREE.MeshStandardMaterial({ color: isService(svcType) ? SERVICE_COLOR[svcType] : color, roughness: 0.6, metalness: 0.3 }));
  lite.visible = false; g.add(lite);
  g.userData.full = full; g.userData.lite = lite;
  return g;
}
// which: 0 off, -1 left, 1 right, 2 both (hazards)
function setBlink(u, which, now) {
  const on = which !== 0 && Math.floor(now / 330) % 2 === 0, key = on ? which : 0;
  if (u.blinkKey === key) return; u.blinkKey = key;
  [0, 1].forEach(sd => { u.sideMat[sd].emissiveIntensity = on && (which === 2 || (which < 0) === (sd === 0)) ? 3 : 0; });
  u.hazardHalos.forEach(h => { const lit = on && (which === 2 || (which < 0) === (h.userData.sd === 0)); h.material.opacity = lit ? 0.9 : 0; h.visible = lit; });
}
const _liteCache = {};
function liteGeo(type, d) {
  if (_liteCache[type]) return _liteCache[type];
  const box = (w, h, l, y, z) => { const b = new THREE.BoxGeometry(w, h, l); b.translate(0, y, z); return b.toNonIndexed(); };
  let parts;
  if (type === 'bus' || type === 'tram') parts = [box(d.wid, 2.5, d.len, 1.65, 0)];
  else if (type === 'truck') parts = [box(d.wid * 0.9, 0.7, d.len, 0.8, 0), box(d.wid, 2.3, d.len * 0.65, 1.9, -d.len * 0.15), box(d.wid, 1.5, d.len * 0.25, 1.4, d.len * 0.36)];
  else if (type === 'van') parts = [box(d.wid, 1.5, d.len, 1.1, 0), box(d.wid * 0.95, 0.5, d.len * 0.5, 1.9, -d.len * 0.12)];
  else parts = [box(d.wid, 0.75, d.len, 0.65, 0), box(d.wid * 0.9, 0.5, d.len * 0.5, 1.2, -d.len * 0.08)];
  const merged = mergeGeometries(parts, false);
  parts.forEach(p => p.dispose());
  return (_liteCache[type] = merged);
}

export function createTrafficSystem(cityData, scene, heightAt, count = 6, maxCount = count, transit = null) {
  const events = [];   // sound cues for main.js to drain each frame ({t:'honk', x, z, type, seed, angry})
  const nodes = cityData.roadNodes || {};
  const edgesByNode = buildEdgesByNode(cityData.roadEdges || []);
  const isHw = e => e.type === 'highway' && !e.ramp;              // the interstate itself (its carriageways and the funnels at their ends), see hwLanes.js
  const degOf = {}; Object.keys(edgesByNode).forEach(id => { degOf[id] = edgesByNode[id].filter(e => !e.link).length; });      // roads meeting at a node (a link is not a road)
  // the carriageway edge that continues past a node, and the slip roads that lead onto the interstate (their drivers speed up instead of cruising)
  const mainNext = id => (edgesByNode[id] || []).find(e => isHw(e) && e.from === id && isMain(e));
  const entryRamps = new Set();
  (cityData.roadEdges || []).filter(e => e.link && e.entry).forEach(lk => { let id = lk.from; entryRamps.add(lk.id); for (let k = 0; k < 40; k++) { const up = (edgesByNode[id] || []).find(e => e.ramp && !e.link && e.to === id); if (!up || entryRamps.has(up.id)) break; entryRamps.add(up.id); id = up.from; if (degOf[id] > 2) break; } });
  const drivable = (cityData.roadEdges || []).filter(e => !e.ped);          // pedestrian streets (builder) carry no traffic
  // Buses and trucks are too long to take a 9 m side street's corners, so they stay on avenues
  // and highways (spawn there, and prefer those roads at every junction).
  const isWide = e => e.type !== 'local';
  const canSpawn = e => !e.link && !e.throat && !e.drawbridge;          // never appear on a movable bridge (it may be open), nor on the short connecting pieces
  // streets that end in a dead end are not used for spawning: a car there could only turn round on the spot
  const deadEnd = e => (edgesByNode[e.from] || []).length < 2 || (edgesByNode[e.to] || []).length < 2;
  const throughEdges = drivable.filter(e => !deadEnd(e) && canSpawn(e));
  const wideEdges = throughEdges.filter(isWide);
  const edgeFor = type => {
    const heavy = type === 'bus' || type === 'truck' || type === 'fire' || type === 'plow';
    const list = heavy && wideEdges.length ? wideEdges : throughEdges.length ? throughEdges : drivable;
    return list[Math.floor(Math.random() * list.length)];
  };

  const cars = [];

  function otherEnd(edge, nodeId) { return edge.from === nodeId ? edge.to : edge.from; }

  // --- Road centerline paths ---------------------------------------------------------
  // A car traveling an edge from F to T follows: the half of F's corner curve that lies
  // on this edge's side, the straight run, then the half of T's corner curve on this
  // edge's side. Consecutive edges meet at the same curve sample (both use the same
  // midpoint index), so the hand-over between edges is seamless.
  const curveInfo = {};
  for (const id in nodes) {
    const c = buildHorizontalCurve(id, nodes, edgesByNode);
    if (c) curveInfo[id] = c;
  }
  const pathCache = new Map();
  function curveHalf(nodeId, otherId, arriving) {
    const c = curveInfo[nodeId];
    if (!c) return [];
    const m = Math.round((c.samples.length - 1) / 2);
    const towardFirst = otherId === c.otherIds[0];
    // samples run TS (otherIds[0] side) -> ST (otherIds[1] side)
    let half = towardFirst ? c.samples.slice(0, m + 1) : c.samples.slice(m);
    // leaving the node: apex -> far end of the half; arriving: far end -> apex
    const apexFirst = towardFirst ? false : true; // slice(0,m+1) ends at the apex; slice(m) starts at it
    const leaving = !arriving;
    if (leaving !== apexFirst) half = half.slice().reverse();
    return half.map(p => ({ x: p.x, z: p.z }));
  }
  function pathFor(edge, from, to) {
    const key = edge.id + ':' + from;
    if (pathCache.has(key)) return pathCache.get(key);
    const A = nodes[from], B = nodes[to];
    const full = Math.max(0.01, dist(A.x, A.z, B.x, B.z));
    const dx = (B.x - A.x) / full, dz = (B.z - A.z) / full;
    const trimF = curveInfo[from] ? curveInfo[from].trim : 0;
    const trimT = curveInfo[to] ? curveInfo[to].trim : 0;
    let raw = [];
    const T = edge.throat ? throatPath(edge, nodes, edgesByNode) : null;
    if (edge.link) {              // the tie to a slip road runs along the auxiliary lane, not from the middle of the carriageway
      const nd = edge.entry ? to : from, c = curveInfo[nd], m = c ? c.samples[Math.round((c.samples.length - 1) / 2)] : nodes[nd];
      const out = (edgesByNode[nd] || []).find(e => isMain(e) && e.from === nd), inn = (edgesByNode[nd] || []).find(e => isMain(e) && e.to === nd), P = out ? nodes[out.to] : nodes[nd], Q = inn ? nodes[inn.from] : nodes[nd];
      const l = Math.hypot(P.x - Q.x, P.z - Q.z) || 1, q = { x: m.x - (P.z - Q.z) / l * AUX_LAT, z: m.z + (P.x - Q.x) / l * AUX_LAT };
      raw = edge.entry ? [{ x: A.x, z: A.z }, q] : [q, { x: B.x, z: B.z }];
    } else if (T) raw = T.pts.map(p => ({ x: p.x, z: p.z }));
    else {
    curveHalf(from, to, false).forEach(p => raw.push(p));
    if (trimF + trimT < full - 0.5) {
      raw.push({ x: A.x + dx * trimF, z: A.z + dz * trimF });
      raw.push({ x: B.x - dx * trimT, z: B.z - dz * trimT });
    }
    curveHalf(to, from, true).forEach(p => raw.push(p));
    }
    if (raw.length === 0) { raw.push({ x: A.x, z: A.z }, { x: B.x, z: B.z }); }
    // drop near-duplicate points so every segment has a usable direction
    const pts = [];
    raw.forEach(p => {
      const last = pts[pts.length - 1];
      if (!last || dist(last.x, last.z, p.x, p.z) > 0.05) pts.push({ x: p.x, z: p.z });
    });
    if (pts.length === 1) pts.push({ x: pts[0].x + dx * 0.1, z: pts[0].z + dz * 0.1 });
    let acc = 0;
    pts[0].cum = 0;
    for (let i = 1; i < pts.length; i++) { acc += dist(pts[i - 1].x, pts[i - 1].z, pts[i].x, pts[i].z); pts[i].cum = acc; }
    // Smoothed vertex headings + curvature, so heading and lane offset vary continuously
    // along the polyline instead of jumping at every vertex (that jump was the visible
    // "not quite smooth" turning).
    const n = pts.length, seg = [], segLen = [];
    for (let i = 1; i < n; i++) {
      seg[i] = Math.atan2(pts[i].z - pts[i - 1].z, pts[i].x - pts[i - 1].x);
      segLen[i] = Math.max(1e-6, pts[i].cum - pts[i - 1].cum);
    }
    const curv = new Array(n).fill(0);
    pts.forEach((p, i) => {
      if (i === 0) p.hdg = seg[1];
      else if (i === n - 1) p.hdg = seg[n - 1];
      else {
        p.hdg = seg[i] + normalizeAngle(seg[i + 1] - seg[i]) / 2;
      }
    });
    // curvature: the heading change over a stretch of a few units, not from one point to the next (two points a few centimetres apart used to read as
    // a hairpin and every car crept round the corner at walking pace)
    for (let i = 1; i < n - 1; i++) {
      let a = i, b = i; while (a > 0 && pts[i].cum - pts[a].cum < 2.5) a--; while (b < n - 1 && pts[b].cum - pts[i].cum < 2.5) b++;
      let turnBy = 0; for (let j = a + 1; j < b; j++) turnBy += normalizeAngle(seg[j + 1] - seg[j]);
      curv[i] = Math.abs(turnBy) / Math.max(4, pts[b].cum - pts[a].cum);
    }
    const path = { pts, length: acc, curv, edge, from, rev: from !== edge.from, len0: full, throat: T };
    pathCache.set(key, path);
    return path;
  }
  // Centerline position + travel heading (atan2(dz,dx) convention) at distance s. The heading
  // is the segment's own direction, blended toward the smoothed vertex heading near each end
  // of the segment, so it is continuous across vertices.
  function sampleAt(path, s) {
    const pts = path.pts;
    s = Math.max(0, Math.min(path.length, s));
    let i = 1;
    while (i < pts.length - 1 && pts[i].cum < s) i++;
    const p0 = pts[i - 1], p1 = pts[i];
    const L = Math.max(1e-6, p1.cum - p0.cum);
    const u = Math.max(0, Math.min(1, (s - p0.cum) / L));
    const segH = Math.atan2(p1.z - p0.z, p1.x - p0.x);
    const r = Math.min(3, L / 2), d0 = u * L, d1 = L - d0;
    let h = segH;
    if (d0 < r) h += normalizeAngle(p0.hdg - segH) * (1 - d0 / r);
    if (d1 < r) h += normalizeAngle(p1.hdg - segH) * (1 - d1 / r);
    return { x: p0.x + (p1.x - p0.x) * u, z: p0.z + (p1.z - p0.z) * u, heading: h, idx: i };
  }
  // Fastest sensible speed for the bends just ahead (lateral acceleration limit).
  const AXLE = 1.8;                        // front axle to nose, u
  const LAT_ACC = 6.5 * SPEED_SCALE * SPEED_SCALE;
  const BRAKE_EASY = 6;                    // what a driver uses to slow down for something seen in time, u/s^2
  function curveCap(car, idx) {
    const look = car.speed * car.speed / (2 * BRAKE_EASY) + 6; let path = car.path, best = Infinity, base = -car.s, j = Math.max(0, idx - 1);
    for (let hop = 0; hop < 2; hop++) {
      for (; j < path.pts.length && path.pts[j].cum + base <= look; j++) if (path.curv[j] > 1e-3) best = Math.min(best, Math.sqrt(LAT_ACC / path.curv[j] + 2 * BRAKE_EASY * Math.max(0, path.pts[j].cum + base - 1)));
      if (hop || !car.nextEdge || degOf[car.to] >= 3 || path.length + base > look) break;
      base += path.length; path = pathFor(car.nextEdge, car.to, otherEnd(car.nextEdge, car.to)); j = 0;
    }
    return Math.max(4, best);
  }
  // how high the road is at distance s along a path: the driver's own road, whatever else passes over or under it
  const vcByNode = buildVerticalCurves(nodes, edgesByNode);
  function roadY(path, s) { const t = Math.max(0, Math.min(1, s / path.length)); return elevationAlongEdge(path.edge, (path.rev ? 1 - t : t) * path.len0, nodes, vcByNode); }

  // Signed lateral distance from the centerline for lane index `i` of `n` lanes, positive
  // toward this file's "right of travel" (see the file header).
  // One-way: lanes fill the *whole* width (no opposing traffic, so no reason to leave
  // the other half empty) — i=0 is the leftmost lane, i=n-1 the rightmost. Two-way:
  // this direction of travel only owns its own half (right-hand traffic) — i=0 sits
  // nearest the centerline (the passing/left-turn lane), i=n-1 nearest the curb (the
  // right-turn lane). Checked empirically, not just on paper: same-direction traffic
  // must render on screen-right of the chase camera, oncoming on the left.
  function laneLateral(width, lanes, laneIndex, oneWay) {
    const n = Math.max(1, lanes || 1);
    const i = Math.min(Math.max(0, laneIndex || 0), n - 1);
    return oneWay ? -width / 2 + (i + 0.5) * (width / n) : (i + 0.5) * ((width / 2) / n);
  }
  // where lane i is beside the centre line of the car's road, right here
  function laneAt(edge, path, s, i) {
    if (isMain(edge)) return LANES[Math.max(0, Math.min(AUX, i))];
    if (edge.throat && path.throat) { const P = path.throat.pts, t = Math.max(0, Math.min(1, s / path.length)) * (P.length - 1), a = P[Math.floor(t)], b = P[Math.min(P.length - 1, Math.floor(t) + 1)], f = t - Math.floor(t); return (Math.max(0, Math.min(2, i)) - 1) * (a.w + (b.w - a.w) * f) - 0.15 * (a.k + (b.k - a.k) * f); }
    return laneLateral(edge.width || 9, Math.max(1, edge.lanes || 1), i, !!edge.oneWay);
  }
  const laneLat = car => laneAt(car.edge, car.path, car.s, car.laneIndex);
  function offsetVec(heading, lateral) {
    return { x: -Math.sin(heading) * lateral, z: Math.cos(heading) * lateral };
  }

  // Which lane should this car use on the edge it's about to drive (car.from -> car.to),
  // given the turn it's already committed to making at the far end (car.nextEdge, picked
  // one edge ahead so the choice can anticipate the turn rather than react to it)? Left
  // turn -> leftmost lane, right turn -> rightmost lane, straight -> a middle lane
  // (picked randomly between the two most-central lanes when there's no single exact
  // middle, so straight-through traffic doesn't all pile into one lane).
  // Highways / freeways: everybody keeps to the right-hand lane, moves over for the exit they will take (200 m before it),
  // and faster cars use the left lanes to pass, stay there a while, then merge back right.
  const hash01 = (seed, str) => { let h = Math.floor(seed * 1e9) >>> 0; for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619) >>> 0; return h / 4294967296; };
  const wantsExit = (car, nodeId) => { if (car.seed === undefined) car.seed = Math.random(); return hash01(car.seed, nodeId) < 0.4; };
  const edgeLen = e => { const a = nodes[e.from], b = nodes[e.to]; return Math.hypot(b.x - a.x, b.z - a.z); };
  const hwOptions = (nodeId, fromId) => (edgesByNode[nodeId] || []).filter(e => allowedFrom(e, nodeId) && otherEnd(e, nodeId) !== fromId);
  // the next exit this car is going to take, if it is within 900 u: { dist, node, link }
  function hwExit(car, now) {
    if (car._exT !== undefined && now - car._exT < 500) return car._ex;
    car._exT = now; car._ex = null;
    let d = Math.max(0, (car.path ? car.path.length : 0) - car.s), node = car.to, from = car.from;
    let next = car.nextEdge;
    for (let k = 0; k < 40 && d < 900 && node; k++) {
      let ramps, rest;
      if (k === 0 && next) { ramps = next.ramp ? [next] : []; rest = next.ramp ? [] : [next]; }
      else { const o = hwOptions(node, from); ramps = o.filter(e => e.ramp); rest = o.filter(e => !e.ramp); if (ramps.length && rest.length && !wantsExit(car, node)) ramps = []; else if (ramps.length && !rest.length) ramps = ramps.slice(0, 1); }
      if (ramps.length) { car._ex = { dist: d, node, link: ramps[0] }; break; }
      next = rest.find(e => isHw(e)); if (!next) break;
      d += edgeLen(next); from = node; node = otherEnd(next, node);
      if (k === 0) next = null;
    }
    return car._ex;
  }
  function chooseLaneIndex(car) {
    const n = Math.max(1, car.lanes || 1);
    if (n <= 1) return 0;
    if (car.line) return car.line.tram ? 0 : n - 1;      // bus lines hug the kerb so they can serve the stops; trams run in the lane next to the middle, on the rails
    if (car.edge && isHw(car.edge)) {
      if (car.prevType === 'highway' && car.laneIndex != null) return car.laneIndex === AUX && isMain(car.edge) ? AUX : Math.min(n - 1, car.laneIndex);
      if (car.spawnHere) return Math.min(n - 1, n - 1 - Math.floor(Math.pow(car.laneBias === undefined ? Math.random() : car.laneBias, 1.3) * n));
      return Math.min(n - 1, car.laneIndex != null && car.prevLanes === n ? car.laneIndex : Math.floor((car.laneBias ?? 0.5) * n));       // from the street into the funnel: stay in lane
    }
    const a = nodes[car.from], b = nodes[car.to];
    const mid = (n - 1) / 2;
    const loIdx = Math.floor(mid), hiIdx = Math.ceil(mid);
    // straight on: every car has its own preferred lane, spread over ALL the lanes (not everybody in the middle one)
    const bias = car.laneBias === undefined ? Math.random() : car.laneBias;
    const middleChoice = Math.min(n - 1, Math.floor(bias * n));
    if (!a || !b || !car.nextEdge) return middleChoice;
    const far = nodes[otherEnd(car.nextEdge, car.to)];
    if (!far) return middleChoice;
    const currentHeading = Math.atan2(b.z - a.z, b.x - a.x);
    const nextHeading = Math.atan2(far.z - b.z, far.x - b.x);
    const turn = normalizeAngle(nextHeading - currentHeading);
    // Right-hand-traffic convention: increasing heading is a right turn, decreasing a left.
    if (turn > 0.3) return n - 1;
    if (turn < -0.3) return 0;
    return middleChoice;
  }

  // Put `car` at a random spot on `edge`, facing along it (used to spawn and to respawn).
  function place(car, edge, reversed) {
    car.edge = edge;
    car.from = reversed ? edge.to : edge.from;
    car.to = reversed ? edge.from : edge.to;
    car.speed = 0;
    car.targetSpeed = (edge.speedLimit ? edge.speedLimit / KMH_PER_U * (edge.type === 'highway' ? 0.82 : 1) : (typeSpeed[edge.type] || 8)) * car.veh.speedMul;
    car.width = edge.width || 9;
    car.lanes = Math.max(1, edge.lanes || 1);
    car.oneWay = !!edge.oneWay;
    car.stopCleared = false; car.stopArr = null; car.dwell = 0; car.dwellNeeded = 1.0 + Math.random() * 1.2;
    car.crashTimer = 0;
    car.path = pathFor(edge, car.from, car.to);
    car.s = Math.random() * 0.7 * car.path.length; car.sig = 0; car.sigT = 0; car.turnSig = 0; car.lc = null; car.tail = null; car.roadH = null; car.stuckT = 0;
    car.pace = 0.93 + Math.random() * 0.17; car.laneBias = Math.random(); car.spawnHere = true; car.prevType = undefined; car.laneIndex = undefined; car.passOff = 0; car._exT = undefined; car.seed = undefined;
    car.targetSpeed *= edge.type === 'highway' ? car.pace : 1;
    car.nextEdge = pickNextEdge(car.to, car.from, car);
    car.laneIndex = chooseLaneIndex(car); car.spawnHere = false; car.homeLane = car.laneIndex; car.laneFrom = null;
    car.lat = laneLat(car);
    car.visualHeading = undefined;
    car.avoidOff = 0; car.avoidObs = null; car.conn = null; car.ghost = 0; car.blockedT = 0; car.waitT = 0;
    car.why = ''; car.blockedBy = null; car.hdg = undefined; car.knock = null; car.wreck = false;
    car.mesh.rotation.x = 0; car.mesh.rotation.z = 0;
  }

  function spawnOn(edge, reversed, opts = {}) {
    const type = opts.type || TYPE_CYCLE[cars.length % TYPE_CYCLE.length];
    const veh = VEH[type];
    const colors = type === 'bus' ? [0xd9a21b, 0x2f6fb5, 0xc8362f] : type === 'truck' ? [0xd7d9dc, 0x3a6ea5, 0xb5543a] : bodyColors;
    const mesh = trafficCarMesh(type, opts.color != null ? opts.color : colors[Math.floor(Math.random() * colors.length)]);
    scene.add(mesh);
    const dims = mesh.userData.dims;
    // One circular collider per circle of the vehicle's shape, kept in sync with the mesh every
    // frame; merged into collision.js's world so the player bumps AI vehicles like any other
    // solid thing. `ref` lets collision.js exchange momentum with the car (see applyImpact).
    const colliders = veh.circles.map(off => ({ kind: 'traffic', x: 0, z: 0, radius: veh.r, off, blocksCar: true, destructible: false, destroyed: false, ref: null }));
    mesh.rotation.order = 'YXZ';
    const car = { mesh, type, veh, len: dims.len, wid: dims.wid, mass: veh.mass, collider: colliders[0], colliders, wheels: mesh.userData.wheels, braking: false, active: true, crashTimer: 0, line: opts.line || null, svc: isService(type) ? type : null };
    colliders.forEach(c => { c.ref = car; });
    car.getVelocity = () => {
      if (car.knock) return { x: car.knock.vx, z: car.knock.vz };
      const h = car.hdg ?? 0;
      return { x: Math.cos(h) * car.speed, z: Math.sin(h) * car.speed };
    };
    // A hit from the player (or anything): swap to free physics. `v` is the new world
    // velocity, `spin` a yaw kick, `dv` how big the velocity change was (drives the hop/tumble).
    car.applyImpact = (vx, vz, spin, dv, sideSign) => {
      if (car.rival) {          // a racer never stops for a bump: it loses a little speed, gets shoved sideways, and keeps racing
        const R = car.rival, q = R.sample(R.s), lat = vx * -q.dz + vz * q.dx, along = vx * q.dx + vz * q.dz;
        R.latCur += Math.max(-1.6, Math.min(1.6, lat * 0.12));
        R.v = Math.max(R.v * 0.75, Math.min(R.v, Math.max(0, along)) * 0.9);
        car.wobble = 0.5;
        return;
      }
      if (dv > 1.5 && (car.honkCool || 0) <= 0) { events.push({ t: 'honk', x: mesh.position.x, z: mesh.position.z, type: car.type, seed: car.seed, angry: true }); car.honkCool = 3 + Math.random() * 4; }
      if (!car.knock) {
        car.knock = { x: mesh.position.x, z: mesh.position.z, y: mesh.position.y, yaw: mesh.rotation.y, vx: 0, vz: 0, vy: 0, wy: 0, wr: 0, wp: 0, roll: mesh.rotation.z, pitch: mesh.rotation.x, air: false, restRoll: 0, age: 0 };
      }
      const k = car.knock; k.worst = Math.max(k.worst || 0, dv); k.rest = 0;
      k.vx = vx; k.vz = vz; k.wy += spin;
      if (dv > 4.5) {
        const e = dv - 4.5;
        k.vy = Math.min(5.5, e * 0.4); k.air = true;
        k.wr += sideSign * Math.min(4, e * 0.22);
        k.wp += (Math.random() - 0.5) * Math.min(2.5, e * 0.12);
      }
      car.wreck = true; car.crashTimer = 1e9; car.speed = 0; car.avoidObs = null; car.conn = null;
    };
    place(car, edge, reversed);
    cars.push(car);
    return car;
  }

  // ---- race rivals: real cars that follow a race route but are part of the traffic: they bump you and the traffic, get bumped, brake
  // for whatever is ahead, swerve round it, and after a crash pick the route up again from where they stopped.
  const rivalPool = [];
  const rivalColors = [0xe53935, 0x43a047, 0xfdd835, 0x8e24aa];
  function addRival(o) {
    const idx = rivalPool.filter(c => c.rival).length;
    let car = rivalPool.find(c => !c.rival);
    if (!car) {
      const edge = edgeFor('sedan');
      car = spawnOn(edge, false, { type: 'sedan', color: rivalColors[idx % 4] });
      cars.splice(cars.indexOf(car), 1); rivalPool.push(car);
      car.colliders.forEach(c => { colliderList.push(c); if (sink) sink.push(c); });
    }
    car.rival = { sample: o.sample, project: o.project, loop: !!o.loop, total: o.total, vmax: o.vmax, tau: o.tau, s: o.s0, v: 0, t: 0, lat0: o.lat, latCur: o.lat, latTarget: o.lat, maxLat: o.maxLat, finished: null, recov: 0 };
    car.active = true; car.mesh.visible = true; car.knock = null; car.wreck = false; car.crashTimer = 0; car.ghost = 0; car.speed = 0; car.line = null; car.mesh.rotation.set(0, 0, 0);
    car.colliders.forEach(c => { c.blocksCar = true; });
    const p = o.sample(o.s0); car.mesh.position.set(p.x - p.dz * o.lat, heightAt ? heightAt(p.x, p.z, 0) : 0, p.z + p.dx * o.lat);
    car.mesh.userData.full.visible = true; car.mesh.userData.lite.visible = false; car._lodInit = true; car.far = false;
    return car;
  }
  function clearRivals() { rivalPool.forEach(c => { c.rival = null; c.active = false; c.mesh.visible = false; c.knock = null; c.colliders.forEach(k => { k.blocksCar = false; k.x = 1e6; k.z = 1e6; }); }); }
  
  // weather: wet or icy roads make every AI car (and the race rivals) slower, gentler on the brakes and gap-keeping longer
  let gripNow = 1; const wxSpeed = () => 0.45 + 0.55 * Math.min(1, gripNow), wxBrake = () => 0.4 + 0.6 * Math.min(1, gripNow);
  function rivalStep(car, dt, now, nbC) {
    const R = car.rival, m = car.mesh;
    if (car.knock) {
      updateKnocked(car, dt, now, lastPlayer);
      const k = car.knock;
      if (k.age > 2 && Math.hypot(k.vx, k.vz) < 0.6 && !k.air) {       // back on its wheels: carry on from the nearest point of the route
        R.s = R.project(k.x, k.z, R.s); R.v = 0; R.recov = 2;
        const q = R.sample(R.s); R.latCur = (k.x - q.x) * -q.dz + (k.z - q.z) * q.dx;
        car.knock = null; car.wreck = false; car.crashTimer = 0; m.rotation.set(0, m.rotation.y, 0);
      }
      return;
    }
    R.t += dt;
    const p = R.sample(R.s), fx = p.dx, fz = p.dz, rx = -p.dz, rz = p.dx;
    let vt = R.vmax * (0.7 + 0.3 * wxSpeed() / 1) * (1 - Math.exp(-Math.max(0, R.t) / R.tau));
    const p2 = R.sample(R.s + 14), dTh = Math.abs(Math.atan2(fx * p2.dz - fz * p2.dx, fx * p2.dx + fz * p2.dz));
    vt *= 1 - Math.min(0.55, dTh * 0.9);
    if (R.recov > 0) { R.recov -= dt; vt = Math.min(vt, 9 * SPEED_SCALE); }
    let nearest = 1e9, osp = 0, side = 0;
    for (let i = 0; i < nbC.length; i++) {
      const o = nbC[i]; if (o === car || (o.rival && o.knock)) continue;
      const dx = px(o) - m.position.x, dz = pz(o) - m.position.z, ah = dx * fx + dz * fz, lt = dx * rx + dz * rz - R.latCur;
      if (ah > 0 && ah < 16 + R.v * 1.2 && Math.abs(lt) < 2.7) { if (ah < nearest) { nearest = ah; osp = o.speed || 0; side = lt >= 0 ? -1 : 1; } }
    }
    if (nearest < 1e8) {
      const room = R.maxLat - Math.abs(R.latCur + side * 3.2) > -0.2;
      R.latTarget = Math.max(-R.maxLat, Math.min(R.maxLat, R.latCur + (room ? side : -side) * 3.2));
      vt = Math.min(vt, Math.max(0, (nearest - 5) * 1.4) + osp * 0.9);
    } else R.latTarget = R.lat0;
    if (R.finished != null) vt = 0;
    else if (R.s >= R.total) R.finished = R.t;
    R.v += Math.max(-14 * SPEED_SCALE * dt, Math.min(5.5 * SPEED_SCALE * dt, vt - R.v));
    R.s += R.v * dt;
    R.latCur += (R.latTarget - R.latCur) * Math.min(1, dt * 2.4);
    const x = p.x + rx * R.latCur, z = p.z + rz * R.latCur;
    car.speed = R.v; car.hdg = Math.atan2(fz, fx); car.braking = R.v > vt + 0.6; car.crashTimer = 0;
    const y = heightAt ? heightAt(x, z, m.position.y) : 0;
    m.position.set(x, y, z);
    if (car.wobble > 0) car.wobble = Math.max(0, car.wobble - dt);
    const yaw = Math.atan2(fx, fz) + Math.max(-0.4, Math.min(0.4, (R.latTarget - R.latCur) * 0.12)) + (car.wobble > 0 ? Math.sin(car.wobble * 22) * car.wobble * 0.25 : 0);
    m.rotation.y += normalizeAngle(yaw - m.rotation.y) * (1 - Math.exp(-dt * 10));
    if (heightAt) { const hx = Math.sin(m.rotation.y), hz = Math.cos(m.rotation.y); m.rotation.x = Math.atan2(heightAt(x - hx * 1.7, z - hz * 1.7, y) - heightAt(x + hx * 1.7, z + hz * 1.7, y), 3.4); }
    if (car.wheels) { const sp = R.v * dt / (m.userData.wheelR || 0.4); car.wheels.forEach(w => { w.rotation.x += sp; }); }
    const u = m.userData;
    u.tailMat.emissiveIntensity = car.braking ? 2.6 : 1.0; setGlow(u.tailPool, car.braking ? 0.3 : 0.08); setGlow(u.headPool, 0.4);
    u.tailHalos.forEach(h => { h.material.opacity = car.braking ? 0.75 : 0.22; h.visible = true; });
    syncColliders(car, x, z, m.rotation.y);
  }

  if (drivable.length) {
    for (let i = 0; i < count; i++) {
      const edge = edgeFor(TYPE_CYCLE[cars.length % TYPE_CYCLE.length]);
      // A one-way edge only ever runs from->to — never spawn a car facing the wrong
      // way down it (reversed would put it going to->from).
      spawnOn(edge, edge.oneWay ? false : Math.random() < 0.5);
    }
  }

  // Public transport: a few buses per line, spread round the loop, always on their route (see transit.js).
  const lineBuses = [];
  if (transit) for (const line of transit.lines) {
    const per = line.tram ? Math.max(2, Math.round(line.length / 700)) : Math.max(3, Math.round(line.length / 520));
    for (let b = 0; b < per; b++) {
      const st = line.steps[Math.floor((b / per) * line.steps.length)];
      lineBuses.push(spawnOn(st.edge, st.edge.from !== st.from, { type: line.tram ? 'tram' : 'bus', color: line.color, line }));
    }
  }

  // Emergency services and winter service: always-present vehicles outside the density slider. Police cars, ambulances and fire engines patrol like
  // everyone else and now and then run "code 3" (lights + siren, faster). Snowploughs only come out while it snows (setPlows).
  // emergency vehicles on patrol: about 20 % of the old number (and their sirens run a fifth as often)
  const svcCars = [];
  [['police', 1], ['ambulance', 1], ['fire', 0], ['plow', 6]].forEach(([t, n]) => {
    for (let i = 0; i < n && drivable.length; i++) {
      const edge = edgeFor(t), c = spawnOn(edge, edge.oneWay ? false : Math.random() < 0.5, { type: t });
      c.sirenT = 10 + Math.random() * 60;
      svcCars.push(c);
      if (t === 'plow') { c.active = false; c.mesh.visible = false; c.colliders.forEach(k => { k.blocksCar = false; k.x = 1e6; k.z = 1e6; }); }
    }
  });
  // vehicles parked on the aprons of the hospital / police / fire stations (solid, not part of the traffic simulation)
  const stationColliders = [];
  (cityData.stations || []).filter(q => !q.market).forEach(st => (st.bays || []).forEach(b => {
    const mesh = trafficCarMesh(b.type, 0xffffff), u = mesh.userData, d = u.dims, h = (b.rotation || 0) * Math.PI / 180;
    const y = heightAt ? heightAt(b.x, b.z, 0) : 0;
    mesh.position.set(b.x, y, b.z); mesh.rotation.y = h; scene.add(mesh);
    setGlow(u.headPool, 0); setGlow(u.tailPool, 0); u.tailHalos.forEach(k => { k.visible = false; }); u.tailMat.emissiveIntensity = 0.6;
    const n = Math.max(2, Math.round(d.len / 2.2));
    for (let i = 0; i < n; i++) { const o = (i / (n - 1) - 0.5) * (d.len - 2.2); stationColliders.push({ kind: 'prop', instance: { type: 'stationvehicle', x: b.x, z: b.z, mesh }, x: b.x + Math.sin(h) * o, z: b.z + Math.cos(h) * o, radius: 1.15, blocksCar: true, destructible: false, response: 'bounce', destroyed: false }); }
  }));
  function setPlows(on) {
    svcCars.forEach(c => {
      if (c.type !== 'plow') return;
      if (on && !c.active) {
        c.active = true; c.mesh.visible = true; c.colliders.forEach(k => { k.blocksCar = true; });
        for (let tries = 0; tries < 30; tries++) {
          const edge = edgeFor('plow'); place(c, edge, edge.oneWay ? false : Math.random() < 0.5);
          const pos = sampleAt(c.path, c.s), px = lastPlayer ? lastPlayer.x : 1e6, pz = lastPlayer ? lastPlayer.z : 1e6;
          if (Math.hypot(pos.x - px, pos.z - pz) > 60) break;
        }
      } else if (!on && c.active) { c.active = false; c.mesh.visible = false; c.colliders.forEach(k => { k.blocksCar = false; k.x = 1e6; k.z = 1e6; }); }
      c.plowing = on;
    });
  }

  // Can this car legally continue onto `edge` starting from `nodeId`? Only false for a
  // one-way edge entered from its `to` end — every other edge is fair game either way.
  function allowedFrom(edge, nodeId) {
    return !edge.ped && (!edge.oneWay || edge.from === nodeId);
  }

  function pickNextEdge(nodeId, fromNodeId, car) {
    if (car && car.line) { const e = car.line.next.get(fromNodeId + '>' + nodeId); if (e) return e; }
    const connected = (edgesByNode[nodeId] || []).filter(e => allowedFrom(e, nodeId));
    let options = connected.filter(e => otherEnd(e, nodeId) !== fromNodeId);
    if (car && (car.type === 'bus' || car.type === 'truck' || car.type === 'fire' || car.type === 'plow')) {
      const wide = options.filter(isWide);
      if (wide.length) options = wide;
    }
    // never choose a near-U-turn (e.g. onto a slip road pointing the other way) when there is anything else
    if (options.length > 1 && nodes[fromNodeId] && nodes[nodeId]) {
      const a = nodes[fromNodeId], b = nodes[nodeId];
      const ix = b.x - a.x, iz = b.z - a.z, il = Math.hypot(ix, iz) || 1;
      const sane = options.filter(e => {
        const o = nodes[otherEnd(e, nodeId)];
        const ox = o.x - b.x, oz = o.z - b.z, ol = Math.hypot(ox, oz) || 1;
        return (ix * ox + iz * oz) / (il * ol) > -0.5;
      });
      if (sane.length) options = sane;
    }
    // dead-end streets are never chosen on purpose: a car that drove in would have to turn round on the spot
    const through = options.filter(e => (edgesByNode[otherEnd(e, nodeId)] || []).length > 1);
    if (through.length) options = through;
    let pool = options.length ? options : connected;
    if (car && car.edge && isHw(car.edge) && pool.some(e => e.ramp) && pool.some(e => !e.ramp)) {
      const ex = wantsExit(car, nodeId); pool = pool.filter(e => ex ? e.ramp : !e.ramp);
    }
    return pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
  }

  const stopSet = computeStopApproaches(cityData).stops;
  const bridgeNodes = new Map(); drivable.forEach(e => { if (e.drawbridge) { bridgeNodes.set(e.from, e); bridgeNodes.set(e.to, e); } });

  // Is it safe to leave the stop line? Nobody in the junction box, and (for a minor road
  // meeting a bigger one) no car on the bigger road about to reach the junction.
  function stopJunctionClear(car, clr) {
    const node = nodes[car.to];
    const myRank = roadRank(car.edge);
    for (const o of cars) {
      if (o === car || !o.active) continue;
      const d = Math.hypot(o.mesh.position.x - node.x, o.mesh.position.z - node.z);
      if (d < clr + 1.5 && (o.speed > 0.3 || d < clr)) return false;
      if (o.to === car.to && roadRank(o.edge) > myRank && d < 24 && o.speed > 0.5) return false;
    }
    return true;
  }


  // --- Stop-sign etiquette -------------------------------------------------------------------------------------------------
  // Real-life rules, in the order a driver applies them once stopped at the line:
  //  1. wait until the junction box is clear (stopJunctionClear);
  //  2. the first car to arrive goes first (first come, first served), at an all-way stop AND between the two minor approaches of a T;
  //  3. cars that arrive together: give way to the car on your right; when facing each other, straight and right-turners go before a left-turner;
  //  4. at a two-way stop give way to everything on the main road that is close (a ~4 s gap) or already in the junction;
  //  5. a car that has been waved on (stopCleared) and is about to enter keeps everybody it conflicts with waiting, so two cars never leave together;
  //  6. paths that cannot meet (two opposite cars both going straight / right, two right-turners) go together.
  // The old 14 s override stays as a last resort so nothing can ever deadlock.
  function turnKind(car) {                               // -1 left, 0 straight, +1 right (positive turn = clockwise on screen = right, see offsetVec)
    const A = nodes[car.from], B = nodes[car.to], C = car.nextEdge && nodes[otherEnd(car.nextEdge, car.to)];
    if (!A || !B || !C) return 0;
    const d = normalizeAngle(Math.atan2(C.z - B.z, C.x - B.x) - Math.atan2(B.z - A.z, B.x - A.x));
    return d > 0.55 ? 1 : d < -0.55 ? -1 : 0;
  }
  function pathsConflict(a, b) {                          // a, b: cars approaching the same node from different roads
    const A1 = nodes[a.from], A2 = nodes[b.from], B = nodes[a.to]; if (!A1 || !A2 || !B) return true;
    const ax = B.x - A1.x, az = B.z - A1.z, bx = B.x - A2.x, bz = B.z - A2.z, la = Math.hypot(ax, az) || 1, lb = Math.hypot(bx, bz) || 1;
    const cos = (ax * bx + az * bz) / (la * lb), ta = turnKind(a), tb = turnKind(b);
    if (cos < -0.8) return (ta === -1) !== (tb === -1) ;  // facing each other: only a lone left-turner crosses the other's path
    if (ta === 1 && tb === 1) return false;
    return true;
  }
  function onMyRight(a, b) {                              // is car b's approach on a's right-hand side?
    const A1 = nodes[a.from], A2 = nodes[b.from], B = nodes[a.to]; if (!A1 || !A2 || !B) return false;
    const h = Math.atan2(B.z - A1.z, B.x - A1.x), rx = -Math.sin(h), rz = Math.cos(h);
    return (A2.x - B.x) * rx + (A2.z - B.z) * rz > 0;
  }
  const toNodeDist = o => Math.hypot(o.mesh.position.x - nodes[o.to].x, o.mesh.position.z - nodes[o.to].z);
  function stopMayGo(car, clr) {
    if (!stopJunctionClear(car, clr)) return false;
    const node = car.to, waited = car.dwell - car.dwellNeeded;
    for (const o of cars) {
      if (o === car || !o.active || o.ghost > 0 || o.crashTimer > 0 || !o.edge || o.to !== node || o.from === car.from || o.conn) continue;
      const dN = toNodeDist(o); if (dN > 60) continue;
      if (!pathsConflict(car, o)) continue;
      const oStop = stopSet.has(stopKey(node, o.edge.id));
      if (!oStop) {                                       // main-road traffic: give way if it is close, or on its way and not slowing for anything
        if (o.speed > 1 && dN / Math.max(o.speed, 3) < 4.2) return false;
        if (dN < 14 && o.speed > 0.4) return false;
        continue;
      }
      if (o.stopCleared) { if (dN < 16) return false; continue; }                       // somebody already waved on
      if (o.stopArr == null || o.speed > 0.5 || dN > 14) continue;                      // not yet at the line: they will wait for us
      if (o.stopArr < car.stopArr - 0.3) return false;                                  // arrived first
      if (o.stopArr > car.stopArr + 0.3) continue;                                      // arrived after us
      // a tie
      if (waited > 2.5) { if (o.stopArr < car.stopArr || (o.stopArr === car.stopArr && (o.seed || 0) < (car.seed || 0))) return false; continue; }
      const opposite = (() => { const A1 = nodes[car.from], A2 = nodes[o.from], B = nodes[node]; const ax = B.x - A1.x, az = B.z - A1.z, bx = B.x - A2.x, bz = B.z - A2.z; return (ax * bx + az * bz) / (Math.hypot(ax, az) * Math.hypot(bx, bz) || 1) < -0.8; })();
      if (opposite) { if (turnKind(car) === -1) return false; continue; }              // facing each other: the left-turner waits
      if (onMyRight(car, o)) return false;                                               // otherwise: the car on the right goes first
    }
    return true;
  }


  // --- Junction turns -----------------------------------------------------------------
  // Paths only have corner curves at 2-edge bends. At a real junction the old code just
  // swapped to the next edge's straight path at the node centre, so a turning car cut a sharp
  // corner and relied on the body-yaw smoothing to hide it. Now the car follows a cubic arc from
  // its lane on the old road (at the edge of the junction box) to its lane on the new road.
  function turnAngleOf(car) {
    if (car._turnFor !== car.nextEdge || car._turnFrom !== car.from) {
      car._turnFor = car.nextEdge; car._turnFrom = car.from;
      const A = nodes[car.from], B = nodes[car.to], C = car.nextEdge && nodes[otherEnd(car.nextEdge, car.to)];
      car._turnAng = (A && B && C)
        ? Math.abs(normalizeAngle(Math.atan2(C.z - B.z, C.x - B.x) - Math.atan2(B.z - A.z, B.x - A.x))) : 0;
    }
    return car._turnAng;
  }
  function connSample(c) {
    const pts = c.pts;
    const s = Math.max(0, Math.min(c.length, c.cs));
    let i = 1;
    while (i < pts.length - 1 && pts[i].cum < s) i++;
    const p0 = pts[i - 1], p1 = pts[i];
    const u = Math.max(0, Math.min(1, (s - p0.cum) / Math.max(1e-6, p1.cum - p0.cum)));
    return { x: p0.x + (p1.x - p0.x) * u, z: p0.z + (p1.z - p0.z) * u, heading: p0.h + normalizeAngle(p1.h - p0.h) * u };
  }
  // Right turns are the tight ones: the arc starts a little before the kerb line and ends a little after it, more so for a long vehicle.
  const turnRoom = car => (turnKind(car) === 1 ? Math.min(3.2, 1.4 + Math.max(0, car.len - 4) * 0.35) : 0);
  function tryStartConn(car, clrA) {
    const next = car.nextEdge;
    if (!next || turnAngleOf(car) < 0.12) return;
    const toNode = car.to, far = otherEnd(next, toNode);
    const pathB = pathFor(next, toNode, far);
    const clrB = intersectionClearance(toNode, next, edgesByNode) + turnRoom(car);
    if (pathB.length < 4) return;                      // (a short piece between two junctions still gets its arc; it simply ends sooner, see endS)
    const nn = pickNextEdge(far, toNode, car);
    const lanesB = Math.max(1, next.lanes || 1);
    const laneB = chooseLaneIndex({ laneBias: car.laneBias, from: toNode, to: far, lanes: lanesB, nextEdge: nn, edge: next, prevType: car.edge && car.edge.type, prevLanes: car.lanes, laneIndex: car.laneIndex, line: car.line });
    const latB = laneAt(next, pathB, 0, laneB);
    const sA = Math.min(car.path.length, Math.max(0, car.s));
    const a = sampleAt(car.path, sA), oA = offsetVec(a.heading, car.lat);
    // sharp (acute-junction) turns exit further down the new road so the arc isn't a hairpin
    const endS = Math.min(pathB.length - 1, clrB + Math.max(0, turnAngleOf(car) - 1.0) * 6);
    const b = sampleAt(pathB, endS), oB = offsetVec(b.heading, latB);
    const P0 = { x: a.x + oA.x, z: a.z + oA.z }, P3 = { x: b.x + oB.x, z: b.z + oB.z };
    const k = Math.hypot(P3.x - P0.x, P3.z - P0.z) * 0.42;
    const P1 = { x: P0.x + Math.cos(a.heading) * k, z: P0.z + Math.sin(a.heading) * k };
    const P2 = { x: P3.x - Math.cos(b.heading) * k, z: P3.z - Math.sin(b.heading) * k };
    const N = 18, pts = [];
    for (let i = 0; i <= N; i++) {
      const t = i / N, u = 1 - t;
      const x = u * u * u * P0.x + 3 * u * u * t * P1.x + 3 * u * t * t * P2.x + t * t * t * P3.x;
      const z = u * u * u * P0.z + 3 * u * u * t * P1.z + 3 * u * t * t * P2.z + t * t * t * P3.z;
      const dx = 3 * u * u * (P1.x - P0.x) + 6 * u * t * (P2.x - P1.x) + 3 * t * t * (P3.x - P2.x);
      const dz = 3 * u * u * (P1.z - P0.z) + 6 * u * t * (P2.z - P1.z) + 3 * t * t * (P3.z - P2.z);
      pts.push({ x, z, h: Math.atan2(dz, dx), cum: 0 });
    }
    let acc = 0, maxCurv = 0;
    for (let i = 1; i <= N; i++) {
      const d = Math.max(1e-6, Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
      acc += d; pts[i].cum = acc;
      maxCurv = Math.max(maxCurv, Math.abs(normalizeAngle(pts[i].h - pts[i - 1].h)) / d);
    }
    car.conn = {
      pts, length: acc, cs: 0, endS, latB, laneB, nn, next, y0: roadY(car.path, sA), y1: roadY(pathB, endS),
      cap: maxCurv > 1e-3 ? Math.max(4.5, Math.sqrt(LAT_ACC / maxCurv)) : Infinity
    };
  }

  let lastPlayer = null;
  const extraObs = [];                                                  // other solid bodies the traffic must see (woken parked cars), set from main.js
  const playerObs = { isPlayer: true, x: 0, z: 0, speed: 0, hdg: 0 };
  const walkerObs = { isPlayer: true, walker: true, x: 1e6, z: 1e6, speed: 0, hdg: 0, len: 0.9, wid: 0.9 };   // the player on foot: cars brake for them, and one that still hits them shoves them (walkerHit)
  let walkerPos = null; const walkerHit = { on: false, vx: 0, vz: 0 };
  const clrOf = car => {
    const key = car.edge.id + '|' + car.to;
    if (car._clrKey !== key) { car._clrKey = key; car._clr = intersectionClearance(car.to, car.edge, edgesByNode); }
    return car._clr;
  };

  // Is this car legitimately waiting (red light / stop sign somewhere up its queue)?
  // Follows the chain of "blocked by" links; a chain that ends in a signal or stop is fine,
  // one that loops or ends in nothing is a deadlock.
  function waitingLegit(car) {
    let c = car;
    for (let hops = 0; hops < 8 && c; hops++) {
      if (c.crashTimer > 0 || c.why === 'sig' || c.why === 'stop') return true;
      if (c.why !== 'ahead' || !c.blockedBy) return false;
      if (c.blockedBy.isPlayer) return true;
      c = c.blockedBy;
    }
    return false;
  }


  // Free physics for a car that has been hit: slides with friction, may hop and tumble, spins
  // about its yaw, and ends up a wreck (hazards on) until the player is well away, when it is
  // quietly swapped for a fresh car elsewhere.
  function syncColliders(car, x, z, yaw) {
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    car.colliders.forEach(c => { c.x = x + fx * c.off; c.z = z + fz * c.off; c.y = car.mesh.position.y; });
  }
  function updateKnocked(car, dt, now, playerCar) {
    const k = car.knock;
    k.age += dt;
    const sp = Math.hypot(k.vx, k.vz);
    if (sp > 0.01) {
      const dec = Math.min(sp, (k.air ? 0.5 : 17) * dt);          // sliding friction: tyres + crumpled bodywork grip, a hit car doesn't skate
      k.vx -= (k.vx / sp) * dec; k.vz -= (k.vz / sp) * dec;
      if (!k.air) { const e = Math.exp(-1.5 * dt); k.vx *= e; k.vz *= e; }
    }
    k.x += k.vx * dt; k.z += k.vz * dt;
    if (sink && (k.vx || k.vz)) resolveKnockAgainstWorld(k, car.veh.r + 0.3, sink);      // walls, buildings, parapets, posts: a knocked car does not slide through them
    k.yaw += k.wy * dt;
    k.wy *= Math.exp(-5.5 * dt);
    const ground = heightAt ? heightAt(k.x, k.z, k.y) : 0;
    k.vy -= 22 * dt;
    k.y += k.vy * dt;
    if (k.y <= ground) {
      k.y = ground;
      if (k.air) {
        k.air = false;
        // landed: if it has rolled far enough it stays on its side, otherwise it settles upright
        k.restRoll = Math.abs(k.roll) > 1.0 ? Math.sign(k.roll) * 1.5 : 0;
      }
      if (k.vy < -3) { k.vy = -k.vy * 0.25; k.air = true; } else k.vy = 0;
    } else k.air = true;
    if (k.air) { k.roll += k.wr * dt; k.pitch += k.wp * dt; }
    else {
      const e = Math.min(1, dt * 7);
      k.roll += (k.restRoll - k.roll) * e; k.pitch += (0 - k.pitch) * e;
      k.wr *= Math.exp(-6 * dt); k.wp *= Math.exp(-6 * dt);
    }
    const m = car.mesh;
    m.position.set(k.x, k.y + bodyLift(k.pitch, k.roll, (car.wid || 1.8) / 2, car.height || 1.5, (car.len || 3.6) / 2), k.z);
    m.rotation.set(k.pitch, k.yaw, k.roll);
    syncColliders(car, k.x, k.z, k.yaw);
    car.speed = 0; car.braking = true; car.hdg = Math.atan2(Math.cos(k.yaw), Math.sin(k.yaw));
    const u = m.userData;
    u.tailMat.emissiveIntensity = 2.6;
    setGlow(u.tailPool, 0.3);
    setBlink(u, 2, now);
    // shaken, not broken: back on the road after a while
    if (!car.rival) {
      if (sp < 0.4 && !k.air) k.rest = (k.rest || 0) + dt; else k.rest = 0;
      const ok = k.restRoll === 0 && Math.abs(k.roll) < 0.3 && (k.worst || 0) < 15 && k.y > -1;
      if (ok && k.rest > (k.wait || (k.wait = 4 + Math.random() * 4)) && !(playerCar && Math.hypot(k.x - playerCar.x, k.z - playerCar.z) < 4.2 + car.len * 0.3)) { if (rejoin(car, playerCar)) return; k.wait += 5; }
    }
    // wrecks clear away once the player has left them well behind
    if (!car.rival && playerCar && k.age > 20 && Math.hypot(k.x - playerCar.x, k.z - playerCar.z) > 90) respawnAway(car, playerCar);
  }
  let clearZone = null;     // {x,z,r}: races keep this area free of traffic
  const inClear = (x, z) => !!clearZone && Math.hypot(x - clearZone.x, z - clearZone.z) < clearZone.r;
  function respawnAway(car, playerCar) {
    if (car.line) {
      for (let tries = 0; tries < 40; tries++) {
        const st = car.line.steps[Math.floor(Math.random() * car.line.steps.length)];
        place(car, st.edge, st.edge.from !== st.from);
        const pos = sampleAt(car.path, car.s);
        if (Math.hypot(pos.x - playerCar.x, pos.z - playerCar.z) > 80 && !inClear(pos.x, pos.z)) break;
      }
      car.mesh.position.set(1e5, 0, 1e5); return;
    }
    for (let tries = 0; tries < 40; tries++) {
      const edge = edgeFor(car.type);
      place(car, edge, edge.oneWay ? false : Math.random() < 0.5);
      const pos = sampleAt(car.path, car.s);
      if (Math.hypot(pos.x - playerCar.x, pos.z - playerCar.z) > 80 && !inClear(pos.x, pos.z)) break;
    }
    car.mesh.position.set(1e5, 0, 1e5);  // snapped to its path on the next update
  }

  // Keep the traffic where the player is: a few cars per frame, any that have been left far behind are moved to a
  // road near (but not on top of) the player, so a bigger pool means a busier street rather than emptier suburbs.
  const edgeMid = drivable.filter(canSpawn).map(e => { const a = nodes[e.from], b = nodes[e.to]; return a && b ? { e, x: (a.x + b.x) / 2, z: (a.z + b.z) / 2 } : null; }).filter(Boolean);
  let rrIdx = 0;
  function recycleFar(playerCar) {
    let nearAll = null;
    for (let n = 0; n < 4; n++) {
      const car = cars[rrIdx++ % cars.length];
      if (!car || !car.active || car.knock || car.wreck || car.line) continue;
      const pos = car.mesh.position;
      if (Math.hypot(pos.x - playerCar.x, pos.z - playerCar.z) < 520) continue;
      if (!nearAll) nearAll = edgeMid.filter(m => { const dx = m.x - playerCar.x, dz = m.z - playerCar.z, d = dx * dx + dz * dz; return d > 3600 && d < 176400; });
      const near = nearAll.filter(m => (car.type === 'bus' || car.type === 'truck' || car.type === 'fire' || car.type === 'plow' ? m.e.type !== 'local' : true));
      if (!near.length) continue;
      for (let tries = 0; tries < 12; tries++) {
        const m = near[Math.floor(Math.random() * near.length)];
        place(car, m.e, m.e.oneWay ? false : Math.random() < 0.5);
        const q = sampleAt(car.path, car.s);
        const d = Math.hypot(q.x - playerCar.x, q.z - playerCar.z);
        if (d > 110 && d < 440 && !inClear(q.x, q.z)) break;
      }
      car.mesh.position.set(1e5, 0, 1e5);
    }
  }

  // --- where the car is going to be ------------------------------------------------------------------------------------------------------------
  // The point `d` further along the car's own way: round the junction arc it is on, on to the next road, with its place in the lane.
  function ahead(car, d) {
    const c = car.conn;
    if (c) {
      const q = c.cs + d; if (q <= c.length) { const p = connSample({ pts: c.pts, length: c.length, cs: q }); return p; }
      const nx = c.next || car.edge, path = c.rejoin ? car.path : pathFor(nx, car.to, otherEnd(nx, car.to)), p = sampleAt(path, c.endS + q - c.length), o = offsetVec(p.heading, c.latB);
      return { x: p.x + o.x, z: p.z + o.z, heading: p.heading };
    }
    const q = car.s + d, L = car.path.length;
    if (q > L && car.nextEdge && degOf[car.to] < 3) {
      const nx = car.nextEdge, path = pathFor(nx, car.to, otherEnd(nx, car.to)), p = sampleAt(path, q - L), lat = nx.link || car.edge.link ? (nx.link ? 0 : isMain(nx) ? AUX_LAT : 0) : isHw(nx) || isHw(car.edge) ? laneAt(nx, path, q - L, car.laneIndex) : car.lat, o = offsetVec(p.heading, lat);
      return { x: p.x + o.x, z: p.z + o.z, heading: p.heading };
    }
    if (car.lc && isMain(car.edge)) {                 // in the middle of a change of lane: follow the drift, so that whoever stands in the new lane is seen in time
      const C = car.lc, k = Math.min(1, (C.t + d / Math.max(5, car.speed)) / C.T), p = sampleAt(car.path, Math.min(q, L)), o = offsetVec(p.heading, C.from + (C.to - C.from) * k * k * k * (k * (k * 6 - 15) + 10)), over = Math.max(0, q - L);
      return { x: p.x + o.x + Math.cos(p.heading) * over, z: p.z + o.z + Math.sin(p.heading) * over, heading: p.heading };
    }
    const p = sampleAt(car.path, Math.min(q, L)), o = offsetVec(p.heading, car.lat + (car.avoidObs ? car.avoidOff - (car.lat - laneLat(car)) : 0) * Math.min(1, d / 6)), over = Math.max(0, q - L);
    return { x: p.x + o.x + Math.cos(p.heading) * over, z: p.z + o.z + Math.sin(p.heading) * over, heading: p.heading };
  }
  // The body of any other road user as a few circles.
  const _circ = [];
  function bodyOf(o) {
    _circ.length = 0;
    if (o.walker) { _circ.push([o.x, o.z, 0.6]); return _circ; }
    if (o.isPlayer) { const fx = Math.cos(o.hdg), fz = Math.sin(o.hdg); [-1.15, 0, 1.15].forEach(k => _circ.push([o.x + fx * k, o.z + fz * k, 1.0])); return _circ; }
    if (o.colliders && !o.parkedCar) { o.colliders.forEach(c => _circ.push([c.x, c.z, c.radius])); return _circ; }
    _circ.push([o.mesh.position.x, o.mesh.position.z, (o.wid || 1.8) / 2 + 0.4]); return _circ;
  }
  // How far the car can drive before its body touches one of these circles (measured from its front axle), or Infinity.
  function reachTo(car, o, range) {
    // (somebody standing at a red light a hand's width inside the arc must not block a turn for good: after a second the driver squeezes past)
    const body = bodyOf(o), half = (car.wid || 1.8) / 2 + 0.12 - (car.conn && !o.isPlayer ? Math.min(1.1, Math.max(0, (car.waitT || 0) - 1) * 0.45) : 0), y = o.isPlayer ? (o.y || 0) : o.mesh.position.y;
    if (Math.abs(y - car.mesh.position.y) > 3.2) return Infinity;
    const list = car._look || (car._look = []); if (!list.length) { const n = Math.ceil(car._range / 1.5); for (let i = 0; i <= n; i++) list.push(ahead(car, i * 1.5)); }
    for (let i = 0; i < list.length && i * 1.5 <= range; i++) for (const [x, z, r] of body) {
      const dx = x - list[i].x, dz = z - list[i].z, h = list[i].heading, al = dx * Math.cos(h) + dz * Math.sin(h), la = Math.abs(-dx * Math.sin(h) + dz * Math.cos(h));
      if (la < half + r * 0.92 && al > -0.4 && al < 1.5 + r) return Math.max(0, i * 1.5 + Math.max(0, al) - r);
    }
    return Infinity;
  }

  // --- the interstate --------------------------------------------------------------------------------------------------------------------------
  // One decision at a time: which lane do I want, and may I go there? A change of lane is always the same manoeuvre: indicator on, a look, about three
  // seconds of blinking, then a slow drift across (4 s or so) with the indicator still going. Nobody ever jumps sideways.
  //   leaving:  over to the right-hand through lane in good time, then into the deceleration lane as soon as it opens; it leads into the slip road
  //   joining:  along the acceleration lane, up to speed, then left into the right-hand through lane; those already there make room
  //   passing:  left past someone clearly slower, back again when it is clear
  function highway(car, nbC, obs, nearest, ch, sh, curX, curZ, dt, now) {
    const lane = car.laneIndex, inAux = lane === AUX, left = inAux ? auxLeft(car.edge, car.s) : 0, ex = hwExit(car, now); let cap = Infinity;
    let want = lane, must = false, urgent = false;
    if (car.homeLane === undefined || car.homeLane > 2) car.homeLane = Math.min(2, lane);
    if (car.passOff === undefined) car.passOff = 0;
    const toGore = ex ? ex.dist : Infinity;
    if (ex && toGore < 330 + (2 - Math.min(2, lane)) * 220) {
      must = true; urgent = toGore < 90;
      want = toGore < DECEL + TAPER * 0.45 && toGore > 24 + car.speed * 2.2 && lane >= 2 && auxOpen(car.edge, car.s) > 0.7 ? AUX : 2;          // (too late for a calm change of lane: stay out and take the next exit)
      const mine = inAux && left > toGore - 6;                       // does this lane lead to that exit?
      if (inAux) { want = mine ? AUX : 2; if (!mine) { urgent = left < 60; cap = Math.sqrt(2 * 5 * Math.max(0, left - 5)); } }
      if (toGore < 230 && (!inAux || mine)) cap = Math.sqrt(170 + 2 * 3 * Math.max(0, inAux ? toGore : toGore + 20));                          // down to slip road speed while in the deceleration lane, not before
    } else if (inAux) {
      want = 2; must = true; urgent = left < 60;
      cap = Math.sqrt(2 * 5 * Math.max(0, left - 5));                          // the lane ends: be able to stop in it
    } else {
      const still = obs && obs.speed < 1 && nearest < 16 && (obs.isPlayer || obs.crashTimer > 0 || obs.parkedCar);          // something is standing in the lane
      if (still) { want = lane > 0 && !(car._tryR > now) ? lane - 1 : Math.min(2, lane + 1); if (want === lane) want = lane - 1; must = true; urgent = true; car._pass = now + 6000; }
      else {
        if (obs && !obs.isPlayer && nearest < 14 + car.speed && obs.speed < car.targetSpeed * 0.82 && car.passOff < car.homeLane && now > (car.laneT || 0)) { car.passOff++; car.passUntil = now + 10000 + Math.random() * 8000; }
        else if (car.passOff > 0 && now > (car.passUntil || 0)) { car.passOff--; car.passUntil = now + 8000; }
        if (now > (car._pass || 0)) want = Math.max(0, car.homeLane - car.passOff);
      }
    }
    // make room for someone who has to come into this lane from the side (a zipper: one at a time)
    if (!car.lc) for (const o of nbC) {
      if (o === car || o.isPlayer || !o.mustGo || o.crashTimer > 0 || !o.edge || !isMain(o.edge)) continue;
      const dx = o.mesh.position.x - curX, dz = o.mesh.position.z - curZ, al = dx * ch + dz * sh, la = car.lat - dx * sh + dz * ch;
      if (al < (car.len + o.len) / 2 + 1.6 || al > 14 + car.speed * 0.9 || Math.abs(o.mesh.position.y - car.mesh.position.y) > 3) continue;
      if (Math.abs(la - LANES[Math.min(AUX, lane + (o.sig < 0 ? 1 : -1))] || 0) > 1.6) continue;
      cap = Math.min(cap, Math.max(o.speed < 2 && (o.waitT || 0) > 2 ? 0 : 3, o.speed - 0.8 + Math.max(0, al - 8) * 0.35));
      break;
    }
    if (car.lc) {
      car.mustGo = false;
      if (obs && car.speed < 0.6 && nearest < 9 && (car.waitT || 0) > 1.5 && (obs.isPlayer || obs.crashTimer > 0 || obs.parkedCar) && obs.speed < 1 && car.lc.lane0 !== undefined) {       // somebody stands in the new lane: back to the old one
        const back = car.lc.lane0; car.lc = { from: car.lat, to: LANES[back], t: 0, T: 3, lane0: car.laneIndex }; car.sig = Math.sign(back - car.laneIndex); car.sigT = 2; car.laneIndex = back; car._pass = now + 6000;
      }
      return cap;
    }
    if (want === lane || now < (car.laneT || 0)) { car.sig = 0; car.sigT = 0; car.mustGo = false; return cap; }
    const dir = Math.sign(want - lane), tl = lane + dir;
    if (car.sig !== dir) { car.sig = dir; car.sigT = 0; }
    car.sigT += dt; car.mustGo = must;
    // is there a gap? bumper to bumper, ahead and behind, more of it the bigger the difference in speed
    const target = LANES[tl]; let clear = true, sync = null; const tight = must ? (urgent || (car.waitT || 0) > 3 ? 0.45 : 0.75) : 1;
    for (const o of nbC) {
      if (o === car) continue;
      const ox = px(o), oz = pz(o), dx = ox - curX, dz = oz - curZ, al = dx * ch + dz * sh, la = car.lat - dx * sh + dz * ch;
      if (Math.abs(la - target) > 2.3 && !(o.lc && o.laneIndex === tl && Math.abs(la - target) < 4.2)) continue;
      if (Math.abs((o.isPlayer ? (o.y || 0) : o.mesh.position.y) - car.mesh.position.y) > 3) continue;
      const gap = Math.abs(al) - (car.len + (o.len || 3.6)) / 2, dv = al > 0 ? car.speed - o.speed : o.speed - car.speed;
      const need = (al > 0 ? 1.8 + car.speed * 0.28 : 2.2 + o.speed * 0.25) * tight + Math.max(0, dv) * (al > 0 ? 1.4 : 2.0) * Math.max(0.6, tight);
      if (gap < need) clear = false;
      if (Math.abs(al) < 30 && (!sync || Math.abs(al) < sync.al)) sync = { al: Math.abs(al), a: al, v: o.speed };
    }
    if (!clear && must && sync) cap = Math.min(cap, Math.max(3.5, sync.a > 0 ? sync.v - 0.5 : sync.v + (sync.al < 5 ? -1.5 : 2)));         // match the speed of the lane, and drop back or pull ahead to line up with a gap
    if (clear && car.sigT > (urgent ? 1.5 : 2.8)) {
      car.lc = { from: car.lat, to: target, t: 0, T: Math.max(3, Math.min(4.8, 2.4 + 34 / Math.max(6, car.speed))), lane0: lane }; car.laneIndex = tl;
    } else if (!must && car.sigT > 9) { car.sig = 0; car.sigT = 0; car.laneT = now + 7000; car.passOff = Math.max(0, car.passOff - 1); }
    return cap;
  }

  // --- after a crash -----------------------------------------------------------------------------------------------------------------------------
  // A car that is still on its wheels pulls itself together after a few seconds and drives back to its lane: an arc from where it stands to a point on
  // the nearest road, in the direction it is more or less facing. A car on its side, or one that was hit really hard, stays a wreck until the player has gone.
  function rejoin(car, playerCar) {
    const k = car.knock, hx = Math.sin(k.yaw), hz = Math.cos(k.yaw); let best = null;
    for (const e of drivable) {
      if (e.link || e.throat || (e.drawbridge && e.bridgeStop)) continue; const a = nodes[e.from], b = nodes[e.to]; if (!a || !b) continue;
      if (Math.min(a.x, b.x) - 25 > k.x || Math.max(a.x, b.x) + 25 < k.x || Math.min(a.z, b.z) - 25 > k.z || Math.max(a.z, b.z) + 25 < k.z) continue;
      const L = Math.hypot(b.x - a.x, b.z - a.z) || 1, ux = (b.x - a.x) / L, uz = (b.z - a.z) / L, t = (k.x - a.x) * ux + (k.z - a.z) * uz;
      if (t < 2 || t > L - 2 || L < 24) continue;
      const d = Math.abs((k.x - a.x) * uz - (k.z - a.z) * ux); if (d > (e.width || 9) / 2 + 9 || Math.abs(roadY(pathFor(e, e.from, e.to), t) - k.y) > 1.5) continue;
      const dot = ux * hx + uz * hz, rev = !e.oneWay && dot < 0, sc = d + (e.oneWay && dot < -0.2 ? 30 : 0); if (!best || sc < best.sc) best = { sc, e, rev, t: rev ? L - t : t, L };
    }
    if (!best) return false;
    const from = best.rev ? best.e.to : best.e.from, to = best.rev ? best.e.from : best.e.to, path = pathFor(best.e, from, to), lanes = Math.max(1, best.e.lanes || 1), end = Math.min(path.length - 1, best.t * path.length / best.L + 11 + car.len * 0.5);
    if (end < best.t + 5) return false;
    const p = sampleAt(path, end), side = -(k.x - p.x) * Math.sin(p.heading) + (k.z - p.z) * Math.cos(p.heading); let li = 0, bd = 1e9;
    for (let i = 0; i < lanes; i++) { const d = Math.abs(laneAt(best.e, path, end, i) - side); if (d < bd) { bd = d; li = i; } }
    const lat = laneAt(best.e, path, end, li), o = offsetVec(p.heading, lat), P0 = { x: k.x, z: k.z }, P3 = { x: p.x + o.x, z: p.z + o.z }, h0 = Math.atan2(hz, hx), c = Math.hypot(P3.x - P0.x, P3.z - P0.z) * 0.45, pts = []; let acc = 0;
    for (let i = 0; i <= 18; i++) {
      const t = i / 18, u = 1 - t, X1 = P0.x + hx * c, Z1 = P0.z + hz * c, X2 = P3.x - Math.cos(p.heading) * c, Z2 = P3.z - Math.sin(p.heading) * c;
      const x = u * u * u * P0.x + 3 * u * u * t * X1 + 3 * u * t * t * X2 + t * t * t * P3.x, z = u * u * u * P0.z + 3 * u * u * t * Z1 + 3 * u * t * t * Z2 + t * t * t * P3.z;
      if (i) acc += Math.hypot(x - pts[i - 1].x, z - pts[i - 1].z); pts.push({ x, z, h: h0, cum: acc });
    }
    for (let i = 1; i < 19; i++) pts[i].h = Math.atan2(pts[i].z - pts[i - 1].z, pts[i].x - pts[i - 1].x);
    const yaw = k.yaw, y = k.y, seed = car.seed; place(car, best.e, best.rev);
    car.s = end; car.laneIndex = li; car.homeLane = li; car.lat = lat; car.seed = seed; car.crashTimer = 0; car.wreck = false; car.knock = null;
    car.visualHeading = Math.atan2(Math.cos(yaw), Math.sin(yaw)); car.mesh.position.set(k.x, y, k.z);
    car.conn = { pts, length: acc, cs: 0, endS: end, latB: lat, laneB: li, nn: car.nextEdge, next: null, rejoin: true, cap: 4.5, y0: y, y1: roadY(path, end) };
    car.sig = 0; void playerCar; return true;
  }

  const px = o => (o.isPlayer ? o.x : o.mesh.position.x), pz = o => (o.isPlayer ? o.z : o.mesh.position.z);
  function update(dt, playerCar, walker) {
    walkerPos = walker || null; walkerHit.on = false;
    if (walkerPos) { walkerObs.x = walkerPos.x; walkerObs.z = walkerPos.z; walkerObs.y = walkerPos.y || 0; } else { walkerObs.x = walkerObs.z = 1e6; }
    const now = performance.now();
    lastPlayer = playerCar || lastPlayer;
    const under = !!playerCar && (playerCar.y < -1.2 || playerCar.x > 4000);
    if (playerCar && !under) recycleFar(playerCar);
    const act = cars.filter(c => c.active).concat(rivalPool.filter(c => c.rival));
    if (clearZone && playerCar) for (const c of act) { if (!c.rival && c.mesh.position.x < 9e4 && inClear(c.mesh.position.x, c.mesh.position.z) && !c.knock) respawnAway(c, playerCar); }
    if (playerCar) {
      playerObs.x = under ? 1e6 : playerCar.x; playerObs.z = under ? 1e6 : playerCar.z; playerObs.y = playerCar.y || 0; playerObs.yaw = playerCar.heading; playerObs.speed = Math.hypot(playerCar.vx || 0, playerCar.vz || 0) || Math.abs(playerCar.speed || 0);
      playerObs.hdg = Math.atan2(Math.cos(playerCar.heading), Math.sin(playerCar.heading));
    }
    // spatial grid (48-unit cells): every neighbour query below only looks at the 3x3 cells around the car, so the cost grows
    // with how crowded a street is, not with the number of cars in the city
    const grid = new Map();
    for (let i = 0; i < act.length; i++) { const c = act[i]; c._ai = i; const k = (Math.floor(c.mesh.position.x / 48) + 4000) * 10007 + Math.floor(c.mesh.position.z / 48) + 4000; const l = grid.get(k); if (l) l.push(c); else grid.set(k, [c]); }
    const nearOf = c => {
      const out = [], cx = Math.floor(c.mesh.position.x / 48) + 4000, cz = Math.floor(c.mesh.position.z / 48) + 4000;
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) { const l = grid.get((cx + a) * 10007 + cz + b); if (l) for (let i = 0; i < l.length; i++) out.push(l[i]); }
      return out;
    };
    act.forEach(car => {
      if (car.svc && car.svc !== 'plow') {
        car.sirenT = (car.sirenT ?? 30) - dt;
        if (car.sirenT <= 0) { car.siren = !car.siren; car.sirenT = car.siren ? 20 + Math.random() * 25 : (35 + Math.random() * 90) * 5; car.targetSpeed *= car.siren ? 1.3 : 1 / 1.3; }
      }
      const nb = car._nb = nearOf(car);
      let nbC = (playerCar && Math.abs(playerObs.x - car.mesh.position.x) < 70 && Math.abs(playerObs.z - car.mesh.position.z) < 70) ? nb.concat([playerObs]) : nb;
      for (let i = 0; i < extraObs.length; i++) { const e = extraObs[i]; if (Math.abs(e.mesh.position.x - car.mesh.position.x) < 40 && Math.abs(e.mesh.position.z - car.mesh.position.z) < 40) nbC = nbC === nb ? nb.concat([e]) : nbC.concat([e]); }   // woken parked cars that were shoved about: solid for the traffic too
      if (walkerPos && Math.abs(walkerPos.x - car.mesh.position.x) < 40 && Math.abs(walkerPos.z - car.mesh.position.z) < 40) {
        nbC = nbC.concat([walkerObs]);
        // hit: a moving car whose body reaches the walker throws them along its direction of travel
        const mx = car.mesh.position.x, mz = car.mesh.position.z, pvx = car._wx === undefined ? mx : car._wx, pvz = car._wz === undefined ? mz : car._wz;
        const vx = (mx - pvx) / Math.max(dt, 1e-3), vz = (mz - pvz) / Math.max(dt, 1e-3), sp = Math.hypot(vx, vz);
        if (sp > 1.0 && Math.abs(walkerPos.y - car.mesh.position.y) < 2.5) {
          const fx = vx / sp, fz = vz / sp, rx = walkerPos.x - mx, rz = walkerPos.z - mz, al = rx * fx + rz * fz, lat = Math.abs(rx * fz - rz * fx);
          if (al > -car.len / 2 - 0.3 && al < car.len / 2 + 0.5 && lat < car.wid / 2 + 0.45) { const k = Math.min(9, 2 + sp * 0.7); walkerHit.on = true; walkerHit.vx = fx * k; walkerHit.vz = fz * k; }
        }
      }
      car._wx = car.mesh.position.x; car._wz = car.mesh.position.z;
      if (car.rival) { rivalStep(car, dt, now, nbC); return; }
      const a = nodes[car.from], b = nodes[car.to];
      if (!a || !b) return;
      if (car.knock) { updateKnocked(car, dt, now, playerCar); return; }
      if (car.edge.drawbridge && car.edge.bridgeAngle > 0.03 && lastPlayer) { respawnAway(car, lastPlayer); return; }             // (the leaves wait for the traffic, so nobody should be here)
      const len = car.path.length;
      const conn = car.conn;
      const here = conn ? connSample(conn) : sampleAt(car.path, car.s);
      const heading = here.heading;
      const ch = Math.cos(heading), sh = Math.sin(heading);
      const off0 = offsetVec(heading, conn ? 0 : car.lat);
      const curX = car.tail ? car.mesh.position.x : here.x + off0.x, curZ = car.tail ? car.mesh.position.z : here.z + off0.z;      // the middle of the body; for a long vehicle that lies behind its front axle
      car._look = null; car._range = 9 + car.speed * car.speed / 22;
      const hw = !conn && isMain(car.edge);

      let desiredSpeed = car.targetSpeed * wxSpeed(), cause = '';      // `cause` = which rule is holding the car below its target (read by tools/brake_audit.mjs and the traffic check)
      car.why = '';
      const distToNode = conn ? 0 : len - car.s;
      const isJunction = degOf[car.to] >= 3;
      const clr = clrOf(car);
      const lineDist = clr + 3.7;
      const hold = (toStop, why) => {
        const v = toStop < 1.0 ? 0 : Math.max(0, (toStop - 0.8) * 1.5);
        if (v < desiredSpeed) { desiredSpeed = v; cause = why; if (v < 1) car.why = why; }
      };

      // bus stops: pull up at the kerb in the middle of a stop edge, wait a few seconds, move on
      if (car.line && !conn && car.edge) {
        const key = car.edge.id + '>' + car.from, st = transit.stopAt.get(key);
        if (st && car.stopDone !== key) {
          const toStop = len * 0.5 - car.s;
          if (toStop > -1.5) {
            hold(toStop, 'stop');
            if (toStop < 1.3 && car.speed < 0.6) {
              if (!car.dwellStop) events.push({ t: 'hiss', x: car.mesh.position.x, z: car.mesh.position.z });
              car.dwellStop = (car.dwellStop || 0) + dt;
              if (car.dwellStop > 5 + (car.seed || 0.5) * 3) { car.stopDone = key; car.dwellStop = 0; }
            }
          } else car.stopDone = key;
        }
      }

      // curvature: slow for bends
      { const cc = conn ? conn.cap : curveCap(car, here.idx); if (cc < desiredSpeed) { desiredSpeed = cc; cause = conn ? 'junction-curve' : 'curve'; } }
      if (!conn && car.nextEdge && isJunction && turnAngleOf(car) > 0.12) {
        const cap = Math.max(4.5, Math.sqrt(LAT_ACC * (2.2 + clrOf(car) * 0.75)));
        { const tc = Math.sqrt(cap * cap + 2 * BRAKE_EASY * Math.max(0, distToNode - clrOf(car))); if (tc < desiredSpeed) { desiredSpeed = tc; cause = 'turn'; } }
      }
      // indicators in town: on for the last stretch before a turn, and through it
      if (!hw) { car.sig = 0; car.lc = null; car.turnSig = conn ? (conn.rejoin ? 0 : conn.kind || 0) : isJunction && distToNode < 38 ? turnKind(car) : 0; } else car.turnSig = 0;

      // The drawbridge: while its gates are down or its leaves are up, cars wait at the gates (5 u before the leaf hinge)
      if (!conn && car.edge && !car.edge.drawbridge) {
        const B = bridgeNodes.get(car.to), nx = !B && car.nextEdge && distToNode < 40 ? otherEnd(car.nextEdge, car.to) : null, B2 = nx && bridgeNodes.get(nx);
        if (B && B.bridgeStop) { const toStop = distToNode - (B.gateBack || 5) - car.len / 2 - 0.6; if (toStop > -2.5) hold(Math.max(0, toStop), 'bridge'); else if (distToNode > 1) hold(Math.max(0, distToNode - car.len / 2 - 0.6), 'bridge'); }
        else if (B2 && B2.bridgeStop && !car.nextEdge.drawbridge) { const toStop = distToNode + edgeLen(car.nextEdge) - (B2.gateBack || 5) - car.len / 2 - 0.6; if (toStop > -2.5) hold(Math.max(0, toStop), 'bridge'); }
      }

      // Traffic signal / stop sign at the node this car is heading into.
      const sig = findSignalForApproach(cityData, car.to, car.from);
      if (!sig && car.edge && !car.stopCleared && stopSet.has(stopKey(car.to, car.edge.id))) {
        const toStop = distToNode - lineDist;
        if (toStop > -0.8 || (toStop > -2.4 && car.speed < 2.5)) {          // a car that has crept a little past the line still has to stop (it used to count as "passed" and roll on)
          hold(toStop, 'stop');
          if (car.speed < 0.2 && toStop < 2.5) {
            if (car.stopArr == null) car.stopArr = now / 1000;                // the moment it came to rest at the line: first come, first served
            car.dwell = (car.dwell || 0) + dt;
            if (car.dwell > car.dwellNeeded && (stopMayGo(car, clr) || car.dwell > car.dwellNeeded + 14)) car.stopCleared = true;
          }
        } else car.stopCleared = true;
      }
      if (sig && car.edge && isJunction) {
        const phase = phaseAt(sig, now);
        if (phase !== 'green') {
          const toStop = distToNode - lineDist;
          const cyc = sig.greenMs + sig.yellowMs + sig.redMs;
          const tIn = (((now + (sig.offsetMs || 0)) % cyc) + cyc) % cyc;
          const yellowLeft = Math.max(0, (sig.greenMs + sig.yellowMs - tIn) / 1000);
          const comfortable = !(toStop / Math.max(car.speed, 1) < yellowLeft - 0.15);
          if (toStop > -0.8 && (phase === 'red' || comfortable)) hold(toStop, 'sig');
        }
      }

      // Don't enter a junction whose exit is clogged (keeps the box clear -> no gridlock).
      if (isJunction && car.nextEdge && car.ghost <= 0) {
        const toStop = distToNode - lineDist;
        if (toStop > -0.8 && toStop < 18) {
          for (const o of nb) {
            if (o !== car && o.from === car.to && o.edge === car.nextEdge && o.s < car.len + 6 + clr * 0.5 && o.speed < 2.2) { hold(toStop, 'box'); break; }
          }
        }
      }

      // Keep the middle of the junction free of conflicts (without touching the signal timing):
      //  1. don't drive into a box where another car (from a different approach) is sitting slow or stopped inside it;
      //  2. a left-turner gives way to oncoming straight-through traffic that is about to arrive (but never for more than ~6 s).
      if (isJunction && car.edge && car.ghost <= 0 && !car.conn) {
        const toStop = distToNode - lineDist;
        if (toStop > -0.8 && toStop < 16) {
          let blockedBox = false, yieldTo = false;
          const B = nodes[car.to], A = nodes[car.from], C = car.nextEdge && nodes[otherEnd(car.nextEdge, car.to)];
          const sa = Math.sin(heading), ca = Math.cos(heading);
          for (const o of nb) {
            if (o === car || o.isPlayer || o.ghost > 0 || o.to !== car.to || o.from === car.from || !o.edge) continue;
            if (o.conn && o.speed < 2.5 && o.mesh.position.y - car.mesh.position.y < 3.5) { blockedBox = true; break; }
          }
          if (blockedBox) hold(toStop, 'box');
          else if (B && A && C && turnAngleOf(car) > 0.5 && (car.yieldT || 0) < 6) {
            const latC = -(C.x - B.x) * sa + (C.z - B.z) * ca;
            for (const o of nb) {
              if (o === car || o.ghost > 0 || o.to !== car.to || o.from === car.from || o.conn || !o.edge) continue;
              if (Math.cos((o.hdg ?? heading) - heading) > -0.6 || turnAngleOf(o) > 0.4) continue;
              const ox = o.mesh.position.x - B.x, oz = o.mesh.position.z - B.z, dN = Math.hypot(ox, oz), latO = -(o.mesh.position.x - car.mesh.position.x) * sa + (o.mesh.position.z - car.mesh.position.z) * ca;
              if (Math.sign(latO) !== Math.sign(latC) || dN > 26 || (o.speed < 0.8 && dN > 10)) continue;
              yieldTo = true; break;
            }
            if (yieldTo) { hold(toStop, 'yield'); car.yieldT = (car.yieldT || 0) + dt; }
          }
        }
      } else if (car.yieldT && !car.conn) car.yieldT = 0;
      if (car.conn) car.yieldT = 0;

      // What's physically ahead? (player or other cars; heading-aware so oncoming and crossing
      // traffic don't count as "in my lane"). Look-ahead grows with speed.
      let nearest = Infinity, obs = null, obsLat = 0;
      const range = 9 + car.len * 0.5 + car.speed * 1.0, front = Math.max(0, car.len / 2 - AXLE) , nose = Math.min(car.len / 2, AXLE);
      for (const o of nbC) {
        if (o === car || (o === car.skip && now < car.skipT)) continue;
        if (!o.isPlayer && car.ghost > 0) continue;
        // The player, a wreck, and anybody at all while turning: would my body touch theirs on the way I am about to drive?
        if (o.isPlayer || o.crashTimer > 0 || o.parkedCar || conn) {
          const ox = px(o) - curX, oz = pz(o) - curZ, dd = ox * ox + oz * oz, rg = car._range + car.len; if (dd > (rg + 6) * (rg + 6)) continue;
          if (conn && !o.isPlayer && o.blockedBy === car && (o._ai || 0) > (car._ai || 0)) continue;                    // each waits for the other: one of them goes
          const r = reachTo(car, o, car._range);
          if (r < Infinity) { const d = r - nose + 3.4; if (d < nearest) { nearest = d; obs = o; obsLat = -ox * sh + oz * ch; } }
          if (o.isPlayer && o.speed > 1.2 && !conn) { /* a moving player is also followed by the ordinary rule below */ } else continue;
        }
        if (o === car.avoidObs) continue;
        const dx = px(o) - curX, dz = pz(o) - curZ;
        const ahead = dx * ch + dz * sh;
        if (ahead < 0.5 || ahead > range) continue;
        if (Math.abs((o.isPlayer ? (o.y || 0) : o.mesh.position.y) - car.mesh.position.y) > 3.5) continue;   // a different level (bridge / tunnel)
        const lat = -dx * sh + dz * ch, al = Math.abs(lat);
        const rel = o.hdg === undefined ? 1 : Math.cos(o.hdg - heading);
        let hit;
        const oLen = o.isPlayer ? (o.len || 3.6) : o.len, oWid = o.isPlayer ? (o.wid || 1.9) : o.wid;
        const latThr = (car.wid + oWid) / 2 + 0.15;
        if (rel > 0.5) hit = al < latThr;
        else if (rel < -0.3) hit = al < 1.4;
        else hit = ahead < 5.5 + (car.len - 3.4) * 0.4 && al < 1.7;
        if (!hit) continue;
        if (car.lc && ahead < (car.len + oLen) / 2 + 0.5 && al > 1.0) continue;                 // alongside in the middle of a change of lane: that gap was checked
        const d = Math.hypot(dx, dz) - (car.len + oLen) / 2 + 3.5;   // bumper-to-bumper distance, expressed like the old centre-to-centre one
        if (d < nearest) { nearest = d; obs = o; obsLat = lat; }
      }
      car.blockedBy = obs && !obs.isPlayer ? obs : (obs ? playerObs : null);
      if (hw) { const cap = highway(car, nbC, obs, nearest, ch, sh, curX, curZ, dt, now); if (cap < desiredSpeed) { desiredSpeed = cap; cause = 'lane'; if (cap < 0.6 && !car.why) car.why = 'merge'; } } else car.mustGo = false;
      if (obs) {
        const cap = Math.sqrt(car.veh.brake * 1.1 * Math.max(0, nearest - 5.0));
        if (cap < desiredSpeed) { desiredSpeed = cap; cause = 'car'; if (cap < 0.6 && !car.why) car.why = 'ahead'; }
      }

      car.cause = cause;
      // Going round something that is parked in the way (the player, or a crashed car).
      if (car.avoidObs) {
        const o = car.avoidObs;
        const dx = px(o) - curX, dz = pz(o) - curZ;
        const ahead = dx * ch + dz * sh;
        if ((!o.isPlayer && !o.active) || ahead < -(car.len + (o.len || 3.6)) / 2 - 1 || o.speed > 2.0 || isMain(car.edge)) { car.avoidObs = null; car.avoidOff = 0; }
        else desiredSpeed = Math.min(desiredSpeed, Math.abs(car.lat - laneLat(car) - car.avoidOff) > 0.7 ? 1.6 : 3.2);
      } else if (obs && nearest < 12 && car.speed < 1.5 && car.waitT > 1.5 && distToNode > 18 && !hw && !conn &&
                 !(distToNode < 130 && (sig || (car.edge && stopSet.has(stopKey(car.to, car.edge.id))))) &&          // a queue at a signal or stop sign: wait in line, never pull out and pass
                 !(car.edge && car.edge.type !== 'highway' && car.lanes <= 1 && distToNode < 130 && isJunction) &&
                 (obs.isPlayer ? obs.speed < 0.6 && !obs.walker : (obs.crashTimer > 0 && obs.speed < 0.6)) && !car.why.match(/sig|stop|box/)) {
        const lane0 = laneLat(car), halfW = car.width / 2 - 0.9;
        const yaw0 = (obs.hdg ?? heading) - heading, oHalf = Math.abs(Math.sin(yaw0)) * (obs.len || 3.6) / 2 + Math.abs(Math.cos(yaw0)) * (obs.wid || 1.9) / 2;      // how wide it is, seen from here
        let need = Math.max(0.8, car.wid / 2 + oHalf + 0.55 - Math.abs(obsLat));
        if (obs.parkedCar) {            // a shoved parked car can lie across the lane: pass it by its real half width on that side, plus the car's own half width and a gap
          const yy = obs.knock.yaw, ox = Math.sin(yy), oz = Math.cos(yy), dot = Math.abs(ox * ch + oz * sh), crs = Math.abs(ox * sh - oz * ch);
          need = Math.max(0.8, car.wid / 2 + crs * obs.len / 2 + dot * obs.wid / 2 + 0.5 - Math.abs(obsLat));
        }
        const dirs = obsLat >= 0 ? [-1, 1] : [1, -1];
        for (const dir of dirs) {
          const off = dir * need, tLat = lane0 + off;
          if (tLat > halfW || tLat < -halfW) continue;
          if (!car.oneWay && tLat < 0.2) {
            // the oncoming side must be empty
            let bad = false;
            for (const o of nb) {
              if (o === car) continue;
              const dx = px(o) - curX, dz = pz(o) - curZ, ahead = dx * ch + dz * sh, lat = -dx * sh + dz * ch;
              if (ahead > -6 && ahead < 40 && Math.abs(lat - off) < 2.6 && Math.cos((o.hdg ?? heading) - heading) < 0) { bad = true; break; }
            }
            if (bad) continue;
          }
          let side = false;
          for (const o of nbC) {
            if (o === car || o === obs) continue;
            const dx = px(o) - curX, dz = pz(o) - curZ, ahead = dx * ch + dz * sh, lat = -dx * sh + dz * ch;
            if (ahead > -5 && ahead < 10 && Math.abs(lat - off) < 2.3) { side = true; break; }
          }
          if (side) continue;
          car.avoidObs = obs; car.avoidOff = off;
          break;
        }
      }

      // Stuck-breaker: a queue that is not waiting on a signal and isn't moving is a deadlock;
      // after a while the cars involved briefly slip through each other.
      car.waitT = car.speed < 0.3 ? car.waitT + dt : 0;
      if (car.honkCool > 0) car.honkCool -= dt;
      if (car.blockedBy === playerObs && car.waitT > 2 && !(car.honkCool > 0) && !car.knock) { events.push({ t: 'honk', x: car.mesh.position.x, z: car.mesh.position.z, type: car.type, seed: car.seed }); car.honkCool = 4.5 + Math.random() * 5; }
      if (car.ghost > 0) car.ghost -= dt;
      if (car.speed < 0.3 && (car.why === 'ahead' || car.why === 'box') && !waitingLegit(car)) {
        car.blockedT += dt;
        if (car.blockedT > 10 && lastPlayer && car.blockedBy !== playerObs) { car.blockedT = 0; car.blockedBy = null; respawnAway(car, lastPlayer); return; }
      } else car.blockedT = 0;

      // Rammed by the player, or touching it: stop where it is, hazards flashing.
      const emergency = obs && car.speed > desiredSpeed + 0.5;
      if (conn && obs && !obs.isPlayer && car.waitT > 2.8 && !(car.skipT > now)) { car.skip = obs; car.skipT = now + 4000; }          // still stuck in the middle of a junction: edge past
      if (car.crashTimer > 0) {
        car.crashTimer -= dt;
        desiredSpeed = 0; car.why = 'crash';
        car.speed = Math.max(0, car.speed - 20 * dt);
      } else if (emergency) {
        car.speed = Math.max(desiredSpeed, car.speed - car.veh.brake * dt);
      } else {
        // ease toward the wanted speed, but never faster than this vehicle can accelerate or brake
        const dv = (desiredSpeed - car.speed) * Math.min(1, dt * 2.2);
        car.speed += Math.max(-car.veh.brake * wxBrake() * dt, Math.min(car.veh.accel * wxBrake() * dt, dv));
      }
      if (car.speed < 0.05) car.speed = 0;
      car.braking = car.crashTimer > 0 || car.speed - desiredSpeed > 0.4 || car.speed < 0.2;

      let carry = null;
      if (car.conn) {
        car.conn.cs += car.speed * dt;
        if (car.conn.cs >= car.conn.length) carry = car.conn.cs - car.conn.length;
      } else {
        car.s += car.speed * dt;
        if (isJunction && car.nextEdge && car.s >= len - clr - turnRoom(car) && car.s < len + 5) { const kd = turnKind(car); tryStartConn(car, clr); if (car.conn) car.conn.kind = kd; }
        if (!car.conn && car.s >= len) carry = car.s - len;
      }
      if (carry !== null) {
        const c = car.conn;
        let next = c ? c.next : (car.nextEdge || pickNextEdge(car.to, car.from, car));
        if (!c && next && isMain(car.edge)) {                    // at a gore: only from the deceleration lane, and that lane goes nowhere else
          const go = mainNext(car.to), lk = (edgesByNode[car.to] || []).find(e => e.link && !e.entry);
          if (next.link && (car.laneIndex !== AUX || Math.abs(car.lat - AUX_LAT) > 1.3) && go) { next = go; car._exT = undefined; if (car.laneIndex === AUX) { car.laneIndex = 2; car.lc = { from: car.lat, to: LANES[2], t: 0, T: 2.6 }; car.sig = -1; } }                                                         // did not make it over in time: carry on to the next exit
          else if (lk && !next.link && car.laneIndex === AUX && Math.abs(car.lat - AUX_LAT) < 1.3 && auxLeft(go || car.edge, 0) < 30) { next = lk; car._exT = undefined; }
        }
        if (c && c.rejoin) { car.s = Math.min(car.path.length - 0.5, c.endS + carry); car.laneIndex = c.laneB; car.lat = c.latB; car.conn = null; }
        else if (!next) {
          const justDriven = (edgesByNode[car.to] || []).find(e => otherEnd(e, car.to) === car.from);
          if (!justDriven || !justDriven.oneWay) {
            const tmp = car.from; car.from = car.to; car.to = tmp;
          }
        } else {
          car.from = car.to;
          car.to = otherEnd(next, car.from);
          const came = car.edge; car.prevType = came && came.type; car.prevLanes = car.lanes; car.edge = next;
          car.stopCleared = false; car.stopArr = null; car.dwell = 0; car.dwellNeeded = 1.0 + Math.random() * 1.2;
          car.targetSpeed = (next.speedLimit ? next.speedLimit / KMH_PER_U * (next.type === 'highway' ? 0.82 : 1) : (typeSpeed[next.type] || 8)) * car.veh.speedMul * (next.type === 'highway' ? (car.pace || 1) : 1) * (car.siren ? 1.3 : 1) * (entryRamps.has(next.id) ? 1.35 : 1);
          car.width = next.width || 9;
          car.lanes = Math.max(1, next.lanes || 1);
          car.oneWay = !!next.oneWay;
          car.avoidObs = null; car.avoidOff = 0;
          if (came.link && isMain(next)) { car.laneIndex = AUX; car.lat = AUX_LAT; car.prevType = 'highway'; car.homeLane = 1 + (car.laneBias > 0.5 ? 1 : 0); car.laneT = now + 600; car.passOff = 0; car.lc = null; }
          else if (next.link) { car.laneIndex = 0; car.lat = isMain(came) ? car.lat - AUX_LAT : 0; car.lc = null; car.sig = 0; }
        }
        if (!(c && c.rejoin)) car.path = pathFor(car.edge, car.from, car.to);
        if (c && c.rejoin) { /* already in place */ }
        else if (c) {
          car.s = c.endS + carry; car.nextEdge = c.nn; car.laneIndex = c.laneB; car.lat = c.latB; car.conn = null;
        } else {
          car.s = Math.min(carry, car.path.length * 0.5);
          car.nextEdge = pickNextEdge(car.to, car.from, car);
          if (!car.lc) car.laneIndex = chooseLaneIndex(car);
        }
      }

      // Slide toward the wanted lane (plus any detour round an obstacle).
      const wantLat = laneLat(car) + car.avoidOff;
      let pos, x, z;
      if (car.conn) {
        pos = connSample(car.conn); x = pos.x; z = pos.z; car.latVel = 0;
      } else {
        // eased lateral motion: velocity chases the wanted lane and is itself low-pass filtered,
        // so lane changes start and finish gently (no instantaneous sideways kick)
        const maxV = car.avoidObs ? 3.0 : 2.2;
        const vWant = Math.max(-maxV, Math.min(maxV, (wantLat - car.lat) * 1.8));
        if (car.lc && isMain(car.edge)) {                      // a change of lane on the interstate: one smooth S from lane to lane
          const L = car.lc, was = car.lat; L.t += dt * Math.min(1, car.speed / 5); const k = Math.min(1, L.t / L.T);
          car.lat = L.from + (L.to - L.from) * k * k * k * (k * (k * 6 - 15) + 10); car.latVel = (car.lat - was) / Math.max(dt, 1e-3);
          if (k >= 1) { car.lc = null; car.sig = 0; car.sigT = 0; car.laneT = now + (hw && car.laneIndex === 2 && car._ex ? 500 : 2500); }
        } else if (car.edge.throat) { car.latVel = 0; car.lat += Math.max(-2.2 * dt, Math.min(2.2 * dt, wantLat - car.lat)); }           // these pieces funnel the lanes themselves
        else {
        car.latVel = (car.latVel || 0) + (vWant - (car.latVel || 0)) * (1 - Math.exp(-dt * 3));
        car.lat += car.latVel * dt; }
        pos = sampleAt(car.path, car.s);
        const off = offsetVec(pos.heading, car.lat);
        x = pos.x + off.x; z = pos.z + off.z;
      }
      car.hdg = pos.heading;
      // long vehicles steer with the front axle and drag the rest behind them: the back cuts the corner, the nose does not swing out into the oncoming lanes
      let bodyYaw = null;
      if (front > 0.3) {
        const wb = car.len * 0.58; let tl = car.tail;
        if (!tl || Math.hypot(tl.x - x, tl.z - z) > wb * 2) tl = car.tail = { x: x - Math.cos(pos.heading) * wb, z: z - Math.sin(pos.heading) * wb };
        const tx = x - tl.x, tz = z - tl.z, td = Math.hypot(tx, tz) || 1; tl.x = x - tx / td * wb; tl.z = z - tz / td * wb;
        bodyYaw = Math.atan2(tz, tx); x -= tx / td * front; z -= tz / td * front; car.hdg = bodyYaw;
      }
      // the height comes from the road the car is on: where roads cross above each other, the surface nearest to that height is the right one
      const planY = car.conn ? car.conn.y0 + (car.conn.y1 - car.conn.y0) * Math.min(1, car.conn.cs / car.conn.length) : roadY(car.path, car.s - front);
      car.planY = planY;
      let y = heightAt ? heightAt(x, z, planY + 0.35) : 0;
      if (Math.abs(y - planY) > 0.9 && !car.edge.drawbridge) y = planY;                 // whatever the ground says: a car stays on its own road, on every bridge and ramp
      car.mesh.position.set(x, y, z);
      // level of detail by distance to the player: full model close up, one box beyond ~130 u, nothing past ~430 u
      if (lastPlayer) {
        const ddx = x - lastPlayer.x, ddz = z - lastPlayer.z, d2 = ddx * ddx + ddz * ddz;
        const far = d2 > (car.far ? 115 * 115 : 135 * 135);
        const uu = car.mesh.userData;
        if (far !== car.far || car._lodInit !== true) { car.far = far; car._lodInit = true; uu.full.visible = !far; uu.lite.visible = far; }
        if (far) { const vis = d2 < 430 * 430; if (uu.lite.visible !== vis) uu.lite.visible = vis; }
      }

      // Body yaw follows the path heading, plus the yaw of a lane change, smoothed.
      const ds = car.speed * dt;
      let target = pos.heading;
      if (!car.conn) target += Math.max(-0.5, Math.min(0.5, Math.atan2(car.latVel || 0, Math.max(car.speed, 0.8))));
      if (car.visualHeading === undefined) car.visualHeading = target;
      if (bodyYaw !== null) car.visualHeading = bodyYaw; else car.visualHeading += normalizeAngle(target - car.visualHeading) * (1 - Math.exp(-dt * 10));
      const mh = Math.atan2(Math.cos(car.visualHeading), Math.sin(car.visualHeading));
      car.mesh.rotation.y = mh;

      if (heightAt && !car.far) {
        const fx = Math.sin(mh), fz = Math.cos(mh);
        const frontY = heightAt(x + fx * 1.7, z + fz * 1.7, y + 0.3), rearY = heightAt(x - fx * 1.7, z - fz * 1.7, y + 0.3);
        car.mesh.rotation.x = Math.atan2(rearY - frontY, 3.4);
      }

      if (car.wheels && !car.far) {
        const wheelSpin = (car.speed * dt) / (car.mesh.userData.wheelR || 0.4);
        car.wheels.forEach(w => { w.rotation.x += wheelSpin; });
      }

      const u = car.mesh.userData;
      u.tailMat.emissiveIntensity = car.braking ? 2.6 : 1.0;
      setGlow(u.tailPool, car.braking ? 0.3 : 0.08);
      u.tailHalos.forEach(h => { h.material.opacity = car.braking ? 0.75 : 0.22; h.visible = true; });
      setGlow(u.headPool, 0.4);
      setBlink(u, car.crashTimer > 0 ? 2 : car.sig || car.turnSig || 0, now);
      if (u.svc && !car.far) u.svc.flash(!!car.siren || (car.svc === 'plow' && car.plowing), now / 1000);

      syncColliders(car, x, z, mh);
    });

    // Hard backstop against overlapping AI vehicles (skipped for cars in deadlock-breaker mode
    // and for knocked ones, which the physics above already handles).
    for (let i = 0; i < act.length; i++) {
      const nbA = act[i]._nb || [];
      for (let jj = 0; jj < nbA.length; jj++) {
        const A = act[i], B = nbA[jj];
        if (B._ai <= i) continue;
        // one inside the other (two cars put down on the same spot): the second one starts again somewhere else
        if (!A.knock && !B.knock && !A.rival && !B.rival && B.mesh.position.x < 9e4 && lastPlayer && Math.abs(A.mesh.position.x - B.mesh.position.x) < 1.6 && Math.abs(A.mesh.position.z - B.mesh.position.z) < 1.6 && Math.abs(A.mesh.position.y - B.mesh.position.y) < 2 && Math.hypot(B.mesh.position.x - lastPlayer.x, B.mesh.position.z - lastPlayer.z) > 60) { respawnAway(B, lastPlayer); continue; }
        if (A.ghost > 0 || B.ghost > 0 || (A.skip === B && A.skipT > now) || (B.skip === A && B.skipT > now)) continue;
        const reach = (A.len + B.len) / 2 + 1;
        if (Math.abs(A.mesh.position.y - B.mesh.position.y) > 3.5) continue;
        if (Math.abs(A.mesh.position.x - B.mesh.position.x) > reach || Math.abs(A.mesh.position.z - B.mesh.position.z) > reach) continue;
        let done = false;
        for (const ca of A.colliders) {
          for (const cb of B.colliders) {
            const dx = cb.x - ca.x, dz = cb.z - ca.z, d = Math.hypot(dx, dz), minD = ca.radius + cb.radius;
            if (d > 0.0001 && d < minD) {
              const nx = dx / d, nz = dz / d, ov = (minD - d) / 2;
              const wa = A.knock ? 0 : B.mass / (A.mass + B.mass), wb = B.knock ? 0 : A.mass / (A.mass + B.mass);
              const tot = (wa + wb) || 1;
              const mvA = ov * 2 * wa / tot, mvB = ov * 2 * wb / tot;
              A.mesh.position.x -= nx * mvA; A.mesh.position.z -= nz * mvA;
              B.mesh.position.x += nx * mvB; B.mesh.position.z += nz * mvB;
              if (A.knock) { A.knock.x = A.mesh.position.x; A.knock.z = A.mesh.position.z; }
              if (B.knock) { B.knock.x = B.mesh.position.x; B.knock.z = B.mesh.position.z; }
              for (const [X, Y] of [[A, B], [B, A]]) if (X.rival && !X.knock && !Y.rival && !Y.knock && X.rival.v > 4) {      // a rival ploughing into traffic knocks the car away
                const dvx = Math.cos(X.hdg) * X.rival.v * 0.8, dvz = Math.sin(X.hdg) * X.rival.v * 0.8;
                Y.applyImpact(dvx, dvz, (Math.random() - 0.5) * 3, X.rival.v * 0.8, Math.random() < 0.5 ? 1 : -1); X.rival.v *= 0.55;
              }
              // whoever has the other one in front of him slows down; the one in front just drives on (both braking kept two touching cars locked together for good)
              const fa = nx * Math.cos(A.hdg || 0) + nz * Math.sin(A.hdg || 0) > 0.45, fb = -nx * Math.cos(B.hdg || 0) - nz * Math.sin(B.hdg || 0) > 0.45;
              if (fa && !(fb && A._ai < B._ai)) A.speed *= 0.5; else if (fb) B.speed *= 0.5;
              syncColliders(A, A.mesh.position.x, A.mesh.position.z, A.mesh.rotation.y);
              syncColliders(B, B.mesh.position.x, B.mesh.position.z, B.mesh.rotation.y);
              done = true; break;
            }
          }
          if (done) break;
        }
      }
    }
  }

  // Density control: the pool is built once; this shows the first `n` cars and hides the
  // rest (hidden cars don't move, collide or light the road). Newly shown cars appear at
  // a random spot well away from the player.
  function setCount(n) {
    n = Math.max(0, Math.min(maxCount, Math.round(n)));
    const pool = cars.filter(c => !c.line && !c.svc);
    // the pool is built on demand (a phone that never raises the slider never pays for the cars)
    while (pool.length < n && drivable.length) {
      const edge = edgeFor(TYPE_CYCLE[cars.length % TYPE_CYCLE.length]);
      const car = spawnOn(edge, edge.oneWay ? false : Math.random() < 0.5);
      car.active = false; car.mesh.visible = false; car.colliders.forEach(c => { c.blocksCar = false; c.x = 1e6; c.z = 1e6; });
      car.colliders.forEach(c => { colliderList.push(c); if (sink) sink.push(c); });
      pool.push(car);
    }
    pool.forEach((car, i) => {
      const want = i < n;
      if (want === car.active) return;
      car.active = want;
      car.mesh.visible = want;
      car.colliders.forEach(c => { c.blocksCar = want; });
      if (!want) { car.colliders.forEach(c => { c.x = 1e6; c.z = 1e6; }); return; }
      for (let tries = 0; tries < 30; tries++) {
        const edge = edgeFor(car.type);
        place(car, edge, edge.oneWay ? false : Math.random() < 0.5);
        const pos = sampleAt(car.path, car.s);
        const px = lastPlayer ? lastPlayer.x : 1e6, pz = lastPlayer ? lastPlayer.z : 1e6;
        if (Math.hypot(pos.x - px, pos.z - pz) > 70 && !inClear(pos.x, pos.z)) break;
      }
    });
  }
  const colliderList = cars.flatMap(c => c.colliders).concat(stationColliders); let sink = null;
  const activeCount = () => cars.filter(c => c.active && !c.line && !c.svc).length;
  cars.forEach((c, i) => { if (i >= count && !c.line && !c.svc) { c.active = false; c.mesh.visible = false; c.colliders.forEach(k => { k.blocksCar = false; k.x = 1e6; k.z = 1e6; }); } });

  // Races: empty the area around (x,z) and keep it empty until released (null).
  function setClearZone(z) {
    clearZone = z;
    if (z && lastPlayer) cars.forEach(c => { if (c.active && inClear(c.mesh.position.x, c.mesh.position.z)) respawnAway(c, lastPlayer); });
  }
  // A car leaving a shop car park joins the street: a new sedan in the visitor's colour is set on the nearest road, turning right out of the
  // alley (lots.js hands it over at the alley mouth). Capped, so a long session doesn't pile up extra cars.
  const adopted = [];
  function adopt(x, z, fx, fz, color) {
    if (adopted.length >= 10) return false;
    let best = null, bd = 1e9;
    for (const e of drivable) {
      if (e.structure === 'bridge' || e.type === 'highway') continue;
      const a = nodes[e.from], b = nodes[e.to]; if (!a || !b) continue;
      const dx = b.x - a.x, dz = b.z - a.z, l2 = dx * dx + dz * dz || 1;
      const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / l2));
      const d = Math.hypot(a.x + dx * t - x, a.z + dz * t - z);
      if (d < bd) { bd = d; best = { e, a, dx, dz, t, l: Math.sqrt(l2) }; }
    }
    if (!best || bd > 30) return false;
    const rx = fz, rz = -fx;                                        // right of the heading (forward = (fx, fz))
    const along = (best.dx * rx + best.dz * rz) > 0;               // edge direction a->b points to the right of the exit heading
    const reversed = best.e.oneWay ? false : !along;
    const car = spawnOn(best.e, reversed, { type: 'sedan', color });
    const dist0 = reversed ? (1 - best.t) * best.l : best.t * best.l;
    car.s = Math.min(Math.max(0, dist0), Math.max(0, car.path.length - 2));
    adopted.push(car);
    return true;
  }
  // A car park wants to merge a car into the traffic without a jump: reserve a hidden traffic car on `edge`, heading along `D`, in the kerb lane, at
  // the point nearest (x, z). Returns where that car will be ({x, z, hx, hz}); the lot car drives there along a curve and calls release(), which
  // shows the traffic car in exactly that spot and speed.
  function reserveLane(edge, D, x, z, color) {
    const a = nodes[edge.from], b = nodes[edge.to]; if (!a || !b) return null;
    const dx = b.x - a.x, dz = b.z - a.z, l = Math.hypot(dx, dz) || 1, ux = dx / l, uz = dz / l;
    const reversed = (ux * D.x + uz * D.z) < 0; if (reversed && edge.oneWay) return null;
    let car;
    if (adopted.length >= 10) { car = adopted.shift(); place(car, edge, reversed); }       // at the cap, the oldest visitor is recycled
    else car = spawnOn(edge, reversed, { type: 'sedan', color });
    const tp = Math.max(0, Math.min(l, (x - a.x) * ux + (z - a.z) * uz));
    car.s = Math.min(Math.max(0, reversed ? l - tp : tp), Math.max(0, car.path.length - 2));
    car.laneIndex = Math.max(0, (car.lanes || 1) - 1); car.homeLane = car.laneIndex; car.lat = laneLat(car);
    car.active = false; car.mesh.visible = false; car.colliders.forEach(k => { k.blocksCar = false; k.x = 1e6; k.z = 1e6; });
    adopted.push(car);
    const p = sampleAt(car.path, car.s), o = offsetVec(p.heading, car.lat);
    return { car, x: p.x + o.x, z: p.z + o.z, hx: Math.cos(p.heading), hz: Math.sin(p.heading) };
  }
  function release(car, speed = 4) {
    car.active = true; car.mesh.visible = true; car.speed = speed; car.colliders.forEach(k => { k.blocksCar = true; });
  }
  return { pathsConflict, setGrip(g) { gripNow = g; }, reserveLane, release, adopt, update, walkerHit, events, setClearZone, addRival, clearRivals, rivalPool, colliders: colliderList, cars, svcCars, setPlows, setCount, activeCount, maxCount, setSink(arr) { sink = arr; }, extraObs };
}
