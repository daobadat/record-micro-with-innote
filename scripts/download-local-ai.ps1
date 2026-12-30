param(
  [ValidateSet("4b", "8b")]
  [string]$ModelSize = "4b"
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$Root = Split-Path -Parent $PSScriptRoot
$LocalDir = Join-Path $Root "local-ai"
$BinDir = Join-Path $LocalDir "bin"
$ModelsDir = Join-Path $LocalDir "models"
$TempDir = Join-Path $LocalDir "_tmp"

New-Item -ItemType Directory -Force -Path $BinDir, $ModelsDir, $TempDir | Out-Null

function Get-LatestAssetUrl($repo, $pattern) {
  $releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases?per_page=10" -Headers @{ "User-Agent" = "MeetingRecorderSetup" }
  foreach ($release in $releases) {
    $asset = $release.assets | Where-Object { $_.name -match $pattern } | Select-Object -First 1
    if ($asset) { return $asset.browser_download_url }
  }
  throw "Không tìm thấy file phù hợp ($pattern) trong $repo"
}

function Download-File($url, $dest) {
  if (Test-Path $dest) {
    Write-Host "[OK] Đã có: $dest" -ForegroundColor Green
    return
  }
  Write-Host "[Tải] $url -> $dest" -ForegroundColor Cyan
  Invoke-WebRequest -Uri $url -OutFile "$dest.part" -UseBasicParsing
  Move-Item -Force "$dest.part" $dest
}

# 1. Silero VAD model
$VadDest = Join-Path $ModelsDir "ggml-silero-v5.1.2.bin"
$InnoteVad = Join-Path $Root "innote\src-tauri\resources\ggml-silero-v5.1.2.bin"
if (-not (Test-Path $VadDest)) {
  if (Test-Path $InnoteVad) {
    Copy-Item $InnoteVad $VadDest
    Write-Host "[OK] Đã copy Silero VAD từ innote." -ForegroundColor Green
  } else {
    Download-File "https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin" $VadDest
  }
}

# 2. whisper-server.exe (whisper.cpp Windows x64)
if (-not (Test-Path (Join-Path $BinDir "whisper-server.exe"))) {
  $wUrl = Get-LatestAssetUrl "ggml-org/whisper.cpp" "whisper-bin-x64\.zip$"
  $wZip = Join-Path $TempDir "whisper-bin-x64.zip"
  Download-File $wUrl $wZip
  Expand-Archive -Path $wZip -DestinationPath (Join-Path $TempDir "whisper") -Force
  Get-ChildItem -Path (Join-Path $TempDir "whisper") -Recurse -File | Where-Object { $_.Extension -in ".exe", ".dll" } | ForEach-Object {
    Copy-Item $_.FullName $BinDir -Force
  }
  Write-Host "[OK] Đã cài whisper-server.exe vào $BinDir" -ForegroundColor Green
}

# 3. llama-server.exe (llama.cpp Windows x64 CPU/Vulkan)
if (-not (Test-Path (Join-Path $BinDir "llama-server.exe"))) {
  $lUrl = Get-LatestAssetUrl "ggml-org/llama.cpp" "llama-.*-bin-win-cpu-x64\.zip$"
  $lZip = Join-Path $TempDir "llama-bin.zip"
  Download-File $lUrl $lZip
  Expand-Archive -Path $lZip -DestinationPath (Join-Path $TempDir "llama") -Force
  Get-ChildItem -Path (Join-Path $TempDir "llama") -Recurse -File | Where-Object { $_.Extension -in ".exe", ".dll" } | ForEach-Object {
    Copy-Item $_.FullName $BinDir -Force
  }
  Write-Host "[OK] Đã cài llama-server.exe vào $BinDir" -ForegroundColor Green
}

# 4. Whisper large-v3-turbo (quantized q5_0 ~574MB)
$WhisperModelDest = Join-Path $ModelsDir "ggml-large-v3-turbo-q5_0.bin"
Download-File "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin" $WhisperModelDest

# 5. Translation LLM model (4B or 8B GGUF)
if ($ModelSize -eq "8b") {
  $LlmDest = Join-Path $ModelsDir "Qwen3-8B-Q4_K_M.gguf"
  Download-File "https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/main/Qwen3-8B-Q4_K_M.gguf" $LlmDest
} else {
  $LlmDest = Join-Path $ModelsDir "Qwen3-4B-Q4_K_M.gguf"
  Download-File "https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf" $LlmDest
}

Remove-Item -Recurse -Force $TempDir -ErrorAction SilentlyContinue
Write-Host "`nHoàn tất! Thư mục $LocalDir đã sẵn sàng để chạy Offline (có thể copy qua USB sang máy không mạng)." -ForegroundColor Green
