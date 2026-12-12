# Official Codegeist 2026 Forge Provision, Deploy & Two-Product Install Script (Windows PowerShell)
$ErrorActionPreference = "Stop"

Set-Location (Join-Path $PSScriptRoot "..")

Write-Host "1. Installing dependencies & running TypeScript tests..." -ForegroundColor Cyan
npm install
npm test

Write-Host "`n2. Checking Forge login..." -ForegroundColor Cyan
forge whoami 2>$null
if ($LASTEXITCODE -ne 0) {
    Write-Host "Not logged in. Launching 'forge login'..." -ForegroundColor Yellow
    forge login
}

Write-Host "`n3. Provisioning 90-day Codegeist Dev Site (Jira, Confluence, JSM, Rovo Enterprise)..." -ForegroundColor Cyan
forge site provision

Write-Host "`n4. Linting Forge manifest..." -ForegroundColor Cyan
forge lint

Write-Host "`n5. Registering & Deploying Forge app..." -ForegroundColor Cyan
forge register
forge deploy

Write-Host "`n6. Installing onto Jira Demo Site..." -ForegroundColor Cyan
forge install --demo-site

Write-Host "`n7. Installing onto Bitbucket Shared Team Workspace..." -ForegroundColor Cyan
Write-Host "NOTE: Bitbucket Forge apps require a shared team workspace (not a personal workspace)." -ForegroundColor Yellow
forge install -p bitbucket

Write-Host "`n8. Setting PREFLIGHT_WEBHOOK_SECRET..." -ForegroundColor Cyan
$secret = [Convert]::ToBase64String((1..24 | ForEach-Object { Get-Random -Minimum 0 -Maximum 256 }))
forge variables set PREFLIGHT_WEBHOOK_SECRET $secret
Write-Host "Generated & saved PREFLIGHT_WEBHOOK_SECRET in Forge. Add the same secret to Bitbucket Pipelines!" -ForegroundColor Green
