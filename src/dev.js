// Developer tools. Off in the normal game: nothing here is shown or wired up until developer mode is switched on, with `?dev` in the address
// (`?dev=0` switches it off again) or by tapping the word "Settings" in the menu seven times (for the phone app, which has no address bar).
// It is remembered on this device. To ship a build without any of it, set DEV_TOOLS to false: the import in main.js then does nothing.
import { fromWorld } from './chicago/map.js';

export const DEV_TOOLS = true;
const KEY = 'gridlock-dev';
export function devMode() {
  if (!DEV_TOOLS) return false;
  try {
    const q = new URLSearchParams(location.search); if (q.has('dev')) localStorage.setItem(KEY, q.get('dev') === '0' ? '0' : '1');
    return localStorage.getItem(KEY) === '1';
  } catch (e) { return false; }
}

export function installDevTools({ city, car, world, minimap, blocked = () => false }) {
  if (!DEV_TOOLS) return;
  let on = devMode();

  // ---- the switch: seven taps on the menu's title within a few seconds
  let taps = 0, last = 0;
  document.addEventListener('click', e => {
    const h = e.target && e.target.closest && e.target.closest('#menu h2, .menu h2, h2'); if (!h || !/settings/i.test(h.textContent)) return;
    const now = performance.now(); taps = now - last < 700 ? taps + 1 : 1; last = now;
    if (taps < 7) return; taps = 0; on = !on; try { localStorage.setItem(KEY, on ? '1' : '0'); } catch (err) { /* ignore */ }
    apply(); world.toast('Developer mode ' + (on ? 'on: tap a place on the big map to teleport' : 'off'));
  });

  // ---- teleport: tap the full map, confirm, and you are there
  const css = document.createElement('style');
  css.textContent = `#devtp { position: fixed; z-index: 40; display: none; width: 218px; padding: 12px 14px; border-radius: 12px; background: #131a25; color: #fff; font: 13px/1.4 system-ui, sans-serif; box-shadow: 0 8px 30px rgba(0,0,0,.6); border: 1px solid rgba(255,255,255,.18); }
    #devtp b { display: block; font-size: 15px; margin-bottom: 2px; } #devtp span { opacity: .75; } #devtp div { display: flex; gap: 8px; margin-top: 10px; }
    #devtp button { flex: 1; border: 0; border-radius: 9px; padding: 10px 0; font: 700 13px system-ui; cursor: pointer; background: rgba(255,255,255,.14); color: #fff; } #devtp button.go { background: #ffd21f; color: #111; }`;
  const box = document.createElement('div'); box.id = 'devtp'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', 'Teleport');
  document.head.appendChild(css); document.body.appendChild(box);
  let spot = null; const close = () => { box.style.display = 'none'; spot = null; };

  // the nearest place on a road within 70 u (right-hand lane, facing the way it runs), or the spot itself when there is none
  function landing(p) {
    const N = city.roadNodes; let best = null;
    for (const e of city.roadEdges) {
      if (e.link || e.throat || e.structure === 'tunnel') continue; const a = N[e.from], b = N[e.to], L = Math.hypot(b.x - a.x, b.z - a.z); if (L < 10) continue;
      const ux = (b.x - a.x) / L, uz = (b.z - a.z) / L, t = Math.max(4, Math.min(L - 4, (p.x - a.x) * ux + (p.z - a.z) * uz)), x = a.x + ux * t, z = a.z + uz * t, d = Math.hypot(p.x - x, p.z - z);
      if (!best || d < best.d) best = { d, e, x, z, ux, uz, y: (a.elevation || 0) + ((b.elevation || 0) - (a.elevation || 0)) * t / L };
    }
    if (!best || best.d > 70) return { x: p.x, z: p.z, y: world.heightAt(p.x, p.z, 30), h: car.heading, road: null };
    const lat = best.e.oneWay ? 0 : best.e.width / 4;               // right of travel
    return { x: best.x - best.uz * lat, z: best.z + best.ux * lat, y: best.y, h: Math.atan2(best.ux, best.uz), road: best.e };
  }
  function ask(p, sx, sy) {
    if (!on) return; if (blocked()) { world.toast('Not now'); return; }
    spot = landing(p); const [X, Y] = fromWorld(spot.x, spot.z), kind = !spot.road ? 'open ground' : spot.road.ramp ? 'slip road' : spot.road.type === 'highway' ? 'interstate' : spot.road.structure === 'bridge' ? 'bridge' : 'street';
    box.innerHTML = '<b>Teleport here?</b><span></span><div><button class="go">Teleport</button><button>Cancel</button></div>';
    box.querySelector('span').textContent = kind + ', map ' + Math.round(X) + ', ' + Math.round(Y) + ' (world ' + Math.round(spot.x) + ', ' + Math.round(spot.z) + ')';
    box.style.display = 'block'; const w = box.offsetWidth, h = box.offsetHeight;
    box.style.left = Math.max(8, Math.min(innerWidth - w - 8, sx - w / 2)) + 'px'; box.style.top = (sy + h + 24 < innerHeight ? sy + 16 : Math.max(8, sy - h - 16)) + 'px';
  }
  box.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return; e.stopPropagation();
    const s = spot; close(); if (!b.classList.contains('go') || !s) return;
    minimap.setFull(false);
    if (world.onFoot && world.placeFoot) world.placeFoot(s.x, s.z, s.y); else { car.teleport(s.x, s.z, s.y, s.h); car.speed = 0; }
    world.toast('Teleported');
  });
  addEventListener('keydown', e => { if (e.code === 'Escape' || e.code === 'KeyM') close(); if (e.code === 'Enter' && spot) box.querySelector('.go').click(); });
  function apply() { minimap.setTap(on ? ask : null, close); if (!on) close(); }
  apply();
}
