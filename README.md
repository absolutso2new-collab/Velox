<p align="center">
  <img src="docs/icon.png" width="96" height="96" alt="Velox Icon" />
</p>

<h1 align="center">Velox</h1>

<p align="center">
  <strong>Native Windows video compressor in Rust + Tauri v2 — shrink 10–100+ GB videos 4–7× locally with GPU HEVC/AV1 and Netflix VMAF auto-tuning.</strong>
</p>

<p align="center">
  <a href="https://github.com/absolutso2new-collab/Velox/actions/workflows/release.yml"><img src="https://github.com/absolutso2new-collab/Velox/actions/workflows/release.yml/badge.svg" alt="Build Status" /></a>
  <a href="https://github.com/absolutso2new-collab/Velox/releases"><img src="https://img.shields.io/github/v/release/absolutso2new-collab/Velox" alt="Release" /></a>
  <img src="https://img.shields.io/badge/installer-1.8%20MB-2ea44f" alt="Installer Size" />
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License" />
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

## Comparison

| Metric | Velox (Rust + Tauri v2) | HandBrake | Online Compressors |
| :--- | :--- | :--- | :--- |
| **Installer size** | **1.8 MB** | ~25 MB | N/A (upload required) |
| **Idle RAM** | **~38 MB** | ~110 MB | ~250+ MB (browser tab) |
| **Max file size** | **Unlimited (100+ GB disk stream)** | Unlimited | 500 MB free / paid cap |
| **Perceptual VMAF auto-tune** | **Built-in (3-step binary search)** | Manual CRF | Fixed presets |
| **Telemetry / Cloud upload** | **Zero (100% offline)** | Zero | Uploads video to servers |

## Core Features
- **Hardware-aware defaults:** Automatically probes **AMD AMF**, **NVIDIA NVENC**, **Intel QSV** (HEVC `hvc1` / AV1 / H.264) and CPU threads (`SVT-AV1 10-bit` / `x265`) to pick the fastest compatible encoder on startup.
- **3-tier simplicity + Pro drawer:** Choose **Basic** (`VMAF 95`), **Strong** (`VMAF 88`), or **Super** (`VMAF 92`) with live estimated size & savings %, or expand Settings for exact MB target, resolution, FPS, container, and trim.
- **Hardware-accelerated pipeline:** Uses `-hwaccel auto` decoding with clean CPU fallback and 3-step `libvmaf` (`n_subsample=8`) tuning.
- **Direct disk streaming:** Handles 10 GB, 50 GB, and 100+ GB recordings without loading files into RAM; concurrent `stderr` draining prevents pipe deadlocks.
- **One-click FFmpeg setup:** Uses local `ffmpeg`/`ffprobe` or downloads the official Windows build into `%LOCALAPPDATA%\Velox\bin` on demand.

## Install
1. **GitHub Releases (CI-built + SHA256SUMS):** Download `Velox_*_x64-setup.exe` or `Velox_*_x64_Portable.zip` from [Releases](https://github.com/absolutso2new-collab/Velox/releases).
2. **Build from source:**
```bash
git clone https://github.com/absolutso2new-collab/Velox.git
cd Velox
npm ci
npx tauri build
```

## Security & Architecture
- **Reproducible CI builds:** Every release binary and `SHA256SUMS.txt` is built publicly from this repository via [.github/workflows/release.yml](.github/workflows/release.yml) on GitHub's `windows-latest` runner.
- **Zero telemetry & network transparency:** Velox makes **zero outbound network requests** during normal operation. The only optional network action is the explicit user-triggered "Install FFmpeg" button, which downloads the official Gyan FFmpeg archive via Windows `curl.exe` into `%LOCALAPPDATA%\Velox\bin`.
- **Clean process & temp lifecycle:** Active `ffmpeg.exe` child processes are terminated automatically on cancel or window close, and temporary VMAF sample directories (`%TEMP%\velox_vmaf_*`) are cleaned up via RAII guards and on startup.

## License
MIT © w3ritt
