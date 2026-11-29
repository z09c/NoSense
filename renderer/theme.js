/* 共享主题层：毛玻璃 / 液态玻璃 两种风格 + 可调主题色。
   三个窗口（bar / panel / settings）都引入本文件，主进程通过 ui:cfg 下发 ui 配置。 */
(function () {
  'use strict';

  function clamp(n, lo, hi) { return n < lo ? lo : (n > hi ? hi : n); }

  function hexToRgb(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return [10, 89, 247];
    var n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function rgbToHex(r, g, b) {
    function p(x) { var s = clamp(Math.round(x), 0, 255).toString(16); return s.length < 2 ? '0' + s : s; }
    return '#' + p(r) + p(g) + p(b);
  }

  function rgbToHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    var h = 0;
    if (d) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
      if (h < 0) h += 360;
    }
    return [h, max ? d / max : 0, max];
  }

  function hsvToRgb(h, s, v) {
    var c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
    var t;
    if (h < 60) t = [c, x, 0];
    else if (h < 120) t = [x, c, 0];
    else if (h < 180) t = [0, c, x];
    else if (h < 240) t = [0, x, c];
    else if (h < 300) t = [x, 0, c];
    else t = [c, 0, x];
    return [Math.round((t[0] + m) * 255), Math.round((t[1] + m) * 255), Math.round((t[2] + m) * 255)];
  }

  /* ---------- 性能分级：自动探测 + 手动覆盖 ---------- */
  var detectedTier = null;
  var forcedTier = 'auto';

  function heuristicTier() {
    try {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return 'low';
    } catch (e) { /* ignore */ }
    var cores = navigator.hardwareConcurrency || 4;
    var mem = navigator.deviceMemory || 8;
    if (cores <= 2 || mem <= 2) return 'low';
    return 'high';
  }

  /* 启动后实测一段 rAF：持续掉帧才降级。
     只看平均/最差值会被启动时的字体、网络抖动误判，一帧卡住不代表机器不行。 */
  function probeTier(cb) {
    var n = 0, last = 0, slow = 0, counted = 0;
    function tick(now) {
      if (n > 3) {                       /* 头几帧还在初始化和排版，丢掉 */
        counted++;
        if (now - last > 22) slow++;     /* 60Hz 下一帧 16.7ms，22ms 以上算掉帧 */
      }
      last = now;
      n++;
      if (n < 24) { requestAnimationFrame(tick); return; }
      cb(counted && slow / counted > 0.5 ? 'low' : 'high');
    }
    requestAnimationFrame(tick);
  }

  function currentTier() {
    if (forcedTier === 'high' || forcedTier === 'low') return forcedTier;
    return detectedTier || heuristicTier();
  }

  function applyQuality() {
    document.body.setAttribute('data-quality', currentTier());
  }

  var lastSignature = '';
  function apply(cfg) {
    var ui = (cfg && cfg.ui) || {};
    forcedTier = ui.quality === 'high' || ui.quality === 'low' ? ui.quality : 'auto';
    var accent = /^#?[0-9a-f]{6}$/i.test(String(ui.accent || '')) ? ui.accent : '#0A59F7';
    if (accent.charAt(0) !== '#') accent = '#' + accent;
    var fam = (cfg && cfg.font && cfg.font.family) || 'HarmonyOS Sans SC';
    var glow = ui.glow === undefined ? 60 : clamp(Number(ui.glow) || 0, 0, 100) / 100;
    /* 动画速率：主进程按倍率缩短 --ms，这里再把 CSS 里写死的短过渡（淡入、悬停）同步一份 */
    var motion = Number(ui.motion);
    if (!isFinite(motion) || motion <= 0) motion = 1;
    motion = clamp(motion, 0.4, 2.5);

    /* 主题：light / dark / system（跟随系统深浅色） */
    var theme = ui.theme === 'dark' || ui.theme === 'system' ? ui.theme : 'light';
    var resolved = theme;
    if (theme === 'system') {
      try {
        resolved = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
      } catch (e) { resolved = 'light'; }
    }
    /* 毛玻璃不透明度：0~100 -> --glass-alpha 0..1（1% 粒度） */
    var op = ui.opacity === undefined ? 50 : clamp(Math.round(Number(ui.opacity) || 0), 0, 100);
    var alpha = (op / 100);
    /* 自定义背景色：HEX -> RGB 分量；空则按主题默认（浅色白 / 暗黑深灰） */
    var bg = String(ui.bgColor || '').trim();
    var bgRgb = /^#?[0-9a-f]{6}$/i.test(bg) ? hexToRgb(bg) : null;
    if (!bgRgb) bgRgb = resolved === 'dark' ? [30, 34, 44] : [255, 255, 255];

    /* 配置广播很密（取色器每 60ms 一次），值没变就别重写 CSS 变量：
       每次 setProperty 都会让整棵样式树失效，闪的就是这个。 */
    var signature = [accent, glow, ui.style, forcedTier, fam, motion, theme, resolved, op, bg].join('|');
    if (signature === lastSignature) return;
    lastSignature = signature;
    var rgb = hexToRgb(accent);
    var st = document.documentElement.style;
    st.setProperty('--accent', accent);
    st.setProperty('--accent-rgb', rgb.join(','));
    st.setProperty('--accent-soft', 'rgba(' + rgb.join(',') + ',.14)');
    st.setProperty('--accent-line', 'rgba(' + rgb.join(',') + ',.45)');
    st.setProperty('--glow', String(glow));
    st.setProperty('--glass-alpha', String(alpha));
    st.setProperty('--glass-bg', bgRgb.join(','));
    /* 主题色很浅时（比如淡粉）白字会糊成一片，按亮度换深色字 */
    var luma = rgb[0] * 0.299 + rgb[1] * 0.587 + rgb[2] * 0.114;
    st.setProperty('--on-accent', luma > 168 ? '#1a1a1a' : '#ffffff');
    st.setProperty('--motion', String(motion));
    st.setProperty('--mscale', String(1 / motion));
    document.body.setAttribute('data-style', ui.style === 'liquid' ? 'liquid' : 'frost');
    document.body.setAttribute('data-theme', resolved);
    applyQuality();
    var stack = '"' + fam + '", "HarmonyOS Sans SC", "DengXian", "Microsoft YaHei UI", sans-serif';
    st.setProperty('--font-stack', stack);
    document.documentElement.style.fontFamily = stack;
  }

  window.NoSenseTheme = {
    apply: apply,
    hexToRgb: hexToRgb,
    rgbToHex: rgbToHex,
    rgbToHsv: rgbToHsv,
    hsvToRgb: hsvToRgb,
    clamp: clamp,
    tier: currentTier
  };

  /* 首帧后探测一次；延后到启动动画结束再跑，别和第一次问候抢帧 */
  setTimeout(function () {
    probeTier(function (t) {
      detectedTier = t;
      applyQuality();
    });
  }, 1200);

  if (window.noSense) window.noSense.on('ui:cfg', apply);

  /* 跟随系统深浅色（theme=system）：系统切换时重新应用 */
  if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').addEventListener) {
    try {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () {
        lastSignature = '';
        if (window.noSense && window.noSense.__lastCfg) apply(window.noSense.__lastCfg);
      });
    } catch (e) { /* ignore */ }
  }
  /* 记录最近一次配置，供系统主题切换时重放 */
  if (window.noSense) {
    var _apply = apply;
    apply = function (cfg) {
      window.noSense.__lastCfg = cfg;
      _apply(cfg);
    };
  }

  /* 鼠标光源追踪：只平移独立的高光合成层（--gx/--gy），不重绘玻璃背景。
     ~30fps 节流 + 4px 量化；细条态 / 低画质 / 设置整屏表面直接跳过。 */
  var raf = 0, px = 0, py = 0, lastAt = 0, lastGx = null, lastGy = null;
  var fullSurface = document.body.getAttribute('data-surface') === 'root';
  function glowTarget() { return document.getElementById('card'); }
  document.addEventListener('pointermove', function (e) {
    if (fullSurface) return;
    var b = document.body;
    if (b.getAttribute('data-style') !== 'liquid' ||
        b.getAttribute('data-quality') === 'low' ||
        b.getAttribute('data-mode') === 'idle') return;
    px = e.clientX; py = e.clientY;
    if (raf) return;
    raf = requestAnimationFrame(function (ts) {
      raf = 0;
      if (ts - lastAt < 32) return;
      var el = glowTarget();
      if (!el) return;
      var r = el.getBoundingClientRect();     // 先读后写，避免同帧强制同步重排
      if (!r.width || !r.height) return;
      var gx = Math.round((px - r.left - 120) / 4) * 4;
      var gy = Math.round((py - r.top - 85) / 4) * 4;
      if (gx === lastGx && gy === lastGy) return;
      lastGx = gx; lastGy = gy; lastAt = ts;
      el.style.setProperty('--gx', gx + 'px');
      el.style.setProperty('--gy', gy + 'px');
    });
  });
  document.addEventListener('pointerleave', function () {
    if (fullSurface) return;
    var el = glowTarget();
    if (!el) return;
    lastGx = null; lastGy = null;
    el.style.setProperty('--gx', '-999px');
    el.style.setProperty('--gy', '-999px');
  });
})();
