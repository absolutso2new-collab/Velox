import { Lang } from "./types";

export const dict: Record<Lang, Record<string, string>> = {
  ru: {
    addVideos: "Добавить видео",
    clearDone: "Очистить готовые",
    clearAll: "Очистить",
    sameFolder: "Рядом с исходником",
    colFile: "Файл",
    colSpecs: "Параметры",
    colSize: "Размер",
    colStatus: "Статус",
    emptyTitle: "Перетащите видеофайлы",
    emptyTooltip: "Прямой стриминг с диска без загрузки в ОЗУ — файлы до 100+ ГБ",
    pipeStream: "Поток",
    pipeStreamVal: "Диск / 100+ ГБ",
    pipeEngine: "Движок",
    pipeProfile: "Профиль",
    secMode: "Режим сжатия",
    modeVmaf: "VMAF",
    modeQuality: "CRF",
    modeSize: "Размер",
    vmafTooltip: "Автоподбор минимального битрейта под целевой индекс качества Netflix VMAF",
    vmafIndistinguishable: "95 Точный",
    vmafBalanced: "92 Баланс",
    vmafCompact: "88 Компакт",
    vmafTarget: "Индекс VMAF",
    crfStudio: "20 Студия",
    crfBalance: "26 Баланс",
    crfCompact: "32 Компакт",
    crfUltra: "38 Ультра",
    crfLabel: "Фактор CRF",
    crfTooltip: "Ниже значение — выше качество и больше размер файла",
    targetMbLabel: "Целевой размер (МБ)",
    secEncoder: "Кодировщик",
    speed: "Приоритет",
    speedFast: "Быстро",
    speedBalanced: "Баланс",
    speedMax: "Макс",
    secOutput: "Вывод",
    resolution: "Разрешение",
    orig: "Оригинал",
    fps: "FPS",
    audio: "Аудио",
    audioCopy: "Копия",
    audioNone: "Без звука",
    container: "Контейнер",
    keepMeta: "Сохранить метаданные",
    compressBtn: "Сжать",
    stopBtn: "Остановить",
    savedTotal: "Экономия",
    trim: "Обрезать",
    openFile: "Открыть",
    showInFolder: "Папка",
    ffmpegMissingTitle: "FFmpeg не найден",
    installFfmpeg: "Установить FFmpeg",
    installing: "Установка...",
    noVmafNote: "libvmaf недоступен (fallback CRF)",
    statusCpu: "CPU",
    statusRight: "Offline / w3ritt",
  },
  en: {
    addVideos: "Add Videos",
    clearDone: "Clear Done",
    clearAll: "Clear",
    sameFolder: "Same as source",
    colFile: "File",
    colSpecs: "Specs",
    colSize: "Size",
    colStatus: "Status",
    emptyTitle: "Drop video files",
    emptyTooltip: "Direct disk streaming with near-zero RAM — supports 100+ GB files",
    pipeStream: "I/O Mode",
    pipeStreamVal: "Disk / 100+ GB",
    pipeEngine: "Engine",
    pipeProfile: "Profile",
    secMode: "Compression Mode",
    modeVmaf: "VMAF",
    modeQuality: "CRF",
    modeSize: "Size",
    vmafTooltip: "Binary-searches the smallest bitrate that meets target Netflix VMAF",
    vmafIndistinguishable: "95 Exact",
    vmafBalanced: "92 Balanced",
    vmafCompact: "88 Compact",
    vmafTarget: "Target VMAF",
    crfStudio: "20 Studio",
    crfBalance: "26 Balance",
    crfCompact: "32 Compact",
    crfUltra: "38 Ultra",
    crfLabel: "CRF Value",
    crfTooltip: "Lower value means higher quality and larger output size",
    targetMbLabel: "Target Size (MB)",
    secEncoder: "Encoder",
    speed: "Preset",
    speedFast: "Fast",
    speedBalanced: "Balanced",
    speedMax: "Max",
    secOutput: "Output",
    resolution: "Resolution",
    orig: "Original",
    fps: "FPS",
    audio: "Audio",
    audioCopy: "Copy",
    audioNone: "None",
    container: "Container",
    keepMeta: "Keep metadata",
    compressBtn: "Compress",
    stopBtn: "Stop",
    savedTotal: "Saved",
    trim: "Trim",
    openFile: "Play",
    showInFolder: "Reveal",
    ffmpegMissingTitle: "FFmpeg not found",
    installFfmpeg: "Install FFmpeg",
    installing: "Installing...",
    noVmafNote: "libvmaf unavailable (CRF fallback)",
    statusCpu: "CPU",
    statusRight: "Offline / w3ritt",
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
