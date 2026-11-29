'use strict';

/**
 * 算法层 B：合成语句并把结果打包成渲染层可直接消费的结构
 * （含字体、字号、行高、按钮定义）。
 *
 * 时段问候模板来自配置 store.templates（已预装，后期可继续填充）。
 */


var WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
/** 问候文案里 {week} 用全称，读起来更像人话 */
var WEEK_LONG = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

var TONE_LABEL = { warm: '贴心之语', absurd: '荒诞之言' };

var BANDS = [
  { key: 'night', label: '夜里', hours: [0, 1, 2, 3, 4], opener: '夜深了' },
  { key: 'morning', label: '上午', hours: [5, 6, 7, 8, 9, 10], opener: '上午好' },
  { key: 'noon', label: '中午', hours: [11, 12], opener: '中午好' },
  { key: 'afternoon', label: '下午', hours: [13, 14, 15, 16, 17], opener: '下午好' },
  { key: 'evening', label: '晚上', hours: [18, 19, 20, 21, 22], opener: '晚上好' },
  { key: 'night', label: '夜里', hours: [23], opener: '夜深了' }
];

function bandOf(date) {
  var h = date.getHours();
  for (var i = 0; i < BANDS.length; i++) {
    if (BANDS[i].hours.indexOf(h) >= 0) return BANDS[i];
  }
  return BANDS[1];
}

function two(n) { return n < 10 ? '0' + n : '' + n; }

function timeText(date) { return two(date.getHours()) + ':' + two(date.getMinutes()); }

function dateText(date) {
  return (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + WEEK[date.getDay()];
}

function isWorkday(date) {
  var day = date.getDay();
  return day >= 1 && day <= 5;
}

var KIND_TAG = {
  file: '文件', usb: 'USB', battery: '电池', media: '媒体',
  notif: '通知', clock: '时间', uptime: '运行', system: '系统', 'file-undo': '撤销',
  timer: '计时', alarm: '闹钟'
};

/** 播放器支持的播控按钮（按 SMTC 的可用性标志决定）。
 *  icon 是图标名，由渲染层映射到 HarmonyOS Symbol 字形；纯文字模式下会被忽略。 */
function transportActions(p) {
  var out = [];
  if (p.canPrevious) out.push({ key: 'prev', label: '上一曲', icon: 'prev' });
  if (p.canPlayPause) out.push({ key: 'toggle', label: p.playing ? '暂停' : '继续', icon: p.playing ? 'pause' : 'play', primary: !p.playing });
  if (p.canNext) out.push({ key: 'next', label: '下一曲', icon: 'next' });
  return out;
}

function mmss(ms) {
  if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '';
  var total = Math.round(ms / 1000);
  var mm = Math.floor(total / 60);
  var ss = total % 60;
  return (mm < 10 ? '0' : '') + mm + ':' + (ss < 10 ? '0' : '') + ss;
}

/** 播放卡片与媒体通知共用的数据结构（事件 payload 和实时快照字段略有差异，这里统一） */
function mediaPayload(p) {
  p = p || {};
  var playing = !!p.playing || String(p.state || '').toLowerCase() === 'playing';
  return {
    active: p.active !== false && !!(p.title || playing),
    app: p.app || '', title: p.title || '', artist: p.artist || '', album: p.album || '',
    state: p.state || '', playing: playing, paused: !!p.paused || String(p.state || '').toLowerCase() === 'paused',
    position: typeof p.position === 'number' ? p.position : null,
    duration: typeof p.duration === 'number' ? p.duration : null,
    canPlayPause: p.canPlayPause !== false,
    canNext: p.canNext !== false,
    canPrevious: p.canPrevious !== false,
    canSeek: !!p.canSeek,
    volume: typeof p.volume === 'number' ? p.volume : null,
    muted: !!p.muted,
    volumeAvailable: !!p.volumeAvailable,
    updatedAt: p.updatedAt || Date.now()
  };
}

/** 媒体事件单独排版：曲目 / 艺人 / 进度（播放器区会自己画，这里只留兜底文本） */
function mediaRows(ev) {
  var p = ev.payload || {};
  if (ev.kind !== 'media') return [{ tag: KIND_TAG[ev.kind] || '消息', text: ev.body || '' }];
  var rows = [];
  if (p.title) rows.push({ tag: '曲目', text: p.title });
  var by = [p.artist, p.album].filter(function (x) { return !!x; }).join(' · ');
  if (by) rows.push({ tag: '来自', text: by });
  var prog = '';
  if (typeof p.position === 'number' && p.position > 0) prog = mmss(p.position);
  if (typeof p.duration === 'number' && p.duration > 0) prog += (prog ? ' / ' + mmss(p.duration) : '共 ' + mmss(p.duration));
  if (prog) rows.push({ tag: '进度', text: prog });
  if (!rows.length) rows.push({ tag: '媒体', text: ev.body || '' });
  return rows;
}

/** 通知中心转来的消息：标题单独占一行，正文原样下来，不加"通知"标签列
 *  （卡片抬头已经有应用名了，再挂个标签纯属重复）。 */
function notifRows(ev) {
  var text = String(ev.body || '').replace(/\s+/g, ' ').trim();
  return text ? [{ tag: '', text: text }] : [];
}

/** 目录尾名换成中文说法，卡片上更好认 */
function dirLabel(dir) {
  var name = String(dir || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  var low = name.toLowerCase();
  if (low === 'desktop') return '桌面';
  if (low === 'documents' || low === 'docs') return '文档';
  if (low === 'downloads') return '下载';
  return name;
}

function parentOf(p) {
  return String(p || '').replace(/[\\/][^\\/]*$/, '');
}

/** 文件事件按类别排版：列文件名，移动额外标出原位置 */
function fileRows(ev) {
  var files = ev.files || [];
  var rows = [];
  var max = 5;
  for (var i = 0; i < Math.min(max, files.length); i++) {
    var f = files[i];
    var text = f.name;
    if (ev.op === 'move' && f.from) text = f.name + '（原在 ' + dirLabel(parentOf(f.from)) + '）';
    rows.push({ tag: dirLabel(f.dir) || '文件', text: text });
  }
  if (files.length > max) rows.push({ tag: '另有', text: (files.length - max) + ' 项' });
  // 打开类一次可能来自不同目录，别只显示第一个的父目录造成误导
  if (files.length && !(ev.op === 'open' && files.length > 1)) {
    rows.push({ tag: '位置', text: parentOf(files[0].path) });
  }
  if (ev.op === 'open' && files[0] && files[0].app) {
    rows.push({ tag: '程序', text: files[0].app + ' 打开' });
  }
  if (ev.noUndo) rows.push({ tag: '说明', text: ev.noUndo });
  if (ev.op === 'delete') rows.push({ tag: '说明', text: '已在回收站确认，点“撤销”可还原' });
  return rows;
}

function Composer(store, knowledge) {
  this.store = store;
  this.knowledge = knowledge;
  this._seq = 0;
}

Composer.prototype._care = function (bandKey) {
  var set = this.store.get('templates.' + bandKey) || this.store.get('templates.fallback') || {};
  var list = set.care || [];
  return list.length ? String(list[Math.floor(Math.random() * list.length)]) : '';
};

/** 文案里的变量：{time} {date} {week} {band}；条件：{工作日?上班|休息} {周末?…|…}。
    先替换变量再展开条件，条件分支里就能写 {time} 这类占位符而不会打断括号匹配。 */
Composer.prototype._fill = function (tpl, vars, date) {
  var out = String(tpl === undefined || tpl === null ? '' : tpl);
  for (var key in vars) {
    if (!Object.prototype.hasOwnProperty.call(vars, key)) continue;
    out = out.split('{' + key + '}').join(vars[key] === undefined ? '' : String(vars[key]));
  }
  var work = isWorkday(date || new Date());
  out = out.replace(/\{(工作日|周末)\?([^|]*)\|([^}]*)\}/g, function (m, cond, a, b) {
    var want = cond === '工作日' ? work : !work;
    return want ? a : b;
  });
  return out;
};

/** 当前时段 + 变量表 */
Composer.prototype._vars = function (date) {
  var d = date || new Date();
  var band = bandOf(d);
  return {
    time: timeText(d),
    date: dateText(d),
    week: WEEK_LONG[d.getDay()],
    band: band.label,
    bandLabel: band.label,
    opener: band.opener
  };
};

/** 某一类的文案池（已去掉空行与首尾空格） */
Composer.prototype.tonePool = function (tone) {
  var list = this.store.get('greet.' + tone, []);
  if (!Array.isArray(list)) return [];
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var s = String(list[i] === undefined || list[i] === null ? '' : list[i]).trim();
    if (s) out.push(s);
  }
  return out;
};

/** 抽一条不重复的：先用没出现过的，整池用过一轮再从头来；最近 80% 不重复。
    “问候类型不反复展示”说的就是这件事——同一个早上好不该一天出现八遍。 */
Composer.prototype._pickLine = function (tone, pool) {
  if (!this._used) this._used = { warm: [], absurd: [] };
  var used = this._used[tone] || (this._used[tone] = []);
  var avail = [];
  var i;
  for (i = 0; i < pool.length; i++) {
    if (used.indexOf(pool[i]) < 0) avail.push(pool[i]);
  }
  if (!avail.length) {
    used.length = 0;
    avail = pool.slice();
  }
  var pick = avail[Math.floor(Math.random() * avail.length)];
  used.push(pick);
  var keep = Math.max(1, Math.ceil(pool.length * 0.8));
  while (used.length > keep) used.shift();
  return pick;
};

/** 两类里挑一类：只开了一类就固定用它，两类都开就随机；两类都关了返回空串 */
Composer.prototype.pickTone = function (want) {
  if (want === 'warm' || want === 'absurd') return want;
  var tones = this.store.get('greet.tones', {}) || {};
  var on = [];
  if (tones.warm !== false) on.push('warm');
  if (tones.absurd !== false) on.push('absurd');
  if (!on.length) return '';
  var self = this;
  var ready = on.filter(function (t) { return self.tonePool(t).length > 0; });
  if (!ready.length) ready = on;
  return ready[Math.floor(Math.random() * ready.length)];
};

Composer.prototype._font = function () {
  return {
    family: this.store.get('font.family', '等线'),
    size: Number(this.store.get('font.size', 14)),
    titleSize: Number(this.store.get('font.titleSize', 15)),
    lineHeight: Number(this.store.get('font.lineHeight', 1.45)),
    unit: this.store.get('font.unit', 'px'),
    titleWeight: '600'
  };
};

Composer.prototype._pack = function (fields, date) {
  var d = date || new Date();
  var band = bandOf(d);
  this._seq += 1;
  var pack = {
    id: 'n' + d.getTime() + '-' + this._seq,
    kind: fields.kind || 'greet',
    tone: fields.tone || 'normal',
    toneLabel: fields.toneLabel || '',
    greetTone: fields.greetTone || '',
    band: band.key,
    bandLabel: band.label,
    time: timeText(d),
    date: dateText(d),
    title: fields.title || band.opener,
    rows: fields.rows || [],
    font: this._font(),
    actions: fields.actions || [],
    payload: fields.payload || null,
    // 媒体卡片的结构化播放数据；渲染层据此显示播放器（进度条 / 音量 / 播控）
    media: fields.media || null,
    undo: fields.undo || '',
    op: fields.op || '',
    muteKey: fields.muteKey || fields.kind || 'greet',
    sticky: !!fields.sticky,
    createdAt: d.getTime()
  };
  return pack;
};

/** 时段问候：标题是时段（贴心之语）或"荒诞之言"，正文是抽到的那一条，
 *  贴心之语另外带名句与叮嘱；天气/热点按配置追加。 */
Composer.prototype.greeting = function (date, opts) {
  var d = date || new Date();
  var band = bandOf(d);
  var tone = this.pickTone(opts && opts.tone);
  // 两类风格都关掉：不是"随机到某类"，而是根本不问候
  if (!tone) return null;
  var vars = this._vars(d);
  var pool = this.tonePool(tone);
  if (!pool.length) {
    pool = [tone === 'absurd'
      ? '荒诞之言还是空的，去设置里写两句，世界会更奇怪一点。'
      : '{band}好。'];
  }
  var greeting = this._fill(this._pickLine(tone, pool), vars, d);
  var warm = tone === 'warm';
  var care = warm ? this._fill(this._care(band.key), vars, d) : '';
  var weather = this.store.get('notify.weatherInGreet', true) ? this.knowledge.weatherString() : '';
  var hot = this.knowledge.hotString(this.store.get('notify.showHotCount', 5));
  var rows = [{ tag: '问候', text: greeting }];
  if (warm) {
    var famous = this.knowledge.famousString();
    if (famous) rows.push({ tag: '名句', text: famous });
    if (care) rows.push({ tag: '叮嘱', text: care });
  }
  if (weather) rows.push({ tag: '天气', text: weather });
  if (hot) rows.push({ tag: '热点', text: hot });
  return this._pack({
    kind: 'greet',
    tone: tone,
    toneLabel: TONE_LABEL[tone],
    greetTone: tone,
    title: band.opener,
    rows: rows,
    actions: [
      { key: 'weather', label: '天气', icon: 'cloudSun' },
      { key: 'hot', label: '热点', icon: 'flame' },
      { key: 'no', label: '收起', icon: 'xmark' },
      { key: 'ok', label: '知道了', icon: 'checkmark' }
    ]
  }, d);
};

/** 传感器事件 -> 通知包（底部动作：暂不处理 / 确定，文件类额外给撤销）
 *  “暂不处理”不是“忽略”：点它或倒计时走完，卡片收回并把这条留在临时脏区。 */
Composer.prototype.fromEvent = function (ev) {
  var actions = [
    { key: 'no', label: '暂不处理', icon: 'xmark' },
    { key: 'ok', label: '确定', icon: 'checkmark' }
  ];
  if (ev.canUndo) actions.unshift({ key: 'undo', label: '撤销', icon: 'undo' });
  if (ev.kind === 'notif' && ev.payload && ev.payload.hasLink) {
    actions.unshift({ key: 'open', label: '打开', icon: 'link' });
  }
  var media = null;
  if (ev.kind === 'media' && ev.payload) {
    media = mediaPayload(ev.payload);
    // 上一曲 / 暂停 / 下一曲移到卡片里的播放器区，底部只留暂不处理 / 确定
    actions = [
      { key: 'no', label: '暂时收起', icon: 'xmark' },
      { key: 'ok', label: '确定', icon: 'checkmark' }
    ];
  }
  var rows = ev.kind === 'file' ? fileRows(ev)
    : (ev.kind === 'notif' ? notifRows(ev) : mediaRows(ev));
  var extra = ev.lines || [];
  for (var i = rows.length ? 0 : 0; i < extra.length; i++) rows.push({ tag: '', text: String(extra[i]) });
  return this._pack({
    kind: ev.kind,
    tone: ev.tone || 'normal',
    toneLabel: KIND_TAG[ev.kind] || '通知',
    title: ev.title,
    rows: rows,
    actions: actions,
    payload: ev.payload || null,
    media: media,
    undo: ev.undoToken || '',
    op: ev.op || '',
    // 文件类按类别静默：点了“忽略”只关这一类，不影响删除/改动等其它通知
    muteKey: ev.kind === 'file' ? 'file:' + ev.op : ev.kind,
    sticky: !!ev.sticky
  }, ev.date || new Date());
};

/** 悬停菜单「正在播放」入口：不必等切歌，随时调出播控卡片 */
Composer.prototype.player = function (snap) {
  var m = mediaPayload(snap || {});
  return this._pack({
    kind: 'media',
    title: m.active ? '正在播放' : '暂无播放',
    toneLabel: '媒体',
    rows: [],
    actions: [
      { key: 'no', label: '暂时收起', icon: 'xmark' },
      { key: 'ok', label: '确定', icon: 'checkmark' }
    ],
    payload: m,
    media: m
  }, new Date());
};

/** 供设置界面/调试预览使用 */
Composer.prototype.preview = function (kind, date) {
  if (kind === 'greet' || kind === 'warm' || kind === 'absurd') {
    return this.greeting(date, { tone: kind === 'absurd' ? 'absurd' : (kind === 'warm' ? 'warm' : undefined) });
  }
  return this.fromEvent({
    kind: 'battery', title: '电池提醒', body: '电量剩余 20%，建议接通电源。',
    tone: 'warn', lines: ['（这是预览消息）'], date: date
  });
};

Composer.prototype.bandOf = function (date) { return bandOf(date || new Date()); };
Composer.prototype.timeText = timeText;
Composer.prototype.dateText = dateText;

module.exports = { Composer: Composer, bandOf: bandOf, WEEK: WEEK };
