<p align="center">
  <img src="docs/icon.png" width="128" height="128" alt="Velox Icon" />
</p>

<h1 align="center">Velox</h1>

<p align="center">
  <strong>本地工作室级视频压缩器 — AV1 · HEVC · 智能 VMAF · 无文件大小限制</strong><br />
  将 500 MB 视频无感压缩至 75–100 MB，100% 离线运行，零遥测。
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

## 核心特性
- **支持 10 GB / 50 GB / 100+ GB 超大文件：** 原生 Rust + Tauri v2 直接从磁盘流式处理，极低内存占用。
- **智能 VMAF 自动调优：** 选择目标视觉质量（`VMAF 95` / `92` / `88`），自动采样并二分搜索最佳 CRF/QP。
- **硬件加速自动检测：** 支持 **AMD AMF**、**NVIDIA NVENC**、**Intel QSV**（AV1 / HEVC / H.264）及 **SVT-AV1 10-bit** CPU 编码。
- **三种模式：** 智能 VMAF、画质优先 (CRF)、精确目标体积（8 / 25 / 50 / 100 / 500 MB）。
- **批量队列与片段裁剪：** 支持多文件批处理、首尾裁剪、分辨率/帧率/音频调节，一键安装 FFmpeg。

## 下载
前往 [GitHub Releases](https://github.com/absolutso2new-collab/Velox/releases) 下载 Windows 安装程序或便携版。

## 开源协议
MIT © w3ritt
