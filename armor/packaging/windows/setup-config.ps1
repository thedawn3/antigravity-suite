# 生成 Windows 版 armor.config.json：解析真实用户路径，写 UTF-8 无 BOM（Node 的 JSON.parse 不认 BOM）
$ErrorActionPreference = 'Stop'

$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$tpl = Join-Path $dir 'armor.config.template.json'
$out = Join-Path $dir 'armor.config.json'

$root = ($env:LOCALAPPDATA + '\Programs\antigravity').Replace('\', '/')
$home2 = $env:USERPROFILE.Replace('\', '/')

$t = [IO.File]::ReadAllText($tpl)
$t = $t.Replace('__ANTIGRAVITY_ROOT__', $root).Replace('__USERPROFILE__', $home2)

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText($out, $t, $utf8NoBom)

Write-Host "  配置写入: $out"
Write-Host "  antigravityRoot: $root"

$ls = Join-Path $root 'resources/bin/language_server.exe'
if (Test-Path -LiteralPath $ls) {
  Write-Host "  ✓ 已找到 language_server.exe"
} else {
  Write-Host "  ! 未在默认路径找到 language_server.exe —— 请手动改 armor.config.json 的 paths.antigravityRoot"
}
