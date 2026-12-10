#!/usr/bin/env python3
"""为复试房间工作流抽取“试演证据帧”。

证据帧直接取自 media/originals/ 下已烧录帧码的样片，按精确帧号抽取
（生成器中第 n 帧烧录的时点为 t=n/30，帧码条即帧号），再缩放到 1280x720
并以较高质量 JPEG 输出——浏览器端把图片 drawImage 回 1920x1080 画布后仍可
解码帧码（与 web/src/framecode.ts、e2e/rooms-verify.ts 同一规范）。

目录/文件名/帧号契约与 server/src/seed.ts 的 EVIDENCE_CATALOG 必须一致：
  media/room-evidence/<appointmentId>/<file>  ->  /media/room-evidence/...

用法：
  .venv/bin/python media-gen/make_room_evidence.py          # 抽取全部
  EVIDENCE_WIDTH=1920 EVIDENCE_QV=2 .venv/bin/python ...    # 可调参数
"""
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MEDIA = ROOT / "media"

WIDTH = int(os.environ.get("EVIDENCE_WIDTH", "1280"))
QV = os.environ.get("EVIDENCE_QV", "4")  # ffmpeg mjpeg 质量档（2=最好，31=最差）

# appointmentId -> 源样片 + 证据项（seq, 帧号, 输出文件名）
CATALOG = {
    "apt-101-a": {
        "source": "sub-xiake-a1-v1",
        "items": [
            (1, 7515, "e1-250.5.jpg"),   # 04:10.500 饮酒入喉
            (2, 7530, "e2-251.0.jpg"),   # 04:11.000 掷杯于地
            (3, 4020, "e3-134.0.jpg"),   # 02:14.000 收剑调息
        ],
    },
    "apt-102-b": {
        "source": "sub-xiake-a2-v1",
        "items": [
            (1, 7500, "e1-250.0.jpg"),   # 04:10.000 举杯邀月
            (2, 7515, "e2-250.5.jpg"),   # 04:10.500 饮酒入喉
            (3, 7530, "e3-251.0.jpg"),   # 04:11.000 掷杯于地
        ],
    },
}


def ffmpeg_exe() -> str:
    env = os.environ.get("FFMPEG_BIN")
    if env:
        return env
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return "ffmpeg"


def extract_frame(ff: str, src: Path, frame_no: int, out: Path) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    vf = f"select=eq(n\\,{frame_no}),scale={WIDTH}:-2"
    cmd = [
        ff, "-y", "-loglevel", "error", "-i", str(src),
        "-vf", vf, "-vframes", "1", "-q:v", QV, str(out),
    ]
    subprocess.run(cmd, check=True)


def main() -> int:
    ff = ffmpeg_exe()
    done = 0
    for appt, spec in CATALOG.items():
        src = MEDIA / "originals" / f"{spec['source']}.mp4"
        if not src.exists():
            print(f"[evidence] 缺少源样片 {src}，跳过 {appt}（请先运行 generate_samples.py）", flush=True)
            continue
        for _seq, frame_no, name in spec["items"]:
            out = MEDIA / "room-evidence" / appt / name
            if out.exists() and out.stat().st_size > 1024:
                print(f"[evidence] 已存在，复用 {out.relative_to(ROOT)} ({out.stat().st_size/1024:.0f} KiB)", flush=True)
                done += 1
                continue
            extract_frame(ff, src, frame_no, out)
            print(f"[evidence] {appt} frame={frame_no} -> {out.relative_to(ROOT)} "
                  f"({out.stat().st_size/1024:.0f} KiB, {WIDTH}px q{QV})", flush=True)
            done += 1
    print(f"[evidence] 完成 {done} 条证据帧，目录 {MEDIA / 'room-evidence'}", flush=True)
    return 0 if done > 0 else 1


if __name__ == "__main__":
    sys.exit(main())
