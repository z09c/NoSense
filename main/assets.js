'use strict';

/**
 * 打包后 main 进程位于 app.asar 内，外部 powershell.exe 读不到 asar 里的 .ps1，
 * 因此启动时把资源脚本释放（并同步）到用户数据目录。
 * 字体 / 采集脚本已在打包配置里 asarUnpack，真实文件落在 app.asar.unpacked；
 * 这里两个位置都找，兼容开发模式、纯 asar 包和解包后的安装版。
 */

var fs = require('fs');
var path = require('path');

function ensureExtracted(app, targetDir) {
  var appPath = app.getAppPath();
  var candidates = [
    path.join(appPath, 'resources', 'ps'),
    path.join(appPath + '.unpacked', 'resources', 'ps')
  ];
  fs.mkdirSync(targetDir, { recursive: true });

  var srcDir = null;
  var names = null;
  for (var c = 0; c < candidates.length; c++) {
    try {
      var list = fs.readdirSync(candidates[c]).filter(function (n) { return /\.ps1$/.test(n); });
      if (list.length) { srcDir = candidates[c]; names = list; break; }
    } catch (e) { /* 换下一个候选位置 */ }
  }
  if (!srcDir) {
    return { dir: targetDir, error: '找不到内置脚本目录（已尝试 ' + candidates.join(', ') + '）' };
  }

  var copied = [];
  for (var i = 0; i < names.length; i++) {
    var name = names[i];
    var src = path.join(srcDir, name);
    var dst = path.join(targetDir, name);
    try {
      var data = fs.readFileSync(src);
      var needs = true;
      if (fs.existsSync(dst)) {
        try { needs = Buffer.compare(fs.readFileSync(dst), data) !== 0; } catch (e) { needs = true; }
      }
      if (needs) {
        fs.writeFileSync(dst, data);
        copied.push(name);
      }
    } catch (e) { /* keep existing copy */ }
  }
  return { dir: targetDir, copied: copied };
}

module.exports = { ensureExtracted: ensureExtracted };
