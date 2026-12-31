// Road-side signs generated from the road data: STOP signs on every approach that must stop
// (see junctionRules.js) and speed-limit signs along each road.
import * as THREE from 'three';
import { collapse } from '../collapse.js';
import { pointInPolygon } from '../collision.js';
import { snowCap } from '../surfaceShaders.js';
import { buildEdgesByNode, intersectionClearance, rightHalf } from '../roadMath.js';
import { isMain } from '../hwLanes.js';
import { lotGeometry } from '../lotGeo.js';
import { computeStopApproaches, speedLimitFor } from '../junctionRules.js';
import { makeRoadClearance } from '../roadClearance.js';

const postMat = new THREE.MeshStandardMaterial({ color: 0x8a9099, roughness: 0.6, metalness: 0.5 });

function labelTexture(draw, w = 128, h = 128) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c);
  t.anisotropy = 4;
  return t;
}

let _stopTex = null;
function stopSignMesh() {
  const g = new THREE.Group();
  const post = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 2.3, 6), postMat);
  post.position.y = 1.15; post.castShadow = true;
  // octagon painted on a canvas whose corners sit exactly on the CircleGeometry's 8 vertices
  _stopTex ||= labelTexture((c, w, h) => {
    const oct = r => {
      c.beginPath();
      for (let i = 0; i < 8; i++) {
        const a = Math.PI / 8 + i * Math.PI / 4;
        const x = w / 2 + Math.cos(a) * r, y = h / 2 - Math.sin(a) * r;
        i ? c.lineTo(x, y) : c.moveTo(x, y);
      }
      c.closePath();
    };
    c.fillStyle = '#c8102e'; oct(w / 2); c.fill();
    c.strokeStyle = '#fff'; c.lineWidth = 8; oct(w / 2 - 9); c.stroke();
    c.fillStyle = '#fff'; c.font = 'bold 74px sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText('STOP', w / 2, h / 2 + 2);
  }, 256, 256);
  // thetaStart = PI/8 puts a flat edge on top, so the sign stands upright
  const geo = new THREE.CircleGeometry(0.37, 8, Math.PI / 8);
  const frontMat = new THREE.MeshStandardMaterial({ map: _stopTex, emissive: 0x330000, emissiveMap: _stopTex, roughness: 0.5 });
  frontMat.userData.snow = { plaster: true };
  const front = new THREE.Mesh(geo, frontMat);
  const back = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x999999, side: THREE.BackSide }));
  front.position.set(0, 1.95, 0.07); back.position.copy(front.position);
  front.castShadow = true;
  g.add(post, front, back);
  snowCap(g, 0.3, 0.07, 0.12, 0, 2.3, 0.07);
  return g;
}

const _limitTex = {};
function speedSignMesh(limit) {
  const g = new THREE.Group();
  const post = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 2.3, 6), postMat);
  post.position.y = 1.15; post.castShadow = true;
  _limitTex[limit] ||= labelTexture((c, w, h) => {
    c.fillStyle = '#f4f4f0'; c.fillRect(0, 0, w, h);
    c.strokeStyle = '#111'; c.lineWidth = 6; c.strokeRect(5, 5, w - 10, h - 10);
    c.fillStyle = '#111'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.font = 'bold 17px sans-serif'; c.fillText('SPEED', w / 2, 24); c.fillText('LIMIT', w / 2, 42);
    c.font = 'bold 56px sans-serif'; c.fillText(String(limit), w / 2, 90);
  });
  const mat = new THREE.MeshStandardMaterial({ map: _limitTex[limit], emissive: 0x222222, emissiveMap: _limitTex[limit], roughness: 0.5 });
  mat.userData.snow = { plaster: true };
  const backMat = new THREE.MeshStandardMaterial({ color: 0x9a9da0, roughness: 0.6, metalness: 0.3 });      // the back of a road sign is bare metal
  const board = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.78, 0.04), [backMat, backMat, backMat, backMat, mat, backMat]);
  board.position.set(0, 1.95, 0.04); board.castShadow = true;
  g.add(post, board);
  snowCap(g, 0.6, 0.07, 0.08, 0, 2.34, 0.04);
  return g;
}

// `dir` = unit direction of travel the sign is read from; the face must look back at the
// oncoming driver, i.e. along -dir. A prop with rotation.y = t faces (sin t, cos t).
function place(mesh, x, y, z, dir) {
  mesh.position.set(x, y, z);
  mesh.rotation.y = Math.atan2(-dir.x, -dir.z);
  return mesh;
}


// ---- US-style overhead exit signs over the highway --------------------------------------
// Green panels with white lettering on a gantry that spans the carriageway, placed before each
// exit ramp (an edge with `exit: { no, label }`): two advance signs and one at the gore point.
const _gantryTex = {};
function gantryTexture(exitNo, label, dist, rightExit) {
  const key = [exitNo, label, dist, rightExit].join('|');
  if (_gantryTex[key]) return _gantryTex[key];
  const t = labelTexture((c, w, h) => {
    c.fillStyle = '#0b6b3a'; c.fillRect(0, 0, w, h);
    c.strokeStyle = '#fff'; c.lineWidth = 8; c.strokeRect(10, 10, w - 20, h - 20);
    // yellow exit-number tab
    c.fillStyle = '#f2c500'; c.fillRect(24, 24, 150, 48);
    c.fillStyle = '#111'; c.font = 'bold 34px Arial, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText('EXIT ' + exitNo, 99, 49);
    c.fillStyle = '#fff'; c.textAlign = 'left';
    if (dist) { c.font = 'bold 34px Arial, sans-serif'; c.fillText(dist, 192, 49); }
    c.font = 'bold 62px Arial, sans-serif'; c.fillText(label, 30, 140);
    // arrow
    c.save(); c.translate(w - 80, 130); if (!rightExit) c.scale(-1, 1);
    c.fillStyle = '#fff'; c.beginPath();            // up-right diagonal arrow
    c.moveTo(-34, 34); c.lineTo(-34, 20); c.lineTo(8, -22); c.lineTo(-10, -22); c.lineTo(-10, -36); c.lineTo(36, -36); c.lineTo(36, 10); c.lineTo(22, 10); c.lineTo(22, -8); c.lineTo(-20, 34); c.closePath();
    c.fill(); c.restore();
  }, 512, 200);
  _gantryTex[key] = t;
  return t;
}
const gantryMat = new THREE.MeshStandardMaterial({ color: 0x8d949c, roughness: 0.5, metalness: 0.6 });
// the lamps that light each sign panel from above: a short arm leaning out over the panel and a lamp head, glowing at night (main.js sets the intensity)
export const signLampMat = new THREE.MeshStandardMaterial({ color: 0xfff4d6, emissive: 0xffe2a0, emissiveIntensity: 0.1, roughness: 0.4 });
const lampArmGeo = new THREE.BoxGeometry(0.12, 0.12, 1.1), lampHeadGeo = new THREE.BoxGeometry(0.5, 0.18, 0.4);
function addPanelLamps(mesh, px) {
  [-2.4, 0, 2.4].forEach(dx => {
    const arm = new THREE.Mesh(lampArmGeo, gantryMat); arm.position.set(px + dx, 8.15, 0.9); mesh.add(arm);
    const head = new THREE.Mesh(lampHeadGeo, signLampMat); head.position.set(px + dx, 8.0, 1.4); head.rotation.x = 0.5; mesh.add(head);
  });
}
function nextTexture(list) {
  const key = 'next|' + list.map(x => x.no + x.label + x.dist).join('|');
  if (_gantryTex[key]) return _gantryTex[key];
  const t = labelTexture((c, w, h) => {
    c.fillStyle = '#0b6b3a'; c.fillRect(0, 0, w, h);
    c.strokeStyle = '#fff'; c.lineWidth = 8; c.strokeRect(10, 10, w - 20, h - 20);
    c.fillStyle = '#fff'; c.font = 'bold 28px Arial, sans-serif'; c.textAlign = 'left'; c.textBaseline = 'middle';
    c.fillText('NEXT EXITS', 30, 40);
    list.slice(0, 2).forEach((x, i) => {
      const y = 92 + i * 54;
      c.fillStyle = '#f2c500'; c.fillRect(26, y - 21, 112, 42);
      c.fillStyle = '#111'; c.font = 'bold 28px Arial, sans-serif'; c.fillText('EXIT ' + x.no, 34, y + 1);
      c.fillStyle = '#fff'; c.font = 'bold 34px Arial, sans-serif'; c.fillText(x.label, 150, y + 1);
      c.font = 'bold 24px Arial, sans-serif'; c.textAlign = 'right'; c.fillText(x.dist, w - 30, y + 1); c.textAlign = 'left';
    });
  }, 512, 200);
  _gantryTex[key] = t;
  return t;
}
// a destination board for the road out of town: the place in big letters, the road and the distance underneath
function destTexture(d) {
  const key = 'dest|' + d.title + '|' + d.sub + '|' + (d.shield || '');
  if (_gantryTex[key]) return _gantryTex[key];
  const t = labelTexture((c, w, h) => {
    c.fillStyle = '#0b6b3a'; c.fillRect(0, 0, w, h);
    c.strokeStyle = '#fff'; c.lineWidth = 8; c.strokeRect(10, 10, w - 20, h - 20);
    c.textBaseline = 'middle'; c.textAlign = 'left';
    if (d.shield) {                                   // the interstate shield: blue with a red crown
      c.fillStyle = '#1f4fa8'; c.fillRect(28, 30, 86, 64); c.fillStyle = '#c8102e'; c.fillRect(28, 30, 86, 20);
      c.strokeStyle = '#fff'; c.lineWidth = 4; c.strokeRect(28, 30, 86, 64);
      c.fillStyle = '#fff'; c.font = 'bold 36px Arial, sans-serif'; c.textAlign = 'center'; c.fillText(d.shield, 71, 74); c.textAlign = 'left';
    }
    c.fillStyle = '#fff';
    let size = 60; c.font = 'bold ' + size + 'px Arial, sans-serif';
    const room = w - (d.shield ? 160 : 60), mw = c.measureText(d.title).width;
    if (mw > room) { size = Math.floor(size * room / mw); c.font = 'bold ' + size + 'px Arial, sans-serif'; }
    c.fillText(d.title, d.shield ? 134 : 30, 64);
    c.font = 'bold 30px Arial, sans-serif'; c.fillText(d.sub, 30, 146);
    c.textAlign = 'right'; c.font = 'bold 54px Arial, sans-serif'; c.fillText('\u2191', w - 30, 140);
  }, 512, 200);
  _gantryTex[key] = t;
  return t;
}
function panelMesh(tex, px) {
  const pw = 7.6, ph = 3.0;
  const panel = new THREE.Mesh(new THREE.BoxGeometry(pw, ph, 0.12), [
    gantryMat, gantryMat, gantryMat, gantryMat,
    new THREE.MeshStandardMaterial({ map: tex, emissive: 0xffffff, emissiveMap: tex, emissiveIntensity: 0.22, roughness: 0.45 }),
    new THREE.MeshStandardMaterial({ color: 0x6f767e, roughness: 0.6, metalness: 0.4 })
  ]);
  panel.position.set(px, 6.3, 0.4); panel.castShadow = true;
  panel.userData.lampX = px;
  return panel;
}
// Every overhead sign is planned in chicago/hwSigns.js (where, what it says, on its own gantry or on a bridge); here it is built.
function panelTexture(p) {
  return p.kind === 'exit' ? gantryTexture(p.no, p.label, p.dist, true) : p.kind === 'next' ? nextTexture(p.list) : destTexture(p);
}
function addGantries(city, heightAt, group, instances, distToRoad) {
  (city.hwSigns || []).forEach(h => {
    const right = { x: -h.d.z, z: h.d.x }, at = l => [h.x + right.x * l, h.z + right.z * l], face = Math.atan2(-h.d.x, -h.d.z);
    // panels from the right-hand side inwards: an exit's panel hangs over the lane it is about. (The mesh faces the driver, so its +x is the driver's right.)
    const slots = h.panels.map((p, k) => h.right - 1.6 - 3.8 - k * 8.1);
    if (h.panels.length === 1 && h.panels[0].kind !== 'exit') slots[0] = -0.2;
    const mesh = new THREE.Group();
    if (h.bridge) {                                  // bolted to the side of the bridge that faces the traffic
      const b = h.bridge, off = b.half + 0.75, L = Math.abs(b.nx * h.d.x + b.nz * h.d.z) || 1;
      h.panels.forEach((p, k) => {
        const pn = panelMesh(panelTexture(p), slots[k]); pn.position.y = b.y + 0.55; pn.position.z = 0; mesh.add(pn);
        [-2.6, 2.6].forEach(dx => [-0.9, 0.9].forEach(dy => { const arm = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.16, 0.6), gantryMat); arm.position.set(slots[k] + dx, b.y + 0.35 + dy * 0.5, -0.35); mesh.add(arm); }));
        [-2.4, 0, 2.4].forEach(dx => { const head = new THREE.Mesh(lampHeadGeo, signLampMat); head.position.set(slots[k] + dx, b.y + 2.35, 0.9); head.rotation.x = 0.5; mesh.add(head); const arm = new THREE.Mesh(lampArmGeo, gantryMat); arm.position.set(slots[k] + dx, b.y + 2.45, 0.4); mesh.add(arm); });
      });
      // stand it against the face of the bridge: along the bridge's own direction, on the upstream side
      const t = 0.55 / L; mesh.position.set(h.x - h.d.x * t, 0, h.z - h.d.z * t); mesh.rotation.y = Math.atan2(-b.nx, -b.nz); void off;
      group.add(mesh); return;
    }
    if ([h.left, h.right].some(l => { const [x, z] = at(l); return distToRoad(x, z) < 0.35 || (city.parcels || []).some(q => (q.type === 'building' || q.type === 'water') && pointInPolygon(x, z, q.footprint)); })) return;      // a leg must stand on free ground
    const W = (h.right - h.left) / 2, mid = (h.right + h.left) / 2;
    [h.left, h.right].forEach(x => { const post = new THREE.Mesh(new THREE.BoxGeometry(0.45, 8.6, 0.45), gantryMat); post.position.set(x, 4.3, 0); post.castShadow = true; mesh.add(post); });
    const beam = new THREE.Mesh(new THREE.BoxGeometry(W * 2 + 0.5, 0.5, 0.6), gantryMat); beam.position.set(mid, 8.3, 0); beam.castShadow = true; mesh.add(beam);
    const brace = new THREE.Mesh(new THREE.BoxGeometry(W * 2, 0.25, 0.25), gantryMat); brace.position.set(mid, 7.9, 0); mesh.add(brace);
    h.panels.forEach((p, k) => {
      mesh.add(panelMesh(panelTexture(p), slots[k])); addPanelLamps(mesh, slots[k]);
      [-3, 3].forEach(dx => { const hb = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.9, 0.2), gantryMat); hb.position.set(slots[k] + dx, 7.9, 0.2); mesh.add(hb); });
    });
    mesh.position.set(h.x, heightAt(h.x, h.z, 4), h.z); mesh.rotation.y = face;
    group.add(mesh);
    [h.left, h.right].forEach(l => { const [x, z] = at(l); instances.push({ type: 'gantry', x, z, mesh }); });
  });
}


// ---- warning / guide boards: 'FREEWAY ENDS', 'END FREEWAY', 'SIGNAL AHEAD' at the ends of the interstate, 'LANE ENDS' / 'MERGE' where an auxiliary lane closes ------------------
const _hwTex = {};
function hwBoardTex(key, w, h, draw) { return (_hwTex[key] ||= labelTexture(draw, w, h)); }
function hwBoardMat(tex) { const m = new THREE.MeshStandardMaterial({ map: tex, emissive: 0x333333, emissiveMap: tex, roughness: 0.5 }); m.userData.snow = { plaster: true }; return m; }
function plate(g, key, lines, y, bg, fg, wd = 1.9) {
  const ht = 0.3 + lines.length * 0.3, tex = hwBoardTex(key, 256, 32 + lines.length * 40, (c, w, h) => {
    c.fillStyle = bg; c.fillRect(0, 0, w, h); c.strokeStyle = fg; c.lineWidth = 5; c.strokeRect(4, 4, w - 8, h - 8);
    c.fillStyle = fg; c.textAlign = 'center'; c.textBaseline = 'middle'; c.font = 'bold 34px sans-serif'; lines.forEach((t, i) => c.fillText(t, w / 2, 16 + 36 + i * 38, w - 24));
  });
  const m = new THREE.Mesh(new THREE.BoxGeometry(wd, ht, 0.04), [backMatHw, backMatHw, backMatHw, backMatHw, hwBoardMat(tex), backMatHw]); m.position.set(0, y, 0.04); m.castShadow = true; g.add(m); return ht;
}
const backMatHw = new THREE.MeshStandardMaterial({ color: 0x9a9da0, roughness: 0.6, metalness: 0.3 });
function diamond(g, key, symbol, y) {
  const tex = hwBoardTex(key, 128, 128, (c, w, h) => { c.fillStyle = '#f7c400'; c.beginPath(); c.moveTo(w / 2, 2); c.lineTo(w - 2, h / 2); c.lineTo(w / 2, h - 2); c.lineTo(2, h / 2); c.closePath(); c.fill(); c.strokeStyle = '#111'; c.lineWidth = 4; c.stroke(); symbol(c, w, h); });
  const m = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.5, 0.04), [backMatHw, backMatHw, backMatHw, backMatHw, new THREE.MeshStandardMaterial({ map: tex, emissive: 0x333333, emissiveMap: tex, roughness: 0.5, transparent: true, alphaTest: 0.4 }), backMatHw]);
  m.position.set(0, y, 0.04); m.castShadow = true; g.add(m);
}
function hwBoard(kind, text) {
  const g = new THREE.Group(), post = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 3.4, 6), postMat); post.position.y = 1.7; post.castShadow = true; g.add(post);
  if (kind === 'lane') {      // the right-hand (auxiliary) lane ends: it bends into the one beside it
    diamond(g, 'lane', (c, w, h) => { c.strokeStyle = '#111'; c.lineWidth = 5; c.beginPath(); c.moveTo(46, 100); c.lineTo(46, 28); c.stroke(); c.beginPath(); c.moveTo(82, 100); c.lineTo(82, 72); c.lineTo(66, 48); c.lineTo(66, 28); c.stroke(); }, 2.6);
    plate(g, 'lane-p' + text, ['RIGHT LANE', 'ENDS'], 1.55, '#f7c400', '#111', 1.5); plate(g, 'lane-d' + text, [text], 0.95, '#f7c400', '#111', 1.5);
  } else if (kind === 'ends') { plate(g, 'ends' + text, ['FREEWAY', 'ENDS', text], 2.3, '#f7c400', '#111', 2.2); }
  else if (kind === 'green') { plate(g, 'green', ['END', 'FREEWAY'], 2.4, '#0b6b3a', '#fff', 2.4); }
  else if (kind === 'signal') {
    diamond(g, 'signal', (c, w, h) => { c.fillStyle = '#111'; c.fillRect(48, 28, 32, 72); [['#d02020', 44], ['#f0c020', 64], ['#20a040', 84]].forEach(([col, yy]) => { c.fillStyle = col; c.beginPath(); c.arc(64, yy, 9, 0, 7); c.fill(); }); }, 2.5);
    plate(g, 'signal-p', ['SIGNAL', 'AHEAD'], 1.5, '#f7c400', '#111', 1.5);
  }
  return g;
}

export function buildSigns(city, heightAt, mapPaths) {
  const solid = (city.parcels || []).filter(p => p.type === 'building' || p.type === 'water');
  const inSolid = (x, z) => solid.some(p => pointInPolygon(x, z, p.footprint));
  const distToRoad = makeRoadClearance(mapPaths);
  const MARGIN = 0.9;     // post centre must be at least this far off any road surface
  const group = new THREE.Group();
  const instances = [];
  const add = (mesh, x, z) => { collapse(mesh); group.add(mesh); instances.push({ type: 'signpost', x, z, mesh }); };
  const nodes = city.roadNodes;
  const byNode = buildEdgesByNode(city.roadEdges);
  const { stops } = computeStopApproaches(city);

  // --- stop signs: right of the approach lane, just before the stop line ------------
  stops.forEach(key => {
    const [nodeId, edgeId] = key.split('|');
    const e = city.roadEdges.find(x => x.id === edgeId);
    const other = nodes[e.from === nodeId ? e.to : e.from], n = nodes[nodeId];
    const len = Math.hypot(n.x - other.x, n.z - other.z);
    const d = { x: (n.x - other.x) / len, z: (n.z - other.z) / len };   // direction of travel toward the node
    const right = { x: -d.z, z: d.x };
    const back = intersectionClearance(nodeId, e, byNode) + 1.8;
    const lat = e.width / 2 + 0.9;
    // nudge along / out from the kerb until the post is clear of every road (a crossing street,
    // a slip road at an angle...) rather than standing in one
    let x = 0, z = 0, ok = false;
    for (const db of [0, 1.5, 3, -1.5, 4.5]) for (const dl of [0, 0.8, 1.6, 2.6, 4]) {
      if (ok) break;
      x = n.x - d.x * (back + db) + right.x * (lat + dl); z = n.z - d.z * (back + db) + right.z * (lat + dl);
      ok = distToRoad(x, z) >= MARGIN && !inSolid(x, z);
    }
    if (!ok) return;
    add(place(stopSignMesh(), x, heightAt(x, z), z, d), x, z);
  });

  // --- STOP signs where a shop car park lets out onto the street --------------------------
  (city.shops || []).concat((city.stations || []).filter(q => q.market)).forEach(sh => {
    if (!sh.mouth || !sh.door || !sh.bays) return;
    const g = lotGeometry(city, sh); if (!g) return;
    const { x, z, dir } = g.stopSign;
    if (distToRoad(x, z) < MARGIN || inSolid(x, z)) return;
    add(place(stopSignMesh(), x, heightAt(x, z), z, dir), x, z);
  });

  // --- speed limit signs ---------------------------------------------------------------
  const isJunction = id => (byNode[id] || []).filter(o => !o.link).length >= 3;
  const bendTrim = e => (e.type === 'highway' ? 62 : e.type === 'avenue' ? 14 : 10);
  city.roadEdges.forEach(e => {
    if (e.structure === 'bridge' || e.structure === 'tunnel' || e.link || e.throat) return;
    const a = nodes[e.from], b = nodes[e.to];
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    const u = { x: (b.x - a.x) / len, z: (b.z - a.z) / len };
    const startMargin = isJunction(e.from) ? 28 : bendTrim(e) + 8;
    const endMargin = isJunction(e.to) ? 28 : bendTrim(e) + 8;
    if (len - startMargin - endMargin < 12) return;
    const limit = speedLimitFor(e);
    const lat = (e.aux ? rightHalf(e, len / 2) : e.width / 2) + (e.type === 'highway' ? 1.6 : 1.1);
    const spacing = e.type === 'highway' ? 200 : 140;
    // forward direction (from -> to): signs sit just after the entry margin, repeated.
    const dirs = e.oneWay ? [1] : [1, -1];
    dirs.forEach(sgn => {
      const dvec = { x: u.x * sgn, z: u.z * sgn };
      const right = { x: -dvec.z, z: dvec.x };
      const entry = sgn === 1 ? startMargin : endMargin;
      const exit = sgn === 1 ? endMargin : startMargin;
      for (let s = entry; s <= len - exit; s += spacing) {
        const p = sgn === 1 ? s : len - s;
        let x = a.x + u.x * p + right.x * lat, z = a.z + u.z * p + right.z * lat;
        for (let k = 0; k < 6 && (distToRoad(x, z) < MARGIN || inSolid(x, z)); k++) { x += right.x * 0.8; z += right.z * 0.8; }
        if (distToRoad(x, z) < MARGIN || distToRoad(x, z) > 8 || inSolid(x, z)) continue;
        add(place(speedSignMesh(limit), x, heightAt(x, z), z, dvec), x, z);
      }
    });
  });

  // --- the end of the freeway, and where auxiliary lanes close ------------------------------------------------------------------
  { const upstream = e => (byNode[e.from] || []).find(o => o !== e && o.to === e.from && isMain(o));
    const lenOf = e => Math.hypot(nodes[e.to].x - nodes[e.from].x, nodes[e.to].z - nodes[e.from].z);
    const put = (e, s, mesh) => {                       // s: distance along e, negative = that far before it
      for (let k = 0; k < 12 && s < 0; k++) { e = upstream(e); if (!e) return; s += lenOf(e); }
      const A = nodes[e.from], B = nodes[e.to], L = lenOf(e), u = { x: (B.x - A.x) / L, z: (B.z - A.z) / L }, right = { x: -u.z, z: u.x }, lat = rightHalf(e, s) + 2.2;
      let x = A.x + u.x * s + right.x * lat, z = A.z + u.z * s + right.z * lat;
      for (let k = 0; k < 6 && (distToRoad(x, z) < MARGIN || inSolid(x, z)); k++) { x += right.x * 0.8; z += right.z * 0.8; }
      if (distToRoad(x, z) < MARGIN || distToRoad(x, z) > 10 || inSolid(x, z)) return;
      add(place(mesh, x, heightAt(x, z), z, u), x, z); };
    city.roadEdges.forEach(e => {
      (e.aux || []).forEach(r => { const L = lenOf(e), c = r.b - r.tb; if (r.entry && r.tb > 0 && c >= 0 && c < L) put(e, c - 90, hwBoard('lane', '400 FT')); });
      if (e.throat && isMain((byNode[e.from] || []).find(o => o.to === e.from) || {})) { put(e, -400, hwBoard('ends', '1/4 MILE')); put(e, -130, hwBoard('signal')); put(e, -20, hwBoard('green')); }
    }); }
  addGantries(city, heightAt, group, instances, distToRoad);
  return { group, instances };
}
