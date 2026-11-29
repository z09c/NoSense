'use strict';

/**
 * 信息层：系统状态
 *  - 文件移动/复制/删除（监听桌面、文档、下载）
 *  - USB 设备插拔（轮询 WMI 快照做差集）
 *  - 电池状态（Electron powerMonitor）
 *  - 已运行时长 / 系统时间跳变
 */

var fs = require('fs');
var os = require('os');
var path = require('path');
var EventEmitter = require('events').EventEmitter;
var fsx = require('../util/fsx');

var IGNORE_NAMES = /(^~\$|\.tmp$|\.crdownload$|\.part$|^Thumbs\.db$|^desktop\.ini$|^\.DS_Store$)/i;
var IGNORE_DIRS = /(\\node_modules\\|\\\.git\\|\\AppData\\|\\OneDrive\\|\\$Recycle\.Bin)/i;

function SystemStatus(deps) {
  EventEmitter.call(this);
  this.store = deps.store;
  this.log = deps.log;
  this.worker = deps.worker;
  this.app = deps.app;
  this.powerMonitor = deps.powerMonitor;
  this.watchers = [];
  this.watchedDirs = [];       // 本轮实际监听的目录，对账要按全量来
  this.dirty = {};             // 这一轮有事件的目录
  this.dirState = {};          // 目录现状快照，用来对账出新增/消失/变样
  this.flushTimer = null;
  this.hushMap = {};           // 撤销动作自己造成的变动，路径 -> 静音到什么时候
  this.undo = deps.undo || null;   // 由 main.js 注入，负责影子备份和执行撤销
  this.usbSnapshot = null;
  this.usbFirstRun = true;
  this.battery = null;
  this.bootTime = Date.now() - Math.floor(os.uptime()) * 1000;
  this.lastTick = Date.now();
  this.lastMinute = -1;
  this.lastUptimeReport = Date.now();
  this.timers = [];
}
SystemStatus.prototype = Object.create(EventEmitter.prototype);
SystemStatus.prototype.constructor = SystemStatus;

SystemStatus.prototype.restart = function () {
  this.stop();
  this.start();
};

SystemStatus.prototype.start = function () {
  if (this.store.get('sources.fileWatch', true)) this.watchFiles();
  if (this.store.get('sources.usb', true)) this.startUsb();
  if (this.store.get('sources.battery', true)) this.startBattery();
  this.startClock();
};

SystemStatus.prototype.stop = function () {
  for (var i = 0; i < this.watchers.length; i++) {
    try { this.watchers[i].close(); } catch (e) { /* ignore */ }
  }
  this.watchers = [];
  this.watchedDirs = [];
  for (var j = 0; j < this.timers.length; j++) clearInterval(this.timers[j]);
  this.timers = [];
  if (this.flushTimer) clearTimeout(this.flushTimer);
};

/* ---------------- 系统时间 / 运行时长 ---------------- */

SystemStatus.prototype.startClock = function () {
  var self = this;
  var timer = setInterval(function () {
    var now = Date.now();
    var drift = now - (self.lastTick + 20000);
    if (drift > 300000 || drift < -300000) {
      self.emit('sys', {
        kind: 'clock', tone: 'warn', title: '系统时间变化',
        body: '检测到系统时间跳变 ' + Math.round(drift / 60000) + ' 分钟，当前 ' + fmtTime(new Date(now)) + '。',
        lines: ['（NoSense 的问候时段已按新时间重新计算）']
      });
    }
    self.lastTick = now;

    var minute = new Date(now).getHours() * 60 + new Date(now).getMinutes();
    if (minute !== self.lastMinute) {
      self.lastMinute = minute;
      self.emit('minute', minute);
    }

    var hours = self.store.get('system.uptimeReportHours', 6);
    if (now - self.lastUptimeReport >= hours * 3600000) {
      self.lastUptimeReport = now;
      self.emit('sys', {
        kind: 'uptime', tone: 'info', title: '运行时长',
        body: '本机已连续运行 ' + humanDuration(now - self.bootTime) + '，开机时间 ' + fmtDateTime(new Date(self.bootTime)) + '。',
        lines: []
      });
    }
  }, 20000);
  this.timers.push(timer);
};

/* ---------------- 电池 ---------------- */

SystemStatus.prototype.startBattery = function () {
  var self = this;
  if (!this.powerMonitor || !this.powerMonitor.getSystemBatteryState) return;
  var probe = function () {
    var st;
    try { st = self.powerMonitor.getSystemBatteryState(); } catch (e) { return; }
    if (!st || !st.batteryExists) return;
    var level = Math.round((st.batteryLevel || 0) * 100);
    var charging = !!st.charging;
    var prev = self.battery;
    self.battery = { level: level, charging: charging, at: Date.now() };
    if (!prev) {
      self.emit('sys', {
        kind: 'battery', tone: level <= 20 ? 'warn' : 'info',
        title: '电池状态', body: '当前电量 ' + level + '%，' + (charging ? '正在充电' : '使用电池供电') + '。',
        lines: []
      });
      return;
    }
    if (prev.charging !== charging) {
      self.emit('sys', {
        kind: 'battery', tone: charging ? 'info' : 'warn',
        title: charging ? '已接通电源' : '已断开电源',
        body: '电量 ' + level + '%，' + (charging ? '正在充电。' : '改用电池供电，请注意剩余电量。'),
        lines: []
      });
    } else if (!charging) {
      var marks = [80, 50, 20, 10, 5];
      for (var i = 0; i < marks.length; i++) {
        if (prev.level > marks[i] && level <= marks[i]) {
          self.emit('sys', {
            kind: 'battery', tone: level <= 20 ? 'warn' : 'info',
            title: '电量提醒', body: '电量剩余 ' + level + '%。',
            lines: []
          });
          break;
        }
      }
    }
  };
  probe();
  this.timers.push(setInterval(probe, 45000));
  // 低电关机前的系统级事件也转发一次
  try {
    this.powerMonitor.on('shutdown', function () {
      self.emit('sys', { kind: 'system', tone: 'warn', title: '系统即将关机', body: '收到系统关机信号，配置已保存。', lines: [], sticky: false });
      self.store.flush();
    });
    this.powerMonitor.on('lock-screen', function () {
      self.emit('sys', { kind: 'system', tone: 'info', title: '屏幕已锁定', body: '回到登录界面，NoSense 将继续在后台运行。', lines: [] });
    });
  } catch (e) { /* ignore */ }
};

/* ---------------- USB ---------------- */

SystemStatus.prototype.startUsb = function () {
  var self = this;
  var probe = function () {
    self.worker.request('usb', function (err, json) {
      if (err || !json) {
        if (err && String(err.message).indexOf('超时') < 0) self.log.warn('usb', err.message);
        return;
      }
      var ids = {};
      var items = (json.usb || []).concat(json.drives || []);
      for (var i = 0; i < items.length; i++) ids[items[i].id] = items[i];
      var prev = self.usbSnapshot;
      self.usbSnapshot = ids;
      if (self.usbFirstRun) { self.usbFirstRun = false; return; }
      var added = [], removed = [];
      for (var k in ids) {
        if (!Object.prototype.hasOwnProperty.call(ids, k)) continue;
        if (!prev[k]) added.push(ids[k]);
      }
      for (var p in prev) {
        if (!Object.prototype.hasOwnProperty.call(prev, p)) continue;
        if (!ids[p]) removed.push(prev[p]);
      }
      if (added.length) {
        self.emit('sys', {
          kind: 'usb', tone: 'info', title: 'USB 设备接入',
          body: added.map(friendly).slice(0, 3).join('；'),
          lines: []
        });
      }
      if (removed.length) {
        self.emit('sys', {
          kind: 'usb', tone: 'info', title: 'USB 设备移除',
          body: removed.map(friendly).slice(0, 3).join('；'),
          lines: []
        });
      }
    });
  };
  probe();
  this.timers.push(setInterval(probe, 20000));
};

function friendly(item) {
  var name = String(item.name || '').trim();
  if (!name) name = 'USB 设备';
  if (/^([A-Z]:)\s/.test(name)) return '可移动磁盘 ' + name + (item.free !== undefined ? '（剩余 ' + mb(item.free) + '）' : '');
  return name;
}

function mb(bytes) {
  var n = Number(bytes);
  if (!isFinite(n)) return '?';
  if (n > 1073741824) return (n / 1073741824).toFixed(1) + ' GB';
  return Math.round(n / 1048576) + ' MB';
}

/* ---------------- 文件变动 ---------------- */

var OP_LABEL = {
  copy: '文件复制', paste: '文件粘贴', create: '新建文件',
  move: '文件移动', modify: '文件改动', delete: '文件删除',
  moveout: '文件移出监听目录'
};
var OP_ORDER = ['delete', 'moveout', 'move', 'copy', 'paste', 'create', 'modify'];
var FLUSH_MS = 1400;

function baseOf(p) { return path.basename(p).toLowerCase(); }

/** 去掉资源管理器复制出来的后缀，还原“原件”的文件名 */
function stemOf(name) {
  return name.replace(/(\s*-\s*(?:副本|Copy)|\s*\(\d+\))(?=\.[^.]+$|$)/i, '');
}

/** 回收站 $I 元数据（Win10 v2）：
      0..7 版本 / 8..15 大小 / 16..23 删除时间(FILETIME) / 24..27 原路径字符数 /
      28.. UTF-16LE 原路径（含结尾 \0）。
    只有「原路径精确匹配 + 不是很久以前的旧记录」才算真的删进了回收站。
    否则一律按「移出监听目录」处理：以前把文件挪进别的文件夹也报成删除，
    还给一个永远做不成的「从回收站还原」撤销。 */
function recycleHits(paths, maxAgeMs) {
  var wanted = {}, roots = {}, hits = {};
  for (var i = 0; i < paths.length; i++) {
    wanted[String(paths[i]).toLowerCase()] = true;
    var root = path.parse(paths[i]).root;
    if (root) roots[root.toUpperCase()] = root;
  }
  var cutoff = Date.now() - (maxAgeMs || 300000);
  Object.keys(roots).forEach(function (k) {
    var sids;
    try { sids = fs.readdirSync(path.join(roots[k], '$Recycle.Bin')); } catch (e) { return; }
    for (var s = 0; s < sids.length; s++) {
      var files;
      try { files = fs.readdirSync(path.join(roots[k], '$Recycle.Bin', sids[s])); } catch (e) { continue; }
      for (var f = 0, n = 0; f < files.length && n < 600; f++) {
        if (files[f].charAt(0) !== '$' || files[f].charAt(1) !== 'I') continue;
        n += 1;
        var meta;
        try { meta = fs.readFileSync(path.join(roots[k], '$Recycle.Bin', sids[s], files[f])); } catch (e) { continue; }
        if (meta.length < 30) continue;
        var version = meta.readInt32LE(0);
        var chars = version === 2 ? meta.readInt32LE(24) : 260;
        if (chars <= 0 || chars > 2000 || 28 + chars * 2 > meta.length) continue;
        var origin;
        try {
          origin = meta.slice(28, 28 + chars * 2).toString('utf16le')
            .replace(/\0+$/, '').replace(/[\\/]+$/, '');
        } catch (e) { continue; }
        var low = origin.toLowerCase();
        if (!wanted[low]) continue;
        // 明确是历史旧记录就别拿来背书；时间解析不出来时仍以精确路径匹配为准
        var hi = meta.readUInt32LE(20), lo = meta.readUInt32LE(16);
        var deletedAt = (hi * 4294967296 + lo) / 10000 - 11644473600000;
        if (isFinite(deletedAt) && deletedAt > 0 && deletedAt < cutoff) continue;
        hits[low] = true;
      }
    }
  });
  return hits;
}

SystemStatus.prototype.watchDirs = function () {
  var dirs = this.store.get('system.watchDirs');
  if (dirs && dirs.length) return dirs;
  var out = [];
  var names = ['desktop', 'documents', 'downloads'];
  for (var i = 0; i < names.length; i++) {
    try {
      var p = this.app.getPath(names[i]);
      if (p && fs.existsSync(p)) out.push(p);
    } catch (e) { /* ignore */ }
  }
  return out;
};

SystemStatus.prototype.watchFiles = function () {
  var self = this;
  var dirs = this.watchDirs();
  this.watchedDirs = dirs.slice();
  for (var i = 0; i < dirs.length; i++) {
    (function (dir) {
      self.dirState[dir] = self.listing(dir) || {};   // 先记一份现状，第一次对账才不会把整个目录当成新增
      try {
        var w = fs.watch(dir, { persistent: true }, function (event, filename) {
          if (!filename) return;
          self.onFileEvent(dir, event, filename);
        });
        w.on('error', function (e) { self.log.warn('fileWatch', dir + ': ' + e.message); });
        self.watchers.push(w);
      } catch (e) {
        self.log.warn('fileWatch', '无法监听 ' + dir + ': ' + e.message);
      }
    })(dirs[i]);
  }
  if (dirs.length) {
    this.log.info('fileWatch', '监听目录: ' + dirs.join(', '));
    this.seedShadows(dirs);
  }
};

/** 目录现状（只看这一层）：路径 -> {size, mtime, isDir}，靠对账而不是靠事件猜 */
SystemStatus.prototype.listing = function (dir) {
  var out = {};
  var names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return null; }   // 读不到 != 空目录
  for (var i = 0; i < names.length; i++) {
    var full = path.join(dir, names[i]);
    if (IGNORE_NAMES.test(names[i]) || IGNORE_DIRS.test(full)) continue;
    var st;
    try { st = fs.statSync(full); } catch (e) { continue; }
    out[full.toLowerCase()] = {
      full: full, name: names[i], dir: dir, size: st.size,
      mtime: Math.round(st.mtimeMs), isDir: st.isDirectory()
    };
  }
  return out;
};

/** 撤销“改动”得有改动前的内容才能写回，先把监听目录里的现有文件存一份底 */
SystemStatus.prototype.seedShadows = function (dirs) {
  var self = this;
  if (!this.undo || !this.store.get('system.shadowSeed', true)) return;
  setTimeout(function () {
    var queue = [];
    for (var i = 0; i < dirs.length; i++) {
      var names = [];
      try { names = fs.readdirSync(dirs[i]); } catch (e) { continue; }
      for (var j = 0; j < names.length; j++) queue.push(path.join(dirs[i], names[j]));
    }
    if (!queue.length) return;
    var n = 0, skipped = 0;
    var timer = setInterval(function () {
      for (var k = 0; k < 12 && queue.length; k++) {
        (function (p) {
          self.undo.seed(p, function (err, skip) {
            if (skip) skipped++;
          });
        })(queue.shift());
        n++;
      }
      if (!queue.length) {
        clearInterval(timer);
        self.log.info('fileWatch', '改动前备份就绪：' + n + ' 项（未变化跳过 ' + skipped + ' 项；铺底只收 ≤1.5MB 的小文件，总量 200MB 上限）');
      }
    }, 250);
    self.timers.push(timer);
  }, 6000);
};

/** 文件被拖进「被监听目录下的子文件夹」时，顶层对账只看得到它消失。
    浅扫一层子目录，用 名字 + 大小 + 修改时间 把同一个文件认回来，重判为移动。
    目录不做这种推断（同名文件夹太容易撞），交给回收站/移出逻辑处理。 */
SystemStatus.prototype.findInSubdir = function (v) {
  if (v.isDir) return null;
  var dirs = this.watchedDirs || [];
  for (var i = 0; i < dirs.length; i++) {
    var subs;
    try { subs = fs.readdirSync(dirs[i]); } catch (e) { continue; }
    var scanned = 0;
    for (var j = 0; j < subs.length && scanned < 80; j++) {
      var sub = path.join(dirs[i], subs[j]);
      if (IGNORE_NAMES.test(subs[j]) || IGNORE_DIRS.test(sub)) continue;
      var d;
      try { d = fs.statSync(sub); } catch (e) { continue; }
      if (!d.isDirectory()) continue;
      scanned += 1;
      var full = path.join(sub, v.name);
      var st;
      try { st = fs.statSync(full); } catch (e) { continue; }
      if (st.isDirectory() || v.size !== st.size || v.mtime !== Math.round(st.mtimeMs)) continue;
      return {
        full: full, name: v.name, dir: sub, src: v.full,
        size: st.size, mtime: Math.round(st.mtimeMs), isDir: false
      };
    }
  }
  return null;
};

SystemStatus.prototype.isHushed = function (full) {
  var key = String(full).toLowerCase();
  var until = this.hushMap[key];
  if (!until) return false;
  if (Date.now() >= until) { delete this.hushMap[key]; return false; }
  return true;
};

/** 撤销自己会改动文件，别让监听把这次改动当成新消息再报一遍。
    只按路径静音，不按目录：整个目录吸收掉会把用户紧接着做的真实操作也吞了。 */
SystemStatus.prototype.hush = function (paths, ms) {
  var until = Date.now() + (ms || 4000);
  for (var i = 0; i < (paths || []).length; i++) {
    if (!paths[i]) continue;
    var key = String(paths[i]).toLowerCase();
    if ((this.hushMap[key] || 0) < until) this.hushMap[key] = until;
  }
};

SystemStatus.prototype.onFileEvent = function (dir, event, rel) {
  var full = path.join(dir, rel);
  if (IGNORE_NAMES.test(rel) || IGNORE_DIRS.test(full)) return;
  if (this.isHushed(full)) return;
  this.dirty[dir] = true;
  this.scheduleFlush();
};

SystemStatus.prototype.scheduleFlush = function () {
  var self = this;
  if (this.flushTimer) return;
  this.flushTimer = setTimeout(function () {
    self.flushTimer = null;
    self.flushFiles();
  }, FLUSH_MS);
};

/** 对账：所有监听目录一起重新数一遍，拆成 出现 / 消失 / 变样 三堆 */
SystemStatus.prototype.flushFiles = function () {
  var self = this;
  // 对账要覆盖全部监听目录：文件从桌面挪进文档时，目标目录的事件可能晚到，
  // 只数「本轮有事件的目录」会把一次移动拆成「删了一个 + 又建了一个」。
  var dirs = (this.watchedDirs || []).slice();
  Object.keys(this.dirty).forEach(function (d) { if (dirs.indexOf(d) < 0) dirs.push(d); });
  this.dirty = {};
  var appeared = [], vanished = [], changed = [];

  dirs.forEach(function (dir) {
    var before = self.dirState[dir] || {};
    var after = self.listing(dir);
    if (!after) return;          // 目录暂时读不到（权限/磁盘休眠）：保留旧快照，别把整目录当成被清空
    self.dirState[dir] = after;
    Object.keys(after).forEach(function (k) {
      var e = after[k];
      if (self.isHushed(e.full)) return;
      var b = before[k];
      if (!b) appeared.push(e);
      else if (!e.isDir && (b.mtime !== e.mtime || b.size !== e.size)) changed.push(e);
    });
    Object.keys(before).forEach(function (k) {
      var e = before[k];
      if (self.isHushed(e.full) || after[k]) return;
      vanished.push(e);
    });
  });
  if (!appeared.length && !vanished.length && !changed.length) return;

  var groups = {};
  function push(op, e) { (groups[op] || (groups[op] = [])).push(e); }

  /* 移动/重命名：一个消失一个出现，大小和改动时间完全一致（目录同名）就是同一个文件换了地方。
     事件流里重命名只会给出新名字，不靠对账根本看不出来。 */
  for (var i = vanished.length - 1; i >= 0; i--) {
    var v = vanished[i];
    var paired = false;
    for (var j = appeared.length - 1; j >= 0; j--) {
      var a = appeared[j];
      var same = v.isDir ? v.name.toLowerCase() === a.name.toLowerCase()
        : (v.size === a.size && v.mtime === a.mtime);
      if (!same) continue;
      a.src = v.full;
      vanished.splice(i, 1);
      appeared.splice(j, 1);
      push('move', a);
      paired = true;
      break;
    }
    if (paired) continue;
    // 拖进某个子文件夹：顶层看不见，浅扫一层把它认回来，仍算移动且可撤销
    var nested = self.findInSubdir(v);
    if (nested) {
      vanished.splice(i, 1);
      push('move', nested);
    }
  }
  // 剩下的「消失」：只有回收站里确实有这条原路径的新记录才算删除。
  // 移进没监听的文件夹、剪切走、Shift+Del 都不再冒充「文件删除」。
  var deleted = recycleHits(vanished.map(function (e) { return e.full; }), 5 * 60 * 1000);
  vanished.forEach(function (e) {
    push(deleted[e.full.toLowerCase()] ? 'delete' : 'moveout', e);
  });

  if (!appeared.length) return this.emitGroups(groups, changed);
  // 复制和粘贴在文件系统上长得一样，只有剪贴板能区分：名字还在剪贴板里就是粘贴出来的
  this.worker.request('clip', {}, function (err, data) {
    var clipFiles = (!err && data && data.files) || [];
    appeared.forEach(function (e) {
      var stem = stemOf(e.name);
      var hit = '';
      for (var k = 0; k < clipFiles.length; k++) {
        var n = baseOf(String(clipFiles[k]));
        if (n === baseOf(e.name) || n === stem.toLowerCase()) { hit = String(clipFiles[k]); break; }
      }
      if (hit) { e.src = hit; return push('paste', e); }
      if (stem !== e.name && fs.existsSync(path.join(e.dir, stem))) return push('copy', e);
      push('create', e);
    });
    self.emitGroups(groups, changed);
  });
};

/** 按类别拆开上报：删除 / 移动 / 复制 / 粘贴 / 新建 / 改动 各一条，各带自己的撤销 */
SystemStatus.prototype.emitGroups = function (groups, changed) {
  var self = this;
  if (changed && changed.length) groups.modify = (groups.modify || []).concat(changed);
  OP_ORDER.forEach(function (op) {
    var list = groups[op];
    if (!list || !list.length) return;
    var ops = [];
    if (op === 'delete') ops = list.map(function (e) { return { t: 'bin', path: e.full, name: e.name }; });
    if (op === 'move') ops = list.map(function (e) { return { t: 'move', path: e.src, from: e.full, name: e.name }; });
    if (op === 'copy' || op === 'paste' || op === 'create') {
      ops = list.map(function (e) { return { t: 'drop', path: e.full, name: e.name }; });
    }
    if (op === 'modify') {
      ops = list.filter(function (e) { return self.undo && self.undo.hasShadow(e.full); })
        .map(function (e) { return { t: 'back', path: e.full, name: e.name }; });
    }
    var token = self.undo ? self.undo.record(OP_LABEL[op], ops) : null;
    self.emit('sys', {
      kind: 'file',
      op: op,
      tone: op === 'delete' ? 'warn' : 'info',
      title: OP_LABEL[op],
      files: list.map(function (e) { return { dir: e.dir, name: e.name, path: e.full, from: e.src || '' }; }),
      count: list.length,
      undoToken: token,
      canUndo: !!(token && ops.length),
      noUndo: op === 'moveout' ? '没在回收站里找到，可能移到了别的文件夹，也可能被彻底删除'
        : (op === 'modify' && !ops.length ? '这些文件改动前没有备份，撤不回来' : ''),
      lines: []
    });
    // 记下现在的内容当下一次改动的“改动前”。
    // 改动类只有本来没备份的才补一份：已有备份就是这次撤销要写回的版本，不能被新内容盖掉。
    if (self.undo && op !== 'moveout' && op !== 'delete') {
      for (var s = 0; s < list.length; s++) {
        if (op === 'modify' && self.undo.hasShadow(list[s].full)) continue;
        self.undo.snapshot(list[s].full, function () { });
      }
    }
  });
};

SystemStatus.prototype.snapshot = function () {
  return {
    bootTime: this.bootTime,
    uptimeMs: Date.now() - this.bootTime,
    uptimeText: humanDuration(Date.now() - this.bootTime),
    battery: this.battery,
    watchDirs: this.watchDirs(),
    usbDevices: this.usbSnapshot ? Object.keys(this.usbSnapshot).length : 0
  };
};

function humanDuration(ms) {
  var total = Math.floor(ms / 1000);
  var h = Math.floor(total / 3600);
  var m = Math.floor((total % 3600) / 60);
  if (h >= 24) return Math.floor(h / 24) + ' 天 ' + (h % 24) + ' 小时';
  return h + ' 小时 ' + m + ' 分';
}

function fmtTime(d) { return fsx.clock(d).slice(0, 5); }

function fmtDateTime(d) { return fsx.stamp(d) + ' ' + fmtTime(d); }

module.exports = { SystemStatus: SystemStatus, humanDuration: humanDuration };
