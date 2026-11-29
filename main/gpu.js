'use strict';

/**
 * GPU 兼容兜底。
 *
 * 为什么需要它：Windows 上显卡驱动老旧、虚拟显卡、远程桌面、双显卡切换异常时，
 * Chromium 的 GPU 进程会启动即崩（日志里是 `GPU process exited unexpectedly`）。
 * 表现不是报错，而是「窗口永远画不出来」——启动页停在画面上一动不动、竖条不显示，
 * 用户只能以为软件坏了。
 *
 * 策略（三道）：
 *   1. 启动前：读 cache/gpu-fallback.json 与 config.json 里的 ui.disableGpu，
 *      任一为真就先 app.disableHardwareAcceleration()，根本不让 GPU 进程起来；
 *   2. 运行中：监听 child-process-gone，60 秒内 GPU 连崩 2 次就写标记并自动重启
 *      为兼容渲染（同一会话最多救 2 次，防止无限重启）；
 *   3. 稳定跑一段时间后把「尝试次数」清零，下次再崩还能再救一次；
 *      用户也可以在设置里手动「重新尝试硬件加速」清掉标记。
 */

var fs = require('fs');
var path = require('path');

var MARKER = 'gpu-fallback.json';
var CRASH_LIMIT = 2;            // 60 秒内崩这么多次就认定这块 GPU 不可用
var CRASH_WINDOW = 60000;
var SLOW_LIMIT = 3;             // 有些驱动崩一下能自己恢复，但一直崩就是不行
var SLOW_WINDOW = 300000;
var MAX_TRIES = 2;              // 同一轮故障最多自动重启几次
var STABLE_AFTER = 90000;       // 稳定跑这么久就把计数清零

function markerPath(cacheDir) { return path.join(cacheDir, MARKER); }

function readMarker(cacheDir) {
  try {
    var raw = JSON.parse(fs.readFileSync(markerPath(cacheDir), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch (e) { return {}; }
}

function writeMarker(cacheDir, obj) {
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(markerPath(cacheDir), JSON.stringify(obj));
    return true;
  } catch (e) { return false; }
}

function clearMarker(cacheDir) {
  try { fs.unlinkSync(markerPath(cacheDir)); return true; } catch (e) { return false; }
}

/** 用户开关也要在 Store 初始化前读到，所以直接解析 config.json */
function readManualFlag(configFile) {
  try {
    var cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    return !!(cfg && cfg.ui && cfg.ui.disableGpu);
  } catch (e) { return false; }
}

/**
 * 启动前调用，必须在 app ready 之前（硬件加速只能在 ready 前关）。
 * 返回的状态对象后面交给 watch() 与设置页复用。
 */
function early(app, opts) {
  opts = opts || {};
  var root = opts.root || path.join(app.getPath('userData'), 'nonsense');
  var cacheDir = path.join(root, 'cache');
  var marker = readMarker(cacheDir);
  var manual = readManualFlag(path.join(root, 'config.json'));
  var disabled = manual || !!marker.disableGpu;

  if (disabled) {
    try { app.disableHardwareAcceleration(); } catch (e) { /* 老版本没有该 API */ }
    /* 软件渲染下让着色器缓存落盘只会反复报「文件被占用」，顺手关掉 */
    app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
  }

  return {
    root: root,
    cacheDir: cacheDir,
    disabled: disabled,                 // 本轮是否已关硬件加速
    manual: manual,                     // 用户手动开的
    auto: !!marker.disableGpu,          // 自动兜底留下的
    tries: Number(marker.tries) || 0,
    reason: marker.reason || ''
  };
}

/**
 * 运行中监听。返回 { status(), reset() } 给设置页用。
 * opts.onFallback 在重启前调一次，方便先落盘/记日志。
 */
function watch(app, state, opts) {
  opts = opts || {};
  var log = opts.log;
  var cacheDir = state.cacheDir;
  var crashes = [];
  var relaunching = false;
  var quitting = false;
  var lastLogAt = 0;

  /* 退出时 Chromium 会被 SIGTERM 结束，GPU 进程也报一次 gone——
     那是正常的收尾，不能算「崩溃」，否则每次关软件都白记一笔。 */
  app.on('before-quit', function () { quitting = true; });
  app.on('will-quit', function () { quitting = true; });

  function fallback(reason) {
    if (relaunching) return;
    var marker = readMarker(cacheDir);
    var tries = (Number(marker.tries) || 0) + 1;
    if (tries > MAX_TRIES) {
      if (log) log.error('gpu', '连续回退仍不稳定，已停止自动重启（可在设置-外观里手动开启兼容渲染）');
      return;
    }
    relaunching = true;
    writeMarker(cacheDir, { disableGpu: true, tries: tries, at: Date.now(), reason: reason || 'crashed' });
    if (log) log.warn('gpu', 'GPU 进程连续崩溃（' + (reason || 'crashed') + '），切换为兼容渲染并重启（第 ' + tries + ' 次）');
    setTimeout(function () {
      try { if (opts.onFallback) opts.onFallback(); } catch (e) { /* ignore */ }
      try { app.relaunch(); } catch (e) { /* ignore */ }
      try { app.exit(0); } catch (e) { /* ignore */ }
    }, 300);
  }

  app.on('child-process-gone', function (event, details) {
    if (!details || details.type !== 'GPU') return;
    if (quitting) return;
    /* 被外部结束（任务管理器、安装/更新程序、timeout 杀进程）不算驱动的锅。
       这类是以信号结束，退出码是 128+信号：SIGTERM=143、SIGKILL=137。 */
    var reason = details.reason || '';
    var code = Number(details.exitCode);
    if (reason === 'killed' || reason === 'clean-exit') return;
    if (code >= 128 && code <= 160) return;
    var now = Date.now();
    crashes.push(now);
    crashes = crashes.filter(function (t) { return now - t < SLOW_WINDOW; });
    var inMinute = crashes.filter(function (t) { return now - t < CRASH_WINDOW; }).length;
    /* 兼容渲染下 GPU 进程仍可能反复重启（软渲染也有个 GPU 进程），
       这类崩溃每 10 秒最多记一条，别把日志刷满。 */
    var quiet = state.disabled && (now - lastLogAt < 10000);
    if (log && !quiet) {
      lastLogAt = now;
      log.warn('gpu', 'GPU 进程退出：' + (details.reason || '?') + '（60 秒内第 ' + inMinute + ' 次 / 5 分钟内 ' + crashes.length + ' 次）');
    }
    /* 已经是软件渲染还崩，说明不是 GPU 的问题，重启也没用，别再折腾用户 */
    if (state.disabled) return;
    /* 崩一两次 Chromium 自己会重启 GPU 进程恢复；密集地崩、或者一直崩，才回退 */
    if (inMinute >= CRASH_LIMIT || crashes.length >= SLOW_LIMIT) fallback(details.reason);
  });

  /* 稳定运行一段时间后清零尝试次数：这次是偶发崩溃，下次出问题仍可自动救 */
  var stableTimer = setTimeout(function () {
    if (relaunching || crashes.length) return;
    var m = readMarker(cacheDir);
    if (!m.tries) return;
    m.tries = 0;
    writeMarker(cacheDir, m);
    if (log) log.debug('gpu', '兼容渲染已稳定运行，回退计数清零');
  }, STABLE_AFTER);
  if (stableTimer.unref) stableTimer.unref();

  return {
    status: function () {
      var m = readMarker(cacheDir);
      return {
        disabled: !!state.disabled,          // 本轮是否关了硬件加速
        manual: readManualFlag(path.join(state.root, 'config.json')),
        auto: !!m.disableGpu,                // 是否由自动兜底写入
        tries: Number(m.tries) || 0,
        reason: m.reason || '',
        crashes: crashes.length,
        at: Number(m.at) || 0
      };
    },
    reset: function () { return clearMarker(cacheDir); }
  };
}

module.exports = {
  early: early,
  watch: watch,
  readMarker: readMarker,
  clearMarker: clearMarker,
  markerPath: markerPath
};
