# NoSense 常驻采集进程
# 这台机器上 powershell.exe 冷启动一次约吃掉 6s CPU（实测），每轮 spawn 等于常年占满一个核心，
# 所以 SMTC / USB / 通知库 三类采集合并进这一个进程：stdin 收命令行，stdout 回 JSON 行。
#
# 协议   请求 {"id":1,"cmd":"smtc|docs|action|volume|usb|wpn|clip|rbrestore|rbremove|appmeta","args":{...}}
#         响应 {"id":1,"ok":true,"data":{...}} 或 {"id":1,"ok":false,"error":"..."}
# WinRT 实测要点（Win10 19045 + PowerShell 5.1）：
#   会话对象没有 PlaybackSession 属性（恒 null）；状态用 GetPlaybackInfo().PlaybackStatus，
#   进度用 GetTimelineProperties()，可用性用 .Controls，控制用 Try*Async，应用名用 SourceAppUserModelId。
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

# stdin 必须按 UTF-8 读：中文 Windows 的 Console 输入默认是 936，node 写进来的 UTF-8
# 会被当成 GBK 解，中文文件名 / AUMID 直接变乱码（撤销、查应用信息都会因此失效）。
try {
  $script:in = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), (New-Object System.Text.UTF8Encoding($false)))
} catch {
  $script:in = $null
}

Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
[void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime]

# ---- 系统主音量 ----------------------------------------------------------
# SMTC 会话本身不提供音量接口（只有播控/定位），所以音量走 CoreAudio 的
# IAudioEndpointVolume。第一次用到时才编译 COM 互操作类型；编译或设备不可用
# 时只让音量功能降级，绝不拖垮 smtc/usb/wpn 这些原有采集。
$script:volTried = $false

function Ensure-VolumeType {
  if ('NSNoSense.Vol' -as [type]) { return $true }
  if ($script:volTried) { return $false }
  $script:volTried = $true
  try {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace NSNoSense {
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
    [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
    [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr client);
    [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr client);
  }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, out IntPtr iface);
    [PreserveSig] int OpenPropertyStore(int access, out IntPtr properties);
    [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
    [PreserveSig] int GetState(out int state);
  }
  [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioEndpointVolume {
    [PreserveSig] int RegisterControlChangeNotify(IntPtr notify);
    [PreserveSig] int UnregisterControlChangeNotify(IntPtr notify);
    [PreserveSig] int GetChannelCount(out int count);
    [PreserveSig] int SetMasterVolumeLevel(float db, ref Guid context);
    [PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid context);
    [PreserveSig] int GetMasterVolumeLevel(out float db);
    [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
    [PreserveSig] int SetChannelVolumeLevel(int channel, float db, ref Guid context);
    [PreserveSig] int SetChannelVolumeLevelScalar(int channel, float level, ref Guid context);
    [PreserveSig] int GetChannelVolumeLevel(int channel, out float db);
    [PreserveSig] int GetChannelVolumeLevelScalar(int channel, out float level);
    [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);
    [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    [PreserveSig] int GetVolumeStepInfo(out int step, out int stepCount);
    [PreserveSig] int VolumeStepUp(ref Guid context);
    [PreserveSig] int VolumeStepDown(ref Guid context);
    [PreserveSig] int QueryHardwareSupport(out int mask);
    [PreserveSig] int GetVolumeRange(out float minDb, out float maxDb, out float incrementDb);
  }

  public static class Vol {
    private static IAudioEndpointVolume endpoint;
    private static IAudioEndpointVolume Ep() {
      if (endpoint != null) return endpoint;
      try {
        object en = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")));
        IMMDeviceEnumerator mgr = (IMMDeviceEnumerator)en;
        IMMDevice dev;
        int hr = mgr.GetDefaultAudioEndpoint(0, 0, out dev);   // eRender / eConsole
        if (hr != 0) throw new Exception("GetDefaultAudioEndpoint hr=" + hr);
        Guid iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
        IntPtr unk = Marshal.GetIUnknownForObject(dev);
        IntPtr p;
        int qhr = Marshal.QueryInterface(unk, ref iid, out p);
        if (qhr != 0) {
          hr = dev.Activate(ref iid, 1, IntPtr.Zero, out p);    // CLSCTX_INPROC_SERVER
          if (hr != 0) throw new Exception("Activate hr=" + hr + " directQI=" + qhr);
        }
        object o = Marshal.GetObjectForIUnknown(p);
        Marshal.Release(p);
        endpoint = (IAudioEndpointVolume)o;
        return endpoint;
      } catch (Exception ex) {
        throw new Exception("volume-init " + ex.GetType().Name + ": " + ex.Message + " | " + ex.StackTrace, ex);
      }
    }
    public static float GetLevel() {
      float v; int hr = Ep().GetMasterVolumeLevelScalar(out v);
      if (hr != 0) Marshal.ThrowExceptionForHR(hr);
      return v;
    }
    public static void SetLevel(float v) {
      Guid g = Guid.Empty; int hr = Ep().SetMasterVolumeLevelScalar(v, ref g);
      if (hr != 0) Marshal.ThrowExceptionForHR(hr);
    }
    public static bool GetMute() {
      bool m; int hr = Ep().GetMute(out m);
      if (hr != 0) Marshal.ThrowExceptionForHR(hr);
      return m;
    }
    public static void SetMute(bool m) {
      Guid g = Guid.Empty; int hr = Ep().SetMute(m, ref g);
      if (hr != 0) Marshal.ThrowExceptionForHR(hr);
    }
  }
}
'@ -Language CSharp
    return $true
  } catch { return $false }
}

function Get-Volume {
  $out = [ordered]@{ level = 100; muted = $false; available = $false }
  try {
    if (-not (Ensure-VolumeType)) { $out.error = '音量接口不可用'; return $out }
    $out.level = [int][Math]::Round([NSNoSense.Vol]::GetLevel() * 100)
    $out.muted = [bool][NSNoSense.Vol]::GetMute()
    $out.available = $true
  } catch {
    $out.error = $_.Exception.Message
    if ($_.Exception.InnerException) { $out.detail = $_.Exception.InnerException.ToString() }
  }
  return $out
}

function Set-Volume($opts) {
  $out = [ordered]@{ done = $false; error = '' }
  if ($null -eq $opts) { $opts = @{} }
  try {
    if (-not (Ensure-VolumeType)) { throw '音量接口不可用' }
    if ($null -ne $opts.Mute) { [NSNoSense.Vol]::SetMute([bool]$opts.Mute) }
    if ($null -ne $opts.Level) {
      $v = [double]$opts.Level
      if ($v -lt 0) { $v = 0 }; if ($v -gt 100) { $v = 100 }
      [NSNoSense.Vol]::SetLevel([float]($v / 100.0))
    }
    if ($null -ne $opts.Delta) {
      $cur = [NSNoSense.Vol]::GetLevel() * 100.0 + [double]$opts.Delta
      if ($cur -lt 0) { $cur = 0 }; if ($cur -gt 100) { $cur = 100 }
      [NSNoSense.Vol]::SetLevel([float]($cur / 100.0))
    }
    $out.done = $true
    $out.volume = Get-Volume
  } catch { $out.error = $_.Exception.Message }
  return $out
}

$script:asTaskOp = @([System.WindowsRuntimeSystemExtensions].GetMethods() |
  Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and
                 $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
$script:mgrType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]
$script:propsType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties]
$script:mgr = $null

# 采集侧硬过滤：部分设备会把资源管理器、安全软件的「漏洞查杀任务」等注册成
# SMTC 会话，带着 Playing 状态混进来。这里先挡掉明确不是播放器的来源；
# 完整的、可配置的准入规则在主进程 mediaSmtc.js 里（两边是同一套思路）。
$script:DenyAppWords = @(
  'explorer', 'applicationframehost', 'shellexperiencehost', 'startmenuexperiencehost',
  'searchhost', 'searchapp', 'searchui', 'systemsettings', 'textinputhost', 'runtimebroker',
  'sihost', 'taskhostw', 'lockapp', 'audiodg', 'nonsense', 'cortana',
  'defender', 'antimalware', 'msmpeng', 'securityhealth', 'windowsupdate',
  'msiexec', 'trustedinstaller', 'tiworker', 'wuauclt', 'usoclient',
  '360safe', '360sd', '360tray', 'zhudongfangyu', 'qhsafe', 'qqpcmgr',
  'huorong', 'hipsdaemon', '资源管理器', '安全卫士', '电脑管家', '安全中心'
)
$script:DenyTitleWords = @(
  '漏洞', '查杀', '扫描', '杀毒', '体检', '清理', '补丁', '修复',
  '升级', '安装', '下载', '更新', '备份', '已完成', '进度', '任务',
  '正在检查', '正在安装', '正在下载', '正在扫描', '正在升级', '剩余',
  'antivirus', 'scanning', 'updating', 'installing', 'downloading', 'windows update'
)

function Test-SessionSane($r) {
  if ($null -eq $r) { return $false }
  $hay = ("$($r.app) $($r.id)").ToLowerInvariant()
  foreach ($w in $script:DenyAppWords) { if ($hay.Contains($w)) { return $false } }
  $title = "$($r.title)".ToLowerInvariant()
  foreach ($w in $script:DenyTitleWords) { if ($title.Contains($w)) { return $false } }
  # 空标题且没在播放的僵尸会话从来不参与通知判定
  if ($r.title -eq '' -and -not $r.playing) { return $false }
  return $true
}

function Await($op, $resultType, $waitMs = 4000) {
  if ($null -eq $op) { return $null }
  # 单个 WinRT 调用卡住不该把整个采集进程堵死：SMTC 属性读取只等 2.5s，
  # 管理器自身最多 6s，其它命令（usb/wpn/clip/回收站）才不会被连坐。
  try {
    $task = $script:asTaskOp.MakeGenericMethod($resultType).Invoke($null, [object[]]@($op))
    if (-not $task.Wait($waitMs)) { return $null }
    if ($task.IsFaulted -or $task.IsCanceled) { return $null }
    return $task.Result
  } catch { return $null }
}

function Ms($ts) {
  if ($null -eq $ts) { return $null }
  try { return [int64][Math]::Round($ts.TotalMilliseconds) } catch { return $null }
}

function Write-Line($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 8))
  [Console]::Out.Flush()
}

function Get-Mgr {
  # RequestAsync 每轮都做一次 WinRT 异步等价比白等，管理器可以长期复用
  if ($null -eq $script:mgr) {
    $script:mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) $script:mgrType 6000
  }
  return $script:mgr
}

function Read-Session($s) {
  if ($null -eq $s) { return $null }
  try {
    $props = Await ($s.TryGetMediaPropertiesAsync()) $script:propsType 2500
    $info = $s.GetPlaybackInfo()
    if ($null -eq $info) { return $null }
    $timeline = $s.GetTimelineProperties()
    $controls = $info.Controls
    $state = "$($info.PlaybackStatus)"
    $appId = "$($s.SourceAppUserModelId)"
    $app = ''
    try { $app = "$($s.SourceApplicationDisplayInfo.DisplayName)" } catch { }
    if ($app -eq '') { $app = (($appId -split '\.')[0]) }
    # 定位能力：只有 Controls.IsPlaybackPositionEnabled 为真时 TryChangePlaybackPositionAsync 才有效
    $canSeek = $false
    try { $canSeek = [bool]$controls.IsPlaybackPositionEnabled } catch { }
    return [ordered]@{
      id = $appId; app = $app
      title = if ($props) { "$($props.Title)" } else { '' }
      artist = if ($props) { "$($props.Artist)" } else { '' }
      album = if ($props) { "$($props.AlbumTitle)" } else { '' }
      state = $state
      playing = ($state -eq 'Playing'); paused = ($state -eq 'Paused'); stopped = ($state -eq 'Stopped')
      duration = Ms $timeline.EndTime
      position = Ms $timeline.Position
      canPlayPause = [bool]$controls.IsPlayPauseToggleEnabled
      canNext = [bool]$controls.IsNextEnabled
      canPrevious = [bool]$controls.IsPreviousEnabled
      canStop = [bool]$controls.IsStopEnabled
      canSeek = $canSeek
      updatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
  } catch { return $null }
}

function Get-Foreground {
  # 没有 SMTC 会话时的退路：只给「正在播放」快照留一条线索，绝不假装成一首歌。
  # 以前任意窗口（资源管理器、设置、终端）切换都会推一条媒体通知，太吵。
  $empty = [ordered]@{ source = ''; sessions = @() }
  try {
    if (-not ('NSNoSense.FG' -as [type])) {
      Add-Type -Namespace NSNoSense -Name FG -MemberDefinition @'
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, System.Text.StringBuilder s, int n);
'@
    }
    $hwnd = [NSNoSense.FG]::GetForegroundWindow()
    $winPid = 0
    $null = [NSNoSense.FG]::GetWindowThreadProcessId($hwnd, [ref]$winPid)
    $sb = New-Object System.Text.StringBuilder 512
    $null = [NSNoSense.FG]::GetWindowTextW($hwnd, $sb, $sb.Capacity)
    $proc = Get-Process -Id $winPid -ErrorAction SilentlyContinue
    if ($null -eq $proc) { return $empty }
    $procName = "$($proc.ProcessName)".ToLowerInvariant()
    $skip = @('explorer', 'applicationframehost', 'shellexperiencehost', 'searchapp', 'searchui',
              'nonsense', 'cmd', 'powershell', 'pwsh', 'windowsterminal', 'notepad', 'devenv',
              'code', 'taskmgr', 'regedit', 'mmc', 'calculator', 'winword', 'excel', 'powerpnt')
    if ($skip -contains $procName) { return $empty }
    $titleText = $sb.ToString().Trim()
    if ($titleText.Length -lt 4) { return $empty }
    $looksLikeTrack = ($titleText -match ' - ') -or
      ($titleText -match '(?i)(youtube|spotify|soundcloud|网易云|qq音乐|哔哩哔哩|bilibili|酷狗|酷我|播放中)')
    if (-not $looksLikeTrack) { return $empty }
    return [ordered]@{ source = 'foreground'; sessions = @([ordered]@{
      id = 'fg:' + $proc.ProcessName; app = $proc.ProcessName; title = $titleText
      artist = ''; album = ''; state = 'Unknown'; playing = $false; paused = $false; stopped = $false
      duration = $null; position = $null
      canPlayPause = $false; canNext = $false; canPrevious = $false; canStop = $false
      canSeek = $false; updatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }) }
  } catch { return $empty }
}

function Get-Smtc($opts) {
  # raw=1：设置里选了「全部显示」，采集侧不再做任何过滤
  $raw = $false
  if ($null -ne $opts -and $opts.raw) { $raw = $true }
  $data = [ordered]@{ source = ''; sessions = @(); filtered = 0 }
  try {
    $mgr = Get-Mgr
    if ($null -eq $mgr) { $data.error = 'SMTC 管理器不可用'; return $data }
    $data.source = 'smtc'
    foreach ($s in @($mgr.GetSessions())) {
      $r = Read-Session $s
      if ($null -eq $r) { continue }
      if (-not $raw -and -not (Test-SessionSane $r)) { $data.filtered += 1; continue }
      $data.sessions += $r
      if (@($data.sessions).Count -ge 8) { break }
    }
    if (@($data.sessions).Count -eq 0) {
      $fb = Get-Foreground
      if ($fb.source -eq 'foreground') { $fb.filtered = $data.filtered; return $fb }
    }
  } catch {
    $script:mgr = $null       # 管理器可能已失效，下轮重新 RequestAsync
    $data.error = $_.Exception.Message
  }
  return $data
}

function Invoke-Action($action, $opts) {
  if ($null -eq $opts) { $opts = @{} }

  # 音量/静音不属于 SMTC 会话能力，直接调系统输出设备
  if ($action -eq 'volume' -or $action -eq 'mute' -or $action -eq 'toggleMute' -or $action -eq 'volumeDelta') {
    if ($action -eq 'toggleMute') {
      $v = Get-Volume
      return (Set-Volume @{ Mute = (-not $v.muted) })
    }
    if ($action -eq 'volume') { return (Set-Volume @{ Level = $opts.level }) }
    if ($action -eq 'mute') { return (Set-Volume @{ Mute = $opts.muted }) }
    if ($action -eq 'volumeDelta') { return (Set-Volume @{ Delta = $opts.delta }) }
  }

  $method = switch ($action) {
    'next'   { 'TrySkipNextAsync' }
    'prev'   { 'TrySkipPreviousAsync' }
    'toggle' { 'TryTogglePlayPauseAsync' }
    'play'   { 'TryPlayAsync' }
    'pause'  { 'TryPauseAsync' }
    'stop'   { 'TryStopAsync' }
    default  { '' }
  }
  if ($method -eq '' -and $action -ne 'seek') {
    return @{ done = $false; error = ('未知指令 ' + $action) }
  }
  try {
    $mgr = Get-Mgr
    if ($null -eq $mgr) { return @{ done = $false; error = 'SMTC 不可用' } }
    $all = @($mgr.GetSessions())
    # 播控别落到 explorer / 系统任务那种伪会话上：按 AUMID 做一次轻量粗筛
    $doFilter = $true
    if ($null -ne $opts -and $opts.filter -eq $false) { $doFilter = $false }
    $candidates = @()
    foreach ($s in $all) {
      if ($doFilter -and -not (Test-SessionSane ([pscustomobject]@{
        app = ''; id = "$($s.SourceAppUserModelId)"; title = ''; playing = $true
      }))) { continue }
      $candidates += $s
    }
    $target = $null
    foreach ($s in $candidates) {
      $st = "$($s.GetPlaybackInfo().PlaybackStatus)"
      if ($st -eq 'Playing') { $target = $s; break }
    }
    if ($null -eq $target -and $candidates.Count -gt 0) { $target = $candidates[0] }
    if ($null -eq $target) { return @{ done = $false; error = '没有合法的可播控应用' } }
    if ($action -eq 'seek') {
      $ms = [double]$opts.position
      if ($ms -lt 0) { $ms = 0 }
      # WinRT 的 TryChangePlaybackPositionAsync 参数是 TimeSpan.Ticks（100ns），不是毫秒
      $ticks = [int64][Math]::Round($ms * 10000.0)
      $ok = [bool](Await ($target.TryChangePlaybackPositionAsync($ticks)) ([bool]))
      $errMsg = ''
      if (-not $ok) { $errMsg = '播放器拒绝定位' }
      return @{ done = $ok; seekTo = [int64]$ms; error = $errMsg }
    }
    return @{ done = [bool](Await ($target.$method()) ([bool])) }
  } catch { $script:mgr = $null; return @{ done = $false; error = $_.Exception.Message } }
}

function Get-Usb {
  $out = [ordered]@{ usb = @(); drives = @() }
  try {
    # 可移动盘用 .NET 枚举，比 WMI 便宜得多
    foreach ($d in [System.IO.DriveInfo]::GetDrives()) {
      if ($d.DriveType -eq 'Removable') {
        $out.drives += [ordered]@{ id = 'vol:' + $d.Name; name = ($d.Name + ' ' + $d.VolumeLabel); free = $d.TotalFreeSpace; size = $d.TotalSize }
      }
    }
    foreach ($u in @(Get-CimInstance -ClassName Win32_DiskDrive -Filter "InterfaceType='USB'" -ErrorAction SilentlyContinue)) {
      $out.usb += [ordered]@{ id = 'disk:' + $u.DeviceID; name = $u.Caption; size = $u.Size }
    }
  } catch { $out.error = $_.Exception.Message }
  return $out
}

# ---- 打开的文档 / 启动的程序 ---------------------------------------------
# 依据「进程命令行 + 是否有可见窗口」：命令行里带目标扩展名且真实存在的路径
# = 打开了文档；有可见窗口的进程自身路径 = 启动了一个程序。
# 主进程按 pid+路径做差集，只在「新出现」时提示；首轮采样仅作基线。
$script:docPathRe = [regex]'(?i)(?:"([^"]+\.[A-Za-z0-9]{1,10})"|([A-Za-z]:[\\/][^\s"<>|]+\.[A-Za-z0-9]{1,10}|\\\\[^\s"<>|]+\.[A-Za-z0-9]{1,10}))'

# 上一轮的「窗口指纹」与结果。Get-CimInstance Win32_Process 一次要 400~500ms，
# 而 Get-Process 只要 ~90ms：窗口集合没变（没有新进程、没有换前台标题）时
# 直接复用上一轮结果，别每 8 秒白烧半秒 CPU。
$script:docSig = ''
$script:docCache = $null

function Get-OpenDocs($opts) {
  $out = [ordered]@{ items = @(); error = '' }
  try {
    $rawExts = "$($opts.exts)"
    if ($rawExts.Trim() -eq '') { $rawExts = 'txt,exe,doc,docx,ppt,pptx,xls,xlsx' }
    $exts = @{}
    foreach ($e in @($rawExts -split '[,;、\s]+')) {
      $x = $e.Trim().TrimStart('.').ToLowerInvariant()
      if ($x -match '^[a-z0-9]{1,10}$') { $exts[$x] = $true }
    }
    if ($exts.Count -eq 0) { return $out }

    $includeSystem = $false
    if ($null -ne $opts -and $opts.includeSystemExe) { $includeSystem = $true }
    $winRoot = "$env:windir".ToLowerInvariant()

    # 有窗口的进程才算「启动了一个程序」，否则后台服务/更新器会刷屏
    $winPids = @{}
    $sb = New-Object System.Text.StringBuilder
    foreach ($g in @(Get-Process -ErrorAction SilentlyContinue)) {
      if ($g.MainWindowHandle -ne 0) {
        $winPids[[int]$g.Id] = $true
        [void]$sb.Append([int]$g.Id).Append(':').Append($g.MainWindowHandle).Append(':').Append("$($g.MainWindowTitle)").Append(';')
      }
    }
    # 指纹里带上扩展名配置：改设置后必须重新扫
    $sig = "$($opts.exts)|" + $sb.ToString()
    if ($script:docSig -eq $sig -and $null -ne $script:docCache) {
      return $script:docCache      # 窗口没变化：跳过 400ms+ 的 WMI 查询
    }

    $seen = @{}
    foreach ($p in @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)) {
      $procId = [int]$p.ProcessId
      $cmd = "$($p.CommandLine)"
      $self = "$($p.ExecutablePath)".Trim('"')
      $selfLow = $self.ToLowerInvariant()
      $procName = "$($p.Name)"

      if ($winPids.ContainsKey($procId) -and $self -ne '' -and $exts.ContainsKey('exe')) {
        $skipSystem = (-not $includeSystem) -and $selfLow.StartsWith($winRoot)
        if (-not $skipSystem -and (Test-Path -LiteralPath $self -PathType Leaf)) {
          $k = 'a|' + $procId + '|' + $selfLow
          if (-not $seen.ContainsKey($k)) {
            $seen[$k] = $true
            $out.items += [ordered]@{
              path = $self; name = [IO.Path]::GetFileName($self); ext = 'exe'; kind = 'app'
              pid = $procId; proc = $procName; dir = [IO.Path]::GetDirectoryName($self)
            }
          }
        }
      }

      if ($cmd -eq '') { continue }
      foreach ($m in $script:docPathRe.Matches($cmd)) {
        $cand = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
        if ($cand -eq '') { continue }
        $cand = $cand.Trim()
        $dot = $cand.LastIndexOf('.')
        if ($dot -lt 0) { continue }
        $ext = $cand.Substring($dot + 1).ToLowerInvariant()
        # 命令行里的 exe 多半是宿主程序或参数，程序本体上面已单独处理
        if ($ext -eq 'exe' -or -not $exts.ContainsKey($ext)) { continue }
        if ($self -ne '' -and $cand.ToLowerInvariant() -eq $selfLow) { continue }
        if (-not (Test-Path -LiteralPath $cand -PathType Leaf)) { continue }
        $low = $cand.ToLowerInvariant()
        $k = 'd|' + $procId + '|' + $low
        if ($seen.ContainsKey($k)) { continue }
        $seen[$k] = $true
        $out.items += [ordered]@{
          path = $cand; name = [IO.Path]::GetFileName($cand); ext = $ext; kind = 'doc'
          pid = $procId; proc = $procName; dir = [IO.Path]::GetDirectoryName($cand)
        }
        if ($out.items.Count -ge 60) { break }
      }
      if ($out.items.Count -ge 60) { break }
    }
    # 只有顺利扫完才缓存：出错时留空，下一轮重扫
    $script:docSig = $sig
    $script:docCache = $out
  } catch { $out.error = $_.Exception.Message }
  return $out
}

# ---- 通知来源应用：桌面应用自己会在 HKCU\Software\Classes\AppUserModelId\<AUMID> 下注册
#      显示名与图标路径（ToastNotificationManagerCompat 那套）；UWP 包一般没有，交给前端查表兜底。
function Get-AppMeta($opts) {
  $out = @()
  foreach ($id in @($opts.ids)) {
    $id = [string]$id
    if ($id -eq '') { continue }
    $name = ''; $icon = ''
    try {
      $p = 'HKCU:\Software\Classes\AppUserModelId\' + $id
      if (Test-Path -LiteralPath $p) {
        $v = Get-ItemProperty -LiteralPath $p
        $name = [string]$v.DisplayName
        $icon = [string]$v.IconUri
      }
    } catch { }
    $out += [ordered]@{ id = $id; name = $name; icon = $icon }
  }
  return [ordered]@{ apps = $out }
}

function Copy-Wpn($opts) {
  $target = [string]$opts.Out
  $src = [string]$opts.Source
  if ($src -eq '') { $src = Join-Path $env:LOCALAPPDATA 'Microsoft\Windows\Notifications\wpndatabase.db' }
  $files = @()
  try {
    foreach ($suffix in @('', '-wal', '-shm')) {
      $from = $src + $suffix
      if (-not (Test-Path -LiteralPath $from)) { continue }
      # 通知库被 WpnSystemService 占用，只能以共享读方式复制一份
      $fsIn = [System.IO.File]::Open($from, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read,
               [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete)
      $fsOut = [System.IO.File]::Create($target + $suffix)
      $fsIn.CopyTo($fsOut)
      $size = $fsOut.Length
      $fsOut.Close(); $fsIn.Close()
      $files += [ordered]@{ path = ($target + $suffix); size = $size }
    }
    if ($files.Count -eq 0) { return @{ files = @(); error = ('未找到通知库 ' + $src) } }
    return @{ files = $files }
  } catch { return @{ files = $files; error = $_.Exception.Message } }
}

# ---- 剪贴板：粘贴出来的文件靠它和“某个程序自己存盘”区分 ----
function Get-Clip {
  $out = [ordered]@{ files = @(); error = '' }
  try {
    Add-Type -AssemblyName System.Windows.Forms
    foreach ($f in [System.Windows.Forms.Clipboard]::GetFileDropList()) { $out.files += [string]$f }
  } catch { $out.error = $_.Exception.Message }
  return $out
}

# ---- 回收站元数据：每个盘各有一套，$I 头 24 处是原路径字符数、28 起是 UTF-16 原路径；内容在同号 $R ----
function Get-RecycleMap {
  $out = @()
  try {
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    foreach ($d in [System.IO.DriveInfo]::GetDrives()) {
      if ($d.DriveType -notin @('Fixed', 'Removable')) { continue }
      $dir = Join-Path (Join-Path $d.RootDirectory.FullName '$Recycle.Bin') $sid
      if (-not (Test-Path -LiteralPath $dir)) { continue }
      foreach ($i in @(Get-ChildItem -LiteralPath $dir -Filter '$I*' -Force -ErrorAction SilentlyContinue)) {
        try {
          $b = [System.IO.File]::ReadAllBytes($i.FullName)
          if ($b.Length -lt 30) { continue }
          $len = [BitConverter]::ToInt32($b, 24)
          if ($len -le 0 -or $len -gt 2000 -or (28 + $len * 2) -gt $b.Length) { continue }
          # GetString 的第三参是字节数，不是字符数：这里要乘 2，否则路径只解出一半
          $origin = ([System.Text.Encoding]::Unicode.GetString($b, 28, $len * 2)).TrimEnd([char]0).TrimEnd('\')
          if ($origin -notmatch '^[A-Za-z]:\\') { continue }
          $out += [ordered]@{
            name = [System.IO.Path]::GetFileName($origin)
            origin = $origin
            data = (Join-Path $i.DirectoryName ('$R' + $i.Name.Substring(2)))
          }
        } catch { }
      }
    }
  } catch { }
  return $out
}

# ---- 撤销删除：先试 Shell 的“还原”（会顺带清掉回收站记录），没成功再手工把 $R 拷回原位 ----
function Restore-Rb($opts) {
  $done = @(); $fail = @()
  $map = Get-RecycleMap
  $rb = (New-Object -ComObject Shell.Application).NameSpace(10)
  foreach ($p in @($opts.Paths)) {
    $p = [string]$p
    $nm = [System.IO.Path]::GetFileName($p)
    $hit = $null
    foreach ($m in $map) {
      if ($m.name -ine $nm) { continue }
      if ($null -eq $hit) { $hit = $m }
      if (Test-Path -LiteralPath $m.data) { $hit = $m; break }   # 同名多条时挑内容还在的那条
    }
    if ($null -eq $hit) { $fail += [ordered]@{ path = $p; reason = '回收站里没有同名项（可能是彻底删除）' }; continue }
    for ($k = 0; $k -lt 30; $k++) { if (Test-Path -LiteralPath $p) { break }; Start-Sleep -Milliseconds 50 }
    if (-not (Test-Path -LiteralPath $p)) {
      try {
        foreach ($it in @($rb.Items())) {
          if ($it.Name -ine $nm) { continue }
          $verb = @($it.Verbs() | Where-Object { (($_.Name -replace '&', '') -match '还原') -or (($_.Name -replace '&', '') -match '(?i)restore') }) | Select-Object -First 1
          if ($null -ne $verb) { $it.InvokeVerb($verb.Name); break }
        }
      } catch { }
      for ($k = 0; $k -lt 30; $k++) { if (Test-Path -LiteralPath $p) { break }; Start-Sleep -Milliseconds 50 }
    }
    if (-not (Test-Path -LiteralPath $p)) {
      # Shell 那条路没走通（弹框、重名冲突、异步没落地），用元数据里的原始位置手工拷回
      try {
        if (-not (Test-Path -LiteralPath $hit.data)) { throw '回收站里没有内容文件（$R 缺失）' }
        $parent = Split-Path -Parent $hit.origin
        if (-not (Test-Path -LiteralPath $parent)) { $null = New-Item -ItemType Directory -Path $parent -Force }
        if (Test-Path -LiteralPath $hit.data -PathType Container) { Copy-Item -LiteralPath $hit.data -Destination $hit.origin -Recurse -Force }
        else { Copy-Item -LiteralPath $hit.data -Destination $hit.origin -Force }
      } catch { $fail += [ordered]@{ path = $p; reason = $_.Exception.Message }; continue }
    }
    if (Test-Path -LiteralPath $p) { $done += $p } else { $fail += [ordered]@{ path = $p; reason = '还原后原位置仍没有该文件' } }
  }
  return [ordered]@{ done = $done; failed = $fail }
}

# ---- 撤销新建/粘贴：把文件送回回收站，而不是直接抹掉，留二次后悔的机会 ----
function Remove-Rb($opts) {
  $done = @(); $fail = @()
  Add-Type -AssemblyName Microsoft.VisualBasic
  foreach ($p in @($opts.Paths)) {
    $p = [string]$p
    try {
      if (-not (Test-Path -LiteralPath $p)) { $done += $p; continue }
      if (Test-Path -LiteralPath $p -PathType Container) {
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
      } else {
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
      }
      if (Test-Path -LiteralPath $p) { $fail += [ordered]@{ path = $p; reason = '删除后文件仍在' } } else { $done += $p }
    } catch { $fail += [ordered]@{ path = $p; reason = $_.Exception.Message } }
  }
  return [ordered]@{ done = $done; failed = $fail }
}

Write-Line ([ordered]@{ id = 0; ok = $true; hello = 'nonsense-worker'; ps = $PSVersionTable.PSVersion.ToString() })
while ($true) {
  $line = if ($null -ne $script:in) { $script:in.ReadLine() } else { [Console]::In.ReadLine() }
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line -eq '') { continue }

  $req = $null
  try { $req = $line | ConvertFrom-Json } catch { Write-Line ([ordered]@{ id = -1; ok = $false; error = '请求不是合法 JSON' }); continue }
  if ($req.cmd -eq 'quit') { break }

  try {
    switch ($req.cmd) {
      'smtc'  {
        $d = Get-Smtc $req.args
        $d['volume'] = Get-Volume
        Write-Line ([ordered]@{ id = $req.id; ok = $true; data = $d })
      }
      'docs'  { Write-Line ([ordered]@{ id = $req.id; ok = $true; data = (Get-OpenDocs $req.args) }) }
      'volume' { Write-Line ([ordered]@{ id = $req.id; ok = $true; data = (Get-Volume) }) }
      'action' {
        $r = Invoke-Action ([string]$req.args.action) $req.args
        Write-Line ([ordered]@{ id = $req.id; ok = [bool]$r.done; data = $r; error = $r.error })
      }
      'usb'   { Write-Line ([ordered]@{ id = $req.id; ok = $true; data = (Get-Usb) }) }
      'clip'  {
        $r = Get-Clip
        Write-Line ([ordered]@{ id = $req.id; ok = $true; data = $r })
      }
      'rbrestore' { Write-Line ([ordered]@{ id = $req.id; ok = $true; data = (Restore-Rb $req.args) }) }
      'rbremove'  { Write-Line ([ordered]@{ id = $req.id; ok = $true; data = (Remove-Rb $req.args) }) }
      'appmeta'   { Write-Line ([ordered]@{ id = $req.id; ok = $true; data = (Get-AppMeta $req.args) }) }
      'wpn'   {
        $r = Copy-Wpn $req.args
        if ($r.error) { Write-Line ([ordered]@{ id = $req.id; ok = $false; error = $r.error; data = $r }) }
        else { Write-Line ([ordered]@{ id = $req.id; ok = $true; data = $r }) }
      }
      default { Write-Line ([ordered]@{ id = $req.id; ok = $false; error = ('未知命令 ' + $req.cmd) }) }
    }
  }
  catch { Write-Line ([ordered]@{ id = $req.id; ok = $false; error = $_.Exception.Message }) }
}
