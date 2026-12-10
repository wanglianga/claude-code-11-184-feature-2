#!/bin/sh
set -e

# 首次启动且未生成样片时，现场生成 3 份 8 分钟样片（CPU 约需 10-40 分钟）。
# 也可在宿主机预先生成（npm run gen:samples），media/ 目录挂载后自动复用。
if [ ! -f /app/media/.done ]; then
  echo "[entrypoint] 未发现 media/.done，开始生成三份样片…"
  python3 /app/media-gen/generate_samples.py
fi

# 复试房间证据帧（从两份侠客样片精确抽帧，幂等；已存在则复用）。
echo "[entrypoint] 准备复试房间证据帧…"
python3 /app/media-gen/make_room_evidence.py || echo "[entrypoint] 证据帧生成跳过（样片缺失时可稍后手工运行）"

cd /app/server
exec node dist/index.js
