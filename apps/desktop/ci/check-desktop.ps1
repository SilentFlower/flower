# 原账户只回收有作业标记的测试安装。脚本应在持有 desktop.lock 时执行。
$ErrorActionPreference = 'Stop'
if (-not [Environment]::UserInteractive -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) {
    throw '请在登录桌面启动 Windows Runner'
}
$ci = Join-Path $env:LOCALAPPDATA 'FlowerDesktopCI'
$desktop = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Flower Desktop.lnk'
$menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Flower Desktop.lnk'
$default = Join-Path $env:LOCALAPPDATA 'Programs/Flower Desktop'
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\com.silentflower.flower-desktop_is1'
$qa = Join-Path $ci 'sample-root.txt'
$journal = Join-Path $ci 'verify-install.json'
$shell = New-Object -ComObject WScript.Shell

# 通知注册可能留下指向升级样本的开始菜单项。临时目录已被清空时仍按绝对路径判断。
if (Test-Path -LiteralPath $qa) {
    $work = (Get-Content -LiteralPath $qa -Raw).Trim()
    if ((Split-Path $work -Leaf) -match '^flower-build-[a-z0-9_-]+$' -and (Test-Path -LiteralPath $menu)) {
        $target = $shell.CreateShortcut($menu).TargetPath
        if ($target.StartsWith($work + '\', [StringComparison]::OrdinalIgnoreCase) -and
            [IO.Path]::GetFileName($target) -eq 'Flower Desktop.exe') {
            Remove-Item -LiteralPath $menu
        }
    }
    Remove-Item -LiteralPath $qa
}

if (Test-Path -LiteralPath $journal) {
    $record = Get-Content -Raw -LiteralPath $journal | ConvertFrom-Json
    $folder = Join-Path $ci ('Flower 安装验收 ' + [guid]::Parse($record.id))
    $root = [IO.Path]::GetFullPath((Join-Path $folder '应用程序/Flower Desktop'))
    # 默认目录也可能是用户的真实安装。仅认本轮预创建且创建时间完全一致的空目录。
    if (Test-Path -LiteralPath $default) {
        if ($record.created -ne (Get-Item -LiteralPath $default).CreationTimeUtc.Ticks.ToString()) {
            throw '默认安装目录归属不明，保留现场'
        }
        $root = [IO.Path]::GetFullPath($default)
    }
    $entry = Join-Path $root 'Flower Desktop.exe'
    foreach ($link in @($desktop, $menu)) {
        if ((Test-Path -LiteralPath $link) -and $shell.CreateShortcut($link).TargetPath -ne $entry) {
            throw '存在其他安装的快捷方式，保留现场'
        }
    }
    if (Test-Path -LiteralPath $key) {
        $location = (Get-ItemProperty -LiteralPath $key).InstallLocation
        if (-not $location -or $location.TrimEnd('\') -ne $root) { throw '卸载记录已变更，保留现场' }
    }
    foreach ($app in @(Get-Process -Name 'Flower Desktop' -ErrorAction SilentlyContinue)) {
        # 只有带随机目录的向导样本会自行启动。默认安装路径绝不能作为结束进程的依据。
        if (-not $app.Path -or !$app.Path.StartsWith($folder + '\', [StringComparison]::OrdinalIgnoreCase)) {
            throw '应用仍在运行，保留现场'
        }
        if (!$app.HasExited) { $app.Kill(); [void]$app.WaitForExit(8000) }
    }
    if (Test-Path -LiteralPath $root) {
        if ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '安装目录是链接' }
        $remove = Join-Path $root 'unins000.exe'
        if (Test-Path -LiteralPath $remove -PathType Leaf) {
            $exit = (Start-Process -FilePath $remove -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -Wait -PassThru).ExitCode
            if ($exit) { throw "回收测试安装失败 $exit" }
        }
    }
    # 中断可能发生在卸载器写完注册表之前或之后，保留无法确定归属的文件。
    foreach ($link in @($desktop, $menu)) {
        if ((Test-Path -LiteralPath $link) -and $shell.CreateShortcut($link).TargetPath -eq $entry) {
            Remove-Item -LiteralPath $link
        }
    }
    if ((Test-Path -LiteralPath $key) -and !(Test-Path -LiteralPath $entry) -and
        (Get-ItemProperty -LiteralPath $key).InstallLocation.TrimEnd('\') -eq $root) {
        Remove-Item -LiteralPath $key
    }
    if ((Test-Path -LiteralPath $default) -and !(Get-ChildItem -LiteralPath $default -Force)) {
        [IO.Directory]::Delete($default)
    }
    if (!(Test-Path -LiteralPath $key) -and !(Test-Path -LiteralPath $default)) {
        Remove-Item -LiteralPath $journal
    }
}

foreach ($path in @($default, $desktop, $menu, $key)) {
    if (Test-Path -LiteralPath $path) { throw "原账户已有 Flower 安装记录或快捷方式，保留现状并停止验收：$path" }
}
if (Get-Process -Name 'Flower Desktop' -ErrorAction SilentlyContinue) {
    throw '已有 Flower Desktop 进程，请在空闲时运行安装验收'
}
