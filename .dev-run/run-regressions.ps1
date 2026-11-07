# Regression runner. Some smoke scripts do not exit after success (open DB pool),
# so each run is terminated after its summary line appears or after a timeout.
$suites = @(
  'ai-workflow-definition-check:90',
  'ai-workflow-smoke:120',
  'ai-tool-smoke:120',
  'ai-workflow-contract-smoke:120',
  'ai-workflow-rollout-smoke:120',
  'stock-eval-bundle-converge-smoke:180',
  'ai-workflow-editor-smoke:120',
  'ai-workflow-publish-smoke:120',
  'ai-prompt-asset-smoke:120',
  'ai-workflow-approval-smoke:180'
)

foreach ($entry in $suites) {
  $parts = $entry.Split(':')
  $name = $parts[0]
  $timeout = [int]$parts[1]
  $log = ".dev-run/reg-$name.log"
  Remove-Item $log -ErrorAction SilentlyContinue
  Remove-Item "$log.err" -ErrorAction SilentlyContinue
  $p = Start-Process -FilePath "npx.cmd" -ArgumentList "tsx", "scripts/$name.ts" -RedirectStandardOutput $log -RedirectStandardError "$log.err" -PassThru -NoNewWindow
  $deadline = (Get-Date).AddSeconds($timeout)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 600
    $hit = Select-String -Path $log -Pattern 'PASS \d+ / FAIL' -Quiet -ErrorAction SilentlyContinue
    if ($hit) {
      Start-Sleep -Milliseconds 900
      break
    }
    if ($p.HasExited) { break }
  }
  if (-not $p.HasExited) {
    & taskkill /T /F /PID $p.Id *> $null
    Start-Sleep -Milliseconds 400
  }
  $lines = Select-String -Path $log -Pattern 'PASS \d+ / FAIL|\bFAIL\b' -ErrorAction SilentlyContinue
  $summaryArr = @()
  foreach ($l in $lines) { $summaryArr += $l.Line.Trim() }
  $summary = $summaryArr -join ' | '
  Write-Output ("##### " + $name + " => " + $summary)
}
Write-Output '##### done'
