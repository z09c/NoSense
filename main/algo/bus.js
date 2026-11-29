'use strict';

/**
 * 信息总线：接收信息层事件 -> 免打扰/去重判定 -> 交给算法层合成 -> 送渲染层。
 * 免打扰时段内不推送，只缓存最近 5 条，时段结束后补发最新一条。
 */

function Bus(deps) {
  this.store = deps.store;
  this.log = deps.log;
  this.composer = deps.composer;
  this.knowledge = deps.knowledge;
  this.out = deps.out;              // { show(pack), pile(list) }
  this.queue = [];
  this.current = null;
  this.recent = {};
  this.dndHold = [];
  this.muted = {};
  this.history = [];
  this.muteMs = 30 * 60 * 1000;
  this.maxQueue = 5;
  /* 临时脏区：自动收回 / 暂不处理的通知堆在这里，悬停竖条时在展开页上方展开。
     问候与媒体卡片不进（问候重复会吵，媒体是状态卡片而不是消息）。 */
  this.pile = this._loadPile();
}

/** 脏区落盘：重启后还在，但超过 12 小时的旧消息直接丢掉 */
Bus.prototype._loadPile = function () {
  var raw = this.store.cacheRead('pile', 0);
  if (!Array.isArray(raw)) return [];
  var now = Date.now();
  var out = [];
  for (var i = 0; i < raw.length; i++) {
    var p = raw[i];
    if (!p || !p.id || !p.createdAt) continue;
    if (now - p.createdAt > 12 * 3600 * 1000) continue;
    out.push(p);
  }
  return out;
};

Bus.prototype._savePile = function () {
  try { this.store.cacheWrite('pile', this.pile); } catch (e) { /* 缓存写失败不影响当次提醒 */ }
};

/** 不堆叠的类型：问候（“早上好”不该在未读里反复出现）与媒体（状态卡） */
function pileable(pack) {
  if (!pack) return false;
  if (pack.kind === 'greet' || pack.kind === 'media') return false;
  return true;
}

Bus.prototype.pileKey = function (pack) {
  var first = (pack.rows && pack.rows[0]) ? pack.rows[0].text : '';
  return pack.kind + '|' + (pack.muteKey || '') + '|' + pack.title + '|' + first;
};

Bus.prototype.pileAdd = function (pack, reason) {
  if (!pileable(pack)) return false;
  var key = this.pileKey(pack);
  for (var i = this.pile.length - 1; i >= 0; i--) {
    if (this.pile[i].id === pack.id || this.pileKey(this.pile[i]) === key) this.pile.splice(i, 1);
  }
  var copy = JSON.parse(JSON.stringify(pack));
  copy.piledAt = Date.now();
  copy.reason = reason || 'auto';
  this.pile.unshift(copy);
  var max = Number(this.store.get('notify.pileMax', 6));
  if (!isFinite(max) || max < 1) max = 6;
  if (this.store.get('notify.singlePile', false)) max = 1;
  while (this.pile.length > max) this.pile.pop();
  this._savePile();
  this.log.info('bus', '进入临时脏区（' + (reason === 'snooze' ? '暂不处理' : '自动收回') + '）: ' + pack.title +
    '，当前 ' + this.pile.length + ' 条');
  this.emitPile();
  return true;
};

Bus.prototype.pileRemove = function (id) {
  var hit = -1;
  for (var i = 0; i < this.pile.length; i++) {
    if (this.pile[i].id === id) { hit = i; break; }
  }
  if (hit < 0) return null;
  var pack = this.pile.splice(hit, 1)[0];
  this._savePile();
  this.emitPile();
  return pack;
};

Bus.prototype.pileClear = function () {
  if (!this.pile.length) return 0;
  var n = this.pile.length;
  this.pile = [];
  this._savePile();
  this.emitPile();
  this.log.info('bus', '临时脏区已清空（' + n + ' 条）');
  return n;
};

/** 给渲染层的精简结构：标题、第一行、时间够用了。
 *  通知中心来的消息额外带上来源应用名——脏区里一条标题「张三」没有上下文，认不出是谁发的。 */
Bus.prototype.pileList = function () {
  var out = [];
  for (var i = 0; i < this.pile.length; i++) {
    var p = this.pile[i];
    var first = (p.rows && p.rows[0]) ? String(p.rows[0].text || '') : '';
    out.push({
      id: p.id, kind: p.kind, tone: p.tone, toneLabel: p.toneLabel || '',
      title: p.title || '通知', text: first, time: p.time || '', date: p.date || '',
      app: (p.payload && p.payload.appName) || '',
      reason: p.reason || 'auto', at: p.piledAt || p.createdAt || 0,
      count: (p.rows || []).length
    });
  }
  return out;
};

Bus.prototype.pileCount = function () { return this.pile.length; };

Bus.prototype.emitPile = function () {
  if (this.out && typeof this.out.pile === 'function') this.out.pile(this.pileList(), this.pile.length);
};

/** 点脏区里的一条：重新作为卡片弹出（原来的按钮还能用），并从脏区取走 */
Bus.prototype.reopen = function (id) {
  var pack = this.pileRemove(id);
  if (!pack) return null;
  delete pack.reason;
  delete pack.piledAt;
  pack.id = 'n' + Date.now() + '-r' + Math.floor(Math.random() * 1000);
  if (this.current) {
    this.queue.push(pack);
    if (this.queue.length > this.maxQueue) this.queue.shift();
    this.log.info('bus', '脏区消息排队重放: ' + pack.title);
    return pack;
  }
  this.show(pack);
  return pack;
};

Bus.prototype.show = function (pack) {
  if (!pack) return;
  this.history.push(pack);
  if (this.history.length > 8) this.history.shift();
  this.current = pack;
  this.log.info('bus', '推送[' + pack.kind + '] ' + pack.title);
  this.out.show(pack);
};

Bus.prototype.pushEvent = function (ev) {
  var pack = this.composer.fromEvent(ev);
  this.submit(pack, ev);
};

Bus.prototype.submit = function (pack, ev) {
  if (!pack) return;
  // 总开关：关掉「接收通知」后，系统事件一律不弹卡片（应用内计时/闹钟仍可用）
  if (!this.store.get('notify.enabled', true)) {
    this.log.debug('bus', '通知总开关已关闭，丢弃: ' + pack.title);
    return;
  }
  var now = new Date();
  if (this.store.inDnd(now)) {
    this.dndHold.push(pack);
    if (this.dndHold.length > 5) this.dndHold.shift();
    this.log.info('bus', '免打扰时段，暂不推送: ' + pack.title);
    return;
  }
  if (this.isMuted(pack.muteKey || pack.kind)) {
    this.log.info('bus', '该类消息已被“忽略”静默，不再推送: ' + pack.title);
    return;
  }
  if (this.isDuplicate(pack)) {
    this.log.debug('bus', '重复消息已忽略: ' + pack.title);
    return;
  }
  if (ev && ev.suppressIfSameTrack && pack.kind === 'media' && !pack.payload.playing) return;
  if (this.current) {
    // 同一类状态更新（媒体播控后）就地替换，不再排一条
    if (pack.kind === 'media' && this.current.kind === 'media') return this.replace(pack);
    this.queue.push(pack);
    if (this.queue.length > this.maxQueue) this.queue.shift();
    this.log.debug('bus', '已排队（当前有消息）: ' + pack.title);
    return;
  }
  this.show(pack);
};

/** 点了“忽略”：同类消息在 muteMs 内不再打扰 */
Bus.prototype.mute = function (kind) {
  this.muted[kind] = Date.now() + this.muteMs;
};

Bus.prototype.isMuted = function (kind) {
  var until = this.muted[kind];
  if (!until) return false;
  if (Date.now() >= until) { delete this.muted[kind]; return false; }
  return true;
};

Bus.prototype.isDuplicate = function (pack) {
  var key = pack.kind + '|' + pack.title + '|' + (pack.rows[0] ? pack.rows[0].text : '') +
    (pack.payload && pack.payload.state ? '|' + pack.payload.state : '');
  var at = this.recent[key];
  var now = Date.now();
  if (at && now - at < 90000) return true;
  this.recent[key] = now;
  var keys = Object.keys(this.recent);
  if (keys.length > 120) {
    for (var i = 0; i < keys.length - 60; i++) delete this.recent[keys[i]];
  }
  return false;
};

Bus.prototype.greeting = function (force, tone) {
  var self = this;
  // 问候也必须走免打扰：以前直接 show() 绕过了 submit()，所以「开了免打扰还是弹」。
  if (!this.store.get('notify.enabled', true)) return;
  if (this.store.inDnd(new Date())) {
    this.log.info('bus', '免打扰时段，问候不推送');
    return;
  }
  this.knowledge.refreshAll(function () {
    var pack = self.composer.greeting(new Date(), { tone: tone });
    if (pack) self.show(pack);
  });
};

/** 应用内提醒（倒计时结束 / 闹钟 / 目标达成）：用户自己设的，不受免打扰拦截，
 *  但仍尊重通知总开关；当前有卡片时排队，不硬抢。 */
Bus.prototype.alert = function (ev) {
  if (!this.store.get('notify.enabled', true)) return;
  var pack = this.composer.fromEvent(ev);
  if (!pack) return;
  if (this.current) {
    this.queue.push(pack);
    if (this.queue.length > this.maxQueue) this.queue.shift();
    this.log.info('bus', '提醒排队: ' + pack.title);
    return;
  }
  this.show(pack);
};

/** 免打扰结束后把积压的一条放出来（由主进程在时段切换时调用） */
Bus.prototype.flushDnd = function () {
  if (!this.dndHold.length) return null;
  if (this.store.inDnd(new Date())) return null;
  if (this.current) return null;
  var backlog = this.dndHold;
  this.dndHold = [];
  this.log.info('bus', '免打扰结束，补发最新 1 条（积压 ' + backlog.length + ' 条）');
  return this.show(backlog[backlog.length - 1]);
};

/** opts.reason: action 用户点了按钮 / snooze 点了暂不处理 / auto 倒计时到点
 *  后两种把卡片收进临时脏区，再轮到队列里的下一条。 */
Bus.prototype.dismiss = function (id, action, opts) {
  var reason = (opts && opts.reason) || 'action';
  var cur = (this.current && this.current.id === id) ? this.current : null;
  if (cur) this.current = null;
  this.log.info('bus', '消息 ' + id + ' 处理结果: ' + action + (reason === 'action' ? '' : '（' + reason + '）'));
  if (cur && (reason === 'auto' || reason === 'snooze')) this.pileAdd(cur, reason);
  var next = this.queue.shift();
  if (next) return this.show(next);
  if (this.dndHold.length && !this.store.inDnd()) {
    var backlog = this.dndHold;
    this.dndHold = [];
    this.log.info('bus', '免打扰结束，补发最新 1 条（积压 ' + backlog.length + ' 条）');
    return this.show(backlog[backlog.length - 1]);
  }
};

Bus.prototype.currentId = function () {
  return this.current ? this.current.id : null;
};

Bus.prototype.currentPack = function () { return this.current; };

/** 替换当前卡片内容（播控后状态变了，不重新走一遍展开动画） */
Bus.prototype.replace = function (pack) {
  if (!pack || !this.current) return;
  pack.id = this.current.id;
  this.current = pack;
  this.out.show(pack);
};

/** 最近一条非问候消息：悬停菜单里作为“上一条通知”回显 */
Bus.prototype.lastNotification = function () {
  for (var i = this.history.length - 1; i >= 0; i--) {
    var p = this.history[i];
    if (p.kind === 'greet') continue;
    var first = (p.rows && p.rows[0]) ? p.rows[0].text : '';
    return { title: p.title, text: first, time: p.time, kind: p.kind };
  }
  return null;
};
Bus.prototype.bandLabel = function () { return this.composer.bandOf(new Date()).label; };
Bus.prototype.timeText = function () { return this.composer.timeText(new Date()); };

Bus.prototype.stats = function () {
  return { queued: this.queue.length, held: this.dndHold.length, showing: !!this.current, piled: this.pile.length };
};

module.exports = { Bus: Bus };
