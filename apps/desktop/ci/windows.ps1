# 在 Windows 独立桌面生成发行包和两个回环升级样本。
param([string]$Version, [string]$Label, [string]$Electron, [string]$Sums)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$flat = Join-Path $env:RUNNER_TEMP flat
$out = Join-Path $env:RUNNER_TEMP windows-release
# 正式包和两个演练包的生产依赖一模一样，只装一次。
$modules = Join-Path $env:RUNNER_TEMP modules
node apps/desktop/scripts/windows-modules.mjs $modules
if ($LASTEXITCODE) { exit $LASTEXITCODE }
node apps/desktop/scripts/package-windows.mjs $Electron $Sums $flat --version $Version --modules $modules
if ($LASTEXITCODE) { exit $LASTEXITCODE }
$notes = "apps/desktop/release-notes/$Label.txt"
$notesArgs = @()
if (Test-Path -LiteralPath $notes -PathType Leaf) { $notesArgs = @('--notes', $notes) }
node apps/desktop/scripts/release-windows.mjs $flat $out @notesArgs
if ($LASTEXITCODE) { exit $LASTEXITCODE }
# 即便进程被取消，下次预检也能辨认这批临时样本。
$qa = Join-Path $env:LOCALAPPDATA 'FlowerDesktopCI/sample-root.txt'
Set-Content -LiteralPath $qa -Value $env:RUNNER_TEMP
try {
  ./apps/desktop/testing/verify-release-windows.ps1 -Version $Version -Assets (Join-Path $out updates)
  node apps/desktop/testing/verify-tray-windows.mjs (Join-Path $out install)
  if ($LASTEXITCODE) { exit $LASTEXITCODE }
  Remove-Item -LiteralPath $flat -Recurse -Force
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $listener.Start()
  $port = $listener.LocalEndpoint.Port
  $listener.Stop()
  $source = "http://127.0.0.1:$port/flower-desktop-update.json"
  # 两个演练包同时打。正式包已经先打过一遍，npx 的 asar 与 Go 的缓存都建好了，不会两边同时去建。哪个出错都会让整个脚本停下。
  # 并行块里写到错误输出的字（npm 的提示）会被当成错误，所以并进普通输出；两边交错着打印，每行带上版本。
  [Console]::OutputEncoding = [Text.Encoding]::UTF8
  '0.0.1','0.0.2' | ForEach-Object -ThrottleLimit 2 -Parallel {
    $ErrorActionPreference = 'Stop'
    $PSNativeCommandUseErrorActionPreference = $true
    $v = $_
    $flat = Join-Path $env:RUNNER_TEMP "qa-flat-$v"
    $out = Join-Path $env:RUNNER_TEMP "qa-release-$v"
    node apps/desktop/scripts/package-windows.mjs $using:Electron $using:Sums $flat --version $v --qa-source $using:source --modules $using:modules 2>&1 | ForEach-Object { "[$v] $_" }
    node apps/desktop/scripts/release-windows.mjs $flat $out --sample 2>&1 | ForEach-Object { "[$v] $_" }
    Remove-Item -LiteralPath $flat -Recurse -Force
  }
  node apps/desktop/testing/verify-windows-update.mjs (Join-Path $env:RUNNER_TEMP qa-release-0.0.1/install) (Join-Path $env:RUNNER_TEMP qa-release-0.0.2/updates) $source
  if ($LASTEXITCODE) { exit $LASTEXITCODE }
} finally {
  & "$PSScriptRoot/check-desktop.ps1"
}
