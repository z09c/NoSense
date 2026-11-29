/* 纯 Node 基线 JPEG 编码器：RGBA -> JPEG（白底合成），不依赖图像库。
   仅用于把品牌图标的 PNG 转成 .jpg 交付；标准 Huffman 表 + 4:4:4 采样。 */
'use strict';

var ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63
];

var Q_LUM = [
  16, 11, 10, 16, 24, 40, 51, 61,
  12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77,
  24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99
];
var Q_CHR = [
  17, 18, 24, 47, 99, 99, 99, 99,
  18, 21, 26, 66, 99, 99, 99, 99,
  24, 26, 56, 99, 99, 99, 99, 99,
  47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99
];

var DC_LUM_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
var DC_LUM_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
var DC_CHR_BITS = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
var DC_CHR_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

var AC_LUM_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
var AC_LUM_VALS = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12,
  0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
  0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16,
  0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
  0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
  0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79,
  0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
  0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
  0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4,
  0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea,
  0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa
];
var AC_CHR_BITS = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77];
var AC_CHR_VALS = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21,
  0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
  0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
  0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
  0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34,
  0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38,
  0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
  0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
  0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
  0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78,
  0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
  0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96,
  0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
  0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
  0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2,
  0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9,
  0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa
];

function buildHuff(bits, vals) {
  var table = {};
  var code = 0, k = 0;
  for (var len = 1; len <= 16; len++) {
    table[len] = {};
    for (var i = 0; i < bits[len - 1]; i++) table[len][vals[k++]] = code++;
    code <<= 1;
  }
  return table;
}

function BitWriter() { this.out = []; this.acc = 0; this.n = 0; }
BitWriter.prototype.bits = function (code, len) {
  for (var i = len - 1; i >= 0; i--) {
    this.acc = (this.acc << 1) | ((code >> i) & 1);
    if (++this.n === 8) {
      var b = this.acc & 0xff;
      this.out.push(b);
      if (b === 0xff) this.out.push(0x00);
      this.acc = 0; this.n = 0;
    }
  }
};
BitWriter.prototype.flush = function () {
  if (this.n) {
    var pad = 8 - this.n;
    var b = (this.acc << pad) | ((1 << pad) - 1);
    this.out.push(b & 0xff);
    if ((b & 0xff) === 0xff) this.out.push(0x00);
    this.acc = 0; this.n = 0;
  }
  return Buffer.from(this.out);
};

function emit(bw, table, sym) {
  for (var len = 1; len <= 16; len++) {
    if (Object.prototype.hasOwnProperty.call(table[len], sym)) {
      bw.bits(table[len][sym], len);
      return;
    }
  }
  throw new Error('JPEG: no Huffman code for symbol 0x' + sym.toString(16));
}
function magnitude(v) {
  var a = Math.abs(v), n = 0;
  while (a) { n++; a >>= 1; }
  return n;
}

var COS = [];
for (var u = 0; u < 8; u++) {
  COS[u] = [];
  for (var x = 0; x < 8; x++) COS[u][x] = Math.cos((2 * x + 1) * u * Math.PI / 16);
}
function fdct(block) {
  var tmp = new Float64Array(64), out = new Float64Array(64);
  var y, u, v, x, s;
  for (y = 0; y < 8; y++) for (u = 0; u < 8; u++) {
    s = 0;
    for (x = 0; x < 8; x++) s += block[y * 8 + x] * COS[u][x];
    tmp[y * 8 + u] = s * (u === 0 ? Math.SQRT1_2 : 1);
  }
  for (u = 0; u < 8; u++) for (v = 0; v < 8; v++) {
    s = 0;
    for (y = 0; y < 8; y++) s += tmp[y * 8 + u] * COS[v][y];
    out[v * 8 + u] = s * (v === 0 ? Math.SQRT1_2 : 1) * 0.25;
  }
  return out;
}

function segment(marker, payload) {
  var len = payload.length + 2;
  return Buffer.concat([
    Buffer.from([0xff, marker, (len >> 8) & 0xff, len & 0xff]),
    payload
  ]);
}
function dht(id, bits, vals) {
  var b = Buffer.alloc(1 + 16 + vals.length);
  b[0] = id;
  for (var i = 0; i < 16; i++) b[1 + i] = bits[i];
  for (var j = 0; j < vals.length; j++) b[17 + j] = vals[j];
  return segment(0xc4, b);
}

/** RGBA（透明像素已由调用方合成白底）编码为 JPEG Buffer */
function encode(width, height, rgba, quality) {
  quality = Math.max(1, Math.min(100, quality || 90));
  var scale = quality < 50 ? Math.floor(5000 / quality) : Math.floor(200 - 2 * quality);
  function scaleQ(q) {
    return q.map(function (v) { return Math.max(1, Math.round((v * scale + 50) / 100)); });
  }
  var qL = scaleQ(Q_LUM), qC = scaleQ(Q_CHR);
  var qLn = new Array(64), qCn = new Array(64);
  for (var i = 0; i < 64; i++) {
    qLn[ZIGZAG[i]] = qL[i];
    qCn[ZIGZAG[i]] = qC[i];
  }

  // 三个分量平面（4:4:4），已做 level shift (-128)
  var planeY = new Float64Array(width * height);
  var planeCb = new Float64Array(width * height);
  var planeCr = new Float64Array(width * height);
  for (var p = 0; p < width * height; p++) {
    var r = rgba[p * 4], g = rgba[p * 4 + 1], b2 = rgba[p * 4 + 2];
    planeY[p] = 0.299 * r + 0.587 * g + 0.114 * b2 - 128;
    planeCb[p] = -0.168736 * r - 0.331264 * g + 0.5 * b2;
    planeCr[p] = 0.5 * r - 0.418688 * g - 0.081312 * b2;
  }

  var dcLum = buildHuff(DC_LUM_BITS, DC_LUM_VALS);
  var acLum = buildHuff(AC_LUM_BITS, AC_LUM_VALS);
  var dcChr = buildHuff(DC_CHR_BITS, DC_CHR_VALS);
  var acChr = buildHuff(AC_CHR_BITS, AC_CHR_VALS);

  var bw = new BitWriter();
  var prev = [0, 0, 0];
  var comps = [
    { plane: planeY, q: qLn, dc: dcLum, ac: acLum, id: 0 },
    { plane: planeCb, q: qCn, dc: dcChr, ac: acChr, id: 1 },
    { plane: planeCr, q: qCn, dc: dcChr, ac: acChr, id: 2 }
  ];

  for (var by = 0; by < height; by += 8) {
    for (var bx = 0; bx < width; bx += 8) {
      for (var c = 0; c < 3; c++) {
        var cp = comps[c];
        var block = new Float64Array(64), k = 0;
        for (var yy = 0; yy < 8; yy++) {
          for (var xx = 0; xx < 8; xx++) {
            var sx = Math.min(bx + xx, width - 1), sy = Math.min(by + yy, height - 1);
            block[k++] = cp.plane[sy * width + sx];
          }
        }
        var d = fdct(block);
        var coef = new Int32Array(64);
        for (var n = 0; n < 64; n++) coef[n] = Math.round(d[n] / cp.q[n]);

        var diff = coef[0] - prev[c];
        prev[c] = coef[0];
        var size = magnitude(diff);
        emit(bw, cp.dc, size);
        if (size) {
          var v = diff > 0 ? diff : diff + (1 << size) - 1;
          bw.bits(v, size);
        }
        var run = 0;
        for (var z = 1; z < 64; z++) {
          var val = coef[ZIGZAG[z]];
          if (val === 0) { run++; continue; }
          while (run > 15) { emit(bw, cp.ac, 0xf0); run -= 16; }
          var s2 = magnitude(val);
          emit(bw, cp.ac, (run << 4) | s2);
          var vv = val > 0 ? val : val + (1 << s2) - 1;
          bw.bits(vv, s2);
          run = 0;
        }
        if (run) emit(bw, cp.ac, 0x00);
      }
    }
  }

  var sof = Buffer.alloc(6 + 9);
  sof[0] = 8;
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof[5] = 3;
  sof[6] = 1; sof[7] = 0x11; sof[8] = 0;
  sof[9] = 2; sof[10] = 0x11; sof[11] = 1;
  sof[12] = 3; sof[13] = 0x11; sof[14] = 1;

  var sos = Buffer.from([3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]);
  var app0 = Buffer.from([0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);

  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe0, app0),
    segment(0xdb, Buffer.concat([Buffer.from([0]), Buffer.from(qL)])),
    segment(0xdb, Buffer.concat([Buffer.from([1]), Buffer.from(qC)])),
    segment(0xc0, sof),
    dht(0x00, DC_LUM_BITS, DC_LUM_VALS),
    dht(0x10, AC_LUM_BITS, AC_LUM_VALS),
    dht(0x01, DC_CHR_BITS, DC_CHR_VALS),
    dht(0x11, AC_CHR_BITS, AC_CHR_VALS),
    segment(0xda, sos),
    bw.flush(),
    Buffer.from([0xff, 0xd9])
  ]);
}

module.exports = { encode: encode };
