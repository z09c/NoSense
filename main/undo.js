'use strict';

/**
 * 撤销：给文件类通知记下可回滚的操作，点“撤销”时真的把文件弄回原样。
 * 四类操作各自走各自的路子：
 *   bin   删除过 -> 从回收站还原（回收站里没有就是彻底删除，做不到）
 *   drop  新建/粘贴出来的 -> 送回回收站（不直接抹掉，留二次后悔）
 *   move  移动/重命名过 -> 原路搬回
 *   back  内容改动过 -> 用改动前的影子备份写回
 * 影子备份放在 userData/nonsense/shadow，单文件和总量都有上限，超了就淘汰最旧的。
 */

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

var MAX_FILE = 8 * 1048576;      // 超过 8MB 不做内容备份，代价太高
var BUDGET = 200 * 1048576;      // 影子目录总预算
/* 启动铺底只收小文件：几个 8MB 的大图就能把 200MB 预算吃光，
   把上百个小文档挤出去，于是下次启动又重拷一遍——这才是启动卡顿的来源。
   真发生改动时（snapshot）仍按 MAX_FILE 备份，那是用户确实动了文件。 */
var SEED_MAX = 1.5 * 1048576;
var KEEP = 20;                   // 记住最近多少次撤销
var TTL = 30 * 60 * 1000;        // 超过 30 分钟的记录不再给撤销

function keyOf(p) {
  return crypto.createHash('sha1').update(String(p).toLowerCase()).digest('hex').slice(0, 16);
}

function nameOf(p) { return path.basename(p); }

function Undoer(opts) {
  this.log = opts.log;
  this.worker = opts.worker;
  this.dir = opts.dir;
  this.hush = opts.hush || function () { };
  this.index = {};               // key -> {path, size, at, file}
  this.journal = {};             // token -> {label, ops, at}
  this.order = [];
  this.seq = 0;
  this.saveTimer = null;
  try { fs.mkdirSync(this.dir, { recursive: true }); } catch (e) { /* 已存在 */ }
  this.load();
  this.cleanup();          // 顺手清掉上一版本淘汰后残留的影子文件
}

/* ---------------- 影子备份 ---------------- */

Undoer.prototype.load = function () {
  var self = this;
  try {
    var raw = JSON.parse(fs.readFileSync(path.join(this.dir, 'index.json'), 'utf8'));
    if (raw && raw.entries) {
      Object.keys(raw.entries).forEach(function (k) { self.index[k] = raw.entries[k]; });
    }
  } catch (e) { /* 首次运行没有索引 */ }
  this.trim();
};

Undoer.prototype.save = function () {
  var self = this;
  clearTimeout(this.saveTimer);
  this.saveTimer = setTimeout(function () {
    self.saveTimer = null;
    self.writeIndex();
  }, 800);
};

/** 立即落盘：退出前调用，否则下次启动读不到索引会白重拷一遍 */
Undoer.prototype.flush = function () {
  if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
  this.writeIndex();
};

Undoer.prototype.writeIndex = function () {
  try {
    fs.writeFileSync(path.join(this.dir, 'index.json'), JSON.stringify({ v: 1, entries: this.index }));
  } catch (e) { this.log.warn('undo', '影子索引写不下: ' + e.message); }
};

/** 清掉索引里已经没有的孤儿影子文件（旧版本 trim 之后留下的） */
Undoer.prototype.cleanup = function () {
  var self = this;
  var keep = {};
  Object.keys(this.index).forEach(function (k) {
    keep[self.index[k].file || k] = 1;
  });
  var names = [];
  try { names = fs.readdirSync(this.dir); } catch (e) { return 0; }
  var removed = 0;
  for (var i = 0; i < names.length; i++) {
    if (names[i] === 'index.json' || keep[names[i]]) continue;
    if (!/^[0-9a-f]{16}$/i.test(names[i])) continue;      // 只清我们自己命名的
    try { fs.unlinkSync(path.join(this.dir, names[i])); removed++; } catch (e) { /* 占用中，下次再说 */ }
  }
  if (removed) this.log.info('undo', '清理孤儿影子文件 ' + removed + ' 个');
  return removed;
};

Undoer.prototype.shadowFile = function (key) { return path.join(this.dir, key); };

/** 有没有可用的改动前备份（文件还在、大小对得上） */
Undoer.prototype.hasShadow = function (full) {
  var e = this.index[keyOf(full)];
  if (!e) return false;
  try { return fs.statSync(this.shadowFile(e.file || keyOf(full))).isFile(); } catch (err) { return false; }
};

Undoer.prototype.snapshot = function (full, cb) {
  var self = this;
  var key = keyOf(full), done = cb || function () { };
  var st;
  try { st = fs.statSync(full); } catch (e) { return done(e); }
  if (!st.isFile() || st.size > MAX_FILE) return done(new Error('不适合备份'));
  try {
    fs.copyFileSync(full, this.shadowFile(key));
    /* 源文件是只读时，复制出来的影子也带只读位，下次覆盖会 EACCES */
    try { fs.chmodSync(this.shadowFile(key), 0o666); } catch (e) { /* 忽略 */ }
  } catch (e) { return done(e); }
  this.index[key] = { path: full, size: st.size, at: Date.now(), mtime: Math.round(st.mtimeMs), file: key };
  this.trim();
  this.save();
  this.log.debug('undo', '已备份改动前内容: ' + nameOf(full) + '（' + st.size + ' 字节）');
  done(null);
};

/**
 * 启动时的「铺底」备份：只给还没备份过、或备份后又被改过的文件存档。
 * 之前每启动一次就把桌面/文档/下载整个重拷一遍（几十 MB 起步、几百个小文件），
 * 这在机械盘和笔记本上是实打实的启动卡顿来源。
 * 判据是大小 + 修改时间都一致且影子文件还在 —— 说明内容和上次备份的一样。
 */
Undoer.prototype.seed = function (full, cb) {
  var done = cb || function () { };
  var key = keyOf(full);
  var st;
  try { st = fs.statSync(full); } catch (e) { return done(e); }
  if (!st.isFile() || st.size > SEED_MAX) return done(new Error('太大，不铺底'));
  var e = this.index[key];
  if (e && Number(e.size) === st.size && Number(e.mtime) === Math.round(st.mtimeMs)) {
    try {
      if (fs.statSync(this.shadowFile(e.file || key)).isFile()) return done(null, true);   // 已是最新，跳过
    } catch (err) { /* 影子丢了，老老实实重拷一份 */ }
  }
  return this.snapshot(full, done);
};

/** 超预算就按备份时间淘汰最旧的，连影子文件一起删 */
Undoer.prototype.trim = function () {
  var self = this;
  var list = Object.keys(this.index).map(function (k) { return self.index[k]; });
  var total = 0;
  list.forEach(function (e) { total += Number(e.size) || 0; });
  if (total <= BUDGET) return;
  list.sort(function (a, b) { return a.at - b.at; });
  for (var i = 0; i < list.length && total > BUDGET; i++) {
    var e = list[i], key = keyOf(e.path);
    total -= Number(e.size) || 0;
    delete this.index[key];
    try { fs.unlinkSync(this.shadowFile(key)); } catch (err) { /* 已经不在了 */ }
  }
  this.log.info('undo', '影子备份超出预算，已淘汰到 ' + Math.round(total / 1048576) + ' MB');
};

/* ---------------- 撤销记录 ---------------- */

/** 记一次可撤销的操作，返回 token 给通知卡片带上 */
Undoer.prototype.record = function (label, ops) {
  if (!ops || !ops.length) return null;
  this.seq += 1;
  var token = 'u' + Date.now().toString(36) + this.seq;
  this.journal[token] = { label: label, ops: ops, at: Date.now() };
  this.order.push(token);
  while (this.order.length > KEEP) delete this.journal[this.order.shift()];
  return token;
};

Undoer.prototype.can = function (token) {
  var rec = this.journal[token];
  return !!(rec && Date.now() - rec.at < TTL);
};

/* ---------------- 执行 ---------------- */

Undoer.prototype.run = function (token, cb) {
  var rec = this.journal[token];
  if (!rec) return cb(new Error('这条记录已经过期，无法撤销'));
  var self = this;
  var report = { label: rec.label, ok: 0, fail: 0, lines: [], paths: [] };
  var groups = [
    { t: 'bin', ops: [] }, { t: 'move', ops: [] },
    { t: 'back', ops: [] }, { t: 'drop', ops: [] }
  ];
  rec.ops.forEach(function (op) {
    for (var i = 0; i < groups.length; i++) if (groups[i].t === op.t) groups[i].ops.push(op);
  });
  var paths = [];
  rec.ops.forEach(function (op) { paths.push(op.path); if (op.from) paths.push(op.from); });
  // 撤销自己会动文件，先把这些路径静音；慢操作（回收站还原）做完再续一次
  this.hush(paths, 8000);
  var gi = 0;
  function nextGroup() {
    if (gi >= groups.length) {
      delete self.journal[token];
      var k = self.order.indexOf(token);
      if (k >= 0) self.order.splice(k, 1);
      self.hush(paths, 3000);
      return cb(null, report);
    }
    var g = groups[gi++];
    if (!g.ops.length) return nextGroup();
    self.exec(g.t, g.ops, report, nextGroup);
  }
  nextGroup();
};

Undoer.prototype.exec = function (type, ops, report, done) {
  var self = this;
  function note(line, p) { report.ok += 1; report.lines.push(line); if (p) report.paths.push(p); }
  function fail(op, why) {
    report.fail += 1;
    report.lines.push('没能撤销 ' + nameOf(op.path) + '：' + why);
    self.log.warn('undo', (type === 'bin' ? '还原失败 ' : type === 'drop' ? '送回回收站失败 ' : type) + op.path + '：' + why);
  }

  if (type === 'bin' || type === 'drop') {
    var cmd = type === 'bin' ? 'rbrestore' : 'rbremove';
    this.worker.request(cmd, { Paths: ops.map(function (o) { return o.path; }) }, function (err, data) {
      if (err) { ops.forEach(function (o) { fail(o, err.message); }); return done(); }
      var doneList = (data && data.done) || [];
      var failList = (data && data.failed) || [];
      ops.forEach(function (o) {
        var hit = failList.filter(function (f) { return String(f.path) === String(o.path); })[0];
        if (hit) fail(o, hit.reason || '未知原因');
        else if (doneList.indexOf(o.path) >= 0 || self.exists(o.path) === (type === 'bin')) {
          note((type === 'bin' ? '已还原 ' : '已送回回收站 ') + nameOf(o.path), o.path);
        } else fail(o, type === 'bin' ? '原位置还是没有文件' : '文件还留在原地');
      });
      done();
    });
    return;
  }

  var oi = 0;
  function next() {
    if (oi >= ops.length) return done();
    var op = ops[oi++];
    if (type === 'move') {
      try {
        try { fs.mkdirSync(path.dirname(op.path), { recursive: true }); } catch (e) { /* 已存在 */ }
        fs.renameSync(op.from, op.path);
        note('已搬回 ' + nameOf(op.path), op.path);
      } catch (e) { fail(op, e.message); }
      return next();
    }
    if (type === 'back') {
      var entry = self.index[keyOf(op.path)];
      if (!entry) { fail(op, '没有改动前的备份'); return next(); }
      try {
        fs.copyFileSync(self.shadowFile(keyOf(op.path)), op.path);
        note('已恢复到改动前 ' + nameOf(op.path), op.path);
        self.snapshot(op.path, function () { });   // 恢复后的内容成为新的“改动前”
      } catch (e) { fail(op, e.message); }
      return next();
    }
    next();
  }
  next();
};

Undoer.prototype.exists = function (p) {
  try { return fs.existsSync(p); } catch (e) { return false; }
};

module.exports = { Undoer: Undoer, keyOf: keyOf, MAX_FILE: MAX_FILE };
