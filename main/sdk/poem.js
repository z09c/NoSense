'use strict';

/**
 * SDK: 今日诗词（jinrishici）。先取 IP token，再按 token 要一句当天的诗。
 * 断网或接口异常时从本地诗词池兜底，算法层永远能拿到一句 string。
 */

var net = require('./../util/net');

var TOKEN_URL = 'https://v2.jinrishici.com/token';
var POEM_URL = 'https://v2.jinrishici.com/one.json';

var POOL = [
  { text: '山有木兮木有枝，心悦君兮君不知。', title: '越人歌', dynasty: '先秦', author: '佚名' },
  { text: '人生若只如初见，何事秋风悲画扇。', title: '木兰花·拟古决绝词柬友', dynasty: '清', author: '纳兰性德' },
  { text: '大江东去，浪淘尽，千古风流人物。', title: '念奴娇·赤壁怀古', dynasty: '宋', author: '苏轼' },
  { text: '回首向来萧瑟处，归去，也无风雨也无晴。', title: '定风波', dynasty: '宋', author: '苏轼' },
  { text: '众里寻他千百度。蓦然回首，那人却在，灯火阑珊处。', title: '青玉案·元夕', dynasty: '宋', author: '辛弃疾' },
  { text: '落霞与孤鹜齐飞，秋水共长天一色。', title: '滕王阁序', dynasty: '唐', author: '王勃' },
  { text: '海内存知己，天涯若比邻。', title: '送杜少府之任蜀州', dynasty: '唐', author: '王勃' },
  { text: '长风破浪会有时，直挂云帆济沧海。', title: '行路难·其一', dynasty: '唐', author: '李白' },
  { text: '天生我材必有用，千金散尽还复来。', title: '将进酒', dynasty: '唐', author: '李白' },
  { text: '会当凌绝顶，一览众山小。', title: '望岳', dynasty: '唐', author: '杜甫' },
  { text: '安得广厦千万间，大庇天下寒士俱欢颜。', title: '茅屋为秋风所破歌', dynasty: '唐', author: '杜甫' },
  { text: '春蚕到死丝方尽，蜡炬成灰泪始干。', title: '无题', dynasty: '唐', author: '李商隐' },
  { text: '采菊东篱下，悠然见南山。', title: '饮酒·其五', dynasty: '魏晋', author: '陶渊明' },
  { text: '先天下之忧而忧，后天下之乐而乐。', title: '岳阳楼记', dynasty: '宋', author: '范仲淹' },
  { text: '人生自古谁无死，留取丹心照汗青。', title: '过零丁洋', dynasty: '宋', author: '文天祥' },
  { text: '莫愁前路无知己，天下谁人不识君。', title: '别董大', dynasty: '唐', author: '高适' },
  { text: '千磨万击还坚劲，任尔东西南北风。', title: '竹石', dynasty: '清', author: '郑燮' },
  { text: '苔花如米小，也学牡丹开。', title: '苔', dynasty: '清', author: '袁枚' },
  { text: '纸上得来终觉浅，绝知此事要躬行。', title: '冬夜读书示子聿', dynasty: '宋', author: '陆游' },
  { text: '山重水复疑无路，柳暗花明又一村。', title: '游山西村', dynasty: '宋', author: '陆游' },
  { text: '路漫漫其修远兮，吾将上下而求索。', title: '离骚', dynasty: '先秦', author: '屈原' },
  { text: '天行健，君子以自强不息。', title: '周易', dynasty: '先秦', author: '佚名' }
];

function pickPool() {
  var p = POOL[Math.floor(Math.random() * POOL.length)];
  return { text: p.text, title: p.title, dynasty: p.dynasty, author: p.author, from: '本地诗词池' };
}

/** token 按 IP 发放，能用好几天，进程内复用一次即可 */
var cachedToken = '';

function getToken(force, cb) {
  if (cachedToken && !force) return cb(null, cachedToken);
  net.getJson(TOKEN_URL, { timeout: 8000 }, function (err, json) {
    if (err || !json || json.status !== 'success' || typeof json.data !== 'string') {
      return cb(err || new Error('token 结构异常'));
    }
    cachedToken = json.data;
    cb(null, cachedToken);
  });
}

function fetch(cb) {
  getToken(false, function (terr, token) {
    if (terr) return cb(null, pickPool(), '今日诗词 token 获取失败(' + terr.message + ')，使用本地诗词池');
    net.getJson(POEM_URL, { timeout: 8000, headers: { 'X-User-Token': token } }, function (err, json) {
      var d = json && json.data;
      if (err || json.status !== 'success' || !d || typeof d.content !== 'string') {
        // token 过期时重新取一次再试，仍失败才兜底
        if (json && json.status && json.status !== 'success') {
          return getToken(true, function (e2, t2) {
            if (e2) return cb(null, pickPool(), '今日诗词接口异常，使用本地诗词池');
            net.getJson(POEM_URL, { timeout: 8000, headers: { 'X-User-Token': t2 } }, function (e3, j3) {
              var d3 = j3 && j3.data;
              if (e3 || !d3 || typeof d3.content !== 'string') return cb(null, pickPool(), '今日诗词接口异常，使用本地诗词池');
              cb(null, normalize(d3));
            });
          });
        }
        return cb(null, pickPool(), '今日诗词获取失败(' + (err ? err.message : '结构异常') + ')，使用本地诗词池');
      }
      cb(null, normalize(d));
    });
  });
}

function normalize(d) {
  var o = d.origin || {};
  return {
    text: String(d.content).replace(/\s+$/, ''),
    title: o.title || '',
    dynasty: o.dynasty || '',
    author: o.author || '',
    url: d.url || '',
    from: '今日诗词'
  };
}

module.exports = { fetch: fetch, pickPool: pickPool, size: POOL.length };
