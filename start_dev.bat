$root = Join-Path $PWD 'apps\desktop\.desktop-dev\enterprise'
$env:DSH_DESKTOP_DISTRIBUTION = (Resolve-Path "$root\distribution.json").Path
$env:DSH_CLIENT_TITLE = 'Northstar Harness'
pnpm run dev:desktop
pnpm run start:desktop