<p align="center">
  <img src="docs/icon.png" width="128" height="128" alt="Velox Icon" />
</p>

<h1 align="center">Velox</h1>

<p align="center">
  <strong>Локальный студийный сжиматель видео — AV1 · HEVC · Умный VMAF · Без лимитов размера</strong><br />
  Сжимай видео в 5–7× (например, 500 МБ → 75–100 МБ) почти без потери качества, 100% офлайн.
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

## Возможности
- **Файлы любого веса (10, 50, 100+ ГБ):** Нативный Rust + Tauri v2 стримит видео напрямую с диска через FFmpeg — без загрузки в ОЗУ и без лимитов.
- **Умный VMAF-автоподбор:** Выбираешь целевое качество для глаза (`VMAF 95` — неотличимо от оригинала, `92` — баланс 5–7×, `88` — компакт). Velox сам тестирует фрагменты видео и находит минимальный битрейт без «мыла».
- **Автодетект GPU:** При запуске сам проверяет и подключает **AMD AMF (AV1 / HEVC / H.264)**, **NVIDIA NVENC**, **Intel QSV**, а на CPU — **SVT-AV1 10-bit** и **x265 10-bit**.
- **3 режима сжатия:** Умный VMAF, Качество (CRF/QP) и Точный размер (8 / 25 / 50 / 100 / 500 МБ или своё значение).
- **Пакетная очередь и обрезка:** Закидывай пачку видео, подрезай начало/конец, меняй разрешение/FPS/аудио (Opus / AAC / Copy) и смотри реальную экономию `До → После`.
- **Установка FFmpeg в 1 клик:** Если на ПК нет FFmpeg, Velox сам скачает официальную сборку одной кнопкой. 0 телеметрии, 100% офлайн.

## Скачать
Готовый установщик (`Velox-1.0.0-x64-setup.exe`) и портативный `Velox.exe` — в разделе [Releases](https://github.com/absolutso2new-collab/Velox/releases).

## Сборка из исходников
```bash
npm install
npx tauri build
```

## Лицензия
MIT © w3ritt
