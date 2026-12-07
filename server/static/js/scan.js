// Bildbearbeitung im Gerät (auch offline): Drehen, Blatt erkennen, entzerren.
// Keine Texterkennung – es geht nur um das Papier im Foto.

export async function loadBitmap(blob) {
  // createImageBitmap berücksichtigt die EXIF-Ausrichtung von Handyfotos
  try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch (_) { /* älterer Browser */ }
  return await new Promise((res, rej) => {
    const u = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(u); res(img); };
    img.onerror = () => { URL.revokeObjectURL(u); rej(new Error('Bild nicht lesbar')); };
    img.src = u;
  });
}

const dims = b => [b.naturalWidth || b.width, b.naturalHeight || b.height];

function toBlob(canvas, type, q) {
  return new Promise((res, rej) => canvas.toBlob(b => b ? res(b) : rej(new Error('Bild nicht speicherbar')), type, q));
}

function outType(mime) { return mime === 'image/png' ? 'image/png' : 'image/jpeg'; }

// ------------------------------------------------------------------ Drehen
export async function rotateBlob(blob, deg) {
  const bmp = await loadBitmap(blob);
  const [w, h] = dims(bmp);
  const d = ((deg % 360) + 360) % 360;
  const c = document.createElement('canvas');
  c.width = d % 180 ? h : w;
  c.height = d % 180 ? w : h;
  const g = c.getContext('2d');
  g.translate(c.width / 2, c.height / 2);
  g.rotate(d * Math.PI / 180);
  g.drawImage(bmp, -w / 2, -h / 2);
  const out = await toBlob(c, outType(blob.type), 0.92);
  return { blob: out, w: c.width, h: c.height };
}

// ------------------------------------------------------------------ Blatt erkennen
// Ergebnis: vier Ecken [oben links, oben rechts, unten rechts, unten links] in Bildpixeln, oder null.
export function detectDocument(bmp) {
  const [W, H] = dims(bmp);
  const S = 360 / Math.max(W, H);
  const w = Math.max(8, Math.round(W * S)), h = Math.max(8, Math.round(H * S));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(bmp, 0, 0, w, h);
  const px = g.getImageData(0, 0, w, h).data;
  const n = w * h;

  // „Papier-Wert“: hell und farblos (unterscheidet weißes Blatt von hellem Holztisch)
  const v = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = px[i * 4], gg = px[i * 4 + 1], b = px[i * 4 + 2];
    const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
    v[i] = 0.299 * r + 0.587 * gg + 0.114 * b - 0.9 * (mx - mn);
  }
  const vb = boxBlur(v, w, h, 2);

  let best = null;
  for (const bias of [0, 12, -12, 24]) {
    const thr = otsu(vb) + bias;
    const q = quadFromMask(vb, w, h, thr);
    if (q && (!best || q.score > best.score)) best = q;
  }
  if (!best || best.score < 0.5) return null;
  // minimal nach innen, damit kein dunkler Tischrand im Ergebnis bleibt
  const q = best.quad, cx = q.reduce((t, p) => t + p[0], 0) / 4, cy = q.reduce((t, p) => t + p[1], 0) / 4;
  return order(q.map(([x, y]) => [(x + (cx - x) * 0.012) / S, (y + (cy - y) * 0.012) / S]));
}

function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let s = 0, cnt = 0;
    for (let x = -r; x < w; x++) {
      if (x + r < w) { s += src[y * w + x + r]; cnt++; }
      if (x - r - 1 >= 0) { s -= src[y * w + x - r - 1]; cnt--; }
      if (x >= 0) tmp[y * w + x] = s / cnt;
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0, cnt = 0;
    for (let y = -r; y < h; y++) {
      if (y + r < h) { s += tmp[(y + r) * w + x]; cnt++; }
      if (y - r - 1 >= 0) { s -= tmp[(y - r - 1) * w + x]; cnt--; }
      if (y >= 0) out[y * w + x] = s / cnt;
    }
  }
  return out;
}

function otsu(v) {
  const hist = new Float64Array(256);
  for (const x of v) hist[Math.max(0, Math.min(255, Math.round(x)))]++;
  const total = v.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sB = 0, wB = 0, best = 0, thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sB += t * hist[t];
    const mB = sB / wB, mF = (sum - sB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = t; }
  }
  return thr;
}

function quadFromMask(v, w, h, thr) {
  // größte zusammenhängende helle Fläche
  const n = w * h;
  const lab = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  let bestLab = -1, bestSize = 0, bestTouch = 0;
  let cur = 0;
  for (let s = 0; s < n; s++) {
    if (lab[s] !== -1 || v[s] < thr) continue;
    let sp = 0, size = 0, touch = 0;
    stack[sp++] = s; lab[s] = cur;
    while (sp) {
      const p = stack[--sp];
      size++;
      const x = p % w, y = (p / w) | 0;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touch++;
      if (x > 0 && lab[p - 1] === -1 && v[p - 1] >= thr) { lab[p - 1] = cur; stack[sp++] = p - 1; }
      if (x < w - 1 && lab[p + 1] === -1 && v[p + 1] >= thr) { lab[p + 1] = cur; stack[sp++] = p + 1; }
      if (y > 0 && lab[p - w] === -1 && v[p - w] >= thr) { lab[p - w] = cur; stack[sp++] = p - w; }
      if (y < h - 1 && lab[p + w] === -1 && v[p + w] >= thr) { lab[p + w] = cur; stack[sp++] = p + w; }
    }
    if (size > bestSize) { bestSize = size; bestLab = cur; bestTouch = touch; }
    cur++;
  }
  if (bestLab < 0 || bestSize < n * 0.12) return null;
  // Rand des Bereichs: je Zeile linker und rechter Punkt
  const pts = [];
  for (let y = 0; y < h; y++) {
    let l = -1, r = -1;
    for (let x = 0; x < w; x++) if (lab[y * w + x] === bestLab) { if (l < 0) l = x; r = x; }
    if (l >= 0) { pts.push([l, y]); if (r !== l) pts.push([r + 1, y]); }
  }
  const hull = convexHull(pts);
  if (hull.length < 4) return null;
  const quad = maxQuad(hull);
  const qa = polyArea(quad);
  if (qa < n * 0.15) return null;
  const fill = bestSize / qa;                  // ein Blatt füllt sein Viereck fast ganz aus
  const coverage = qa / n;
  if (coverage > 0.97) return null;            // ganzes Bild – nichts zu zuschneiden
  const borderShare = bestTouch / (2 * (w + h));
  let score = Math.min(1, fill) * (1 - Math.max(0, borderShare - 0.15) * 2);
  if (!convexQuad(quad) || minAngle(quad) < 35) score = 0;
  // Ecken am Bildrand: kein ganzes Blatt im Bild (z. B. heller Streifen über die ganze Breite)
  const m = 0.015 * Math.max(w, h);
  const onEdge = quad.filter(([x, y]) => x < m || y < m || x > w - m || y > h - m).length;
  if (onEdge >= 2) score = 0;
  return { quad, score };
}

function convexHull(pts) {
  pts = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const p of pts) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
  for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}

function polyArea(q) {
  let a = 0;
  for (let i = 0; i < q.length; i++) { const p = q[i], r = q[(i + 1) % q.length]; a += p[0] * r[1] - r[0] * p[1]; }
  return Math.abs(a) / 2;
}

// Viereck mit größter Fläche aus den Punkten der konvexen Hülle (Ecken in Hüllen-Reihenfolge)
function maxQuad(hull) {
  const m = hull.length;
  const ext = [
    (p) => p[0] + p[1], (p) => -p[0] + p[1], (p) => -p[0] - p[1], (p) => p[0] - p[1],
  ].map(f => { let bi = 0; for (let i = 1; i < m; i++) if (f(hull[i]) < f(hull[bi])) bi = i; return bi; });
  let idx = [...new Set(ext)].sort((a, b) => a - b);
  while (idx.length < 4) { // Ecken aufüllen
    for (let i = 0; i < m && idx.length < 4; i++) if (!idx.includes(i)) idx.push(i);
    idx.sort((a, b) => a - b);
  }
  const area = ids => polyArea(ids.map(i => hull[i]));
  let best = area(idx), improved = true, rounds = 0;
  while (improved && rounds++ < 50) {
    improved = false;
    for (let k = 0; k < 4; k++) {
      const lo = idx[(k + 3) % 4], hi = idx[(k + 1) % 4];
      // Kandidaten zwischen Nachbarecken (zyklisch)
      for (let i = (lo + 1) % m; i !== hi; i = (i + 1) % m) {
        const t = idx.slice(); t[k] = i;
        const a = area(t);
        if (a > best + 1e-6) { best = a; idx = t; improved = true; }
      }
    }
  }
  return idx.map(i => hull[i]);
}

function convexQuad(q) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const z = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(z) < 1e-9) return false;
    if (!sign) sign = Math.sign(z); else if (Math.sign(z) !== sign) return false;
  }
  return true;
}

function minAngle(q) {
  let mn = 180;
  for (let i = 0; i < 4; i++) {
    const a = q[(i + 3) % 4], b = q[i], c = q[(i + 1) % 4];
    const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
    const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) || 1);
    mn = Math.min(mn, Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI);
  }
  return mn;
}

// Ecken sortieren: oben links, oben rechts, unten rechts, unten links
export function order(q) {
  const cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const byAng = q.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  let start = 0;
  for (let i = 1; i < 4; i++) if (byAng[i][0] + byAng[i][1] < byAng[start][0] + byAng[start][1]) start = i;
  return [0, 1, 2, 3].map(k => byAng[(start + k) % 4]);
}

// ------------------------------------------------------------------ Entzerren
function homography(src, dst) {
  // Abbildung dst -> src (für jedes Ausgabepixel die Stelle im Foto)
  const A = [], bb = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = dst[i], [u, v] = src[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); bb.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); bb.push(v);
  }
  // Gauß-Elimination
  for (let c = 0; c < 8; c++) {
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]]; [bb[c], bb[p]] = [bb[p], bb[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k];
      bb[r] -= f * bb[c];
    }
  }
  const hh = bb.map((v, i) => v / A[i][i]);
  return [...hh, 1];
}

// Echtes Seitenverhältnis (Breite/Höhe) des Blatts aus der Perspektive schätzen
// (Zhang & He, „Whiteboard scanning“; Bildmitte als Hauptpunkt). null = nicht bestimmbar.
export function aspectRatio(quad, W, H) {
  const [tl, tr, br, bl] = quad.map(([x, y]) => [x - W / 2, y - H / 2, 1]);
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const m1 = tl, m2 = tr, m3 = bl, m4 = br;
  const c14 = cross(m1, m4);
  const k2 = dot(c14, m3) / dot(cross(m2, m4), m3);
  const k3 = dot(c14, m2) / dot(cross(m3, m4), m2);
  const n2 = m2.map((v, i) => k2 * v - m1[i]);
  const n3 = m3.map((v, i) => k3 * v - m1[i]);
  let r;
  if (Math.abs(n2[2] * n3[2]) < 1e-9) {
    r = Math.sqrt((n2[0] ** 2 + n2[1] ** 2) / (n3[0] ** 2 + n3[1] ** 2));
  } else {
    const f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
    if (!(f2 > 0)) return null;
    const f = Math.sqrt(f2);
    if (f < 0.3 * Math.max(W, H) || f > 6 * Math.max(W, H)) return null;   // unplausible Brennweite
    r = Math.sqrt((n2[0] ** 2 / f2 + n2[1] ** 2 / f2 + n2[2] ** 2) / (n3[0] ** 2 / f2 + n3[1] ** 2 / f2 + n3[2] ** 2));
  }
  return isFinite(r) && r > 0.1 && r < 10 ? r : null;
}

// Seitenverhältnis: aus der Perspektive, sonst aus den Kantenlängen (fast frontal fotografiert)
export function estimateRatio(quad, W, H) {
  const [tl, tr, br, bl] = quad;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  return aspectRatio(quad, W, H) || Math.max(dist(tl, tr), dist(bl, br)) / Math.max(dist(tl, bl), dist(tr, br));
}

export async function warpDocument(blob, quad, { enhance = false, maxSide = 2400 } = {}) {
  const bmp = await loadBitmap(blob);
  const [W, H] = dims(bmp);
  const [tl, tr, br, bl] = quad;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let ow = Math.max(dist(tl, tr), dist(bl, br)), oh = Math.max(dist(tl, bl), dist(tr, br));
  let r = estimateRatio(quad, W, H);
  // A4/A5/A3 (1:√2) einrasten, wenn es nahe dran ist
  const A = Math.SQRT1_2;
  if (Math.abs(r - A) / A < 0.07) r = A; else if (Math.abs(r - 1 / A) * A < 0.07) r = 1 / A;
  const side = Math.max(ow, oh);
  if (r < 1) { oh = side; ow = side * r; } else { ow = side; oh = side / r; }
  const sc = Math.min(1, maxSide / Math.max(ow, oh));
  ow = Math.max(1, Math.round(ow * sc)); oh = Math.max(1, Math.round(oh * sc));

  const sc2 = document.createElement('canvas');
  sc2.width = W; sc2.height = H;
  const sg = sc2.getContext('2d', { willReadFrequently: true });
  sg.drawImage(bmp, 0, 0);
  const src = sg.getImageData(0, 0, W, H).data;

  const out = document.createElement('canvas');
  out.width = ow; out.height = oh;
  const og = out.getContext('2d');
  const img = og.createImageData(ow, oh);
  const d = img.data;
  const m = homography([tl, tr, br, bl], [[0, 0], [ow, 0], [ow, oh], [0, oh]]);
  for (let y = 0; y < oh; y++) {
    for (let x = 0; x < ow; x++) {
      const X = x + 0.5, Y = y + 0.5;
      const z = m[6] * X + m[7] * Y + 1;
      let u = (m[0] * X + m[1] * Y + m[2]) / z - 0.5, v = (m[3] * X + m[4] * Y + m[5]) / z - 0.5;
      if (u < 0) u = 0; else if (u > W - 1.001) u = W - 1.001;
      if (v < 0) v = 0; else if (v > H - 1.001) v = H - 1.001;
      const x0 = u | 0, y0 = v | 0, fx = u - x0, fy = v - y0;
      const i00 = (y0 * W + x0) * 4, i10 = i00 + 4, i01 = i00 + W * 4, i11 = i01 + 4;
      const o = (y * ow + x) * 4;
      for (let k = 0; k < 3; k++) {
        const a = src[i00 + k] + (src[i10 + k] - src[i00 + k]) * fx;
        const b = src[i01 + k] + (src[i11 + k] - src[i01 + k]) * fx;
        d[o + k] = a + (b - a) * fy;
      }
      d[o + 3] = 255;
    }
  }
  if (enhance) scanLook(d, ow, oh);
  og.putImageData(img, 0, 0);
  const res = await toBlob(out, 'image/jpeg', 0.9);
  return { blob: res, w: ow, h: oh };
}

// „Scan-Look“: ungleichmäßige Beleuchtung ausgleichen, Papier weiß, Schrift kräftig
function scanLook(d, w, h) {
  const step = 16;
  const gw = Math.ceil(w / step), gh = Math.ceil(h / step);
  const bg = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    let mx = 0;
    for (let y = gy * step; y < Math.min(h, gy * step + step); y += 2)
      for (let x = gx * step; x < Math.min(w, gx * step + step); x += 2) {
        const i = (y * w + x) * 4;
        const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        if (l > mx) mx = l;
      }
    bg[gy * gw + gx] = Math.max(40, mx);
  }
  const bgs = boxBlur(bg, gw, gh, 2);
  for (let y = 0; y < h; y++) {
    const gyf = Math.min(gh - 1, Math.max(0, y / step - 0.5));
    const gy0 = gyf | 0, gy1 = Math.min(gh - 1, gy0 + 1), fy = gyf - gy0;
    for (let x = 0; x < w; x++) {
      const gxf = Math.min(gw - 1, Math.max(0, x / step - 0.5));
      const gx0 = gxf | 0, gx1 = Math.min(gw - 1, gx0 + 1), fx = gxf - gx0;
      const a = bgs[gy0 * gw + gx0] + (bgs[gy0 * gw + gx1] - bgs[gy0 * gw + gx0]) * fx;
      const b = bgs[gy1 * gw + gx0] + (bgs[gy1 * gw + gx1] - bgs[gy1 * gw + gx0]) * fx;
      const k = 255 / (a + (b - a) * fy);
      const i = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        let val = d[i + c] * k;
        val = (val - 255) * 1.35 + 255;      // etwas mehr Kontrast
        d[i + c] = val < 0 ? 0 : val > 255 ? 255 : val;
      }
    }
  }
}
