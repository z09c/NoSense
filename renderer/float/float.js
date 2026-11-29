/* 渲染层：计时悬浮球（闪控球）。数据由主进程随 ui:float 下发，只做展示 + 一个入口。 */
(function () {
  'use strict';

  var api = window.noSense;
  if (!api) return;

  var icons = window.NoSenseIcons || { glyph: function () { return ''; } };
  var timeEl = document.getElementById('f-time');
  var labelEl = document.getElementById('f-label');
  var fillEl = document.getElementById('f-fill');
  var icoEl = document.querySelector('.f-ico .sym');
  var openEl = document.getElementById('f-open');

  var MODE = {
    clock: { label: '时钟', icon: 'clock' },
    countup: { label: '正计时', icon: 'timer' },
    countdown: { label: '倒计时', icon: 'alarm' },
    stopwatch: { label: '秒表', icon: 'stopwatch' }
  };
  var lastIcon = '';

  var openIcon = openEl.querySelector('.sym');
  if (openIcon) openIcon.textContent = icons.glyph('chevron');

  openEl.onclick = function (e) {
    if (e) e.stopPropagation();
    api.send('float:open');
  };

  function paint(snap) {
    if (!snap) return;
    var mode = MODE[snap.mode] ? snap.mode : 'countdown';
    var meta = MODE[mode];

    timeEl.textContent = snap.text || '--:--';
    var tail = '';
    if (snap.status === 'paused') tail = ' · 已暂停';
    if (snap.alarm) tail = ' · 闹钟 ' + snap.alarm;
    labelEl.textContent = meta.label + tail;

    if (icoEl && lastIcon !== meta.icon) {
      lastIcon = meta.icon;
      icoEl.textContent = icons.glyph(meta.icon);
    }

    var pct = 0;
    if (mode === 'countdown') {
      pct = snap.progress == null ? 0 : Math.max(0, Math.min(1, 1 - snap.progress));
    } else if (snap.progress != null) {
      pct = Math.max(0, Math.min(1, snap.progress));
    } else {
      pct = snap.running ? 1 : 0.35;
    }
    fillEl.style.width = (pct * 100).toFixed(1) + '%';
  }

  api.on('ui:float', paint);
})();
