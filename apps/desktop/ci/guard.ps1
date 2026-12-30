# 从工作目录外读取单次接单许可，校验 GitHub 传入的真实运行身份。拒绝后保留许可直至监听退出。
$ErrorActionPreference = 'Stop'
$path = Join-Path $PSScriptRoot 'permit.json'
$permit = Get-Content -Raw -LiteralPath $path | ConvertFrom-Json
if ($permit.expires -lt [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()) { exit 1 }
foreach ($key in 'GITHUB_REPOSITORY','GITHUB_ACTOR','GITHUB_TRIGGERING_ACTOR','GITHUB_RUN_ID','GITHUB_RUN_ATTEMPT','GITHUB_REF','GITHUB_EVENT_NAME','GITHUB_SHA','GITHUB_JOB') {
    if (-not $permit.$key -or $permit.$key -cne [Environment]::GetEnvironmentVariable($key)) { exit 1 }
}
Remove-Item -LiteralPath $path
exit 0
