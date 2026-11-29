/* 渲染层：竖条交互与消息卡片。
   主进程只负责给出目标尺寸与时长，动画由 CSS 过渡（linear）在合成器里跑。 */
(function () {
  'use strict';

  var api = window.noSense;
  if (!api) return;

  var ICONS = window.NoSenseIcons || { glyph: function () { return ''; } };
  /* 主进程给的是图标名（composer 里定义）；万一旧消息只给 key，这里兜底 */
  var KEY_ICON = {
    ok: 'checkmark', no: 'xmark', undo: 'undo', open: 'link',
    weather: 'cloudSun', hot: 'flame', prev: 'prev', next: 'next', toggle: 'pause'
  };
  var BTN_MODE = { icon: 1, text: 1, both: 1 };

  var els = {
    card: document.getElementById('card'),
    pile: document.getElementById('pile'),
    pileList: document.getElementById('pile-list'),
    pileCount: document.getElementById('pile-count'),
    pileClear: document.getElementById('pile-clear'),
    tone: document.getElementById('tone'),
    appIco: document.querySelector('.app-ico'),
    appName: document.querySelector('.app-name'),
    title: document.getElementById('title'),
    stamp: document.getElementById('stamp'),
    nmedia: document.getElementById('nmedia'),
    nbody: document.getElementById('nbody'),
    nthumb: document.getElementById('nthumb'),
    rows: document.getElementById('rows'),
    actions: document.getElementById('actions'),
    cd: document.getElementById('countdown'),
    cdFill: document.getElementById('cd-fill'),
    mDate: document.getElementById('m-date'),
    mTime: document.getElementById('m-time'),
    mWeatherV: document.getElementById('m-weather-v'),
    mHotV: document.getElementById('m-hot-v'),
    mTimerV: document.getElementById('m-timer-v'),
    mLast: document.getElementById('m-last'),
    mSettings: document.getElementById('m-settings'),
    mPlayer: document.getElementById('m-player'),
    player: document.getElementById('player'),
    plTrack: document.getElementById('pl-track'),
    plArtist: document.getElementById('pl-artist'),
    plApp: document.getElementById('pl-app'),
    plBar: document.getElementById('pl-bar'),
    plFill: document.getElementById('pl-fill'),
    plThumb: document.getElementById('pl-thumb'),
    plCur: document.getElementById('pl-cur'),
    plDur: document.getElementById('pl-dur'),
    plPrev: document.getElementById('pl-prev'),
    plToggle: document.getElementById('pl-toggle'),
    plNext: document.getElementById('pl-next'),
    plMute: document.getElementById('pl-mute'),
    plVBar: document.getElementById('pl-vbar'),
    plVFill: document.getElementById('pl-vfill'),
    plVThumb: document.getElementById('pl-vthumb'),
    plVNum: document.getElementById('pl-vnum'),
    plHint: document.getElementById('pl-hint')
  };

  var current = null;
  var mode = 'idle';
  var hovering = false;
  var revealTimer = null;
  var edge = 'right';
  var draggable = true;
  var dragging = false;
  var dragStart = null;
  var suppressUntil = 0;      // 刚吸回边时先别急着弹菜单：手指还压在条上
  var geom = {
    visualWidth: 8, visualHeight: 128, menuWidth: 156, menuHeight: 142,
    expandMs: 260, collapseMs: 180, hoverMs: 140,
    fx: 1, fy: .5, ball: 44, snapMs: 300, liftMs: 180, align: 'center', form: 'bar'
  };

  var ROW_CLASS = { 名句: 'quote', 一言: 'quote', 天气: 'weather', 热点: 'hot', 叮嘱: 'care' };

  /* ---------- 临时脏区 ---------- */
  var pileItems = [];
  var PILE_GLYPH = {
    file: 'doc', 'file-undo': 'undo', notif: 'info', media: 'play', usb: 'link',
    battery: 'power', system: 'gear', clock: 'info', uptime: 'info'
  };
  var PILE_SHOW = 3;            // 一次最多摆 3 条，多出来的只报数

  /* ---------- 播放卡片状态 ----------
     采集进程每 2s 给一次真实快照；中间这段时间由本地按播放速度推算，
     进度条才不会一跳一跳。拖动期间用 preview 值覆盖显示，松手才发指令。 */
  var mediaSnap = null;
  var seekDrag = { active: false };
  var volDrag = { active: false };
  var previewPos = 0;
  var previewVol = 0;
  var volTimer = 0;
  var pendingVol = null;
  var hintTimer = 0;
  var errorHintUntil = 0;
  var lastSeekBackup = null;
  var lastPlayIcon = '';
  var lastMuteIcon = '';

  var SVG_PLAY = '<path d="M8 5.2v13.6L19 12 8 5.2z"/>';
  var SVG_PAUSE = '<path d="M7 5h3.2v14H7zM13.8 5H17v14h-3.2z"/>';
  var SVG_VOL = '<path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4v-5z"/>' +
    '<path d="M15.4 9.1a4 4 0 0 1 0 5.8M18 6.6a7.5 7.5 0 0 1 0 10.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>';
  var SVG_MUTE = '<path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4v-5z"/>' +
    '<path d="M16 9.5l5 5M21 9.5l-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>';

  function mmss(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '0:00';
    var t = Math.round(ms / 1000);
    var m = Math.floor(t / 60), s = t % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  /* ---------- 尺寸与动画 ---------- */

  var lastSize = {};
  /** 胶囊尺寸 + 内容层目标尺寸：内容按最终尺寸排版，展开过程只是被裁剪，不重排。
      配置广播很频繁，值没变就别写 CSS 变量 —— 每次 setProperty 都会让整棵样式树失效。 */
  function setSize(width, height, ms, mode) {
    var st = document.documentElement.style;
    var m = (ms > 0 ? ms : 0) + 'ms';
    if (lastSize.ms !== m) { st.setProperty('--ms', m); lastSize.ms = m; }
    if (lastSize.w !== width) { st.setProperty('--w', width + 'px'); lastSize.w = width; }
    if (lastSize.h !== height) { st.setProperty('--h', height + 'px'); lastSize.h = height; }
    if (mode === 'msg') {
      if (lastSize.msgW !== width) { st.setProperty('--msg-w', width + 'px'); lastSize.msgW = width; }
      if (lastSize.msgH !== height) { st.setProperty('--msg-h', height + 'px'); lastSize.msgH = height; }
    }
    if (mode === 'menu') {
      if (lastSize.menuW !== width) { st.setProperty('--menu-w', width + 'px'); lastSize.menuW = width; }
      if (lastSize.menuH !== height) { st.setProperty('--menu-h', height + 'px'); lastSize.menuH = height; }
    }
  }

  /** 卡片按自身尺寸的百分比锚定：fx=1 右缘钉在锚点、fx=0 左缘、fy=0 上缘、fy=1 下缘。
      拖动时强制 .5/.5（球心正对指针），吸附后换回该边的比例 —— 只是 transform 过渡。 */
  function setAnchor(fx, fy) {
    var st = document.documentElement.style;
    if (lastSize.fx !== fx) { st.setProperty('--fx', String(fx)); lastSize.fx = fx; }
    if (lastSize.fy !== fy) { st.setProperty('--fy', String(fy)); lastSize.fy = fy; }
  }

  function setDock(next, fx, fy) {
    edge = next === 'left' || next === 'right' || next === 'top' || next === 'bottom' ? next : 'right';
    setAttr('data-dock', edge);
    setAnchor(fx === undefined ? geom.fx : fx, fy === undefined ? geom.fy : fy);
  }

  function setMode(next) {
    if (mode === next) return;
    mode = next;
    document.body.setAttribute('data-mode', next);
  }

  /** 目标尺寸由主进程给；淡入时机交给 CSS（--ms 的后半程）。
      任何尺寸过渡（展开 / 收起 / 悬停菜单）都先关掉 backdrop-filter 和阴影，
      否则每帧都要重新采样模糊背景，这是卡顿的主要来源。 */
  function animate(msg) {
    var ms = Number(msg.ms) || 0;
    if (document.body.getAttribute('data-quality') === 'low') ms = Math.round(ms * 0.6);
    setMode(msg.mode);
    if (ms > 0) document.body.classList.add('animating');
    else document.body.classList.remove('animating');
    setSize(msg.width, msg.height, ms, msg.mode);
    // 展开宽度确定后内容层才有宽度，按钮排布要等这一帧再量
    if (msg.mode === 'msg') requestAnimationFrame(fitActions);
    // 尺寸变了，静止不动的指针可能刚好落进/离开卡片：立刻和落定后各判一次
    reportHit();
    clearTimeout(hitTimer);
    hitTimer = setTimeout(reportHit, ms + 80);
    clearTimeout(revealTimer);
    revealTimer = setTimeout(function () { document.body.classList.remove('animating'); }, ms + 40);
  }

  /* ---------- 内容渲染 ---------- */

  /** 字号单位由主进程给出（pt：小二=18pt 标题、小四=12pt 正文） */
  function applyFont(font) {
    if (!font) return;
    var unit = font.unit || 'px';
    els.title.style.fontSize = font.titleSize + unit;
    els.title.style.fontWeight = font.titleWeight || '700';
    els.rows.style.fontSize = font.size + unit;
    els.rows.style.lineHeight = font.lineHeight;
  }

  function fillRows(rows) {
    while (els.rows.firstChild) els.rows.removeChild(els.rows.firstChild);
    for (var i = 0; i < rows.length; i++) {
      var row = document.createElement('div');
      row.className = 'line' + (ROW_CLASS[rows[i].tag] ? ' ' + ROW_CLASS[rows[i].tag] : '');
      /* 标签列固定 30px：没有标签的行也留一个空位，正文才对得齐 */
      var tag = document.createElement('span');
      tag.className = 'tag';
      if (rows[i].tag) tag.textContent = rows[i].tag;
      row.appendChild(tag);
      var txt = document.createElement('span');
      txt.className = 'txt';
      txt.textContent = rows[i].text;
      row.appendChild(txt);
      els.rows.appendChild(row);
    }
  }

  function fillActions(acts) {
    while (els.actions.firstChild) els.actions.removeChild(els.actions.firstChild);
    for (var j = 0; j < acts.length; j++) els.actions.appendChild(makeButton(acts[j]));
    fitActions();
  }

  /** 卡片展开宽度只有 336px：按钮带上图标后，4 个（天气/热点/收起/知道了）就排不下了。
      降级顺序：图标+文字 → tight 收紧间距（图标仍在）→ dense 纯图标（图标仍在）。
      原先会退成「纯文字」，那样按钮图标就没了；现在任何一档都保留图标。
      纯文字模式（data-btnmode=text）本就没有图标，只靠 tight 让文字自然收缩。 */
  function fitActions() {
    var box = els.actions;
    if (!box) return;
    box.classList.remove('dense', 'compact', 'tight');
    if (!box.firstChild) return;
    // 内容层宽度还没定（首次渲染早于 --msg-w 下发）时先别判，等动画那帧重量
    var avail = box.clientWidth;
    if (!avail) return;
    var textMode = document.body.getAttribute('data-btnmode') === 'text';
    if (box.scrollWidth > avail + 1) {
      box.classList.add('tight');
      if (box.scrollWidth > avail + 1 && !textMode) {
        box.classList.remove('tight');
        box.classList.add('dense');
      }
    }
    syncTitles();
  }

  /** 文字被藏起来（纯图形 / 排不下退化）时补上 title，看得见文字时去掉，
      免得悬停弹一条和按钮上重复的原生提示。 */
  function syncTitles() {
    var box = els.actions;
    if (!box) return;
    var iconOnly = box.classList.contains('dense') ||
      document.body.getAttribute('data-btnmode') === 'icon';
    var bs = box.querySelectorAll('.btn');
    for (var i = 0; i < bs.length; i++) {
      var lbl = bs[i].querySelector('.lbl');
      if (iconOnly && lbl) bs[i].title = lbl.textContent;
      else bs[i].removeAttribute('title');
    }
  }

  function render(pack) {
    current = pack;
    applyFont(pack.font);
    var sub = [pack.toneLabel, pack.bandLabel].filter(function (x) { return !!x; }).join(' · ');
    els.tone.textContent = sub || '提示';
    els.tone.className = 'app-sub' + (pack.tone === 'warn' ? ' warn' : '');
    els.title.textContent = pack.title || 'NoSense';
    els.stamp.textContent = pack.time || '--:--';
    els.stamp.title = pack.date || '';
    renderNotif(pack.kind === 'notif' ? pack : null);
    fillRows(pack.rows || []);
    fillActions(pack.actions || []);

    var isMedia = !!(pack.media || pack.kind === 'media');
    setAttr('data-kind', isMedia ? 'media' : (pack.kind || 'msg'));
    if (els.player) {
      els.player.hidden = !isMedia;
      if (isMedia) {
        // 卡片自带的媒体数据可能比实时快照更新（切歌瞬间），取时间戳较新的那份
        if (pack.media && (!mediaSnap || (pack.media.updatedAt || 0) >= (mediaSnap.updatedAt || 0))) {
          mediaSnap = pack.media;
        }
        els.plHint.classList.remove('err');
        paintPlayer();
      }
    }

    var anim = pack.anim || { width: 336, height: 200, ms: geom.expandMs };
    // 已经在展示中：只按新内容微调尺寸，动画时长减半，避免又弹一次
    var settled = mode === 'msg';
    animate({
      mode: 'msg',
      width: anim.width,
      height: anim.height,
      ms: settled ? Math.round((anim.ms || 0) / 2) : anim.ms
    });
    startCountdown(pack);
  }

  /** 通知中心的卡片：抬头换成来源应用（图标 + 应用名），正文单独占一块，
      和设计资源里的「普通通知 / 图片类通知」一致：标题 14 Medium、内容 14 Regular、
      时间 12，右侧可以有 toast 自带的那张图（截图、头像）。
      其余卡片一律回到 NoSense 自己的抬头，别把上一条的应用名留在上面。 */
  function renderNotif(pack) {
    var isNotif = !!pack;
    if (isNotif) {
      var p = pack.payload || {};
      els.appName.textContent = p.appName || '通知';
      els.tone.hidden = true;
      paintAppIcon(p);
      var body = ((pack.rows && pack.rows[0]) ? String(pack.rows[0].text || '') : '').trim();
      els.nbody.textContent = body;
      els.nbody.hidden = !body;
      if (p.thumb) {
        if (els.nthumb.getAttribute('src') !== p.thumb) els.nthumb.src = p.thumb;
        els.nthumb.hidden = false;
      } else {
        els.nthumb.hidden = true;
        els.nthumb.removeAttribute('src');
      }
      els.nmedia.hidden = !body && !p.thumb;
    } else {
      els.appName.textContent = 'NoSense';
      els.tone.hidden = false;
      els.appIco.textContent = '';
      els.appIco.style.background = '';
      els.appIco.style.backgroundImage = '';
      els.nmedia.hidden = true;
      els.nthumb.hidden = true;
      els.nthumb.removeAttribute('src');
    }
    els.rows.hidden = isNotif;
  }

  /** 有图标用图标；没有就用应用名首字 + 一个由名字决定的色相兜底（QQ 这类老 AUMID 没有图标路径） */
  function paintAppIcon(p) {
    var el = els.appIco;
    if (p.icon) {
      el.textContent = '';
      el.style.background = '';
      el.style.backgroundImage = 'url("' + p.icon + '")';
      el.style.backgroundSize = 'cover';
      el.style.backgroundPosition = 'center';
    } else {
      var hue = Number(p.hue) || 212;
      el.style.backgroundImage = '';
      el.style.background = 'linear-gradient(150deg, hsl(' + hue + ', 64%, 64%), hsl(' + hue + ', 58%, 48%))';
      el.textContent = p.initial || '·';
    }
  }

  /* ---------- 自动收回倒计时 ----------
     通知类卡片到点自己收回，并留下一条在临时脏区（主进程处理）。
     “暂不处理”按钮上直接显示剩余秒数，卡片底缘画一条进度线。 */
  var cd = { left: 0, total: 0, last: 0, timer: 0, sec: 0 };

  function noButton() {
    return els.actions.querySelector('.btn[data-key="no"]');
  }

  function setNoLabel(text) {
    var btn = noButton();
    if (!btn) return;
    var lbl = btn.querySelector('.lbl');
    if (lbl) lbl.textContent = text;
    else btn.setAttribute('aria-label', text);
  }

  /** 按钮原文字（“暂不处理” / 媒体的“暂时收起”），倒计时只往后拼秒数 */
  function baseNoLabel() {
    var btn = noButton();
    var lbl = btn && btn.querySelector('.lbl');
    var t = lbl ? lbl.textContent : '暂不处理';
    return String(t).replace(/\s*\d+\s*s$/, '');
  }

  function paintCountdown() {
    var pct = cd.total ? Math.max(0, Math.min(1, cd.left / cd.total)) : 0;
    if (els.cdFill) els.cdFill.style.width = (pct * 100).toFixed(1) + '%';
    var left = Math.max(0, Math.ceil(cd.left / 1000));
    if (left !== cd.sec) {
      cd.sec = left;
      setNoLabel((cd.label || '暂不处理') + ' ' + left + 's');
    }
  }

  function stopCountdown() {
    if (cd.timer) { clearInterval(cd.timer); cd.timer = 0; }
    cd.left = 0; cd.total = 0; cd.sec = 0;
    if (els.cd) els.cd.hidden = true;
    if (els.cdFill) els.cdFill.style.width = '100%';
  }

  function startCountdown(pack) {
    stopCountdown();
    var c = pack && pack.countdown;
    if (!c || !(Number(c.sec) > 0)) return;
    cd.total = Number(c.sec) * 1000;
    cd.left = cd.total;
    cd.last = Date.now();
    cd.sec = 0;
    cd.label = baseNoLabel();
    els.cd.hidden = false;
    paintCountdown();
    cd.timer = setInterval(function () {
      // 正在拖进度条 / 音量时不倒数，别在用户手底下把卡片收走
      if (seekDrag.active || volDrag.active) { cd.last = Date.now(); return; }
      var now = Date.now();
      cd.left -= now - cd.last;
      cd.last = now;
      if (cd.left <= 0) {
        stopCountdown();
        // 到点和按“暂不处理”是同一件事：收回 + 进脏区
        act('no');
        return;
      }
      paintCountdown();
    }, 100);
  }

  /* ---------- 临时脏区渲染 ---------- */
  function onPile(list) {
    pileItems = Array.isArray(list) ? list : [];
    renderPile();
  }

  function renderPile() {
    var has = pileItems.length > 0;
    if (els.pile) els.pile.hidden = !has;
    setAttr('data-pile', has ? '1' : '0');
    if (!has) {
      while (els.pileList.firstChild) els.pileList.removeChild(els.pileList.firstChild);
      return;
    }
    els.pileCount.textContent = pileItems.length + ' 条';
    while (els.pileList.firstChild) els.pileList.removeChild(els.pileList.firstChild);
    var shown = Math.min(PILE_SHOW, pileItems.length);
    for (var i = 0; i < shown; i++) {
      (function (item) {
        var row = document.createElement('div');
        row.className = 'pile-item';
        row.setAttribute('role', 'button');
        row.setAttribute('tabindex', '0');
        row.title = (item.title || '') + ' · 点开看详情';
        row.onclick = function () { api.send('bar:pile-open', { id: item.id }); };

        var dot = document.createElement('span');
        dot.className = 'pile-dot';
        var glyph = ICONS.glyph(PILE_GLYPH[item.kind] || 'doc');
        if (glyph) dot.textContent = glyph;
        row.appendChild(dot);

        var meta = document.createElement('span');
        meta.className = 'pile-meta';
        var t = document.createElement('div');
        t.className = 'pile-t';
        t.textContent = (item.app ? item.app + ' · ' : '') + (item.title || '通知');
        var s = document.createElement('div');
        s.className = 'pile-s';
        s.textContent = item.text || '';
        meta.appendChild(t); meta.appendChild(s);
        row.appendChild(meta);

        var time = document.createElement('span');
        time.className = 'pile-time';
        time.textContent = item.time || '';
        row.appendChild(time);

        var x = document.createElement('button');
        x.className = 'pile-x';
        x.type = 'button';
        x.textContent = '✕';
        x.setAttribute('aria-label', '丢掉这条');
        x.title = '丢掉这条';
        x.onclick = function (e) {
          if (e) e.stopPropagation();
          api.send('bar:pile-remove', { id: item.id });
        };
        row.appendChild(x);
        els.pileList.appendChild(row);
      })(pileItems[i]);
    }
  }

  /** 一个按钮 = 图标（可选）+ 文字。是否显示哪部分由 body[data-btnmode] 的 CSS 决定，
      这样切换呈现方式不用重建卡片，点击也不会丢。 */
  function makeButton(action) {
    var btn = document.createElement('button');
    var key = action.key;
    var label = action.label === undefined ? '' : String(action.label);
    btn.className = 'btn'
      + (key === 'ok' || action.primary ? ' primary' : '')
      + (key === 'no' ? ' ghost' : '');
    var glyph = ICONS.glyph(action.icon || KEY_ICON[key] || '');
    if (glyph) {
      var ic = document.createElement('i');
      ic.className = 'sym';
      ic.setAttribute('aria-hidden', 'true');
      ic.textContent = glyph;
      btn.appendChild(ic);
      btn.classList.add('has-icon');
    }
    var txt = document.createElement('span');
    txt.className = 'lbl';
    txt.textContent = label;
    btn.appendChild(txt);
    /* 无障碍名一直给；title 只在「文字被藏起来」时才挂（见 fitActions），
       否则悬停会弹一条和按钮上文字重复的原生提示。 */
    btn.setAttribute('aria-label', label);
    btn.setAttribute('data-key', key);
    btn.onclick = function () { act(key); };
    return btn;
  }

  function act(key) {
    if (!current) return;
    api.send('bar:action', { id: current.id, key: key });
  }

  /* ================= 播放卡片 =================
     进度条 / 音量条都是自绘的指针拖动控件：拖动时只改本地显示，
     松手才把最终值发给主进程；音量另外按 130ms 节流实时跟手。 */

  function positionNow() {
    var m = mediaSnap;
    if (!m || typeof m.position !== 'number') return 0;
    if (seekDrag.active) return previewPos;
    if (!m.playing) return m.position;
    var drift = Date.now() - (m.updatedAt || Date.now());
    if (drift < 0 || drift > 60000) drift = 0;      // 时钟异常时别让进度乱跳
    var dur = (typeof m.duration === 'number' && m.duration > 0) ? m.duration : Infinity;
    return Math.min(dur, m.position + drift);
  }

  function paintProgress() {
    if (!els.player || els.player.hidden) return;
    var m = mediaSnap || {};
    var dur = (typeof m.duration === 'number' && m.duration > 0) ? m.duration : 0;
    var pos = positionNow();
    var pct = dur ? Math.max(0, Math.min(100, pos / dur * 100)) : 0;
    els.plFill.style.width = pct + '%';
    els.plThumb.style.left = pct + '%';
    els.plCur.textContent = mmss(pos);
    els.plDur.textContent = dur ? mmss(dur) : '0:00';
  }

  function setToggleIcon(playing) {
    var key = playing ? 'pause' : 'play';
    if (key === lastPlayIcon) return;
    lastPlayIcon = key;
    els.plToggle.innerHTML = '<svg viewBox="0 0 24 24">' + (playing ? SVG_PAUSE : SVG_PLAY) + '</svg>';
  }

  function setMuteIcon(muted) {
    var key = muted ? 'mute' : 'vol';
    if (key === lastMuteIcon) return;
    lastMuteIcon = key;
    els.plMute.innerHTML = '<svg viewBox="0 0 24 24">' + (muted ? SVG_MUTE : SVG_VOL) + '</svg>';
  }

  function paintPlayer() {
    if (!els.player || els.player.hidden) return;
    var m = mediaSnap || {};
    var active = !!m.active;
    els.player.classList.toggle('empty', !active);
    els.plTrack.textContent = active ? (m.title || '未知曲目') : '未在播放';
    var by = [m.artist, m.album].filter(function (x) { return !!x; }).join(' · ');
    els.plArtist.textContent = active ? (by || '未知艺人') : '打开播放器后显示曲目';
    els.plApp.textContent = active ? (m.app || '系统媒体') : '系统媒体';
    els.plPrev.disabled = !active || m.canPrevious === false;
    els.plNext.disabled = !active || m.canNext === false;
    els.plToggle.disabled = !active || m.canPlayPause === false;
    setToggleIcon(!!m.playing);
    els.plBar.classList.toggle('disabled', !active || !(m.duration > 0));

    var vol = volDrag.active ? previewVol : (typeof m.volume === 'number' ? m.volume : null);
    var vAvail = !!m.volumeAvailable;
    els.plVBar.classList.toggle('disabled', !vAvail);
    els.plMute.disabled = !vAvail;
    var vp = vol == null ? 0 : Math.max(0, Math.min(100, vol));
    els.plVFill.style.width = vp + '%';
    els.plVThumb.style.left = vp + '%';
    els.plVNum.textContent = vol == null ? '--' : Math.round(vol) + '%';
    setMuteIcon(!!m.muted || vol === 0);
    // 部分播放器（QQ音乐等）不提供 SMTC 定位能力：拖动只作预览，明确写出来免得误会
    if (Date.now() >= errorHintUntil) {
      els.plHint.classList.remove('err');
      var hint = (active && m.canSeek === false && m.duration > 0)
        ? '当前播放器未开放进度定位，拖动仅作预览' : '';
      if (els.plHint.textContent !== hint) els.plHint.textContent = hint;
    }
    paintProgress();
  }

  function onMedia(snap) {
    if (!snap) return;
    // 正在拖音量时，别让上一轮采样把滑杆拉回去
    if (volDrag.active && mediaSnap) {
      snap.volume = mediaSnap.volume;
      snap.muted = mediaSnap.muted;
    }
    mediaSnap = snap;
    if (mode === 'msg' && !els.player.hidden) paintPlayer();
  }

  function onMediaError(err) {
    var msg = (err && err.message) ? err.message : '操作未生效';
    if (err && err.action === 'seek') {
      msg = '定位未生效：' + msg;
      if (lastSeekBackup && mediaSnap) {
        mediaSnap.position = lastSeekBackup.position;
        mediaSnap.updatedAt = lastSeekBackup.updatedAt;
      }
    }
    els.plHint.textContent = msg;
    els.plHint.classList.add('err');
    errorHintUntil = Date.now() + 3200;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(function () {
      errorHintUntil = 0;
      paintPlayer();
    }, 3200);
    paintProgress();
  }

  function ratioAt(e, el) {
    var r = el.getBoundingClientRect();
    if (!r.width) return 0;
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  }

  function capturePointer(e) {
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch (x) { /* 窗口穿透时不强求 */ }
  }

  function sendVolume(level, force) {
    pendingVol = Math.max(0, Math.min(100, Math.round(level)));
    if (force) {
      if (volTimer) { clearTimeout(volTimer); volTimer = 0; }
      api.send('bar:media', { action: 'volume', args: { level: pendingVol } });
      pendingVol = null;
      return;
    }
    if (volTimer) return;
    volTimer = setTimeout(function () {
      volTimer = 0;
      if (pendingVol === null) return;
      api.send('bar:media', { action: 'volume', args: { level: pendingVol } });
      pendingVol = null;
    }, 130);
  }

  function transport(action) {
    api.send('bar:media', { action: action });
    // 乐观切换：等下一轮快照校正，点按不至于没反馈
    if (action === 'toggle' && mediaSnap) {
      mediaSnap.playing = !mediaSnap.playing;
      mediaSnap.paused = !mediaSnap.playing;
      mediaSnap.updatedAt = Date.now();
      paintPlayer();
    }
  }

  function bindPlayer() {
    if (!els.player) return;
    els.plBar.addEventListener('pointerdown', function (e) {
      var m = mediaSnap;
      if (e.button !== 0 || !m || !m.duration || els.plBar.classList.contains('disabled')) return;
      seekDrag.active = true;
      els.plBar.classList.add('dragging');
      capturePointer(e);
      previewPos = ratioAt(e, els.plBar) * Math.max(0, m.duration - 200);
      paintProgress();
      e.preventDefault(); e.stopPropagation();
    });
    els.plBar.addEventListener('pointermove', function (e) {
      if (!seekDrag.active) return;
      var m = mediaSnap;
      previewPos = ratioAt(e, els.plBar) * Math.max(0, (m.duration || 0) - 200);
      paintProgress();
      e.preventDefault();
    });
    function endSeek(e) {
      if (!seekDrag.active) return;
      seekDrag.active = false;
      els.plBar.classList.remove('dragging');
      var target = Math.round(previewPos);
      lastSeekBackup = mediaSnap ? { position: mediaSnap.position, updatedAt: mediaSnap.updatedAt } : null;
      if (mediaSnap) { mediaSnap.position = target; mediaSnap.updatedAt = Date.now(); }
      api.send('bar:media', { action: 'seek', args: { position: target } });
      paintProgress();
      if (e) e.preventDefault();
    }
    els.plBar.addEventListener('pointerup', endSeek);
    els.plBar.addEventListener('pointercancel', endSeek);

    els.plVBar.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || !mediaSnap || !mediaSnap.volumeAvailable) return;
      volDrag.active = true;
      capturePointer(e);
      previewVol = ratioAt(e, els.plVBar) * 100;
      if (mediaSnap) { mediaSnap.volume = previewVol; mediaSnap.muted = false; }
      paintPlayer();
      sendVolume(previewVol, false);
      e.preventDefault(); e.stopPropagation();
    });
    els.plVBar.addEventListener('pointermove', function (e) {
      if (!volDrag.active) return;
      previewVol = ratioAt(e, els.plVBar) * 100;
      if (mediaSnap) { mediaSnap.volume = previewVol; mediaSnap.muted = false; }
      paintPlayer();
      sendVolume(previewVol, false);
      e.preventDefault();
    });
    function endVolume(e) {
      if (!volDrag.active) return;
      volDrag.active = false;
      sendVolume(previewVol, true);
      if (e) e.preventDefault();
    }
    els.plVBar.addEventListener('pointerup', endVolume);
    els.plVBar.addEventListener('pointercancel', endVolume);

    els.plPrev.onclick = function () { transport('prev'); };
    els.plToggle.onclick = function () { transport('toggle'); };
    els.plNext.onclick = function () { transport('next'); };
    els.plMute.onclick = function () {
      api.send('bar:media', { action: 'mute', args: { muted: !(mediaSnap && mediaSnap.muted) } });
    };
  }

  /* ---------- 主进程消息 ---------- */

  api.on('ui:pack', render);
  api.on('ui:animate', animate);
  api.on('ui:media', onMedia);
  api.on('ui:media-error', onMediaError);
  api.on('ui:pile', onPile);
  /** 属性选择器一改就是整棵样式树重新匹配，值没变别写 */
  function setAttr(name, value) {
    if (document.body.getAttribute(name) !== value) document.body.setAttribute(name, value);
  }

  api.on('ui:cfg', function (cfg) {
    if (!cfg) return;
    if (cfg.font) applyFont(cfg.font);
    if (cfg.ui) {
      setAttr('data-btnmode', BTN_MODE[cfg.ui.btnMode] ? cfg.ui.btnMode : 'both');
      syncTitles();          // 切换呈现方式后，提示要跟着文字可见性走
    }
    setAttr('data-dnd', cfg.runtime && cfg.runtime.dndActive ? '1' : '0');
    if (cfg.bar) draggable = cfg.bar.draggable !== false;
    var moved = false;
    if (cfg.runtime && cfg.runtime.bar) {
      var g = cfg.runtime.bar;
      if (g.edge && g.edge !== edge) moved = true;
      if (g.visualWidth !== geom.visualWidth || g.visualHeight !== geom.visualHeight) moved = true;
      for (var key in g) {
        if (Object.prototype.hasOwnProperty.call(g, key)) geom[key] = g[key];
      }
      if (g.draggable === false) draggable = false;
      if (!dragging) setDock(g.edge, g.fx, g.fy);
    }
    setAttr('data-drag', draggable ? 'on' : 'off');
    // 换边 / 换形态：尺寸跟着换成粗或细、横或竖，走一小段过渡才不突兀
    if (mode === 'idle') setSize(geom.visualWidth, geom.visualHeight, moved ? 220 : 0, 'idle');
  });
  api.on('ui:menu', function (info) {
    info = info || {};
    els.mDate.textContent = (info.date || '今天') + (info.bandLabel ? ' · ' + info.bandLabel : '');
    els.mTime.textContent = info.time || '--:--';

    var w = info.weather;
    els.mWeatherV.textContent = w
      ? ((w.city ? w.city + ' ' : '') + (w.temp == null ? '' : w.temp + '°') + ' ' +
         (w.text || '') + (w.range ? ' · ' + w.range : '')).replace(/\s+/g, ' ').trim()
      : '天气数据未就绪';
    els.mWeatherV.title = els.mWeatherV.textContent;

    els.mHotV.textContent = info.hot ? ('热 · ' + info.hot) : '热点数据未就绪';
    els.mHotV.title = els.mHotV.textContent;

    var t = info.timer;
    var tName = t ? ({ countdown: '倒计时', countup: '正计时', stopwatch: '秒表', clock: '时钟' }[t.mode] || '计时') : '';
    els.mTimerV.textContent = t ? (tName + ' · ' + t.text + (t.running ? '' : '（暂停）')) : '未在计时';
    els.mTimerV.title = els.mTimerV.textContent;

    var last = info.last;
    els.mLast.textContent = last ? (last.time + ' ' + last.title) : '暂无通知';
    els.mLast.title = last ? (last.title + ' ' + (last.text || '')) : '';
  });

  /* 悬停菜单的快捷入口：只负责「进去」，摘要留在上面 */
  var pageBtns = document.querySelectorAll('#menu [data-page]');
  for (var pi = 0; pi < pageBtns.length; pi++) {
    (function (btn) {
      btn.onclick = function (e) {
        if (e) e.stopPropagation();
        if (justDragged) return;
        api.send('bar:open-page', { page: btn.getAttribute('data-page') });
      };
    })(pageBtns[pi]);
  }

  /* ---------- 拉起成球 / 松手吸附 ----------
     主进程负责搬窗口：拉起时窗口从「锚点跟手」滑到「球心跟手」，
     这里只做形变（条 → 球 → 该边的条），两段动画互不等待。 */
  api.on('ui:ball', function (msg) {
    var b = Number(msg && msg.size) || geom.ball || 44;
    setMode('ball');
    setAttr('data-near', '');
    setAnchor(0.5, 0.5);              // 球心钉在锚点上＝球心跟手
    setSize(b, b, (msg && msg.ms) || geom.liftMs, 'ball');
  });

  /** 吸附：球缩回该边的条（横竖由 --fx/--fy 决定），窗口同时补间到吸附点 */
  api.on('ui:snap', function (msg) {
    document.body.classList.remove('dragging');
    setAttr('data-near', '');
    setMode('idle');
    if (msg) {
      setDock(msg.edge, msg.fx, msg.fy);
      setSize(msg.width, msg.height, msg.ms || geom.snapMs, 'idle');
      suppressUntil = Date.now() + (Number(msg.ms) || geom.snapMs) + 260;
    }
    inside = null;
  });

  api.on('ui:near', function (near) {
    if (!dragging) return;
    setAttr('data-near', near || '');
  });

  api.on('ui:docked', function () {
    // 窗口已归位：重新判定一次命中，把鼠标交还给桌面或留在卡片上
    inside = null;
    reportHit();
    hoverOut();
  });

  /* ---------- 悬停 / 点击 / 拖动 ----------
     只有卡片本身是不透明像素，透明区在 Windows 上点击穿透，
     所以绑在卡片上的事件天然就是“落在竖条上”。
     注意 mouseenter/mouseleave 只在元素上触发，绑 window 永远不会响。 */

  function hoverIn() {
    if (dragging || mode === 'msg' || hovering) return;
    if (Date.now() < suppressUntil) return;   // 刚吸回来，手指还压在条上，先别弹
    hovering = true;
    api.send('bar:hover', true);
  }
  function hoverOut() {
    if (mode === 'msg' || !hovering) return;
    hovering = false;
    api.send('bar:hover', false);
  }

  els.card.addEventListener('mouseenter', hoverIn);
  els.card.addEventListener('mousemove', hoverIn);
  if (els.pile) els.pile.addEventListener('mouseenter', hoverIn);
  if (els.pileClear) {
    els.pileClear.onclick = function (e) {
      if (e) e.stopPropagation();
      api.send('bar:pile-clear');
    };
  }
  window.addEventListener('blur', function () { hoverOut(); });
  els.mSettings.onclick = function () {
    if (justDragged) return;
    api.send('bar:open-settings');
  };
  if (els.mPlayer) {
    els.mPlayer.onclick = function () {
      if (justDragged) return;
      api.send('bar:open-player');
    };
  }

  /* 按住竖条拖走：超过 5px 才算拖动，否则仍当一次普通点击。
     一过阈值就「拉出变球」：这里先把卡片形变成球、锚定改成球心，
     再由主进程把窗口从锚点滑到指针下（球心跟手）。 */
  var justDragged = false;
  var DRAG_THRESHOLD = 5;
  var lastDrag = { dx: 0, dy: 0 };
  els.card.addEventListener('pointerdown', function (e) {
    if (e.button !== 0 || mode === 'msg' || !draggable) return;
    if (e.target && e.target.closest && e.target.closest('button')) return;
    dragStart = { x: e.screenX, y: e.screenY };
    lastDrag.dx = 0;
    lastDrag.dy = 0;
  });
  window.addEventListener('pointermove', function (e) {
    if (!dragStart) return;
    var dx = e.screenX - dragStart.x;
    var dy = e.screenY - dragStart.y;
    if (!dragging && Math.sqrt(dx * dx + dy * dy) < DRAG_THRESHOLD) return;
    if (!dragging) {
      dragging = true;
      var wasHover = hovering;
      hovering = false;
      lastDrag.dx = dx;
      lastDrag.dy = dy;
      document.body.classList.add('dragging');
      setAttr('data-near', '');
      setMode('ball');
      setAnchor(0.5, 0.5);
      setSize(Number(geom.ball) || 44, Number(geom.ball) || 44, geom.liftMs, 'ball');
      // 先报拖动，再收菜单：主进程进入拖动后会自动忽略 hover，
      // 否则「收起菜单」的尺寸指令会把刚起的球形变打断。
      api.send('bar:drag-start', { dx: dx, dy: dy });
      if (wasHover) api.send('bar:hover', false);
    }
    api.send('bar:drag-move', { dx: dx, dy: dy });
    lastDrag.dx = dx;
    lastDrag.dy = dy;
  });
  function finishDrag(e) {
    if (!dragStart) return;
    var dx = e.screenX - dragStart.x;
    var dy = e.screenY - dragStart.y;
    if (dragging) {
      justDragged = true;
      setTimeout(function () { justDragged = false; }, 250);
      // 松手：球先留在原位，等主进程算好落点再发 ui:snap 一起形变
      api.send('bar:drag-end', { dx: dx, dy: dy });
    } else if (mode !== 'msg') {
      api.send('bar:click');
    }
    dragging = false;
    dragStart = null;
    // 兜底：万一吸附消息没来，别让「抬起」状态一直挂着
    setTimeout(function () {
      if (!dragging && mode === 'ball') document.body.classList.remove('dragging');
    }, 900);
  }
  window.addEventListener('pointerup', finishDrag);
  window.addEventListener('pointercancel', finishDrag);

  /** 失焦兜底：pointerup 有时不会来，别把窗口锁成一直吃鼠标 */
  window.addEventListener('blur', function () {
    hoverOut();
    if (dragging) {
      api.send('bar:drag-end', { dx: lastDrag.dx, dy: lastDrag.dy });
      dragging = false;
      document.body.classList.remove('dragging');
      setAttr('data-near', '');
    }
    dragStart = null;
  });

  /* ---------- 命中判定 ----------
     窗口比卡片大出一圈（光源和过冲要留余量），透明的那圈不该替桌面挡鼠标。
     主进程默认让整窗穿透、但把移动事件送进来，所以这里能一直知道指针位置：
     落进卡片（或悬停时上方的脏区）矩形就收回穿透，出去再放回去。 */
  var lastX = -1, lastY = -1, inside = null, hitTimer = null, hitPending = false;

  function inRect(el) {
    if (!el) return false;
    var r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    return lastX >= r.left && lastX <= r.right && lastY >= r.top && lastY <= r.bottom;
  }

  /** 脏区一体化：悬停弹出后，卡片与脏区视为一个整体，两者之间的间隙也纳入
      命中区。光标从卡片挪到上方脏区（或反过来）时不经过「空白」，菜单不会
      因此收回、脏区也不会闪没。取两者的外接包围盒（union box）。 */
  function inPileOrCard() {
    var card = els.card.getBoundingClientRect();
    if (lastX >= card.left && lastX <= card.right && lastY >= card.top && lastY <= card.bottom) return true;
    if (mode !== 'menu' || !els.pile || els.pile.hidden) return false;
    var p = els.pile.getBoundingClientRect();
    if (!p.width || !p.height) return false;
    // 外接包围盒：卡片与脏区并集的最小矩形（含两者之间的间隙）
    var lo = Math.min(card.left, p.left);
    var ro = Math.max(card.right, p.right);
    var to = Math.min(card.top, p.top);
    var bo = Math.max(card.bottom, p.bottom);
    return lastX >= lo && lastX <= ro && lastY >= to && lastY <= bo;
  }

  function reportHit() {
    var next = inPileOrCard();
    if (next === inside) return;
    inside = next;
    api.send('bar:hit', next);
  }
  /** 指针事件比帧还密，逐个读 getBoundingClientRect 会造成强制同步重排；
      合并到每帧一次，动画期间也只做一次布局读取。 */
  function requestHit() {
    if (hitPending) return;
    hitPending = true;
    requestAnimationFrame(function () {
      hitPending = false;
      reportHit();
      /* 指针在卡片 / 脏区之间移动时，hover 状态跟着走：从卡片挪到上方的脏区
         不能算“离开”，否则菜单会缩回去、脏区也跟着消失。 */
      if (!dragging && (mode === 'menu' || mode === 'idle')) {
        if (inside) hoverIn(); else hoverOut();
      }
    });
  }
  document.addEventListener('mousemove', function (e) {
    lastX = e.clientX; lastY = e.clientY;
    requestHit();
  });
  document.addEventListener('mouseleave', function () {
    lastX = -1; lastY = -1;
    requestHit();
  });

  /* ---------- 初始化 ---------- */
  var MENU_ICON = {
    weather: 'cloudSun', hot: 'flame', calendar: 'calendar', timer: 'timer'
  };
  var entryNodes = document.querySelectorAll('#menu .m-entry');
  for (var ei = 0; ei < entryNodes.length; ei++) {
    var sym = entryNodes[ei].querySelector('.sym');
    if (sym) sym.textContent = ICONS.glyph(MENU_ICON[entryNodes[ei].getAttribute('data-page')] || '');
  }
  (function () {
    var pairs = [
      ['#m-weather .sym', 'cloudSun'], ['#m-hot .sym', 'flame'],
      ['#m-timer .sym', 'timer'], ['#m-settings .sym', 'gear'],
      ['#m-player .sym', 'play']
    ];
    for (var i = 0; i < pairs.length; i++) {
      var node = document.querySelector(pairs[i][0]);
      if (node) node.textContent = ICONS.glyph(pairs[i][1]);
    }
    var stat = document.querySelector('#menu .m-line.static .sym');
    if (stat) stat.textContent = ICONS.glyph('info');
  })();
  bindPlayer();
  // 两次采样之间按播放速度本地推进，进度条看起来才是连续的
  setInterval(function () {
    if (mode === 'msg' && els.player && !els.player.hidden && !seekDrag.active) paintProgress();
  }, 250);
  /* 图标字体是延迟加载的：字形到位后宽度会变，重量一次按钮排布 */
  if (document.fonts && document.fonts.ready && document.fonts.ready.then) {
    document.fonts.ready.then(fitActions);
  }
  setSize(geom.visualWidth, geom.visualHeight, 0, 'idle');
  requestAnimationFrame(function () {
    requestAnimationFrame(function () { document.body.classList.remove('no-anim'); });
  });

  api.send('bar:ready');
})();
