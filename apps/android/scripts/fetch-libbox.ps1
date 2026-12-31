$ErrorActionPreference = 'Stop'
$destination = Join-Path $PSScriptRoot '../android/app/libs/libbox.aar'
if (Test-Path -LiteralPath $destination) {
    Write-Output "Using existing $destination"
    exit 0
}

function Invoke-BuildTool {
    param([string] $Tool, [string[]] $Arguments)
    & $Tool @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Tool failed with exit code $LASTEXITCODE" }
}

$buildRoot = (New-Item -ItemType Directory -Force (Join-Path $PSScriptRoot '../build')).FullName
$source = Join-Path $buildRoot ("libbox-source-" + [Guid]::NewGuid().ToString())
$previousBin = $env:GOBIN
$previousPath = $env:Path
try {
    Invoke-BuildTool git @('clone', '--depth', '1', '--branch', 'v1.14.12', 'https://github.com/SagerNet/sing-box.git', $source)
    Push-Location -LiteralPath $source
    try {
        $goPath = Invoke-BuildTool go @('env', 'GOPATH')
        $env:GOBIN = Join-Path $goPath 'bin'
        $env:Path = "$env:GOBIN;$previousPath"
        Invoke-BuildTool go @('install', 'github.com/sagernet/gomobile/cmd/gomobile@v0.1.13')
        Invoke-BuildTool go @('install', 'github.com/sagernet/gomobile/cmd/gobind@v0.1.13')
        Invoke-BuildTool go @('run', './cmd/internal/build_libbox', '-target', 'android', '-platform', 'android/arm64,android/arm')
        New-Item -ItemType Directory -Force (Split-Path $destination) | Out-Null
        [IO.File]::Copy((Join-Path $source 'libbox.aar'), $destination, $false)
    } finally {
        Pop-Location
    }
} finally {
    $env:GOBIN = $previousBin
    $env:Path = $previousPath
    if (Test-Path -LiteralPath $source) {
        $resolved = (Resolve-Path -LiteralPath $source).Path
        if ([IO.Path]::GetDirectoryName($resolved) -eq $buildRoot) {
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
    }
}
