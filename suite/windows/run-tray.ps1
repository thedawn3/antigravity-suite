# Antigravity Suite（Windows 托盘版）
#
# 与 macOS 版功能对齐：状态灯 / 最近事件 / 启动与还原装甲 / 汉化 / 打开日志。
# 差异：Windows 版**不发系统通知**（按需求），只在托盘图标与菜单里反映状态。
#
# 依赖：PowerShell 5.1+（Windows 自带）、Node.js（装甲）、Python（本地化，可选）。
# 用法：把 build\windows-dist 整个目录拷到 Windows，双击 run-tray.cmd。

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Continue'
$Root   = Split-Path -Parent $MyInvocation.MyCommand.Path
$Armor  = if ($env:ARMOR_ROOT) { $env:ARMOR_ROOT } elseif (Test-Path "$Root\armor\armor-mac.sh") { "$Root\armor" } else { "" }
$I18n   = if ($env:I18N_ROOT)  { $env:I18N_ROOT }  elseif (Test-Path "$Root\i18n\patch_app.py") { "$Root\i18n" } else { "" }
$LogPath = if ($Armor) { Join-Path $Armor 'state\logs\divert.log' } else { '' }

function Get-LastEvents([int]$n = 8) {
    if (-not $LogPath -or -not (Test-Path $LogPath)) { return @() }
    $lines = Get-Content -LiteralPath $LogPath -Tail 200 -ErrorAction SilentlyContinue
    $out = New-Object System.Collections.ArrayList
    foreach ($l in $lines) {
        if ($l -match 'PASS-THROUGH')            { [void]$out.Add('新请求 → 净化后发出'); continue }
        if ($l -match 'DUMP-HOT')                { [void]$out.Add('入站触发词 ' + ($l -replace '.*DUMP-HOT\s*', '')); continue }
        if ($l -match 'PASS-STRIP')              { [void]$out.Add('出站净化 ' + ($l -replace '.*PASS-STRIP\s*', '')); continue }
        if ($l -match 'PASS-GATE.*refusal=no')   { [void]$out.Add('闸门通过（正常交付）'); continue }
        if ($l -match 'PASS-INBAND-BLOCK')       { [void]$out.Add('请求级过滤 → 升档'); continue }
        if ($l -match 'PASS-FINISH-BLOCK')       { [void]$out.Add('finish 通道拦截 → 升档'); continue }
        if ($l -match 'PASS-REFUSAL')            { [void]$out.Add('软拒绝 → 升档'); continue }
    }
    if ($out.Count -eq 0) { return @() }
    return $out | Select-Object -Last $n
}

$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = [System.Drawing.SystemIcons]::Shield
$icon.Text = 'Antigravity Suite'
$icon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$miStatus = $menu.Items.Add('刷新状态')
$miStatus.add_Click({
    $events = Get-LastEvents 8
    $icon.Text = if ($events.Count -gt 0) { 'Antigravity Suite · ' + $events[-1] } else { 'Antigravity Suite · 无记录' }
    [System.Windows.Forms.MessageBox]::Show(($events -join "`r`n"), '最近事件') | Out-Null
})

$miArmor = $menu.Items.Add('装甲安装 / 还原')
$miArmor.add_Click({
    $r = [System.Windows.Forms.MessageBox]::Show('确定执行装甲安装？需先完全退出 Antigravity。', '确认', 'YesNo')
    if ($r -eq 'Yes') {
        Start-Process -FilePath 'node' -ArgumentList "`"$Armor\src\cli.mjs`" install --apply" -WorkingDirectory $Armor -NoNewWindow
    }
})

$miI18n = $menu.Items.Add('中文汉化')
$miI18n.add_Click({
    Start-Process -FilePath 'python' -ArgumentList "`"$I18n\patch_app.py`" patch -f" -WorkingDirectory $I18n -NoNewWindow
})

$miLog = $menu.Items.Add('打开日志')
$miLog.add_Click({ if ($LogPath) { Start-Process notepad.exe $LogPath } })

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$miExit = $menu.Items.Add('退出')
$miExit.add_Click({ $icon.Visible = $false; [System.Windows.Forms.Application]::Exit() })

$icon.ContextMenuStrip = $menu
$icon.add_DoubleClick({ $miStatus.PerformClick() })

[System.Windows.Forms.Application]::Run()
