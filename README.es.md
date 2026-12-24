<p align="center">
  <img src="docs/icon.png" width="128" height="128" alt="Velox Icon" />
</p>

<h1 align="center">Velox</h1>

<p align="center">
  <strong>Compresor de video local de estudio — AV1 · HEVC · VMAF inteligente · Sin límites de tamaño</strong><br />
  Reduce videos de 500 MB a 75–100 MB sin pérdida visible de calidad, 100% sin conexión.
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

## Características
- **Sin límites de tamaño (10 GB, 50 GB, 100+ GB):** Backend nativo en Rust + Tauri v2 con streaming directo desde disco.
- **Autoajuste VMAF inteligente:** Elige calidad perceptual (`VMAF 95` / `92` / `88`) y Velox calcula el bitrate mínimo sin pérdida visible.
- **Aceleración por GPU automática:** Detecta **AMD AMF**, **NVIDIA NVENC**, **Intel QSV** (AV1 / HEVC / H.264) y **SVT-AV1 10-bit** en CPU.
- **3 modos:** VMAF inteligente, Calidad (CRF/QP) y Tamaño exacto en MB.
- **Cola por lotes y recorte:** Recorta inicio/fin, ajusta resolución/FPS/audio e instala FFmpeg con 1 clic.

## Descarga
Descarga el instalador o versión portátil desde [GitHub Releases](https://github.com/absolutso2new-collab/Velox/releases).

## Licencia
MIT © w3ritt
