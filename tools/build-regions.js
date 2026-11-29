/* 汇总 省 + 地级市 + 区县 坐标，产出 resources/regions.json
   数据源：阿里云 DataV 行政区划 geojson（properties.center 为驻地坐标）。
   两级下钻：100000_full → 各省 *_full（得到市）→ 各市 *_full（得到区县）。
   抓取结果缓存在 .rg/ 下，重跑不再请求。 */
var https = require('https');
var fs = require('fs');

var OUT_FILE = 'resources/regions.json';
var CACHE = '.rg';
var CONCURRENCY = 6;

function get(url, cb) {
  https.get(url, { headers: { 'User-Agent': 'NoSense/0.0' } }, function (res) {
    if (res.statusCode !== 200) { res.resume(); return cb(new Error('http ' + res.statusCode)); }
    var chunks = [];
    res.on('data', function (c) { chunks.push(c); });
    res.on('end', function () { cb(null, Buffer.concat(chunks).toString('utf8')); });
  }).on('error', cb);
}

function featureProps(text) {
  var j = JSON.parse(text);
  return (j.features || []).map(function (f) { return f.properties || {}; });
}

function run(items, worker, done) {
  var i = 0, active = 0;
  function pump() {
    while (active < CONCURRENCY && i < items.length) {
      (function (idx) {
        var item = items[idx];
        active += 1;
        worker(item, function () {
          active -= 1;
          pump();
        });
      })(i);
      i += 1;
    }
    if (!active && i >= items.length) done();
  }
  pump();
}

var out = [];
var seen = {};

function add(p, provName, cityName) {
  if (!p.center || !p.name || !p.adcode || seen[p.adcode]) return;
  seen[p.adcode] = 1;
  out.push({
    name: String(p.name),
    province: String(provName || ''),
    city: String(cityName || ''),
    code: Number(p.adcode),
    level: String(p.level || ''),
    lat: +Number(p.center[1]).toFixed(4),
    lon: +Number(p.center[0]).toFixed(4)
  });
}

function cached(name, url, cb) {
  var file = CACHE + '/' + name;
  if (fs.existsSync(file)) {
    // 命中缓存也必须异步回调，否则 run() 的 pump 会同步递归爆栈
    setTimeout(function () { cb(null, fs.readFileSync(file, 'utf8')); }, 0);
    return;
  }
  get(url, function (err, text) {
    if (!err) { try { fs.writeFileSync(file, text); } catch (e) { /* 缓存失败不影响 */ } }
    cb(err, text);
  });
}

fs.mkdirSync(CACHE, { recursive: true });

var nation = featureProps(fs.readFileSync(CACHE + '/cn.json', 'utf8'));
var provinces = nation.filter(function (p) { return p.center && p.adcode; });
provinces.forEach(function (p) { add(p, p.name, ''); });

console.log('provinces', provinces.length);

run(provinces, function (prov, next) {
  cached(prov.adcode + '.json', 'https://geo.datav.aliyun.com/areas_v3/bound/' + prov.adcode + '_full.json',
    function (err, text) {
      if (err) { console.log('跳过省', prov.name, err.message); return next(); }
      var props;
      try { props = featureProps(text); } catch (e) { console.log('解析失败', prov.name); return next(); }
      // 直辖市/特区：省级名字以市或特别行政区结尾（adcode 尾数判据对所有省都成立，不能用）
      var isMunicipality = /市$|特别行政区$/.test(String(prov.name || ''));
      var cities = props.filter(function (p) { return p.level === 'city'; });
      props.forEach(function (p) {
        if (p.level === 'city') add(p, prov.name, isMunicipality ? prov.name : '');
        if (p.level === 'district') add(p, prov.name, isMunicipality ? prov.name : '');
      });
      if (isMunicipality || !cities.length) return next();
      run(cities, function (city, next2) {
        cached(city.adcode + '.json', 'https://geo.datav.aliyun.com/areas_v3/bound/' + city.adcode + '_full.json',
          function (err2, text2) {
            if (!err2) {
              try {
                featureProps(text2).forEach(function (p) {
                  if (p.level === 'district' || p.level === 'city') add(p, prov.name, city.name);
                });
              } catch (e) { /* 个别市文件异常，跳过 */ }
            }
            next2();
          });
      }, next);
    });
}, function () {
  out.sort(function (a, b) { return a.code - b.code; });
  fs.writeFileSync(OUT_FILE, JSON.stringify(out));
  var levels = {};
  out.forEach(function (r) { levels[r.level] = (levels[r.level] || 0) + 1; });
  console.log('wrote', out.length, 'regions', JSON.stringify(levels), Math.round(fs.statSync(OUT_FILE).size / 1024) + 'KB');
});
