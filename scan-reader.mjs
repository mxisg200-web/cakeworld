// Reads a photo of a handwritten slip on the phone itself: no Google, no paid service, nothing to buy.
// 0. find the slip in the camera picture and level it; 1. find the written lines (our own code, below)
// 2. read each line with a free handwriting model that runs inside the browser (TrOCR, by Microsoft), in scan-worker.mjs
// 3. match what was read with the Cake World menu (Logic.parseTyped: same matching as typed cakes)
// The model is downloaded once per phone and then kept on the phone.
const MAX_LINES = 25;
let progressCb = null;

// ---------- 1. finding the written lines (pure: works on {data, width, height} RGBA) ----------
export function grayOf(img) {
  const { data, width: w, height: h } = img, g = new Uint8ClampedArray(w * h);
  for (let i = 0; i < w * h; i++) g[i] = (data[i * 4] * 77 + data[i * 4 + 1] * 150 + data[i * 4 + 2] * 29) >> 8;
  return g;
}
// ink = clearly darker than the paper around it (works with shadows and uneven light)
export function inkMask(g, w, h) {
  const r = Math.max(8, Math.round(Math.min(w, h) / 40)), W = w + 1, I = new Float64Array(W * (h + 1));
  for (let y = 0; y < h; y++) { let s = 0; for (let x = 0; x < w; x++) { s += g[y * w + x]; I[(y + 1) * W + x + 1] = I[y * W + x + 1] + s; } }
  const m = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const mean = (I[y1 * W + x1] - I[y0 * W + x1] - I[y1 * W + x0] + I[y0 * W + x0]) / ((y1 - y0) * (x1 - x0));
      const v = g[y * w + x];
      if (v < mean * 0.82 && mean - v > 18) m[y * w + x] = 1;
    }
  }
  return m;
}
// printed ruled lines and table borders are not writing: take them out.
// A long thin run of ink is a ruled line; at each point we remove only its thin part, so letters that cross it stay.
export function dropRules(m, w, h, across) {
  const T = Math.max(6, Math.round(Math.min(w, h) / 120));
  const at = (x, y) => m[y * w + x];
  const longH = Math.round(w * 0.3), longV = Math.round(h * 0.3);
  for (let y = 0; y < h; y++) {
    let x = 0;
    while (x < w) {
      if (!at(x, y)) { x++; continue; }
      let e = x; while (e < w && (at(e, y) || (e + 1 < w && at(e + 1, y)) || (e + 2 < w && at(e + 2, y)))) e++;
      if (e - x >= longH) for (let k = x; k < e; k++) {
        if (!at(k, y)) continue;
        let a = y, b = y; while (a > 0 && at(k, a - 1)) a--; while (b < h - 1 && at(k, b + 1)) b++;
        if (b - a + 1 <= T) for (let yy = a; yy <= b; yy++) m[yy * w + k] = 0;
      }
      x = e + 1;
    }
  }
  if (across === false) return m;                // only ruled lines, not up-down ones (letters are tall in a line picture)
  for (let x = 0; x < w; x++) {
    let y = 0;
    while (y < h) {
      if (!at(x, y)) { y++; continue; }
      let e = y; while (e < h && (at(x, e) || (e + 1 < h && at(x, e + 1)) || (e + 2 < h && at(x, e + 2)))) e++;
      if (e - y >= longV) for (let k = y; k < e; k++) {
        if (!at(x, k)) continue;
        let a = x, b = x; while (a > 0 && at(a - 1, k)) a--; while (b < w - 1 && at(b + 1, k)) b++;
        if (b - a + 1 <= T) for (let xx = a; xx <= b; xx++) m[k * w + xx] = 0;
      }
      y = e + 1;
    }
  }
  return m;
}
// ---------- 0. find the slip in a camera picture (table, hand and other things around it are left out) ----------
// Otsu: the grey level that best splits the picture into dark and light
export function otsu(g) {
  const hist = new Float64Array(256); for (let i = 0; i < g.length; i++) hist[g[i]]++;
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sB = 0, wB = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i]; if (!wB) continue; const wF = g.length - wB; if (!wF) break;
    sB += i * hist[i]; const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF);
    if (v > best) { best = v; t = i; }
  }
  return t;
}
// the biggest light area = the paper. Gives its box, or null when the paper fills the picture or none is seen
export function paperBox(g, w, h) {
  const t = otsu(g), m = new Uint8Array(w * h); let light = 0;
  for (let i = 0; i < w * h; i++) if (g[i] > t) { m[i] = 1; light++; }
  if (light < w * h * 0.08) return null;
  // close small gaps (writing on the paper) so the slip stays one piece
  const r = Math.max(1, Math.round(Math.min(w, h) / 60)), c = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (m[y * w + x]) { c[y * w + x] = 1; continue; }
    let l = 0, ri = 0, u = 0, d = 0;
    for (let k = 1; k <= r * 3 && !(l && ri); k++) { if (!l && x - k >= 0 && m[y * w + x - k]) l = 1; if (!ri && x + k < w && m[y * w + x + k]) ri = 1; }
    for (let k = 1; k <= r * 3 && !(u && d); k++) { if (!u && y - k >= 0 && m[(y - k) * w + x]) u = 1; if (!d && y + k < h && m[(y + k) * w + x]) d = 1; }
    if ((l && ri) || (u && d)) c[y * w + x] = 1;
  }
  const lab = new Int32Array(w * h), st = new Int32Array(w * h); let best = null, id = 0;
  for (let i = 0; i < w * h; i++) {
    if (!c[i] || lab[i]) continue;
    id++; let n = 0, sp = 0, x0 = w, x1 = 0, y0 = h, y1 = 0; st[sp++] = i; lab[i] = id;
    while (sp) {
      const p = st[--sp], x = p % w, y = (p - x) / w; n++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && c[p - 1] && !lab[p - 1]) { lab[p - 1] = id; st[sp++] = p - 1; }
      if (x < w - 1 && c[p + 1] && !lab[p + 1]) { lab[p + 1] = id; st[sp++] = p + 1; }
      if (y > 0 && c[p - w] && !lab[p - w]) { lab[p - w] = id; st[sp++] = p - w; }
      if (y < h - 1 && c[p + w] && !lab[p + w]) { lab[p + w] = id; st[sp++] = p + w; }
    }
    if (!best || n > best.n) best = { n, x0, x1, y0, y1 };
  }
  if (!best || best.n < w * h * 0.08) return null;
  const bw = best.x1 - best.x0 + 1, bh = best.y1 - best.y0 + 1;
  if (bw > w * 0.96 && bh > h * 0.96) return null;            // the slip already fills the picture
  if (best.n < bw * bh * 0.45) return null;                    // not a sheet-like shape: keep the whole picture
  return { x: best.x0, y: best.y0, w: bw, h: bh };
}
// how tilted the writing is (degrees). Tries small turns and keeps the one where the lines are sharpest
export function skewAngle(m, w, h) {
  let best = 0, bv = -1;
  const score = a => {
    const r = a * Math.PI / 180, sn = Math.sin(r), cs = Math.cos(r), prof = new Float64Array(h * 2);
    for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 2) if (m[y * w + x]) { const yy = Math.round(y * cs - (x - w / 2) * sn + h / 2); if (yy >= 0 && yy < h * 2) prof[yy]++; }
    let s = 0; for (let i = 1; i < prof.length; i++) { const d = prof[i] - prof[i - 1]; s += d * d; }
    return s;
  };
  for (let a = -10; a <= 10; a += 1) { const v = score(a); if (v > bv) { bv = v; best = a; } }
  for (let a = best - 0.75; a <= best + 0.75; a += 0.25) { const v = score(a); if (v > bv) { bv = v; best = a; } }
  return best;
}
// turn an RGBA picture by -deg (so tilted writing becomes level); empty corners become white
export function rotateImg(img, deg) {
  const { data, width: w, height: h } = img, r = -deg * Math.PI / 180, sn = Math.sin(r), cs = Math.cos(r), out = new Uint8ClampedArray(w * h * 4);
  const cx = w / 2, cy = h / 2;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const sx = Math.round(cs * (x - cx) + sn * (y - cy) + cx), sy = Math.round(-sn * (x - cx) + cs * (y - cy) + cy), o = (y * w + x) * 4;
    if (sx < 0 || sy < 0 || sx >= w || sy >= h) { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 255; continue; }
    const i = (sy * w + sx) * 4; out[o] = data[i]; out[o + 1] = data[i + 1]; out[o + 2] = data[i + 2]; out[o + 3] = 255;
  }
  return { data: out, width: w, height: h };
}
export function cropImg(img, b) {
  const out = new Uint8ClampedArray(b.w * b.h * 4);
  for (let y = 0; y < b.h; y++) out.set(img.data.subarray(((b.y + y) * img.width + b.x) * 4, ((b.y + y) * img.width + b.x + b.w) * 4), y * b.w * 4);
  return { data: out, width: b.w, height: b.h };
}
// cut off edge strips that are mostly dark (table showing past the slip's edge after levelling)
export function trimDark(img) {
  const { width: w, height: h } = img, g = grayOf(img), t = otsu(g), dark = (x, y) => g[y * w + x] <= t;
  const colDark = x => { let n = 0; for (let y = 0; y < h; y += 2) if (dark(x, y)) n++; return n / Math.ceil(h / 2); };
  const rowDark = y => { let n = 0; for (let x = 0; x < w; x += 2) if (dark(x, y)) n++; return n / Math.ceil(w / 2); };
  let l = 0, r = w - 1, tp = 0, bt = h - 1;
  const mx = Math.round(w * 0.15), my = Math.round(h * 0.15);
  while (l < mx && colDark(l) > 0.35) l++;
  while (w - 1 - r < mx && colDark(r) > 0.35) r--;
  while (tp < my && rowDark(tp) > 0.35) tp++;
  while (h - 1 - bt < my && rowDark(bt) > 0.35) bt--;
  if (!l && !tp && r === w - 1 && bt === h - 1) return img;
  const m = Math.max(2, Math.round(Math.min(w, h) * 0.01));
  l = Math.min(w - 2, l ? l + m : 0); tp = Math.min(h - 2, tp ? tp + m : 0); r = r < w - 1 ? r - m : r; bt = bt < h - 1 ? bt - m : bt;
  if (r - l < w * 0.5 || bt - tp < h * 0.5) return img;
  return cropImg(img, { x: l, y: tp, w: r - l + 1, h: bt - tp + 1 });
}
function small(img, max) {
  const k = Math.min(1, max / Math.max(img.width, img.height)), sw = Math.max(1, Math.round(img.width * k)), sh = Math.max(1, Math.round(img.height * k));
  const g = grayOf(img), s = new Uint8ClampedArray(sw * sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) s[y * sw + x] = g[Math.min(img.height - 1, Math.floor(y / k)) * img.width + Math.min(img.width - 1, Math.floor(x / k))];
  return { g: s, w: sw, h: sh, k };
}
// turn a picture a quarter turn: k=1 clockwise, k=2 upside down, k=3 anticlockwise
export function turn90(img, k) {
  k = ((k % 4) + 4) % 4; if (!k) return img;
  const { data, width: w, height: h } = img, W = k === 2 ? w : h, H = k === 2 ? h : w, out = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const nx = k === 1 ? h - 1 - y : k === 2 ? w - 1 - x : y, ny = k === 1 ? x : k === 2 ? h - 1 - y : w - 1 - x;
    const i = (y * w + x) * 4, o = (ny * W + nx) * 4; out[o] = data[i]; out[o + 1] = data[i + 1]; out[o + 2] = data[i + 2]; out[o + 3] = 255;
  }
  return { data: out, width: W, height: H };
}
// only the writing: ink pieces that are small enough to be letters. Paper edges, tape, the table's
// lines and anything touching the picture's edge go
function textMask(img, max, comps) {
  const s = small(img, max || 600), w = s.w, h = s.h, m = inkMask(s.g, w, h), lab = new Int32Array(w * h), st = new Int32Array(w * h), lim = Math.max(w, h) * 0.3;
  let id = 0; const keep = [];
  for (let p0 = 0; p0 < w * h; p0++) {
    if (!m[p0] || lab[p0]) continue;
    id++; let sp = 0, x0 = w, x1 = 0, y0 = h, y1 = 0, n = 0; st[sp++] = p0; lab[p0] = id; const list = [];
    while (sp) {
      const p = st[--sp], x = p % w, y = (p - x) / w; n++; list.push(p);
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue; const q = yy * w + xx; if (m[q] && !lab[q]) { lab[q] = id; st[sp++] = q; } }
    }
    if (n < 4 || x0 === 0 || y0 === 0 || x1 === w - 1 || y1 === h - 1 || Math.max(x1 - x0, y1 - y0) > lim) for (const p of list) m[p] = 0;
    else if (comps) keep.push({ x0, x1, y0, y1, n });
  }
  return { m, w, h, k: s.k, comps: keep };
}
// how clearly the ink falls into level rows (writing runs across) - per bit of ink, best small tilt
function rowScore(m, w, h) {
  let n = 0; for (let i = 0; i < m.length; i++) n += m[i];
  if (!n) return 0;
  let best = 0;
  for (let a = -12; a <= 12; a += 3) {
    const r = a * Math.PI / 180, sn = Math.sin(r), cs = Math.cos(r), prof = new Float64Array(h * 2);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (m[y * w + x]) { const yy = Math.round(y * cs - (x - w / 2) * sn + h / 2); if (yy >= 0 && yy < h * 2) prof[yy]++; }
    let s = 0; for (let i = 0; i < prof.length; i++) s += prof[i] * prof[i];
    if (s > best) best = s;
  }
  return best / (n * n) * h;
}
function maskImg(t) { const d = new Uint8ClampedArray(t.w * t.h * 4); for (let i = 0; i < t.m.length; i++) { d[i * 4] = t.m[i]; d[i * 4 + 3] = 255; } return { data: d, width: t.w, height: t.h }; }
function turnMask(t, k) { const r = turn90(maskImg(t), k), m = new Uint8Array(r.width * r.height); for (let i = 0; i < m.length; i++) m[i] = r.data[i * 4]; return { m, w: r.width, h: r.height }; }
// upside down? In handwriting more ink sticks up above the letters' middle band (capitals, b d h k l t,
// numbers) than hangs below it (g j p q y). Returns ink above minus ink below the bands, over all lines
function hangScore(t) {
  const { m, w, h } = t, prof = new Float64Array(h);
  for (let y = 0; y < h; y++) { let s = 0; for (let x = 0; x < w; x++) s += m[y * w + x]; prof[y] = s; }
  let mx = 0; for (let y = 0; y < h; y++) if (prof[y] > mx) mx = prof[y];
  let score = 0, y = 0;
  while (y < h) {
    if (prof[y] < mx * 0.06) { y++; continue; }
    let e = y; while (e < h && prof[e] >= mx * 0.06) e++;
    let bm = 0; for (let k = y; k < e; k++) if (prof[k] > bm) bm = prof[k];
    let c0 = -1, c1 = -1; for (let k = y; k < e; k++) if (prof[k] >= bm * 0.5) { if (c0 < 0) c0 = k; c1 = k; }
    if (e - y >= 4) { for (let k = y; k < c0; k++) score += prof[k]; for (let k = c1 + 1; k < e; k++) score -= prof[k]; }
    y = e;
  }
  return score;
}
// a slip photographed sideways or upside down -> upright. turn: quarter turns clockwise that were made
export function uprightSlip(img) {
  const t = textMask(img), across = rowScore(t.m, t.w, t.h), tt = turnMask(t, 1), down = rowScore(tt.m, tt.w, tt.h);
  let k;
  if (down > across * 1.15) k = hangScore(tt) >= hangScore(turnMask(t, 3)) ? 1 : 3;
  else k = hangScore(t) >= hangScore(turnMask(t, 2)) ? 0 : 2;
  if (globalThis.DBG) console.log('or', across.toFixed(2), down.toFixed(2), k);
  return { img: k ? turn90(img, k) : img, turn: k };
}
// the main sheet: the biggest light area (writing on it counts as part of it). Returns a per-pixel map
function sheetMap(g, w, h) {
  const t = otsu(g), light = new Uint8Array(w * h), R = Math.max(2, Math.round(Math.min(w, h) / 60));
  for (let i = 0; i < w * h; i++) light[i] = g[i] > t ? 1 : 0;
  // close small dark gaps (writing, lines) inside the sheet
  const c = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let on = 0; for (let dy = -R; dy <= R && !on; dy += R) for (let dx = -R; dx <= R; dx += R) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < w && yy < h && light[yy * w + xx]) { on = 1; break; } } c[y * w + x] = on; }
  const lab = new Int32Array(w * h), st = new Int32Array(w * h); let id = 0, best = 0, bn = 0;
  for (let p0 = 0; p0 < w * h; p0++) {
    if (!c[p0] || lab[p0]) continue; id++; let sp = 0, n = 0; st[sp++] = p0; lab[p0] = id;
    while (sp) { const p = st[--sp], x = p % w; n++; for (const q of [p - 1, p + 1, p - w, p + w]) { if (q < 0 || q >= w * h || (q === p - 1 && x === 0) || (q === p + 1 && x === w - 1)) continue; if (c[q] && !lab[q]) { lab[q] = id; st[sp++] = q; } } }
    if (n > bn) { bn = n; best = id; }
  }
  const out = new Uint8Array(w * h); for (let i = 0; i < w * h; i++) out[i] = lab[i] === best ? 1 : 0;
  return out;
}
// tilt of the writing from the letter pieces alone
function textSkew(t) {
  const pts = []; for (let y = 0; y < t.h; y++) for (let x = 0; x < t.w; x++) if (t.m[y * t.w + x]) pts.push(x, y);
  const score = a => { const r = a * Math.PI / 180, sn = Math.sin(r), cs = Math.cos(r), prof = new Float64Array(t.h * 2); for (let i = 0; i < pts.length; i += 2) { const yy = Math.round(pts[i + 1] * cs - (pts[i] - t.w / 2) * sn + t.h / 2); if (yy >= 0 && yy < prof.length) prof[yy]++; } let s = 0; for (let i = 0; i < prof.length; i++) s += prof[i] * prof[i]; return s; };
  let best = 0, bv = -1;
  for (let a = -12; a <= 12; a += 1) { const v = score(a); if (v > bv) { bv = v; best = a; } }
  for (let a = best - 0.75; a <= best + 0.75; a += 0.25) { const v = score(a); if (v > bv) { bv = v; best = a; } }
  return best;
}
// ---------- the slip's own look, to know the same piece of paper when it comes back ----------
// The writing (letter pieces only), cut to where the writing is and shrunk to a 32 x 16 grid of how much ink
// each cell has. The same slip photographed again gives nearly the same grid; another slip with the same cake,
// written by hand again, differs in where the strokes fall. Kept as numbers 0-15, one per cell.
export function slipPrint(t, segs) {
  if (!segs || !segs.length) return '';
  // only the main writing: small stray bits (tape, a corner of the next slip) would move the frame
  const big = Math.max(...segs.map(g => g.n)); segs = segs.filter(g => g.n >= big * 0.2);
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (const g of segs) { if (g.x0 < x0) x0 = g.x0; if (g.y0 < y0) y0 = g.y0; if (g.x1 > x1) x1 = g.x1; if (g.y1 > y1) y1 = g.y1; }
  const GW = 32, GH = 16, bw = x1 - x0 + 1, bh = y1 - y0 + 1, cell = new Float64Array(GW * GH);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (t.m[y * t.w + x]) cell[Math.min(GH - 1, Math.floor((y - y0) / bh * GH)) * GW + Math.min(GW - 1, Math.floor((x - x0) / bw * GW))]++;
  let mx = 0; for (const v of cell) if (v > mx) mx = v;
  let out = ''; for (const v of cell) out += Math.min(15, Math.round(v / (mx || 1) * 15)).toString(16);
  return out + ':' + Math.round(bw / bh * 100);
}
// 1 = the very same picture of writing, 0 = nothing alike. Blurs a little first, so a small shift doesn't count
export function printLike(a, b) {
  if (!a || !b) return 0;
  const [ga, ra] = a.split(':'), [gb, rb] = b.split(':');
  if (!ga || !gb || ga.length !== gb.length) return 0;
  const ar = Number(ra) || 0, br = Number(rb) || 0;
  if (Math.min(ar, br) / Math.max(ar, br, 1) < 0.75) return 0;        // the writing block has another shape
  const GW = 32, GH = ga.length / GW, A = new Float64Array(ga.length), B = new Float64Array(gb.length);
  const blur = (s, out) => { for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) { let v = 0, n = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= GW || yy >= GH) continue; const w = dx || dy ? 1 : 2; v += parseInt(s[yy * GW + xx], 16) * w; n += w; } out[y * GW + x] = v / n; } };
  blur(ga, A); blur(gb, B);
  let ma = 0, mb = 0; for (let i = 0; i < A.length; i++) { ma += A[i]; mb += B[i]; } ma /= A.length; mb /= B.length;
  let sab = 0, saa = 0, sbb = 0; for (let i = 0; i < A.length; i++) { const p = A[i] - ma, q = B[i] - mb; sab += p * q; saa += p * p; sbb += q * q; }
  return saa && sbb ? sab / Math.sqrt(saa * sbb) : 0;
}
// photo of a slip or a list sheet -> { img: upright and level, boxes: one per written line, in reading order
// (left column top to bottom, then the next column) }. Works from the letter pieces themselves, so the
// table, tape, a hand or the sheet's edges don't make lines
export function readingLines(img, turn) {
  const up = turn === undefined ? uprightSlip(img) : { img: turn90(img, turn), turn: ((turn % 4) + 4) % 4 }, a = textSkew(textMask(up.img, 800));
  const lev = Math.abs(a) >= 0.75 ? rotateImg(up.img, a) : up.img;
  const t = textMask(lev, 1600, true), s = small(lev, 1600), sheet = sheetMap(s.g, s.w, s.h), K = 1 / t.k;
  // only pieces well inside the sheet: its torn edge, tape and things lying next to it go
  const off = new Uint32Array((t.w + 1) * (t.h + 1));
  for (let y = 0; y < t.h; y++) { let a = 0; for (let x = 0; x < t.w; x++) { a += sheet[y * t.w + x] ? 0 : 1; off[(y + 1) * (t.w + 1) + x + 1] = off[y * (t.w + 1) + x + 1] + a; } }
  const offIn = (x0, y0, x1, y1) => { x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(t.w, x1); y1 = Math.min(t.h, y1); const W1 = t.w + 1; return off[y1 * W1 + x1] - off[y0 * W1 + x1] - off[y1 * W1 + x0] + off[y0 * W1 + x0]; };
  const mg = Math.max(4, Math.round(Math.min(t.w, t.h) * 0.015));
  let cs = t.comps.filter(c => sheet[((c.y0 + c.y1) >> 1) * t.w + ((c.x0 + c.x1) >> 1)] && offIn(c.x0 - mg, c.y0 - mg, c.x1 + mg + 1, c.y1 + mg + 1) === 0);
  if (!cs.length) return { img: lev, boxes: [], turn: up.turn, angle: a };
  const hs = cs.filter(c => c.n > 20).map(c => c.y1 - c.y0 + 1).sort((p, q) => p - q), med = Math.max(6, hs.length ? hs[hs.length >> 1] : 10);
  // a tall thin stroke (a tick, a bracket) or a long flat one (a rule, a line under a heading) is a mark,
  // not letters: it may join a line but doesn't stretch it
  const sws = cs.filter(c => c.n > 20).map(c => c.n / (c.x1 - c.x0 + c.y1 - c.y0 + 2)).sort((p, q) => p - q), sw = Math.max(1, sws.length ? sws[sws.length >> 1] : 2);
  const isMark = c => { const bw = c.x1 - c.x0 + 1, bh = c.y1 - c.y0 + 1; return (bh > med * 2.2 && c.n < (bw + bh) * sw * 1.4) || bh > med * 3.5 || (bw > med * 6 && bh < med * 0.9 && c.n < bw * sw * 2.5); };
  cs.forEach(c => { c.mark = isMark(c); });
  const body = cs.filter(c => !c.mark && c.n > 6).sort((p, q) => (p.y0 + p.y1) - (q.y0 + q.y1));
  const lines = [];
  for (const c of body) {
    const cy = (c.y0 + c.y1) / 2;
    const ch = c.y1 - c.y0 + 1;
    let hit = null, hd = Infinity;
    // a line keeps its own middle and letter height, so it can't creep down onto the next line
    for (const L of lines) { const d = Math.abs(cy - L.cy); if (d <= Math.max(Math.min(L.hh, med * 1.6), Math.min(ch, med * 1.6)) * 0.6 && d < hd) { hd = d; hit = L; } }
    if (hit) { hit.p.push(c); hit.y0 = Math.min(hit.y0, c.y0); hit.y1 = Math.max(hit.y1, c.y1); const k = hit.p.length; hit.cy += (cy - hit.cy) * (c.n / (hit.ink += c.n)); hit.hh += (ch - hit.hh) / k; }
    else lines.push({ y0: c.y0, y1: c.y1, cy, hh: ch, ink: c.n, p: [c] });
  }
  for (const c of cs) if (c.mark) {
    let bestL = null, bo = 0; for (const L of lines) { const o = Math.min(L.y1, c.y1) - Math.max(L.y0, c.y0); if (o > bo) { bo = o; bestL = L; } }
    if (bestL) bestL.p.push(c);
  }
  // pieces of one line that started apart (a tall capital, a low word) and sit side by side: join them
  for (let again = true; again;) {
    again = false; lines.sort((p, q) => p.cy - q.cy);
    for (let i = 0; i < lines.length && !again; i++) for (let j = i + 1; j < lines.length && !again; j++) {
      const A = lines[i], B = lines[j], o = Math.min(A.cy + A.hh / 2, B.cy + B.hh / 2) - Math.max(A.cy - A.hh / 2, B.cy - B.hh / 2);
      const xr = L => { let a = Infinity, b = -Infinity; for (const c of L.p) if (!c.mark) { if (c.x0 < a) a = c.x0; if (c.x1 > b) b = c.x1; } return [a, b]; };
      const [ax0, ax1] = xr(A), [bx0, bx1] = xr(B), gap = Math.max(ax0, bx0) - Math.min(ax1, bx1);
      const ro = Math.min(A.y1, B.y1) - Math.max(A.y0, B.y0), rh = Math.min(A.y1 - A.y0, B.y1 - B.y0) + 1;
      // same row and close side by side (columns stay apart)
      if ((o >= Math.min(A.hh, B.hh) * 0.5 && gap < med * 3) || (ro >= rh * 0.45 && gap < med * 1.5)) { A.p.push(...B.p); A.y0 = Math.min(A.y0, B.y0); A.y1 = Math.max(A.y1, B.y1); A.cy = (A.cy * A.ink + B.cy * B.ink) / (A.ink + B.ink); A.hh = Math.max(A.hh, B.hh); A.ink += B.ink; lines.splice(j, 1); again = true; }
    }
  }
  // split a line where there is a wide empty gap: two columns side by side
  const segs = [];
  for (const L of lines) {
    const p = L.p.filter(c => !c.mark).sort((q, r) => q.x0 - r.x0); let cur = null;
    for (const c of p) {
      if (cur && c.x0 - cur.x1 > Math.max(med * 3, (L.y1 - L.y0 + 1) * 2.5)) { segs.push(cur); cur = null; }
      if (!cur) cur = { x0: c.x0, x1: c.x1, y0: c.y0, y1: c.y1, n: 0, k: 0 };
      cur.x0 = Math.min(cur.x0, c.x0); cur.x1 = Math.max(cur.x1, c.x1); { cur.y0 = Math.min(cur.y0, c.y0); cur.y1 = Math.max(cur.y1, c.y1); } cur.n += c.n; cur.k++;
    }
    if (cur) segs.push(cur);
  }
  // a real line has some ink; specks don't. Thin pens leave little ink, so count it against the pen's stroke width too
  // (a short "1 kg" line: tall with the long g tail, wide enough, a few pieces)
  const good = segs.filter(g => g.x1 - g.x0 + 1 >= med * 0.8 && (g.n > med * med * 0.6 ||
    (g.n > Math.max(med * sw * 4, med * med * 0.25) && g.y1 - g.y0 + 1 >= med * 1.6 && g.x1 - g.x0 + 1 >= med * 2 && g.k >= 2)));
  // columns: segments whose left edges line up
  const W = t.w, colOf = g => good.filter(o => o.x0 < g.x0 - W * 0.12).length ? null : 0;
  good.sort((p, q) => p.x0 - q.x0); const cols = [];
  for (const g of good) { let c = cols.find(c => Math.abs(c.x - g.x0) < W * 0.12 || (g.x0 < c.r && g.x0 >= c.x)); if (!c) { c = { x: g.x0, r: g.x1, s: [] }; cols.push(c); } c.s.push(g); c.r = Math.max(c.r, g.x1); }
  void colOf;
  const order = []; cols.sort((p, q) => p.x - q.x).forEach((c, ci) => c.s.sort((p, q) => p.y0 - q.y0).forEach(g => { g.col = ci; order.push(g); }));
  const boxes = order.slice(0, MAX_LINES * 3).map(g => {
    const ph = Math.round((g.y1 - g.y0 + 1) * 0.3);
    const x = Math.max(0, Math.floor((g.x0 - ph) * K)), y = Math.max(0, Math.floor((g.y0 - ph) * K));
    return { x, y, w: Math.min(lev.width, Math.ceil((g.x1 + ph) * K)) - x, h: Math.min(lev.height, Math.ceil((g.y1 + ph) * K)) - y, col: g.col };
  });
  return { img: lev, boxes, turn: up.turn, angle: a, print: slipPrint(t, order) };
}
// whole photo -> the slip, levelled. crop=false keeps the whole picture (only levels it)
export function prepSlip(img, crop) {
  let out = img, cut = null;
  if (crop !== false) {
    const s = small(img, 240), pb = paperBox(s.g, s.w, s.h), k = s.k;
    if (pb) {
      const ins = Math.round(Math.min(pb.w, pb.h) * 0.02);
      const b = { x: Math.max(0, Math.floor((pb.x + ins) / k)), y: Math.max(0, Math.floor((pb.y + ins) / k)) };
      b.w = Math.min(img.width - b.x, Math.ceil((pb.w - 2 * ins) / k)); b.h = Math.min(img.height - b.y, Math.ceil((pb.h - 2 * ins) / k));
      if (b.w > 40 && b.h > 40) { out = cropImg(img, b); cut = { l: b.x > 2, t: b.y > 2, r: b.x + b.w < img.width - 2, b: b.y + b.h < img.height - 2 }; }
    }
  }
  // tilt is measured only on the paper: the table's edges and grain would pull it towards level
  const s2 = small(out, 500), m2 = inkMask(s2.g, s2.w, s2.h);
  if (cut) {
    const t2 = otsu(s2.g), R = Math.max(4, Math.round(Math.min(s2.w, s2.h) / 25)), W2 = s2.w + 1, I = new Float64Array(W2 * (s2.h + 1));
    for (let y = 0; y < s2.h; y++) { let acc = 0; for (let x = 0; x < s2.w; x++) { acc += s2.g[y * s2.w + x]; I[(y + 1) * W2 + x + 1] = I[y * W2 + x + 1] + acc; } }
    for (let y = 0; y < s2.h; y++) for (let x = 0; x < s2.w; x++) {
      if (!m2[y * s2.w + x]) continue;
      const x0 = Math.max(0, x - R), x1 = Math.min(s2.w, x + R + 1), y0 = Math.max(0, y - R), y1 = Math.min(s2.h, y + R + 1);
      const mean = (I[y1 * W2 + x1] - I[y0 * W2 + x1] - I[y1 * W2 + x0] + I[y0 * W2 + x0]) / ((y1 - y0) * (x1 - x0));
      if (mean <= t2) m2[y * s2.w + x] = 0;
    }
  }
  const a = skewAngle(m2, s2.w, s2.h);
  if (Math.abs(a) >= 0.75) out = rotateImg(out, a);
  if (cut) out = trimDark(out);
  return { img: out, paper: !!cut, cut: cut, angle: a };
}
// writing that runs off the cut edge means we cut through the slip (a shadow, not the table)
function cutThrough(p, boxes) {
  if (!p.cut || !boxes.length) return false;
  const W = p.img.width, H = p.img.height, ex = W * 0.012, ey = H * 0.012;
  const n = boxes.filter(b => (p.cut.l && b.x <= ex) || (p.cut.r && b.x + b.w >= W - ex) || (p.cut.t && b.y <= ey) || (p.cut.b && b.y + b.h >= H - ey)).length;
  return n >= 2 || n / boxes.length >= 0.4;
}
// photo -> { img: the levelled slip, boxes: one per written line }
export function slipLines(img) {
  const a = prepSlip(img, true), la = findLines(a.img);
  if (!a.paper || !cutThrough(a, la)) return { img: a.img, boxes: la, paper: a.paper, angle: a.angle };
  const b = prepSlip(img, false), lb = findLines(b.img);
  return lb.length >= la.length ? { img: b.img, boxes: lb, paper: false, angle: b.angle } : { img: a.img, boxes: la, paper: true, angle: a.angle };
}
// a line picture made clear for the reader: shadows evened out, ruled lines and specks taken away,
// paper white, ink dark, grey, with a white border
export function cleanCrop(img) {
  const { width: w, height: h } = img, g = grayOf(img);
  // paper level of each column (bright part), smoothed: evens out a shadow that falls across the line
  const col = new Float64Array(w), tmp = new Uint8Array(h);
  for (let x = 0; x < w; x++) { for (let y = 0; y < h; y++) tmp[y] = g[y * w + x]; const srt = Array.from(tmp).sort((p, q) => p - q); col[x] = srt[Math.floor(h * 0.8)]; }
  const R = Math.max(4, Math.round(h * 0.6)), bgc = new Float64Array(w);
  for (let x = 0; x < w; x++) { let m = 0; for (let k = Math.max(0, x - R); k <= Math.min(w - 1, x + R); k++) if (col[k] > m) m = col[k]; bgc[x] = Math.max(40, m); }
  const n = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) n[y * w + x] = Math.min(255, Math.round(g[y * w + x] / bgc[x] * 255));
  // keep only real writing (ruled lines and dust go), a little wider so thin strokes stay whole
  const m = dropRules(inkMask(n, w, h), w, h, false), keep = new Uint8Array(w * h), D = 2;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (m[y * w + x]) for (let dy = -D; dy <= D; dy++) for (let dx = -D; dx <= D; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < h && xx >= 0 && xx < w) keep[yy * w + xx] = 1; }
  let ink = 255; for (let i = 0; i < w * h; i++) if (m[i] && n[i] < ink) ink = n[i];
  const span = Math.max(40, 235 - ink);
  const pad = Math.max(6, Math.round(h * 0.12)), W = w + pad * 2, H = h + pad * 2, out = new Uint8ClampedArray(W * H * 4).fill(255);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!keep[y * w + x]) continue;
    let v = (n[y * w + x] - ink) / span; v = v < 0 ? 0 : v > 1 ? 1 : v; v = Math.round(255 * Math.pow(v, 1.3));
    const o = ((y + pad) * W + x + pad) * 4; out[o] = out[o + 1] = out[o + 2] = v;
  }
  return { data: out, width: W, height: H };
}

// rows with writing -> one box per written line
export function findLines(img) {
  const w = img.width, h = img.height, m = dropRules(inkMask(grayOf(img), w, h), w, h);
  const prof = new Float64Array(h);
  for (let y = 0; y < h; y++) { let s = 0; for (let x = 0; x < w; x++) s += m[y * w + x]; prof[y] = s; }
  const sm = new Float64Array(h);
  for (let y = 0; y < h; y++) { let s = 0, n = 0; for (let k = -2; k <= 2; k++) if (y + k >= 0 && y + k < h) { s += prof[y + k]; n++; } sm[y] = s / n; }
  const thr = Math.max(2, w * 0.004);
  let bands = [];
  for (let y = 0; y < h;) {
    if (sm[y] < thr) { y++; continue; }
    let e = y; while (e < h && sm[e] >= thr) e++;
    bands.push({ y0: y, y1: e }); y = e;
  }
  if (!bands.length) return [];
  const minH = Math.max(8, Math.round(h * 0.012));
  const hs = bands.map(b => b.y1 - b.y0).filter(v => v >= minH).sort((a, b) => a - b);
  const med = Math.max(minH, hs.length ? hs[Math.floor(hs.length / 2)] : minH);
  // join pieces of one line (dots, the top of a letter) that sit close together
  const joined = [];
  bands.forEach(b => {
    const p = joined[joined.length - 1];
    if (p && b.y0 - p.y1 < med * 0.35 && (b.y1 - b.y0 < med * 0.5 || p.y1 - p.y0 < med * 0.5)) p.y1 = b.y1; else joined.push({ y0: b.y0, y1: b.y1 });
  });
  // split two lines that touch, at the emptiest row
  const split = [];
  joined.forEach(b => {
    const stack = [b];
    while (stack.length) {
      const c = stack.pop(), ht = c.y1 - c.y0;
      if (ht > med * 3) {
        let best = -1, bv = Infinity;
        for (let y = c.y0 + Math.round(med * 0.6); y < c.y1 - Math.round(med * 0.6); y++) if (sm[y] < bv) { bv = sm[y]; best = y; }
        if (best > 0) { stack.push({ y0: best, y1: c.y1 }, { y0: c.y0, y1: best }); continue; }
      }
      split.push(c);
    }
  });
  split.sort((a, b) => a.y0 - b.y0);
  const out = [];
  split.forEach(b => {
    const col = new Float64Array(w); let ink = 0;
    for (let y = b.y0; y < b.y1; y++) for (let x = 0; x < w; x++) if (m[y * w + x]) { col[x]++; ink++; }
    // left and right edge of the writing: skip a few stray dots at the sides
    const cut = ink * 0.015; let x0 = 0, x1 = w - 1, acc = 0;
    while (x0 < w - 1 && (acc += col[x0]) <= cut) x0++;
    acc = 0; while (x1 > 0 && (acc += col[x1]) <= cut) x1--;
    const ht = b.y1 - b.y0;
    if (ht < Math.max(6, med * 0.3) || ink < ht * 3 || x1 - x0 < ht * 0.8) return;   // a speck, not writing
    const pad = Math.round(ht * 0.25);
    out.push({ x: Math.max(0, x0 - pad), y: Math.max(0, b.y0 - pad), w: Math.min(w, x1 + pad + 1) - Math.max(0, x0 - pad), h: Math.min(h, b.y1 + pad) - Math.max(0, b.y0 - pad) });
  });
  return out.slice(0, MAX_LINES);
}

// ---------- 2. what the model read -> clean text ----------
export function cleanText(t) {
  let s = String(t || '').replace(/[|_~`"“”‘’]/g, ' ');
  s = s.replace(/\s[-–—=:]+\s/g, ' ');                                   // "1 kg - 4" -> "1 kg 4"
  s = s.replace(/(\d|kg|gm|\bg)\s*[-–—=]+\s*(?=\d)/gi, '$1 ');            // "1/2kg-2" -> "1/2kg 2"
  s = s.replace(/(^|\s)[lI](?=\s*(kg|k\.g|gm|g)\b)/gi, '$11');           // "l kg" read for "1 kg"
  s = s.replace(/\b(?=[0-9oO]*[0-9])[0-9oO]+(?=\s*(kg|gm|g)\b)/gi, m => m.replace(/[oO]/g, '0'));   // "5oo gm"
  s = s.replace(/(\d)\s*[,.]\s*(?=\d{3}\b)/g, '$1');
  s = fixWeight(s);
  s = s.replace(/(^|\s)[(\[{cC]?\s*m[o0]d[eoa]?[l1I|!]\s*[)\]}]?\.?(?=\s|$)/g, '$1model ');   // "(model)" read as "Cmodel)", "mode!"
  return s.replace(/\s+/g, ' ').replace(/^[\s.,:;\-–]+|[\s.,:;\-–]+$/g, '').trim();
}

// handwritten "½ kg" / "1/2 kg" / "1 kg" often come back a little wrong ("Ya kg", "1/a lg", "% kg", "1 kq"):
// put them back as "1/2 kg" / "1 kg" before the menu reader sees them
const KGISH = '(?:kgs?|k\\.g|kq|kj|ky|k9|kc|kcg|lg|lq|ig|1g|leg|lcg|lag|lig|log|lkg|hg|xg|rg|ks|ka|k)';
const HALFISH = '(?:½|[1li|]\\s*\\/\\s*[2za]|[yv]\\s*[2z]|ya|va|%|12)';
export function fixWeight(t) {
  let s = String(t || '');
  s = s.replace(new RegExp('(^|\\s)' + HALFISH + '\\s*' + KGISH + '(?=\\s|$|[.,)])', 'gi'), '$1 1/2 kg ');
  s = s.replace(new RegExp('(^|\\s)([1-5]|[li])\\s*' + KGISH + '(?=\\s|$|[.,)])', 'gi'), (m, a, d) => a + ' ' + (/[li]/i.test(d) ? '1' : d) + ' kg ');
  return s.replace(/\s+/g, ' ').trim();
}
// a name read a little wrong ("Butterscot In", "Blueberry Chese") -> the closest menu cake, only when it is clearly that one
function lev(a, b) {
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
const letters = t => String(t || '').toLowerCase().replace(/[^a-z]/g, '');
export function menuGuess(name, L) {
  const words = String(name || '').replace(/[^a-z\s]/gi, ' ').trim().split(/\s+/).filter(Boolean);
  const tries = [];
  for (let k = words.length; k >= 1; k--) { const t = letters(words.slice(0, k).join('')); if (t.length >= 5) tries.push(t); if (words[k - 1] && words[k - 1].length > 3) break; }
  if (!tries.length) return '';
  const score = m => {
    const mm = letters(m); let best = 0;
    tries.forEach(t => {
      let p = 0; while (p < t.length && p < mm.length && t[p] === mm[p]) p++;
      const pre = p >= 6 && p / mm.length >= 0.8 ? p / mm.length : 0;                                     // "butterscot" of "butterscotch"
      const whole = 1 - lev(t, mm) / Math.max(t.length, mm.length);
      const head = t.length > mm.length ? 1 - lev(t.slice(0, mm.length), mm) / mm.length - 0.05 : 0;   // extra letters read at the end
      best = Math.max(best, pre, whole, head);
    });
    return best;
  };
  const ranked = Object.keys((L && L.PRICES) || {}).map(m => [m, score(m)]).sort((a, b) => b[1] - a[1]);
  if (!ranked.length || ranked[0][1] < 0.75 || (ranked[1] && ranked[0][1] - ranked[1][1] < 0.1)) return '';
  return ranked[0][0];
}

// a name read badly ("Infinite dufillp" for "White truffle"): the menu cake whose words fit best, word by word.
// Only a hint: the line is still marked to check, with what was read shown next to it.
function semi(w, t) {
  const m = w.length, n = t.length; let p = new Array(n + 1).fill(0);
  for (let i = 1; i <= m; i++) { const c = [i]; for (let j = 1; j <= n; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (w[i - 1] === t[j - 1] ? 0 : 1)); p = c; }
  return Math.min(...p);
}
export function menuHint(name, L) {
  const t = letters(name); if (t.length < 5) return '';
  const fit = m => {
    const ws = m.toLowerCase().split(/\s+/).map(letters).filter(w => w && w !== 'cake'); if (!ws.length) return 0;
    let tot = 0, sum = 0; for (const w of ws) { sum += w.length * Math.max(0, 1 - semi(w, t) / w.length); tot += w.length; }
    return sum / tot * (0.75 + 0.25 * Math.min(1, tot / t.length));
  };
  // every word of the cake must show in what was read ("White" alone is not White Chip: "chip" is not there)
  const each = m => m.toLowerCase().split(/\s+/).map(letters).filter(w => w && w !== 'cake').every(w => { const d = semi(w, t); return w.length - d >= 3 || 1 - d / w.length >= 0.75; });
  const ranked = Object.keys((L && L.PRICES) || {}).map(m => [m, fit(m)]).sort((a, b) => b[1] - a[1]);
  if (!ranked.length || ranked[0][1] < 0.45 || (ranked[1] && ranked[0][1] - ranked[1][1] < 0.05) || !each(ranked[0][0])) return '';
  return ranked[0][0];
}

// ---------- 3. text lines -> the slip lines the app already understands ----------
// a menu cake read clearly is "sure"; anything else is shown as written and marked for a check
const KIND_OF = c => /cup\s*cake/i.test(c.cake || '') ? 'cupcake' : /pastr/i.test(c.cake || '') ? 'pastry' : (c.other && !(c.weight > 0)) ? 'other' : 'cake';
const HEAD = /^(total|grand total|name|date|ph|phone|mob|mobile|no|sl|s\.?no|slip|order|bill|shop|branch|customer|cust|advance|adv|amount|amt|rs|balance|bal|sign|signature|time|address|addr|delivery|note|qty|item|items)\b/i;
export function toLines(texts, L) {
  const out = [];
  texts.forEach(raw => {
    const t = cleanText(raw);
    if ((t.match(/[a-z]/gi) || []).length < 3) return;       // a lone number or a scribble
    if (HEAD.test(t) && !/\d\s*(kg|gm|g)\b|\b(half|1\/2)\b/i.test(t)) return;   // the slip's own headings: total, name, date, phone…
    (L.parseTyped(t, 'production') || []).forEach(c => {
      if (!c || (!c.cake && !(c.name || '').trim())) return;
      const menu = !!c.cake && !c.other;
      const sure = menu && c.state === 'ok' ? 0.9 : 0.5;
      out.push({ name: c.cake || c.name, kind: KIND_OF(c), kg: c.weight || 0, qty: c.qty || 1, model: !!c.model, crossed: false, time: '', sure: sure, raw: t });
    });
  });
  return out;
}

// ---------- 3b. a whole slip or counter list -> cakes only ----------
// time and date are not read (the user's rule): "5 pm", "(6:30 pm)", "17/12", "30/11/26" are dropped.
// A small slip has the name on one line and its weight on the next: they are joined into one cake.
// A counter list has size headings (1 kg, ½ kg, Cup cake, Pastries): every cake under a heading takes that
// size; lines with no heading above them are not counted.
const TIME = /\(?\s*\b\d{1,2}(\s*[:.;]\s*\d{2})?\s*[.:]?\s*(a\.?\s?m|p\.?\s?m)\b\.?\s*\)?/gi;
const DATE = /\b\d{1,2}\s*[\/.\-]\s*\d{1,2}\s*[\/.\-]\s*\d{2,4}\b/g;
const SIZE_HEAD = [
  [/^\(?\s*(1\s*\/\s*2|½|y2|v2|half)\s*-?\s*(kg|k\.?g|kilo)?\s*\)?$/i, '500 gm', 'cake'],
  [/^\(?\s*(1|one|l|i)\s*-?\s*(kg|k\.?g|kilo)\s*\)?$/i, '1 kg', 'cake'],
  [/^\(?\s*(2|two)\s*-?\s*(kg|k\.?g|kilo)\s*\)?$/i, '2 kg', 'cake'],
  [/^\(?\s*(3|three)\s*-?\s*(kg|k\.?g|kilo)\s*\)?$/i, '3 kg', 'cake'],
  [/^\(?\s*cup\s*-?\s*cakes?\s*\)?$/i, 'cup cake', 'cupcake'],
  [/^\(?\s*pastr(y|ies|is|ys)\s*\)?$/i, 'pastry', 'pastry']
];
function headOf(t) { for (const h of SIZE_HEAD) if (h[0].test(t)) return { size: h[1], kind: h[2] }; return null; }
function dropTimeDate(t) {
  return String(t || '').replace(DATE, ' ').replace(TIME, ' ').replace(/\(\s*(counter\s*list|list)\s*\)/gi, ' ').replace(/\(\s*\)/g, ' ').replace(/\s+/g, ' ').trim();
}
const WEIGHTISH = /^[\s(]*(\d+(\s*\/\s*\d+)?|½|y2|v2|half|l|i)?\s*(kg|k\.?g|kilo|gm|g|gms|grams?)?\s*(model)?\s*[)\s]*([x×*]?\s*\d{1,2})?[\s)]*$/i;
function item(L, text, sure0) {
  const out = [];
  let cs = L.parseTyped(text, 'production') || [], guess = false;
  // one line, not read as a menu cake: try the closest menu name with the same weight and count
  if (cs.length === 1 && cs[0] && (!cs[0].cake || cs[0].other) && !/cup\s*cake|pastr/i.test(text)) {
    const c = cs[0], nm = String(c.name || '').trim(), strong = menuGuess(nm || text, L), g = strong || menuHint(nm || text, L);
    if (g) {
      const i = nm ? text.toLowerCase().indexOf(nm.toLowerCase()) : -1;
      const rest = i >= 0 ? text.slice(0, i) + ' ' + text.slice(i + nm.length) : text.replace(/^[a-z\s]+/i, ' ');
      const cs2 = L.parseTyped((g + ' ' + rest).replace(/\s+/g, ' ').trim(), 'production') || [];
      if (cs2.length === 1 && cs2[0].cake === g) { cs = cs2; sure0 = strong ? 0.75 : 0.5; guess = !strong; }
      else if (cs2.length === 1 && (cs2[0].cands || [])[0] === g) { cs = [Object.assign({}, cs2[0], { cake: g, other: false })]; guess = !strong; }   // weight not read: name it, still ask to check
    }
  }
  cs.forEach(c => {
    if (!c || (!c.cake && !(c.name || '').trim())) return;
    const menu = !!c.cake && (!c.other || /cup\s*cake|pastr/i.test(c.cake));
    if (letters(c.cake || c.name).length < 3) return;                                   // "'" , "jig"-size scraps
    if (!menu && !guess && !(c.weight > 0) && !/cup\s*cake|pastr/i.test(text)) return;   // not a menu cake and no weight: floor, lid, chair…
    out.push({ name: c.cake || c.name, kind: KIND_OF(c), kg: c.weight || 0, qty: c.qty || 1, model: !!c.model, crossed: false, time: '', sure: menu && c.state === 'ok' ? (sure0 || 0.9) : 0.5, raw: text.slice(0, 60), guess: guess });
  });
  return out;
}
export function readCakes(texts, L, boxes) {
  const rows = texts.map((raw, i) => ({ t: dropTimeDate(cleanText(raw)), col: boxes && boxes[i] ? boxes[i].col || 0 : 0 })).filter(r => r.t);
  // a list sheet, not a slip whose second line is just "1 kg": two size headings, or one heading with
  // several "name - count" lines
  const heads = rows.filter(r => headOf(r.t)).length, counted = rows.filter(r => !headOf(r.t) && /[a-z]{3}.*?[\s\-–—=.:]\d{1,2}\s*[\s\-–—.✓✔×xX]*$/i.test(r.t)).length;
  const list = heads >= 2 || (heads === 1 && counted >= 3);
  const lines = [], noSize = [];
  if (list) {
    let cur = null, col = -1;
    rows.forEach(r => {
      if (r.col !== col) { col = r.col; cur = null; }            // a new column starts with no size until its heading
      const h = headOf(r.t); if (h) { cur = h; return; }
      const name = r.t.replace(/^[\s\-–—.,:;*•✓✔×xX]+|[\s\-–—.,:;*•✓✔×X]+$/g, '');
      if ((name.match(/[a-z]/gi) || []).length < 3 || (HEAD.test(name) && !/\d/.test(name))) return;
      if (!cur) { noSize.push(name); return; }
      const m = name.match(/^(.*?)[\s\-–—=.:]*([0-9]{1,2})\s*[\s\-–—.✓✔×xX]*$/), nm = m ? m[1] : name, q = m ? m[2] : '1';
      if ((nm.match(/[a-z]/gi) || []).length < 3 || q === '0' || q === '00') return;   // "- 0": none needed
      const text = cur.kind === 'cake' ? nm + ' ' + cur.size + ' ' + q : nm + ' ' + cur.size + ' ' + q;
      item(L, text).forEach(x => lines.push(x));
    });
  } else {
    // small slip: a line with letters starts a cake, a line with only a weight / "model" / a number joins it
    let pend = '', lead = '';
    const flush = () => { if (pend) item(L, (pend + ' ' + lead).trim()).forEach(x => lines.push(x)); pend = ''; lead = ''; };
    rows.forEach(r => {
      const t = r.t.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim(); if (!t) return;
      if (HEAD.test(t) && !/\d\s*(kg|gm|g)\b|\b(half|1\/2)\b/i.test(t)) return;
      if (WEIGHTISH.test(t) || /^model\b/i.test(t)) { if (pend) pend += ' ' + t; else lead += ' ' + t; return; }
      if ((t.match(/[a-z]/gi) || []).length < 3) return;
      const one = L.parseTyped(t, 'production') || [];
      // a whole cake on one line ("Black forest 1 kg") stands alone; a bare name waits for its weight
      if (pend) flush(); pend = t;
      if (one.length && one.every(c => c.cake && c.weight > 0)) flush();
    });
    flush();
  }
  return { lines, noSize, list };
}

// ---------- the model runs in a helper (scan-worker.mjs), downloaded once, then kept on the phone ----------
export function onProgress(cb) { progressCb = cb; }
let worker = null, nextId = 1;
const waiting = {};
function helper() {
  if (worker) return worker;
  worker = new Worker(new URL('./scan-worker.mjs', import.meta.url), { type: 'module' });
  worker.onmessage = ev => {
    const d = ev.data || {};
    if (d.type === 'progress') { if (progressCb) progressCb(d.pct); return; }
    const w = waiting[d.id]; if (!w) return; delete waiting[d.id];
    if (d.type === 'done') w.res(d.texts || []); else w.rej(new Error('Could not load the slip reader. Check the internet once and try again.'));
  };
  worker.onerror = () => {
    Object.keys(waiting).forEach(k => { waiting[k].rej(new Error('Could not load the slip reader. Check the internet once and try again.')); delete waiting[k]; });
    try { worker.terminate(); } catch (e) { } worker = null;
  };
  return worker;
}
function readCrops(crops) {
  return new Promise((res, rej) => {
    const id = nextId++; waiting[id] = { res, rej };
    helper().postMessage({ id, crops }, crops.map(c => c.data));
  });
}

function loadImg(b64, mime) {
  return new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = () => rej(new Error('Could not read the photo'));
    im.src = 'data:' + (mime || 'image/jpeg') + ';base64,' + b64;
  });
}

// start downloading / loading the reader now, so the first slip is read without waiting
export function warm() { return readCrops([]).catch(() => { }); }

// b64 photo -> { lines: cakes found, noSize: list lines with no size heading, print: the slip's look }
export async function readSlip(b64, L, mime) {
  const im = await loadImg(b64, mime);
  const k = Math.min(1, 1600 / Math.max(im.width, im.height)), c = document.createElement('canvas');
  c.width = Math.round(im.width * k); c.height = Math.round(im.height * k);
  const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(im, 0, 0, c.width, c.height);
  const photo = x.getImageData(0, 0, c.width, c.height);
  const once = async rl => {
    if (!rl.boxes.length) return { lines: [], noSize: [], texts: [] };
    const crops = rl.boxes.map(b => { const d = cleanCrop(cropImg(rl.img, b)); return { data: d.data.buffer, width: d.width, height: d.height }; });
    const texts = await readCrops(crops), r = readCakes(texts, L, rl.boxes);
    return { lines: r.lines, noSize: r.noSize, texts: texts };
  };
  let rl = readingLines(photo), r = await once(rl);
  // nothing from the menu: the slip may be upside down - read it the other way round once
  if (rl.boxes.length && !r.lines.some(l => l.sure >= 0.6)) {
    const rl2 = readingLines(photo, rl.turn + 2), r2 = await once(rl2);
    if (r2.lines.filter(l => l.sure >= 0.6).length > r.lines.filter(l => l.sure >= 0.6).length) { rl = rl2; r = r2; }
  }
  return { lines: r.lines, noSize: r.noSize, texts: r.texts, print: rl.print };
}
