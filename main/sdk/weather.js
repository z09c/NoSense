'use strict';

/**
 * SDK: 天气源。
 * provider 'xiaomi'    -> 小米天气开放接口（需要在设置里填 key）
 * provider 'openmeteo' -> 免密钥兜底，返回当前 + 未来 24 小时
 * provider 'qweather'  -> 和风天气（QWeather，需填 key）：含 AQI / 预警 / 风速 / 逐小时
 * provider 'auto'      -> 优先和风（有 key），再试小米，最后 open-meteo 兜底
 *
 * 归一化后的数据结构（三个源统一）：
 *   { provider, city, observedAt, now:{tempC,feelsC,text,code,wind,windScale,humidity,
 *                                      precip,visibility,pressure,cloud},
 *     aqi:{value,category,level,primary,pm2p5,pm10,no2,so2,co,o3} | null,
 *     alerts:[{id,type,level,title,text,sender,pubTime}],
 *     hourly:[{time,label,tempC,code,text,rainProb,windDir,windScale,icon}],
 *     min24h, max24h }
 */

var net = require('./../util/net');

var CODE_TEXT = {
  0: '晴', 1: '基本晴朗', 2: '局部多云', 3: '阴', 45: '雾', 48: '雾凇',
  51: '毛毛雨', 53: '小雨', 55: '大雨', 61: '小雨', 63: '中雨', 65: '大雨',
  66: '冻雨', 67: '强冻雨', 71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '阵雨', 81: '强阵雨', 82: '暴雨', 85: '阵雪', 86: '强阵雪',
  95: '雷阵雨', 96: '雷阵雨伴冰雹', 99: '强雷阵雨伴冰雹'
};

function codeText(code) {
  var n = parseInt(code, 10);
  return CODE_TEXT[n] || '未知';
}

function pad2(n) { return n < 10 ? '0' + n : '' + n; }

/** 和风天气 icon 码 -> 文本（渲染层用 text 展示，icon 码单独下发） */
var QWEATHER_TEXT = {
  100: '晴', 101: '多云', 102: '少云', 103: '晴间多云', 104: '阴',
  150: '晴', 151: '多云', 152: '少云', 153: '晴间多云',
  300: '阵雨', 301: '强阵雨', 302: '雷阵雨', 303: '强雷阵雨', 304: '雷阵雨伴冰雹',
  305: '小雨', 306: '中雨', 307: '大雨', 308: '极端降雨', 309: '毛毛雨',
  310: '暴雨', 311: '大暴雨', 312: '特大暴雨', 313: '冻雨',
  314: '小到中雨', 315: '中到大雨', 316: '大到暴雨', 317: '暴雨到大暴雨',
  318: '大暴雨到特大暴雨', 399: '雨',
  400: '小雪', 401: '中雪', 402: '大雪', 403: '暴雪', 404: '雨夹雪',
  405: '雨雪天气', 406: '阵雨夹雪', 407: '阵雪', 408: '小到中雪',
  409: '中到大雪', 410: '大到暴雪', 456: '阵雨夹雪', 457: '阵雪', 499: '雪',
  500: '薄雾', 501: '雾', 502: '霾', 503: '扬沙', 504: '浮尘',
  507: '沙尘暴', 508: '强沙尘暴', 509: '浓雾', 510: '强浓雾',
  511: '中度霾', 512: '重度霾', 513: '严重霾', 514: '大雾', 515: '特强浓雾',
  900: '热', 901: '冷', 999: '未知'
};

function qweatherText(code) {
  var n = parseInt(code, 10);
  return QWEATHER_TEXT[n] || '未知';
}

/** 和风风力等级表（返回的是「风向 + 风力」，如「西北风3级」；这里拆风力数字） */
function windScaleOf(windDir) {
  if (!windDir) return null;
  var m = /(\d+)级/.exec(String(windDir));
  return m ? parseInt(m[1], 10) : null;
}

/** 和风 AQI 等级 -> 中文类别 */
var AQI_LEVEL = {
  1: '优', 2: '良', 3: '轻度污染', 4: '中度污染', 5: '重度污染', 6: '严重污染'
};

/** 预警等级 -> 中文 */
var ALERT_LEVEL = {
  blue: '蓝色', yellow: '黄色', orange: '橙色', red: '红色', white: '白色'
};

function openMeteo(cfg, cb) {
  var url = 'https://api.open-meteo.com/v1/forecast?latitude=' + cfg.lat + '&longitude=' + cfg.lon +
    '&current_weather=true&hourly=temperature_2m,weathercode,precipitation_probability&current=relative_humidity_2m,apparent_temperature,wind_speed_10m,wind_direction_10m,pressure_msl,cloud_cover' +
    '&timezone=Asia%2FShanghai&forecast_days=2';
  net.getJson(url, { timeout: 10000 }, function (err, json) {
    if (err) return cb(err);
    if (!json || !json.current_weather) return cb(new Error('open-meteo: 无当前天气字段'));
    var now = json.current_weather;
    var cur = json.current || {};
    var hourly = json.hourly || {};
    var hours = [];
    var startIdx = 0;
    if (hourly.time && hourly.time.length) {
      var nowHour = (now.time || '').slice(0, 13);
      for (var i = 0; i < hourly.time.length; i++) {
        if (String(hourly.time[i]).slice(0, 13) >= nowHour) { startIdx = i; break; }
      }
    }
    for (var j = startIdx; j < hourly.time.length && hours.length < 24; j++) {
      hours.push({
        time: hourly.time[j],
        label: pad2(parseInt(String(hourly.time[j]).slice(11, 13), 10)) + ':00',
        tempC: hourly.temperature_2m ? hourly.temperature_2m[j] : null,
        code: hourly.weathercode ? hourly.weathercode[j] : null,
        text: hourly.weathercode ? codeText(hourly.weathercode[j]) : '',
        rainProb: hourly.precipitation_probability ? hourly.precipitation_probability[j] : null,
        windDir: hourly.winddirection_10m ? hourly.winddirection_10m[j] : null,
        windScale: hourly.windspeed_10m ? Math.round(hourly.windspeed_10m[j]) : null
      });
    }
    cb(null, {
      provider: 'open-meteo',
      city: cfg.city,
      observedAt: now.time,
      now: {
        tempC: now.temperature,
        feelsC: typeof cur.apparent_temperature === 'number' ? Math.round(cur.apparent_temperature) : null,
        text: codeText(now.weathercode), code: now.weathercode,
        wind: now.windspeed, windScale: typeof now.windspeed === 'number' ? Math.round(now.windspeed) : null,
        humidity: typeof cur.relative_humidity_2m === 'number' ? Math.round(cur.relative_humidity_2m) : null,
        pressure: typeof cur.pressure_msl === 'number' ? Math.round(cur.pressure_msl) : null,
        cloud: typeof cur.cloud_cover === 'number' ? Math.round(cur.cloud_cover) : null,
        precip: null, visibility: null
      },
      aqi: null,
      alerts: [],
      hourly: hours,
      min24h: minOf(hours),
      max24h: maxOf(hours)
    });
  });
}

function minOf(list) {
  var v = null;
  for (var i = 0; i < list.length; i++) {
    var t = list[i].tempC;
    if (typeof t === 'number' && (v === null || t < v)) v = t;
  }
  return v;
}

function maxOf(list) {
  var v = null;
  for (var i = 0; i < list.length; i++) {
    var t = list[i].tempC;
    if (typeof t === 'number' && (v === null || t > v)) v = t;
  }
  return v;
}

function xiaomi(cfg, cb) {
  if (!cfg.xiaomiKey) return cb(new Error('xiaomi: 未配置 key'));
  var url = 'https://api23.misat.xiaomi.com/weather-api/v1/forecast/all' +
    '?districtId=' + encodeURIComponent(cfg.districtId || '') +
    '&key=' + encodeURIComponent(cfg.xiaomiKey) + '&app_id=weather';
  net.getJson(url, { timeout: 10000 }, function (err, json) {
    if (err) return cb(err);
    var d = json && json.data ? json.data : json;
    var realtime = d && d.realtime;
    if (!realtime || !realtime.info) return cb(new Error('xiaomi: 返回结构不符合预期'));
    var future = (d.future || []).slice(0, 24);
    var hours = [];
    for (var i = 0; i < future.length; i++) {
      var f = future[i];
      hours.push({
        time: f.date + 'T' + pad2(parseInt(f.hours || 0, 10)) + ':00',
        label: pad2(parseInt(f.hours || 0, 10)) + ':00',
        tempC: f.temperature === undefined ? null : Number(f.temperature),
        code: null,
        text: f.weather ? String(f.weather) : (f.notes || ''),
        rainProb: f.rainProbability === undefined ? null : Number(f.rainProbability),
        windDir: f.windDirection || null,
        windScale: windScaleOf(f.windDirection || '')
      });
    }
    var info = realtime.info || {};
    cb(null, {
      provider: 'xiaomi',
      city: cfg.city,
      observedAt: realtime.time || '',
      now: {
        tempC: Number(info.temperature),
        feelsC: info.feelsLike === undefined ? null : Number(info.feelsLike),
        text: String(info.weather || ''),
        code: null,
        wind: info.direct || '',
        windScale: windScaleOf(info.direct || ''),
        humidity: info.humidity === undefined ? null : Number(info.humidity),
        pressure: null,
        cloud: null,
        precip: null,
        visibility: null
      },
      aqi: null,
      alerts: [],
      hourly: hours,
      min24h: minOf(hours),
      max24h: maxOf(hours)
    });
  });
}

/** 和风天气（QWeather）：实时 + 24h 逐小时 + AQI + 预警。
 *  用一个 key 分三次请求；AQI/预警失败不影响主天气（各自兜底为 null/[]）。 */
function qweather(cfg, cb) {
  if (!cfg.qweatherKey) return cb(new Error('qweather: 未配置 key'));
  var loc = cfg.districtId || (cfg.lon + ',' + cfg.lat);
  var key = encodeURIComponent(cfg.qweatherKey);
  var base = 'https://devapi.qweather.com/v7/weather/now?location=' + encodeURIComponent(loc) + '&key=' + key;
  net.getJson(base, { timeout: 10000 }, function (err, json) {
    if (err) return cb(err);
    var nowD = json && json.now;
    if (!nowD) return cb(new Error('qweather: 实时天气返回结构不符合预期'));
    var now = {
      tempC: Number(nowD.temp),
      feelsC: Number(nowD.feelsLike),
      text: String(nowD.text || ''),
      code: parseInt(nowD.icon, 10) || null,
      wind: nowD.windDir || '',
      windScale: windScaleOf(nowD.windDir || ''),
      humidity: nowD.humidity === undefined ? null : Number(nowD.humidity),
      pressure: nowD.pressure === undefined ? null : Number(nowD.pressure),
      cloud: nowD.cloud === undefined ? null : Number(nowD.cloud),
      precip: nowD.precip === undefined ? null : Number(nowD.precip),
      visibility: nowD.vis === undefined ? null : Number(nowD.vis)
    };
    // 逐小时
    var hours = [];
    net.getJson('https://devapi.qweather.com/v7/weather/24h?location=' + encodeURIComponent(loc) + '&key=' + key,
      { timeout: 10000 }, function (err2, json2) {
        if (!err2 && json2 && Array.isArray(json2.hourly)) {
          for (var i = 0; i < json2.hourly.length; i++) {
            var h = json2.hourly[i];
            hours.push({
              time: h.fxTime || '',
              label: h.fxTime ? String(h.fxTime).slice(11, 16) : '',
              tempC: h.temp === undefined ? null : Number(h.temp),
              code: parseInt(h.icon, 10) || null,
              text: String(h.text || ''),
              rainProb: h.pop === undefined ? null : Number(h.pop),
              windDir: h.windDir || null,
              windScale: windScaleOf(h.windDir || ''),
              icon: h.icon || null
            });
          }
        }
        // AQI + 预警并行拉，失败各自兜底
        var left = 2;
        var aqi = null;
        var alerts = [];
        function maybeDone() {
          left -= 1;
          if (left > 0) return;
          cb(null, {
            provider: 'qweather',
            city: cfg.city,
            observedAt: nowD.obsTime || '',
            now: now,
            aqi: aqi,
            alerts: alerts,
            hourly: hours,
            min24h: minOf(hours),
            max24h: maxOf(hours)
          });
        }
        net.getJson('https://devapi.qweather.com/v7/air/now?location=' + encodeURIComponent(loc) + '&key=' + key,
          { timeout: 8000 }, function (err3, json3) {
            var a = json3 && json3.now;
            if (!err3 && a) {
              aqi = {
                value: Number(a.aqi),
                category: String(a.category || ''),
                level: a.level === undefined ? null : String(a.level),
                primary: a.primary === undefined ? null : String(a.primary),
                pm2p5: Number(a.pm2p5), pm10: Number(a.pm10),
                no2: Number(a.no2), so2: Number(a.so2), co: Number(a.co), o3: Number(a.o3)
              };
            }
            maybeDone();
          });
        net.getJson('https://devapi.qweather.com/v7/warning/now?location=' + encodeURIComponent(loc) + '&key=' + key,
          { timeout: 8000 }, function (err4, json4) {
            var w = json4 && json4.warning;
            if (!err4 && Array.isArray(w)) {
              for (var k = 0; k < w.length; k++) {
                var item = w[k];
                alerts.push({
                  id: item.id || '',
                  type: item.typeName || item.type || '',
                  level: item.severity ? (ALERT_LEVEL[item.severity] || item.severity) : '',
                  levelColor: item.severityColor || '',
                  title: item.title || '',
                  text: item.text || '',
                  sender: item.sender || '',
                  pubTime: item.pubTime || ''
                });
              }
            }
            maybeDone();
          });
      });
  });
}

/** cfg: { provider, city, districtId, lat, lon, xiaomiKey, qweatherKey } */
function fetch(cfg, cb) {
  var mode = cfg.provider || 'auto';
  if (mode === 'openmeteo') return openMeteo(cfg, cb);
  if (mode === 'xiaomi') return xiaomi(cfg, cb);
  if (mode === 'qweather') return qweather(cfg, cb);
  // auto：优先和风（有 key）→ 小米（有 key）→ open-meteo
  if (cfg.qweatherKey) {
    return qweather(cfg, function (err, data) {
      if (!err) return cb(null, data);
      xiaomi(cfg, function (err2, data2) {
        if (!err2) return cb(null, data2);
        openMeteo(cfg, function (err3, data3) {
          if (err3) return cb(new Error('天气全部来源失败: qweather(' + err.message + ') / xiaomi(' + err2.message + ') / open-meteo(' + err3.message + ')'));
          cb(null, data3);
        });
      });
    });
  }
  xiaomi(cfg, function (err, data) {
    if (!err) return cb(null, data);
    openMeteo(cfg, function (err2, data2) {
      if (err2) return cb(new Error('天气全部来源失败: xiaomi(' + err.message + ') / open-meteo(' + err2.message + ')'));
      cb(null, data2);
    });
  });
}

module.exports = { fetch: fetch, codeText: codeText };
