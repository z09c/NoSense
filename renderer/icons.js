/* 图标层：HarmonyOS Symbol 可变字体（resources/fonts/HMSymbolVF.ttf）。
   码位取自官方图标库（developer.huawei.com/consumer/cn/design/harmonyos-symbol）
   的 HarmonyOS Symbol 字型，name -> codepoint 一一对应，字形随 font-weight 自适应。
   这里只做「名字 -> 字符」的映射，具体大小/颜色交给 CSS。 */
(function () {
  'use strict';

  var CODE = {
    /* 动作 */
    checkmark: 0xF0013,
    xmark: 0xF0056,
    undo: 0xF01F3,
    link: 0xF02A1,
    flame: 0xF00F3,
    cloudSun: 0xF0271,
    drop: 0xF0062,
    thermometer: 0xF02D9,
    /* 天气指标（码位取自 HarmonyOS Symbol 官方图标库） */
    wind: 0xF02EA,          // 风 wind
    windSpeed: 0xF0C6B,     // 风速 wind_speed
    humidity: 0xF0621,      // 湿度 humidity
    aqi: 0xF03F9,           // 空气质量 leaf（树叶）
    warning: 0xF0415,       // 预警 warning
    visibility: 0xF050A,    // 能见度 visibility（眼睛）
    pressure: 0xF02B6,      // 气压 pressure
    sunrise: 0xF02CB,       // 日出 sunrise
    cloud: 0xF0250,
    /* 日历 / 计时（码位取自 HarmonyOS Symbol 官方图标库） */
    calendar: 0xF03DA,      // 日历 calendar
    clock: 0xF03DD,         // 时钟 clock
    timer: 0xF0406,         // 计时 timer
    stopwatch: 0xF0401,     // 秒表 stopwatch
    alarm: 0xF03D2,         // 闹钟 alarm
    plus: 0xF0035,          // 加 plus
    minus: 0xF002C,         // 减 minus
    trash: 0xF0001,         // 删除 trash
    refresh: 0xF00C8,       // 重置 arrow_counterclockwise
    /* 播控 */
    prev: 0xF00A6,
    next: 0xF00A7,
    play: 0xF00B4,
    pause: 0xF0C79,
    /* 界面 */
    gear: 0xF0020,
    chevron: 0xF00DB,
    info: 0xF0296,
    moon: 0xF002E,
    brush: 0xF07DE,
    doc: 0xF00BC,
    reload: 0xF00C7,
    power: 0xF0036,
    more: 0xF0085
  };

  /** 图标名 -> 字符；未收录的名字返回空串（调用方据此退化为纯文字） */
  function glyph(name) {
    var cp = CODE[name];
    if (!cp) return '';
    try { return String.fromCodePoint(cp); } catch (e) { return ''; }
  }

  /** 建一个 <i class="sym">；名字不存在时返回 null，别留空占位 */
  function element(name, cls) {
    var ch = glyph(name);
    if (!ch) return null;
    var n = document.createElement('i');
    n.className = 'sym' + (cls ? ' ' + cls : '');
    n.setAttribute('aria-hidden', 'true');
    n.textContent = ch;
    return n;
  }

  window.NoSenseIcons = {
    code: CODE,
    glyph: glyph,
    element: element,
    has: function (name) { return !!CODE[name]; }
  };
})();
