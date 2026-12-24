# Creates the "start" and "stop" shortcuts on the desktop for this folder. Run again after moving the folder.
$app = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $app 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $exe)) { throw "Not found: $exe" }
$shell = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath('Desktop')
$items = @(
  @{ Name = 'Tele2Drive - Запустить'; Args = "`"$app`""; Icon = "$app\assets\icon.ico"; Text = 'Диск Telegram и поддержка раздач' },
  @{ Name = 'Tele2Drive - Остановить'; Args = "`"$app`" --quit"; Icon = "$env:SystemRoot\System32\shell32.dll,27"; Text = 'Остановить раздачи, отключить диск и закрыть Tele2Drive' }
)
foreach ($i in $items) {
  $l = $shell.CreateShortcut((Join-Path $desktop ($i.Name + '.lnk')))
  $l.TargetPath = $exe
  $l.Arguments = $i.Args
  $l.WorkingDirectory = $app
  $l.IconLocation = $i.Icon
  $l.Description = $i.Text
  $l.Save()
  "$($i.Name): $exe $($i.Args)"
}
