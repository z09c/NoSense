/* 【旧版·矢量重建】按手绘稿"描"出来的图标（v5）。
   已被 tools/make-scan-icon.js 取代 —— 现在用直接扫描原稿、二值化的做法，
   不再描摹。此文件仅留作参考，产物 icon.jpg / icon.svg 也已不再生成。 */

/* 按手绘稿重建 NoSense 品牌图标（v5）。
   设计要点：一笔连成的单一路径，所有转角用圆弧倒角（fillet）保证 G1 连续，
   笔迹粗细均匀、仅在左下笔尖处收细成锥；盖章式抗锯齿描边，不做位图放大。
   本版按新稿调整：外框左侧下段与右侧上段各留一处开口，底边并入斜尾，
   斜尾折向左下收成笔尖，斜线再从右上角穿出 —— 全程仍是同一笔。
   产物：resources/brand/{icon.png, icon-mark.png, icon.jpg, icon.ico, icon.svg}
        build/{icon.ico, icon.png}
   纯 Node 实现（自带 PNG 编码 / ICO 容器 / JPEG 编码器），无第三方依赖。 */
'use strict';
var fs = require('fs');
var path = require('path');
var zlib = require('zlib');
var jpeg = require('./rgba-to-jpeg');

var D = 1024;          // 设计画布
var HW = 15.5;         // 半线宽：笔画 31 / 1024 ≈ 3% 画布，对齐手绘稿的笔粗
var TIP_TAPER = 130;   // 笔尖两侧收敛长度（设计单位）
var TIP_MIN = 0.06;    // 笔尖最细（相对线宽）

/* ---------------- PNG ---------------- */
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
    for (var x = 0; x < w; x++) {
      var i = (y * w + x) * 4;
      raw[p++] = rgba[i]; raw[p++] = rgba[i + 1]; raw[p++] = rgba[i + 2]; raw[p++] = rgba[i + 3];
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))
  ]);
}

/* ---------------- 路径：顶点 + 圆弧倒角 ---------------- */
function unit(dx, dy) { var l = Math.hypot(dx, dy) || 1; return [dx / l, dy / l]; }
function add(a, b, s) { return [a[0] + b[0] * s, a[1] + b[1] * s]; }
function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

/* 顶点表：p 是两条边的交点（倒角前的尖角位置），r 为倒角半径，tip 标记笔尖，
   cin 表示「上一段」是一条三次贝塞尔（[控制点1, 控制点2]），用来做底边的缓弯 ——
   纯折线倒角在小角度时还是能看出"几段直线"，只有真曲线才像手写的一条。
   走向：右腿开口上端 → 右下圆角 → 底边缓弯 → 并入斜尾 → 左下笔尖 →
   折返上行 → 峰顶 → 谷底 → 斜出右上角 → 右上圆角 → 顶边 → 左上圆角 → 左腿开口下端。
   注意「并入点 → 笔尖」与「笔尖 → 峰顶」共线：笔尖处几乎是 180° 折返，
   这段被描边两次，靠取最大覆盖合成，看着仍是一条线。 */
var V = [
  { p: [822, 404] },                                  // 起笔：右腿开口上端
  { p: [822, 690], r: 58 },                           // 右下圆角（转入底边）
  { p: [276, 712], cin: [[690, 734], [430, 714]] },    // 底边缓弯，并入斜尾（尖角交汇，不倒圆）
  { p: [205, 838], r: 0, tip: true },                 // 左下笔尖（锐角，收锋）
  { p: [455, 392], r: 34 },                           // 峰顶
  { p: [592, 566], r: 34 },                           // 谷底
  { p: [822, 300], r: 30 },                           // 斜线撞上右边（右侧开口处）
  { p: [822, 186], r: 56 },                           // 右上圆角
  { p: [262, 186], r: 58 },                           // 左上圆角
  { p: [262, 610] }                                   // 收笔：左腿开口下端
];
for (var i = 0; i < V.length; i++) {
  var a = V[Math.max(0, i - 1)].p, b = V[Math.min(V.length - 1, i + 1)].p;
  V[i].inDir = V[i].cin
    ? unit(V[i].p[0] - V[i].cin[1][0], V[i].p[1] - V[i].cin[1][1])
    : unit(V[i].p[0] - a[0], V[i].p[1] - a[1]);
  V[i].outDir = V[i + 1] && V[i + 1].cin
    ? unit(V[i + 1].cin[0][0] - V[i].p[0], V[i + 1].cin[0][1] - V[i].p[1])
    : unit(b[0] - V[i].p[0], b[1] - V[i].p[1]);
}

var cmds = [];
function seg(p0, p3) { cmds.push({ p0: p0, c1: null, c2: null, p3: p3 }); }
function cubic(p0, c1, c2, p3) { cmds.push({ p0: p0, c1: c1, c2: c2, p3: p3 }); }

var cur = V[0].p.slice();
for (var i2 = 1; i2 < V.length; i2++) {
  var v = V[i2];
  var r = v.r || 0;
  if (r <= 0.01) {                        // 笔尖 / 端点 / 曲线段：直接连
    if (v.cin) cubic(cur, v.cin[0], v.cin[1], v.p);
    else seg(cur, v.p);
    cur = v.p.slice(); continue;
  }
  var aDir = v.inDir, bDir = v.outDir;
  var phi = Math.acos(clamp(aDir[0] * bDir[0] + aDir[1] * bDir[1], -1, 1));  // 转角
  var d = r * Math.tan(phi / 2);          // 切点距顶点
  var L = (4 / 3) * Math.tan(phi / 4) * r; // 三次贝塞尔逼近圆弧的控制柄长
  var T1 = [v.p[0] - aDir[0] * d, v.p[1] - aDir[1] * d];
  var T2 = [v.p[0] + bDir[0] * d, v.p[1] + bDir[1] * d];
  seg(cur, T1);
  cubic(T1, add(T1, aDir, L), add(T2, bDir, -L), T2);
  cur = T2;
}

/* 采样成折线，记录累计弧长（笔尖收细用） */
var POLY = [], TOTAL = 0;
function push(x, y) {
  if (POLY.length) {
    var p = POLY[POLY.length - 1];
    TOTAL += Math.hypot(x - p.x, y - p.y);
  }
  POLY.push({ x: x, y: y, s: TOTAL });
}
cmds.forEach(function (c) {
  if (!c.c1) {
    var n = Math.max(2, Math.ceil(Math.hypot(c.p3[0] - c.p0[0], c.p3[1] - c.p0[1]) / 1.2));
    for (var k = 0; k <= n; k++) push(c.p0[0] + (c.p3[0] - c.p0[0]) * k / n, c.p0[1] + (c.p3[1] - c.p0[1]) * k / n);
    return;
  }
  var steps = 96;
  for (var k2 = 0; k2 <= steps; k2++) {
    var t = k2 / steps, u = 1 - t;
    push(
      u * u * u * c.p0[0] + 3 * u * u * t * c.c1[0] + 3 * u * t * t * c.c2[0] + t * t * t * c.p3[0],
      u * u * u * c.p0[1] + 3 * u * u * t * c.c1[1] + 3 * u * t * t * c.c2[1] + t * t * t * c.p3[1]
    );
  }
});
var tipVertex = V.filter(function (v) { return v.tip; })[0];
var TIP_S = 0, best = 1e9;
for (var pi = 0; pi < POLY.length; pi++) {
  var dd = Math.hypot(POLY[pi].x - tipVertex.p[0], POLY[pi].y - tipVertex.p[1]);
  if (dd < best) { best = dd; TIP_S = POLY[pi].s; }
}

/* ---------------- 盖章式描边（抗锯齿） ---------------- */
function smoothstep(t) { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); }
/* 小尺寸光学补偿：16~32px 时线宽不到 1 物理像素，略加粗以免糊成灰线 */
function opticalWeight(size) {
  if (size <= 20) return 1.9;
  if (size <= 32) return 1.5;
  if (size <= 48) return 1.25;
  return 1;
}
function halfWidthAt(s, opt) {
  var away = Math.abs(s - TIP_S);
  return HW * (1 - (1 - TIP_MIN) * (1 - smoothstep(away / TIP_TAPER))) * opt;
}
function renderMask(size) {
  var mask = new Float32Array(size * size);
  var k = size / D, opt = opticalWeight(size);
  var step = 0.32 / Math.max(k, 0.12);
  for (var i = 0; i < POLY.length - 1; i++) {
    var a = POLY[i], b = POLY[i + 1];
    var len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 1e-9) continue;
    var n = Math.max(1, Math.ceil(len / step));
    for (var j = 0; j <= n; j++) {
      var t = j / n;
      var x = (a.x + (b.x - a.x) * t) * k;
      var y = (a.y + (b.y - a.y) * t) * k;
      var r = halfWidthAt(a.s + (b.s - a.s) * t, opt) * k;
      var x0 = Math.max(0, Math.floor(x - r - 1)), x1 = Math.min(size - 1, Math.ceil(x + r + 1));
      var y0 = Math.max(0, Math.floor(y - r - 1)), y1 = Math.min(size - 1, Math.ceil(y + r + 1));
      for (var py = y0; py <= y1; py++) {
        var dy = py + 0.5 - y, row = py * size;
        for (var px = x0; px <= x1; px++) {
          var dx = px + 0.5 - x;
          var cov = r + 0.5 - Math.sqrt(dx * dx + dy * dy);
          if (cov <= 0) continue;
          if (cov > 1) cov = 1;
          if (cov > mask[row + px]) mask[row + px] = cov;
        }
      }
    }
  }
  return mask;
}

/* ---------------- 圆角底板（超椭圆，4x4 抗锯齿） ---------------- */
function squircleCoverage(size, inset) {
  var c = new Float32Array(size * size);
  var n = 5.0, half = Math.max(1, size / 2 - (inset || 0));
  for (var y = 0; y < size; y++) {
    for (var x = 0; x < size; x++) {
      var hits = 0;
      for (var sy = 0; sy < 4; sy++) for (var sx = 0; sx < 4; sx++) {
        var u = Math.abs((x + (sx + 0.5) / 4) - size / 2) / half;
        var vv = Math.abs((y + (sy + 0.5) / 4) - size / 2) / half;
        if (Math.pow(u, n) + Math.pow(vv, n) <= 1) hits++;
      }
      c[y * size + x] = hits / 16;
    }
  }
  return c;
}

/* ---------------- 合成 ---------------- */
var INK = [0x12, 0x12, 0x14];
function composeMark(size) {
  var mask = renderMask(size);
  var out = Buffer.alloc(size * size * 4);
  for (var i = 0; i < size * size; i++) {
    out[i * 4] = INK[0]; out[i * 4 + 1] = INK[1]; out[i * 4 + 2] = INK[2];
    out[i * 4 + 3] = Math.round(Math.min(1, mask[i]) * 255);
  }
  return out;
}
function composeTile(size) {
  var mark = renderMask(size);
  var sq = squircleCoverage(size, 0);
  var inset = Math.max(1, size * 0.0055);
  var inner = size > 64 ? squircleCoverage(size, inset) : null;   // 内侧细描边
  var out = Buffer.alloc(size * size * 4);
  for (var y = 0; y < size; y++) {
    for (var x = 0; x < size; x++) {
      var i = y * size + x;
      var t = y / (size - 1);
      var base = [252 - 10 * t, 249 - 13 * t, 243 - 16 * t];   // 纸感：上浅下深
      var cx = x - size / 2, cy = y - size / 2;
      var glow = Math.max(0, 1 - Math.hypot(cx, cy) / (size * 0.8));
      for (var c = 0; c < 3; c++) base[c] = Math.min(255, base[c] + glow * 5);
      var ink = Math.min(1, mark[i]);
      var col = [
        base[0] * (1 - ink) + INK[0] * ink,
        base[1] * (1 - ink) + INK[1] * ink,
        base[2] * (1 - ink) + INK[2] * ink
      ];
      if (inner) {
        var bd = clamp(sq[i] - inner[i], 0, 1) * 0.14;
        for (var c2 = 0; c2 < 3; c2++) col[c2] = col[c2] * (1 - bd) + INK[c2] * bd;
      }
      out[i * 4] = Math.round(col[0]);
      out[i * 4 + 1] = Math.round(col[1]);
      out[i * 4 + 2] = Math.round(col[2]);
      out[i * 4 + 3] = Math.round(sq[i] * 255);
    }
  }
  return out;
}
function flatten(rgba, size, bg) {
  var out = Buffer.alloc(size * size * 4);
  for (var i = 0; i < size * size; i++) {
    var a = rgba[i * 4 + 3] / 255;
    for (var c = 0; c < 3; c++) out[i * 4 + c] = Math.round(rgba[i * 4 + c] * a + bg[c] * (1 - a));
    out[i * 4 + 3] = 255;
  }
  return out;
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

/* ---------------- 输出 ---------------- */
var brandDir = path.join(__dirname, '..', 'resources', 'brand');
var buildDir = path.join(__dirname, '..', 'build');
fs.mkdirSync(brandDir, { recursive: true });
fs.mkdirSync(buildDir, { recursive: true });

var markRGBA = composeMark(D);
var tileRGBA = composeTile(D);

fs.writeFileSync(path.join(brandDir, 'icon-mark.png'), png(D, D, markRGBA));
fs.writeFileSync(path.join(brandDir, 'icon.png'), png(D, D, tileRGBA));
fs.writeFileSync(path.join(brandDir, 'icon.jpg'), jpeg.encode(D, D, flatten(tileRGBA, D, [255, 255, 255]), 94));

var SIZES = [16, 24, 32, 48, 64, 128, 256];
var pngs = SIZES.map(function (sz) {
  return { size: sz, buf: png(sz, sz, sz === D ? tileRGBA : composeTile(sz)) };
});
var icoBuf = ico(pngs);
fs.writeFileSync(path.join(brandDir, 'icon.ico'), icoBuf);
fs.writeFileSync(path.join(buildDir, 'icon.ico'), icoBuf);
fs.writeFileSync(path.join(buildDir, 'icon.png'), pngs[6].buf);

/* SVG 矢量母版：底板用与位图同一条超椭圆，笔迹用同一条三次贝塞尔路径 */
function num(n) { return (Math.round(n * 100) / 100).toString(); }
function squirclePathD(size) {
  var n = 5, c = size / 2, e = 2 / n, pts = [];
  for (var a = 0; a <= 360; a += 1) {
    var t = a * Math.PI / 180;
    var x = c + c * (Math.cos(t) < 0 ? -1 : 1) * Math.pow(Math.abs(Math.cos(t)), e);
    var y = c + c * (Math.sin(t) < 0 ? -1 : 1) * Math.pow(Math.abs(Math.sin(t)), e);
    pts.push((a ? 'L' : 'M') + num(x) + ' ' + num(y));
  }
  return pts.join(' ') + ' Z';
}
var dp = [];
cmds.forEach(function (c) {
  if (!c.c1) dp.push('L' + num(c.p3[0]) + ' ' + num(c.p3[1]));
  else dp.push('C' + num(c.c1[0]) + ' ' + num(c.c1[1]) + ' ' + num(c.c2[0]) + ' ' + num(c.c2[1]) + ' ' + num(c.p3[0]) + ' ' + num(c.p3[1]));
});
var dAttr = 'M' + num(cmds[0].p0[0]) + ' ' + num(cmds[0].p0[1]) + ' ' + dp.join(' ');
var svg = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">',
  '  <!-- NoSense 品牌图标：一笔连成，转角倒圆角；矢量版为等宽描边（笔尖锥形收锋见 PNG/ICO） -->',
  '  <defs>',
  '    <linearGradient id="paper" x1="0" y1="0" x2="0" y2="1">',
  '      <stop offset="0" stop-color="#fcf9f3"/><stop offset="1" stop-color="#f2ece3"/>',
  '    </linearGradient>',
  '  </defs>',
  '  <path d="' + squirclePathD(D) + '" fill="url(#paper)"/>',
  '  <path d="' + dAttr + '" fill="none" stroke="#121214" stroke-width="' + (HW * 2) + '" stroke-linecap="round" stroke-linejoin="round"/>',
  '</svg>'
].join('\n');
fs.writeFileSync(path.join(brandDir, 'icon.svg'), svg);

console.log('笔画总长', Math.round(TOTAL), '设计单位；笔尖弧长', Math.round(TIP_S), '；采样点', POLY.length);
console.log('已生成 resources/brand/{icon.png, icon-mark.png, icon.jpg, icon.ico, icon.svg} 与 build/{icon.ico, icon.png}');
console.log('ICO', icoBuf.length, 'bytes /', SIZES.join(','));
