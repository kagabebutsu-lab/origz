# origz installer (Windows): irm https://raw.githubusercontent.com/kagabebutsu-lab/origz/main/install.ps1 | iex
$ErrorActionPreference = "Stop"
$repo = "kagabebutsu-lab/origz"
$installDir = if ($env:ORIGZ_INSTALL_DIR) { $env:ORIGZ_INSTALL_DIR } else { "$HOME\.local\bin" }
$asset = "origz-x86_64-pc-windows-msvc.zip"
$url = "https://github.com/$repo/releases/latest/download/$asset"
$tmp = New-Item -ItemType Directory -Path ([IO.Path]::Combine([IO.Path]::GetTempPath(), [IO.Path]::GetRandomFileName()))
Invoke-WebRequest -Uri $url -OutFile "$tmp\$asset"
Expand-Archive -Path "$tmp\$asset" -DestinationPath $tmp -Force
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
Copy-Item "$tmp\origz.exe" "$installDir\origz.exe" -Force
Write-Host "origz installed to $installDir\origz.exe"
& "$installDir\origz.exe" --version
