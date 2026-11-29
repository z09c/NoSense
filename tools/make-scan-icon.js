/* 把手绘稿照片直接扫描成图标：去纸、二值化、裁到笔画、居中；只对黑色线条做「平滑 + 加粗」，
   再套一层纯白圆角底板（板外透明）。小尺寸靠降覆盖率阈值补笔重，结果仍是 1bit。
   产物：resources/brand/{icon.png, icon-mark.png, icon.ico} 与 build/{icon.ico, icon.png}

   为什么用 Electron 跑：JPEG 解码交给 Chromium（nativeImage），不引第三方图像库。
   用法（本机 GPU 起不来，必须带 --no-sandbox）：
     ./node_modules/.bin/electron --no-sandbox tools/make-scan-icon.js
   可选环境变量：
     SCAN_SRC     源图路径（默认 tools/source/brand-sketch.jpg）
     SCAN_T       二值化阈值 0-255（默认按 Otsu 自动算）
     SCAN_SKEW    水平校正角度（度），默认自动找；off = 不校正
     SCAN_SMOOTH  平滑的高斯 σ，源图像素（默认 3.5；0 = 不平滑）
     SCAN_BOLD    线宽倍数，按墨量面积折算（默认 1.5；1 = 不加粗）
     SCAN_PAD     四周留白比例（默认 0.11，指底板边长的百分比）
     SCAN_THR     小尺寸覆盖率阈值（默认按尺寸分档；越小线越粗越不易断）
     SCAN_BOOST   =1 时额外做一档圆盘膨胀（默认关）
*/
'use strict';

var electron = require('electron');
var app = electron.app;
var path = require('path');
var fs = require('fs');
var zlib = require('zlib');

app.disableHardwareAcceleration();

/* ---------------- PNG / ICO 编码（自带，无依赖） ---------------- */
var CRC = (function () {
  var t = [];
  for (var n = 0; n < 256; n++) {
    var c = n;
    for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  var c = 0xFFFFFFFF;
  for (var i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function chunk(type, data) {
  var len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  var body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  var crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function png(w, h, rgba) {
  var ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  var raw = Buffer.alloc((w * 4 + 1) * h), p = 0;
  for (var y = 0; y < h; y++) {
    raw[p++] = 0;
    rgba.copy(raw, p, y * w * 4, (y + 1) * w * 4);
    p += w * 4;
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))
  ]);
}
function ico(pngs) {
  var head = Buffer.alloc(6);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  var offset = 6 + pngs.length * 16, entries = [];
  pngs.forEach(function (im) {
    var e = Buffer.alloc(16);
    e[0] = im.size >= 256 ? 0 : im.size; e[1] = e[0];
    e.writeUInt16LE(1, 2); e.writeUInt16LE(32, 4);
    e.writeUInt32LE(im.buf.length, 8); e.writeUInt32LE(offset, 12);
    offset += im.buf.length; entries.push(e);
  });
  return Buffer.concat([head].concat(entries, pngs.map(function (im) { return im.buf; })));
}

/* ---------------- 1bit 位图：黑白 + 透明 ---------------- */
function mask(size, w, h) { return { w: w, h: h, a: new Uint8Array(w * h) }; }

/** 按覆盖率取样：把源区域里黑像素的占比和一个阈值比，结果仍是 0/1。
    缩小时若用最近邻，一根一像素宽的线会被整根丢掉（16px 直接散成点），
    所以这里按面积覆盖率判定——像扫描低分辨率一样，不产生灰阶。 */
function resizeCoverage(src, size, padRatio, thr) {
  var inner = Math.max(1, Math.round(size * (1 - padRatio * 2)));
  var off = Math.round((size - inner) / 2);
  var out = mask(size, size, size);
  var sxStep = src.w / inner, syStep = src.h / inner;
  for (var y = 0; y < inner; y++) {
    var y0 = Math.floor(y * syStep), y1 = Math.min(src.h, Math.max(y0 + 1, Math.floor((y + 1) * syStep)));
    for (var x = 0; x < inner; x++) {
      var x0 = Math.floor(x * sxStep), x1 = Math.min(src.w, Math.max(x0 + 1, Math.floor((x + 1) * sxStep)));
      var hit = 0, all = 0;
      for (var yy = y0; yy < y1; yy++) {
        var row = yy * src.w;
        for (var xx = x0; xx < x1; xx++) { all++; if (src.a[row + xx]) hit++; }
      }
      if (all && hit / all >= thr) out.a[(y + off) * size + (x + off)] = 1;
    }
  }
  return out;
}
/** 加粗：半径 r 的圆盘膨胀（1bit 进 1bit 出），专给小尺寸补笔重 */
function dilate(m, r) {
  if (!r) return m;
  var out = mask(m.w, m.w, m.w);
  var rr = r * r + r * 0.6;
  for (var y = 0; y < m.h; y++) {
    for (var x = 0; x < m.w; x++) {
      if (!m.a[y * m.w + x]) continue;
      for (var dy = -r; dy <= r; dy++) {
        var ny = y + dy;
        if (ny < 0 || ny >= m.h) continue;
        for (var dx = -r; dx <= r; dx++) {
          var nx = x + dx;
          if (nx < 0 || nx >= m.w) continue;
          if (dx * dx + dy * dy <= rr) out.a[ny * m.w + nx] = 1;
        }
      }
    }
  }
  return out;
}

/** 平滑 + 加粗：1bit 笔画 → 高斯模糊成浓淡场 → 再按阈值切回 1bit。
    σ 抹平手抖、扫描毛边和小缺口；阈值低于 0.5 时切出来的线比原来粗（越低越粗）。
    阈值不手调：按「墨量面积 = 总长 × 线宽」折算，面积比就是线宽比，
    所以对阈值二分，让面积涨到目标的粗细倍数为止。 */
function smoothBold(m, sigma, ratio) {
  var R = Math.ceil(sigma * 3.5);
  var W = m.w + 2 * R, H = m.h + 2 * R;
  var f = new Float32Array(W * H), g = new Float32Array(W * H);
  var x, y, i;
  for (y = 0; y < m.h; y++) {
    for (x = 0; x < m.w; x++) f[(y + R) * W + (x + R)] = m.a[y * m.w + x];
  }
  var k = new Float32Array(2 * R + 1), sum = 0;
  for (i = -R; i <= R; i++) { k[i + R] = Math.exp(-(i * i) / (2 * sigma * sigma)); sum += k[i + R]; }
  for (i = 0; i < k.length; i++) k[i] /= sum;
  for (y = 0; y < H; y++) {
    for (x = 0; x < W; x++) {
      var acc = 0;
      for (i = -R; i <= R; i++) {
        var xx = x + i;
        if (xx >= 0 && xx < W) acc += f[y * W + xx] * k[i + R];
      }
      g[y * W + x] = acc;
    }
  }
  for (y = 0; y < H; y++) {
    for (x = 0; x < W; x++) {
      acc = 0;
      for (i = -R; i <= R; i++) {
        var yy = y + i;
        if (yy >= 0 && yy < H) acc += g[yy * W + x] * k[i + R];
      }
      f[y * W + x] = acc;
    }
  }
  var ink0 = 0;
  for (i = 0; i < m.w * m.h; i++) ink0 += m.a[i];
  var target = ink0 * ratio;
  function areaAt(level) {
    var n = 0;
    for (i = 0; i < f.length; i++) if (f[i] >= level) n++;
    return n;
  }
  var lo = 0.02, hi = 0.98, level = 0.5;
  for (var it = 0; it < 24; it++) {
    level = (lo + hi) / 2;
    if (areaAt(level) > target) lo = level; else hi = level;
  }
  var out = mask(m.w, m.w, m.h);
  for (y = 0; y < m.h; y++) {
    for (x = 0; x < m.w; x++) {
      if (f[(y + R) * W + (x + R)] >= level) out.a[y * m.w + x] = 1;
    }
  }
  return { mask: out, level: level, ink0: ink0, ink1: areaAt(level) };
}

/** 水平校正：找让「按行投影」最锐的角度 —— 横线真正水平时，墨量会集中在少数几行上，
    行直方图的平方和最大。先 0.5° 粗扫 [-8°, 8°]，再 0.05° 细扫。 */
function detectSkew(m) {
  var shrink = 2;                                     // 降 2 倍采样，粗扫够用且快 4 倍
  var w = Math.floor(m.w / shrink), h = Math.floor(m.h / shrink);
  var s = mask(w, w, h);
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) s.a[y * w + x] = m.a[(y * shrink) * m.w + (x * shrink)];
  }
  var cx = w / 2, cy = h / 2;
  var rows = new Float64Array(h);
  function score(deg) {
    var a = deg * Math.PI / 180, cs = Math.cos(a), sn = Math.sin(a);
    rows.fill(0);
    for (var y1 = 0; y1 < h; y1++) {
      for (var x1 = 0; x1 < w; x1++) {
        var dx = x1 - cx, dy = y1 - cy;
        var x0 = Math.round(cx + dx * cs + dy * sn), y0 = Math.round(cy - dx * sn + dy * cs);
        if (x0 < 0 || y0 < 0 || x0 >= w || y0 >= h) continue;
        if (s.a[y0 * w + x0]) rows[y1]++;
      }
    }
    var sum = 0;
    for (var i = 0; i < h; i++) sum += rows[i] * rows[i];
    return sum;
  }
  var best = 0, bestScore = -1, d;
  for (d = -8; d <= 8; d += 0.5) { var sc = score(d); if (sc > bestScore) { bestScore = sc; best = d; } }
  for (d = best - 0.5; d <= best + 0.5; d += 0.05) { sc = score(d); if (sc > bestScore) { bestScore = sc; best = d; } }
  return Math.round(best * 100) / 100;
}

/** 旋转 1bit 位图（最近邻取样，结果仍是 0/1），画布按外接框放大，不裁笔画 */
function rotateMask(m, deg) {
  if (!deg) return m;
  var a = deg * Math.PI / 180, cs = Math.cos(a), sn = Math.sin(a);
  var W = Math.ceil(Math.abs(m.w * cs) + Math.abs(m.h * sn)) + 2;
  var H = Math.ceil(Math.abs(m.w * sn) + Math.abs(m.h * cs)) + 2;
  var out = mask(W, W, H);
  var cx = m.w / 2, cy = m.h / 2, CX = W / 2, CY = H / 2;
  for (var y = 0; y < H; y++) {
    for (var x = 0; x < W; x++) {
      var dx = x - CX, dy = y - CY;
      var x0 = Math.round(cx + dx * cs + dy * sn), y0 = Math.round(cy - dx * sn + dy * cs);
      if (x0 < 0 || y0 < 0 || x0 >= m.w || y0 >= m.h) continue;
      if (m.a[y0 * m.w + x0]) out.a[y * W + x] = 1;
    }
  }
  return out;
}

/** 拓扑体检：黑块数、被围住的空白数（贴边的空白不算）。用来确认平滑没把开口粘死 */
function topology(m) {
  var w = m.w, h = m.h, seen = new Uint8Array(w * h), parts = 0, holes = 0;
  var stack = [], dx = [1, -1, 0, 0], dy = [0, 0, 1, -1];
  function flood(sx, sy, val) {
    stack.length = 0; stack.push(sx, sy); seen[sy * w + sx] = 1;
    var touches = false, n = 0;
    while (stack.length) {
      var y = stack.pop(), x = stack.pop(); n++;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touches = true;
      for (var d = 0; d < 4; d++) {
        var nx = x + dx[d], ny = y + dy[d];
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        var q = ny * w + nx;
        if (seen[q] || m.a[q] !== val) continue;
        seen[q] = 1; stack.push(nx, ny);
      }
    }
    return { n: n, touches: touches };
  }
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      var q = y * w + x;
      if (seen[q]) continue;
      var r = flood(x, y, m.a[q]);
      if (m.a[q]) parts++; else if (!r.touches) holes++;
    }
  }
  return { parts: parts, holes: holes };
}

/** 裁到笔画包围盒并放进正方形（不加留白） */
function tightSquare(m) {
  var minX = m.w, minY = m.h, maxX = -1, maxY = -1;
  for (var y = 0; y < m.h; y++) {
    for (var x = 0; x < m.w; x++) {
      if (!m.a[y * m.w + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  var cw = maxX - minX + 1, ch = maxY - minY + 1, side = Math.max(cw, ch);
  var out = mask(side, cw, ch);
  for (var yy = 0; yy < ch; yy++) {
    for (var xx = 0; xx < cw; xx++) out.a[yy * cw + xx] = m.a[(minY + yy) * m.w + (minX + xx)];
  }
  return out;
}

/** 圆角底板：n=5 超椭圆，4x4 超采样求覆盖率（只在边缘产生必要的抗锯齿） */
function squircleCoverage(size) {
  var c = new Float32Array(size * size);
  var n = 5, half = size / 2;
  for (var y = 0; y < size; y++) {
    for (var x = 0; x < size; x++) {
      var hits = 0;
      for (var sy = 0; sy < 4; sy++) {
        for (var sx = 0; sx < 4; sx++) {
          var u = Math.abs((x + (sx + 0.5) / 4) - half) / half;
          var v = Math.abs((y + (sy + 0.5) / 4) - half) / half;
          if (Math.pow(u, n) + Math.pow(v, n) <= 1) hits++;
        }
      }
      c[y * size + x] = hits / 16;
    }
  }
  return c;
}

/** 底板 + 墨：板上纯白，笔画纯黑，板外透明 */
function composeTile(size, m) {
  var sq = squircleCoverage(size);
  var out = Buffer.alloc(size * size * 4);
  for (var i = 0; i < size * size; i++) {
    var o = i * 4;
    if (m.a[i]) {
      out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 255;
    } else {
      var a = sq[i];
      if (a > 0) { out[o] = 255; out[o + 1] = 255; out[o + 2] = 255; out[o + 3] = Math.round(a * 255); }
    }
  }
  return out;
}

function maskToRGBA(m, bg) {
  var out = Buffer.alloc(m.w * m.h * 4);
  for (var i = 0; i < m.w * m.h; i++) {
    var on = m.a[i];
    var v = on ? 0 : (bg === 'white' ? 255 : 0);
    out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v;
    out[i * 4 + 3] = on || bg === 'white' ? 255 : 0;
  }
  return out;
}

/* ---------------- 扫描 ---------------- */
function otsu(hist, total) {
  var sum = 0, i;
  for (i = 0; i < 256; i++) sum += i * hist[i];
  var sumB = 0, wB = 0, best = 0, bestT = 128;
  for (i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    var wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    var mB = sumB / wB, mF = (sum - sumB) / wF;
    var between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; bestT = i; }
  }
  return bestT;
}

app.whenReady().then(function () {
  var src = process.env.SCAN_SRC || path.join(__dirname, 'source', 'brand-sketch.jpg');
  var img = electron.nativeImage.createFromPath(src);
  if (img.isEmpty()) { console.error('读不出图片: ' + src); app.quit(); return; }
  var size = img.getSize();
  var bmp = img.toBitmap();          // Windows: BGRA
  var W = size.width, H = size.height, i;

  var hist = new Array(256).fill(0);
  var lum = new Uint8Array(W * H);
  for (i = 0; i < W * H; i++) {
    var L = Math.round(0.114 * bmp[i * 4] + 0.587 * bmp[i * 4 + 1] + 0.299 * bmp[i * 4 + 2]);
    lum[i] = L; hist[L]++;
  }
  var autoT = otsu(hist, W * H);
  var T = process.env.SCAN_T ? Number(process.env.SCAN_T) : autoT;

  var minX = W, minY = H, maxX = -1, maxY = -1, ink = 0;
  for (var y = 0; y < H; y++) {
    for (var x = 0; x < W; x++) {
      if (lum[y * W + x] < T) {
        ink++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!ink) { console.error('阈值 ' + T + ' 下没有笔画，换一个'); app.quit(); return; }

  // 裁到笔画：四周各留 2px，避免放大后贴边
  var cw = maxX - minX + 1, ch = maxY - minY + 1;
  // 裁到笔画包围盒并放进正方形
  var tight = mask(Math.max(cw, ch), cw, ch);
  for (var yy = 0; yy < ch; yy++) {
    for (var xx = 0; xx < cw; xx++) {
      if (lum[(minY + yy) * W + (minX + xx)] < T) tight.a[yy * cw + xx] = 1;
    }
  }
  var topo0 = topology(tight);

  /* 水平校正：先把整张稿转正，再做平滑与加粗。角度默认自动找（横线最锐的行投影），
     SCAN_SKEW=<度数> 手动指定，SCAN_SKEW=off 关掉。 */
  var skewEnv = process.env.SCAN_SKEW;
  var skew = skewEnv === 'off' ? 0 : skewEnv ? Number(skewEnv) : detectSkew(tight);
  var deskewed = skew ? tightSquare(rotateMask(tight, skew)) : tight;
  console.log('水平校正 ' + (skew >= 0 ? '+' : '') + skew + '°');

  /* 只对黑色线条做两件事：平滑 + 加粗。其余（底板、留白、裁切、小尺寸采样）一律不动。
     σ 抹平手抖、扫描毛边和旋转重采样的台阶；加粗按面积比折算成线宽倍数，对阈值二分求解。 */
  var sigma = process.env.SCAN_SMOOTH ? Number(process.env.SCAN_SMOOTH) : 3.5;
  var bold = process.env.SCAN_BOLD ? Number(process.env.SCAN_BOLD) : 1.5;
  var sb = smoothBold(deskewed, sigma, bold);
  var crop = tightSquare(sb.mask);
  var topo1 = topology(crop);
  console.log('平滑 σ=' + sigma + 'px，加粗 ×' + bold + '（阈值 ' + sb.level.toFixed(3) + '，墨量 ' + sb.ink0 + '→' + sb.ink1 + '）');
  console.log('连通块/围空：前 ' + topo0.parts + '/' + topo0.holes + '，后 ' + topo1.parts + '/' + topo1.holes);

  var pad = process.env.SCAN_PAD ? Number(process.env.SCAN_PAD) : 0.11;   // 笔画占底板 78%
  var THR = process.env.SCAN_THR ? Number(process.env.SCAN_THR) : 0.3;   // 小尺寸的覆盖率阈值
  // 小尺寸补笔重：像素级的圆盘膨胀，1bit 进 1bit 出
  var BOOST = { 16: 0, 24: 0, 32: 0, 48: 0, 64: 0, 128: 0, 256: 0 };   // 需要更粗可设成 1（圆盘膨胀）
  if (process.env.SCAN_BOOST) {
    var bv = Number(process.env.SCAN_BOOST);
    Object.keys(BOOST).forEach(function (k) { BOOST[k] = bv; });
  }
  /* 小尺寸加粗走「降阈值」而不是膨胀：覆盖率门槛一松，笔画边缘那圈格子也变黑，
     线自然粗一圈，而且是渐进的（膨胀是 ±1px 整数级，16px 一加就糊成黑块）。
     数值越大越细，越小越粗。 */
  var THRS = { 16: 0.20, 24: 0.20, 32: 0.22, 48: 0.30, 64: 0.30, 128: 0.3, 256: 0.3 };
  function thrFor(sz) { return process.env.SCAN_THR ? THR : (THRS[sz] || THR); }
  var brandDir = path.join(__dirname, '..', 'resources', 'brand');
  var buildDir = path.join(__dirname, '..', 'build');
  [brandDir, buildDir].forEach(function (d) { fs.mkdirSync(d, { recursive: true }); });

  var D = 1024;
  fs.writeFileSync(path.join(brandDir, 'icon.png'), png(D, D, composeTile(D, resizeCoverage(crop, D, pad, 0.5))));
  // 透明底的纯笔画（不含底板），给文档/其它场合留一份
  fs.writeFileSync(path.join(brandDir, 'icon-mark.png'), png(D, D, maskToRGBA(resizeCoverage(crop, D, 0.02, 0.5), 'none')));

  var SIZES = [16, 24, 32, 48, 64, 128, 256];
  var list = SIZES.map(function (s) {
    var m = resizeCoverage(crop, s, pad, thrFor(s));
    m = dilate(m, BOOST[s] || 0);
    return { size: s, buf: png(s, s, composeTile(s, m)) };
  });
  var icoBuf = ico(list);
  fs.writeFileSync(path.join(brandDir, 'icon.ico'), icoBuf);
  fs.writeFileSync(path.join(buildDir, 'icon.ico'), icoBuf);
  fs.writeFileSync(path.join(buildDir, 'icon.png'), list[6].buf);

  console.log('源图 ' + W + 'x' + H + '，Otsu 阈值 ' + autoT + '，实用阈值 ' + T);
  console.log('笔画像素 ' + ink + '，包围盒 ' + cw + 'x' + ch + ' @(' + minX + ',' + minY + ')');
  console.log('ICO ' + icoBuf.length + ' bytes / ' + SIZES.join(','));
  app.quit();
});
