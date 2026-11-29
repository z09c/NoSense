'use strict';

/**
 * 信息层：通知中心接管（systemAPP / 第三方 APP 一视同仁）
 *
 * 两件事：
 *   1) 拦截 —— 关掉 Windows 自己的横幅（main/util/banners.js 写注册表，可还原），
 *      否则用户会先看到一个系统横幅，再看到 NoSense 的卡片，等于加倍打扰。
 *   2) 转化 —— 只读解析系统通知库 wpndatabase.db 的临时副本（绝不写回系统库），
 *      把每条 toast 拆成「标题 / 内容」（必要时带图片），交给渲染层当成应用内通知弹出。
 *
 * 平台限制（Win10 19045 + PowerShell 5.1 实测）：
 *   - Windows.UI.Notifications.UserNotificationListener 在未打包应用里拿不到授权，
 *     所以只能轮询数据库；无法把消息从通知中心里"移除"，只能接管横幅这一层。
 *   - Payload 是 BLOB（UTF-8 XML，个别应用 UTF-16LE），ArrivalTime 是 64 位 FILETIME，
 *     超出 JS 安全整数范围，必须 cast 成 text 再读，否则 node:sqlite 直接抛 RangeError。
 *   - 轮询靠 db/-wal 的 mtime+size 变化触发，没变化就不复制、不开库，1.2s 一轮也不费 CPU。
 */

var fs = require('fs');
var path = require('path');
var EventEmitter = require('events').EventEmitter;
var banners = require('../util/banners');

var POLL_MS = 1200;                 // 轮询间隔：够快，又不至于把库读穿
var ROW_LIMIT = 200;
var FRESH_MS = 6 * 3600 * 1000;     // 超过 6 小时的旧通知不再补弹
var SEEN_MAX = 600;
var THUMB_MAX_BYTES = 12 * 1024 * 1024;

/** 只抓关键词时用的默认词表（保留旧行为，供"只抓关键词"模式使用） */
var DEFAULT_FILTER = ['clock', 'alarm', 'autoplay', 'playback', '时钟', '闹钟', '自动播放'];

/** AUMID 里读不出可读名字，常见系统应用查表 */
var KNOWN = {
  'Microsoft.ScreenSketch_8wekyb3d8bbwe!App': '截图和草图',
  'Microsoft.WindowsAlarms_8wekyb3d8bbwe!App': '时钟',
  'Microsoft.WindowsAlarms_8wekyb3d8bbwe!ClockWidgets': '时钟',
  'Microsoft.BingWeather_8wekyb3d8bbwe!App': '天气',
  'Microsoft.WindowsStore_8wekyb3d8bbwe!App': 'Microsoft Store',
  'Microsoft.MicrosoftEdge.Stable_8wekyb3d8bbwe!App': 'Microsoft Edge',
  'Microsoft.YourPhone_8wekyb3d8bbwe!App': '手机连接',
  'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App': '计算器',
  'Microsoft.Windows.Photos_8wekyb3d8bbwe!App': '照片',
  'Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic': '媒体播放器',
  'Microsoft.WindowsSoundRecorder_8wekyb3d8bbwe!App': '录音机',
  'Microsoft.MicrosoftPCManager_8wekyb3d8bbwe!App': '电脑管家',
  'Microsoft.GetHelp_8wekyb3d8bbwe!App': '获取帮助',
  'Microsoft.People_8wekyb3d8bbwe!x4c7a3b7dy2188y46d4ya362y19ac5a5805e5x': '人脉',
  'Microsoft.XboxGamingOverlay_8wekyb3d8bbwe!App': 'Xbox Game Bar',
  'MicrosoftWindows.Client.CBS_cw5n1h2txyewy!ScreenClipping': '截图工具',
  'MicrosoftWindows.Client.CBS_cw5n1h2txyewy!InputApp': '输入法',
  'Windows.SystemToast.Print.Notification': '打印',
  'Windows.SystemToast.LowDisk': '存储',
  'Windows.SystemToast.BackupReminder': '备份',
  'Windows.SystemToast.Usb.Notification': 'USB',
  'Windows.SystemToast.WiFiNetworkManager': '网络',
  'Windows.SystemToast.Explorer': '文件资源管理器',
  'Windows.SystemToast.WindowsUpdate.Notification': 'Windows 更新',
  'Windows.SystemToast.AudioTroubleshooter': '声音',
  'Windows.SystemToast.Devices': '设备',
  'Windows.Defender': 'Windows 安全中心',
  'Windows.Defender.SecurityCenter': 'Windows 安全中心',
  'Microsoft.WindowsStore_8wekyb3d8bbwe!StoreDesktopExtension': 'Microsoft Store',
  'QQ': 'QQ',
  'WeChat': '微信',
  'WeChatAppEx': '微信',
  'Weixin': '微信',
  'DingTalk': '钉钉',
  'Feishu': '飞书',
  'Lark': '飞书',
  'TelegramDesktop': 'Telegram',
  'Discord': 'Discord',
  'Slack': 'Slack',
  'com.qodercn.app': 'QQ',
  'RichQAQ.PasteMD': 'PasteMD'
};

/** 桌面应用常见别名（AUMID 是纯品牌名时用） */
var BRAND = {
  qq: 'QQ', wechat: '微信', weixin: '微信', tim: 'TIM', dingtalk: '钉钉',
  firefox: 'Firefox', chrome: 'Chrome', msedge: 'Edge', telegram: 'Telegram'
};

function NotifCenter(deps) {
  EventEmitter.call(this);
  this.store = deps.store;
  this.log = deps.log;
  this.worker = deps.worker;
  this.timer = null;
  this.stopped = true;
  this.ready = false;
  this.toasts = 0;
  this.scanned = 0;
  this.captured = 0;
  this.intervalMs = this._pollMs();
  this.seen = {};
  this.pendingMeta = {};
  this.meta = {};
  this.icons = {};
  this.thumbs = {};
  this.sig = '';
  this.baseline = 0;
  this.bannerState = null;
  this._lastErr = '';
  this._loading = false;
}
NotifCenter.prototype = Object.create(EventEmitter.prototype);
NotifCenter.prototype.constructor = NotifCenter;

NotifCenter.prototype._pollMs = function () {
  var n = Number(this.store.get('notifCenter.pollMs', POLL_MS));
  if (!isFinite(n) || n < 400) n = POLL_MS;
  return Math.max(400, Math.min(10000, Math.round(n)));
};

function srcPath() {
  var base = process.env.LOCALAPPDATA || '';
  if (!base) return '';
  return path.join(base, 'Microsoft', 'Windows', 'Notifications', 'wpndatabase.db');
}

NotifCenter.prototype.start = function () {
  if (!this.stopped) return;
  this.stopped = false;
  this._loadCache();
  this.baseline = Date.now();
  this.intervalMs = this._pollMs();
  this.applyTakeOver();
  var self = this;
  clearInterval(this.timer);
  this.timer = setInterval(function () { self.tick(); }, this.intervalMs);
  setTimeout(function () { self.tick(); }, 600);
  this.log.info('notifCenter', '开始轮询通知库（' + this.intervalMs + 'ms 一轮）');
};

NotifCenter.prototype.stop = function () {
  this.stopped = true;
  if (this.timer) { clearInterval(this.timer); this.timer = null; }
  this.restoreBanners();
};

/** 退出时用：同步把系统横幅还原回去，别把"横幅关着"的状态留给下一次开机 */
NotifCenter.prototype.stopSync = function () {
  this.stopped = true;
  if (this.timer) { clearInterval(this.timer); this.timer = null; }
  var st = this.bannerState;
  if (!st || !st.active) return;
  if (banners.restoreSync(st)) {
    this.bannerState = null;
    try { this.store.cacheWrite('notifBanner', { active: false, at: Date.now() }); } catch (e) { /* ignore */ }
    this.log.info('notifCenter', '已还原系统横幅设置');
  } else {
    this.log.warn('notifCenter', '还原系统横幅失败，下次启动会再试一次');
  }
};

/** 设置页改了抓取范围 / 轮询间隔 / 接管开关后立即生效 */
NotifCenter.prototype.reconfigure = function () {
  if (this.stopped) return;        // 抓取本身关着：别在这里顺手去改系统横幅
  var ms = this._pollMs();
  if (ms !== this.intervalMs && !this.stopped) {
    this.intervalMs = ms;
    clearInterval(this.timer);
    var self = this;
    this.timer = setInterval(function () { self.tick(); }, ms);
    this.log.info('notifCenter', '轮询间隔改为 ' + ms + 'ms');
  }
  if (this.store.get('notifCenter.takeOver', true)) this.applyTakeOver();
  else this.restoreBanners();
};

/* ---------------- 缓存：已读表 / 应用名 / 横幅原值 ---------------- */

NotifCenter.prototype._loadCache = function () {
  var seen = this.store.cacheRead('notifSeen', 0);
  if (seen && typeof seen === 'object') {
    var keys = Object.keys(seen);
    for (var i = 0; i < keys.length; i++) {
      if (Date.now() - Number(seen[keys[i]]) < 24 * 3600 * 1000) this.seen[keys[i]] = Number(seen[keys[i]]);
    }
  }
  var meta = this.store.cacheRead('notifApps', 0);
  if (meta && typeof meta === 'object') this.meta = meta;
  var st = this.store.cacheRead('notifBanner', 0);
  if (st && st.active) this.bannerState = st;
};

NotifCenter.prototype._saveSeen = function () {
  var keys = Object.keys(this.seen);
  if (keys.length > SEEN_MAX) {
    keys.sort(function (a, b) { return (this.seen[a] || 0) - (this.seen[b] || 0); }.bind(this));
    for (var i = 0; i < keys.length - SEEN_MAX; i++) delete this.seen[keys[i]];
  }
  try { this.store.cacheWrite('notifSeen', this.seen); } catch (e) { /* 缓存失败不影响本次推送 */ }
};

NotifCenter.prototype._saveMeta = function () {
  try { this.store.cacheWrite('notifApps', this.meta); } catch (e) { /* ignore */ }
};

/* ---------------- 接管：关掉系统横幅 ---------------- */

NotifCenter.prototype.applyTakeOver = function () {
  var self = this;
  if (!this.store.get('notifCenter.takeOver', true)) {
    // 上一轮接管过、这次被关掉了：先把系统横幅还原，别让人一直收不到通知
    this.restoreBanners();
    return;
  }
  if (this.bannerState && this.bannerState.active) return;   // 已经接管过，别把上次的原值覆盖成 0
  banners.apply(function (err, data) {
    if (err) return self.note('关闭系统横幅失败: ' + err.message);
    if (self.bannerState && self.bannerState.active) return;
    self.bannerState = { active: true, at: Date.now(), global: data.global, apps: data.apps || {} };
    try { self.store.cacheWrite('notifBanner', self.bannerState); } catch (e) { /* ignore */ }
    var n = Object.keys(self.bannerState.apps).length;
    self.log.info('notifCenter', '已接管通知横幅：' + n + ' 个应用的横幅已关闭（退出时还原）');
  });
};

NotifCenter.prototype.restoreBanners = function () {
  var st = this.bannerState;
  if (!st || !st.active) return;
  var self = this;
  /* 还原成功才清状态：失败就留着原值，下次启动/退出再试。
     否则原值一丢，就再也分不清哪个是我们改的了。 */
  banners.restore(st, function (err) {
    if (err) {
      self.log.warn('notifCenter', '还原系统横幅失败: ' + err.message + '（下次启动再试）');
      return;
    }
    self.bannerState = null;
    try { self.store.cacheWrite('notifBanner', { active: false, at: Date.now() }); } catch (e) { /* ignore */ }
    self.log.info('notifCenter', '已还原系统横幅设置');
  });
};

/** 新装的应用不在上次扫描的名单里，第一次通知仍会弹系统横幅；收到后就补扫一次，
 *  把它也关掉。合并时保留每个键最早记录的原值，还原才不会把"我们自己写的 0"当成原值。 */
NotifCenter.prototype.sweepNew = function () {
  var self = this;
  if (!this.store.get('notifCenter.takeOver', true)) return;
  if (!this.bannerState || !this.bannerState.active) return;
  if (Date.now() - (this._lastSweep || 0) < 60000) return;
  this._lastSweep = Date.now();
  banners.apply(function (err, data) {
    if (err || !data || !self.bannerState) return;
    var kept = self.bannerState.apps || {};
    var merged = {};
    var k;
    for (k in data.apps) {
      if (!Object.prototype.hasOwnProperty.call(data.apps, k)) continue;
      merged[k] = Object.prototype.hasOwnProperty.call(kept, k) ? kept[k] : data.apps[k];
    }
    for (k in kept) {
      if (Object.prototype.hasOwnProperty.call(kept, k) && !Object.prototype.hasOwnProperty.call(merged, k)) merged[k] = kept[k];
    }
    self.bannerState.apps = merged;
    try { self.store.cacheWrite('notifBanner', self.bannerState); } catch (e) { /* ignore */ }
    self.log.info('notifCenter', '补扫通知横幅：覆盖 ' + Object.keys(merged).length + ' 个应用');
  });
};

/* ---------------- 轮询 ---------------- */

NotifCenter.prototype.tick = function () {
  if (this.stopped || this._loading) return;
  var src = srcPath();
  if (!src) return this.note('找不到 LOCALAPPDATA，无法定位通知库');
  var sig = signature(src);
  if (!sig) return this.note('通知库不存在，可能系统未启用通知中心');
  if (sig === this.sig) return;        // 没变化：不复制、不开库
  this.sig = sig;
  this._loading = true;

  var base = path.join(this.store.dirs().cache, 'wpncopy.db');
  var ok = true;
  try { copyDb(src, base); } catch (e) { ok = false; this.note('复制通知库失败: ' + e.message); }
  if (ok) {
    try { ok = this.read(base) !== false; } catch (e) { ok = false; this.note('读取通知库失败: ' + e.message); }
  }
  cleanup(base);
  /* 复制时刚好被写入，可能拷到半条 WAL：这一次读不出来很正常，
     把指纹清掉，下一轮重新复制重读，别让这条通知就此漏掉。 */
  if (!ok) this.sig = '';
  this._loading = false;
};

/** db + wal + shm 三件套的 size/mtime 指纹；任一变化就说明有新通知写进来 */
function signature(src) {
  var files = [src, src + '-wal', src + '-shm'];
  var out = '';
  var alive = false;
  for (var i = 0; i < files.length; i++) {
    try {
      var st = fs.statSync(files[i]);
      out += st.size + '@' + Math.round(st.mtimeMs);
      if (i === 0) alive = true;
    } catch (e) { out += '-'; }
    out += '|';
  }
  return alive ? out : '';
}

function copyDb(src, dest) {
  var suffixes = ['', '-wal', '-shm'];
  for (var i = 0; i < suffixes.length; i++) {
    var from = src + suffixes[i];
    var to = dest + suffixes[i];
    if (!fs.existsSync(from)) {
      try { if (fs.existsSync(to)) fs.unlinkSync(to); } catch (e) { /* ignore */ }
      continue;
    }
    fs.copyFileSync(from, to);
  }
}

function cleanup(base) {
  var files = [base, base + '-wal', base + '-shm'];
  for (var i = 0; i < files.length; i++) {
    try { if (fs.existsSync(files[i])) fs.unlinkSync(files[i]); } catch (e) { /* 被占用则下次再删 */ }
  }
}

NotifCenter.prototype.note = function (msg) {
  if (this._lastErr === msg) return;
  this._lastErr = msg;
  this.log.warn('notifCenter', msg);
};

/* ---------------- 读库 ---------------- */

NotifCenter.prototype.read = function (file) {
  var sqlite;
  try { sqlite = require('node:sqlite'); } catch (e) {
    this.note('当前运行时无 node:sqlite，通知抓取不可用');
    return false;
  }
  var db;
  try { db = new sqlite.DatabaseSync(file); } catch (e) {
    this.note('打开通知库副本失败: ' + e.message);
    return false;
  }
  var rows = [];
  try {
    // 绝不能直接 select ArrivalTime / DataVersion：64 位整数超出 JS 安全范围会抛 RangeError
    rows = db.prepare(
      'select n.Id as id, cast(n.ArrivalTime as text) as at, n.Type as kind, ' +
      'n.Payload as payload, h.PrimaryId as aumid ' +
      'from Notification n left join NotificationHandler h on h.RecordId = n.HandlerId ' +
      'order by n.ArrivalTime desc limit ' + ROW_LIMIT
    ).all();
  } catch (e) {
    try {
      rows = db.prepare(
        'select Id as id, cast(ArrivalTime as text) as at, Type as kind, Payload as payload, "" as aumid ' +
        'from Notification order by ArrivalTime desc limit ' + ROW_LIMIT
      ).all();
    } catch (e2) {
      db.close();
      this.note('查询通知失败: ' + e2.message);
      return false;
    }
  }
  db.close();
  this.ready = true;
  this.scanned = rows.length;
  this.ingest(rows);
  return true;
};

NotifCenter.prototype.ingest = function (rows) {
  var fresh = [];
  var unknown = [];
  var unswept = false;
  var dirty = false;
  for (var i = rows.length - 1; i >= 0; i--) {     // 旧 -> 新，按到达顺序弹
    var row = rows[i];
    var buf = toBuffer(row.payload);
    if (!buf || !buf.length) continue;
    var xml = decodePayload(buf);
    var kind = String(row.kind || '').toLowerCase();
    var isToast = kind === 'toast' || (kind.indexOf('toast') >= 0) || xml.indexOf('<toast') >= 0;
    if (!isToast) continue;                        // 磁贴更新（tile）不进通知中心，跳过
    this.toasts += 1;

    var parsed = parseToast(xml);
    if (!parsed.title && !parsed.body) continue;
    var at = fileTimeToDate(row.at);
    var key = String(row.id) + ':' + String(row.at);
    if (this.seen[key]) continue;
    this.seen[key] = Date.now();
    dirty = true;
    if (at.getTime() < this.baseline - 12000) continue;   // 启动前的历史消息：只登记，不打扰
    if (Date.now() - at.getTime() > FRESH_MS) continue;
    var aumid = String(row.aumid || '');
    if (!this.accept(aumid, parsed)) continue;
    if (aumid && !this.meta[aumid] && unknown.indexOf(aumid) < 0) unknown.push(aumid);
    if (aumid && this.bannerState && this.bannerState.active &&
        !Object.prototype.hasOwnProperty.call(this.bannerState.apps || {}, aumid)) unswept = true;
    fresh.push({ id: row.id, at: at, aumid: aumid, parsed: parsed });
  }
  if (dirty) this._saveSeen();
  if (!fresh.length) return;
  /* 新出现的应用先问一次注册表：查到显示名与图标再弹，卡片抬头才不是「首字 + 灰块」。
     查不到也没关系——最多等 700ms，之后照常弹。 */
  var self = this;
  var sent = false;
  var flush = function () {
    if (sent || self.stopped) return;
    sent = true;
    for (var j = 0; j < fresh.length; j++) self.publish(fresh[j]);
  };
  if (unknown.length) {
    this.lookupMeta(unknown, flush);
    setTimeout(flush, 700);
  } else {
    flush();
  }
  // 这条通知来自还没被"关横幅"覆盖到的应用：补扫一次，下次它就不弹系统横幅了
  if (unswept) this.sweepNew();
};

/** 抓取范围：all = 全部应用（含 QQ 等第三方）；keyword = 只抓关键词 */
NotifCenter.prototype.accept = function (aumid, parsed) {
  var mode = String(this.store.get('notifCenter.mode', 'all') || 'all');
  var hay = (aumid + ' ' + (parsed.title || '') + ' ' + (parsed.body || '') + ' ' + (parsed.brand || '')).toLowerCase();
  var deny = splitWords(this.store.get('notifCenter.deny', ''));
  for (var d = 0; d < deny.length; d++) {
    if (hay.indexOf(deny[d]) >= 0) return false;
  }
  if (mode === 'keyword') {
    var words = DEFAULT_FILTER.concat(splitWords(this.store.get('notifCenter.apps', '')));
    for (var i = 0; i < words.length; i++) {
      if (words[i] && hay.indexOf(words[i]) >= 0) return true;
    }
    return false;
  }
  return true;
};

function splitWords(s) {
  return String(s || '').toLowerCase().split(/[,;、\s]+/).filter(function (x) { return !!x; });
}

/* ---------------- 应用名 / 图标 ---------------- */

NotifCenter.prototype.appOf = function (aumid, parsed) {
  var known = aumid ? this.meta[aumid] : null;
  var name = (known && known.name) || parsed.app || guessName(aumid) || '通知';
  var icon = (known && known.iconUri) ? this.iconOf(known.iconUri) : '';
  var hue = 0;
  for (var i = 0; i < name.length; i++) hue = (hue * 31 + name.charCodeAt(i)) % 360;
  var initial = String(name).trim().charAt(0);
  if (/[a-z]/i.test(initial)) initial = initial.toUpperCase();
  return { name: name, icon: icon, hue: hue, initial: initial || '·' };
};

/** 一次性批量查注册表里的显示名与图标路径（桌面应用自己注册过才有）
 *  done：查完（或失败）后回调一次，调用方据此决定什么时候弹卡片 */
NotifCenter.prototype.lookupMeta = function (ids, done) {
  var finish = typeof done === 'function' ? done : function () {};
  if (!this.worker || !ids || !ids.length) return finish();
  var self = this;
  var todo = [];
  for (var i = 0; i < ids.length; i++) {
    if (this.pendingMeta[ids[i]]) continue;
    this.pendingMeta[ids[i]] = true;
    todo.push(ids[i]);
  }
  if (!todo.length) return finish();
  this.worker.request('appmeta', { ids: todo }, function (err, data) {
    if (err) {
      for (var k = 0; k < todo.length; k++) delete self.pendingMeta[todo[k]];
      return finish();
    }
    var list = (data && data.apps) || [];
    var changed = false;
    for (var j = 0; j < list.length; j++) {
      var it = list[j] || {};
      var id = String(it.id || '');
      if (!id) continue;
      delete self.pendingMeta[id];
      if (!it.name && !it.icon) continue;
      self.meta[id] = { name: String(it.name || ''), iconUri: String(it.icon || ''), at: Date.now() };
      changed = true;
    }
    if (changed) self._saveMeta();
    finish();
  });
};

NotifCenter.prototype.iconOf = function (uri) {
  if (!uri) return '';
  if (this.icons[uri] !== undefined) return this.icons[uri];
  var file = localPath(uri);
  if (!file) { this.icons[uri] = ''; return ''; }
  var url = toDataUrl(file, 64);
  this.icons[uri] = url;
  return url;
};

/** toast 里的那张图：hero（截图/大图）> appLogoOverride（头像）> inline */
NotifCenter.prototype.thumbOf = function (src) {
  if (!src) return '';
  if (this.thumbs[src] !== undefined) return this.thumbs[src];
  var file = localPath(src);
  if (!file) return '';
  try {
    var st = fs.statSync(file);
    if (!st.isFile() || st.size > THUMB_MAX_BYTES) return '';
  } catch (e) { return ''; }
  var url = toDataUrl(file, 96);
  if (Object.keys(this.thumbs).length > 24) this.thumbs = {};
  this.thumbs[src] = url;
  return url;
};

function toDataUrl(file, width) {
  try {
    var ni = require('electron').nativeImage;
    var img = ni.createFromPath(file);
    if (!img || img.isEmpty()) return '';
    var size = img.getSize();
    if (size.width > width) {
      img = img.resize({ width: width, height: Math.max(1, Math.round(size.height * width / size.width)), quality: 'good' });
    }
    return img.toDataURL();
  } catch (e) { return ''; }
}

/** file:// / 本地路径 -> 本地路径；http(s) 与 ms-appx: 一律不取（不联网、不猜包内路径） */
function localPath(src) {
  var s = String(src || '').trim();
  if (!s) return '';
  if (/^https?:/i.test(s) || /^ms-appx:/i.test(s) || /^data:/i.test(s)) return '';
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '');
    if (s.charAt(0) === '/') s = s.slice(1);      // file:///C:/x -> C:/x
    try { s = decodeURIComponent(s); } catch (e) { /* 保留原样 */ }
  }
  return s;
}

/* ---------------- 事件 ---------------- */

/** 转成应用内通知包。注意别叫 emit：那是 EventEmitter 的方法名，覆盖了就发不出事件了。 */
NotifCenter.prototype.publish = function (item) {
  var p = item.parsed;
  var app = this.appOf(item.aumid, p);
  var url = protocolUrl(p);
  this.captured += 1;
  this.log.info('notifCenter', '接管通知: ' + app.name + ' / ' + p.title);
  EventEmitter.prototype.emit.call(this, 'notification', {
    kind: 'notif',
    tone: 'normal',
    title: p.title || app.name,
    body: p.body || '',
    date: item.at,
    lines: [],
    payload: {
      appId: item.aumid || '',
      notifId: item.id,
      appName: app.name,
      icon: app.icon,
      hue: app.hue,
      initial: app.initial,
      thumb: this.thumbOf(p.image),
      url: url,
      hasLink: !!url
    }
  });
};

/** 只有协议激活（activationType="protocol"）才给"打开"按钮，其余一律不带链接 */
function protocolUrl(p) {
  var launch = String(p.launch || '');
  if (!launch) return '';
  var act = String(p.activation || '').toLowerCase();
  if (act && act !== 'protocol') return '';
  if (!/^(ms-[a-z0-9.+-]+:|https?:\/\/)/i.test(launch)) return '';
  return launch;
}

/* ---------------- 解析 ---------------- */

function toBuffer(v) {
  if (!v) return null;
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === 'string') return Buffer.from(v, 'utf8');
  return null;
}

function decodePayload(buf) {
  if (buf.length > 1 && buf[0] === 0xFF && buf[1] === 0xFE) return buf.toString('utf16le');
  if (buf.length > 2 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return buf.toString('utf8').slice(1);
  // 没有 BOM 的 UTF-16LE：ASCII 区每隔一个字节就是 0
  var probe = Math.min(buf.length, 80);
  var zeros = 0;
  for (var i = 1; i < probe; i += 2) if (buf[i] === 0) zeros++;
  if (zeros > probe / 4) return buf.toString('utf16le');
  return buf.toString('utf8');
}

/** toast XML -> { title, body, image, launch, activation, app, brand } */
function parseToast(xml) {
  var out = { title: '', body: '', image: '', launch: '', activation: '', app: '', brand: '' };
  var texts = [];
  var re = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
  var m;
  while ((m = re.exec(xml)) !== null) {
    var t = normalize(decodeXml(m[1]));
    if (t && texts[texts.length - 1] !== t) texts.push(t);
  }
  // 自适应 toast 会把多个人的消息塞进 group/subgroup，这里按出现顺序取前两条够用了
  out.title = texts.length ? texts[0] : '';
  out.body = texts.length > 1 ? texts.slice(1).join(' ') : '';
  out.image = pickImage(xml);

  var head = /<toast\b([^>]*)>/i.exec(xml);
  if (head) {
    out.launch = attr(head[1], 'launch');
    out.activation = attr(head[1], 'activationType');
  }
  var dn = /DisplayName="([^"]*)"/i.exec(xml);
  var brand = /Brand="([^"]*)"/i.exec(xml);
  if (dn) out.app = normalize(decodeXml(dn[1]));
  if (brand) out.brand = normalize(decodeXml(brand[1]));
  return out;
}

function pickImage(xml) {
  var best = '';
  var fallback = '';
  var re = /<image\b([^>]*)\/?>/gi;
  var m;
  while ((m = re.exec(xml)) !== null) {
    var src = attr(m[1], 'src');
    if (!src) continue;
    var place = attr(m[1], 'placement').toLowerCase();
    if (place === 'hero') return src;
    if (!fallback) fallback = src;
    if (place === 'applogooverride') best = best || src;
  }
  return best || fallback;
}

function attr(s, name) {
  var re = new RegExp(name + '\\s*=\\s*"([^"]*)"', 'i');
  var m = re.exec(String(s || ''));
  return m ? decodeXml(m[1]) : '';
}

function normalize(s) {
  return String(s === undefined || s === null ? '' : s).replace(/\s+/g, ' ').trim();
}

function decodeXml(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, function (_, h) { return String.fromCharCode(parseInt(h, 16)); })
    .replace(/&#(\d+);/g, function (_, d) { return String.fromCharCode(Number(d)); })
    .replace(/&amp;/g, '&');
}

/** AUMID -> 可读名字（没有注册表信息时的兜底） */
function guessName(aumid) {
  var id = String(aumid || '').trim();
  if (!id) return '';
  if (KNOWN[id]) return KNOWN[id];
  var bare = id.split('!')[0];
  if (KNOWN[bare]) return KNOWN[bare];
  var low = bare.toLowerCase();
  if (BRAND[low]) return BRAND[low];
  // 桌面应用：AUMID 常常直接是 exe 全路径
  var file = id.replace(/^file:\/\//i, '');
  if (/[\\/]/.test(file)) {
    var last = file.split(/[\\/]/).pop() || '';
    return last.replace(/\.exe$/i, '');
  }
  var pkg = /^([A-Za-z0-9._-]+?)_[a-z0-9]{13}!(.*)$/.exec(id);
  if (pkg) {
    var tail = pkg[1].split('.').pop();
    if (BRAND[String(tail).toLowerCase()]) return BRAND[String(tail).toLowerCase()];
    return tail || pkg[1];
  }
  return bare.replace(/_[a-z0-9]{13}$/i, '') || '';
}

/** FILETIME（自 1601 起的 100ns）-> Date */
function fileTimeToDate(ft) {
  var n = Number(ft);
  if (!isFinite(n) || n <= 0) return new Date();
  var ms = n / 10000 - 11644473600000;
  var d = new Date(ms);
  return isNaN(d.getTime()) ? new Date() : d;
}

NotifCenter.prototype.status = function () {
  return {
    ready: this.ready, scanned: this.scanned, toasts: this.toasts,
    captured: this.captured, seen: Object.keys(this.seen).length,
    apps: Object.keys(this.meta).length,
    takeOver: !!(this.bannerState && this.bannerState.active),
    pollMs: this.intervalMs
  };
};

module.exports = {
  NotifCenter: NotifCenter,
  parseToast: parseToast,
  fileTimeToDate: fileTimeToDate,
  DEFAULT_FILTER: DEFAULT_FILTER
};
