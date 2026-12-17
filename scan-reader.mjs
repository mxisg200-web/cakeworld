// Reads a photo of a handwritten slip on the phone itself: no Google, no paid service, nothing to buy.
// 1. find the written lines in the photo (our own code, below)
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
export function dropRules(m, w, h) {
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
      if (ht > med * 2.2) {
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
  s = s.replace(/(^|\s)[lI](?=\s*(kg|k\.g|gm|g)\b)/gi, '$11');           // "l kg" read for "1 kg"
  s = s.replace(/\b(?=[0-9oO]*[0-9])[0-9oO]+(?=\s*(kg|gm|g)\b)/gi, m => m.replace(/[oO]/g, '0'));   // "5oo gm"
  s = s.replace(/(\d)\s*[,.]\s*(?=\d{3}\b)/g, '$1');
  return s.replace(/\s+/g, ' ').replace(/^[\s.,:;\-–]+|[\s.,:;\-–]+$/g, '').trim();
}

// ---------- 3. text lines -> the slip lines the app already understands ----------
// a menu cake read clearly is "sure"; anything else is shown as written and marked for a check
const KIND_OF = c => /cup\s*cake/i.test(c.cake || '') ? 'cupcake' : /pastr/i.test(c.cake || '') ? 'pastry' : (c.other && !(c.weight > 0)) ? 'other' : 'cake';
export function toLines(texts, L) {
  const out = [];
  texts.forEach(raw => {
    const t = cleanText(raw);
    if ((t.match(/[a-z]/gi) || []).length < 3) return;       // a lone number or a scribble
    (L.parseTyped(t, 'production') || []).forEach(c => {
      if (!c || (!c.cake && !(c.name || '').trim())) return;
      const menu = !!c.cake && !c.other;
      const sure = menu && c.state === 'ok' ? 0.9 : 0.5;
      out.push({ name: c.cake || c.name, kind: KIND_OF(c), kg: c.weight || 0, qty: c.qty || 1, model: !!c.model, crossed: false, time: '', sure: sure, raw: t });
    });
  });
  return out;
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

// b64 photo -> { lines: [...] } in the same shape the old reading service gave
export async function readSlip(b64, L, mime) {
  const im = await loadImg(b64, mime);
  const k = Math.min(1, 1400 / Math.max(im.width, im.height)), c = document.createElement('canvas');
  c.width = Math.round(im.width * k); c.height = Math.round(im.height * k);
  const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(im, 0, 0, c.width, c.height);
  const boxes = findLines(x.getImageData(0, 0, c.width, c.height));
  if (!boxes.length) return { lines: [], texts: [] };
  const crops = boxes.map(b => { const d = x.getImageData(b.x, b.y, b.w, b.h); return { data: d.data.buffer, width: b.w, height: b.h }; });
  const texts = await readCrops(crops);
  return { lines: toLines(texts, L), texts: texts };
}
