# Build the paper to PDF with pandoc + tectonic.
# Requires pandoc and tectonic on PATH — see paper/README.md.
# Run from anywhere:
#   pwsh paper/build.ps1            # -> paper/paper.pdf
#   pwsh paper/build.ps1 -Format docx
param(
    [string]$Format = "pdf",
    [string]$Pandoc = "pandoc",
    [string]$PdfEngine = "tectonic"
)
$ErrorActionPreference = "Stop"

function Require-Command {
    param([string]$Name)
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue
    if (-not $cmd) {
        throw "'$Name' not found on PATH. Install it — see paper/README.md."
    }
    return $cmd.Source
}

$paperDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$root     = Split-Path -Parent $paperDir
$buildDir = Join-Path $root "paper/_build"

$pandoc = Require-Command $Pandoc
if ($Format -eq "pdf") {
    $null = Require-Command $PdfEngine
}

Push-Location $root            # so paper/figures/* image paths resolve
try {
    $common = @(
        "paper/paper.md",
        "--citeproc",
        "--bibliography=paper/references.bib",
        "--csl=paper/ieee.csl",
        "--resource-path=.;paper;paper/figures",
        "-V", "geometry:margin=1in",
        "-V", "fontsize=10pt",
        "-V", "linkcolor=RoyalBlue",
        "-V", "urlcolor=RoyalBlue",
        "-V", "colorlinks=true",
        "-V", "documentclass=article"
    )
    if ($Format -eq "pdf") {
        New-Item -ItemType Directory -Force -Path $buildDir | Out-Null
        if ($PdfEngine -eq "tectonic") {
            # Avoid pandoc's --pdf-engine=tectonic temp-dir integration (fragile on WSL).
            & $pandoc @common "-s", "-t", "latex" | & $PdfEngine "-" "--outdir" "paper/_build"
            Move-Item -Force (Join-Path $buildDir "texput.pdf") "paper/paper.pdf"
        } else {
            & $pandoc @common "--pdf-engine=$PdfEngine" "-o" "paper/paper.pdf"
        }
        Write-Host "wrote paper/paper.pdf"
    } elseif ($Format -eq "docx") {
        & $pandoc @common "-o" "paper/paper.docx"
        Write-Host "wrote paper/paper.docx"
    } elseif ($Format -eq "html") {
        & $pandoc @common "--standalone", "--embed-resources" "-o" "paper/paper.html"
        Write-Host "wrote paper/paper.html"
    } else {
        throw "unknown -Format '$Format' (pdf|docx|html)"
    }
}
finally {
    Pop-Location
}
