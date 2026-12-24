import { Lang } from "./types";

export const dict: Record<Lang, Record<string, string>> = {
  ru: {
    subtitle: "Локальное сжатие видео · AV1 · HEVC · VMAF",
    dropTitle: "Перетащи видео сюда",
    dropSub: "Любой размер — хоть 10 ГБ, хоть 100+ ГБ. Прямой стриминг с диска без загрузки в ОЗУ.",
    pickFiles: "Выбрать видео",
    addMore: "Добавить ещё",
    clearDone: "Очистить готовые",
    clearAll: "Очистить всё",
    outputFolder: "Папка сохранения",
    sameFolder: "Рядом с исходником",
    modeVmaf: "Умный VMAF",
    modeQuality: "Качество",
    modeSize: "Точный размер",
    vmafHint: "Автоподбор минимального битрейта под целевое качество глаз (Netflix VMAF)",
    vmafIndistinguishable: "Неотличимо (95)",
    vmafBalanced: "Баланс 5–7× (92)",
    vmafCompact: "Компакт (88)",
    vmafTarget: "Целевой VMAF",
    crfStudio: "Студия",
    crfBalance: "Баланс 5×",
    crfCompact: "Компакт",
    crfUltra: "Ультра",
    crfLabel: "Фактор качества (ниже = выше качество)",
    targetMbLabel: "Целевой размер (МБ)",
    encoder: "Кодек и ускорение",
    speed: "Приоритет",
    speedFast: "Быстро",
    speedBalanced: "Баланс",
    speedMax: "Макс. сжатие",
    resolution: "Разрешение",
    orig: "Оригинал",
    fps: "Кадры (FPS)",
    audio: "Аудио",
    audioCopy: "Без перекодирования",
    audioNone: "Без звука",
    container: "Контейнер",
    keepMeta: "Сохранить метаданные (дата/GPS/теги)",
    compressBtn: "Сжать",
    compressing: "Сжатие...",
    stopBtn: "Остановить",
    savedTotal: "Сэкономлено",
    trim: "Обрезать",
    openFile: "Открыть",
    showInFolder: "В папке",
    queued: "В очереди",
    ffmpegMissingTitle: "FFmpeg не найден на ПК",
    ffmpegMissingDesc: "Velox нужен FFmpeg для сжатия. Установи его одной кнопкой (официальная сборка, ~90 МБ).",
    installFfmpeg: "Установить FFmpeg в 1 клик",
    installing: "Установка...",
    noVmafNote: "libvmaf не обнаружен в этой сборке FFmpeg — режим VMAF автоматически переключится на оптимальный CRF.",
    hwReady: "GPU готов",
    cpuOnly: "CPU режим",
    vmafReady: "VMAF ✓",
    noLimits: "Без лимитов размера · 100% офлайн · 0 телеметрии",
  },
  en: {
    subtitle: "Local Studio Video Compressor · AV1 · HEVC · VMAF",
    dropTitle: "Drop video files here",
    dropSub: "Any size — 10 GB, 50 GB or 100+ GB. Direct disk streaming with near-zero RAM usage.",
    pickFiles: "Select Videos",
    addMore: "Add More",
    clearDone: "Clear Done",
    clearAll: "Clear All",
    outputFolder: "Output Folder",
    sameFolder: "Same as source",
    modeVmaf: "Smart VMAF",
    modeQuality: "Quality",
    modeSize: "Target Size",
    vmafHint: "Auto-tunes the smallest bitrate that preserves perceptual quality (Netflix VMAF)",
    vmafIndistinguishable: "Lossless-like (95)",
    vmafBalanced: "Balanced 5–7× (92)",
    vmafCompact: "Compact (88)",
    vmafTarget: "Target VMAF",
    crfStudio: "Studio",
    crfBalance: "Balance 5×",
    crfCompact: "Compact",
    crfUltra: "Ultra",
    crfLabel: "Quality factor (lower = higher quality)",
    targetMbLabel: "Target Size (MB)",
    encoder: "Encoder & Hardware",
    speed: "Priority",
    speedFast: "Fast",
    speedBalanced: "Balanced",
    speedMax: "Max Compress",
    resolution: "Resolution",
    orig: "Original",
    fps: "Frame Rate",
    audio: "Audio",
    audioCopy: "Stream Copy",
    audioNone: "No Audio",
    container: "Container",
    keepMeta: "Keep metadata (date/tags)",
    compressBtn: "Compress",
    compressing: "Compressing...",
    stopBtn: "Stop",
    savedTotal: "Total saved",
    trim: "Trim",
    openFile: "Play",
    showInFolder: "Folder",
    queued: "Queued",
    ffmpegMissingTitle: "FFmpeg not found",
    ffmpegMissingDesc: "Velox requires FFmpeg. Download and install the official build in one click (~90 MB).",
    installFfmpeg: "Install FFmpeg (1 click)",
    installing: "Installing...",
    noVmafNote: "libvmaf filter not found in this FFmpeg build — VMAF mode will fallback to optimal CRF.",
    hwReady: "GPU Ready",
    cpuOnly: "CPU Mode",
    vmafReady: "VMAF ✓",
    noLimits: "No file size limits · 100% offline · 0 telemetry",
  },
};

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

export function formatTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) return "0:00";
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${m}:${String(r).padStart(2, "0")}`;
}
