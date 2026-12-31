// Procedural surface detail, done in the materials' shaders from world position so it needs no
// texture files and no UVs, scales to any city size and costs nothing in geometry or draw calls:
//   - asphalt grain, patches and hairline cracks on roads,
//   - mottled ground / grass,
//   - building facades (eight kinds, with shops, lobbies or loading doors at street level), reflective glass,
//     lit windows at night, and a baked-style ambient-occlusion gradient where walls meet the ground.
// `gfxU.uQuality` (0 low / 1 medium / 2 high) is the Textures setting; `gfxU.uNight` follows the
// time of day.
import * as THREE from 'three';

export const gfxU = {
  uQuality: { value: 2 },
  uNight: { value: 1 }, uTime: { value: 0 }
};

const NOISE = `
  float gh21(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
  float gvn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(gh21(i), gh21(i + vec2(1.0, 0.0)), f.x), mix(gh21(i + vec2(0.0, 1.0)), gh21(i + vec2(1.0, 1.0)), f.x), f.y); }
`;

// ---- roads: called from environment.js's road hook (which also does the snow dots) -------
export const roadDecl = NOISE + `uniform float uQuality; varying vec3 vGW;\n`;
export const roadVertex = `vGW = (modelMatrix * vec4(transformed, 1.0)).xyz;`;
export const roadFrag = `
  if (uQuality > 0.5) {
    vec2 gw = vGW.xz;
    float far = 1.0 - smoothstep(30.0, 90.0, length(vViewPosition));
    float g = gvn(gw * 0.8) * 0.5 + gvn(gw * 5.0) * 0.3 * (0.4 + 0.6 * far) + gvn(gw * 21.0) * 0.2 * far;
    diffuseColor.rgb *= 0.82 + 0.34 * g;
    // cracks (thin ridged-noise lines, two scales), oil/tyre stains, tar-sealed repair strips and patched squares
    float cr1 = smoothstep(0.03, 0.0, abs(gvn(gw * 0.45 + 7.3) - 0.5));
    float cr2 = smoothstep(0.045, 0.0, abs(gvn(gw * 1.3 + 41.7) - 0.5)) * smoothstep(0.45, 0.62, gvn(gw * 0.2 + 5.0));
    float crack = max(cr1 * 0.9, cr2) * (0.35 + 0.65 * far);
    diffuseColor.rgb *= 1.0 - 0.55 * crack;
    float st = smoothstep(0.66, 0.78, gvn(gw * 0.16 + 19.0) * 0.6 + gvn(gw * 0.9) * 0.4);
    diffuseColor.rgb *= 1.0 - 0.38 * st;
    float oil = smoothstep(0.78, 0.9, gvn(gw * 0.5 + 91.0)) * (0.4 + 0.6 * gvn(gw * 4.0));
    diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.55, 0.55, 0.6), oil * 0.8);
    float tar = smoothstep(0.02, 0.0, abs(gvn(gw * vec2(0.07, 0.9) + 3.0) - 0.5)) * step(0.55, gvn(gw * 0.05 + 2.0));
    diffuseColor.rgb *= 1.0 - 0.45 * tar * (0.4 + 0.6 * far);
    vec2 pc = floor(gw / vec2(5.0, 3.2)); float pexists = step(0.93, gh21(pc + 17.0));
    diffuseColor.rgb *= 1.0 - 0.2 * pexists;
    float pch = smoothstep(0.62, 0.7, gvn(gw * 0.11));
    diffuseColor.rgb *= 1.0 - 0.08 * pch;
  }
`;

function hook(mat, key, decl, vertex, frag, extraFrag) {
  mat.onBeforeCompile = shader => {
    shader.uniforms.uQuality = gfxU.uQuality; shader.uniforms.uNight = gfxU.uNight; shader.uniforms.uTime = gfxU.uTime;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vSW; varying vec3 vSN;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvSW = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvSN = normalize(mat3(modelMatrix) * objectNormal);');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + NOISE + 'varying vec3 vSW; varying vec3 vSN; uniform float uQuality; uniform float uNight; uniform float uTime;')
      .replace('#include <color_fragment>', '#include <color_fragment>\nfloat gWin = 0.0; float gLit = 0.0; vec3 gLitC = vec3(1.0, 0.78, 0.45);\n' + frag)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.3, gWin);')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = mix(metalnessFactor, 0.2, gWin);')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += gLitC * gLit * 0.5;');
  };
  mat.customProgramCacheKey = () => key;
  mat.needsUpdate = true;
}

// ---- building facades -------------------------------------------------------------------------------------------------------------------------
// Every wall knows where it starts, how wide it is, how high the building is and what kind of facade it has (the `fa` attribute, written by
// generators/parcels.js), so whole windows fit between its corners and its floors fit under its roof. Kinds, after real ones:
//   0 brick with sash windows and stone lintels     1 modern flats: wide windows, balconies      2 glass curtain wall
//   3 concrete grid with deep windows               4 stone tower with tall piers (art deco)     5 corrugated metal shed
//   6 brick loft with big many-paned windows        8 clapboard house with shutters
// and what is at street level: 0 more of the same, 1 shops, 2 an office lobby, 3 roller doors.
const FACADE = `
    float gAO = mix(0.55, 1.0, smoothstep(0.0, 6.0, vSW.y));
    vec3 gn = normalize(vSN);
    float code = floor(vFa.z + 0.0001);
    if (abs(gn.y) < 0.5 && uQuality > 0.5 && code >= 0.0) {
      float seed = (floor(fract(vFa.z + 0.0001) * 64.0) + 0.5) / 64.0,             // (rounded: the same for every pixel of the wall)
         W = max(floor(vFa.y * 50.0 + 0.5) / 50.0, 0.5), H = floor(vFa.w * 50.0 + 0.5) / 50.0, u = clamp(vFa.x, 0.0, W), y = vSW.y;
      float gm = floor(code / 10.0 + 0.001), st = code - gm * 10.0;
      float dist = length(vViewPosition), near = 1.0 - smoothstep(25.0, 80.0, dist);
      float bw = st < 0.5 ? 2.5 : st < 1.5 ? 3.6 : st < 2.5 ? 1.9 : st < 3.5 ? 2.8 : st < 4.5 ? 2.1 : st < 5.5 ? 4.6 : st < 6.5 ? 3.8 : 2.9;
      float sh = st < 2.5 && st > 1.5 ? 3.0 : st > 5.5 && st < 6.5 ? 3.3 : 2.75;
      float gh = gm > 0.5 ? 3.6 : 0.0;
      float n = max(1.0, floor(W / bw + 0.5)), cw = W / n, top = st > 7.5 ? 0.25 : 0.7;
      float m = max(1.0, floor((H - gh - top) / sh + 0.5)), ch = (H - gh - top) / m;
      vec2 id = vec2(floor(u / cw), floor((y - gh) / ch)), f = vec2(fract(u / cw), fract((y - gh) / ch));
      vec2 rid = id + vec2(floor(seed * 97.0), gn.x * 7.0 + gn.z * 13.0 + floor(seed * 31.0));
      float r = gh21(rid * vec2(1.7, 2.3)), r2 = gh21(rid + 5.3), kind = gh21(rid * vec2(3.1, 1.3) + 2.0);
      vec3 base = diffuseColor.rgb, wall = base; float win = 0.0, shade = 1.0; vec3 glassTint = vec3(0.12, 0.17, 0.24); float litP = 0.38;
      vec2 aa = fwidth(vec2(u / cw, (y - gh) / ch)); float blur = smoothstep(0.35, 0.9, max(aa.x, aa.y));          // far away the pattern becomes finer than a pixel: fade to its average instead of flickering
      #define BOX(a, b, c, d) (step(a, f.x) * step(f.x, b) * step(c, f.y) * step(f.y, d))
      float avg = 0.3;
      if (st < 0.5 || (st > 5.5 && st < 6.5)) {                                     // brick
        vec2 bk = vec2(u / 0.52 + 0.5 * mod(floor(y / 0.21), 2.0), y / 0.21); vec2 bf = fract(bk);
        float mortar = max(step(bf.x, 0.06), step(bf.y, 0.13));
        wall *= 1.0 + near * (0.22 * (gh21(floor(bk) + 3.0) - 0.5) + 0.22 * mortar);
      }
      if (st < 0.5) {
        win = BOX(0.27, 0.73, 0.2, 0.74); avg = 0.25;
        float frame = BOX(0.23, 0.77, 0.16, 0.78) * (1.0 - win) + win * max(step(abs(f.y - 0.47), 0.018), step(abs(f.x - 0.5), 0.02) * step(0.47, f.y));
        wall = mix(wall, vec3(0.86, 0.84, 0.79), frame); win *= 1.0 - frame;
        wall = mix(wall, vec3(0.72, 0.69, 0.62), BOX(0.18, 0.82, 0.78, 0.87) + BOX(0.18, 0.82, 0.12, 0.16));                         // lintel and sill
      } else if (st < 1.5) {
        float bal = step(0.45, gh21(vec2(id.x + floor(seed * 50.0), 3.0)));
        win = mix(BOX(0.16, 0.84, 0.24, 0.84), BOX(0.08, 0.92, 0.03, 0.86), bal); avg = 0.45;
        float mull = win * max(step(abs(f.x - 0.5), 0.015), step(abs(f.x - 0.3), 0.01) * bal);
        wall = mix(wall, vec3(0.2, 0.21, 0.23), mull); win *= 1.0 - mull;
        float rail = bal * BOX(0.05, 0.95, 0.0, 0.36);
        vec3 rc = seed < 0.5 ? vec3(0.62, 0.7, 0.73) : vec3(0.16, 0.17, 0.19); float bars = seed < 0.5 ? 0.55 : step(0.55, fract(u * 5.0)) * near + 0.4 * (1.0 - near);
        wall = mix(wall, rc, rail * bars); win *= 1.0 - rail * bars; wall = mix(wall, vec3(0.74), bal * step(f.y, 0.045)); win *= 1.0 - bal * step(f.y, 0.045);
        wall = mix(wall, wall * vec3(0.72, 0.74, 0.78), step(0.5, gh21(vec2(floor(id.x / 2.0) + seed * 9.0, 1.0))) * (1.0 - win));               // every other stretch in a second colour
      } else if (st < 2.5) {
        win = BOX(0.03, 0.97, 0.2, 0.985); avg = 0.72; litP = 0.3;
        glassTint = seed < 0.3 ? vec3(0.10, 0.20, 0.30) : seed < 0.55 ? vec3(0.09, 0.22, 0.22) : seed < 0.78 ? vec3(0.22, 0.17, 0.11) : vec3(0.15, 0.17, 0.20);
        wall = mix(glassTint * 1.5, vec3(0.45, 0.48, 0.52), step(f.x, 0.03) + step(0.97, f.x) + step(0.985, f.y));                             // spandrel glass and mullions
        glassTint *= 0.85 + 0.5 * smoothstep(0.0, H, y) + 0.25 * gvn(vec2(u, y) * 0.09 + seed * 40.0);                                         // the sky, brighter the higher up
      } else if (st < 3.5) {
        win = BOX(0.17, 0.83, 0.17, 0.85); avg = 0.44;
        float deep = BOX(0.10, 0.90, 0.10, 0.92) * (1.0 - win); wall *= 1.0 - 0.38 * deep;
        shade = 1.0 - 0.45 * win * max(step(0.76, f.y), step(f.x, 0.235)); wall *= 1.0 - 0.1 * step(f.y, 0.03);
      } else if (st < 4.5) {
        float rec = step(0.24, f.x) * step(f.x, 0.76); win = BOX(0.29, 0.71, 0.24, 0.9); avg = 0.28;
        wall = mix(wall * 1.12, wall * 0.62, rec); wall *= 1.0 + 0.12 * step(abs(f.x), 0.05);
        float crown = step(H - 5.5, y); wall = mix(wall, wall * (1.15 + 0.2 * step(0.5, fract((u + y) * 0.7))), crown * (1.0 - win));
      } else if (st < 5.5) {
        wall *= 1.0 + 0.12 * sin(u * 9.0) * near; float strip = step(H - 2.9, y) * step(y, H - 1.5); win = strip * step(0.04, f.x) * step(f.x, 0.96); avg = strip * 0.9; litP = 0.6;
        wall = mix(wall, base * vec3(0.6, 0.66, 0.78), step(y, 1.2)); ch = 1.0;
      } else if (st < 6.5) {
        win = BOX(0.13, 0.87, 0.14, 0.88); avg = 0.5; vec2 pn = fract(vec2((f.x - 0.13) / 0.74 * 4.0, (f.y - 0.14) / 0.74 * 4.0));
        float mun = win * max(step(pn.x, 0.09), step(pn.y, 0.09)) * (1.0 - smoothstep(60.0, 130.0, dist)); wall = mix(wall, vec3(0.13, 0.15, 0.15), mun); win *= 1.0 - mun;
        wall = mix(wall, vec3(0.62, 0.58, 0.5), BOX(0.08, 0.92, 0.08, 0.14));
      } else {
        wall *= 1.0 - 0.16 * near * step(fract(y / 0.27), 0.16);                      // clapboards
        win = BOX(0.35, 0.65, 0.26, 0.76); avg = 0.16; float frame = BOX(0.32, 0.68, 0.22, 0.8) * (1.0 - win) + win * step(abs(f.y - 0.51), 0.02);
        wall = mix(wall, vec3(0.93), frame); win *= 1.0 - frame;
        vec3 sc = seed < 0.3 ? vec3(0.13, 0.25, 0.2) : seed < 0.6 ? vec3(0.16, 0.2, 0.3) : seed < 0.8 ? vec3(0.35, 0.12, 0.1) : vec3(0.15);
        wall = mix(wall, sc, BOX(0.2, 0.31, 0.24, 0.78) + BOX(0.69, 0.8, 0.24, 0.78));
      }
      float up = step(gh, y) * step(y, H - top); win *= up;
      if (y > H - top) { wall = base * (y > H - 0.16 ? 1.25 : 0.86); }                 // cornice
      else if (st < 5.0 && st > -0.5 && y > gh && gh > 0.0 && y < gh + 0.18) wall = base * 1.2;
      // street level
      float shopLit = 0.0; vec3 shopC = vec3(1.0, 0.86, 0.62);
      if (y < gh && gm < 1.5) {
        float ns = max(1.0, floor(W / 6.4 + 0.5)), sw = W / ns, si = floor(u / sw), sx = fract(u / sw), sr = gh21(vec2(si + floor(seed * 61.0), gn.x * 3.0 + gn.z * 5.0 + 1.0)), sr2 = gh21(vec2(si * 3.7 + seed * 50.0, 9.0));
        vec3 sign = sr < 0.16 ? vec3(0.62, 0.08, 0.07) : sr < 0.3 ? vec3(0.05, 0.27, 0.16) : sr < 0.44 ? vec3(0.06, 0.13, 0.33) : sr < 0.58 ? vec3(0.09, 0.09, 0.1) : sr < 0.7 ? vec3(0.78, 0.5, 0.06) : sr < 0.84 ? vec3(0.85, 0.83, 0.77) : vec3(0.05, 0.36, 0.42);
        float px = sx * sw, edge = step(px, 0.28) + step(sw - 0.28, px); wall = mix(base * 0.8, vec3(0.5, 0.47, 0.42), 0.35);
        float door = step(abs(px - sw * (sr2 < 0.5 ? 0.5 : 0.8)), 0.62), gl = step(0.55 * (1.0 - door), y) * step(y, 2.5) * (1.0 - min(1.0, edge));
        float bar = gl * max(step(fract((px - 0.28) / 1.35), 0.045), max(step(2.42, y), door * step(0.56, abs(px - sw * (sr2 < 0.5 ? 0.5 : 0.8))))); gl *= 1.0 - bar;
        wall = mix(wall, sign * 0.7, (1.0 - min(1.0, edge)) * step(y, 0.55) * (1.0 - door)); wall = mix(wall, vec3(0.1, 0.11, 0.12), bar);
        float fas = step(2.62, y) * step(y, 3.38) * (1.0 - min(1.0, edge)); wall = mix(wall, sign, fas);
        // the name on the sign: a row of blocky letters, different for every shop
        float lw = 0.34, nl = 5.0 + floor(sr2 * 5.0), x0 = sw * 0.5 - nl * lw * 0.5, lx = (px - x0) / lw, li = floor(lx); vec2 lf = vec2(fract(lx), (y - 2.78) / 0.44);
        vec2 gc = floor(vec2(lf.x * 4.0, lf.y * 5.0)); float ink = step(0.0, lx) * step(lx, nl) * step(0.0, lf.y) * step(lf.y, 1.0) * step(gc.x, 2.5) * step(0.42, gh21(gc + vec2(li * 7.0 + sr * 90.0, si * 3.0)) + (gc.x < 0.5 ? 0.45 : 0.0) + (gc.y > 3.5 || gc.y < 0.5 ? 0.12 : 0.0));
        vec3 inkC = sr >= 0.7 && sr < 0.84 ? vec3(0.12) : vec3(0.97, 0.94, 0.86); wall = mix(wall, inkC, ink * fas * (1.0 - smoothstep(45.0, 90.0, dist)));
        float goods = step(y, 0.7 + 1.1 * gh21(vec2(floor(px * 2.6) + si * 11.0, 4.0 + sr))) * 0.55; vec3 inside = mix(vec3(0.17, 0.2, 0.24), vec3(0.85, 0.7, 0.5), 0.18 + 0.75 * uNight); inside *= 1.0 - goods + goods * vec3(0.8 * sr2, 0.5, 1.0 - sr2);
        float open = step(0.22, sr2); wall = mix(wall, mix(vec3(0.1, 0.13, 0.17), inside, 0.35 + 0.65 * open), gl); shopLit = gl * open * 0.62 + fas * ink * 0.95 + fas * 0.1; win = 0.0; wall = mix(wall, wall * 0.35, gl * uNight);
        shopC = mix((sr < 0.5 ? vec3(1.0, 0.8, 0.52) : vec3(0.9, 0.93, 1.0)) * (1.0 - 0.75 * goods / 0.55) * (0.45 + 0.55 * smoothstep(0.4, 2.4, y)), mix(sign, inkC, ink), fas); gWin = gl * 0.8;
      } else if (y < gh && gm < 2.5) {
        float mu = step(fract(u / 1.5), 0.05) + step(2.95, y) + step(y, 0.16); float gl = 1.0 - min(1.0, mu); wall = mix(vec3(0.3, 0.31, 0.33), mix(vec3(0.16, 0.2, 0.25), vec3(0.95, 0.82, 0.62), 0.12 + 0.75 * uNight), gl);
        if (y > 3.1) wall = base * 0.7; float col = step(0.3, abs(fract(u / 6.0 + seed) - 0.5) * 6.0), desk = step(y, 1.0) * step(0.62, gh21(vec2(floor(u / 2.2), seed * 30.0)));
        shopC = vec3(1.0, 0.82, 0.56) * (0.3 + 0.7 * smoothstep(0.0, 3.0, y)) * (0.35 + 0.65 * col) * (1.0 - 0.7 * desk); wall = mix(wall, wall * 0.35, gl * uNight); shopLit = gl * 0.55 * step(y, 3.1); gWin = gl * step(y, 3.1);
      } else if (y < gh) {
        wall = base * (0.92 + 0.16 * gvn(vec2(u * 1.3, y * 1.9 + seed * 20.0)));
        float nd = max(1.0, floor(W / 7.0 + 0.5)), dw = W / nd, dx = fract(u / dw) * dw, dr = gh21(vec2(floor(u / dw) + seed * 40.0, 2.0)), dr1 = step(abs(dx - dw * 0.5), 1.9) * step(y, 3.2) * step(0.25, dr);
        vec3 dc = dr < 0.5 ? vec3(0.72, 0.73, 0.72) : dr < 0.75 ? vec3(0.2, 0.33, 0.5) : vec3(0.5, 0.2, 0.15); wall = mix(wall, dc * (0.86 + 0.14 * step(0.18, fract(y / 0.36))), dr1);
        wall = mix(wall, vec3(0.75, 0.62, 0.08), step(abs(abs(dx - dw * 0.5) - 1.98), 0.08) * step(y, 3.2) * step(0.25, dr));
      }
      float lit = step(1.0 - litP, r);
      vec3 litC = kind < 0.62 ? vec3(1.0, 0.74, 0.43) : kind < 0.82 ? vec3(0.8, 0.89, 1.0) : kind < 0.92 && st < 1.8 ? vec3(0.32, 0.5, 1.0) : vec3(1.0, 0.6, 0.3);
      if (st > 1.5 && st < 5.5) litC = mix(litC, vec3(0.95, 0.95, 0.85), 0.6);                                            // offices: colder, more even
      float flick = (kind >= 0.82 && kind < 0.92 && st < 1.8) ? 0.7 + 0.3 * sin(uTime * 6.0 + r * 40.0) * sin(uTime * 2.3 + r * 9.0) : 1.0;     // a TV on
      litC *= flick;
      float blind = step(st > 1.5 && st < 2.5 ? 0.88 : 0.66, r2) * step(1.0 - 0.75 * fract(r2 * 7.0), f.y) * step(st, 4.5);                               // blinds and curtains, drawn to different heights
      vec3 glassDay = mix(glassTint * (0.75 + 0.6 * r2), vec3(0.62, 0.6, 0.55), blind * 0.55), glassNight = mix(vec3(0.03, 0.04, 0.06), litC * (0.42 - 0.2 * blind), lit); litC *= (1.0 - 0.45 * blind) * (0.62 + 0.38 * smoothstep(0.1, 0.8, f.y)) * (0.7 + 0.6 * fract(r * 13.0));
      vec3 glass = mix(glassDay, glassNight, uNight) * shade;
      vec3 meanGlass = mix(glassTint, mix(vec3(0.03, 0.04, 0.06), litC * 0.4, litP), uNight);
      vec3 sharp = mix(wall, glass, win), far = mix(wall, meanGlass, avg * up);
      diffuseColor.rgb = mix(sharp, far, blur * up);
      gWin = max(gWin, mix(win, avg * up * 0.6, blur)); gLitC = shopLit > 0.0 ? shopC : litC; gLit = max(mix(win * lit, avg * litP * up, blur), shopLit) * uNight;
      if (uQuality > 1.5) diffuseColor.rgb *= 0.93 + 0.14 * gvn(vec2(u * 0.35 + seed * 90.0, y * 0.16)) * (1.0 - gWin);        // weathering
    } else if (gn.y > 0.5 && uQuality > 0.5) {
      diffuseColor.rgb *= 0.8 + 0.2 * gvn(vSW.xz * 0.6);   // roof: mottled
    }
    diffuseColor.rgb *= gAO;
`;
export function installBuilding(mat) {
  hook(mat, 'bld11', '', '', FACADE);
  const inner = mat.onBeforeCompile;
  mat.onBeforeCompile = shader => {
    inner(shader);
    shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nattribute vec4 fa; varying vec4 vFa;').replace('#include <project_vertex>', '#include <project_vertex>\nvFa = fa;');
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec4 vFa;');
  };
}

export function installGround(mat) {
  hook(mat, 'gnd2', '', '', `
    if (uQuality > 0.5) {
      float far = 1.0 - smoothstep(40.0, 140.0, length(vViewPosition));
      float n = gvn(vSW.xz * 0.35) * 0.55 + gvn(vSW.xz * 1.7) * 0.3 + gvn(vSW.xz * 7.0) * 0.15 * far;
      diffuseColor.rgb *= 0.78 + 0.44 * n;
    }
  `);
}

// Snow settling on props (trees, poles, signs, benches...): up-facing surfaces whiten as
// `uSnowCap` rises from 0 to 1 (environment.js drives it from the snow accumulation).
export const snowCapU = { uSnowCap: { value: 0 } };
const _capped = new Set();
// mat.userData.snow tunes it: { skip } leaves the material alone, { grad:[y0,y1] } plasters poles and
// arms with a white coat that fades to the paint colour from y1 (object space) down to y0, and
// { plaster } clings snow to a sign face (thick along the top and edges, patchy and noisy).
// Gives every vertex of every mesh under `root` that uses a gradient-snow material its height in
// `root`'s own space (the shader can't see that: a mesh only knows its own local coordinates).
export function bakeSnowHeights(root) {
  root.updateMatrixWorld(true);
  const inv = root.matrixWorld.clone().invert(), m = new THREE.Matrix4(), v = new THREE.Vector3();
  root.traverse(o => {
    if (!o.isMesh || !(o.material.userData && o.material.userData.snow && o.material.userData.snow.grad)) return;
    m.multiplyMatrices(inv, o.matrixWorld);
    o.geometry = o.geometry.clone();
    const pos = o.geometry.attributes.position, gy = new Float32Array(pos.count);
    for (let i = 0; i < pos.count; i++) { v.fromBufferAttribute(pos, i).applyMatrix4(m); gy[i] = v.y; }
    o.geometry.setAttribute('gy', new THREE.BufferAttribute(gy, 1));
  });
}
export function installSnowCap(mat) {
  if (!mat || _capped.has(mat) || !mat.isMeshStandardMaterial || mat.transparent) return;
  const cfg = (mat.userData && mat.userData.snow) || {};
  if (cfg.skip) return;
  _capped.add(mat);
  const grad = cfg.grad ? `smoothstep(${cfg.grad[0].toFixed(2)}, ${cfg.grad[1].toFixed(2)}, vSnObj.y)` : '0.0';
  const plaster = !!cfg.plaster;
  mat.onBeforeCompile = shader => {
    shader.uniforms.uSnowCap = snowCapU.uSnowCap;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vCapUp; varying vec3 vSnObj; varying vec2 vSnUv;' + (cfg.grad ? ' attribute float gy;' : ''))
      .replace('#include <project_vertex>', '#include <project_vertex>\nvCapUp = normalize(mat3(modelMatrix) * objectNormal).y; vSnObj = position;' + (cfg.grad ? ' vSnObj.y = gy;' : '') + ' vSnUv = uv;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
varying float vCapUp; varying vec3 vSnObj; varying vec2 vSnUv; uniform float uSnowCap;
float snH(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float snN(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
  return mix(mix(snH(i), snH(i+vec2(1,0)), f.x), mix(snH(i+vec2(0,1)), snH(i+vec2(1,1)), f.x), f.y); }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
float snowPl = 0.0;
{
  float capUp = smoothstep(0.05, 0.65, vCapUp);
  float capK = uSnowCap * (0.08 + 0.92 * capUp);
  float hk = ${grad};
  capK = max(capK, uSnowCap * hk * (0.8 + 0.2 * capUp));
  ${plaster ? `
  float sn = clamp(uSnowCap * 1.4, 0.0, 1.0);
  float nz = snN(vSnUv * 11.0) * 0.6 + snN(vSnUv * 27.0) * 0.4;
  float eU = min(min(vSnUv.x, 1.0 - vSnUv.x), 1.0 - vSnUv.y);
  float eAll = min(eU, vSnUv.y * 0.6);
  float crust = 1.0 - smoothstep(0.02, 0.1 + 0.16 * sn + 0.08 * nz, eU + (nz - 0.5) * 0.14);
  float drift = smoothstep(0.0, 1.0, (vSnUv.y - (1.0 - 0.5 * sn)) * 6.0 + (nz - 0.5) * 2.0);
  float side = 1.0 - smoothstep(0.0, 0.07 + 0.06 * nz, min(vSnUv.x, 1.0 - vSnUv.x));
  snowPl = clamp(max(crust, max(drift, side * 0.8)) * smoothstep(0.08, 0.35, uSnowCap), 0.0, 1.0);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.94, 0.96, 1.0), snowPl * 0.96);` : ''}
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.92, 0.95, 1.0), capK * 0.95);
}`)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance *= (1.0 - snowPl);');
  };
  mat.customProgramCacheKey = () => 'snowcap2' + (cfg.grad ? 'g' + cfg.grad.join('_') : '') + (plaster ? 'p' : '');
  mat.needsUpdate = true;
}

// White snow lids sitting on top of things (lamp heads, signal housings, sign tops). They grow with
// the snow that has built up and are hidden when the ground is clear.
const _caps = [];
const _capMat = new THREE.MeshStandardMaterial({ color: 0xf2f6ff, roughness: 0.95 });
_capMat.userData.snow = { skip: true };
_capMat.userData.live = true;   // lids are shown and resized as snow builds up: never merged or batched
export function snowCap(parent, w, h, d, x, y, z) {
  const geo = new THREE.BoxGeometry(w, h, d); geo.translate(0, h / 2, 0);
  const m = new THREE.Mesh(geo, _capMat);
  m.position.set(x, y, z); m.visible = false;
  parent.add(m); _caps.push(m);
  return m;
}
let _capK = -1;
export function updateSnowCaps(acc) {
  const k = Math.max(0, Math.min(1, (acc - 0.08) / 0.5));
  const vis = k > 0.02, grew = vis && k !== _capK;
  _capK = k;
  // the lids sit on frozen street furniture (propBatch.js), so their matrix is refreshed here, and only when the snow depth changed
  for (const m of _caps) { if (m.visible !== vis) m.visible = vis; if (grew) { m.scale.set(1, 0.3 + 0.7 * k, 1); m.updateWorldMatrix(false, false); } }
}
