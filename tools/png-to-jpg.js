/* 把 resources/brand/icon.png 合成白底后写成 icon.jpg（用内置 JPEG 编码器） */
var fs = require('fs');
var path = require('path');
var zlib = require('zlib');
var jpeg = require('./rgba-to-jpeg');

var dir = path.join(__dirname, '..', 'resources', 'brand');
var src = fs.readFileSync(path.join(dir, 'icon.png'));

/* 解析本工具生成的 PNG（8-bit RGBA, filter 0） */
function u32(b, o) { return b.readUInt32BE(o); }
var pos = 8, w = 0, h = 0, idat = [];
while (pos < src.length) {
  var len = u32(src, pos);
  var type = src.toString('ascii', pos + 4, pos + 8);
  var data = src.slice(pos + 8, pos + 8 + len);
  if (type === 'IHDR') { w = u32(data, 0); h = u32(data, 4); }
  if (type === 'IDAT') idat.push(data);
  pos += 12 + len;
}
var raw = zlib.inflateSync(Buffer.concat(idat));
var stride = w * 4 + 1;
var rgba = Buffer.alloc(w * h * 4);
for (var y = 0; y < h; y++) {
  for (var x = 0; x < w; x++) {
    var so = y * stride + 1 + x * 4;
    var doff = (y * w + x) * 4;
    var a = raw[so + 3] / 255;
    rgba[doff] = Math.round(raw[so] * a + 255 * (1 - a));
    rgba[doff + 1] = Math.round(raw[so + 1] * a + 255 * (1 - a));
    rgba[doff + 2] = Math.round(raw[so + 2] * a + 255 * (1 - a));
    rgba[doff + 3] = 255;
  }
}

var out = jpeg.encode(w, h, rgba, 92);
var dst = path.join(dir, 'icon.jpg');
fs.writeFileSync(dst, out);
console.log('wrote', dst, out.length, 'bytes', w + 'x' + h);
