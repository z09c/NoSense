'use strict';

/*
 * NoSense —— 桌面右侧竖条信息助手
 * Copyright (C) 2026 NoSense
 * 本程序是自由软件，可在 GNU 通用公共许可证第 3 版（或更高版本）条款下再分发和/或修改；
 * 详见仓库根目录 LICENSE。
 */

/**
 * 主进程入口（ES5 + CommonJS）。
 * 结构：信息层(sensors/sdk) -> 算法层(knowledge/composer/bus) -> 渲染层(wm+renderer)
 *       数据持久化层(store+logger) 供各层读写。
 */

var electron = require('electron');
var app = electron.app;
var ipcMain = electron.ipcMain;
var shell = electron.shell;
var powerMonitor = electron.powerMonitor;
var path = require('path');

var assets = require('./assets');
var storeMod = require('./state/store');
var loggerMod = require('./state/logger');
var Knowledge = require('./algo/knowledge').Knowledge;
var Composer = require('./algo/composer').Composer;
var Bus = require('./algo/bus').Bus;
var WM = require('./wm').WM;
var Undoer = require('./undo').Undoer;
var Timer = require('./timer').Timer;
var SystemStatus = require('./sensors/systemStatus').SystemStatus;
var MediaSmtc = require('./sensors/mediaSmtc').MediaSmtc;
var NotifCenter = require('./sensors/notifCenter').NotifCenter;
var DocOpen = require('./sensors/docOpen').DocOpen;
var ipc = require('./ipc');
var Collector = require('./util/psworker').Worker;
var gpu = require('./gpu');

var DEV = process.argv.indexOf('--dev') >= 0;


if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  boot();
}

function boot() {
  app.setAppUserModelId('com.nonsense.desktop');
  /* 必须在 ready 之前决定：这块机器上一轮 GPU 崩过，就直接走软件渲染，
     窗口才不会「启动页一闪、竖条永远不出来」。 */
  var gpuState = gpu.early(app);
  if (gpuState.disabled) {
    console.log('[gpu] 兼容渲染已启用（' + (gpuState.manual ? '用户设置' : '自动兜底') + '）');
  }
  process.on('uncaughtException', function (e) {
    if (log) log.error('crash', e.message + ' | ' + (e.stack || '').split('\n').slice(0, 3).join(' <- '));
    else console.log('crash(before-log)', e);
  });
  process.on('unhandledRejection', function (r) {
    if (log) log.warn('promise', '未处理的 Promise 失败: ' + (r && r.message ? r.message : String(r)));
  });

  var store = null;
  var log = null;
  var wm = null;
  var knowledge = null;
  var composer = null;
  var bus = null;
  var sys = null;
  var media = null;
  var notif = null;
  var doc = null;
  var collector = null;
  var undo = null;
  var timer = null;
  var gpuWatcher = null;
  var heartbeat = null;
  var greetTimer = null;
  var lastBand = '';
  var dndActive = false;

  app.on('second-instance', function () {
    if (wm) wm.openSettings();
  });

  app.on('window-all-closed', function () {
    // 没有窗口常驻：竖条被销毁即视为退出（设置里“关闭软件”会显式 quit）。
    // 启动页阶段（splash 尚在、竖条未建）不算“无窗口”，别在这里 quit：
    // 否则 splash 销毁瞬间窗口数归零，会把刚启动的应用误杀掉。
    if (wm && wm.bar) return;
    if (wm && wm.splash) return;
    app.quit();
  });

  app.whenReady().then(start).catch(function (e) {
    /* 打包版最容易出现的 failure mode：启动中途抛异常 -> 一个窗口都没有，
       或者只剩一个没内容的黑窗口。这里给出明确错误框而不是静默失败。 */
    var msg = 'NoSense 启动失败：' + (e && e.stack ? e.stack : String(e));
    try { console.error(msg); } catch (x) { /* ignore */ }
    try { if (log) log.error('app', msg); } catch (x) { /* ignore */ }
    try { electron.dialog.showErrorBox('NoSense 启动失败', msg); } catch (x) { /* ignore */ }
    app.exit(1);
  });

  function start() {
    var root = path.join(app.getPath('userData'), 'nonsense');
    store = new storeMod.Store(root).init(app.getVersion());
    log = new loggerMod.Logger(store.dirs().log, DEV ? 'debug' : 'info', DEV);
    log.info('app', '启动 NoSense v' + app.getVersion() + '（数据目录 ' + root + '）');
    if (gpuState.disabled) log.info('gpu', '兼容渲染已启用：' + (gpuState.manual ? '用户设置' : '上次 GPU 崩溃自动回退'));
    /* GPU 进程连续崩溃时自动切软件渲染并重启；改完再改也是这条链路兜着 */
    gpuWatcher = gpu.watch(app, gpuState, {
      log: log,
      onFallback: function () { try { store.flush(); } catch (e) { /* ignore */ } }
    });

    var ps = assets.ensureExtracted(app, path.join(root, 'ps'));
    if (ps.error) log.warn('assets', ps.error);
    if (ps.copied && ps.copied.length) log.info('assets', '释放采集脚本: ' + ps.copied.join(', '));

    knowledge = new Knowledge(store, log);
    composer = new Composer(store, knowledge);
    wm = new WM({ electron: electron, store: store, log: log, dev: DEV });
    bus = new Bus({
      store: store, log: log, composer: composer, knowledge: knowledge,
      out: {
        show: function (pack) { wm.showPack(pack); },
        // 临时脏区变化时同步给竖条：悬停/点击展开时画在卡片上方
        pile: function (list) { wm.sendBar('ui:pile', list); }
      }
    });

    // 三类系统采集共用一个常驻 PowerShell：每轮 spawn 一次要 ~6s CPU
    collector = new Collector({ script: path.join(ps.dir, 'worker.ps1'), log: log });
    if (store.get('sources.media', true) || store.get('sources.usb', true) ||
        store.get('sources.notifCenter', true) || store.get('sources.docOpen', true)) collector.start();
    undo = new Undoer({
      log: log, worker: collector, dir: path.join(root, 'shadow'),
      hush: function (paths, ms) { if (sys) sys.hush(paths, ms); }
    });
    sys = new SystemStatus({ store: store, log: log, worker: collector, app: app, powerMonitor: powerMonitor, undo: undo });
    media = new MediaSmtc({ store: store, log: log, worker: collector });
    notif = new NotifCenter({ store: store, log: log, worker: collector });
    doc = new DocOpen({ store: store, log: log, worker: collector });

    /* 计时引擎：面板关掉也要继续走，收起后由悬浮球接手显示。 */
    timer = new Timer({
      store: store, log: log,
      onEvent: function (type, payload) { onTimerEvent(type, payload); }
    });
    wm.onPanelClosed = function () { syncFloat(); };
    wm.onCollapsed = function () { syncFloat(); };

    sys.on('sys', function (ev) { bus.pushEvent(ev); });
    sys.on('minute', onMinute);
    media.on('media', function (ev) { bus.pushEvent(ev); });
    // 进度 / 音量 / 播放状态每轮采样都回推一次，播放卡片据此校正本地平滑推算
    media.on('update', function (snap) { wm.sendBar('ui:media', snap); });
    notif.on('notification', function (ev) { bus.pushEvent(ev); });
    doc.on('sys', function (ev) { bus.pushEvent(ev); });

    // 启动页：先显示华为风格的纯图标启动画面，加载完成后淡出销毁，
    // 释放资源后再创建竖条（避免竖条与启动页抢帧，也符合「启动完成后自动收回」）。
    ipc.register({
      ipcMain: ipcMain, shell: shell, app: app, store: store, log: log,
      wm: wm, bus: bus, knowledge: knowledge, composer: composer,
      media: media, notif: notif, sys: sys, doc: doc, undo: undo,
      panelData: panelData, info: collectInfo, scheduleGreet: scheduleGreet,
      timer: timer,
      gpu: gpuWatcher,
      onDndChange: function () { syncDnd(true); },
      onTimer: function () { syncFloat(); },
      syncFloat: function () { syncFloat(); }
    });
    var barCreated = false;
    function ensureBar() {
      if (barCreated) return;
      barCreated = true;
      wm.createBar();
    }
    if (store.get('ui.splash', true) !== false) {
      wm.createSplash(function () { ensureBar(); });
    } else {
      ensureBar();
    }

    if (store.get('sources.media', true)) media.start();
    if (store.get('sources.notifCenter', true)) notif.start();
    if (store.get('sources.docOpen', true)) doc.start();
    sys.start();
    wm.setBarTop(store.get('bar.alwaysOnTop', true));

    lastBand = composer.bandOf(new Date()).key;
    dndActive = store.inDnd(new Date());
    knowledge.refreshAll(function () {
      if (store.get('notify.greetAtStartup', true) && !store.inDnd()) bus.greeting(true);
    });
    scheduleGreet();
    heartbeat = setInterval(tick, 60000);

    try {
      powerMonitor.on('resume', function () {
        log.info('app', '系统唤醒，刷新一次数据源');
        knowledge.refreshAll(function () {});
      });
    } catch (e) { /* ignore */ }
  }

  function tick() {
    knowledge.refreshAll(function () {});
    onMinute(new Date().getHours() * 60 + new Date().getMinutes());
  }

  /** 问候频率：1 小时几次（支持一位小数），按间隔定时推送，带 ±18% 抖动，
      免打扰时段直接跳过但重新排下一次。时段切换时额外补一条。 */
  function scheduleGreet() {
    if (greetTimer) { clearTimeout(greetTimer); greetTimer = null; }
    if (!store.get('greet.enabled', true)) return;
    var perHour = Number(store.get('greet.perHour', 2));
    if (!isFinite(perHour) || perHour <= 0) return;
    perHour = Math.max(0.1, Math.min(24, perHour));
    var wait = Math.max(15000, Math.round(3600000 / perHour * (0.82 + Math.random() * 0.36)));
    greetTimer = setTimeout(function () {
      greetTimer = null;
      if (store.get('greet.enabled', true) && !store.inDnd(new Date())) bus.greeting(true);
      scheduleGreet();
    }, wait);
    log.debug('app', '下一次问候约 ' + Math.round(wait / 1000) + ' 秒后（' + perHour + ' 次/时）');
  }

  /** 每分钟：时段切换时也要立刻问候一次，并把频率计时重新起算 */
  function onMinute() {
    syncDnd(false);
    var band = composer.bandOf(new Date()).key;
    if (band !== lastBand) {
      lastBand = band;
      if (store.get('greet.enabled', true) && !store.inDnd(new Date())) bus.greeting(true);
      scheduleGreet();
    }
  }

  /** 免打扰的「生效 / 失效」是到点自动发生的，界面（左下角状态、竖条 data-dnd）
      必须跟着变；进入失效时把积压的那一条补发出去。 */
  function syncDnd(force) {
    var now = store.inDnd(new Date());
    if (!force && now === dndActive) return;
    var changed = now !== dndActive;
    dndActive = now;
    if (wm) wm.broadcastCfg(store.all());
    if (changed) log.info('app', now ? '进入免打扰时段' : '免打扰结束');
    if (changed && !now && bus) bus.flushDnd();
  }

  /** 悬浮球：只有「真的在计时 / 暂停中 / 设了闹钟」且没有卡片和详情页时才显示 */
  function syncFloat() {
    if (!timer || !wm) return;
    // 竖条还没建好（启动页阶段）先不显示，免得和启动页叠在一起
    if (!wm.bar || wm.bar.isDestroyed()) { wm.hideFloat(); return; }
    var snap = timer.mini();
    var panelOpen = wm.panel && !wm.panel.isDestroyed() && wm.panel.isVisible();
    if (snap.active && !panelOpen && !wm.expanded) wm.updateFloat(snap);
    else wm.hideFloat();
  }

  /** 计时引擎事件：显示推给详情页/悬浮球，到点走一条应用内提醒 */
  function onTimerEvent(type, payload) {
    if (type === 'tick') {
      if (wm && wm.panel && !wm.panel.isDestroyed() && wm.panelPage === 'timer') {
        wm.sendPanel('ui:timer', payload);
      }
      syncFloat();
      return;
    }
    var snap = payload && payload.snap ? payload.snap : payload;
    if (type === 'done') {
      bus.alert({ kind: 'timer', tone: 'warn', title: '倒计时结束', body: '设定的时间到了。', lines: [snap.text] });
    } else if (type === 'goal') {
      bus.alert({ kind: 'timer', tone: 'info', title: '目标达成', body: '正计时到了设定的时长。', lines: [snap.text] });
    } else if (type === 'alarm') {
      bus.alert({
        kind: 'alarm', tone: 'warn', title: '闹钟：' + (payload.label || '闹钟'),
        body: '设的闹钟时间到了。', lines: []
      });
    }
    wm.sendBar('ui:timer-done', snap);
    if (wm && wm.panel && !wm.panel.isDestroyed() && wm.panelPage === 'timer') wm.sendPanel('ui:timer', snap);
    syncFloat();
  }

  function panelData(key) {
    if (key === 'weather') {
      var w = knowledge.snap.weather;
      if (!w) return { now: null };
      return {
        city: w.city, provider: w.provider, observedAt: w.observedAt, now: w.now,
        aqi: w.aqi || null, alerts: w.alerts || [],
        hourly: w.hourly, min24h: w.min24h, max24h: w.max24h
      };
    }
    if (key === 'hot') {
      var h = knowledge.snap.hot;
      return h ? { provider: h.provider, items: h.items } : { items: [] };
    }
    return null;
  }

  function collectInfo() {
    var meta = store.meta || {};
    var now = new Date();
    return {
      app: store.appInfo(),
      firstInstallDate: meta.firstInstallDate,
      daysUsed: meta.daysUsed,
      launches: meta.launches,
      uptimeText: sys ? sys.snapshot().uptimeText : '-',
      bandLabel: composer.bandOf(now).label,
      time: composer.timeText(now),
      dirs: store.dirs(),
      knowledge: knowledge.status(),
      media: media.snapshot(),
      notif: notif.status(),
      docOpen: doc ? doc.status() : null,
      bus: bus.stats()
    };
  }

  app.on('before-quit', function () {
    if (heartbeat) clearInterval(heartbeat);
    if (greetTimer) { clearTimeout(greetTimer); greetTimer = null; }
    if (timer) timer.stop();
    if (undo) undo.flush();        // 影子索引必须落盘，否则下次启动要白拷一遍
    if (sys) sys.stop();
    if (media) media.stop();
    if (notif) notif.stopSync();
    if (doc) doc.stop();
    if (collector) collector.stop();
    if (store) store.flush();
    if (log) log.info('app', '退出，配置已落盘');
  });
}

