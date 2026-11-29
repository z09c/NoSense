'use strict';

/**
 * Data persistence layer: config.json + meta.json + cache/*.json + log/*.log
 * All writes are synchronous-but-batched; config save is debounced so the
 * settings UI can hammer it while typing.
 */

var fs = require('fs');
var path = require('path');
var fsx = require('../util/fsx');

var APP_INFO = {
  name: 'NoSense',
  productName: 'NoSense 无感助手',
  version: '1.2.0',
  author: 'NoSense',
  description: '桌面右侧竖条信息助手：按时段合成问候、名句、天气与热搜，可拦截通知中心。',
  license: 'GPL-3.0-or-later',
  licenseNote: '本程序是自由软件：在遵守 GNU GPL v3.0（或更高版本）条款的前提下可再分发和/或修改。',
  platform: 'Windows 10 1904+',
  homepage: ''
};

function defaults() {
  return {
    configVersion: 1,
    dnd: { enabled: true, start: '22:30', end: '07:30' },
    bar: {
      height: 128,
      width: 8,
      expandedWidth: 336,
      edgeGap: 6,
      edge: 'right',        // right | left | top | bottom：贴哪条边
      align: 'center',      // start | center | end：沿边的停靠位置
      offset: 0,            // 松手吸附后相对对齐点的偏移（px）
      /* 旧字段：仍读回、也继续写一份，回退版本时不至于找不到位置 */
      vAlign: 'center',     // top | center | bottom
      offsetX: 0,
      offsetY: 0,
      form: 'bar',          // bar 竖条 / ball 小球：收起时的形态
      ballSize: 44,         // 小球直径（32~72）
      draggable: true,      // 允许按住竖条直接拖走
      alwaysOnTop: true,
      expandMs: 320,
      collapseMs: 180,
      hoverWidth: 300,
      hoverHeight: 286,
      hoverMs: 140,
      maxHeight: 460,
      autoCollapseMs: 0
    },
    font: { family: 'HarmonyOS Sans SC', size: 14, titleSize: 15, lineHeight: 1.45, unit: 'px' },
    /* btnMode：按钮呈现方式 icon 纯图形 / text 纯文字 / both 图形+文字
       motion ：动画速率倍率（1 = 标准，>1 更快），所有过渡时长按它等比缩放
       theme  ：light 浅色 / dark 暗黑 / system 跟随系统
       opacity：毛玻璃背景不透明度（0~100，1% 粒度），背景色见 ui.bgColor
       bgColor：自定义主题背景色（HEX），空串表示跟随默认 */
    ui: { style: 'frost', accent: '#0A59F7', glow: 60, quality: 'auto', btnMode: 'both', motion: 1,
          theme: 'light', opacity: 50, bgColor: '', splash: true, splashMs: 600,
          /* 兼容渲染：显卡驱动异常时关掉硬件加速（需重启生效，启动前由 main/gpu.js 读取） */
          disableGpu: false },
    refresh: { quoteHours: 6, poemHours: 6, weatherMinutes: 30, hotMinutes: 30 },
    weather: {
      provider: 'auto',
      city: '北京',
      districtId: '101010100',
      lat: 39.9042,
      lon: 116.4074,
      xiaomiKey: '',
      qweatherKey: ''
    },
    sources: {
      quote: true,
      weather: true,
      hot: true,
      media: true,
      notifCenter: true,
      fileWatch: true,
      docOpen: true,
      usb: true,
      battery: true,
      uptime: true
    },
    /* SMTC 会话准入：部分设备会把资源管理器、安全软件的「漏洞查杀任务」
       之类注册成媒体会话，不过滤就会弹一堆与音乐无关的卡片。 */
    media: {
      mode: 'smart',      // smart 智能 | allow 仅白名单 | all 全部显示
      allowApps: '',      // 总是放行（应用名 / AUMID 片段，逗号或空格分隔）
      denyApps: '',       // 总是忽略
      denyTitles: '',     // 标题里出现这些词就忽略
      strict: true        // 要求具备播控/时长/艺人等真实媒体特征
    },
    /* 打开文档 / 程序时的提示（按进程命令行 + 可见窗口判断） */
    docOpen: {
      exts: 'txt,exe,doc,docx,docm,dot,dotx,dotm,rtf,wps,ppt,pptx,pptm,pot,potx,potm,pps,ppsx,ppsm,xls,xlsx,xlsm,xlsb,xlt,xltx,xltm,csv',
      pollMs: 8000,
      quietMs: 45000,
      includeSystemExe: false
    },
    notify: {
      /* 总开关：关掉后系统事件（文件、媒体、通知中心…）一律不弹卡片；
         自己设的倒计时/闹钟仍会提醒。 */
      enabled: true,
      greetAtStartup: true,
      weatherInGreet: true,
      showHotCount: 5,
      hoverSettings: true,
      volumeHint: false,
      /* 通知自动收回：倒计时到了就滑回竖条，并累积进"临时脏区"。
         卡片上的"暂不处理"按钮显示同一个倒计时，点它等于立刻收回。 */
      snoozeSec: 30,
      /* 临时脏区最多留几条，超出的挤掉最旧的 */
      pileMax: 6,
      singlePile: false    // true = 一次只留一条（后到的覆盖先到的）
    },
    /* 问候：贴心之语（温馨人性化）/ 荒诞之言（荒谬搞怪猎奇）。
       一行一条；支持 {time} {date} {week} {band} 变量与 {工作日?A|B} 条件。
       perHour = 1 小时几次，一位小数（0.1 ~ 24，0 表示不按频率推送）。 */
    greet: {
      enabled: true,
      perHour: 2,
      tones: { warm: true, absurd: true },
      warm: [
        '现在是 {time}，先喝口水，再继续手里的活。',
        '{band}好。今天也慢慢来，不差这一会儿。',
        '窗外的光换了个角度，你也该起来走两步了。',
        '手边的事做不完也没关系，先把自己照顾好。',
        '如果有点累，就把肩膀放下来，慢慢呼吸三次。',
        '记得吃饭。饭不会自己走到你面前，但我可以提醒你。',
        '你已经做得够多了，剩下的交给时间。',
        '今天不必事事完美，能往前一点就很好。',
        '把屏幕调暗一格吧，眼睛会谢谢你。',
        '此刻你不需要向谁证明什么，休息也是正经事。',
        '{week}了，愿今天有一件小事让你觉得值得。',
        '天气在变，记得给自己添一件衣服。',
        '把腰挺直一点，深呼吸，然后继续。',
        '不用急，重要的东西不会因为你慢一拍就跑掉。',
        '这条消息没什么要紧事，只是想说：今天辛苦了。'
      ],
      absurd: [
        '今天是{week}，{工作日?要上班了，我已力竭|周末了，居然还要加班，那很坏了}',
        '刚刚有朵云在窗外看了你三秒，然后走了，没留联系方式。',
        '你的椅子正在悄悄记录你的坐姿，它说它有点担心。',
        '温馨提示：你刚呼出的二氧化碳，正被一株绿萝缓慢吸收，它很满意。',
        '检测到你已连续思考四分钟，系统建议把这件事交给明天的你。',
        '如果此刻有人敲门，请先确认他不是来催进度的。',
        '月亮今天正常营业，但它说今晚不想加班。',
        '你的键盘缝里有一粒看不见的灰，它见证了你三次改稿。',
        '有一只蚂蚁正在桌角规划更短的路线，比你规划得还清楚。',
        '今天的空气含氧量约百分之二十一，足够支撑你继续假装很忙。',
        '据不可靠统计，你今天已经假装听懂了很多次。数据来源：你的点头。',
        '窗外那只鸟叫了三声，翻译过来是：别改了，交吧。',
        '你的水杯已经空了很久，它开始怀疑自己是不是只是个摆件。',
        '宇宙正在膨胀，而你的待办清单也是。这不怪你。',
        '现在是 {time}，{工作日?距离下班还有一段人类无法描述的漫长|周末的每一分钟都属于你，除了刚才那一分钟}',
        '如果今天不太顺利，请记住：恐龙统治地球一亿六千万年，也没学会用鼠标。',
        '{band}好。据本机观测，你今天的体温、血压与叹气频率都很有个性。'
      ]
    },
    /* 通知中心接管：
       mode     all = 全部应用都转成应用内通知（含 QQ 等第三方）；keyword = 只抓关键词
       takeOver true = 关掉 Windows 自己的横幅，由 NoSense 统一弹出（退出时按原值还原）
       pollMs   轮询通知库的间隔；只在 db 有变化时才真正复制与读取 */
    notifCenter: { mode: 'all', apps: '', deny: '', takeOver: true, pollMs: 1200 },
    hot: { provider: 'auto' },
    system: { uptimeReportHours: 6, shadowSeed: true },
    /* 各时段的"叮嘱"（问候正文改用 greet.warm / greet.absurd，这里只留暖场小句） */
    templates: {
      morning: {
        care: ['愿你今天顺顺利利。', '早餐吃过了吗？', '今天也请慢慢来。']
      },
      noon: {
        care: ['记得吃饭，顺便歇一会儿。', '午休十分钟，下午更清醒。']
      },
      afternoon: {
        care: ['再来一杯水，效率更高。', '坐久了起来活动两下。']
      },
      evening: {
        care: ['今天也辛苦了。', '剩下的事明天再想。']
      },
      night: {
        care: ['早点休息，明天见。', '别熬太久，眼睛会累。']
      },
      fallback: { care: [] }
    }
  };
}

function Store(rootDir) {
  this.root = rootDir;
  this.configFile = path.join(rootDir, 'config.json');
  this.metaFile = path.join(rootDir, 'meta.json');
  this.cacheDir = path.join(rootDir, 'cache');
  this.config = fsx.clone(defaults());
  this.meta = null;
  this._saveTimer = null;
  this._listeners = [];
}

Store.prototype.init = function (appVersion) {
  fsx.ensureDir(this.root);
  fsx.ensureDir(this.cacheDir);
  var disk = fsx.readJsonSafe(this.configFile, null);
  /* 旧版本只有 vAlign（top/center/bottom），新版换成 align（start/center/end）。
     读盘时补一次，老用户的停靠位置不会突然跑到中间。 */
  if (disk && disk.bar && disk.bar.align === undefined && disk.bar.vAlign) {
    disk.bar.align = disk.bar.vAlign === 'top' ? 'start'
      : disk.bar.vAlign === 'bottom' ? 'end' : 'center';
  }
  if (disk && typeof disk === 'object') this.config = this._merge(defaults(), disk);
  this.meta = fsx.readJsonSafe(this.metaFile, null) || {};
  var today = fsx.stamp(new Date());
  if (!this.meta.firstInstallDate) {
    this.meta.firstInstallDate = today;
    this.meta.daysUsed = 1;
  }
  if (this.meta.lastRunDate !== today) {
    this.meta.daysUsed = (this.meta.daysUsed || 0) + 1;
    this.meta.lastRunDate = today;
  }
  this.meta.launches = (this.meta.launches || 0) + 1;
  this.meta.app = APP_INFO;
  this.meta.app.version = appVersion || APP_INFO.version;
  this.meta.lastSeenVersion = appVersion || APP_INFO.version;
  fsx.writeJsonAtomic(this.metaFile, this.meta);
  if (!disk) this.save();
  return this;
};

Store.prototype._merge = function (base, patch) {
  var out = fsx.clone(base);
  for (var key in patch) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    var value = patch[key];
    if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object') {
      out[key] = this._merge(out[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
};

Store.prototype.get = function (dotted, fallback) {
  return fsx.getPath(this.config, dotted, fallback);
};

Store.prototype.set = function (dotted, value) {
  fsx.setPath(this.config, dotted, value);
  this.saveSoon();
  this._emit(dotted, value);
  return value;
};

Store.prototype.all = function () { return this.config; };
Store.prototype.appInfo = function () { return this.meta && this.meta.app ? this.meta.app : APP_INFO; };

Store.prototype.save = function () {
  try { fsx.writeJsonAtomic(this.configFile, this.config); } catch (e) { /* surfaced by logger */ }
  return this;
};

Store.prototype.saveSoon = function () {
  var self = this;
  if (this._saveTimer) clearTimeout(this._saveTimer);
  this._saveTimer = setTimeout(function () {
    self._saveTimer = null;
    self.save();
  }, 220);
};

Store.prototype.flush = function () {
  if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
  this.save();
  fsx.writeJsonAtomic(this.metaFile, this.meta);
};

Store.prototype.onChange = function (fn) { this._listeners.push(fn); };
Store.prototype._emit = function (key, value) {
  for (var i = 0; i < this._listeners.length; i++) this._listeners[i](key, value);
};

/** 免打扰判定：支持跨零点时段（22:30 -> 07:30）。 */
Store.prototype.inDnd = function (date) {
  var d = date || new Date();
  if (!this.get('dnd.enabled', true)) return false;
  var start = fsx.toMinutes(this.get('dnd.start'));
  var end = fsx.toMinutes(this.get('dnd.end'));
  if (start === null || end === null) return false;
  var now = d.getHours() * 60 + d.getMinutes();
  if (start === end) return false;
  if (start < end) return now >= start && now < end;
  return now >= start || now < end;
};

Store.prototype.cacheWrite = function (name, value) {
  var file = path.join(this.cacheDir, name + '.json');
  try {
    fsx.writeJsonAtomic(file, { at: Date.now(), value: value });
    return true;
  } catch (e) { return false; }
};

Store.prototype.cacheRead = function (name, maxAgeMs) {
  var file = path.join(this.cacheDir, name + '.json');
  var raw = fsx.readJsonSafe(file, null);
  if (!raw || typeof raw !== 'object') return null;
  if (maxAgeMs && Date.now() - raw.at > maxAgeMs) return null;
  return raw.value;
};

Store.prototype.dirs = function () {
  return { root: this.root, cache: this.cacheDir, log: path.join(this.root, 'log') };
};

module.exports = { Store: Store, APP_INFO: APP_INFO, defaults: defaults };
