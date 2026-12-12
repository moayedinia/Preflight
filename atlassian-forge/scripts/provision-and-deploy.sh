#!/usr/bin/env bash
# Official Codegeist 2026 Forge Provision, Deploy & Two-Product Install Script
set -euo pipefail

cd "$(dirname "$0")/.."

echo "1. Installing dependencies & running TypeScript tests..."
npm install
npm test

echo ""
echo "2. Checking Forge login..."
if ! forge whoami >/dev/null 2>&1; then
  echo "Not logged in. Launching 'forge login'..."
  forge login
fi

echo ""
echo "3. Provisioning 90-day Codegeist Dev Site (Jira, Confluence, JSM, Rovo Enterprise)..."
forge site provision

echo ""
echo "4. Linting Forge manifest..."
forge lint

echo ""
echo "5. Registering & Deploying Forge app..."
forge register
forge deploy

echo ""
echo "6. Installing onto Jira Demo Site..."
forge install --demo-site

echo ""
echo "7. Installing onto Bitbucket Shared Team Workspace..."
echo "NOTE: Bitbucket Forge apps require a shared team workspace (not a personal workspace)."
forge install -p bitbucket

echo ""
echo "8. Setting PREFLIGHT_WEBHOOK_SECRET..."
SECRET="$(openssl rand -hex 24)"
forge variables set PREFLIGHT_WEBHOOK_SECRET "$SECRET"
echo "Generated & saved PREFLIGHT_WEBHOOK_SECRET in Forge. Add the same secret to Bitbucket Pipelines!"
