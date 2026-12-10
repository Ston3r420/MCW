# MCW one-click local launcher
# Starts backend + frontend first, waits for the backend to be ready,
# then starts the watcher so it never hits a "Network error" at startup.
$root = "C:\Users\joshb\Amadeus\MCW"

Start-Process cmd.exe -ArgumentList '/k', "title MCW Backend && cd /d `"$root\backend`" && npm run dev"
Start-Process cmd.exe -ArgumentList '/k', "title MCW Frontend && cd /d `"$root\frontend`" && npm run dev"

Write-Host "Waiting for backend on http://localhost:6974 ..."
for ($i = 0; $i -lt 30; $i++) {
  try {
    $r = Invoke-WebRequest -UseBasicParsing "http://localhost:6974/health" -TimeoutSec 1 -ErrorAction Stop
    if ($r.StatusCode -eq 200) { Write-Host "Backend ready."; break }
  } catch {
    Start-Sleep -Seconds 1
  }
}

Start-Process cmd.exe -ArgumentList '/k', "title MCW Watcher && cd /d `"$root\watcher`" && node watcher.js"

Write-Host "MCW started: backend (6974), frontend (5173), watcher."
Write-Host "Open http://localhost:5173"
