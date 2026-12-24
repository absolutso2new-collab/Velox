export interface EncoderInfo {
  id: string;
  label: string;
  codec: "av1" | "hevc" | "h264" | string;
  hw: boolean;
  vendor: string;
}

export interface SystemCapabilities {
  ffmpeg_found: boolean;
  ffmpeg_path: string;
  ffprobe_path: string;
  ffmpeg_version: string;
  has_vmaf: boolean;
  cpu_threads: number;
  encoders: EncoderInfo[];
  recommended_encoder: string;
  recommended_tier: string;
  recommended_audio: string;
  default_output_dir: string;
}

export interface RecentItem {
  id: string;
  fileName: string;
  outputPath: string;
  inputBytes: number;
  outputBytes: number;
  savedPercent: number;
  vmaf?: number | null;
  createdAt: number;
}

export interface VideoInfo {
  path: string;
  file_name: string;
  size_bytes: number;
  duration_sec: number;
  width: number;
  height: number;
  fps: number;
  video_codec: string;
  audio_codec: string;
  bitrate_kbps: number;
  audio_bitrate_kbps: number;
  rotation: number;
  is_hdr: boolean;
  thumbnail_data_url?: string | null;
}

export interface ProgressEvent {
  id: string;
  stage: "vmaf_tuning" | "encoding" | "done" | "cancelled" | "error";
  detail: string;
  percent: number;
  speed: string;
  eta_sec: number;
  current_size_bytes: number;
  chosen_crf?: number | null;
  measured_vmaf?: number | null;
}

export interface CompressResult {
  id: string;
  output_path: string;
  input_size_bytes: number;
  output_size_bytes: number;
  saved_percent: number;
  elapsed_sec: number;
  chosen_crf?: number | null;
  measured_vmaf?: number | null;
}

export interface QueueItem {
  id: string;
  info: VideoInfo;
  status: "queued" | "running" | "done" | "error" | "cancelled";
  progress?: ProgressEvent;
  result?: CompressResult;
  error?: string;
  trimStart: number;
  trimEnd: number;
}

export type Lang = "ru" | "en";
