$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$out = Join-Path $root 'out'
$obj = Join-Path $out 'obj'
New-Item -ItemType Directory -Force $obj | Out-Null

if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    $vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (-not $vs) { throw 'Visual Studio C++ build tools were not found.' }
    $vcvars = Join-Path $vs 'VC\Auxiliary\Build\vcvars64.bat'
    cmd /c "`"$vcvars`" >nul && set" | ForEach-Object {
        if ($_ -match '^([^=]+)=(.*)$') { Set-Item -Path "env:$($Matches[1])" -Value $Matches[2] }
    }
}

$flags = '/nologo', '/std:c++20', '/O2', '/MT', '/EHsc', '/W3', '/DUNICODE', '/D_UNICODE', '/DNDEBUG', "/Fo$obj\"
$libs = 'mfplat.lib', 'mfuuid.lib', 'mf.lib', 'mfsensorgroup.lib', 'ole32.lib', 'advapi32.lib', 'propsys.lib'
$src = Join-Path $root 'src'

& cl.exe @flags /LD "$src\source.cpp" "$src\stream.cpp" "$src\frame.cpp" "/Fe$out\PhoneCamSource.dll" /link "/DEF:$src\source.def" @libs
if ($LASTEXITCODE) { throw 'PhoneCamSource.dll failed to build.' }

& cl.exe @flags "$src\host.cpp" "/Fe$out\phone-cam-host.exe" /link @libs
if ($LASTEXITCODE) { throw 'phone-cam-host.exe failed to build.' }

Remove-Item "$out\*.exp", "$out\*.lib" -ErrorAction SilentlyContinue
Write-Host "Built $out"
