# 用真实向导安装到自选目录，同时核对默认目录、两个快捷方式、防降级和卸载边界。
param([Parameter(Mandatory)][string]$Version, [Parameter(Mandatory)][string]$Setup)
$ErrorActionPreference = 'Stop'
$id = [guid]::NewGuid()
$base = $env:RUNNER_TEMP
if ($env:FLOWER_CI_CACHE) {
    # 常驻桌面的卸载器须跨作业保留，以便异常终止后在下一轮清场。
    & "$PSScriptRoot/../ci/check-desktop.ps1"
    $base = Join-Path $env:LOCALAPPDATA 'FlowerDesktopCI'
    $journal = Join-Path $base 'verify-install.json'
    $record = @{ id = $id.ToString() }
    $record | ConvertTo-Json | Set-Content -LiteralPath $journal
}
$folder = Join-Path $base ('Flower 安装验收 ' + $id)
$root = [IO.Path]::GetFullPath((Join-Path $folder '应用程序/Flower Desktop'))
$profile = Join-Path $folder '使用者资料'
$default = Join-Path $env:LOCALAPPDATA 'Programs/Flower Desktop'
$desktop = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Flower Desktop.lnk'
$menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Flower Desktop.lnk'
if ((Test-Path $default) -or (Test-Path $desktop) -or (Test-Path $menu)) { throw '本项验收需要干净的测试账户' }
$shell = New-Object -ComObject Shell.Application
function Run-Installer($Path, $Options = '') {
    (Start-Process -FilePath $Path -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART $Options" -Wait -PassThru).ExitCode
}
function Uninstall($Location) {
    $remove = (Get-ChildItem -LiteralPath $Location -Filter 'unins*.exe' | Select-Object -First 1).FullName
    if (!$remove -or (Run-Installer $remove) -ne 0) { throw '卸载失败' }
}
$process = $null
try {
    [IO.Directory]::CreateDirectory($root) | Out-Null
    $screens = Join-Path $env:RUNNER_TEMP 'wizard-evidence'
    python (Join-Path $PSScriptRoot 'verify-setup-wizard.py') $Setup $screens $root --install
    if ($LASTEXITCODE) { throw '真实安装向导验收失败' }
    $entry = Join-Path $root 'Flower Desktop.exe'
    $expected = Join-Path $root "versions/$Version/Flower Desktop.exe"
    $pointer = Join-Path $root 'current.txt'
    foreach ($link in @($desktop, $menu)) {
        if (!(Test-Path -LiteralPath $link -PathType Leaf)) { throw "缺少快捷方式 $link，程序位置 $entry" }
        $item = $shell.Namespace([IO.Path]::GetDirectoryName($link)).ParseName([IO.Path]::GetFileName($link))
        $target = $item.ExtendedProperty('System.Link.TargetParsingPath')
        $appId = $item.ExtendedProperty('System.AppUserModel.ID')
        if ($appId -ne 'Flower.Desktop.Open') { throw "快捷方式 $link 的任务栏标识错误 [$appId]" }
        $iconPath = ''
        $index = $item.GetLink.GetIconLocation([ref]$iconPath)
        if (!$iconPath) { $iconPath = $target }
        $iconPath = [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($iconPath))
        if ($target -ne $entry -or $iconPath -ne $entry -or $index -ne 0) {
            throw "快捷方式 $link 实际目标 [$target]、图标 [$iconPath]，预期 [$entry]"
        }
    }
    if ((Get-Content -Raw $pointer).Trim() -ne $Version) { throw '版本指针错误' }
    Start-Process -FilePath $desktop -ArgumentList ('"--user-data-dir=' + $profile + '"')
    $deadline = (Get-Date).AddSeconds(60)
    do {
        Start-Sleep -Milliseconds 350
        $process = Get-Process -Name 'Flower Desktop' -ErrorAction SilentlyContinue | Where-Object {
            $_.Path -eq $expected -and $_.MainWindowHandle -ne 0 -and $_.Responding
        } | Select-Object -First 1
    } until ($process -or (Get-Date) -gt $deadline)
    if (!$process) { throw '桌面快捷方式未启动自选目录中的实际应用' }
    [void]$process.CloseMainWindow()
    if (!$process.WaitForExit(1500)) {
        $process.Refresh()
        if ($process.MainWindowHandle -ne 0) { throw '关窗后仍显示工作台' }
        # 新版本关窗后驻留托盘；这里只回收本次安装启动的进程。
        $process.Kill()
        if (!$process.WaitForExit(8000)) { throw '未能回收测试进程' }
    }
    $custom = '/DIR="' + $root + '"'
    [IO.File]::WriteAllText($pointer, '65535.65535.65535')
    if ((Run-Installer $Setup $custom) -eq 0 -or (Get-Content -Raw $pointer) -ne '65535.65535.65535') { throw '旧安装包覆盖了新指针' }
    [IO.File]::WriteAllText($pointer, $Version)
    if ((Run-Installer $Setup ($custom + ' /TASKS=""')) -ne 0 -or (Test-Path $desktop)) { throw '重新安装取消桌面快捷方式失败' }
    $keep = Join-Path $root 'versions/保留我的文件.txt'
    [IO.File]::WriteAllText($keep, 'keep')
    Uninstall $root
    if ((Test-Path $entry) -or (Test-Path $menu) -or !(Test-Path $keep) -or !(Test-Path $profile)) { throw '自选目录卸载边界有误' }
    if ((Run-Installer $Setup $custom) -eq 0 -or (Get-Content -Raw $keep) -ne 'keep') { throw '误接管已有其他文件的目录' }
    if ($env:FLOWER_CI_CACHE) {
        $created = New-Item -ItemType Directory -Path $default
        $record.created = $created.CreationTimeUtc.Ticks.ToString()
        $record | ConvertTo-Json | Set-Content -LiteralPath $journal
    }
    if ((Run-Installer $Setup ('/DIR="' + $default + '" /TASKS=""')) -ne 0 -or (Test-Path $desktop)) { throw '默认目录或取消快捷方式异常' }
    Uninstall $default
    Write-Output "Windows $Version 品牌向导、自选目录、快捷方式、防降级及卸载全部通过"
} finally {
    if ($process -and !$process.HasExited) { $process.Kill() }
    if ($env:FLOWER_CI_CACHE) { & "$PSScriptRoot/../ci/check-desktop.ps1" }
    Remove-Item -LiteralPath $folder -Recurse -Force -ErrorAction SilentlyContinue
}
