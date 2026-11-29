@echo off
setlocal
cd /d "%~dp0.."

if not exist ".image-tools" (
  echo Run scripts\setup_image_generator.bat first.
  pause
  exit /b 1
)

set "SD_SERVER="
if exist ".image-tools\sd-cuda\sd-server.exe" set "SD_SERVER=.image-tools\sd-cuda\sd-server.exe"
if not defined SD_SERVER for /f "delims=" %%f in ('dir /s /b ".image-tools\sd-server.exe" 2^>nul') do if not defined SD_SERVER set "SD_SERVER=%%f"
set "MODEL=models\sdxl-turbo\sd_xl_turbo_1.0_fp16.safetensors"

rem A local model on the same GPU keeps ~4 GiB of VRAM busy. Quantize the
rem image weights to q8_0 (visually lossless at 6 steps) and cap the server so
rem SDXL and the model fit together on an 8 GB laptop GPU. Without the rule the
rem fp16 model wants ~6.6 GB; CUDA fails to allocate its compute buffer and
rem /api/recipe-image returns HTTP 500 ("generate_image returned no results").
set "MAX_VRAM=2"

if not defined SD_SERVER (
  echo Run scripts\setup_image_generator.bat first.
  pause
  exit /b 1
)
if not exist "%MODEL%" (
  echo Run scripts\setup_image_generator.bat first.
  pause
  exit /b 1
)

echo Starting SDXL-Turbo on http://127.0.0.1:7860 ...
"%SD_SERVER%" -m "%MODEL%" --listen-ip 127.0.0.1 --listen-port 7860 --steps 6 --cfg-scale 1 --sampling-method euler_a --vae-tiling --offload-to-cpu --max-vram %MAX_VRAM% --tensor-type-rules "^vae\.=f16,model\.=q8_0"
pause
