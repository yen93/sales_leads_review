# Finishes the Leader X Batch Email Drafter setup in one go:
#   1. reads the three Google OAuth values from the mint-script output file,
#      matching by VALUE pattern (not by env-var name, so nothing to mis-paste),
#   2. stores each as a Secret Manager secret (adds a version if it already exists,
#      which repairs the empty google-oauth-client-id created earlier),
#   3. deploys the Cloud Run service with all four secrets + the function URL.
#
# The secret VALUES are read from $Out and written to a temp file only for the
# moment gcloud needs them (deleted right after). This script contains no secrets.
#
# Run it (from a normal PowerShell window):
#   powershell -ExecutionPolicy Bypass -File "C:\Users\Cloverly\claude_code\sales_leads_review\scripts\finish-leaderx-deploy.ps1"
# If the mint output file has been cleaned up, re-run the mint script and pass the
# new path:  ... finish-leaderx-deploy.ps1 -Out "C:\path\to\that.output"

param(
  [string]$Out = "C:\Users\Cloverly\AppData\Local\Temp\claude\68c8d4598e238fd9\11bd6be9-ef13-41b5-9395-bff9edc46309\tasks\b3pajvh2b.output"
)

$gcloud  = "C:\Users\Cloverly\AppData\Local\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd"
$project = "claudegwscli-502400"
$source  = "C:\Users\Cloverly\claude_code\sales_leads_review"
$fnUrl   = "https://aivitcomiywiysrfwqxt.supabase.co/functions/v1/create-leaderx-draft"

if (-not (Test-Path $Out)) { throw "Mint output file not found: $Out  (re-run the mint script and pass -Out)" }
$lines = Get-Content $Out

function Get-ValueByPattern($pattern) {
  $line = $lines | Where-Object { $_ -match $pattern } | Select-Object -First 1
  if (-not $line) { throw "No line matching /$pattern/ in $Out" }
  return ($line -split '=', 2)[1].Trim()
}

function Set-Secret($name, $value) {
  if (-not $value) { throw "Empty value for $name" }
  $f = Join-Path $env:TEMP ("sec_" + $name + ".txt")
  [IO.File]::WriteAllText($f, $value)
  & $gcloud secrets describe $name --project $project 1>$null 2>$null
  if ($LASTEXITCODE -eq 0) {
    & $gcloud secrets versions add $name --project $project --data-file=$f
  } else {
    & $gcloud secrets create $name --project $project --data-file=$f
  }
  Remove-Item $f
  Write-Host ("  {0}: stored {1} chars" -f $name, $value.Length)
}

Write-Host "Storing secrets..."
# client-id: anchor on the VALUE line (ends in .apps.googleusercontent.com) so we
# don't accidentally match the consent-URL line that also contains the client id.
Set-Secret "google-oauth-client-id"     (Get-ValueByPattern 'googleusercontent\.com\s*$')
Set-Secret "google-oauth-client-secret" (Get-ValueByPattern 'GOCSPX')
Set-Secret "google-oauth-refresh-token" (Get-ValueByPattern '=\s*1//')

# Let the Cloud Run runtime service account read these secrets.
$sa = "659687081407-compute@developer.gserviceaccount.com"
Write-Host "Granting Secret Accessor to $sa ..."
foreach ($s in "google-oauth-client-id","google-oauth-client-secret","google-oauth-refresh-token","LEADERX_DRAFT_FN_TOKEN") {
  & $gcloud secrets add-iam-policy-binding $s --project $project --member="serviceAccount:$sa" --role="roles/secretmanager.secretAccessor" 1>$null 2>$null
  Write-Host ("  {0}: grant exit {1}" -f $s, $LASTEXITCODE)
}

Write-Host "Deploying sales-leads-review..."
& $gcloud run deploy sales-leads-review `
  --source $source `
  --region australia-southeast1 `
  --no-cpu-throttling `
  --set-env-vars "LEADERX_DRAFT_FN_URL=$fnUrl" `
  --update-secrets "GOOGLE_OAUTH_CLIENT_ID=google-oauth-client-id:latest,GOOGLE_OAUTH_CLIENT_SECRET=google-oauth-client-secret:latest,GOOGLE_OAUTH_REFRESH_TOKEN=google-oauth-refresh-token:latest,LEADERX_DRAFT_FN_TOKEN=LEADERX_DRAFT_FN_TOKEN:latest"
