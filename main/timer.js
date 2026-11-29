'use strict';

/**
 * 计时引擎：时钟 / 正计时 / 倒计时 / 秒表 / 闹钟。
 *
 * 为什么放在主进程：
 *   - 面板可以随时关掉，计时不能跟着没；收起后还要有悬浮球继续显示。
 *   - 状态落盘（cache/timer.json），重启后按开始时刻继续算，不会「重启即归零」。
 *
 * 时间一律用「累计毫秒 + 起始时刻」表示：
 *   running 时 elapsed = base + (now - startedAt)；暂停时只保留 base。
 *   这样 tick 频率只影响显示刷新，不影响计时精度（不会越跑越慢）。
 */

var MODES = { clock: 1, countup: 1, countdown: 1, stopwatch: 1 };

function two(n) { return n < 10 ? '0' + n : '' + n; }

/** 长格式：不足 1 小时 MM:SS，超过则 H:MM:SS（计时页大号数字用） */
function clockText(ms) {
  var t = Math.max(0, Math.round((ms || 0) / 1000));
  var h = Math.floor(t / 3600);
  var m = Math.floor((t % 3600) / 60);
  var s = t % 60;
  return h > 0 ? h + ':' + two(m) + ':' + two(s) : two(m) + ':' + two(s);
}

/** 秒表带百分秒：MM:SS.cc */
function preciseText(ms) {
  var v = Math.max(0, ms || 0);
  var t = Math.floor(v / 1000);
  var cs = Math.floor((v % 1000) / 10);
  var h = Math.floor(t / 3600);
  var m = Math.floor((t % 3600) / 60);
  var s = t % 60;
  var head = h > 0 ? h + ':' + two(m) : two(m);
  return head + ':' + two(s) + '.' + two(cs);
}

/** 悬浮球用的紧凑格式：H:MM:SS / MM:SS */
function compactText(ms) { return clockText(ms); }

function Timer(deps) {
  deps = deps || {};
  this.store = deps.store;
  this.log = deps.log;
  this.onEvent = typeof deps.onEvent === 'function' ? deps.onEvent : function () {};
  this.state = this._load();
  this._lastText = '';
  this._lastEmitAt = 0;
  this.timer = setInterval(this.tick.bind(this), 200);
  if (this.timer.unref) this.timer.unref();
}

Timer.prototype._load = function () {
  var raw = this.store ? this.store.cacheRead('timer', 0) : null;
  var st = {
    mode: 'idle',            // idle | clock | countup | countdown | stopwatch
    running: false,
    base: 0,                 // 已累计毫秒
    startedAt: 0,            // 本轮开始的绝对时刻
    target: 0,               // 倒计时总时长 / 正计时目标（0 = 不计目标）
    laps: [],                // 秒表计次
    alarmAt: 0,              // 闹钟绝对时刻（0 = 未设）
    alarmLabel: '',
    pinned: false,           // 时钟模式：是否在桌面常驻一个悬浮钟
    updatedAt: Date.now()
  };
  if (raw && typeof raw === 'object' && MODES[raw.mode]) {
    for (var k in st) {
      if (Object.prototype.hasOwnProperty.call(raw, k)) st[k] = raw[k];
    }
    if (!Array.isArray(st.laps)) st.laps = [];
    // 运行中但起始时刻缺失（异常退出）就当作暂停
    if (st.running && !(Number(st.startedAt) > 0)) st.running = false;
    // 倒计时跨重启已经走完：落到「已结束」的静止状态
    if (st.mode === 'countdown' && st.target > 0) {
      var e = this._elapsed(st, Date.now());
      if (e >= st.target) { st.running = false; st.base = st.target; }
    }
  }
  return st;
};

Timer.prototype._save = function () {
  if (!this.store) return;
  try { this.store.cacheWrite('timer', this.state); } catch (e) { /* 缓存失败不影响计时 */ }
};

Timer.prototype._elapsed = function (st, now) {
  var base = Number(st.base) || 0;
  if (!st.running) return Math.max(0, base);
  var started = Number(st.startedAt) || now;
  return Math.max(0, base + Math.max(0, now - started));
};

/** 给渲染层的完整快照 */
Timer.prototype.snapshot = function (now) {
  now = now || Date.now();
  var st = this.state;
  var elapsed = this._elapsed(st, now);
  var remaining = st.mode === 'countdown' && st.target > 0 ? Math.max(0, st.target - elapsed) : 0;
  var progress = null;
  if (st.mode === 'countdown' && st.target > 0) progress = Math.min(1, elapsed / st.target);
  else if (st.mode === 'countup' && st.target > 0) progress = Math.min(1, elapsed / st.target);

  var text, precise = false;
  if (st.mode === 'clock') {
    var d = new Date(now);
    text = two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds());
  } else if (st.mode === 'countdown') {
    text = clockText(remaining);
  } else if (st.mode === 'stopwatch') {
    text = preciseText(elapsed); precise = true;
  } else {
    text = clockText(elapsed);
  }

  var alarm = null;
  if (st.alarmAt) {
    var left = st.alarmAt - now;
    alarm = {
      at: st.alarmAt,
      label: st.alarmLabel || '闹钟',
      time: two(new Date(st.alarmAt).getHours()) + ':' + two(new Date(st.alarmAt).getMinutes()),
      inMs: Math.max(0, left),
      text: left <= 0 ? '已到点' : '还有 ' + clockText(left)
    };
  }

  return {
    mode: st.mode,
    status: st.running ? 'running' : (st.mode === 'idle' ? 'idle' : (st.base > 0 || st.mode === 'clock' ? 'paused' : 'ready')),
    running: !!st.running,
    elapsed: elapsed,
    remaining: remaining,
    target: st.target || 0,
    progress: progress,
    text: text,
    precise: precise,
    canLap: st.mode === 'stopwatch' && st.running,
    laps: st.laps || [],
    alarm: alarm,
    pinned: !!st.pinned,
    /* 悬浮球只在「真的在计时/暂停中/设了闹钟/手动钉住时钟」时出现；
       单纯打开时钟页不算，否则它会一直挂在桌面上。 */
    active: (st.mode !== 'idle' && (st.running || (Number(st.base) || 0) > 0)) ||
      !!st.alarmAt || (st.mode === 'clock' && !!st.pinned),
    clock: two(new Date(now).getHours()) + ':' + two(new Date(now).getMinutes()),
    date: new Date(now).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' }),
    updatedAt: now
  };
};

/** 只给悬浮球的最小快照 */
Timer.prototype.mini = function (now) {
  var s = this.snapshot(now);
  return {
    mode: s.mode, status: s.status, running: s.running, text: s.text,
    progress: s.progress, remaining: s.remaining, elapsed: s.elapsed,
    alarm: s.alarm ? s.alarm.time : '', active: s.active
  };
};

Timer.prototype.setMode = function (mode, opts) {
  if (!MODES[mode]) return this.snapshot();
  opts = opts || {};
  var st = this.state;
  st.mode = mode;
  st.running = false;
  st.base = 0;
  st.startedAt = 0;
  st.laps = [];
  st.target = mode === 'countdown'
    ? Math.max(0, (Number(opts.seconds) || 300) * 1000)
    : (mode === 'countup' ? Math.max(0, (Number(opts.targetSeconds) || 0) * 1000) : 0);
  st.progressNotified = false;
  st.updatedAt = Date.now();
  this._save();
  this._emit(true);
  return this.snapshot();
};

Timer.prototype.start = function (mode, opts) {
  var wantsNew = !!(opts && (Number(opts.seconds) > 0 || Number(opts.targetSeconds) > 0));
  if (mode && (mode !== this.state.mode || wantsNew)) {
    // 换模式 / 预设新时长后继续往下走：点「1 分」应当直接开始，而不是只切模式
    this.setMode(mode, opts);
    if (mode === 'clock') return this.snapshot();
  }
  var st = this.state;
  if (st.mode === 'idle') st.mode = 'clock';
  if (st.running) return this.snapshot();
  // 倒计时已走完再按开始：从满格重来
  if (st.mode === 'countdown' && st.target > 0 && st.base >= st.target) st.base = 0;
  st.startedAt = Date.now();
  st.running = true;
  st.progressNotified = false;
  st.updatedAt = Date.now();
  this._save();
  this._emit(true);
  return this.snapshot();
};

Timer.prototype.pause = function () {
  var st = this.state;
  if (!st.running) return this.snapshot();
  st.base = this._elapsed(st, Date.now());
  st.running = false;
  st.startedAt = 0;
  st.updatedAt = Date.now();
  this._save();
  this._emit(true);
  return this.snapshot();
};

Timer.prototype.toggle = function () {
  return this.state.running ? this.pause() : this.start();
};

Timer.prototype.reset = function () {
  var st = this.state;
  st.base = 0;
  st.startedAt = 0;
  st.running = false;
  st.laps = [];
  st.progressNotified = false;
  st.updatedAt = Date.now();
  this._save();
  this._emit(true);
  return this.snapshot();
};

/** 从倒计时重新开始（按钮「重来」） */
Timer.prototype.restart = function () {
  var st = this.state;
  if (st.mode === 'countdown' && st.target > 0) {
    st.base = 0;
    st.startedAt = Date.now();
    st.running = true;
    st.progressNotified = false;
    st.updatedAt = Date.now();
    this._save();
    this._emit(true);
  } else {
    this.start();
  }
  return this.snapshot();
};

Timer.prototype.lap = function () {  var st = this.state;
  if (st.mode !== 'stopwatch' || !st.running) return this.snapshot();
  var e = this._elapsed(st, Date.now());
  var prev = st.laps.length ? st.laps[st.laps.length - 1].at : 0;
  st.laps.push({ n: st.laps.length + 1, at: e, split: e - prev });
  this._save();
  this._emit(true);
  return this.snapshot();
};

/** 倒计时快捷加时（+1 / +5 分钟）；已经结束时加时等于继续跑 */
Timer.prototype.bump = function (seconds) {
  var st = this.state;
  if (st.mode !== 'countdown') return this.snapshot();
  var add = Math.max(0, Number(seconds) || 0) * 1000;
  if (!add) return this.snapshot();
  var old = Number(st.target) || 0;
  var finished = !st.running && st.base >= old && old > 0;
  st.target = old + add;
  if (finished) {
    st.base = old;
    st.startedAt = Date.now();
    st.running = true;
  }
  st.updatedAt = Date.now();
  this._save();
  this._emit(true);
  return this.snapshot();
};

Timer.prototype.setAlarm = function (hhmm, label) {
  var m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m) return this.snapshot();
  var h = parseInt(m[1], 10);
  var min = parseInt(m[2], 10);
  if (h > 23 || min > 59) return this.snapshot();
  var now = new Date();
  var at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, min, 0, 0);
  if (at.getTime() <= now.getTime()) at = new Date(at.getTime() + 24 * 3600 * 1000);
  this.state.alarmAt = at.getTime();
  this.state.alarmLabel = String(label || '闹钟').slice(0, 24);
  this._save();
  this.log && this.log.info('timer', '闹钟已设：' + hhmm + '（' + new Date(at).toLocaleString('zh-CN') + '）');
  this._emit(true);
  return this.snapshot();
};

Timer.prototype.clearAlarm = function () {
  this.state.alarmAt = 0;
  this.state.alarmLabel = '';
  this._save();
  this._emit(true);
  return this.snapshot();
};

/** 时钟模式：把「现在几点」钉在桌面上（收起的悬浮钟） */
Timer.prototype.pin = function (on) {
  this.state.pinned = !!on;
  this._save();
  this._emit(true);
  return this.snapshot();
};

Timer.prototype._emit = function (force) {
  var snap = this.snapshot();
  var key = snap.mode + '|' + snap.text + '|' + snap.status + '|' + snap.laps.length;
  if (!force && key === this._lastText) return;
  this._lastText = key;
  this._lastEmitAt = Date.now();
  this.onEvent('tick', snap);
};

Timer.prototype.tick = function () {
  var now = Date.now();
  var st = this.state;
  var fired = false;

  /* 完全空闲（没在计时、没设闹钟、也不是时钟页）就别每 200ms 造一次快照，
     省下的是常驻唤醒：这个模块一开机就一直在跑。 */
  if (!st.alarmAt && !st.running && st.mode !== 'clock') return;

  if (st.mode === 'countdown' && st.running && st.target > 0) {
    var e = this._elapsed(st, now);
    if (e >= st.target) {
      st.base = st.target;
      st.running = false;
      st.startedAt = 0;
      this._save();
      fired = true;
      this.log && this.log.info('timer', '倒计时结束');
      this.onEvent('done', this.snapshot(now));
    }
  } else if (st.mode === 'countup' && st.running && st.target > 0 && !st.progressNotified) {
    var e2 = this._elapsed(st, now);
    if (e2 >= st.target) {
      st.progressNotified = true;
      this._save();
      fired = true;
      this.log && this.log.info('timer', '正计时达到目标');
      this.onEvent('goal', this.snapshot(now));
    }
  }

  if (st.alarmAt && now >= st.alarmAt) {
    var label = st.alarmLabel || '闹钟';
    st.alarmAt = 0;
    st.alarmLabel = '';
    this._save();
    fired = true;
    this.log && this.log.info('timer', '闹钟到点：' + label);
    this.onEvent('alarm', { label: label, snap: this.snapshot(now) });
  }

  if (!fired) this._emit(false);
};

Timer.prototype.stop = function () {
  if (this.timer) { clearInterval(this.timer); this.timer = null; }
};

module.exports = { Timer: Timer, clockText: clockText, preciseText: preciseText, compactText: compactText };
