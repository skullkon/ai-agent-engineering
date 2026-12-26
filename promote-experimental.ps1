param(
    [switch]$WhatIf
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$expChaptersDir = Join-Path $root 'experimental\chapters'
$stableChaptersDir = Join-Path $root 'chapters'

if (-not (Test-Path $expChaptersDir)) {
    throw "Experimental chapters directory not found: $expChaptersDir"
}

$files = Get-ChildItem -Path $expChaptersDir -Filter '*.md' | Sort-Object Name
if ($files.Count -eq 0) {
    Write-Output 'No experimental chapters to promote.'
    exit 0
}

foreach ($f in $files) {
    $dest = Join-Path $stableChaptersDir $f.Name
    if ($WhatIf) {
        Write-Output "[WhatIf] Would copy $($f.Name) -> chapters/$($f.Name)"
    } else {
        Copy-Item -Path $f.FullName -Destination $dest -Force
        Write-Output "Promoted $($f.Name) -> chapters/$($f.Name)"
    }
}

if (-not $WhatIf) {
    Write-Output "`nRebuilding HTML bundles..."
    & (Join-Path $root 'build-html.ps1')
    Write-Output "Done! Review changes in d:\Learn before pushing to GitHub."
}
