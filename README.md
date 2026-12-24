<p align="center">
  <img src="docs/icon.png" width="128" height="128" alt="Velox Icon" />
</p>

<h1 align="center">Velox</h1>

<p align="center">
  <strong>Local Studio Video Compressor — AV1 · HEVC · Smart VMAF Auto-Tune · No File Size Limits</strong><br />
  Shrink 500 MB videos down to 75–100 MB with virtually zero visible quality loss, 100% offline.
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.ru.md">Русский</a> ·
  <a href="README.zh.md">中文</a> ·
  <a href="README.es.md">Español</a>
</p>

<p align="center">
  <img src="docs/tour.gif" alt="Velox Demo" width="840" />
</p>

## Why Velox?
- **No size limits (10 GB, 50 GB, 100+ GB):** Native Rust + Tauri v2 backend streams directly from disk via FFmpeg — near-zero RAM usage.
- **Smart VMAF Auto-Tune:** Pick a perceptual quality target (`VMAF 95` lossless-like, `92` balanced 5–7×, `88` compact). Velox samples your video and binary-searches the smallest possible bitrate that preserves eye-level quality.
- **Auto Hardware Acceleration:** Automatically probes and enables **AMD AMF (AV1 / HEVC / H.264)**, **NVIDIA NVENC**, **Intel QSV**, plus **SVT-AV1 10-bit** & **x265 10-bit** on CPU.
- **3 Compression Modes:** Smart VMAF, Instant Quality (CRF/QP), and Exact Target Size (8 / 25 / 50 / 100 / 500 MB or custom).
- **Batch Queue & Built-in Trim:** Drag & drop dozens of videos, trim start/end, adjust resolution/FPS/audio (Opus / AAC / Copy), and see exact `Before → After` savings.
- **One-Click FFmpeg Setup:** Automatically detects local FFmpeg or downloads the official build in one click. 100% offline, zero telemetry.

## Download
Grab the latest installer (`Velox-1.0.0-x64-setup.exe`) or portable executable from [GitHub Releases](https://github.com/absolutso2new-collab/Velox/releases).

## Build from Source
```bash
npm install
npx tauri build
```

## License
MIT © w3ritt
