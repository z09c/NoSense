'use strict';

/**
 * 天气地区表：resources/regions.json（34 省 + 363 地级市，坐标来自阿里云 DataV 行政区划）。
 * 本地列表命中不足时，再用 Open-Meteo 的地理编码补上区县级结果。
 */

var fs = require('fs');
var path = require('path');
var net = require('../util/net');

var cache = null;

function load(app) {
  if (cache) return cache;
  var file = path.join(app.getAppPath(), 'resources', 'regions.json');
  try {
    cache = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    cache = [];
  }
  return cache;
}

function match(list, query) {
  var q = String(query || '').trim().toLowerCase();
  if (!q) return list.slice(0, 40);
  var out = [];
  for (var i = 0; i < list.length && out.length < 20; i++) {
    var r = list[i];
    if (String(r.name).toLowerCase().indexOf(q) >= 0 || String(r.province).toLowerCase().indexOf(q) >= 0) {
      out.push(r);
    }
  }
  return out;
}

/** cb(err, [{name, province, lat, lon, source}]) */
function search(app, query, cb) {
  var local = match(load(app), query);
  // 本地表已含省/市/区县，命中就直接返回；没命中才联网兜（雄安、境外地名等）
  if (local.length || !query) return cb(null, local);
  var url = 'https://geocoding-api.open-meteo.com/v1/search?count=10&language=zh&format=json&name=' +
    encodeURIComponent(query);
  net.getJson(url, { timeout: 8000 }, function (err, json) {
    var merged = local;
    if (!err && json && Array.isArray(json.results)) {
      for (var i = 0; i < json.results.length && merged.length < 20; i++) {
        var g = json.results[i];
        if (!g || typeof g.latitude !== 'number') continue;
        merged.push({
          name: g.name || '',
          province: g.admin1 || g.country || '',
          lat: +Number(g.latitude).toFixed(4),
          lon: +Number(g.longitude).toFixed(4),
          level: g.feature_code === 'PPLC' ? 'province' : 'city',
          source: 'open-meteo'
        });
      }
    }
    cb(null, merged);
  });
}

module.exports = { load: load, match: match, search: search };
