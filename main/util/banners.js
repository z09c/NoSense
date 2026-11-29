'use strict';

/**
 * 工具层：系统通知横幅的开关（真正的"拦截"那一半）。
 *
 * 只读通知库能"看到"通知，但拦不住 Windows 自己弹出来的横幅；要接管，就得让系统不弹：
 *   - HKCU\...\Notifications\Settings 下的 NOC_GLOBAL_SETTING_TOASTS_ENABLED = 0（全局横幅开关）
 *   - 每个应用子键下的 ShowBanner = 0（逐应用"显示通知横幅"复选框，Win11 新版本只认这个）
 * 两个都写：老版本认全局值，新版本只认逐应用值。绝不碰 Enabled —— 那会把通知彻底掐掉，
 * 通知库不再留档，NoSense 也就没东西可读了。
 *
 * 写之前先把原值读出来存进缓存，退出或关掉接管时按原值还原（原来没有这个值就删掉）。
 * 脚本通过 -EncodedCommand（base64/UTF-16LE）传入，路径里有中文也不会乱码。
 */

var cp = require('child_process');
var path = require('path');

var PS = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe';

var ROOT = 'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings';

function run(script, cb) {
  var enc = Buffer.from(script, 'utf16le').toString('base64');
  cp.execFile(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
    { windowsHide: true, timeout: 10000, maxBuffer: 8 * 1024 * 1024 },
    function (err, stdout, stderr) {
      var text = String(stdout || '').trim();
      var data = null;
      if (text) {
        var from = text.indexOf('{');
        var to = text.lastIndexOf('}');
        if (from >= 0 && to > from) {
          try { data = JSON.parse(text.slice(from, to + 1)); } catch (e) { data = null; }
        }
      }
      if (err && !data) return cb(new Error((err.message || 'powershell 失败') + ' ' + String(stderr || '').slice(0, 160)));
      if (!data) return cb(new Error('输出无法解析'));
      cb(null, data);
    });
}

/** 关掉所有横幅，并把原值带回来（apps 里 'absent' 表示原来没有 ShowBanner）
 *  root 只给自测用，正式调用不传。 */
function apply(cb, root) {
  var script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$root = '" + (root || ROOT) + "'",
    '$out = @{ global = "absent"; apps = @{} }',
    '$p = Get-ItemProperty -LiteralPath $root -Name NOC_GLOBAL_SETTING_TOASTS_ENABLED',
    'if ($null -ne $p -and $null -ne $p.NOC_GLOBAL_SETTING_TOASTS_ENABLED) { $out.global = [string]([int]$p.NOC_GLOBAL_SETTING_TOASTS_ENABLED) }',
    'New-ItemProperty -LiteralPath $root -Name NOC_GLOBAL_SETTING_TOASTS_ENABLED -Value 0 -PropertyType DWord -Force | Out-Null',
    'foreach ($k in @(Get-ChildItem -LiteralPath $root)) {',
    '  $id = [string]$k.PSChildName',
    '  if ($id -eq "") { continue }',
    '  try {',
    '    $v = "absent"',
    '    $cur = Get-ItemProperty -LiteralPath $k.PSPath -Name ShowBanner',
    '    if ($null -ne $cur -and $null -ne $cur.ShowBanner) { $v = [string]([int]$cur.ShowBanner) }',
    '    $out.apps[$id] = $v',
    '    New-ItemProperty -LiteralPath $k.PSPath -Name ShowBanner -Value 0 -PropertyType DWord -Force | Out-Null',
    '  } catch { }',
    '}',
    '$out | ConvertTo-Json -Compress -Depth 5'
  ].join('\r\n');
  run(script, cb);
}

/** 按 apply 带回来的原值还原 */
function restoreScript(state, root) {
  var b64 = Buffer.from(JSON.stringify(state || {}), 'utf8').toString('base64');
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$root = '" + (root || ROOT) + "'",
    "$json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + b64 + "'))",
    '$st = $json | ConvertFrom-Json',
    'if ($null -ne $st.global) {',
    '  if ([string]$st.global -eq "absent") { Remove-ItemProperty -LiteralPath $root -Name NOC_GLOBAL_SETTING_TOASTS_ENABLED -Force }',
    '  else { New-ItemProperty -LiteralPath $root -Name NOC_GLOBAL_SETTING_TOASTS_ENABLED -Value ([int]$st.global) -PropertyType DWord -Force | Out-Null }',
    '}',
    'if ($null -ne $st.apps) {',
    '  foreach ($prop in $st.apps.PSObject.Properties) {',
    '    $kid = [string]$prop.Name',
    '    $kp = $root + "\\" + $kid',
    '    if (-not (Test-Path -LiteralPath $kp)) { continue }',
    '    $v = [string]$prop.Value',
    '    if ($v -eq "absent") { Remove-ItemProperty -LiteralPath $kp -Name ShowBanner -Force }',
    '    else { New-ItemProperty -LiteralPath $kp -Name ShowBanner -Value ([int]$v) -PropertyType DWord -Force | Out-Null }',
    '  }',
    '}',
    'Write-Output (ConvertTo-Json -Compress (@{ ok = $true }))'
  ].join('\r\n');
}

function restore(state, cb, root) {
  run(restoreScript(state, root), cb);
}

/** 退出时用：同步跑完再让进程走，别把"横幅还关着"的状态留给下一次开机 */
function restoreSync(state, root) {
  var enc = Buffer.from(restoreScript(state, root), 'utf16le').toString('base64');
  try {
    cp.spawnSync(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
      { windowsHide: true, timeout: 8000, maxBuffer: 4 * 1024 * 1024 });
    return true;
  } catch (e) { return false; }
}

module.exports = { apply: apply, restore: restore, restoreSync: restoreSync };
