'use strict';

/**
 * 渲染层窗口管理：
 *  - bar      贴边的小竖条 / 小球（收起 = 细条或圆点，有消息时展开成卡片）
 *  - panel    天气 / 热点弹出面板
 *  - settings 设置窗口
 *
 * 位置模型（拖动 / 吸附 / 变球这一版的核心）：
 *   卡片永远钉在 bar 窗口的正中（CSS 里的 --ax/--ay = 50%），窗口中心 = 吸附锚点。
 *   收起时卡片从锚点朝屏幕内侧长；吸哪条边、往哪个方向展开、是竖条还是横条，
 *   全由 --fx/--fy（按卡片自身尺寸的百分比）决定 —— 换边换向只是 CSS 过渡，
 *   窗口位置一次都不用改，所以不会出现「窗口先跳、卡片后到」的闪帧。
 *
 *   拖动时窗口跟着指针走（卡片相对窗口不动），松手后窗口用逐帧 setBounds
 *   补间到吸附点，卡片同时在合成器里形变回竖条/小球。窗口位移与卡片形变
 *   各自独立：一个在浏览器进程里补间，一个在合成器里跑，互不牵制。
 */

var path = require('path');

/** 页面一律用 loadFile：Electron 自己负责把 Windows 路径转成合法的 file URL。
    手写 'file://' + path 在安装目录含空格、中文、# 等字符时容易解析失败，
    表现就是「窗口出来了但一片黑」（页面根本没加载）。 */
var PAGE = function (rel) { return path.join(__dirname, '..', rel); };

/* ---------- 与 CSS 对齐的缓动 ----------
   渲染层的展开/收起走 --ease-out = cubic-bezier(.05,.7,.1,1)，
   主进程搬窗口（吸附、拉起、位置补间）必须用同一条曲线，
   否则卡片在长、窗口在挪，两边的节奏对不上，边缘会错位一帧。 */
function bezValue(t, a1, a2) {
  var u = 1 - t;
  return 3 * u * u * t * a1 + 3 * u * t * t * a2 + t * t * t;
}

function easeOut(p) {
  if (!(p > 0)) return 0;
  if (p >= 1) return 1;
  var x1 = 0.16, y1 = 1, x2 = 0.3, y2 = 1;
  var t = p;
  for (var i = 0; i < 5; i++) {
    var x = bezValue(t, x1, x2) - p;
    if (Math.abs(x) < 1e-4) break;
    var dx = 3 * (1 - t) * (1 - t) * x1 + 6 * (1 - t) * t * (x2 - x1) + 3 * t * t * (1 - x2);
    if (Math.abs(dx) < 1e-6) break;
    var next = t - x / dx;
    if (!(next > 0)) next = 0;
    else if (next > 1) next = 1;
    if (Math.abs(next - t) < 1e-5) { t = next; break; }
    t = next;
  }
  return bezValue(t, y1, y2);
}

/** 无边框透明窗口偶发不触发 ready-to-show；兜底显示，避免只留下一个看不见的进程 */
function revealWhenReady(win) {
  var shown = false;
  var reveal = function () {
    if (shown || !win || win.isDestroyed()) return;
    shown = true;
    try { win.show(); } catch (e) { /* ignore */ }
  };
  win.once('ready-to-show', reveal);
  setTimeout(reveal, 1200);
}

/** 卡片沿着「远离屏幕边」的方向生长，窗口两侧都要留出展开 + 过冲的位置，
 *  所以窗口是内容尺寸的两倍、中心对齐吸附锚点。多出来的透明部分全程点击穿透。 */
var MOTION_PAD = 48;
var DEFAULT_BALL = 44;
var SNAP_MS = 300;        // 松手吸附：局部范围运动，取 300ms（UX 规范 200~350）
var LIFT_MS = 180;        // 拉起成球：小范围形变，取 180ms
var EDGE_INSET = 12;      // 沿边停靠时距工作区端点的呼吸位
var WORK_INSET = 8;       // 卡片/小球离工作区边界的最小距离

var EDGES = { left: 1, right: 1, top: 1, bottom: 1 };
var ALIGNS = { start: 1, center: 1, end: 1 };

function edgeOf(cfg) {
  var e = cfg && cfg.edge;
  return EDGES[e] ? e : 'right';
}

/** 兼容旧配置：vAlign top/center/bottom 就是现在的 start/center/end */
function alignOf(cfg) {
  if (cfg && ALIGNS[cfg.align]) return cfg.align;
  if (cfg && cfg.vAlign === 'top') return 'start';
  if (cfg && cfg.vAlign === 'bottom') return 'end';
  return 'center';
}

function formOf(cfg) { return cfg && cfg.form === 'ball' ? 'ball' : 'bar'; }

function ballSize(cfg) {
  var n = Number(cfg && cfg.ballSize);
  if (!isFinite(n) || n <= 0) n = DEFAULT_BALL;
  return Math.max(32, Math.min(72, Math.round(n)));
}

function barThick(cfg) {
  var n = Number(cfg && cfg.width);
  if (!isFinite(n) || n <= 0) n = 8;
  return Math.max(4, Math.min(24, Math.round(n)));
}

function barLen(cfg) {
  var n = Number(cfg && cfg.height);
  if (!isFinite(n) || n <= 0) n = 128;
  return Math.max(40, Math.min(480, Math.round(n)));
}

function isVertical(edge) { return edge === 'left' || edge === 'right'; }

/** 收起态尺寸：竖着贴边是「细高」，贴上/下边转 90° 变「扁长」；小球形态四四方方。
 *  这也正是「横纵自适应」的落点：同一根条换条边，宽高直接互换。 */
function idleSize(cfg) {
  if (formOf(cfg) === 'ball') {
    var b = ballSize(cfg);
    return { width: b, height: b };
  }
  var t = barThick(cfg);
  var l = barLen(cfg);
  return isVertical(edgeOf(cfg))
    ? { width: t, height: l }
    : { width: l, height: t };
}

function contentW(cfg) {
  var idle = idleSize(cfg);
  return Math.max(Number(cfg.expandedWidth) || 336, idle.width + 24, idle.height + 24);
}

function contentH(cfg) {
  var idle = idleSize(cfg);
  return Math.max(Number(cfg.maxHeight) || 460, idle.width, idle.height);
}

/** 卡片相对锚点的百分比锚定：贴右边 → 卡片右缘钉在锚点（fx=1），往左长。
 *  沿边方向由 start/center/end 决定钉上缘、中线还是下缘。 */
function dockInfo(cfg) {
  var edge = edgeOf(cfg);
  var align = alignOf(cfg);
  var vertical = isVertical(edge);
  var fx = 0.5, fy = 0.5;
  if (edge === 'left') fx = 0;
  else if (edge === 'right') fx = 1;
  else if (edge === 'top') fy = 0;
  else fy = 1;
  if (align === 'start') { if (vertical) fy = 0; else fx = 0; }
  else if (align === 'end') { if (vertical) fy = 1; else fx = 1; }
  return { edge: edge, align: align, fx: fx, fy: fy };
}

function windowSize(cfg) {
  return {
    width: 2 * (contentW(cfg) + MOTION_PAD),
    height: 2 * (contentH(cfg) + MOTION_PAD)
  };
}

function gapOf(cfg) {
  var g = cfg && cfg.edgeGap;
  return g === undefined ? 6 : Math.max(0, Math.min(80, Number(g) || 0));
}

/** 吸附锚点在屏幕上的位置：跨边方向贴着工作区边，沿边方向按 start/center/end
 *  对齐后再叠加用户拖出来的 offset。展开后的卡片也不许跑出工作区，所以
 *  沿边位置会被这段收一下（宁可把条往回收一点，也不要卡片被屏幕切掉）。 */
function dockPoint(work, cfg) {
  var d = dockInfo(cfg);
  var gap = gapOf(cfg);
  var vertical = isVertical(d.edge);
  var cardAlong = vertical ? contentH(cfg) : contentW(cfg);
  var lo = (vertical ? work.y : work.x) + WORK_INSET;
  var hi = (vertical ? work.y + work.height : work.x + work.width) - WORK_INSET;
  var ref = d.align === 'start' ? lo + EDGE_INSET
    : d.align === 'end' ? hi - EDGE_INSET
      : (lo + hi) / 2;
  var off = Number(cfg.offset);
  if (!isFinite(off)) off = 0;
  var s = Math.round(ref + Math.max(-4000, Math.min(4000, off)));
  if (d.align === 'start') s = Math.min(s, hi - cardAlong);
  else if (d.align === 'end') s = Math.max(s, lo + cardAlong);
  else s = Math.max(lo + cardAlong / 2, Math.min(hi - cardAlong / 2, s));
  s = Math.max(lo, Math.min(hi, s));

  if (vertical) {
    return {
      x: d.edge === 'left' ? work.x + gap : work.x + work.width - gap,
      y: s
    };
  }
  return {
    x: s,
    y: d.edge === 'top' ? work.y + gap : work.y + work.height - gap
  };
}

/** 窗口 bounds：锚点永远落在窗口正中 */
function dockBounds(work, cfg) {
  var p = dockPoint(work, cfg);
  var win = windowSize(cfg);
  return {
    x: Math.round(p.x - win.width / 2),
    y: Math.round(p.y - win.height / 2),
    width: win.width,
    height: win.height
  };
}

/** 松手时按「离哪条边最近」选边，按「落在该边哪一段」选对齐方式，
 *  剩下的距离记成 offset —— 这样条能停在手指松开的地方，卡片又总有地方展开。 */
function pickDock(work, point, cfg) {
  var dl = point.x - work.x;
  var dr = work.x + work.width - point.x;
  var dt = point.y - work.y;
  var db = work.y + work.height - point.y;
  var min = Math.min(dl, dr, dt, db);
  var edge = min === dl ? 'left' : min === dr ? 'right' : min === dt ? 'top' : 'bottom';
  var vertical = isVertical(edge);
  var lo = vertical ? work.y : work.x;
  var len = vertical ? work.height : work.width;
  var pos = vertical ? point.y : point.x;
  var zone = (pos - lo) / Math.max(1, len);
  var align = zone < 0.34 ? 'start' : zone > 0.66 ? 'end' : 'center';
  var ref = align === 'start' ? lo + WORK_INSET + EDGE_INSET
    : align === 'end' ? lo + len - WORK_INSET - EDGE_INSET
      : lo + len / 2;
  var offset = Math.round(pos - ref);
  var lim = Math.round(len / 3);
  return {
    edge: edge,
    align: align,
    offset: Math.max(-lim, Math.min(lim, offset))
  };
}

/** 与设置页、渲染层共用的收起态几何（尺寸 + 锚定比例 + 吸附边） */
function barGeom(cfg, speed) {
  var c = cfg || {};
  var k = Number(speed) > 0 ? Number(speed) : 1;
  var idle = idleSize(c);
  var d = dockInfo(c);
  return {
    visualWidth: idle.width,
    visualHeight: idle.height,
    ball: ballSize(c),
    form: formOf(c),
    edge: d.edge,
    align: d.align,
    fx: d.fx,
    fy: d.fy,
    track: isVertical(d.edge) ? 'v' : 'h',
    menuWidth: Math.max(300, Number(c.hoverWidth) || 0) || 300,
    menuHeight: Math.max(286, Number(c.hoverHeight) || 0) || 286,
    expandMs: Math.round((Number(c.expandMs) || 320) / k),
    collapseMs: Math.round((Number(c.collapseMs) || 180) / k),
    hoverMs: Math.round((Number(c.hoverMs) || 140) / k),
    snapMs: Math.round(SNAP_MS / k),
    liftMs: Math.round(LIFT_MS / k),
    draggable: c.draggable !== false
  };
}

function WM(opts) {
  this.electron = opts.electron;
  this.store = opts.store;
  this.log = opts.log;
  this.dev = !!opts.dev;
  this.bar = null;
  this.panel = null;
  this.settings = null;
  this.splash = null;
  this._splashDone = null;
  this._splashTimer = null;
  this.float = null;            // 计时悬浮球（闪控球）
  this.floatPayload = null;
  this.panelPage = 'weather';
  this.expanded = false;
  this.interactive = null;     // 竖条窗口当前是否吃鼠标（只有卡片矩形内吃）
  this.barWidth = 8;
  this.barHeight = 128;
  this.lastContentHeight = 0;
  this.dragging = false;          // 拖动期间锁住鼠标命中，避免指针滑出细条后整窗穿透
  this.dragWork = null;
  this.liftFrom = null;           // 刚拉起时窗口所在位置
  this.liftTo = null;             // 球心正好在指针下的窗口位置
  this.liftAt = 0;
  this.tweenTimer = 0;
  this.snapping = false;
  this.nearEdge = '';
}

/** 渲染进程异常退出要有迹可循，否则界面只是“空白”很难排查 */
WM.prototype.watch = function (name, win) {
  var self = this;
  var wc = win.webContents;
  win.on('render-process-gone', function (event, details) {
    self.log.error('wm', name + ' 渲染进程退出: ' + (details ? details.reason + '/' + details.exitCode : '未知'));
    if (name === 'bar') self.bar = null;
    if (name === 'panel') self.panel = null;
    if (name === 'settings') self.settings = null;
    if (name === 'float') self.float = null;
  });
  win.on('unresponsive', function () { self.log.warn('wm', name + ' 无响应'); });

  /* Electron 45 起 console-message 变成单个事件对象，旧签名也兼容。
     正式版只记 warning/error，避免 debug 日志刷屏。 */
  wc.on('console-message', function (e, a, b, c, d) {
    var level = a, message = b, line = c, source = d;
    if (e && typeof e.message === 'string') {
      level = e.level === 'error' ? 3 : (e.level === 'warning' ? 2 : 0);
      message = e.message; line = e.lineNumber; source = e.sourceId;
    }
    if (typeof level !== 'number') level = 0;
    if (level < 2 && !self.dev) return;
    self.log.write(level >= 2 ? 'error' : 'debug', 'render:' + name,
      String(message) + ' @' + String(source || '').split('/').pop() + ':' + line);
  });
  wc.on('preload-error', function (event, preloadPath, error) {
    self.log.error('wm', name + ' preload 失败: ' + preloadPath + ' / ' + (error && error.message));
  });
  wc.on('did-fail-load', function (event, code, desc, url) {
    if (code === -3) return;                 // ERR_ABORTED：正常导航被打断
    self.log.error('wm', name + ' 加载失败 ' + code + ' ' + desc + ' ' + url);
  });
  wc.on('did-finish-load', function () { self.log.info('wm', name + ' 页面已加载'); });

  /* did-finish-load 只代表 HTML 到手，不代表 CSS / 脚本 / preload 生效。
     以前“装完只有黑窗口”全靠猜，这里把三个关键标志写进日志。 */
  wc.on('dom-ready', function () {
    setTimeout(function () {
      if (win.isDestroyed()) return;
      wc.executeJavaScript(
        '(function(){return [document.styleSheets.length,typeof window.NoSenseTheme,typeof window.noSense].join("|")})()'
      ).then(function (r) {
        var p = String(r).split('|');
        // 启动页不引入 theme.js（无需主题层），只要求 preload 就位
        var needTheme = name !== 'splash';
        var ok = p[0] !== '0' && (needTheme ? p[1] === 'object' : true) && p[2] === 'object';
        if (!ok) {
          self.log.error('wm', name + ' 渲染自检失败(样式表/主题/preload): ' + r);
        } else {
          self.log.debug('wm', name + ' 渲染自检通过: ' + r);
        }
      }).catch(function () {});
    }, 350);
  });
};

/** 以竖条当前所在显示器为准（跟随鼠标会造成多屏时来回跳） */
WM.prototype.work = function () {
  var screen = this.electron.screen;
  var point;
  if (this.bar && !this.bar.isDestroyed()) {
    var b = this.bar.getBounds();
    point = { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
  } else {
    point = screen.getCursorScreenPoint();
  }
  return screen.getDisplayNearestPoint(point).workArea;
};

WM.prototype.workAt = function (point) {
  return this.electron.screen.getDisplayNearestPoint(point).workArea;
};

/* ---------------- 启动页 ----------------
   纯图标类启动页（华为启动页规范）：独立无边框窗口，品牌色背景 + 居中图标，
   0.3~0.8s 后淡出销毁，释放资源后再显示竖条。窗口置顶、无任务栏、不可交互。 */
WM.prototype.createSplash = function (onDone) {
  var self = this;
  var BrowserWindow = this.electron.BrowserWindow;
  var screen = this.electron.screen;
  var theme = this.store.get('ui.theme', 'light');
  var holdMs = Number(this.store.get('ui.splashMs')) || 600;
  this._splashDone = typeof onDone === 'function' ? onDone : null;

  // 以主显示器工作区为中心，尺寸与图标区匹配（含 name 文字）
  var wa = screen.getPrimaryDisplay().workArea;
  var W = 220, H = 180;
  var x = Math.round(wa.x + (wa.width - W) / 2);
  var y = Math.round(wa.y + (wa.height - H) / 2);

  this.splash = new BrowserWindow({
    width: W, height: H, x: x, y: y,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    focusable: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  this.splash.loadFile(PAGE('renderer/splash/index.html'));
  /* 页面一旦有「已经起来」的信号（加载完成 或 首帧就绪），就把时限改成
     「停留 + 淡出 + 余量」。两个信号哪个先到都算，避免 GPU 异常时
     ready-to-show 不触发而错过重置。 */
  var arm = function (why) {
    if (!self.splash || self.splash.isDestroyed()) return;
    if (self._splashTimer) clearTimeout(self._splashTimer);
    self._splashTimer = setTimeout(function () {
      self._splashTimer = null;
      self.log.warn('wm', '启动页停留超时（' + why + '），强制结束并创建竖条');
      self.finishSplash();
    }, holdMs + 3000);
    if (self._splashTimer.unref) self._splashTimer.unref();
  };
  this.splash.once('ready-to-show', function () {
    if (!self.splash || self.splash.isDestroyed()) return;
    self.splash.show();
    arm('首帧就绪');
  });
  this.splash.webContents.once('did-finish-load', function () { arm('加载完成'); });
  this.watch('splash', this.splash);
  this.splash.on('closed', function () { self.splash = null; });
  if (this.dev) this.splash.webContents.openDevTools({ mode: 'detach' });

  /* 看门狗（第一道）：页面压根没加载出来（文件缺失、渲染进程起不来）时，
     也必须在有限时间内收尾，否则应用会一直停在没有画面的启动窗口上。 */
  if (this._splashTimer) clearTimeout(this._splashTimer);
  this._splashTimer = setTimeout(function () {
    self._splashTimer = null;
    self.log.warn('wm', '启动页未能加载，跳过并创建竖条');
    self.finishSplash();
  }, 8000);
  if (this._splashTimer.unref) this._splashTimer.unref();

  return this.splash;
};

/** 渲染层淡出完成后通知主进程销毁（ipc 'splash:done' 走这里），
 *  并触发启动完成回调（创建竖条）。
 *  注意顺序：必须先创建竖条、再销毁启动页窗口，否则 splash 销毁的瞬间
 *  窗口数归零会触发 window-all-closed -> app.quit()（此时 bar 尚不存在）。 */
WM.prototype.finishSplash = function () {
  if (this._splashTimer) { clearTimeout(this._splashTimer); this._splashTimer = null; }
  var cb = this._splashDone;
  this._splashDone = null;
  if (cb) cb();          // 先创建竖条（bar 就位后再销毁 splash）
  this.closeSplash();
};

WM.prototype.closeSplash = function () {
  if (this._splashTimer) { clearTimeout(this._splashTimer); this._splashTimer = null; }
  if (this.splash && !this.splash.isDestroyed()) {
    try { this.splash.destroy(); } catch (e) { /* ignore */ }
  }
  this.splash = null;
};

/** 渲染层就绪后下发启动页配置（主题 + 停留时长） */
WM.prototype.paintSplash = function () {
  if (!this.splash || this.splash.isDestroyed()) return;
  var theme = this.store.get('ui.theme', 'light');
  var holdMs = Number(this.store.get('ui.splashMs')) || 600;
  this.splash.webContents.send('ui:splash', { theme: theme, holdMs: holdMs });
};

/* ---------------- 竖条 ---------------- */

WM.prototype.createBar = function () {
  var self = this;
  var BrowserWindow = this.electron.BrowserWindow;
  var cfg = this.store.get('bar', {});
  var idle = idleSize(cfg);
  this.barWidth = idle.width;
  this.barHeight = idle.height;
  var bounds = dockBounds(this.work(), cfg);

  this.bar = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    show: false,
    frame: false,
    transparent: true,
    /* 必须显式给全透明底色：不写时 Windows 的 DWM 在部分显卡/远程会话下
       会用黑色填充未合成区域，表现就是「装完只有一个纯黑矩形」。 */
    backgroundColor: '#00000000',
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: cfg.alwaysOnTop !== false,
    focusable: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  this.bar.loadFile(PAGE('renderer/bar/index.html'));
  this.interactive = null;             // 新窗口：别沿用上一个窗口的穿透状态
  this.setInteractive(false);          // 先整窗穿透，渲染层报上来“指针在卡片里”再收回
  this.watch('bar', this.bar);
  revealWhenReady(this.bar);
  if (this.dev) this.bar.webContents.openDevTools({ mode: 'detach' });
  this.bar.on('closed', function () { self.bar = null; });
  this.reposition();
  this.log.debug('wm', '竖条窗口=' + JSON.stringify(this.bar.getBounds()) + ' 可视=' + this.barWidth + 'x' + this.barHeight);
  return this.bar;
};

/** 竖条窗口比卡片大一圈（两侧都要留生长空间），多出来的透明部分必须能点穿到桌面。
    forward:true 让鼠标移动仍然送进页面，所以悬停展开和光源追踪都不受影响。 */
WM.prototype.setInteractive = function (on) {
  on = this.dragging ? true : !!on;
  if (this.interactive === on) return;
  this.interactive = on;
  if (!this.bar || this.bar.isDestroyed()) return;
  this.bar.setIgnoreMouseEvents(!on, { forward: true });
};

/** 窗口尺寸固定：展开/收起只改卡片自身尺寸；吸附时整窗补间到吸附点。
    拖动中不重新吸附，否则窗口会被拉回原处。 */
WM.prototype.reposition = function () {
  if (this.dragging || this.snapping || !this.bar || this.bar.isDestroyed()) return;
  var cfg = this.store.get('bar', {});
  this.bar.setBounds(dockBounds(this.work(), cfg));
};

/* ---------------- 逐帧补间（吸附） ----------------
   setBounds 做主进程侧的位移，和渲染层的 CSS 形变并行；窗口没有重绘，
   只是把合成结果一层层搬过去，比整窗改宽度那种动画轻得多。 */

WM.prototype.stopTween = function () {
  if (this.tweenTimer) { clearTimeout(this.tweenTimer); this.tweenTimer = 0; }
};

WM.prototype.tweenBounds = function (to, ms, done) {
  var self = this;
  this.stopTween();
  if (!this.bar || this.bar.isDestroyed()) return;
  var from = this.bar.getBounds();
  var dur = Math.max(0, Number(ms) || 0);
  if (!dur) {
    this.bar.setBounds(to);
    if (done) done();
    return;
  }
  var t0 = Date.now();
  var step = function () {
    if (!self.bar || self.bar.isDestroyed()) { self.tweenTimer = 0; return; }
    var p = Math.min(1, (Date.now() - t0) / dur);
    var e = easeOut(p);
    self.bar.setBounds({
      x: Math.round(from.x + (to.x - from.x) * e),
      y: Math.round(from.y + (to.y - from.y) * e),
      width: to.width,
      height: to.height
    });
    if (p < 1) self.tweenTimer = setTimeout(step, 16);
    else { self.tweenTimer = 0; if (done) done(); }
  };
  step();
};

/* ---------------- 拖动 / 拉起成球 / 吸附 ----------------
   渲染层负责「按住」手势判定与形态切换，主进程只搬窗口。
   拉起时窗口位置从「锚点在手指上」过渡到「球心在手指上」，两个位置差
   最多半个条长，180ms 内化掉，看上去就是条被抻成了一个球。 */

WM.prototype.beginDrag = function (dx, dy) {
  if (!this.bar || this.bar.isDestroyed()) return;
  var cfg = this.store.get('bar', {});
  if (cfg.draggable === false) {
    // 渲染层可能还拿着旧的 draggable：别把它卡在球形上，直接让它缩回去
    var g0 = barGeom(cfg, this.speed());
    var idle0 = idleSize(cfg);
    this.sendBar('ui:snap', {
      edge: g0.edge, align: g0.align, fx: g0.fx, fy: g0.fy,
      width: idle0.width, height: idle0.height, ms: g0.snapMs
    });
    return;
  }
  this.stopTween();
  this.snapping = false;
  this.dragging = true;
  var bounds = this.bar.getBounds();
  var cur = this.electron.screen.getCursorScreenPoint();
  // 指针按下的位置（现在的指针 - 已产生的位移），球就从这里长出来
  var px = cur.x - (Number(dx) || 0);
  var py = cur.y - (Number(dy) || 0);
  this.dragWork = this.work();
  this.liftFrom = { x: bounds.x, y: bounds.y };
  this.liftTo = { x: px - bounds.width / 2, y: py - bounds.height / 2 };
  this.liftAt = Date.now();
  this.nearEdge = '';
  this.setInteractive(true);
  var g = barGeom(cfg, this.speed());
  this.sendBar('ui:ball', { size: g.ball, ms: g.liftMs, fx: 0.5, fy: 0.5 });
  this.log.debug('wm', '拉起：指针 ' + px + ',' + py + ' 窗口 ' + bounds.x + ',' + bounds.y);
};

WM.prototype.dragTo = function (dx, dy) {
  if (!this.dragging || !this.liftFrom || !this.bar || this.bar.isDestroyed()) return;
  var cfg = this.store.get('bar', {});
  var g = barGeom(cfg, this.speed());
  var k = Math.min(1, (Date.now() - this.liftAt) / Math.max(1, g.liftMs));
  // 先快后慢地把「锚点跟手」换成「球心跟手」，曲线与 CSS 一致
  var e = easeOut(k);
  var b = this.bar.getBounds();
  this.bar.setBounds({
    x: Math.round(this.liftFrom.x + (this.liftTo.x - this.liftFrom.x) * e + (Number(dx) || 0)),
    y: Math.round(this.liftFrom.y + (this.liftTo.y - this.liftFrom.y) * e + (Number(dy) || 0)),
    width: b.width,
    height: b.height
  });
  this.nearHint(b.x + b.width / 2, b.y + b.height / 2);
};

/** 贴近某条边时给渲染层一个「要被吸走」的信号（只在变化时发） */
WM.prototype.nearHint = function (cx, cy) {
  var work = this.dragWork || this.work();
  var d = {
    left: cx - work.x,
    right: work.x + work.width - cx,
    top: cy - work.y,
    bottom: work.y + work.height - cy
  };
  var best = '';
  var min = 1e9;
  for (var k in d) {
    if (!Object.prototype.hasOwnProperty.call(d, k)) continue;
    if (d[k] < min) { min = d[k]; best = k; }
  }
  var near = min <= 64 ? best : '';
  if (near !== this.nearEdge) {
    this.nearEdge = near;
    this.sendBar('ui:near', near);
  }
};

WM.prototype.endDrag = function () {
  if (!this.dragging) return;
  this.dragging = false;
  if (!this.bar || this.bar.isDestroyed()) return;
  var self = this;
  var cfg = this.store.get('bar', {});
  var bounds = this.bar.getBounds();
  var point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  var work = this.workAt(point);
  var pick = pickDock(work, point, cfg);

  this.store.set('bar.edge', pick.edge);
  this.store.set('bar.align', pick.align);
  this.store.set('bar.offset', pick.offset);
  // 旧字段跟着写一份，回退到旧版本时不至于读到一个空位置
  this.store.set('bar.vAlign', pick.align === 'start' ? 'top' : pick.align === 'end' ? 'bottom' : 'center');

  var next = this.store.get('bar', {});
  var g = barGeom(next, this.speed());
  var to = dockBounds(work, next);
  var idle = idleSize(next);
  this.snapping = true;
  /* 形变交给渲染层：卡片从球缩回条，锚定比例换回该边的比例（fx/fy） */
  this.sendBar('ui:snap', {
    edge: g.edge,
    align: g.align,
    fx: g.fx,
    fy: g.fy,
    width: idle.width,
    height: idle.height,
    ms: g.snapMs
  });
  this.tweenBounds(to, g.snapMs, function () {
    self.snapping = false;
    self.liftFrom = null;
    self.liftTo = null;
    self.dragWork = null;
    if (!self.bar || self.bar.isDestroyed()) return;
    self.sendBar('ui:docked', { edge: g.edge, align: g.align });
    self.interactive = null;
    self.setInteractive(false);
    self.broadcastCfg(self.store.all());
    self.log.debug('wm', '吸附到 ' + g.edge + '/' + g.align + ' 偏移 ' + pick.offset
      + ' 窗口 ' + JSON.stringify(self.bar.getBounds()));
  });
};

WM.prototype.resetAnchor = function () {
  this.store.set('bar.edge', 'right');
  this.store.set('bar.align', 'center');
  this.store.set('bar.offset', 0);
  this.store.set('bar.vAlign', 'center');
  this.store.set('bar.offsetX', 0);
  this.store.set('bar.offsetY', 0);
  this.reposition();
  this.broadcastCfg(this.store.all());
};

WM.prototype.windowWidth = function (cfg) { return windowSize(cfg).width; };
WM.prototype.windowHeight = function (cfg) { return windowSize(cfg).height; };

/** 卡片可以占满的最大可视尺寸 */
WM.prototype.contentWidth = function (cfg) { return contentW(cfg); };
WM.prototype.contentHeight = function (cfg) { return contentH(cfg); };

/** 把目标尺寸和时长发给渲染层，由它做过渡 */
WM.prototype.animateTo = function (mode, size, ms) {
  this.sendBar('ui:animate', { mode: mode, width: size.width, height: size.height, ms: ms });
};

/** 动画速率倍率（ui.motion）：1 = 标准，越大越快。所有时长都从这里过一遍，
 *  改设置后立刻生效，不用重启，也不必让渲染层各自记一份。 */
WM.prototype.speed = function () {
  var m = Number(this.store.get('ui.motion', 1));
  if (!isFinite(m) || m <= 0) m = 1;
  return Math.max(0.4, Math.min(2.5, m));
};

WM.prototype.dur = function (ms) {
  return Math.round((Number(ms) || 0) / this.speed());
};

WM.prototype.showPack = function (pack) {
  var cfg = this.store.get('bar', {});
  if (!this.bar || this.bar.isDestroyed()) return;
  var width = Number(cfg.expandedWidth) || 336;
  var height = Math.min(contentH(cfg), estimateHeight(pack, width));
  /* 自动收回：所有卡片都走同一个倒计时（问候、媒体不参与“累积”，见 bus.pileAdd）。
     卡片上的“暂不处理”按钮走同一个倒计时，点它等于立刻收回。 */
  var snoozeSec = Number(this.store.get('notify.snoozeSec', 30));
  if (!isFinite(snoozeSec) || snoozeSec < 0) snoozeSec = 30;
  pack.countdown = snoozeSec > 0 ? { sec: snoozeSec, key: 'no' } : null;
  pack.anim = { width: width, height: height, ms: this.dur(Number(cfg.expandMs) || 320) };
  this.expanded = true;
  this.lastContentHeight = height;
  this.hideFloat();                     // 卡片展开时先收掉悬浮球
  this.sendBar('ui:pack', pack);
};

WM.prototype.collapse = function (done) {
  var cfg = this.store.get('bar', {});
  var ms = this.dur(Number(cfg.collapseMs) || 180);
  this.expanded = false;
  this.lastContentHeight = 0;
  this.animateTo('idle', idleSize(cfg), ms);
  if (this.onCollapsed) this.onCollapsed();
  if (done) setTimeout(done, ms + 30);
};

WM.prototype.sendBar = function (channel, payload) {
  if (!this.bar || this.bar.isDestroyed()) return;
  try {
    // 页面还在加载时发过去会丢（并刷一条 Render frame was disposed）；
    // bar:ready 会把配置、脏区、当前卡片重发一遍。
    if (this.bar.webContents.isLoading() || this.bar.webContents.isDestroyed()) return;
    this.bar.webContents.send(channel, payload);
  } catch (e) { /* 页面正在加载/关闭，忽略 */ }
};

WM.prototype.sendPanel = function (channel, payload) {
  if (!this.panel || this.panel.isDestroyed()) return;
  try {
    if (!this.panel.webContents.isDestroyed()) this.panel.webContents.send(channel, payload);
  } catch (e) { /* 窗口正在关闭，忽略 */ }
};

/** 无消息时悬停/点击竖条 -> 临时展开一小块，弹出设置按钮。
 *  wide = 临时脏区里有东西：展开到卡片宽度，上方那叠消息才排得下。 */
WM.prototype.hover = function (active, wide) {
  if (!this.bar || this.bar.isDestroyed() || this.expanded || this.dragging) return;
  var cfg = this.store.get('bar', {});
  var ms = this.dur(Number(cfg.hoverMs) || 140);
  if (active) {
    this.animateTo('menu', {
      width: wide ? (Number(cfg.expandedWidth) || 336) : Math.max(300, Number(cfg.hoverWidth) || 0 || 300),
      height: Math.max(286, Number(cfg.hoverHeight) || 0 || 286)
    }, ms);
  } else {
    this.animateTo('idle', idleSize(cfg), ms);
  }
};

/** 按展开宽度估算换行：15px 标题约 (宽-40)/15 字/行，13px 正文约 (宽-62)/13 字/行
 *  （正文左侧留 30px 标签列 + 8px 间距，两侧内边距 26px）。 */
function estimateHeight(pack, width) {
  // 播放卡片是固定版式（封面 + 进度条 + 播控 + 音量），按内容算会忽高忽低
  if (pack.kind === 'media' || pack.media) return 286;
  var w = width || 336;
  // 通知中心的卡片是「标题 + 内容」两段式，字号 20px 行高、最多 4 行正文，
  // 有缩略图时正文窄 44px（图 34 + 间距 10），按这个算出来才不会把正文切掉。
  if (pack.kind === 'notif') {
    var p = pack.payload || {};
    var inner = w - 27;
    var bodyW = inner - (p.thumb ? 44 : 0);
    var capT = Math.max(8, Math.floor(inner / 15));
    var capB = Math.max(10, Math.floor(bodyW / 14));
    var tLines = Math.min(2, Math.max(1, Math.ceil(String(pack.title || '').length / capT)));
    var bodyText = (pack.rows && pack.rows[0]) ? String(pack.rows[0].text || '') : '';
    var bLines = bodyText ? Math.min(4, Math.max(1, Math.ceil(bodyText.length / capB))) : 0;
    var nh = 12 + 32 + 6 + tLines * 20;                     // 上内边距 + 抬头 + 标题
    if (bLines) nh += 5 + bLines * 20;
    nh += ((pack.actions || []).length ? 42 : 8) + 12;
    return Math.max(112, Math.min(480, nh));
  }
  var titleCap = Math.max(8, Math.floor((w - 40) / 15));
  var per = Math.max(10, Math.floor((w - 62) / 14));
  var h = 12 + 32 + 9;                                  // 上内边距 + 抬头 32 + 标题上间距
  h += Math.max(1, Math.ceil(String(pack.title || '').length / titleCap)) * 20;
  h += 5;                                               // 正文上间距
  var rows = pack.rows || [];
  for (var i = 0; i < rows.length; i++) {
    var text = String(rows[i].text || '');
    var cap = rows[i].tag ? per : per + 3;
    // 渲染层最多显示 3 行（热点行 2 行），高度按实际显示行数算
    var maxLines = rows[i].tag === '热点' ? 2 : 3;
    var lines = Math.min(maxLines, Math.max(1, Math.ceil(text.length / cap)));
    h += lines * 20 + 6;
  }
  h += (pack.actions || []).length ? 42 : 8;            // 10 间距 + 32 胶囊按钮
  h += 12;                                              // 下内边距
  return Math.max(96, Math.min(480, h));
}

/** 配置变化时同步渲染层（字体、免打扰、竖条尺寸、停靠边等）。
    三个窗口统一拿同一份带 runtime 的快照，设置页才不会丢 dndActive。 */
WM.prototype.broadcastCfg = function (cfg) {
  var view = JSON.parse(JSON.stringify(cfg || this.store.all()));
  view.bar = view.bar || {};
  var d = dockInfo(view.bar);
  view.bar.edge = d.edge;
  view.bar.align = d.align;
  view.runtime = {
    dndActive: this.store.inDnd(new Date()),
    bar: barGeom(view.bar, this.speed())
  };
  this.sendBar('ui:cfg', view);
  this.sendSettings('ui:cfg', view);
  if (this.panel && !this.panel.isDestroyed()) {
    try { if (!this.panel.webContents.isDestroyed()) this.panel.webContents.send('ui:cfg', view); } catch (e) { /* ignore */ }
  }
  if (this.float && !this.float.isDestroyed()) {
    try { if (!this.float.webContents.isDestroyed()) this.float.webContents.send('ui:cfg', view); } catch (e) { /* ignore */ }
  }
};

/* ---------------- 详情页（天气 / 热点 / 日历 / 计时） ----------------
   贴在竖条内侧展开：条在右边就从左边弹出，贴上/下边就往下/上弹，四向自适应。
   页面本身有页签，切换页签不换窗口，只换面板里的内容。 */

var PANEL_SIZE = {
  weather: { w: 440, h: 600 },
  hot: { w: 420, h: 560 },
  calendar: { w: 440, h: 600 },
  timer: { w: 460, h: 640 }
};

WM.prototype.openPanel = function (kind, data) {
  var self = this;
  var BrowserWindow = this.electron.BrowserWindow;
  var page = PANEL_SIZE[kind] ? kind : 'weather';
  var dim = PANEL_SIZE[page];
  var width = dim.w;
  var height = dim.h;
  var cfg = this.store.get('bar', {});
  var d = dockInfo(cfg);
  var size = idleSize(cfg);
  var p = dockPoint(this.work(), cfg);
  var work = this.workAt(p);
  var away = 10;

  this.hideFloat();                     // 详情页打开时先收掉悬浮球，避免两块叠在一起
  this.panelPage = page;

  if (!this.panel || this.panel.isDestroyed()) {
    this.panel = new BrowserWindow({
      width: width,
      height: height,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: true,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });
    this.panel.on('closed', function () {
      self.panel = null;
      self.onPanelClosed && self.onPanelClosed();
    });
    this.panel.on('blur', function () { self.closePanel(); });
    this.panel.loadFile(PAGE('renderer/panel/index.html'));
    this.watch('panel', this.panel);
  }

  var x, y;
  if (d.edge === 'right') {
    x = p.x - size.width - away - width;
    y = p.y - (d.fy === 0.5 ? height / 2 : d.fy === 0 ? 0 : height);
  } else if (d.edge === 'left') {
    x = p.x + size.width + away;
    y = p.y - (d.fy === 0.5 ? height / 2 : d.fy === 0 ? 0 : height);
  } else if (d.edge === 'top') {
    y = p.y + size.height + away;
    x = p.x - (d.fx === 0.5 ? width / 2 : d.fx === 0 ? 0 : width);
  } else {
    y = p.y - size.height - away - height;
    x = p.x - (d.fx === 0.5 ? width / 2 : d.fx === 0 ? 0 : width);
  }
  this.panel.setBounds({
    x: Math.max(work.x + 8, Math.min(work.x + work.width - width - 8, Math.round(x))),
    y: Math.max(work.y + 8, Math.min(work.y + work.height - height - 8, Math.round(y))),
    width: width, height: height
  });
  var push = function () {
    if (self.panel && !self.panel.isDestroyed()) {
      self.panel.webContents.send('ui:panel', { kind: page, page: page, data: data });
      self.panel.show();
      self.panel.focus();
    }
  };
  if (this.panel.webContents.isLoading()) this.panel.webContents.once('did-finish-load', push);
  else push();
  return this.panel;
};

/** 页签切换：只换内容，不动窗口位置 */
WM.prototype.gotoPanel = function (page) {
  if (!PANEL_SIZE[page]) return;
  this.panelPage = page;
  if (this.panel && !this.panel.isDestroyed()) {
    this.panel.webContents.send('ui:panel-nav', { page: page });
  }
};

WM.prototype.closePanel = function () {
  if (this.panel && !this.panel.isDestroyed()) this.panel.hide();
  if (this.onPanelClosed) this.onPanelClosed();
};

/* ---------------- 计时悬浮球（闪控球） ----------------
   收起后把「正在计时」缩成一枚小胶囊贴在竖条内侧：可拖动、可点击进详情页。
   窗口比胶囊大一圈留给阴影，透明区域不挡鼠标（整窗忽略鼠标事件，
   只有胶囊本身 no-drag 区域可交互）。 */

var FLOAT_W = 196, FLOAT_H = 84;

WM.prototype.createFloat = function () {
  var self = this;
  if (this.float && !this.float.isDestroyed()) return this.float;
  var BrowserWindow = this.electron.BrowserWindow;
  this.float = new BrowserWindow({
    width: FLOAT_W, height: FLOAT_H,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    focusable: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  this.float.loadFile(PAGE('renderer/float/index.html'));
  this.watch('float', this.float);
  this.float.on('closed', function () { self.float = null; });
  return this.float;
};

WM.prototype.positionFloat = function () {
  if (!this.float || this.float.isDestroyed()) return;
  var cfg = this.store.get('bar', {});
  var d = dockInfo(cfg);
  var size = idleSize(cfg);
  var p = dockPoint(this.work(), cfg);
  var work = this.workAt(p);
  var away = 12;
  var b = this.float.getBounds();
  var x, y;
  if (d.edge === 'right') {
    x = p.x - size.width - away - b.width;
    y = p.y - (d.fy === 0.5 ? b.height / 2 : d.fy === 0 ? 0 : b.height);
  } else if (d.edge === 'left') {
    x = p.x + size.width + away;
    y = p.y - (d.fy === 0.5 ? b.height / 2 : d.fy === 0 ? 0 : b.height);
  } else if (d.edge === 'top') {
    y = p.y + size.height + away;
    x = p.x - (d.fx === 0.5 ? b.width / 2 : d.fx === 0 ? 0 : b.width);
  } else {
    y = p.y - size.height - away - b.height;
    x = p.x - (d.fx === 0.5 ? b.width / 2 : d.fx === 0 ? 0 : b.width);
  }
  this.float.setBounds({
    x: Math.max(work.x + 8, Math.min(work.x + work.width - b.width - 8, Math.round(x))),
    y: Math.max(work.y + 8, Math.min(work.y + work.height - b.height - 8, Math.round(y))),
    width: b.width, height: b.height
  });
};

WM.prototype.showFloat = function (payload) {
  // 有卡片展开 / 详情页打开时不抢位置：这些都是「没有收起」的状态
  if (this.expanded) { this.hideFloat(); return; }
  if (this.panel && !this.panel.isDestroyed() && this.panel.isVisible()) { this.hideFloat(); return; }
  var win = this.createFloat();
  var self = this;
  this.floatPayload = payload;
  var push = function () {
    if (!self.float || self.float.isDestroyed()) return;
    self.float.webContents.send('ui:float', payload);
    self.positionFloat();
    if (!self.float.isVisible()) self.float.showInactive();
  };
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', push);
  else push();
};

WM.prototype.updateFloat = function (payload) {
  this.floatPayload = payload;
  if (!this.float || this.float.isDestroyed()) return this.showFloat(payload);
  try {
    if (!this.float.webContents.isDestroyed()) this.float.webContents.send('ui:float', payload);
    if (!this.float.isVisible()) this.float.showInactive();
  } catch (e) { /* 窗口正在关闭，忽略 */ }
};

WM.prototype.hideFloat = function () {
  if (this.float && !this.float.isDestroyed() && this.float.isVisible()) this.float.hide();
};

/* ---------------- 设置 ---------------- */

WM.prototype.openSettings = function () {
  var self = this;
  var BrowserWindow = this.electron.BrowserWindow;
  if (this.settings && !this.settings.isDestroyed()) {
    this.settings.show();
    this.settings.focus();
    this.settings.webContents.send('ui:settings-refresh');
    return this.settings;
  }
  this.settings = new BrowserWindow({
    width: 780,
    height: 540,
    frame: false,
    transparent: false,
    hasShadow: false,
    resizable: true,
    minWidth: 660,
    minHeight: 460,
    show: false,
    skipTaskbar: false,
    /* 与页面浅色底一致：万一 CSS 没加载，用户看到的是浅色空窗而不是纯黑块 */
    backgroundColor: '#eef1f6',
    title: 'NoSense 设置',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  this.settings.loadFile(PAGE('renderer/settings/index.html'));
  revealWhenReady(this.settings);
  this.settings.on('closed', function () { self.settings = null; });
  if (this.dev) this.settings.webContents.openDevTools({ mode: 'detach' });
  return this.settings;
};

WM.prototype.sendSettings = function (channel, payload) {
  if (!this.settings || this.settings.isDestroyed()) return;
  try {
    if (!this.settings.webContents.isDestroyed()) this.settings.webContents.send(channel, payload);
  } catch (e) { /* ignore */ }
};

WM.prototype.setBarTop = function (onTop) {
  if (this.bar && !this.bar.isDestroyed()) this.bar.setAlwaysOnTop(!!onTop, 'screen-saver');
};

WM.prototype.destroyAll = function () {
  var wins = [this.bar, this.panel, this.settings, this.float];
  this.stopTween();
  for (var i = 0; i < wins.length; i++) {
    if (wins[i] && !wins[i].isDestroyed()) {
      try { wins[i].destroy(); } catch (e) { /* ignore */ }
    }
  }
  this.bar = null;
  this.panel = null;
  this.settings = null;
  this.float = null;
};

module.exports = {
  WM: WM,
  barGeom: barGeom,
  dockInfo: dockInfo,
  dockPoint: dockPoint,
  dockBounds: dockBounds,
  idleSize: idleSize,
  pickDock: pickDock
};
