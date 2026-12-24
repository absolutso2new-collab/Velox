import { Lang } from "./types";

export const dict: Record<Lang, Record<string, string>> = {
  ru: {
    heroTitle: "Сжать видео",
    heroSub: "Локально на твоём ПК — без лимита размера и потери качества",
    pickFile: "Выберите файл",
    addMore: "Добавить ещё",
    sameFolder: "compressions_video",
    recentTitle: "Недавние видео",
    clearRecent: "Очистить",
    origSize: "Оригинальный размер",
    estSize: "Ожидаемый размер",
    tierBasic: "Базовое",
    tierBasicDesc: "Средний размер, максимальное качество (VMAF 95)",
    tierStrong: "Сильное",
    tierStrongDesc: "Наименьший размер для отправки (VMAF 88)",
    tierSuper: "Супер",
    tierSuperTag: "FREE",
    tierSuperDesc: "Маленький размер, высокое качество (AV1 · VMAF 92)",
    audioLabel: "Звуковая дорожка:",
    audioKeep: "Не менять",
    audioOpus: "Сжать (Opus 128k)",
    audioAac: "Совместимый (AAC 128k)",
    audioRemove: "Удалить",
    proSettings: "Настройки",
    compress: "Сжать",
    cancel: "Отменить",
    compressing: "Сжатие",
    openVideo: "Открыть с помощью",
    showFolder: "В папке",
    compressMore: "Сжать ещё",
    probeFailed: "Не удалось открыть файл",
    encoder: "Кодировщик",
    targetMb: "Точный размер (МБ, 0 = авто)",
    resolution: "Разрешение",
    orig: "Оригинал",
    fps: "FPS",
    container: "Контейнер",
    keepMeta: "Сохранить метаданные",
    ffmpegMissing: "FFmpeg не найден",
    installFfmpeg: "Установить FFmpeg",
    installing: "Установка...",
    statusRight: "Offline / w3ritt",
  },
  en: {
    heroTitle: "Compress Video",
    heroSub: "100% local on your PC — no file size limits, lossless-like quality",
    pickFile: "Choose file",
    addMore: "Add more",
    sameFolder: "compressions_video",
    recentTitle: "Recent videos",
    clearRecent: "Clear",
    origSize: "Original size",
    estSize: "Estimated size",
    tierBasic: "Basic",
    tierBasicDesc: "Medium size, highest visual quality (VMAF 95)",
    tierStrong: "Strong",
    tierStrongDesc: "Smallest file size for sharing (VMAF 88)",
    tierSuper: "Super",
    tierSuperTag: "FREE",
    tierSuperDesc: "Small file size, high quality (AV1 · VMAF 92)",
    audioLabel: "Audio track:",
    audioKeep: "Keep original",
    audioOpus: "Compress (Opus 128k)",
    audioAac: "Compatible (AAC 128k)",
    audioRemove: "Remove",
    proSettings: "Settings",
    compress: "Compress",
    cancel: "Cancel",
    compressing: "Compressing",
    openVideo: "Open with...",
    showFolder: "Show in folder",
    compressMore: "Compress another",
    probeFailed: "Failed to read file",
    encoder: "Encoder",
    targetMb: "Exact size (MB, 0 = auto)",
    resolution: "Resolution",
    orig: "Original",
    fps: "FPS",
    container: "Container",
    keepMeta: "Keep metadata",
    ffmpegMissing: "FFmpeg not found",
    installFfmpeg: "Install FFmpeg",
    installing: "Installing...",
    statusRight: "Offline / w3ritt",
  },
};

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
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
