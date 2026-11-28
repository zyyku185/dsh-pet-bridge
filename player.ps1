param()

# 常驻播放器：从 stdin 逐行读 mp3 路径，用 MCI 播完再读下一行。
#
# 为什么要常驻：每次说话都起一个 powershell 进程的话，光启动 + Add-Type 编译 C# 就要
# 0.7~1 秒，提醒的"开口延迟"有三分之一耗在这。这里进程只起一次、C# 只编一次，
# 之后每句话只是写一行路径过去（~10ms），播放本身由 MCI 的 `play ... wait` 阻塞完成。
#
# 为什么用 MCI 而不是 WPF MediaPlayer：MediaPlayer 需要 Dispatcher 消息泵才会真的出声，
# 独立进程里没有消息泵 —— 实测连 NaturalDuration 都拿不到，一声不响。
$sig = '[DllImport("winmm.dll", CharSet=CharSet.Unicode)] public static extern int mciSendString(string cmd, System.Text.StringBuilder ret, int retLen, IntPtr hwnd);'

try {
  $mci = Add-Type -MemberDefinition $sig -Name PetMciDaemon -Namespace Win32PetDaemon -PassThru -ErrorAction Stop
} catch {
  $mci = [Win32PetDaemon.PetMciDaemon]
}

# 首次就绪标记：宿主读到它就知道"现在写路径能被听见"
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()

$aliasSeq = 0
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }          # 宿主关掉管道 = 该退出了
  $path = $line.Trim()
  if ($path -eq '') { continue }
  if ($path -eq '__quit__') { break }
  if (-not (Test-Path -LiteralPath $path)) { continue }

  $aliasSeq += 1
  $alias = 'pet' + $aliasSeq
  $open = $mci::mciSendString("open `"$path`" type mpegvideo alias $alias", $null, 0, [IntPtr]::Zero)
  if ($open -ne 0) { continue }
  try {
    $null = $mci::mciSendString("play $alias wait", $null, 0, [IntPtr]::Zero)
  } finally {
    $null = $mci::mciSendString("close $alias", $null, 0, [IntPtr]::Zero)
  }
}

exit 0
