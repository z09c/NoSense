/* 启动页时序：淡入 -> 停留 -> 淡出，全程由主进程控制销毁时机。
   主进程通过 ui:splash 下发 { theme, holdMs }，这里负责视觉呈现，
   淡出完成后通知主进程释放窗口。 */
(function () {
  'use strict';

  var api = window.noSense;

  function applyTheme(theme) {
    var resolved = theme;
    if (theme === 'system') {
      try {
        resolved = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
      } catch (e) { resolved = 'light'; }
    }
    document.body.setAttribute('data-theme', resolved === 'dark' ? 'dark' : 'light');
  }

  var holdMs = 600;   // 默认 0.6s（华为规范 0.3~0.8s 最佳）

  function begin(theme, hold) {
    applyTheme(theme);
    holdMs = Math.max(300, Math.min(800, Number(hold) || 600));

    // 首帧后淡入（让图标先解码完成，避免闪）
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        document.body.setAttribute('data-visible', '1');
      });
    });

    // 停留后淡出，再通知主进程销毁
    setTimeout(function () {
      document.body.setAttribute('data-leaving', '1');
      setTimeout(function () {
        if (api) api.send('splash:done');
      }, 200);
    }, holdMs);
  }

  if (api) {
    api.on('ui:splash', function (msg) {
      if (msg) begin(msg.theme, msg.holdMs);
    });
    api.send('splash:ready');
  } else {
    // 无 preload（理论上不会发生）：直接走默认时序
    begin('light', 600);
  }
})();
