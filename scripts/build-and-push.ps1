<#
.SYNOPSIS
Builds the luigi container image and pushes it to Docker Hub.

.DESCRIPTION
Derives the version from package.json and the commit from Git, then pushes
latest, version and commit tags. The working tree must be clean so each
sha-<commit> tag identifies the code actually built. Run `docker login` once
before using this script.

.PARAMETER Image
Repository name without a tag. Defaults to heyhollis/luigi on Docker Hub.

.PARAMETER Platform
Target platform passed to buildx. Defaults to linux/amd64.

.PARAMETER AllowDirty
Builds with uncommitted changes and marks the commit tag as sha-<commit>-dirty.

.EXAMPLE
.\scripts\build-and-push.ps1

.EXAMPLE
.\scripts\build-and-push.ps1 -WhatIf

.EXAMPLE
.\scripts\build-and-push.ps1 -AllowDirty
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string] $Image = 'heyhollis/luigi',
    [string] $Platform = 'linux/amd64',
    [switch] $AllowDirty
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$dockerfile = Join-Path $repoRoot 'Dockerfile'
$packageJson = Join-Path $repoRoot 'package.json'

if (-not (Test-Path -LiteralPath $dockerfile -PathType Leaf)) {
    throw "Dockerfile not found at $dockerfile."
}
if (-not (Test-Path -LiteralPath $packageJson -PathType Leaf)) {
    throw "package.json not found at $packageJson."
}

$version = [string] (Get-Content -LiteralPath $packageJson -Raw | ConvertFrom-Json).version
if ($version -notmatch '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$') {
    throw "package.json version '$version' is not a valid Docker tag."
}

$commit = @(& git -C $repoRoot rev-parse --short HEAD)
if ($LASTEXITCODE -ne 0 -or $commit.Count -eq 0) {
    throw 'Could not read the current Git commit.'
}
$sha = ([string] $commit[0]).Trim()

$status = @(& git -C $repoRoot status --porcelain)
if ($LASTEXITCODE -ne 0) {
    throw 'Could not read the Git working tree status.'
}
$dirty = $status.Count -gt 0

if ($dirty -and -not $AllowDirty) {
    throw 'The Git working tree has uncommitted changes. Commit them first, or pass -AllowDirty to push a local build.'
}

$shaTag = "sha-$sha"
if ($dirty) {
    $shaTag += '-dirty'
    Write-Warning "Building uncommitted changes; the commit tag is $shaTag."
}

$tags = @(
    "${Image}:latest"
    "${Image}:$version"
    "${Image}:$shaTag"
)

$buildArguments = @('buildx', 'build', '--platform', $Platform)
foreach ($tag in $tags) {
    $buildArguments += @('--tag', $tag)
}
$buildArguments += @('--push', $repoRoot)

Write-Host "Version: $version from package.json"
Write-Host "Commit:  $sha"
Write-Host 'Tags:'
foreach ($tag in $tags) {
    Write-Host "  $tag"
}

if ($PSCmdlet.ShouldProcess(($tags -join ', '), "Build $Platform image and push")) {
    & docker @buildArguments
    if ($LASTEXITCODE -ne 0) {
        throw "docker buildx build failed with exit code $LASTEXITCODE."
    }
    Write-Host "Pushed $($tags.Count) tags."
}
