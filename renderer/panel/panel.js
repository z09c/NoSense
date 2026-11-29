/* 渲染层：详情页（天气 / 热点 / 日历 / 计时）。
   悬停菜单只给一行摘要，点进这里才是完整页面；页签切换不换窗口。 */
(function () {
  'use strict';

  var api = window.noSense;
  if (!api) return;

  var icons = window.NoSenseIcons || { element: function () { return null; }, glyph: function () { return ''; } };

  var scroll = document.getElementById('scroll');
  var kindEl = document.getElementById('kind');
  var subEl = document.getElementById('sub');
  var tabs = document.querySelectorAll('#tabs .tab');

  var PAGE_TITLE = { weather: '天气', hot: '今日热点', calendar: '日历', timer: '计时' };
  var PAGE_SUB = { calendar: '点击日期查看详情', timer: '时钟 · 正计时 · 倒计时 · 秒表' };
  var TAB_ICON = { weather: 'cloudSun', hot: 'flame', calendar: 'calendar', timer: 'timer' };

  var cache = { weather: null, hot: null };
  var page = 'weather';
  var pending = 0;

  /* ---------- 小工具 ---------- */
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function iconEl(name, cls) { return icons.element(name, cls); }
  function iconInto(node, name) {
    var ic = node.querySelector('.sym');
    if (ic) ic.textContent = icons.glyph(name);
  }
  function two(n) { return n < 10 ? '0' + n : '' + n; }
  function round(v) { return v === null || v === undefined ? '-' : Math.round(v); }

  /* ---------- 24 小时温度折线图（纯 SVG，适配暗黑/主题色） ---------- */
  function lineChart(hours) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 400 120');
    svg.setAttribute('class', 'wchart');
    svg.setAttribute('preserveAspectRatio', 'none');

    var temps = hours.map(function (h) { return h.tempC; });
    var valid = temps.filter(function (t) { return typeof t === 'number' && isFinite(t); });
    if (valid.length < 2) {
      var txt = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      txt.setAttribute('x', '200'); txt.setAttribute('y', '60');
      txt.setAttribute('text-anchor', 'middle');
      txt.setAttribute('class', 'wchart-empty');
      txt.textContent = '数据不足，无法绘制曲线';
      svg.appendChild(txt);
      return svg;
    }
    var min = Math.min.apply(null, valid) - 1;
    var max = Math.max.apply(null, valid) + 1;
    var span = Math.max(1, max - min);
    var W = 400, H = 120, pad = 10;
    var n = hours.length;

    function px(i) { return pad + (n <= 1 ? 0 : (W - pad * 2) * i / (n - 1)); }
    function py(t) { return typeof t === 'number' && isFinite(t) ? H - pad - (t - min) / span * (H - pad * 2) : null; }

    var defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
    var grad = document.createElementNS('http://www.w3.org/2000/svg', 'linearGradient');
    grad.setAttribute('id', 'wfill'); grad.setAttribute('x1', '0'); grad.setAttribute('y1', '0');
    grad.setAttribute('x2', '0'); grad.setAttribute('y2', '1');
    var s1 = document.createElementNS('http://www.w3.org/2000/svg', 'stop');
    s1.setAttribute('offset', '0'); s1.setAttribute('stop-color', 'var(--accent)'); s1.setAttribute('stop-opacity', '.28');
    var s2 = document.createElementNS('http://www.w3.org/2000/svg', 'stop');
    s2.setAttribute('offset', '1'); s2.setAttribute('stop-color', 'var(--accent)'); s2.setAttribute('stop-opacity', '0');
    grad.appendChild(s1); grad.appendChild(s2);
    defs.appendChild(grad);
    svg.appendChild(defs);

    var areaD = '';
    var lineD = '';
    var started = false;
    for (var i = 0; i < n; i++) {
      var y = py(hours[i].tempC);
      if (y === null) continue;
      var x = px(i);
      if (!started) { lineD = 'M' + x + ',' + y; areaD = 'M' + x + ',' + (H - pad) + ' L' + x + ',' + y; started = true; }
      else { lineD += ' L' + x + ',' + y; areaD += ' L' + x + ',' + y; }
    }
    areaD += ' L' + px(n - 1) + ',' + (H - pad) + ' Z';

    var area = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    area.setAttribute('d', areaD); area.setAttribute('fill', 'url(#wfill)');
    svg.appendChild(area);

    var line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    line.setAttribute('d', lineD);
    line.setAttribute('class', 'wchart-line');
    svg.appendChild(line);

    for (var k = 0; k < n; k += 3) {
      var ty = py(hours[k].tempC);
      if (ty === null) continue;
      var c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      c.setAttribute('cx', px(k)); c.setAttribute('cy', ty); c.setAttribute('r', '2.4');
      c.setAttribute('class', 'wchart-dot');
      svg.appendChild(c);
    }

    function labelAt(idx) {
      var y2 = py(hours[idx].tempC);
      if (y2 === null) return;
      var t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      t.setAttribute('x', px(idx));
      t.setAttribute('y', Math.max(12, y2 - 6));
      t.setAttribute('text-anchor', 'middle');
      t.setAttribute('class', 'wchart-label');
      t.textContent = Math.round(hours[idx].tempC) + '°';
      svg.appendChild(t);
    }
    labelAt(0);
    if (n > 1) labelAt(n - 1);
    return svg;
  }

  function aqiColor(v) {
    if (v == null) return '#9aa3ae';
    if (v <= 50) return '#3fa65c';
    if (v <= 100) return '#d9a400';
    if (v <= 150) return '#e07a2e';
    if (v <= 200) return '#d94f4f';
    if (v <= 300) return '#8e4bbf';
    return '#7a2432';
  }

  function metricCard(name, value, unit, hint) {
    var box = el('div', 'metric');
    var ic = iconEl(name, 'metric-ic');
    if (ic) box.appendChild(ic);
    var v = el('div', 'metric-v', value == null ? '--' : value);
    if (unit) v.appendChild(el('span', 'metric-u', unit));
    box.appendChild(v);
    box.appendChild(el('div', 'metric-h', hint || ''));
    return box;
  }

  /* ---------- 天气 ---------- */
  function renderWeather(data) {
    if (!data || !data.now) {
      scroll.appendChild(el('div', 'empty', '天气数据尚未就绪（稍后自动重试，或在设置里检查来源）。'));
      return;
    }
    subEl.textContent = (data.provider || '') + (data.observedAt ? ' · 观测于 ' + String(data.observedAt).replace('T', ' ') : '');
    var now = el('div', 'now');
    now.appendChild(el('div', 'temp', Math.round(data.now.tempC) + '°'));
    var mid = el('div', 'now-mid');
    mid.appendChild(el('div', 'wtext', data.now.text || ''));
    var meta = [];
    if (data.now.feelsC != null) meta.push('体感 ' + Math.round(data.now.feelsC) + '°');
    if (data.now.wind) meta.push('风 ' + data.now.wind);
    mid.appendChild(el('div', 'city', (data.city || '') + (meta.length ? ' · ' + meta.join(' · ') : '')));
    now.appendChild(mid);
    scroll.appendChild(now);

    var grid = el('div', 'metrics');
    if (data.aqi) {
      var aq = data.aqi;
      var av = el('div', 'metric aqi');
      av.style.setProperty('--aqi-c', aqiColor(aq.value));
      var aic = iconEl('aqi', 'metric-ic');
      if (aic) av.appendChild(aic);
      var avv = el('div', 'metric-v', aq.value);
      avv.appendChild(el('span', 'metric-u', 'AQI'));
      av.appendChild(avv);
      av.appendChild(el('div', 'metric-h', aq.category + (aq.primary ? ' · ' + aq.primary : '')));
      grid.appendChild(av);
    }
    grid.appendChild(metricCard('warning', data.alerts && data.alerts.length ? data.alerts.length : '—', '条', '天气预警'));
    grid.appendChild(metricCard('windSpeed', data.now.windScale != null ? data.now.windScale : '--', '级', '风速等级'));
    grid.appendChild(metricCard('humidity', data.now.humidity != null ? data.now.humidity : '--', '%', '相对湿度'));
    if (data.now.visibility != null) grid.appendChild(metricCard('visibility', data.now.visibility, 'km', '能见度'));
    if (data.now.pressure != null) grid.appendChild(metricCard('pressure', data.now.pressure, 'hPa', '气压'));
    scroll.appendChild(grid);

    if (data.alerts && data.alerts.length) {
      var abox = el('div', 'alerts');
      abox.appendChild(el('div', 'alerts-title', '气象预警'));
      for (var a = 0; a < data.alerts.length; a++) {
        var al = data.alerts[a];
        var ar = el('div', 'alert');
        ar.style.borderColor = al.levelColor || '#d94f4f';
        var ah = el('div', 'alert-head');
        var tag = el('span', 'alert-tag', (al.level || '') + (al.type || '预警'));
        tag.style.background = al.levelColor || '#d94f4f';
        ah.appendChild(tag);
        ah.appendChild(el('span', 'alert-title', al.title || ''));
        ar.appendChild(ah);
        if (al.text) ar.appendChild(el('div', 'alert-text', al.text));
        ar.appendChild(el('div', 'alert-meta', (al.sender ? al.sender + ' · ' : '') + (al.pubTime || '')));
        abox.appendChild(ar);
      }
      scroll.appendChild(abox);
    }

    var range = el('div', 'desc');
    range.textContent = '未来 24 小时：' + round(data.min24h) + '~' + round(data.max24h) + '℃';
    scroll.appendChild(range);
    scroll.appendChild(lineChart(data.hourly || []));

    var box = el('div', 'hours');
    var hours = data.hourly || [];
    for (var i = 0; i < hours.length; i++) {
      var h = hours[i];
      var cell = el('div', 'hour' + (h.rainProb >= 50 ? ' rain' : ''));
      cell.appendChild(el('span', null, h.label));
      cell.appendChild(el('b', null, (h.tempC === null ? '-' : Math.round(h.tempC) + '°')));
      cell.appendChild(el('span', null, h.text + (h.rainProb !== null && h.rainProb !== undefined ? ' ' + h.rainProb + '%' : '')));
      box.appendChild(cell);
    }
    scroll.appendChild(box);
  }

  /* ---------- 热点 ---------- */
  function renderHot(data) {
    var items = (data && data.items) || [];
    subEl.textContent = (data && data.provider ? '来源 ' + data.provider : '') + ' · 点击标题跳转';
    if (!items.length) {
      scroll.appendChild(el('div', 'empty', '热点数据尚未就绪（稍后自动重试）。'));
      return;
    }
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var row = el('div', 'item');
      row.appendChild(el('div', 'rank' + (i < 3 ? ' hot' : ''), it.rank || (i + 1)));
      var right = el('div');
      var link = el('a', 'link', it.title);
      if (it.url) link.onclick = (function (url) { return function () { api.send('panel:open-url', url); }; })(it.url);
      right.appendChild(link);
      if (it.desc) right.appendChild(el('div', 'desc', it.desc));
      row.appendChild(right);
      scroll.appendChild(row);
    }
  }

  /* ================= 日历 ================= */
  var WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];
  var cal = null;

  function calInit() {
    var now = new Date();
    cal = { y: now.getFullYear(), m: now.getMonth(), sel: new Date(now.getFullYear(), now.getMonth(), now.getDate()) };
  }

  function sameDay(a, b) {
    return a && b && a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  function renderCalendar() {
    if (!cal) calInit();
    var head = el('div', 'cal-head');
    var prev = el('button', 'btn mini ghost cal-nav', '‹');
    prev.title = '上个月';
    prev.onclick = function () {
      cal.m -= 1;
      if (cal.m < 0) { cal.m = 11; cal.y -= 1; }
      showPage('calendar');
    };
    var next = el('button', 'btn mini ghost cal-nav', '›');
    next.title = '下个月';
    next.onclick = function () {
      cal.m += 1;
      if (cal.m > 11) { cal.m = 0; cal.y += 1; }
      showPage('calendar');
    };
    var label = el('div', 'cal-title', cal.y + '年' + (cal.m + 1) + '月');
    var todayBtn = el('button', 'btn mini', '今天');
    todayBtn.onclick = function () {
      var n = new Date();
      cal.y = n.getFullYear(); cal.m = n.getMonth();
      cal.sel = new Date(n.getFullYear(), n.getMonth(), n.getDate());
      showPage('calendar');
    };
    head.appendChild(prev); head.appendChild(label); head.appendChild(todayBtn); head.appendChild(next);
    scroll.appendChild(head);

    var grid = el('div', 'cal-grid');
    for (var w = 0; w < 7; w++) grid.appendChild(el('div', 'cal-wd', WEEK_CN[w]));

    var first = new Date(cal.y, cal.m, 1);
    var start = first.getDay();                     // 0 = 周日
    var days = new Date(cal.y, cal.m + 1, 0).getDate();
    var prevDays = new Date(cal.y, cal.m, 0).getDate();
    var today = new Date();

    for (var i = 0; i < 42; i++) {
      var dayNum, mm = cal.m, yy = cal.y, out = false;
      if (i < start) { dayNum = prevDays - start + i + 1; mm = cal.m - 1; yy = cal.y; out = true; if (mm < 0) { mm = 11; yy -= 1; } }
      else if (i - start + 1 > days) { dayNum = i - start + 1 - days; mm = cal.m + 1; yy = cal.y; out = true; if (mm > 11) { mm = 0; yy += 1; } }
      else dayNum = i - start + 1;

      var d = new Date(yy, mm, dayNum);
      var cell = el('button', 'cal-day' + (out ? ' out' : ''), dayNum);
      cell.type = 'button';
      if (sameDay(d, today)) cell.className += ' today';
      if (cal.sel && sameDay(d, cal.sel)) cell.className += ' sel';
      cell.onclick = (function (dd) {
        return function () {
          cal.sel = dd;
          if (dd.getMonth() !== cal.m || dd.getFullYear() !== cal.y) { cal.m = dd.getMonth(); cal.y = dd.getFullYear(); }
          showPage('calendar');
        };
      })(d);
      grid.appendChild(cell);
    }
    scroll.appendChild(grid);

    /* 选中日期详情 */
    var sel = cal.sel || today;
    var selBox = el('div', 'cal-detail');
    var diff = Math.round((new Date(sel.getFullYear(), sel.getMonth(), sel.getDate()) -
      new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 86400000);
    var rel = diff === 0 ? '今天' : diff > 0 ? (diff === 1 ? '明天' : diff + ' 天后') : (diff === -1 ? '昨天' : (-diff) + ' 天前');
    selBox.appendChild(el('div', 'cal-d', sel.getFullYear() + '年' + (sel.getMonth() + 1) + '月' + sel.getDate() + '日'));
    selBox.appendChild(el('div', 'cal-sub', '星期' + WEEK_CN[sel.getDay()] + ' · ' + rel +
      ' · 第 ' + Math.ceil((diff + today.getDate()) / 7) + ' 周'));
    /* 当天是这一年的第几天 / 剩余天数 */
    var yStart = new Date(sel.getFullYear(), 0, 1);
    var dayOfYear = Math.floor((sel - yStart) / 86400000) + 1;
    var yDays = ((sel.getFullYear() % 4 === 0 && sel.getFullYear() % 100 !== 0) || sel.getFullYear() % 400 === 0) ? 366 : 365;
    selBox.appendChild(el('div', 'cal-sub', '一年中的第 ' + dayOfYear + ' 天 · 还剩 ' + (yDays - dayOfYear) + ' 天'));
    scroll.appendChild(selBox);

    var tip = el('div', 'note', '点日期可选中并查看详情；‹ › 翻月，「今天」回到当前日期。');
    scroll.appendChild(tip);
  }

  /* ================= 计时 ================= */
  var timerUI = null;
  var timerSnap = null;
  var RING_C = 2 * Math.PI * 52;

  function sendT(action, extra) {
    var msg = { action: action };
    if (extra) for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) msg[k] = extra[k];
    api.send('panel:timer', msg);
  }

  function buildTimer() {
    var root = el('div', 'tm');

    /* 模式切换 */
    var seg = el('div', 'tm-seg');
    var MODES = [['clock', '时钟', 'clock'], ['countup', '正计时', 'timer'], ['countdown', '倒计时', 'alarm'], ['stopwatch', '秒表', 'stopwatch']];
    for (var i = 0; i < MODES.length; i++) {
      (function (m) {
        var b = el('button', 'tm-mode', null);
        b.type = 'button';
        b.setAttribute('data-mode', m[0]);
        var ic = iconEl(m[2], 'sym');
        if (ic) b.appendChild(ic);
        b.appendChild(el('span', null, m[1]));
        b.onclick = function () {
          sendT('mode', { mode: m[0], seconds: m[0] === 'countdown' ? 300 : 0 });
        };
        seg.appendChild(b);
      })(MODES[i]);
    }
    root.appendChild(seg);

    /* 表盘 */
    var dial = el('div', 'tm-dial');
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 120 120');
    svg.setAttribute('class', 'tm-ring');
    var bg = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    bg.setAttribute('cx', '60'); bg.setAttribute('cy', '60'); bg.setAttribute('r', '52');
    bg.setAttribute('class', 'tm-ring-bg');
    var fg = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    fg.setAttribute('cx', '60'); fg.setAttribute('cy', '60'); fg.setAttribute('r', '52');
    fg.setAttribute('class', 'tm-ring-fg');
    fg.setAttribute('stroke-dasharray', String(RING_C));
    fg.setAttribute('stroke-dashoffset', String(RING_C));
    fg.setAttribute('transform', 'rotate(-90 60 60)');
    svg.appendChild(bg); svg.appendChild(fg);
    dial.appendChild(svg);

    var face = el('div', 'tm-face');
    var big = el('div', 'tm-big', '--:--');
    var state = el('div', 'tm-state', '未开始');
    face.appendChild(big); face.appendChild(state);
    dial.appendChild(face);
    root.appendChild(dial);

    /* 主控制 */
    var ctrl = el('div', 'tm-ctrl');
    var main = el('button', 'btn primary tm-main', '开始');
    main.type = 'button';
    main.onclick = function () {
      if (!timerSnap || timerSnap.mode === 'idle' || timerSnap.mode === 'clock') sendT('start', { mode: 'countdown', seconds: 300 });
      else sendT('toggle');
    };
    var reset = el('button', 'btn tm-reset', '重置');
    reset.type = 'button';
    reset.onclick = function () { sendT('reset'); };
    var lapBtn = el('button', 'btn tm-lap', '计次');
    lapBtn.type = 'button';
    lapBtn.onclick = function () { sendT('lap'); };
    ctrl.appendChild(main); ctrl.appendChild(lapBtn); ctrl.appendChild(reset);
    root.appendChild(ctrl);

    /* 倒计时：预设 + 加时 */
    var cd = el('div', 'tm-extra tm-cd');
    var presets = el('div', 'tm-presets');
    var PRESETS = [1, 3, 5, 10, 25, 45];
    for (var p = 0; p < PRESETS.length; p++) {
      (function (min) {
        var b = el('button', 'btn mini', min + ' 分');
        b.type = 'button';
        b.onclick = function () { sendT('start', { mode: 'countdown', seconds: min * 60 }); };
        presets.appendChild(b);
      })(PRESETS[p]);
    }
    cd.appendChild(presets);
    var bumps = el('div', 'tm-bumps');
    var b1 = el('button', 'btn mini', '+1 分');
    b1.type = 'button';
    b1.onclick = function () { sendT('bump', { seconds: 60 }); };
    var b5 = el('button', 'btn mini', '+5 分');
    b5.type = 'button';
    b5.onclick = function () { sendT('bump', { seconds: 300 }); };
    bumps.appendChild(b1); bumps.appendChild(b5);
    cd.appendChild(bumps);
    root.appendChild(cd);

    /* 闹钟 */
    var al = el('div', 'tm-extra tm-al');
    var alRow = el('div', 'tm-al-row');
    var input = el('input', 'tm-time');
    input.type = 'time';
    input.value = '07:30';
    var setBtn = el('button', 'btn', '设闹钟');
    setBtn.type = 'button';
    setBtn.onclick = function () { sendT('alarm', { time: input.value, label: '闹钟' }); };
    var clearBtn = el('button', 'btn ghost', '清除');
    clearBtn.type = 'button';
    clearBtn.onclick = function () { sendT('alarm-clear'); };
    alRow.appendChild(input); alRow.appendChild(setBtn); alRow.appendChild(clearBtn);
    al.appendChild(alRow);
    var alInfo = el('div', 'note', '闹钟到点会弹一条应用内提醒（收起后也会提醒）。');
    al.appendChild(alInfo);
    var pinBtn = el('button', 'btn tm-pin', '在桌面显示悬浮钟');
    pinBtn.type = 'button';
    pinBtn.onclick = function () { sendT('pin', { value: !(timerSnap && timerSnap.pinned) }); };
    al.appendChild(pinBtn);
    root.appendChild(al);

    /* 计次列表 */
    var laps = el('div', 'tm-laps');
    root.appendChild(laps);

    scroll.appendChild(root);
    timerUI = { seg: seg, big: big, state: state, main: main, lapBtn: lapBtn, fg: fg, cd: cd, al: al, laps: laps, input: input, alInfo: alInfo, pin: pinBtn };
    return timerUI;
  }

  function paintTimer(snap) {
    if (!timerUI) buildTimer();
    var ui = timerUI;
    timerSnap = snap;
    if (!snap) return;

    var mode = snap.mode === 'idle' ? 'clock' : snap.mode;
    var modes = ui.seg.querySelectorAll('.tm-mode');
    for (var i = 0; i < modes.length; i++) {
      modes[i].className = 'tm-mode' + (modes[i].getAttribute('data-mode') === mode ? ' on' : '');
    }

    ui.big.textContent = snap.text || '--:--';
    ui.big.className = 'tm-big' + (snap.precise ? ' precise' : '');

    var stateText;
    if (mode === 'clock') stateText = '当前时间';
    else if (mode === 'countdown' && snap.remaining === 0 && !snap.running && snap.target > 0) stateText = '已结束';
    else if (snap.running) stateText = '计时中';
    else if (snap.status === 'paused' && (snap.elapsed > 0 || snap.remaining > 0)) stateText = '已暂停';
    else stateText = '未开始';
    if (snap.alarm) stateText += ' · 闹钟 ' + snap.alarm.time;
    ui.state.textContent = stateText;

    /* 进度环：倒计时按剩余、其它按已用 */
    var prog = 0;
    if (snap.progress != null) prog = snap.progress;
    if (mode === 'countdown' && snap.target > 0) prog = 1 - prog;
    ui.fg.setAttribute('stroke-dashoffset', String(RING_C * (1 - Math.max(0, Math.min(1, prog)))));
    ui.fg.style.opacity = (snap.progress == null && mode !== 'countdown') ? '.25' : '1';

    ui.main.textContent = mode === 'clock' ? '开始倒计时' : (snap.running ? '暂停' : (snap.status === 'paused' ? '继续' : '开始'));
    ui.main.classList.toggle('paused', !!snap.running && mode !== 'clock');

    ui.lapBtn.hidden = mode !== 'stopwatch';
    ui.cd.hidden = mode !== 'countdown';
    ui.al.hidden = mode !== 'clock';

    /* 计次 */
    var laps = snap.laps || [];
    if (ui.laps.getAttribute('data-n') !== String(laps.length)) {
      ui.laps.setAttribute('data-n', String(laps.length));
      clear(ui.laps);
      if (laps.length) {
        ui.laps.appendChild(el('div', 'tm-laps-title', '计次'));
        for (var j = laps.length - 1; j >= 0; j--) {
          var row = el('div', 'tm-lap');
          row.appendChild(el('span', 'tm-lap-n', '#' + laps[j].n));
          row.appendChild(el('span', 'tm-lap-split', '+' + fmt(laps[j].split)));
          row.appendChild(el('span', 'tm-lap-at', fmt(laps[j].at)));
          ui.laps.appendChild(row);
        }
      }
    }

    if (snap.alarm) {
      ui.alInfo.textContent = '闹钟 ' + snap.alarm.time + ' · ' + snap.alarm.text;
    } else {
      ui.alInfo.textContent = '闹钟到点会弹一条应用内提醒（收起后也会提醒）。';
    }
    ui.pin.textContent = snap.pinned ? '收起悬浮钟' : '在桌面显示悬浮钟';
  }

  function fmt(ms) {
    var t = Math.max(0, Math.round((ms || 0) / 1000));
    var h = Math.floor(t / 3600);
    var m = Math.floor((t % 3600) / 60);
    var s = t % 60;
    return h > 0 ? h + ':' + two(m) + ':' + two(s) : two(m) + ':' + two(s);
  }

  /* ================= 页面调度 ================= */
  function showPage(next) {
    page = next;
    kindEl.textContent = PAGE_TITLE[next] || '详情';
    subEl.textContent = PAGE_SUB[next] || '';
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].className = 'tab' + (tabs[i].getAttribute('data-page') === next ? ' on' : '');
    }
    clear(scroll);
    scroll.scrollTop = 0;
    api.send('panel:page', { page: next });

    if (next === 'weather') {
      if (cache.weather) return renderWeather(cache.weather);
      return fetchPage('weather');
    }
    if (next === 'hot') {
      if (cache.hot) return renderHot(cache.hot);
      return fetchPage('hot');
    }
    if (next === 'calendar') return renderCalendar();
    if (next === 'timer') {
      buildTimer();
      paintTimer(timerSnap);
      // 暂停状态下主进程不会持续推送，进来时主动拉一次，避免停在 --:--
      api.invoke('panel:data', 'timer').then(function (snap) {
        if (snap && page === 'timer') paintTimer(snap);
      }).catch(function () {});
      return;
    }
  }

  function fetchPage(kind) {
    var gen = ++pending;
    clear(scroll);
    scroll.appendChild(el('div', 'empty', '正在取数据…'));
    api.invoke('panel:data', kind).then(function (data) {
      if (gen !== pending) return;
      clear(scroll);
      if (kind === 'weather') {
        cache.weather = data;
        if (page === 'weather') renderWeather(data);
      } else {
        cache.hot = data;
        if (page === 'hot') renderHot(data);
      }
    }).catch(function () {
      if (gen !== pending) return;
      clear(scroll);
      scroll.appendChild(el('div', 'empty', '取数据失败，稍后再试。'));
    });
  }

  /* ---------- 事件 ---------- */
  document.getElementById('close').onclick = function () { api.send('panel:close'); };
  iconInto(document.getElementById('close'), 'chevron');

  var tabNodes = document.querySelectorAll('#tabs .tab');
  for (var ti = 0; ti < tabNodes.length; ti++) {
    (function (btn) {
      iconInto(btn, TAB_ICON[btn.getAttribute('data-page')] || 'info');
      btn.onclick = function () { showPage(btn.getAttribute('data-page')); };
    })(tabNodes[ti]);
  }

  api.on('ui:panel', function (msg) {
    if (!msg) return;
    if (msg.kind === 'weather') cache.weather = msg.data;
    if (msg.kind === 'hot') cache.hot = msg.data;
    showPage(msg.page || msg.kind || 'weather');
  });

  api.on('ui:panel-nav', function (msg) {
    if (msg && msg.page) showPage(msg.page);
  });

  api.on('ui:timer', function (snap) {
    timerSnap = snap;
    if (page === 'timer') paintTimer(snap);
  });

  api.send('panel:ready');
})();
