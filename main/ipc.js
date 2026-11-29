'use strict';

/**
 * 主进程 IPC：渲染层 -> 主进程的唯一入口。
 * 所有对外跳转都经过协议白名单，避免 file:// 或 javascript: 注入。
 */

var SAFE_URL = /^https?:\/\//i;
/* 通知中心的"打开"要激活来源应用的协议（如 ms-screensketch:），
   只放行 ms-* 与 http(s)，file:/javascript: 之类一律拒绝。 */
var SAFE_ACTIVATION = /^(ms-[a-z0-9.+-]+:|https?:\/\/)/i;
var regions = require('./sdk/regions');
var storeMod = require('./state/store');

function register(d) {
  var ipcMain = d.ipcMain;
  var shell = d.shell;
  var app = d.app;
  var store = d.store;
  var log = d.log;
  var wm = d.wm;
  var bus = d.bus;
  var knowledge = d.knowledge;
  var composer = d.composer;
  var media = d.media;
  var notif = d.notif;
  var sys = d.sys;
  var doc = d.doc;
  var undo = d.undo;
  var panelData = d.panelData;
  var timer = d.timer || null;
  var gpu = d.gpu || null;
  var scheduleGreet = typeof d.scheduleGreet === 'function' ? d.scheduleGreet : function () {};
  var onDndChange = typeof d.onDndChange === 'function' ? d.onDndChange : function () {};
  var onTimer = typeof d.onTimer === 'function' ? d.onTimer : function () {};
  var onFloatSync = typeof d.syncFloat === 'function' ? d.syncFloat : function () {};

  function menuInfo() {
    var w = knowledge.snap && knowledge.snap.weather;
    var h = knowledge.snap && knowledge.snap.hot;
    var ts = timer ? timer.snapshot() : null;
    var weather = null;
    if (w && w.now) {
      weather = {
        text: w.now.text || '',
        temp: w.now.tempC == null ? null : Math.round(w.now.tempC),
        range: (w.min24h == null || w.max24h == null) ? '' : Math.round(w.min24h) + '~' + Math.round(w.max24h) + '°',
        city: w.city || ''
      };
    }
    return {
      bandLabel: bus.bandLabel(), time: bus.timeText(),
      date: composer.dateText(new Date()),
      last: bus.lastNotification(),
      weather: weather,
      hot: (h && h.items && h.items[0]) ? String(h.items[0].title || '') : '',
      timer: (ts && ts.active) ? { mode: ts.mode, text: ts.text, running: ts.running } : null
    };
  }

  function safeOpen(url, allowActivation) {
    var ok = typeof url === 'string' &&
      (allowActivation ? SAFE_ACTIVATION.test(url) : SAFE_URL.test(url));
    if (!ok) {
      log.warn('ipc', '拒绝打开非白名单链接: ' + String(url).slice(0, 80));
      return false;
    }
    shell.openExternal(url);
    return true;
  }

  /* ---------------- 启动页 ---------------- */
  ipcMain.on('splash:ready', function () {
    wm.paintSplash();
  });
  ipcMain.on('splash:done', function () {
    // 淡出完成：销毁启动窗口释放资源，并触发启动完成回调（创建竖条）
    wm.finishSplash();
  });

  /* ---------------- 竖条 ---------------- */
  ipcMain.on('bar:ready', function () {
    wm.broadcastCfg(store.all());
    wm.sendBar('ui:media', media.snapshot());
    wm.sendBar('ui:pile', bus.pileList());
    if (wm.expanded && bus.currentPack()) wm.sendBar('ui:pack', bus.currentPack());
    else wm.collapse();
    onFloatSync();                   // 竖条就位后再决定悬浮球要不要出现
  });

  /* 播放卡片：播控 / 拖拽定位 / 音量 / 静音，统一走这一条通道 */
  ipcMain.on('bar:media', function (event, msg) {
    if (!msg || !msg.action) return;
    var action = String(msg.action);
    if (action === 'refresh') { wm.sendBar('ui:media', media.snapshot()); return; }
    media.command(action, msg.args || {}, function (err) {
      if (err) {
        log.warn('ipc', '媒体指令失败 ' + action + ': ' + err.message);
        wm.sendBar('ui:media-error', { action: action, message: err.message });
      }
    });
  });

  /* 悬停菜单里的「正在播放」：不等切歌，随时调出播放卡片 */
  ipcMain.on('bar:open-player', function () {
    bus.show(composer.player(media.snapshot()));
  });

  ipcMain.on('bar:hover', function (event, active) {
    log.debug('ipc', '竖条悬停: ' + active);
    if (!store.get('notify.hoverSettings', true)) return;
    var wide = bus.pileCount() > 0;
    wm.hover(!!active, wide);
    if (active) {
      wm.hideFloat();               // 菜单展开时先让悬浮球让位
      wm.sendBar('ui:menu', menuInfo());
      wm.sendBar('ui:pile', bus.pileList());
    } else {
      onFloatSync();
    }
  });

  ipcMain.on('bar:click', function () {
    if (!store.get('notify.hoverSettings', true)) return;
    wm.hideFloat();
    wm.hover(true, bus.pileCount() > 0);
    wm.sendBar('ui:menu', menuInfo());
    wm.sendBar('ui:pile', bus.pileList());
  });

  /* 临时脏区：点一条重新弹出原卡片，✕ 丢掉一条，清空全丢 */
  ipcMain.on('bar:pile-open', function (event, msg) {
    if (!msg || !msg.id) return;
    wm.hover(false);
    bus.reopen(String(msg.id));
  });
  ipcMain.on('bar:pile-remove', function (event, msg) {
    if (!msg || !msg.id) return;
    bus.pileRemove(String(msg.id));
  });
  ipcMain.on('bar:pile-clear', function () {
    bus.pileClear();
  });

  ipcMain.on('bar:open-settings', function () { wm.openSettings(); });

  /* 拖动竖条：渲染层给相对位移，主进程整窗跟着走，松手时吸附到最近的边 */
  ipcMain.on('bar:drag-start', function (event, msg) { wm.beginDrag(msg && msg.dx, msg && msg.dy); });
  ipcMain.on('bar:drag-move', function (event, msg) { wm.dragTo(msg && msg.dx, msg && msg.dy); });
  ipcMain.on('bar:drag-end', function (event, msg) { wm.endDrag(msg && msg.dx, msg && msg.dy); });

  /* 指针在卡片矩形内 -> 窗口吃鼠标；在透明余量里 -> 穿透到下面那层 */
  ipcMain.on('bar:hit', function (event, inside) { wm.setInteractive(!!inside); });

  ipcMain.on('bar:action', function (event, msg) {
    if (!msg || !msg.id) return;
    var key = msg.key;
    log.info('ipc', '竖条按钮: ' + key + ' (' + msg.id + ')');
    if (key === 'prev' || key === 'next' || key === 'toggle' || key === 'play' || key === 'pause') {
      log.debug('ipc', '播控: ' + key);
      media.command(key, function (err) {
        if (err) log.warn('ipc', '播控失败 ' + key + ': ' + err.message);
      });
      return;   // 卡片留在原地，状态刷新后替换
    }
    if (key === 'weather' || key === 'hot') {
      wm.collapse();
      wm.openPanel(key, panelData(key));
      bus.dismiss(msg.id, key);
      return;
    }
    if (key === 'undo') {
      var cur2 = bus.currentPack();
      var token = cur2 ? cur2.undo : '';
      wm.collapse();
      bus.dismiss(msg.id, key);
      if (!undo || !token) {
        bus.pushEvent({ kind: 'file-undo', tone: 'warn', title: '撤销没做成', body: '这条记录已经过期。', lines: [] });
        return;
      }
      undo.run(token, function (err, report) {
        if (err) {
          bus.pushEvent({ kind: 'file-undo', tone: 'warn', title: '撤销没做成', body: err.message, lines: [] });
          return;
        }
        bus.pushEvent({
          kind: 'file-undo',
          tone: report.fail ? 'warn' : 'info',
          title: report.fail ? report.label + '：部分没成功' : '已撤销' + report.label,
          body: '成功 ' + report.ok + ' 项' + (report.fail ? '，失败 ' + report.fail + ' 项' : ''),
          lines: report.lines
        });
      });
      return;
    }
    if (key === 'open') {
      var pack = bus.currentPack();
      if (pack && pack.payload) safeOpen(pack.payload.url, pack.kind === 'notif');
    }
    wm.collapse();
    /* “暂不处理”不是“忽略”：卡片收回、这条留在临时脏区，等用户回来再点开，
       不会顺手把整个类别静默 30 分钟。 */
    bus.dismiss(msg.id, key, { reason: key === 'no' ? 'snooze' : 'action' });
  });

  /* ---------------- 面板 ---------------- */
  ipcMain.on('panel:ready', function () {
    wm.broadcastCfg(store.all());
    if (timer) wm.sendPanel('ui:timer', timer.snapshot());
  });
  /* 页签切换：主进程记住当前页，收起悬浮球时不会把页面弄丢 */
  ipcMain.on('panel:page', function (event, msg) {
    if (msg && msg.page) wm.panelPage = String(msg.page);
  });
  /* 面板每次进天气/热点页都取一份最新数据（不必等 ui:panel 再推一次） */
  ipcMain.handle('panel:data', function (event, key) {
    key = String(key || '');
    if (key === 'timer') return timer ? timer.snapshot() : null;
    return panelData(key);
  });
  ipcMain.on('panel:close', function () { wm.closePanel(); });
  ipcMain.on('panel:open-url', function (event, url) { safeOpen(url); });

  /* ---------------- 计时 ---------------- */
  ipcMain.on('panel:timer', function (event, msg) {
    if (!timer || !msg || !msg.action) return;
    var action = String(msg.action);
    if (action === 'mode') timer.setMode(msg.mode, msg);
    else if (action === 'start') timer.start(msg.mode, msg);
    else if (action === 'pause') timer.pause();
    else if (action === 'resume') timer.start();
    else if (action === 'toggle') timer.toggle();
    else if (action === 'reset') timer.reset();
    else if (action === 'restart') timer.restart();
    else if (action === 'lap') timer.lap();
    else if (action === 'bump') timer.bump(Number(msg.seconds) || 0);
    else if (action === 'alarm') timer.setAlarm(msg.time, msg.label);
    else if (action === 'alarm-clear') timer.clearAlarm();
    else if (action === 'pin') timer.pin(!!msg.value);
    var snap = timer.snapshot();
    wm.sendPanel('ui:timer', snap);
    onTimer(snap);
  });

  /* 悬浮球点开：直接进计时页 */
  ipcMain.on('float:open', function () {
    wm.hideFloat();
    wm.openPanel('timer', null);
    if (timer) setTimeout(function () { wm.sendPanel('ui:timer', timer.snapshot()); }, 200);
  });

  /* 竖条悬停菜单里的快捷入口：收起竖条，打开对应详情页 */
  ipcMain.on('bar:open-page', function (event, msg) {
    var page = msg && msg.page;
    if (!page) return;
    wm.hover(false);
    wm.collapse();
    wm.openPanel(String(page), panelData(String(page)));
    if (page === 'timer' && timer) setTimeout(function () { wm.sendPanel('ui:timer', timer.snapshot()); }, 200);
  });

  /* ---------------- 设置 ---------------- */
  ipcMain.on('settings:ready', function () {
    wm.broadcastCfg(store.all());
  });

  ipcMain.on('settings:set', function (event, msg) {
    if (!msg || typeof msg.path !== 'string') return;
    store.set(msg.path, msg.value);
    applyLive(msg.path, msg.value);
    if (msg.path.indexOf('dnd.') === 0) onDndChange();
  });

  ipcMain.on('settings:invoke', function (event, msg) {
    var name = msg && msg.name;
    if (name === 'quit') {
      store.flush();
      app.quit();
    } else if (name === 'restart') {
      store.flush();
      app.relaunch();
      app.quit();
    } else if (name === 'closeSettings') {
      if (wm.settings && !wm.settings.isDestroyed()) wm.settings.close();
    } else if (name === 'relayout') {
      wm.reposition();
    } else if (name === 'resetAnchor') {
      wm.resetAnchor();
    } else if (name === 'previewGreeting') {
      bus.greeting(true, msg && msg.tone);
    } else if (name === 'testNotify') {
      // 自检用：走一遍正常的提醒链路，确认卡片能弹出来
      bus.alert({
        kind: 'system', tone: 'info', title: '测试通知',
        body: '看到这条说明通知链路正常。',
        lines: ['来自 NoSense 自检']
      });
    } else if (name === 'clearPile') {
      bus.pileClear();
    } else if (name === 'refreshWeather') {
      knowledge.refreshWeather(function () { wm.broadcastCfg(store.all()); });
    } else if (name === 'openDataDir') {
      shell.openPath(store.dirs().root);
    } else if (name === 'openLogDir') {
      shell.openPath(store.dirs().log);
    } else if (name === 'gpuRetry') {
      /* 重新尝试硬件加速：清掉自动回退标记与用户开关，然后重启 */
      if (gpu && gpu.reset) gpu.reset();
      store.set('ui.disableGpu', false);
      store.flush();
      app.relaunch();
      app.quit();
    }
  });

  ipcMain.handle('gpu:status', function () {
    if (gpu && gpu.status) return gpu.status();
    return { disabled: false, manual: false, auto: false, tries: 0, reason: '', crashes: 0 };
  });

  ipcMain.handle('settings:get', function () {
    // greetDefaults 给“恢复默认”用：文案库只在主进程维护一份，前端别抄第二份
    var def = storeMod.defaults();
    return {
      cfg: store.all(),
      info: d.info(),
      greetDefaults: { warm: def.greet.warm, absurd: def.greet.absurd }
    };
  });

  ipcMain.handle('settings:regions', function (event, query) {    return new Promise(function (resolve) {
      regions.search(d.app, (query && query.q) || '', function (err, list) {
        resolve(err ? [] : list);
      });
    });
  });

  ipcMain.handle('settings:logs', function (event, query) {
    var q = query || {};
    return log.tail(q.limit || 120, q.level || 'debug');
  });

  /** 通知自检：返回总开关、免打扰状态、接管状态、通知中心抓取统计与来源开关。
   *  设置页据此判断「这台机器上通知能不能收到、有没有被拦截」。 */
  ipcMain.handle('notif:probe', function () {
    var ns = notif && typeof notif.status === 'function' ? notif.status() : null;
    return {
      enabled: store.get('notify.enabled', true),
      dnd: {
        enabled: store.get('dnd.enabled', true),
        active: store.inDnd(new Date()),
        start: store.get('dnd.start'),
        end: store.get('dnd.end')
      },
      takeOver: store.get('notifCenter.takeOver', true),
      center: ns,
      sources: store.get('sources', {}),
      machine: process.env.COMPUTERNAME || '本机',
      at: Date.now()
    };
  });

  /** 配置改动后立即生效的部分（不需要重启）。
      一次改动只广播一次，避免设置页被连着重建两次而闪。 */
  function applyLive(path, value) {
    var needBroadcast = false;
    if (path === 'bar.alwaysOnTop') wm.setBarTop(value);
    if (path.indexOf('bar.') === 0) {
      // 换边/换对齐时，旧的拖动偏移不该继续叠加（新位置由落点重新算）
      if (path === 'bar.edge' || path === 'bar.align' || path === 'bar.vAlign') {
        store.set('bar.offset', 0);
        store.set('bar.offsetX', 0);
        store.set('bar.offsetY', 0);
      }
      wm.reposition();
      // 贴边方向、横竖、形态都在渲染层的 CSS 变量里，改完必须广播一次
      if (path !== 'bar.alwaysOnTop') needBroadcast = true;
    }
    if (path.indexOf('ui.') === 0 || path.indexOf('font.') === 0) needBroadcast = true;
    // 问候开关 / 频率 / 文案改完立刻按新节奏重排，不必重启
    if (path.indexOf('greet.') === 0) scheduleGreet();
    if (path === 'sources.media') {
      if (value) media.start(); else media.stop();
    }
    if (path === 'sources.notifCenter') {
      if (value) notif.start(); else notif.stop();
    }
    // 抓取范围 / 轮询间隔 / 接管开关：改完立即按新规则生效，不必重启
    if (path.indexOf('notifCenter.') === 0) notif.reconfigure();
    if (path === 'sources.docOpen') {
      if (value) doc.start(); else doc.stop();
    }
    // 过滤规则/扩展名/采样间隔改完立即按新规则重判，不必重启应用
    if (path.indexOf('media.') === 0) media.reconfigure();
    if (path.indexOf('docOpen.') === 0) doc.reconfigure();
    if (path === 'sources.usb' || path === 'sources.battery' || path === 'sources.fileWatch') {
      sys.restart();
    }
    if (path.indexOf('weather.') === 0 || path.indexOf('refresh.') === 0 || path.indexOf('hot.') === 0) {
      knowledge.refreshAll(function () { wm.broadcastCfg(store.all()); });
    }
    if (needBroadcast) wm.broadcastCfg(store.all());
  }
}

module.exports = { register: register };
