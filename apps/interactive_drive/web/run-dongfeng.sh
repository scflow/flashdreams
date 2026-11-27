#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../../.."

export CUDA_DEVICE_ORDER=PCI_BUS_ID CUDA_VISIBLE_DEVICES=1,2,3
export CUDA_HOME=/usr/local/cuda-13.0 TORCH_CUDA_ARCH_LIST=8.0
export PATH="$PWD/.venv/bin:$CUDA_HOME/bin:$PATH"
export LD_LIBRARY_PATH="$CUDA_HOME/lib64:${LD_LIBRARY_PATH:-}"
export HF_HOME="$PWD/.cache/huggingface" HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
export FLASHDREAMS_CACHE_DIR="$PWD/.cache/flashdreams" TORCH_EXTENSIONS_DIR="$PWD/.cache/torch_extensions"
export TORCHINDUCTOR_CACHE_DIR="$PWD/.cache/torchinductor" TRITON_CACHE_DIR="$PWD/.cache/triton"
export TMPDIR="$PWD/.cache/tmp" MPLCONFIGDIR="$PWD/.cache/dfe2e-direction/mpl"
export OMP_NUM_THREADS=3 OPENBLAS_NUM_THREADS=1 TOKENIZERS_PARALLELISM=false MAX_JOBS=4
export COSMOS3_NANO_SIM_AUTO_TENSOR_PARALLEL=1

mode=${1:-web}
views=${2:-6}
source_id=${3:-3c5576df}
steps=${4:-4}
model_fps=${5:-}
case "$steps" in 1|2|4) ;; *) echo '降噪步数仅支持 1、2 或 4' >&2; exit 2 ;; esac
case "$mode" in
  web|mp4) ;;
  *) printf 'Usage: %s [web|mp4] [1|4|6] [source_id] [1|2|4 denoise steps] [10|30 model FPS]\n' "$0" >&2; exit 2 ;;
esac
case "$views" in
  1|4|6) ;;
  *) printf 'Supported camera presets are --views 1, 4 or 6.\n' >&2; exit 2 ;;
esac
package="$PWD/artifacts/dfe2e-wsm-windows-20261126-timed"
selection=$(python - "$package/index.json" "$source_id" <<'PY'
import json
import sys
from pathlib import Path

index = Path(sys.argv[1])
official = index.with_name("official-scenes.json")
rows = json.loads(index.read_text())
if official.is_file():
    rows.extend(json.loads(official.read_text()))
scenes = {row["source"]: row for row in rows}
if sys.argv[2] not in scenes:
    sys.exit("Unknown scene. Available IDs: " + ", ".join(scenes))
scene = scenes[sys.argv[2]]
fps = scene.get("fps", 10)
opening_frames = scene.get("opening_frames", 1)
if fps not in (10, 30) or opening_frames not in (1, 5):
    sys.exit("Unsupported scene FPS or opening frame count")
print(scene["clip_id"], fps, opening_frames)
PY
)
read -r clip fps opening_frames <<< "$selection"
model_fps=${model_fps:-$fps}
case "$model_fps" in 10|30) ;; *) echo '模型条件帧率仅支持 10 或 30 FPS' >&2; exit 2 ;; esac
scene="$package/scenes/$clip"
mkdir -p "$PWD/artifacts/dfe2e-3gpu-smoke"
if [[ -n ${FLASHDREAMS_LAUNCH_DIR:-} ]]; then
  exec 9>"$PWD/artifacts/dfe2e-3gpu-smoke/launcher.lock"
  flock -n 9 || { echo '已有首页启动的仿真占用三张卡' >&2; exit 1; }
fi
out=$(mktemp -d "$PWD/artifacts/dfe2e-3gpu-smoke/run-XXXXXXXX")
printf 'Scene: %s (%s)\nModel: %s FPS, opening: %s photos per camera, playback: %s FPS\nOutput: %s\n' "$source_id" "$clip" "$model_fps" "$opening_frames" "$fps" "$out"
if [[ "$mode" == web ]]; then
  runtime=(--mode webrtc --host 127.0.0.1 --port 8089)
  app=(--web-ui --live-camera-previews --ui-fps "$fps" --present-camera camera_front_wide_120fov --direct-steering)
else
  runtime=(--mode mp4 --output-path "$out/drive.mp4" --backpressure-mode block --presentation-mode on_demand)
  app=(--no-ui --total-blocks 8)
fi
exec > >(tee "$out/run.log") 2>&1
exec torchrun --standalone --nproc-per-node=3 --no-python \
  flashdreams-run-v2 interactive-drive-cosmos3-nano-sim-auto \
  "${runtime[@]}" --fps "$fps" --timeout unbound -- \
  --checkpoint "$PWD/Cosmos3-Nano-Sim-Auto/model.safetensors.index.json" \
  --scene "$scene" --views "$views" --fps "$fps" --parallel-decode \
  --model-fps "$model_fps" --opening-frames "$opening_frames" \
  "${app[@]}" --world-model-seed 42 --compile-denoise off --denoise-steps "$steps"
