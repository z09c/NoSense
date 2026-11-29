param([int]$X,[int]$Y)
Add-Type -Namespace C -Name U -MemberDefinition @'
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f,uint x,uint y,uint d,int e);
'@
$null=[C.U]::SetCursorPos($X,$Y)
Start-Sleep -Milliseconds 120
[C.U]::mouse_event(2,0,0,0,0); [C.U]::mouse_event(4,0,0,0,0)
Write-Output "clicked $X,$Y"
