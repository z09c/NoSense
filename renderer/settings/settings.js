/* 用户配置层：设置界面（左侧菜单 + 右侧二级内容，风格与通知一致） */
(function () {
  'use strict';

  var api = window.noSense;
  if (!api) return;

  var icons = window.NoSenseIcons || { element: function () { return null; }, glyph: function () { return ''; } };

  var content = document.getElementById('content');
  var pageTitle = document.getElementById('page-title');
  var dndFlag = document.getElementById('dnd-flag');
  var state = { cfg: {}, info: {}, defaults: null, busy: false };
  var page = 'about';
  var generation = 0;          // 页面代数：异步回调只准写当前这一代的 DOM
  var localEdits = {};         // path -> {value, at}，用来挡住滞后的配置回声
  var ECHO_MS = 1200;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  /** 图标节点；字形缺失时返回 null，调用方自行退回纯文字 */
  function iconEl(name, cls) {
    return icons.element(name, cls);
  }

  function getPath(cfg, dotted) {
    var parts = dotted.split('.');
    var cur = cfg;
    for (var i = 0; i < parts.length; i++) {
      if (!cur || typeof cur !== 'object') return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }

  function setCfg(path, value) {
    localEdits[path] = { value: value, at: Date.now() };
    api.send('settings:set', { path: path, value: value });
  }

  /** 服务端广播可能比本地正在编辑的值旧一小会儿。
      先把本地值盖回去，再交给各控件；否则调色时颜色会来回跳（Disco）。 */
  function setAnyPath(obj, dotted, value) {
    var parts = dotted.split('.');
    var cur = obj;
    for (var i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
  }

  function acceptCfg(incoming) {
    var cfg = incoming || {};
    var now = Date.now();
    Object.keys(localEdits).forEach(function (p) {
      var e = localEdits[p];
      if (now - e.at > ECHO_MS) { delete localEdits[p]; return; }
      if (getPath(cfg, p) !== e.value) setAnyPath(cfg, p, e.value);
    });
    state.cfg = cfg;
  }

  /** 本地镜像也按点路径写入，界面立即反映新值 */
  function writeLocal(path, value) {
    var parts = path.split('.');
    var cur = state.cfg;
    for (var i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
  }

  function two(n) { return n < 10 ? '0' + n : '' + n; }

  /* ---------- 问候：频率滑杆 + 文案编辑 ---------- */
  function fmtRate(v) {
    var n = Number(v);
    if (!isFinite(n) || n <= 0) n = 2;
    return (Math.round(n * 10) / 10).toFixed(1);
  }

  /** 1 小时几次：滑杆与数字框同步，支持一位小数（0.1 ~ 24） */
  function greetRateRow() {
    var row = el('div', 'row');
    row.appendChild(el('label', null, '频率'));
    var box = el('div', 'spin-pair');

    var range = el('input', 'rate');
    range.type = 'range'; range.min = '0.1'; range.max = '12'; range.step = '0.1';
    var num = el('input', 'rate-num');
    num.type = 'number'; num.min = '0.1'; num.max = '24'; num.step = '0.1';
    var out = el('span', 'hint', '');

    var cur = Number(getPath(state.cfg, 'greet.perHour'));
    if (!isFinite(cur) || cur <= 0) cur = 2;
    range.value = Math.min(12, cur);
    num.value = fmtRate(cur);

    function paintHint(n) {
      out.textContent = '次 / 小时（约 ' + Math.max(1, Math.round(60 / n)) + ' 分钟一条）';
    }

    var timer = null;
    function commit(v) {
      var n = Math.round(Number(v) * 10) / 10;
      if (!isFinite(n) || n <= 0) n = 2;
      n = Math.max(0.1, Math.min(24, n));
      range.value = Math.min(12, n);
      num.value = fmtRate(n);
      paintHint(n);
      writeLocal('greet.perHour', n);
      clearTimeout(timer);
      timer = setTimeout(function () { setCfg('greet.perHour', n); }, 80);
    }
    range.oninput = function () { commit(range.value); };
    num.onchange = function () { commit(num.value); };
    paintHint(cur);

    box.appendChild(range);
    box.appendChild(num);
    box.appendChild(out);
    row.appendChild(box);
    return row;
  }

  /** 一份文案 = 一个多行输入：一行一条，空行自动丢掉 */
  function linesBlock(path, opts) {
    opts = opts || {};
    var wrap = el('div', 'ta-wrap');
    var ta = el('textarea', 'ta');
    ta.rows = opts.rows || 9;
    if (opts.placeholder) ta.placeholder = opts.placeholder;
    var list = getPath(state.cfg, path);
    ta.value = Array.isArray(list) ? list.join('\n') : '';

    var bar = el('div', 'ta-bar');
    var count = el('span', 'hint', '');
    function syncCount() {
      var n = ta.value.split(/\r?\n/).filter(function (s) { return !!s.trim(); }).length;
      count.textContent = '共 ' + n + ' 条 · 随机播放，一轮内不重复';
    }
    syncCount();

    function commit() {
      var arr = ta.value.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(function (s) { return !!s; });
      ta.value = arr.join('\n');
      writeLocal(path, arr);
      setCfg(path, arr);
      syncCount();
    }
    ta.onchange = commit;
    ta.onblur = commit;

    var reset = el('button', 'btn', '恢复默认');
    reset.onclick = function () {
      var def = (state.defaults && state.defaults[opts.tone]) || [];
      if (!def.length) return;
      ta.value = def.join('\n');
      commit();
    };

    bar.appendChild(count);
    bar.appendChild(el('span', 'hint', '变量 {time} {week} {date} {band}，条件 {工作日?上班|休息}'));
    bar.appendChild(reset);
    wrap.appendChild(ta);
    wrap.appendChild(bar);
    return wrap;
  }

  function greetPreviewRow() {
    var row = el('div', 'row');
    row.appendChild(el('label', null, '试一下'));
    var box = el('div', 'spin-pair');
    [['warm', '预览贴心之语'], ['absurd', '预览荒诞之言']].forEach(function (o) {
      var b = el('button', 'btn', o[1]);
      b.onclick = function () { api.send('settings:invoke', { name: 'previewGreeting', tone: o[0] }); };
      box.appendChild(b);
    });
    row.appendChild(box);
    return row;
  }

  /* ---------- 菜单式选择器 ----------
     原生 <select> 的下拉是系统画的，玻璃主题管不到、点击手感也不一致；
     这里改成「按钮 + 弹出菜单」：点开是一列可点选项，当前项打勾，选中即生效。 */
  var openMenu = null;

  function closeMenu() {
    if (!openMenu) return;
    var m = openMenu;
    openMenu = null;
    if (m.pop.parentNode) m.pop.parentNode.removeChild(m.pop);
    m.btn.classList.remove('open');
    document.removeEventListener('pointerdown', m.onDoc, true);
    document.removeEventListener('keydown', m.onKey, true);
    window.removeEventListener('resize', closeMenu);
    document.removeEventListener('scroll', closeMenu, true);
  }

  function selectControl(opts) {
    var options = opts.options || [];
    var value = opts.value;
    var wrap = el('div', 'msel');
    var btn = el('button', 'msel-btn');
    btn.type = 'button';
    var val = el('span', 'msel-val');
    btn.appendChild(val);
    var chev = iconEl('chevron', 'msel-chev');
    if (chev) btn.appendChild(chev);

    function labelOf(v) {
      for (var i = 0; i < options.length; i++) {
        if (String(options[i][0]) === String(v)) return options[i][1];
      }
      return options.length ? options[0][1] : '--';
    }
    function paint() { val.textContent = labelOf(value); }
    paint();

    function onDoc(e) {
      if (!openMenu) return;
      if (openMenu.pop.contains(e.target) || btn.contains(e.target)) return;
      closeMenu();
    }

    function open() {
      if (openMenu) { closeMenu(); return; }
      var pop = el('div', 'msel-pop');
      for (var i = 0; i < options.length; i++) {
        (function (o) {
          var on = String(o[0]) === String(value);
          var b = el('button', 'msel-opt' + (on ? ' on' : ''));
          b.type = 'button';
          b.appendChild(el('span', 'msel-opt-t', o[1]));
          var tick = on ? iconEl('checkmark', 'msel-tick') : null;
          if (tick) b.appendChild(tick);
          b.onclick = function () {
            value = o[0];
            paint();
            closeMenu();
            if (typeof opts.change === 'function') opts.change(o[0]);
          };
          pop.appendChild(b);
        })(options[i]);
      }
      document.body.appendChild(pop);
      // 菜单挂到 body 上并用 fixed 定位：#content 是可滚动容器，放里面会被裁掉
      var r = btn.getBoundingClientRect();
      var w = Math.max(Math.round(r.width), 186);
      var h = pop.offsetHeight;
      var left = Math.min(r.left, window.innerWidth - w - 10);
      var top = r.bottom + 4;
      if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 4);
      pop.style.minWidth = w + 'px';
      pop.style.left = Math.max(8, Math.round(left)) + 'px';
      pop.style.top = Math.round(top) + 'px';
      btn.classList.add('open');
      var onKey = function (e) {
        if (e.key === 'Escape') { e.preventDefault(); closeMenu(); }
      };
      openMenu = { pop: pop, btn: btn, onDoc: onDoc, onKey: onKey };
      document.addEventListener('pointerdown', onDoc, true);
      document.addEventListener('keydown', onKey, true);
      window.addEventListener('resize', closeMenu);
      document.addEventListener('scroll', closeMenu, true);
    }

    btn.onclick = function (e) {
      if (e) e.stopPropagation();
      open();
    };
    wrap.appendChild(btn);
    return wrap;
  }

  /** 一行：左侧标题 + 右侧菜单式选择 */
  function menuSelect(label, path, options, note) {
    var row = el('div', 'row');
    row.appendChild(el('label', null, label));
    var box = el('div', 'spin-pair');
    box.appendChild(selectControl({
      value: getPath(state.cfg, path),
      options: options,
      change: function (v) {
        writeLocal(path, v);
        setCfg(path, v);
      }
    }));
    if (note) box.appendChild(el('span', 'hint', note));
    row.appendChild(box);
    return row;
  }

  /* ---------- 滚轮/按钮调节控件 ---------- */
  function spin(opts) {
    var box = el('span', 'wheel');
    var up = el('button', null, '▲');
    var num = el('span', 'num', two(opts.get()));
    var down = el('button', null, '▼');
    var unit = el('span', 'unit', opts.unit || '');
    box.appendChild(up); box.appendChild(num); box.appendChild(down); box.appendChild(unit);
    function apply(delta) {
      var next = opts.step(delta);
      num.textContent = two(next);
      // step 已负责写入配置；控件从来没有传过 set，直接调会抛 TypeError
      if (typeof opts.set === 'function') opts.set(next);
    }
    up.onclick = function () { apply(1); };
    down.onclick = function () { apply(-1); };
    box.addEventListener('wheel', function (e) {
      e.preventDefault();
      apply(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });
    box.title = '可用滚轮或上下按钮调整';
    return box;
  }

  function timeSpin(label, path, unitName) {
    var row = el('div', 'row');
    row.appendChild(el('label', null, label));
    var pair = el('div', 'spin-pair');
    function parts() {
      var v = String(getPath(state.cfg, path) || '00:00');
      var m = /^(\d{1,2}):(\d{2})$/.exec(v);
      return { h: m ? parseInt(m[1], 10) : 0, m: m ? parseInt(m[2], 10) : 0 };
    }
    function write(h, m) {
      var v = two(h) + ':' + two(m);
      writeLocal(path, v);
      setCfg(path, v);
      refreshFlag();
    }
    pair.appendChild(spin({
      unit: '时',
      get: function () { return parts().h; },
      step: function (d) { var h = (parts().h + d + 24) % 24; write(h, parts().m); return h; }
    }));
    pair.appendChild(spin({
      unit: '分',
      get: function () { return parts().m; },
      step: function (d) { var m = (parts().m + d * 5 + 60) % 60; write(parts().h, m); return m; }
    }));
    pair.appendChild(el('span', 'hint', unitName));
    row.appendChild(pair);
    return row;
  }

  function switchRow(label, path, note) {
    var row = el('div', 'row');
    row.appendChild(el('label', null, label));
    var box = el('div', 'spin-pair');
    var cur = !!getPath(state.cfg, path);
    var btn = el('button', 'btn' + (cur ? ' primary' : ''), cur ? '已开启' : '已关闭');
    btn.onclick = function () {
      var next = !getPath(state.cfg, path);
      writeLocal(path, next);
      setCfg(path, next);
      btn.textContent = next ? '已开启' : '已关闭';
      btn.className = 'btn' + (next ? ' primary' : '');
      refreshFlag();
    };
    box.appendChild(btn);
    if (note) box.appendChild(el('span', 'hint', note));
    row.appendChild(box);
    return row;
  }

  function inputRow(label, path, placeholder, after) {
    var row = el('div', 'row');
    row.appendChild(el('label', null, label));
    var box = el('div', 'spin-pair');
    var input = el('input');
    input.type = 'text';
    input.value = getPath(state.cfg, path) === undefined ? '' : getPath(state.cfg, path);
    if (placeholder) input.placeholder = placeholder;
    input.onchange = function () {
      var v = after ? after(input.value) : input.value;
      input.value = v;             // 回显裁剪后的真实值，别让界面显示一个没生效的数
      writeLocal(path, v);
      setCfg(path, v);
    };
    box.appendChild(input);
    row.appendChild(box);
    return row;
  }

  /** 主进程快照没带 runtime 时也能自己算时段，别动不动显示“不在时段内” */
  function dndActiveNow(cfg) {
    if (!getPath(cfg, 'dnd.enabled')) return false;
    function mins(s) {
      var m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
      return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
    }
    var a = mins(getPath(cfg, 'dnd.start'));
    var b = mins(getPath(cfg, 'dnd.end'));
    if (a === null || b === null || a === b) return false;
    var d = new Date();
    var now = d.getHours() * 60 + d.getMinutes();
    return a < b ? (now >= a && now < b) : (now >= a || now < b);
  }

  function minsOf(s) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
    return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
  }

  /** 把「开始/结束」解析成可展示的计划：跨天要明确写成「次日」。 */
  function dndPlan(cfg) {
    var a = minsOf(getPath(cfg, 'dnd.start'));
    var b = minsOf(getPath(cfg, 'dnd.end'));
    if (a === null || b === null) return { ok: false, why: '时间格式不对（应为 HH:MM）' };
    if (a === b) return { ok: false, why: '开始与结束时间相同，时段不会生效' };
    var cross = a > b;
    var dur = cross ? (1440 - a + b) : (b - a);
    var h = Math.floor(dur / 60);
    var m = dur % 60;
    var durText = (h ? h + ' 小时 ' : '') + (m ? m + ' 分钟' : '');
    return { ok: true, a: a, b: b, cross: cross, dur: dur, durText: durText.trim() || '0 分钟' };
  }

  function fmtMin(mins) {
    var h = Math.floor(mins / 60);
    var m = mins % 60;
    return (h ? h + ' 小时 ' : '') + m + ' 分钟';
  }

  /** 距下一个边界还有多久（进入或离开免打扰） */
  function dndRemain(plan, nowMins) {
    if (!plan.ok) return '';
    var active;
    var left;
    if (plan.a < plan.b) {
      active = nowMins >= plan.a && nowMins < plan.b;
      if (active) left = plan.b - nowMins;
      else left = nowMins < plan.a ? plan.a - nowMins : 1440 - nowMins + plan.a;
    } else {
      active = nowMins >= plan.a || nowMins < plan.b;
      if (active) left = nowMins >= plan.a ? (1440 - nowMins + plan.b) : (plan.b - nowMins);
      else left = plan.a - nowMins;
    }
    return (active ? '距结束 ' : '距开始 ') + fmtMin(Math.max(0, left));
  }

  function refreshFlag() {
    var cfg = state.cfg || {};
    var on = getPath(cfg, 'dnd.enabled');
    var plan = dndPlan(cfg);
    var active = cfg.runtime && cfg.runtime.dndActive !== undefined
      ? !!cfg.runtime.dndActive : dndActiveNow(cfg);
    var line;
    if (!on) line = '免打扰已关闭';
    else if (!plan.ok) line = '免打扰未生效：' + plan.why;
    else {
      line = '免打扰 ' + getPath(cfg, 'dnd.start') + (plan.cross ? ' → 次日 ' : ' → ') +
        getPath(cfg, 'dnd.end') + (active ? '（正在生效）' : '（当前不在时段内）');
    }
    dndFlag.textContent = line;

    /* 免打扰页里的状态块（不在该页时不存在，直接跳过） */
    var stateEl = document.getElementById('dnd-sum-state');
    if (!stateEl) return;
    var timeEl = document.getElementById('dnd-sum-time');
    var noteEl = document.getElementById('dnd-sum-note');
    var now = new Date();
    var nowMins = now.getHours() * 60 + now.getMinutes();

    if (!on) {
      stateEl.textContent = '已关闭';
      stateEl.className = 'dnd-sum-state off';
      timeEl.textContent = '';
      noteEl.textContent = '打开上面的开关后，时段内不会推送系统事件与问候。';
      return;
    }
    if (!plan.ok) {
      stateEl.textContent = '未生效';
      stateEl.className = 'dnd-sum-state warn';
      timeEl.textContent = plan.why;
      noteEl.textContent = '把开始与结束改成不同的时间即可生效。';
      return;
    }
    stateEl.textContent = active ? '正在生效' : '当前不在时段内';
    stateEl.className = 'dnd-sum-state' + (active ? ' on' : '');
    timeEl.textContent = getPath(cfg, 'dnd.start') + (plan.cross ? ' → 次日 ' : ' → ') +
      getPath(cfg, 'dnd.end') + ' · 共 ' + plan.durText + ' · ' + dndRemain(plan, nowMins);
    noteEl.textContent = plan.cross
      ? '这是跨天时段：结束时间算作第二天。例如 18:00 → 06:00，表示从今天 18:00 一直静默到明天 06:00。'
      : '这是当天时段：开始到结束之间静默，不会跨到第二天。';
  }

  /* ---------- 免打扰状态块 ---------- */
  function dndSummary() {
    var box = el('div', 'dnd-sum');
    var st = el('div', 'dnd-sum-state', '—'); st.id = 'dnd-sum-state';
    var tm = el('div', 'dnd-sum-time', ''); tm.id = 'dnd-sum-time';
    var nt = el('div', 'dnd-sum-note', ''); nt.id = 'dnd-sum-note';
    box.appendChild(st); box.appendChild(tm); box.appendChild(nt);
    return box;
  }

  /* ---------- 渲染兼容（GPU 兜底） ---------- */
  function gpuBlock() {
    var box = el('div', 'probe');
    var out = el('div', 'probe-out');
    var row = el('div', 'row-btns');
    var retry = el('button', 'btn', '重新尝试硬件加速');
    var refresh = el('button', 'btn ghost', '刷新状态');
    row.appendChild(retry);
    row.appendChild(refresh);

    function paint(st) {
      clear(out);
      st = st || {};
      out.appendChild(probeRow('本轮渲染', st.disabled ? '软件渲染（已关硬件加速）' : '硬件加速', false));
      var auto = st.auto
        ? ('有 · 第 ' + (st.tries || 1) + ' 次回退' + (st.reason ? '（' + st.reason + '）' : ''))
        : '无';
      out.appendChild(probeRow('自动回退记录', auto, !!st.auto));
      out.appendChild(probeRow('本次 GPU 崩溃', (st.crashes || 0) + ' 次', (st.crashes || 0) > 0));
      if (st.at) out.appendChild(probeRow('上次回退时间', new Date(st.at).toLocaleString('zh-CN'), false));
      out.appendChild(el('div', 'note', st.disabled
        ? '当前是软件渲染：画面正常，但毛玻璃与阴影会重一些。建议先更新显卡驱动，再点「重新尝试硬件加速」。'
        : '当前用显卡加速。若出现窗口空白、闪烁、或启动后看不到竖条，打开上面的「兼容渲染」再重启。'));
    }

    function load() {
      api.invoke('gpu:status').then(paint).catch(function () {
        clear(out);
        out.appendChild(el('div', 'note', '暂时读不到渲染状态。'));
      });
    }

    retry.onclick = function () {
      retry.disabled = true;
      out.textContent = '';
      out.appendChild(el('div', 'note', '正在清除回退标记并重启…'));
      api.send('settings:invoke', { name: 'gpuRetry' });
    };
    refresh.onclick = load;
    load();

    box.appendChild(row);
    box.appendChild(out);
    return box;
  }

  /* ---------- 通知自检 ---------- */
  function probeRow(name, value, warn) {
    var row = el('div', 'probe-row' + (warn ? ' warn' : ''));
    row.appendChild(el('span', 'probe-name', name));
    row.appendChild(el('span', 'probe-val', value));
    return row;
  }

  function probeBlock() {
    var box = el('div', 'probe');
    var btn = el('button', 'btn primary', '立即自检');
    var test = el('button', 'btn', '发一条测试通知');
    var out = el('div', 'probe-out');
    out.appendChild(el('div', 'note', '点一下检查本机的通知链路。'));
    test.onclick = function () { api.send('settings:invoke', { name: 'testNotify' }); };
    btn.onclick = function () {
      btn.disabled = true;
      out.textContent = '';
      out.appendChild(el('div', 'note', '检测中…'));
      api.invoke('notif:probe').then(function (r) {
        btn.disabled = false;
        out.textContent = '';
        r = r || {};
        out.appendChild(probeRow('通知总开关', r.enabled ? '已开启' : '已关闭（系统事件不会弹卡片）', !r.enabled));
        var d = r.dnd || {};
        var dndText = !d.enabled ? '已关闭'
          : d.active ? ('生效中 · ' + d.start + ' → ' + d.end) : ('未在时段内 · ' + d.start + ' → ' + d.end);
        out.appendChild(probeRow('免打扰', dndText, !d.enabled));
        var c = r.center;
        if (c) {
          out.appendChild(probeRow('通知中心', (c.ready ? '就绪' : '未就绪') + ' · 轮询 ' + (c.pollMs || 0) + 'ms', !c.ready));
          out.appendChild(probeRow('已扫描 / 已推送', (c.scanned || 0) + ' 条 / ' + (c.captured || 0) + ' 条', false));
          out.appendChild(probeRow('识别到的应用', (c.apps || 0) + ' 个', false));
          out.appendChild(probeRow('系统横幅接管', c.takeOver ? '已接管（系统横幅已关闭）' : '未接管（系统横幅仍会弹）', !c.takeOver));
        } else {
          out.appendChild(probeRow('通知中心', '未启用', true));
        }
        out.appendChild(probeRow('本机', r.machine || '本机', false));
      }).catch(function () {
        btn.disabled = false;
        out.textContent = '';
        out.appendChild(el('div', 'note', '自检失败：主进程没有响应。'));
      });
    };
    box.appendChild(btn);
    box.appendChild(test);
    box.appendChild(out);
    return box;
  }

  /* ---------- 各页面 ---------- */
  /* ---------- 外观：风格选项卡 + 256 级取色器 ---------- */
  var PRESETS = ['#0A59F7', '#16b2a3', '#7c5cff', '#e0567a', '#f08c2e', '#3fa65c',
                 '#0ea5e9', '#d946ef', '#64748b', '#111827', '#f43f5e', '#eab308'];

  /** 自定义背景色：一个精简的 256 级取色器（SV 面板 + 色相条 + HEX + 清空）。
   *  与主题色取色器同款交互，但作用于 ui.bgColor；空串 = 跟随默认。 */
  function bgColorPicker() {
    var T = window.NoSenseTheme;
    var cur = getPath(state.cfg, 'ui.bgColor') || '';
    var has = /^#?[0-9a-f]{6}$/i.test(String(cur).trim());
    var hsv = T.rgbToHsv.apply(null, T.hexToRgb(has ? cur : '#3c4048'));

    var wrap = el('div', 'picker');
    var sv = el('div', 'sv');
    var cursor = el('div', 'sv-cursor');
    sv.appendChild(cursor);
    var hue = el('input', 'hue');
    hue.type = 'range'; hue.min = 0; hue.max = 360; hue.step = 1;
    var side = el('div', 'picker-side');
    var swatch = el('div', 'swatch');
    var hexIn = el('input'); hexIn.type = 'text'; hexIn.maxLength = 7; hexIn.placeholder = '#RRGGBB';
    var clearBtn = el('button', 'btn', '恢复默认');
    side.appendChild(swatch); side.appendChild(hexIn); side.appendChild(clearBtn);
    wrap.appendChild(sv); wrap.appendChild(hue); wrap.appendChild(side);

    var pushTimer = null;
    function paint(rgb) {
      var hex = T.rgbToHex(rgb[0], rgb[1], rgb[2]);
      swatch.style.background = hex;
      hexIn.value = hex;
      sv.style.background = 'linear-gradient(to top, #000, rgba(0,0,0,0)), linear-gradient(to right, #fff, hsl(' + hsv[0] + ',100%,50%))';
      cursor.style.left = (hsv[1] * 100) + '%';
      cursor.style.top = ((1 - hsv[2]) * 100) + '%';
      hue.value = Math.round(hsv[0]);
      return hex;
    }
    function commit(rgb, immediate) {
      var hex = paint(rgb);
      writeLocal('ui.bgColor', hex);
      clearTimeout(pushTimer);
      if (immediate) setCfg('ui.bgColor', hex);
      else pushTimer = setTimeout(function () { setCfg('ui.bgColor', hex); }, 60);
    }
    function setFromHex(hex) {
      var rgb = T.hexToRgb(hex);
      hsv = T.rgbToHsv(rgb[0], rgb[1], rgb[2]);
      commit(rgb, true);
    }
    function setFromHsv() { commit(T.hsvToRgb(hsv[0], hsv[1], hsv[2]), false); }

    hue.oninput = function () { hsv[0] = Number(hue.value); setFromHsv(); };
    function svPoint(e) {
      var r = sv.getBoundingClientRect();
      hsv[1] = T.clamp((e.clientX - r.left) / r.width, 0, 1);
      hsv[2] = T.clamp(1 - (e.clientY - r.top) / r.height, 0, 1);
      setFromHsv();
    }
    sv.addEventListener('pointerdown', function (e) {
      sv.setPointerCapture(e.pointerId);
      state.busy = true;
      svPoint(e);
      var up = function () {
        state.busy = false;
        sv.removeEventListener('pointermove', move);
        sv.removeEventListener('pointerup', up);
        sv.removeEventListener('pointercancel', up);
      };
      var move = function (ev) { svPoint(ev); };
      sv.addEventListener('pointermove', move);
      sv.addEventListener('pointerup', up);
      sv.addEventListener('pointercancel', up);
    });
    hexIn.onchange = function () {
      var v = String(hexIn.value || '').trim();
      if (!/^#?[0-9a-f]{6}$/i.test(v)) { paint(T.hexToRgb(getPath(state.cfg, 'ui.bgColor') || '#3c4048')); return; }
      setFromHex(v.charAt(0) === '#' ? v : '#' + v);
    };
    clearBtn.onclick = function () {
      writeLocal('ui.bgColor', '');
      setCfg('ui.bgColor', '');
      swatch.style.background = 'transparent';
      hexIn.value = '';
    };
    if (has) paint(T.hexToRgb(cur));
    else { swatch.style.background = 'transparent'; hexIn.value = ''; }
    return wrap;
  }


  function appearancePage() {
    var T = window.NoSenseTheme;
    content.appendChild(el('h3', null, '界面风格'));
    var tabs = el('div', 'seg');
    [['frost', '毛玻璃'], ['liquid', '液态玻璃 · 沉浸光感']].forEach(function (opt) {
      var b = el('button', 'btn seg-btn', opt[1]);
      b.setAttribute('data-style', opt[0]);
      b.onclick = function () {
        writeLocal('ui.style', opt[0]);
        setCfg('ui.style', opt[0]);
        markStyle();
      };
      tabs.appendChild(b);
    });
    content.appendChild(tabs);
    function markStyle() {
      var cur = getPath(state.cfg, 'ui.style') || 'frost';
      var bs = tabs.querySelectorAll('.seg-btn');
      for (var i = 0; i < bs.length; i++) bs[i].className = 'btn seg-btn' + (bs[i].getAttribute('data-style') === cur ? ' on' : '');
    }
    markStyle();

    /* 暗黑模式：浅色 / 暗黑 / 跟随系统 */
    content.appendChild(el('h3', null, '明暗主题'));
    content.appendChild(menuSelect('主题模式', 'ui.theme', [
      ['light', '浅色'],
      ['dark', '暗黑'],
      ['system', '跟随系统']
    ]));
    content.appendChild(el('div', 'note', '暗黑模式会把竖条卡片、天气/热点面板与设置窗口一起切到深底浅字；跟随系统则随 Windows 的深浅色自动切换。'));

    /* 毛玻璃透明度：1% 粒度滑杆 */
    content.appendChild(el('h3', null, '背景透明度'));
    var opRow = el('div', 'row');
    opRow.appendChild(el('label', null, '玻璃透明度'));
    var opBox = el('div', 'spin-pair');
    var opRange = el('input', 'glow');
    opRange.type = 'range'; opRange.min = '0'; opRange.max = '100'; opRange.step = '1';
    var opVal = el('span', 'motion-val', '');
    var opCur = getPath(state.cfg, 'ui.opacity');
    if (opCur === undefined || opCur === null) opCur = 50;
    opRange.value = opCur;
    opVal.textContent = opCur + '%';
    var opTimer = null;
    opRange.oninput = function () {
      var v = Number(opRange.value);
      opVal.textContent = v + '%';
      writeLocal('ui.opacity', v);
      clearTimeout(opTimer);
      opTimer = setTimeout(function () { setCfg('ui.opacity', Number(opRange.value)); }, 60);
    };
    opBox.appendChild(opRange);
    opBox.appendChild(opVal);
    opRow.appendChild(opBox);
    content.appendChild(opRow);
    content.appendChild(el('div', 'note', '毛玻璃背景的不透明度，1% 粒度可调。0% 接近全透明、100% 接近不透明；暗黑与浅色模式共用。'));

    /* 自定义背景色：复用 256 级取色器 */
    content.appendChild(el('h3', null, '自定义背景色'));
    content.appendChild(bgColorPicker());
    content.appendChild(el('div', 'note', '自定义玻璃背景的底色（替代默认的纯白 / 纯黑玻璃）。清空或输入非法值即恢复默认。'));

    content.appendChild(el('h3', null, '主题色'));
    var hsv = T.rgbToHsv.apply(null, T.hexToRgb(getPath(state.cfg, 'ui.accent') || '#0A59F7'));
    var wrap = el('div', 'picker');

    var sv = el('div', 'sv');
    var cursor = el('div', 'sv-cursor');
    sv.appendChild(cursor);
    var hue = el('input', 'hue');
    hue.type = 'range'; hue.min = 0; hue.max = 360; hue.step = 1;
    var side = el('div', 'picker-side');
    var swatch = el('div', 'swatch');
    var hexIn = el('input'); hexIn.type = 'text'; hexIn.maxLength = 7;
    var rgbRow = el('div', 'rgb-row');
    var rgbIns = [0, 1, 2].map(function (i) {
      var n = el('input'); n.type = 'number'; n.min = 0; n.max = 255; n.step = 1;
      n.title = ['R', 'G', 'B'][i];
      rgbRow.appendChild(n);
      return n;
    });
    side.appendChild(swatch); side.appendChild(hexIn); side.appendChild(rgbRow);
    wrap.appendChild(sv); wrap.appendChild(hue); wrap.appendChild(side);
    content.appendChild(wrap);

    var presets = el('div', 'presets');
    PRESETS.forEach(function (hex) {
      var p = el('button', 'preset');
      p.style.background = hex;
      p.title = hex;
      p.onclick = function () { setFromHex(hex); };
      presets.appendChild(p);
    });
    content.appendChild(presets);

    var glowRow = el('div', 'row');
    glowRow.appendChild(el('label', null, '光感强度'));
    var glow = el('input', 'glow'); glow.type = 'range'; glow.min = 0; glow.max = 100; glow.step = 1;
    glow.value = getPath(state.cfg, 'ui.glow') === undefined ? 60 : getPath(state.cfg, 'ui.glow');
    /* 滑块 input 比帧还密，逐次广播会让主进程反复写配置 + 三个窗口重写 CSS 变量；
       与取色器一样合并成 60ms 一次，松手前也能看到即时预览。 */
    var glowTimer = null;
    glow.oninput = function () {
      var v = Number(glow.value);
      writeLocal('ui.glow', v);
      clearTimeout(glowTimer);
      glowTimer = setTimeout(function () { setCfg('ui.glow', Number(glow.value)); }, 60);
    };
    glowRow.appendChild(glow);
    content.appendChild(glowRow);
    content.appendChild(el('div', 'note', '液态玻璃用多层高光与扫光模拟折射与流动；光感强度控制反光与外发光。取色器为 256 级 RGB（色相 + 饱和/明度面板 + 数值/HEX）。'));

    content.appendChild(el('h3', null, '按钮'));
    content.appendChild(btnModeBlock());
    content.appendChild(el('div', 'note', '按钮图标取自 HarmonyOS Symbol 图标库。纯图形模式会隐藏文字，长按悬停仍能看到名称；纯文字模式保留原来的紧凑排布。'));

    content.appendChild(el('h3', null, '动效'));
    content.appendChild(motionBlock());
    content.appendChild(el('div', 'note', '动画速率统一作用在展开、收起、悬停菜单与淡入上（0.40× 舒缓 ~ 2.20× 迅捷）；改完点“试一下”会弹一条问候，可直接看手感。'));

    content.appendChild(el('h3', null, '启动页'));
    content.appendChild(switchRow('显示启动页', 'ui.splash', '启动时先显示品牌启动画面，完成后自动淡出'));
    content.appendChild(inputRow('启动页停留（毫秒）', 'ui.splashMs', '600', function (v) {
      return clampInt(v, 300, 800, 600);
    }));
    content.appendChild(el('div', 'note', '启动页遵循华为启动页规范：纯图标类、品牌色背景、0.3~0.8 秒最佳，加载完成自动淡出并释放资源。'));

    content.appendChild(el('h3', null, '性能'));
    content.appendChild(qualitySelect());
    content.appendChild(el('div', 'note', '自动：按核心数/内存/实测帧率分级；低档关闭毛玻璃与鼠标光源、收敛动画曲线，保证弱机流畅。'));
    content.appendChild(el('h3', null, '渲染兼容'));
    content.appendChild(switchRow('兼容渲染（关闭硬件加速）', 'ui.disableGpu', '显卡驱动异常、窗口空白或闪烁时打开；改完需重启软件'));
    content.appendChild(gpuBlock());
    content.appendChild(el('div', 'note', '另有自动兜底：GPU 进程 60 秒内连续崩溃 2 次，会写入回退标记并自动重启为软件渲染，下次启动不再尝试 GPU。'));
    content.appendChild(el('h3', null, '字体'));
    content.appendChild(fontSelect());
    content.appendChild(inputRow('正文字号(px)', 'font.size', '14', function (v) { return clampInt(v, 10, 30, 14); }));
    content.appendChild(inputRow('标题字号(px)', 'font.titleSize', '15', function (v) { return clampInt(v, 11, 36, 15); }));
    content.appendChild(inputRow('行高', 'font.lineHeight', '1.45', function (v) { return parseFloat(v) || 1.45; }));

    var pushTimer = null;
    /** 只画控件，不写配置：渲染时调它，写配置只由用户操作触发 */
    function paint(rgb) {
      var hex = T.rgbToHex(rgb[0], rgb[1], rgb[2]);
      swatch.style.background = hex;
      hexIn.value = hex;
      for (var i = 0; i < 3; i++) rgbIns[i].value = rgb[i];
      sv.style.background = 'linear-gradient(to top, #000, rgba(0,0,0,0)), linear-gradient(to right, #fff, hsl(' + hsv[0] + ',100%,50%))';
      cursor.style.left = (hsv[1] * 100) + '%';
      cursor.style.top = ((1 - hsv[2]) * 100) + '%';
      hue.value = Math.round(hsv[0]);
      return hex;
    }
    function commit(rgb, immediate) {
      var hex = paint(rgb);
      writeLocal('ui.accent', hex);
      clearTimeout(pushTimer);
      if (immediate) setCfg('ui.accent', hex);
      else pushTimer = setTimeout(function () { setCfg('ui.accent', hex); }, 60);
    }
    function setFromHex(hex) {
      var rgb = T.hexToRgb(hex);
      hsv = T.rgbToHsv(rgb[0], rgb[1], rgb[2]);
      commit(rgb, true);
    }
    function setFromHsv() { commit(T.hsvToRgb(hsv[0], hsv[1], hsv[2]), false); }

    hue.oninput = function () { hsv[0] = Number(hue.value); setFromHsv(); };
    function svPoint(e) {
      var r = sv.getBoundingClientRect();
      hsv[1] = T.clamp((e.clientX - r.left) / r.width, 0, 1);
      hsv[2] = T.clamp(1 - (e.clientY - r.top) / r.height, 0, 1);
      setFromHsv();
    }
    sv.addEventListener('pointerdown', function (e) {
      sv.setPointerCapture(e.pointerId);
      state.busy = true;
      svPoint(e);
      var up = function () {
        state.busy = false;
        sv.removeEventListener('pointermove', move);
        sv.removeEventListener('pointerup', up);
        sv.removeEventListener('pointercancel', up);
      };
      var move = function (ev) { svPoint(ev); };
      sv.addEventListener('pointermove', move);
      sv.addEventListener('pointerup', up);
      sv.addEventListener('pointercancel', up);
    });
    hexIn.onchange = function () {
      var v = String(hexIn.value || '').trim();
      if (!/^#?[0-9a-f]{6}$/i.test(v)) {
        // 非法输入画回当前值，别让默认蓝突然跳一下
        paint(T.hexToRgb(getPath(state.cfg, 'ui.accent') || '#0A59F7'));
        return;
      }
      setFromHex(v.charAt(0) === '#' ? v : '#' + v);
    };
    rgbIns.forEach(function (n, i) {
      n.onchange = function () {
        var rgb = [0, 1, 2].map(function (k) { return T.clamp(parseInt(rgbIns[k].value, 10) || 0, 0, 255); });
        hsv = T.rgbToHsv(rgb[0], rgb[1], rgb[2]);
        commit(rgb, true);
      };
    });

    // 渲染只负责画控件；这里若回写配置就会“广播→重建→再回写”无限循环，颜色来回跳
    paint(T.hexToRgb(getPath(state.cfg, 'ui.accent') || '#0A59F7'));
  }

  /* ---------- 按钮：图形 / 文字 / 图形+文字 ----------
     三个选项用同一套按钮结构，下面的预览条立刻显示实际效果。 */
  var BTN_MODES = [['both', '图形 + 文字'], ['icon', '纯图形'], ['text', '纯文字']];

  function fmtMotion(v) {
    var n = Math.round(Number(v) * 100) / 100;
    if (!isFinite(n)) n = 1;
    return n.toFixed(2) + '×';
  }

  function sampleButton(glyph, label, primary) {
    var b = el('button', 'btn' + (primary ? ' primary' : ''));
    var ic = iconEl(glyph);
    if (ic) b.appendChild(ic);
    b.appendChild(el('span', 'lbl', label));
    b.title = label;
    return b;
  }

  function btnModeBlock() {
    var wrap = el('div');
    var row = el('div', 'row');
    row.appendChild(el('label', null, '呈现方式'));
    var box = el('div', 'spin-pair');
    var seg = el('div', 'seg');
    var btns = [];
    var pv = el('div', 'btn-preview');

    function curMode() {
      var v = getPath(state.cfg, 'ui.btnMode');
      return v === 'icon' || v === 'text' ? v : 'both';
    }
    function mark() {
      var c = curMode();
      for (var i = 0; i < btns.length; i++) {
        btns[i].className = 'btn seg-btn' + (btns[i].getAttribute('data-mode') === c ? ' on' : '');
      }
      pv.setAttribute('data-btnmode', c);
    }

    BTN_MODES.forEach(function (m) {
      var b = el('button', 'btn seg-btn', m[1]);
      b.setAttribute('data-mode', m[0]);
      b.onclick = function () {
        writeLocal('ui.btnMode', m[0]);
        setCfg('ui.btnMode', m[0]);
        mark();
      };
      seg.appendChild(b);
      btns.push(b);
    });

    pv.className = 'btn-preview';
    pv.appendChild(sampleButton('checkmark', '确定', true));
    pv.appendChild(sampleButton('xmark', '忽略', false));
    pv.appendChild(sampleButton('undo', '撤销', false));

    box.appendChild(seg);
    row.appendChild(box);
    wrap.appendChild(row);
    wrap.appendChild(pv);
    mark();
    return wrap;
  }

  /* ---------- 动效：统一倍率，改动立即生效 ---------- */
  function motionBlock() {
    var row = el('div', 'row');
    row.appendChild(el('label', null, '动画速率'));
    var box = el('div', 'spin-pair');

    var range = el('input', 'motion');
    range.type = 'range';
    range.min = '0.4'; range.max = '2.2'; range.step = '0.05';
    var v0 = Number(getPath(state.cfg, 'ui.motion'));
    if (!isFinite(v0) || v0 <= 0) v0 = 1;
    range.value = v0;

    var out = el('span', 'motion-val', fmtMotion(v0));
    var timer = null;
    range.oninput = function () {
      var v = Math.round(Number(range.value) * 100) / 100;
      out.textContent = fmtMotion(v);
      writeLocal('ui.motion', v);
      clearTimeout(timer);
      timer = setTimeout(function () { setCfg('ui.motion', v); }, 60);
    };

    var test = el('button', 'btn');
    var play = iconEl('play');
    if (play) test.appendChild(play);
    test.appendChild(el('span', 'lbl', '试一下'));
    test.onclick = function () { api.send('settings:invoke', { name: 'previewGreeting' }); };

    box.appendChild(range);
    box.appendChild(out);
    box.appendChild(test);
    row.appendChild(box);
    return row;
  }

  var pages = {
    about: function () {
      var info = state.info || {};

      /* 图标展示：手绘稿直接扫描（二值化）的成品，不做描摹。只放主图标一张。 */
      content.appendChild(el('h3', null, '应用图标'));
      var show = el('div', 'icon-show');
      var top = el('div', 'icon-top');
      var hero = document.createElement('img');
      hero.className = 'icon-hero';
      hero.src = '../../resources/brand/icon.png';
      hero.alt = 'NoSense 应用图标';
      top.appendChild(hero);
      var meta = el('div', 'icon-meta');
      meta.appendChild(el('div', 'icon-title', 'NoSense · 应用图标'));
      meta.appendChild(el('div', 'icon-desc',
        '手绘稿直接扫描：只去纸、二值化、裁到笔画，不描摹不修形；线条只做了平滑与加粗。'
        + '画面只有纯黑与纯白；底板是纯白圆角，板外透明；小尺寸按覆盖率补笔重，任务栏里也看得清。'));
      top.appendChild(meta);
      show.appendChild(top);
      content.appendChild(show);

      var box = el('div', 'kv');
      function kv(k, v) { box.appendChild(el('b', null, k)); box.appendChild(el('span', null, v)); }
      kv('名称', (info.app && info.app.name) || 'NoSense');
      kv('版本', (info.app && info.app.version) || '-');
      kv('定位', (info.app && info.app.description) || '');
      kv('适用系统', (info.app && info.app.platform) || 'Windows 10 1904+');
      kv('许可证', (info.app && info.app.license) || 'GPL-3.0-or-later');
      kv('首次使用', info.firstInstallDate || '-');
      kv('使用天数', (info.daysUsed || 0) + ' 天');
      kv('启动次数', String(info.launches || 0));
      kv('本机已运行', info.uptimeText || '-');
      kv('当前时段', info.bandLabel ? (info.bandLabel + '（' + info.time + '）') : '-');
      kv('数据目录', info.dirs && info.dirs.root ? info.dirs.root : '-');
      kv('日志目录', info.dirs && info.dirs.log ? info.dirs.log : '-');
      content.appendChild(box);

      content.appendChild(el('h3', null, '信息层状态'));
      var src = el('div', 'kv');
      var k = info.knowledge || {};
      function line(name, label) {
        src.appendChild(el('b', null, label));
        var v = k[name];
        src.appendChild(el('span', null, v ? (v.label + '（' + new Date(v.at).toLocaleTimeString() + '）') : '尚未取得'));
      }
      line('quote', '名句');
      line('weather', '天气');
      line('hot', '热点');
      src.appendChild(el('b', null, '媒体'));
      src.appendChild(el('span', null, info.media && info.media.title
        ? (info.media.app + ' ' + info.media.title) : '未在播放'));
      src.appendChild(el('b', null, 'SMTC 过滤'));
      src.appendChild(el('span', null, info.media
        ? ((info.media.filterMode || 'smart') + ' 模式，已忽略 ' + (info.media.filtered || 0) + ' 个非媒体会话')
        : '未启用'));
      src.appendChild(el('b', null, '打开提示'));
      src.appendChild(el('span', null, info.docOpen
        ? (info.docOpen.enabled ? ('已启用，观察 ' + info.docOpen.watching + ' 项，间隔 ' + info.docOpen.pollMs + 'ms') : '已关闭')
        : '未启用'));
      src.appendChild(el('b', null, '通知中心'));
      src.appendChild(el('span', null, (info.notif && info.notif.ready
        ? ('已接管：扫描 ' + info.notif.scanned + ' 条，toast ' + info.notif.toasts + ' 条，转化 ' + (info.notif.captured || 0) + ' 条'
          + (info.notif.takeOver ? '，系统横幅已关闭' : '，系统横幅仍由 Windows 弹出'))
        : '尚未读取到通知库')));
      content.appendChild(src);

      var actions = el('div', 'row');
      var openDir = el('button', 'btn', '打开数据目录');
      openDir.onclick = function () { api.send('settings:invoke', { name: 'openDataDir' }); };
      var preview = el('button', 'btn primary', '预览一条问候');
      preview.onclick = function () { api.send('settings:invoke', { name: 'previewGreeting' }); };
      actions.appendChild(openDir); actions.appendChild(preview);
      content.appendChild(actions);
      content.appendChild(el('div', 'note', '说明：通知中心的“移除通知”需要 Windows 的 UserNotificationListener API，'
        + '未打包应用拿不到授权（已实测），所以 NoSense 改为接管横幅这一层：关掉系统横幅'
        + '（可还原），再把通知库里的每条 toast 拆成标题与内容，在自己的卡片里弹出。'
        + '第三方应用（QQ、微信、Firefox 等）只要走通知中心，同样会被接管。'));
      content.appendChild(el('div', 'note', (info.app && info.app.licenseNote) ||
        '本程序是自由软件：在遵守 GNU GPL v3.0（或更高版本）条款的前提下可再分发和/或修改。'));
    },

    greet: function () {
      content.appendChild(el('h3', null, '问候节奏'));
      content.appendChild(switchRow('启用定时问候', 'greet.enabled', '关掉后只推送系统事件'));
      content.appendChild(greetRateRow());
      content.appendChild(el('div', 'note', '按「1 小时几次」推送，可精确到 0.1 次；'
        + '实际间隔带 ±18% 抖动，不会整点准时报到。免打扰时段内跳过，时段切换时额外补一条。'));

      content.appendChild(el('h3', null, '风格'));
      content.appendChild(switchRow('贴心之语', 'greet.tones.warm', '温馨人性化，附名句与叮嘱'));
      content.appendChild(switchRow('荒诞之言', 'greet.tones.absurd', '荒谬搞怪猎奇，只有正文'));
      content.appendChild(el('div', 'note', '两类都开就随机交替；只开一类就固定用它。问候不会进临时脏区，'
        + '所以“早上好”不会在未读里反复出现。'));

      content.appendChild(el('h3', null, '贴心之语文案'));
      content.appendChild(linesBlock('greet.warm', { tone: 'warm', rows: 9, placeholder: '一行一条，如：现在是 {time}，先喝口水。' }));
      content.appendChild(el('h3', null, '荒诞之言文案'));
      content.appendChild(linesBlock('greet.absurd', { tone: 'absurd', rows: 9, placeholder: '一行一条，如：今天是{week}，{工作日?要上班了，我已力竭|周末了，居然还要加班，那很坏了}' }));
      content.appendChild(greetPreviewRow());

      content.appendChild(el('h3', null, '通知行为'));
      content.appendChild(inputRow('自动收回（秒）', 'notify.snoozeSec', '30', function (v) {
        var n = parseInt(v, 10); return isNaN(n) ? 30 : Math.max(0, Math.min(600, n));
      }));
      content.appendChild(inputRow('临时脏区上限', 'notify.pileMax', '6', function (v) {
        var n = parseInt(v, 10); return isNaN(n) ? 6 : Math.max(1, Math.min(20, n));
      }));
      content.appendChild(switchRow('只留最新一条', 'notify.singlePile', '关掉才叫累积'));
      content.appendChild(el('div', 'note', '通知停到时间就收回，并在临时脏区留一条；卡片上的「暂不处理」显示同一个倒计时，'
        + '点它立刻收回。悬停或点击竖条时，脏区会堆叠展开在卡片上方，点一条可重新弹出，✕ 丢掉，清空一次抹掉。'));
    },

    dnd: function () {
      content.appendChild(el('h3', null, '免打扰时段'));
      content.appendChild(switchRow('启用免打扰', 'dnd.enabled', '时段内不推送系统事件与问候'));
      content.appendChild(timeSpin('开始时间', 'dnd.start', '之后静默'));
      content.appendChild(timeSpin('结束时间', 'dnd.end', '之后恢复推送'));
      content.appendChild(dndSummary());
      refreshFlag();                    // 立刻按当前配置填状态块
      content.appendChild(el('div', 'note',
        '跨天时段会自动识别：开始时间晚于结束时间（如 18:00 → 06:00）就表示「次日结束」，'
        + '状态块里会明确写出「次日」。免打扰结束后补发积压的最新一条；'
        + '问候、系统事件、通知中心转来的消息都按这个时段拦截。'));
      content.appendChild(el('h3', null, '推送内容'));
      content.appendChild(switchRow('天气摘要随问候推送', 'notify.weatherInGreet', ''));
      content.appendChild(inputRow('热点条数', 'notify.showHotCount', '5', function (v) {
        var n = parseInt(v, 10); return isNaN(n) ? 5 : Math.max(0, Math.min(10, n));
      }));
      content.appendChild(switchRow('启动时先问候一次', 'notify.greetAtStartup', ''));
      content.appendChild(el('div', 'note', '自动收回秒数、临时脏区上限与问候频率在「问候」页设置。'));
    },

    /* ---------- 通知：总开关 / 分来源 / 自检 ---------- */
    notice: function () {
      content.appendChild(el('h3', null, '接收通知'));
      content.appendChild(switchRow('总开关：接收通知', 'notify.enabled',
        '关掉后系统事件（文件、媒体、通知中心…）不再弹卡片'));
      content.appendChild(el('div', 'note',
        '关掉总开关不会影响应用内计时与闹钟：你自己设的倒计时到点仍会提醒。'));

      content.appendChild(el('h3', null, '通知来源'));
      content.appendChild(switchRow('通知中心（QQ / 微信 / 浏览器等）', 'sources.notifCenter'));
      content.appendChild(switchRow('接管系统通知横幅', 'notifCenter.takeOver',
        '由 NoSense 统一弹出，退出时按原值还原'));
      content.appendChild(selectRow('抓取范围', 'notifCenter.mode', [
        ['all', '全部应用（含 QQ 等第三方）'], ['keyword', '只抓关键词应用']
      ]));
      content.appendChild(inputRow('关键词（仅关键词模式）', 'notifCenter.apps', '时钟 闹钟 自动播放'));
      content.appendChild(inputRow('不要抓的应用/词', 'notifCenter.deny', '如：Windows.SystemToast.WiFi'));
      content.appendChild(switchRow('媒体播控（SMTC）', 'sources.media'));
      content.appendChild(switchRow('文件变动', 'sources.fileWatch'));
      content.appendChild(switchRow('打开文档 / 程序', 'sources.docOpen'));
      content.appendChild(switchRow('USB 插拔', 'sources.usb'));
      content.appendChild(switchRow('电池状态', 'sources.battery'));
      content.appendChild(switchRow('开机时长', 'sources.uptime'));

      content.appendChild(el('h3', null, '自检'));
      content.appendChild(probeBlock());
      content.appendChild(el('div', 'note',
        '说明：NoSense 读取的是「本机」Windows 通知中心，每台设备各自安装后独立接管；'
        + '它不会跨设备同步消息。自检里「通知中心 / 系统横幅接管」都正常，'
        + '就说明这台机器上的拦截与探测链路是通的。'));
    },

    appearance: appearancePage,

    data: function () {
      content.appendChild(el('h3', null, '数据来源'));
      regionPicker();
      content.appendChild(inputRow('天气来源', 'weather.provider', 'auto / qweather / xiaomi / openmeteo'));
      content.appendChild(inputRow('小米天气 districtId', 'weather.districtId'));
      content.appendChild(inputRow('小米天气 key', 'weather.xiaomiKey', '留空则自动使用兜底源'));
      content.appendChild(inputRow('和风天气 key', 'weather.qweatherKey', '留空则跳过和风源（AQI/预警需此 key）'));
      content.appendChild(inputRow('热点来源', 'hot.provider', 'auto / bing / baidu'));
      content.appendChild(inputRow('今日诗词刷新(小时)', 'refresh.poemHours', '6', function (v) { return clampInt(v, 1, 72, 6); }));
      content.appendChild(switchRow('SMTC 媒体会话', 'sources.media'));
      content.appendChild(el('div', 'note', '通知中心、横幅接管与通知自检已移到「通知」页。'));
      content.appendChild(switchRow('文件变动监听', 'sources.fileWatch'));
      content.appendChild(switchRow('打开文档/程序时提示', 'sources.docOpen'));
      content.appendChild(switchRow('改动前备份（撤销“文件改动”要用）', 'system.shadowSeed'));
      content.appendChild(el('div', 'note', '备份放在数据目录的 shadow 里，单个文件 8MB、总量 200MB 上限，超出自动淘汰最旧的；关掉后改动类消息只报告、不再提供撤销。'));
      content.appendChild(switchRow('USB 插拔监听', 'sources.usb'));
      content.appendChild(switchRow('电池状态监听', 'sources.battery'));

      content.appendChild(el('h3', null, 'SMTC 会话过滤'));
      content.appendChild(selectRow('过滤模式', 'media.mode', [
        ['smart', '智能（推荐）'], ['allow', '仅白名单播放器'], ['all', '全部显示（不过滤）']
      ]));
      content.appendChild(switchRow('要求媒体特征', 'media.strict', '无播控/时长/艺人的会话不显示'));
      content.appendChild(inputRow('总是允许的播放器', 'media.allowApps', '应用名片段，逗号或空格分隔'));
      content.appendChild(inputRow('总是忽略的应用', 'media.denyApps', '如：explorer 电脑管家'));
      content.appendChild(inputRow('总是忽略的标题词', 'media.denyTitles', '如：漏洞 查杀 任务'));
      content.appendChild(el('div', 'note', '智能模式会挡掉资源管理器、系统任务、安全软件（如「漏洞查杀任务」）等伪媒体会话，'
        + '保留音乐、影音、播放器以及浏览器里的网页播放；被忽略的会话数显示在「关于」页。'
        + '若某台设备上的播放器被误挡，把它加进「总是允许」即可。'));

      content.appendChild(el('h3', null, '打开文件提示'));
      content.appendChild(inputRow('提示的扩展名', 'docOpen.exts', '逗号分隔，不含点', function (v) {
        return String(v).toLowerCase().replace(/[.\s]+/g, '').split(/[,;、]+/).filter(Boolean).join(',');
      }));
      content.appendChild(inputRow('检查间隔(毫秒)', 'docOpen.pollMs', '8000', function (v) {
        return clampInt(v, 3000, 60000, 8000);
      }));
      content.appendChild(inputRow('同一文件静默(毫秒)', 'docOpen.quietMs', '45000', function (v) {
        return clampInt(v, 5000, 600000, 45000);
      }));
      content.appendChild(switchRow('包含系统目录下的 exe', 'docOpen.includeSystemExe', '默认关闭，避免系统组件刷屏'));
      content.appendChild(el('div', 'note', '按进程命令行与可见窗口判断打开动作，覆盖 txt、exe、doc/docx、ppt/pptx、xls/xlsx 等系列；'
        + '程序本体启动也会提示。首轮采样只作基线，不会把已经打开的文件补报一遍。修改后立即生效。'));

      content.appendChild(el('h3', null, '竖条'));
      content.appendChild(selectRow('停靠边', 'bar.edge', [
        ['right', '屏幕右边'], ['left', '屏幕左边'], ['top', '屏幕上边'], ['bottom', '屏幕下边']
      ], '贴上/下边时自动转成横条'));
      content.appendChild(selectRow('沿边位置', 'bar.align', [
        ['start', '靠一端'], ['center', '居中'], ['end', '靠另一端']
      ], '拖动时按落点自动选，这里可手动改'));
      content.appendChild(selectRow('收起形态', 'bar.form', [
        ['bar', '小竖条'], ['ball', '小球']
      ], '拖动时无论哪种都会先变成球'));
      content.appendChild(inputRow('小球直径', 'bar.ballSize', '44', function (v) { return clampInt(v, 32, 72, 44); }));
      content.appendChild(switchRow('允许直接拖动', 'bar.draggable', '按住竖条拖走，松手吸附到最近的边'));
      var resetAnchor = el('button', 'btn', '复位到默认位置');
      resetAnchor.onclick = function () { api.send('settings:invoke', { name: 'resetAnchor' }); };
      content.appendChild(el('div', 'row')).appendChild(resetAnchor);
      content.appendChild(inputRow('竖条宽度', 'bar.width', '8', function (v) { return clampInt(v, 4, 20, 8); }));
      content.appendChild(inputRow('竖条长度', 'bar.height', '128', function (v) { return clampInt(v, 60, 400, 128); }));
      content.appendChild(inputRow('展开宽度', 'bar.expandedWidth', '336', function (v) { return clampInt(v, 240, 520, 336); }));
      content.appendChild(inputRow('展开时长（毫秒）', 'bar.expandMs', '260', function (v) { return clampInt(v, 0, 1200, 260); }));
      content.appendChild(switchRow('总在最前', 'bar.alwaysOnTop'));
      var apply = el('button', 'btn primary', '应用尺寸并重新对齐');
      apply.onclick = function () { api.send('settings:invoke', { name: 'relayout' }); };
      content.appendChild(el('div', 'row')).appendChild(apply);
      content.appendChild(el('div', 'note', '刷新间隔：名句/诗词 ' + getPath(state.cfg, 'refresh.quoteHours') +
        '、' + getPath(state.cfg, 'refresh.poemHours') + ' 小时，天气/热点 ' + getPath(state.cfg, 'refresh.weatherMinutes') + ' 分钟。修改后立即生效。'));
    },

    logs: function () {
      var bar = el('div', 'row');
      var refresh = el('button', 'btn', '刷新');
      var clean = el('button', 'btn', '只看错误');
      var level = 'debug';
      refresh.onclick = function () { loadLogs(level); };
      clean.onclick = function () { level = level === 'debug' ? 'error' : 'debug'; clean.textContent = level === 'debug' ? '只看错误' : '显示全部'; loadLogs(level); };
      var open = el('button', 'btn', '打开日志目录');
      open.onclick = function () { api.send('settings:invoke', { name: 'openLogDir' }); };
      bar.appendChild(refresh); bar.appendChild(clean); bar.appendChild(open);
      content.appendChild(bar);
      var list = el('div');
      list.id = 'log-list';
      content.appendChild(list);
      loadLogs(level);
    }
  };

  /* ---------- 天气地区选择器 ---------- */
  function regionPicker() {
    var gen = generation;      // 异步地区查询只准写这一代的列表
    content.appendChild(el('h3', null, '天气地区'));
    var cur = el('div', 'note');
    var box = el('div', 'rows');
    var search = el('input');
    search.type = 'text';
    search.placeholder = '输入省 / 市 / 区县名，如：杭州、椒江';
    var row = el('div', 'row');
    row.appendChild(el('label', null, '当前'));
    row.appendChild(cur);
    var inputRow2 = el('div', 'row');
    inputRow2.appendChild(el('label', null, '搜索'));
    inputRow2.appendChild(search);
    box.className = 'picks';

    function showCurrent() {
      cur.textContent = getPath(state.cfg, 'weather.city') + '（' + getPath(state.cfg, 'weather.lat') + ', ' + getPath(state.cfg, 'weather.lon') + '）';
    }

    function pick(r) {
      writeLocal('weather.city', r.name);
      writeLocal('weather.lat', r.lat);
      writeLocal('weather.lon', r.lon);
      setCfg('weather.city', r.name);
      setCfg('weather.lat', r.lat);
      setCfg('weather.lon', r.lon);
      showCurrent();
      api.send('settings:invoke', { name: 'refreshWeather' });
    }

    function render(list2) {
      if (gen !== generation) return;
      clear(box);
      if (!list2.length) { box.appendChild(el('div', 'note', '没有匹配地区，可直接输入经纬度或换个关键词。')); return; }
      for (var k = 0; k < list2.length; k++) {
        (function (r) {
          var btn = el('button', 'btn pick', r.name + ' · ' + r.province);
          btn.title = r.lat + ', ' + r.lon + (r.source ? '（' + r.source + '）' : '');
          btn.onclick = function () { pick(r); };
          box.appendChild(btn);
        })(list2[k]);
      }
    }

    var timer = null;
    function query() {
      api.invoke('settings:regions', { q: search.value.trim() }).then(render);
    }
    search.oninput = function () {
      clearTimeout(timer);
      timer = setTimeout(query, 260);
    };

    content.appendChild(row);
    content.appendChild(inputRow2);
    content.appendChild(box);
    query();
    showCurrent();
    content.appendChild(inputRow('手动纬度', 'weather.lat', '39.9042', function (v) { return parseFloat(v) || 39.9042; }));
    content.appendChild(inputRow('手动经度', 'weather.lon', '116.4074', function (v) { return parseFloat(v) || 116.4074; }));
  }

  /* 字体下拉：内置 HarmonyOS + 常见系统字体 */
  var FONTS = [
    ['HarmonyOS Sans SC', 'HarmonyOS Sans SC（内置·中文）'],
    ['IBM Plex Sans', 'IBM Plex Sans（内置·拉丁）'],
    ['等线', '等线 DengXian（系统）'],
    ['Microsoft YaHei UI', '微软雅黑（系统）'],
    ['SimSun', '宋体（系统）'],
    ['Segoe UI', 'Segoe UI（系统·拉丁）']
  ];
  function qualitySelect() {
    return menuSelect('画质档位', 'ui.quality', [
      ['auto', '自动（探测性能）'],
      ['high', '高（完整玻璃 + 光源）'],
      ['low', '低（弱机流畅）']
    ]);
  }

  function fontSelect() {
    return menuSelect('字体', 'font.family', FONTS);
  }

  /* ---------- 通用下拉：停靠位置等枚举配置 ----------
     统一走菜单式选择器；保留旧名字，调用点不必逐个改。 */
  function selectRow(label, path, options, note) {
    return menuSelect(label, path, options, note);
  }

  function clampInt(v, lo, hi, dflt) {
    var n = parseInt(v, 10);
    if (isNaN(n)) return dflt;
    return n < lo ? lo : (n > hi ? hi : n);
  }

  function loadLogs(level) {
    var gen = generation;
    api.invoke('settings:logs', { level: level || 'debug', limit: 120 }).then(function (rows) {
      if (gen !== generation) return;
      var list = document.getElementById('log-list');
      if (!list) return;
      clear(list);
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        list.appendChild(el('div', 'logline ' + r.level, r.t + ' [' + r.level + '] ' + r.tag + ' · ' + r.msg));
      }
      if (!rows.length) list.appendChild(el('div', 'note', '暂无日志。'));
    });
  }

  function show(name) {
    if (name === 'quit') { api.send('settings:invoke', { name: 'quit' }); return; }
    if (name === 'restart') { api.send('settings:invoke', { name: 'restart' }); return; }
    if (!pages[name]) name = 'about';
    closeMenu();                 // 弹出菜单挂在 body 上，换页时得跟着收掉
    page = name;
    generation += 1;
    var items = document.querySelectorAll('#menu .item');
    for (var i = 0; i < items.length; i++) {
      items[i].className = 'item' + (items[i].getAttribute('data-page') === name ? ' active' : '');
    }
    var titles = { about: '关于', greet: '问候', dnd: '免打扰', notice: '通知', appearance: '外观', data: '数据来源', logs: '日志' };
    pageTitle.textContent = titles[name] || '设置';
    clear(content);
    pages[name]();
  }

  /* 左侧菜单配图标（装饰用，字形缺失时自动退回纯文字） */
  var PAGE_ICON = {
    about: 'info', greet: 'flame', dnd: 'moon', notice: 'alarm', appearance: 'brush', data: 'cloud',
    logs: 'doc', restart: 'reload', quit: 'power'
  };
  var menuItems = document.querySelectorAll('#menu .item');
  for (var i = 0; i < menuItems.length; i++) {
    (function (node) {
      var ic = iconEl(PAGE_ICON[node.getAttribute('data-page')]);
      if (ic) node.insertBefore(ic, node.firstChild);
      node.onclick = function () { show(node.getAttribute('data-page')); };
    })(menuItems[i]);
  }
  var winClose = document.getElementById('win-close');
  var closeIcon = iconEl('xmark');
  if (closeIcon) { winClose.textContent = ''; winClose.appendChild(closeIcon); }
  winClose.onclick = function () { api.send('settings:invoke', { name: 'closeSettings' }); };

  api.on('ui:cfg', function (cfg) {
    acceptCfg(cfg);
    refreshFlag();
    /* 不再整页重建：控件本身已经在本地即时反映新值。以前每次配置广播都
       show(page)，取色器拖动时页面被反复重建、颜色随回声来回跳（Disco），
       指针捕获和输入框焦点也会丢。需要整页刷新走 ui:settings-refresh。 */
  });

  api.on('ui:settings-refresh', function () { show(page); });
  api.on('ui:goto', function (name) { show(name); });

  api.invoke('settings:get').then(function (res) {
    state.cfg = res.cfg || {};
    state.info = res.info || {};
    state.defaults = res.greetDefaults || null;
    document.getElementById('ver').textContent = 'v' + (state.info.app ? state.info.app.version : '0.9.0');
    refreshFlag();
    show('about');
  });

  api.send('settings:ready');
  // 免打扰时段会自己到点，别让左下角一直停在旧的“不在时段内”
  setInterval(refreshFlag, 60000);
})();
