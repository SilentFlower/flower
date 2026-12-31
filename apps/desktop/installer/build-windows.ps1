# 从已发布并核验摘要的便携包生成当前用户的安装程序。
param([Parameter(Mandatory)][string]$Version, [Parameter(Mandatory)][string]$Downloads,
      [Parameter(Mandatory)][string]$BuildDir, [Parameter(Mandatory)][string]$Output)
$ErrorActionPreference = 'Stop'
# 包里的写法：0.2.0-2 是 0.2.0 的第 2 次打包（见 workbench/desktop-version.mjs）。
if ($Version -notmatch '^(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})(-([2-9]|[1-9][0-9]{1,3}))?$') { throw '无效版本号' }
$portable = "Flower-Desktop-$Version-win32-x64-portable.zip"
$zip = Join-Path $Downloads $portable
$hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
$sums = @(Get-Content -LiteralPath (Join-Path $Downloads 'SHA256SUMS.txt'))
if ($sums -cnotcontains "$hash  $portable") { throw '便携包与正式版公开摘要不符' }
$compilerInstaller = Join-Path $Downloads 'innosetup-7.1.1-x64.exe'
if ((Get-FileHash -LiteralPath $compilerInstaller).Hash -ne '8a5a6711c3766a6e5fb74f280ba0e3551e719ce94538d901fdbd1f8f9920b3f0') { throw 'Inno Setup 编译工具摘要不符' }
$compiler = Join-Path $BuildDir 'compiler'
$payload = Join-Path $BuildDir 'payload'
[IO.Directory]::CreateDirectory($BuildDir) | Out-Null
[IO.Directory]::CreateDirectory($Output) | Out-Null
$setup = Start-Process $compilerInstaller -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER /NOICONS /DIR=`"$compiler`"" -Wait -PassThru
if ($setup.ExitCode) { throw "编译工具安装失败 $($setup.ExitCode)" }
[IO.Compression.ZipFile]::ExtractToDirectory($zip, $payload)
if ((Get-Content -LiteralPath (Join-Path $payload current.txt) -Raw).Trim() -cne $Version) { throw '便携包版本指针与标签不符' }
# 企业载荷（resources/enterprise.json）：安装器 AppId、产品名、安装目录与启动入口（都用资料目录名，路径里不带产品名）、快捷方式的 AppUserModelID 与安装器图标用企业的，
# 与开源版并存；策略写了 installer 时，左侧图与底色、欢迎语、发布者也用企业的。没有策略或没写的项用 windows.iss 里的开源缺省值。
$identity = @()
$resources = Join-Path $payload "versions\$Version\resources"
$policyPath = Join-Path $resources 'enterprise.json'
if (Test-Path -LiteralPath $policyPath) {
  $policy = Get-Content -LiteralPath $policyPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $product = $policy.product
  if ($product.appId -cnotmatch '^[a-z0-9]+(\.[a-z0-9-]+)+$' -or $product.name -match '["\\/:*?<>|]' -or
      $product.userDataName -notmatch '^[^"\\/:*?<>|{}%]+$') { throw '企业策略的产品身份无效' }
  $identity = @('/DEnterprise=1', "/DAppId=$($product.appId)", "/DAppName=$($product.name)",
    "/DAppUserModelId=$($product.appId)", "/DDirName=$($product.userDataName)", "/DLauncher=$($product.userDataName).exe",
    "/DSetupIcon=$(Join-Path $resources 'flower.ico')")
  $installer = $policy.installer
  # 打包时已按同样规则校验；这里再拦一次会截断命令行参数或被 Inno Setup 当成常量的字符。
  foreach ($text in $installer.welcome, $installer.publisher, $installer.publisherUrl, $installer.coverColor) {
    if ($text -match '[\x00-\x1f"\\{}%]') { throw '企业策略的安装界面设置无效' }
  }
  if ($installer.cover) {
    $cover = Join-Path $resources 'installer-cover.png'
    if (-not (Test-Path -LiteralPath $cover -PathType Leaf)) { throw '企业载荷缺少安装界面图片' }
    $identity += "/DCover=$cover", "/DCoverColor=$($installer.coverColor)"
  }
  if ($installer.welcome) { $identity += "/DWelcome=$($installer.welcome)" }
  # 换了发布者就连网址一起换：企业没写网址时留空，不能还指向开源仓库。
  if ($installer.publisher) { $identity += "/DPublisher=$($installer.publisher)", "/DPublisherUrl=$($installer.publisherUrl)" }
}
& (Join-Path $compiler 'ISCC.exe') "/DVersion=$Version" "/DPayload=$payload" "/DOutDir=$Output" @identity (Join-Path $PSScriptRoot 'windows.iss')
if ($LASTEXITCODE) { throw '安装 EXE 编译失败' }
