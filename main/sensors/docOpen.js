'use strict';

/**
 * 信息层：打开文档 / 启动程序。
 *
 * 采集进程按「进程命令行 + 是否有可见窗口」给出当前被打开的
 * txt / exe / doc 系列 / ppt 系列 / xls 系列文件；本模块按 pid+路径做差集，
 * 只在「新出现」时推一条通知。首轮采样仅作基线，避免应用一启动就把
 * 已经开着的文档全部报一遍。
 *
 * 为什么不用 fs.watch：打开文件本身不产生文件变动事件，监听目录也覆盖不到
 * 任意位置的文件，只有进程命令行能可靠反映「刚刚打开了什么」。
 */

var path = require('path');
var EventEmitter = require('events').EventEmitter;

var DEFAULT_EXTS = 'txt,exe,doc,docx,docm,dot,dotx,dotm,rtf,wps,ppt,pptx,pptm,pot,potx,potm,pps,ppsx,ppsm,xls,xlsx,xlsm,xlsb,xlt,xltx,xltm,csv';

/* 采集进程、宿主及其子进程不该出现在「启动程序」通知里 */
var IGNORE_PROC = ['nonsense', 'electron', 'powershell', 'pwsh', 'conhost', 'openconsole'];

function clamp(v, lo, hi, dflt) {
  var n = Number(v);
  if (!isFinite(n)) return dflt;
  return n < lo ? lo : (n > hi ? hi : Math.round(n));
}

function DocOpen(deps) {
  EventEmitter.call(this);
  this.store = deps.store;
  this.log = deps.log;
  this.worker = deps.worker;
  this.stopped = true;
  this.inFlight = false;
  this.timers = [];
  this.live = {};              // 上一轮仍在的 pid+路径，用来判「新出现」
  this.reported = {};          // path -> 上次提示时间，防止同一文件反复弹
  this.baselineDone = false;
  this._lastWarn = 0;
  this._lastWarnText = '';
}
DocOpen.prototype = Object.create(EventEmitter.prototype);
DocOpen.prototype.constructor = DocOpen;

DocOpen.prototype.pollMs = function () {
  return clamp(this.store.get('docOpen.pollMs', 8000), 3000, 60000, 8000);
};

DocOpen.prototype.start = function () {
  var self = this;
  this.stop();
  this.stopped = false;
  this.baselineDone = false;
  this.live = {};
  this.inFlight = false;
  // 首轮只记基线：主进程刚起来时已有的一堆窗口不算「刚打开」
  this.timers.push(setTimeout(function () { self.tick(); }, 2500));
  this.timers.push(setInterval(function () { self.tick(); }, this.pollMs()));
  this.log.info('docOpen', '打开提示已启用，间隔 ' + this.pollMs() + 'ms');
};

DocOpen.prototype.stop = function () {
  this.stopped = true;
  for (var i = 0; i < this.timers.length; i++) {
    clearTimeout(this.timers[i]);   // Node 里 clearTimeout 同时能清 interval 句柄
  }
  this.timers = [];
  this.inFlight = false;
};

/** 配置改了就按新间隔重来，并重置基线（扩展名变化不该引发一批误报） */
DocOpen.prototype.reconfigure = function () {
  if (this.stopped) return;
  this.start();
};

DocOpen.prototype.tick = function () {
  var self = this;
  if (this.stopped || this.inFlight) return;
  this.inFlight = true;
  this.worker.request('docs', {
    exts: String(this.store.get('docOpen.exts', DEFAULT_EXTS) || DEFAULT_EXTS),
    includeSystemExe: !!this.store.get('docOpen.includeSystemExe', false)
  }, function (err, data) {
    self.inFlight = false;
    if (self.stopped) return;
    if (err) return self.warnOnce('打开检测失败: ' + err.message);
    if (data && data.error) return self.warnOnce('打开检测: ' + data.error);
    var items = (data && data.items) || [];
    self.log.debug('docOpen', '本轮采集 ' + items.length + ' 项' +
      (items.length ? '：' + items.slice(0, 3).map(function (it) { return it.name; }).join('、') : ''));
    self.consume(items);
  });
};

DocOpen.prototype.warnOnce = function (text) {
  var now = Date.now();
  if (text === this._lastWarnText && now - this._lastWarn < 300000) return;
  this._lastWarnText = text;
  this._lastWarn = now;
  this.log.warn('docOpen', text);
};

DocOpen.prototype.consume = function (items) {
  var self = this;
  var now = {}, fresh = [];
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    if (!it || !it.path) continue;
    var proc = String(it.proc || '').toLowerCase().replace(/\.exe$/, '');
    if (IGNORE_PROC.indexOf(proc) >= 0) continue;
    var p = String(it.path);
    var low = p.toLowerCase();
    var key = (it.kind === 'app' ? 'a|' : 'd|') + (it.pid || 0) + '|' + low;
    if (now[key]) continue;
    now[key] = true;
    if (!this.live[key]) fresh.push(it);
  }
  this.live = now;
  if (!this.baselineDone) { this.baselineDone = true; return; }
  if (!fresh.length) return;

  var quietMs = clamp(this.store.get('docOpen.quietMs', 45000), 5000, 600000, 45000);
  var at = Date.now();
  var groups = { doc: [], app: [] };
  for (var j = 0; j < fresh.length; j++) {
    var f = fresh[j];
    var low2 = String(f.path).toLowerCase();
    if (at - (this.reported[low2] || 0) < quietMs) continue;
    this.reported[low2] = at;
    groups[f.kind === 'app' ? 'app' : 'doc'].push(f);
  }
  // reported 只留最近 10 分钟，避免长期运行后无限增长
  var cutoff = at - 600000;
  Object.keys(this.reported).forEach(function (k) {
    if (self.reported[k] < cutoff) delete self.reported[k];
  });

  this.emitGroup(groups.doc, '打开文档');
  this.emitGroup(groups.app, '启动程序');
};

DocOpen.prototype.emitGroup = function (list, title) {
  if (!list.length) return;
  var files = list.map(function (it) {
    var p = String(it.path);
    return {
      dir: it.dir || path.dirname(p),
      name: it.name || path.basename(p),
      path: p,
      from: '',
      app: it.proc || ''
    };
  });
  this.log.info('docOpen', title + ' ' + list.length + ' 项: ' +
    files.slice(0, 4).map(function (f) { return f.name; }).join('、'));
  this.emit('sys', {
    kind: 'file',
    op: 'open',
    tone: 'info',
    title: title,
    files: files,
    count: list.length,
    lines: [],
    canUndo: false
  });
};

DocOpen.prototype.status = function () {
  return {
    enabled: !this.stopped,
    watching: Object.keys(this.live).length,
    pollMs: this.pollMs()
  };
};

module.exports = { DocOpen: DocOpen, DEFAULT_EXTS: DEFAULT_EXTS };
