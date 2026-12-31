// Line segments filed by map square, so "which are near this point?" looks at a handful of them instead of the whole city's.
// `segs` need minx / maxx / minz / maxz; `pad` is how far outside that box a point may be and still get the segment.
export function segGrid(segs, pad, cell = 24) {
  const m = new Map(), key = (i, j) => (i + 32768) * 65536 + j + 32768, none = [];
  for (const q of segs) for (let i = Math.floor((q.minx - pad) / cell); i <= Math.floor((q.maxx + pad) / cell); i++) for (let j = Math.floor((q.minz - pad) / cell); j <= Math.floor((q.maxz + pad) / cell); j++) { const k = key(i, j), l = m.get(k); if (l) l.push(q); else m.set(k, [q]); }
  return (x, z) => m.get(key(Math.floor(x / cell), Math.floor(z / cell))) || none;
}
