param([string]$Path)

# 用 MCI（winmm.dll）播放，而不是 WPF 的 MediaPlayer。
#
# 为什么必须换：MediaPlayer 依赖 Dispatcher 消息泵才会渲染音频。独立 powershell 进程里没有
# 消息泵 —— Open()/Play() 都返回成功但一声不出（`Position` 也永远停在 0，旧版那个 90 秒
# 「僵尸」就是同一个根因）。实测在这里连 NaturalDuration 都拿不到（duration=0）。
# MCI 不需要消息泵，`play ... wait` 阻塞到播完，正好适合一次性进程。
$sig = '[DllImport("winmm.dll", CharSet=CharSet.Unicode)] public static extern int mciSendString(string cmd, System.Text.StringBuilder ret, int retLen, IntPtr hwnd);'

function Play-Mci([string]$file) {
  $mci = Add-Type -MemberDefinition $sig -Name PetMci -Namespace Win32Pet -PassThru -ErrorAction Stop
  $alias = 'petmp3' + [guid]::NewGuid().ToString('N').Substring(0, 6)
  $open = $mci::mciSendString("open `"$file`" type mpegvideo alias $alias", $null, 0, [IntPtr]::Zero)
  if ($open -ne 0) { return $false }
  try {
    $rc = $mci::mciSendString("play $alias wait", $null, 0, [IntPtr]::Zero)
    return ($rc -eq 0)
  } finally {
    $null = $mci::mciSendString("close $alias", $null, 0, [IntPtr]::Zero)
  }
}

try {
  if (Play-Mci $Path) { exit 0 }
} catch {
  # MCI 打不开（罕见格式/路径问题）→ 退回 MediaPlayer，至少试一把
}

try {
  Add-Type -AssemblyName PresentationCore
  $player = New-Object System.Windows.Media.MediaPlayer
  $player.Open([uri]$Path)
  $deadline = (Get-Date).AddSeconds(3)
  while ((Get-Date) -lt $deadline -and -not $player.NaturalDuration.HasTimeSpan) { Start-Sleep -Milliseconds 50 }
  $seconds = if ($player.NaturalDuration.HasTimeSpan) { $player.NaturalDuration.TimeSpan.TotalSeconds } else { 3 }
  $player.Play()
  Start-Sleep -Milliseconds ([int](($seconds + 0.3) * 1000))
  $player.Close()
  exit 0
} catch {
  exit 1
}
