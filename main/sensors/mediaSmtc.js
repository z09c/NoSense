'use strict';

/**
 * 信息层：SMTC 媒体会话（音乐/视频）。
 * 通过常驻采集进程轮询 SMTC，曲目或播放状态变化时上报；同时给面板提供“正在播放”快照。
 *
 * 优化点：
 *  - 自适应轮询（播放中 5s / 无会话 12s / 连续失败 20s），慢请求不排队堆积；
 *  - 曲目变化与纯播放状态变化分开节流，暂停/继续不再反复弹卡片；
 *  - 前台窗口标题兜底只更新快照，不再把“切个窗口”当成一首新歌；
 *  - 采样失败时不再访问 err.message 空指针，会话消失要连续确认才算停止；
 *  - 会话准入规则：有些设备会把 explorer.exe、安全软件的「漏洞查杀任务」
 *    等系统任务注册成 SMTC 会话，必须按「是否真的在播媒体」筛过才允许展示。
 */

var EventEmitter = require('events').EventEmitter;

/* 播放中 2.5 秒一轮：SMTC 枚举在 PowerShell 侧单次约 160ms，2 秒一轮等于常驻
   8% 单核；进度条本来就靠本地平滑推算，拉到 2.5 秒看不出差别却省掉两成开销。 */
var PLAYING_MS = 2500;
var PAUSED_MS = 6000;
var IDLE_MS = 12000;
var FAIL_MS = 20000;
var TRACK_GAP_MS = 3500;
var STATE_GAP_MS = 45000;
var STOP_CONFIRM = 2;

/* 明确不是播放器的应用 / AUMID 片段（小写子串匹配 app + id）。
   这些会话即使带着 Playing 状态也不该出现：系统外壳、系统任务、安全软件、
   安装/更新进程。宁可漏掉一个冷门播放器，也不要让「漏洞查杀任务」弹卡片。 */
var DENY_WORDS = [
  'explorer', '资源管理器', '文件资源管理器',
  'applicationframehost', 'shellexperiencehost', 'startmenuexperiencehost',
  'searchhost', 'searchapp', 'searchui', 'cortana', 'systemsettings',
  'textinputhost', 'runtimebroker', 'sihost', 'taskhostw', 'lockapp',
  'logonui', 'consent', 'audiodg', 'fontdrvhost', 'nonsense',
  'defender', 'antimalware', 'msmpeng', 'securityhealth', 'windowsupdate',
  'msiexec', 'trustedinstaller', 'tiworker', 'wuauclt', 'usoclient',
  '360safe', '360sd', '360tray', 'zhudongfangyu', 'qhsafe', 'qqpcmgr',
  'qqpctray', 'huorong', 'hipsdaemon', 'kxe', 'ksafe', 'baidusd',
  '火绒', '电脑管家', '安全卫士', '杀毒', '安全中心', '系统任务', '后台任务'
];

/* 标题像系统任务而不是曲目：这些词出现在系统运维会话里，几乎不会是歌名。 */
var DENY_TITLE_WORDS = [
  '漏洞', '查杀', '扫描', '杀毒', '体检', '清理', '加速', '补丁', '修复',
  '升级', '安装', '下载', '更新', '备份', '已完成', '进度', '任务',
  '正在检查', '正在安装', '正在下载', '正在扫描', '正在升级', '剩余',
  'antivirus', 'scanning', 'updating', 'installing', 'downloading',
  'windows update', 'setup', '% complete'
];

/* 明确的音乐/影音/播放器：命中即视为媒体会话，可豁免「媒体特征」校验。
   浏览器也要留着，B 站 / YouTube 网页播放是最常见的场景。 */
var ALLOW_APPS = [
  'spotify', 'netease', 'cloudmusic', 'qqmusic', 'qq音乐', '网易云', '酷狗', 'kugou',
  '酷我', 'kuwo', '汽水音乐', '波点音乐', '咪咕', 'migu', '虾米', 'xiami',
  'itunes', 'applemusic', 'apple music', 'zunemusic', 'groove', 'windows media player',
  'wmplayer', 'vlc', 'potplayer', 'mpc-hc', 'mpc-be', 'mpv', 'foobar', 'aimp',
  'winamp', 'musicbee', 'dopamine', 'listen1', 'lxmusic', 'nplayer', 'plex',
  'kodi', 'jellyfin', 'emby', 'bilibili', '哔哩哔哩', 'youtube', 'netflix',
  'iqiyi', '爱奇艺', '腾讯视频', 'qqlive', '优酷', 'youku', '芒果', 'mgtv',
  '抖音', 'douyin', '快手', 'soundcloud', 'deezer', 'tidal', 'pandora', 'last.fm',
  'amazon music', 'chrome', 'msedge', 'firefox', 'opera', 'brave', 'vivaldi',
  'qqbrowser', 'sogouexplorer'
];

/* 宽泛类别词只在智能模式给未知播放器开绿灯；「仅白名单」模式不认这些，
   否则任何名字里带 player / media 的伪会话都能混进来。 */
var ALLOW_BROAD = ['浏览器', '播放器', 'music', 'video', 'media', 'audio',
                   'player', 'radio', 'podcast', '播客'];
var ALLOW_WORDS = ALLOW_APPS.concat(ALLOW_BROAD);

function splitWords(text) {
  return String(text || '').toLowerCase().split(/[,;、\s]+/)
    .map(function (s) { return s.trim(); })
    .filter(function (s) { return s.length > 0; });
}

function hasAny(hay, words) {
  for (var i = 0; i < words.length; i++) {
    if (words[i] && hay.indexOf(words[i]) >= 0) return true;
  }
  return false;
}

/** 真媒体会话至少满足其一：有播控按钮、有时间轴、或「标题 + 艺人/专辑」齐全。
    explorer 之类的伪会话通常只有 Playing 状态，其它什么都没有。 */
function looksLikeMedia(s) {
  if (s.canPlayPause || s.canNext || s.canPrevious || s.canStop) return true;
  if (Number(s.duration) > 0 || Number(s.position) > 0) return true;
  var title = String(s.title || '').trim();
  if (title && (String(s.artist || '').trim() || String(s.album || '').trim())) return true;
  return false;
}

/** 会话展示与否的唯一判定入口；worker 侧另有轻量硬过滤，此处是最终裁决。 */
function accept(session, rules) {
  if (!session) return false;
  if (rules.mode === 'all') return true;
  var hay = (String(session.app || '') + ' ' + String(session.id || '') + ' ' + guessApp(session)).toLowerCase();
  // 用户白名单优先级最高：某台设备上的内部播放器被误判时，加进来就能放行
  if (hasAny(hay, rules.allow)) return true;
  if (hasAny(hay, rules.deny) || hasAny(hay, DENY_WORDS)) return false;
  var title = String(session.title || '').toLowerCase();
  if (hasAny(title, rules.denyTitles) || hasAny(title, DENY_TITLE_WORDS)) return false;
  if (rules.mode === 'allow') return hasAny(hay, ALLOW_APPS);
  if (hasAny(hay, ALLOW_WORDS)) return true;      // smart：命中产品名或类别词直接过
  return rules.strict ? looksLikeMedia(session) : true;
}

function MediaSmtc(deps) {
  EventEmitter.call(this);
  this.store = deps.store;
  this.log = deps.log;
  this.worker = deps.worker;
  this.timer = null;
  this.stopped = false;
  this.inFlight = false;
  this.pendingTick = false;
  this.current = null;
  this.volume = null;              // 系统主音量快照（SMTC 没有音量接口，另走 CoreAudio）
  this.lastKey = '';
  this.lastTrackEmit = 0;
  this.lastStateEmit = 0;
  this.lastStoppedEmit = 0;
  this.lastStateKey = '';
  this.missing = 0;
  this.failCount = 0;
  this.filtered = 0;            // 累计被准入规则挡掉的会话数（设置页可核对规则是否生效）
  this._lastRejectLog = 0;
}
MediaSmtc.prototype = Object.create(EventEmitter.prototype);
MediaSmtc.prototype.constructor = MediaSmtc;

MediaSmtc.prototype.rules = function () {
  var s = this.store;
  return {
    mode: s.get('media.mode', 'smart'),
    allow: splitWords(s.get('media.allowApps', '')),
    deny: splitWords(s.get('media.denyApps', '')),
    denyTitles: splitWords(s.get('media.denyTitles', '')),
    strict: s.get('media.strict', true) !== false
  };
};

/** 改了过滤规则就重新判定：否则旧会话的 lastKey 会一直压着新规则不生效 */
MediaSmtc.prototype.reconfigure = function () {
  this.current = null;
  this._previous = null;
  this.lastKey = '';
  this.lastStateKey = '';
  this.missing = 0;
  this.pendingTick = true;
  if (!this.stopped) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.inFlight = false;
    this.schedule(400);
  }
  this.log.info('smtc', '会话准入规则已更新：' + this.rules().mode);
};

MediaSmtc.prototype.start = function () {
  this.stopped = false;
  if (this.timer) return;
  this.schedule(1500);
};

MediaSmtc.prototype.stop = function () {
  this.stopped = true;
  this.pendingTick = false;
  if (this.timer) { clearTimeout(this.timer); this.timer = null; }
};

MediaSmtc.prototype.schedule = function (ms) {
  var self = this;
  if (this.stopped) return;
  if (this.timer) clearTimeout(this.timer);
  this.timer = setTimeout(function () {
    self.timer = null;
    self.tick();
  }, ms);
};

MediaSmtc.prototype.tick = function () {
  var self = this;
  if (this.stopped) return;
  // worker 是单线程排队处理，慢响应时别再往队列里塞新请求
  if (this.inFlight) { this.pendingTick = true; return; }
  this.inFlight = true;
  var rules = this.rules();

  function finish(delay) {
    if (self.pendingTick) { self.pendingTick = false; delay = Math.min(delay, 700); }
    self.schedule(delay);
  }

  /* raw=true 时采集侧不做硬过滤（对应「全部显示」模式），其余情况两边一起挡 */
  this.worker.request('smtc', { raw: rules.mode === 'all' }, function (err, json) {
    self.inFlight = false;
    if (self.stopped) return;
    if (err || !json) {
      self.failCount += 1;
      if (self.failCount <= 1 || self.failCount % 20 === 0) {
        self.log.warn('smtc', '媒体采集失败: ' + ((err && err.message) || '返回为空'));
      }
      return finish(self.failCount >= 3 ? FAIL_MS : PLAYING_MS);
    }
    self.failCount = 0;
    self.filtered += Math.max(0, Number(json.filtered) || 0);
    if (json.volume) self.volume = json.volume;
    var best = pick(json, rules, function (s) { self.noteReject(s); });
    if (!best) {
      self.missing += 1;
      if (self.current && self.current.playing && self.missing >= STOP_CONFIRM &&
          Date.now() - self.lastStoppedEmit > STATE_GAP_MS) {
        self.lastStoppedEmit = Date.now();
        self.emit('stopped', { kind: 'media', action: 'stopped' });
      }
      if (self.missing >= STOP_CONFIRM) {
        self.current = null;
        self.lastKey = '';
      }
      self.emit('update', self.snapshot());
      return finish(IDLE_MS);
    }
    self.missing = 0;
    best.source = json.source;
    var changed = self.apply(best);
    if (changed) self.maybeEmit(best);
    // 进度/音量每轮都在变：快照照常广播，但不算一次状态变化，也不会重弹卡片
    self.emit('update', self.snapshot());
    finish(best.playing ? PLAYING_MS : (best.paused ? PAUSED_MS : IDLE_MS));
  });
};

MediaSmtc.prototype.noteReject = function (session) {
  this.filtered += 1;
  var now = Date.now();
  // 系统任务类会话可能每轮都在，日志按分钟汇总一次就够
  if (now - this._lastRejectLog < 60000) return;
  this._lastRejectLog = now;
  this.log.debug('smtc', '忽略非媒体会话: ' + (session.app || session.id || '未知应用') +
    ' / ' + String(session.title || '(无标题)').slice(0, 40));
};

/** 先按准入规则筛一遍，再挑「正在播放且有标题」的那个；
    否则一个伪会话排在前面会把真正的播放器挤掉。 */
function pick(json, rules, onReject) {
  var list = (json && json.sessions) || [];
  var kept = [];
  for (var i = 0; i < list.length; i++) {
    if (!list[i]) continue;
    if (accept(list[i], rules)) kept.push(list[i]);
    else if (onReject) onReject(list[i]);
  }
  var playing = null, titled = null, any = null;
  for (var j = 0; j < kept.length; j++) {
    var s = kept[j];
    var hasTitle = !!String(s.title || '').trim();
    if (!hasTitle && !s.playing) continue;
    if (!any) any = s;
    if (hasTitle && !titled) titled = s;
    if (s.playing && hasTitle) { playing = s; break; }
    if (s.playing && !playing) playing = s;
  }
  return playing || titled || any;
}

/** SMTC 有时不给 DisplayName，用会话 id 里的包名兜底 */
function guessApp(session) {
  var id = String(session.id || '');
  if (id.indexOf('fg:') === 0) return id.slice(3);
  return id.split('!')[0] || '外部播放器';
}

MediaSmtc.prototype.apply = function (session) {
  if (!session.app) session.app = guessApp(session);
  var key = [session.app, session.title, session.artist, session.album, session.state].join('|');
  var changed = key !== this.lastKey;
  if (changed) {
    this._previous = this.current;
    this.lastKey = key;
  }
  // 进度、可用控制位每轮都在变，快照照常更新，但不算一次状态变化
  this.current = session;
  return changed;
};

MediaSmtc.prototype.maybeEmit = function (session) {
  // 前台窗口标题只是「没有 SMTC 会话时的退路」，切窗口不该弹播放卡片
  if (session.source === 'foreground') return;
  var now = Date.now();
  var prev = this._previous;
  var title = String(session.title || '').trim();
  if (!title && !prev) return;
  var app = session.app || guessApp(session);
  var trackChanged = !prev || prev.title !== session.title ||
    prev.artist !== session.artist || prev.app !== app;
  var stateChanged = !prev || prev.state !== session.state;

  if (trackChanged) {
    if (now - this.lastTrackEmit < TRACK_GAP_MS) return;
    this.lastTrackEmit = now;
  } else if (stateChanged) {
    if (now - this.lastStateEmit < STATE_GAP_MS || this.lastStateKey === session.state) return;
    this.lastStateEmit = now;
    this.lastStateKey = session.state;
  } else {
    return;
  }

  var what = session.playing ? '播放' : (session.paused ? '暂停' : '停止');
  var sub = [];
  if (session.artist) sub.push(session.artist);
  if (session.album) sub.push(session.album);
  this.emit('media', {
    kind: 'media',
    tone: 'normal',
    title: app + ' ' + what,
    body: (title || '(无标题)') + (sub.length ? (' — ' + sub.join(' · ')) : ''),
    lines: [],
    payload: {
      app: app, title: session.title, artist: session.artist, album: session.album,
      state: session.state, position: session.position, duration: session.duration, source: session.source,
      canPlayPause: !!session.canPlayPause, canNext: !!session.canNext, canPrevious: !!session.canPrevious,
      canSeek: !!session.canSeek
    },
    suppressIfSameTrack: !!prev && !!session.title && prev.title === session.title
  });
};

/** 播控 / 定位 / 音量 / 静音。
    旧调用 command(action, cb) 与新调用 command(action, args, cb) 都支持；
    音量类指令立刻回推快照，其余指令让下一轮采样提前到 500ms 后。 */
var ACTIONS = ['next', 'prev', 'toggle', 'play', 'pause', 'stop',
  'seek', 'volume', 'mute', 'toggleMute', 'volumeDelta'];
var VOLUME_ACTIONS = ['volume', 'mute', 'toggleMute', 'volumeDelta'];

function clampNum(n, lo, hi) {
  n = Number(n) || 0;
  return n < lo ? lo : (n > hi ? hi : n);
}

MediaSmtc.prototype.command = function (action, args, cb) {
  var self = this;
  if (typeof args === 'function') { cb = args; args = {}; }
  var done = typeof cb === 'function' ? cb : function () {};
  args = args || {};
  if (ACTIONS.indexOf(action) < 0) return done(new Error('未知指令'));

  var payload = { action: action, filter: this.rules().mode !== 'all' };
  if (action === 'seek') payload.position = Math.max(0, Math.round(Number(args.position) || 0));
  if (action === 'volume') payload.level = clampNum(args.level, 0, 100);
  if (action === 'mute') payload.muted = !!args.muted;
  if (action === 'volumeDelta') payload.delta = clampNum(args.delta, -100, 100);

  this.worker.request('action', payload, function (err, data) {
    if (err) return done(err, data);
    if (data && data.done === false) return done(new Error((data && data.error) || '指令未生效'), data);
    if (data && data.volume) self.volume = data.volume;
    if (VOLUME_ACTIONS.indexOf(action) >= 0) {
      self.emit('update', self.snapshot());     // 音量立刻反映到滑杆上
    } else {
      self.pendingTick = true;
      self.schedule(500);
    }
    done(null, data);
  });
};

/** 播放卡片 / 设置页共用的完整快照：没有会话时也要带音量，音量条依然可用 */
MediaSmtc.prototype.snapshot = function () {
  var s = this.current;
  var v = this.volume || {};
  return {
    active: !!s && !!(s.title || s.playing || s.paused),
    app: s ? s.app : '', appId: s ? s.id : '',
    title: s ? s.title : '', artist: s ? s.artist : '', album: s ? s.album : '',
    state: s ? s.state : '', playing: s ? !!s.playing : false, paused: s ? !!s.paused : false,
    source: s ? (s.source || '') : '',
    position: s && typeof s.position === 'number' ? s.position : null,
    duration: s && typeof s.duration === 'number' ? s.duration : null,
    canPlayPause: s ? !!s.canPlayPause : false,
    canNext: s ? !!s.canNext : false,
    canPrevious: s ? !!s.canPrevious : false,
    canSeek: s ? !!s.canSeek : false,
    updatedAt: s && s.updatedAt ? s.updatedAt : Date.now(),
    volume: typeof v.level === 'number' ? v.level : null,
    muted: !!v.muted,
    volumeAvailable: !!v.available,
    filtered: this.filtered, filterMode: this.rules().mode
  };
};

module.exports = {
  MediaSmtc: MediaSmtc,
  accept: accept,
  looksLikeMedia: looksLikeMedia,
  DENY_WORDS: DENY_WORDS,
  ALLOW_WORDS: ALLOW_WORDS
};
