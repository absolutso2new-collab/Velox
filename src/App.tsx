import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import {
  Download,
  Film,
  FolderOpen,
  Play,
  Plus,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { dict, formatBytes, formatTime } from "./i18n";
import {
  CompressResult,
  Lang,
  ProgressEvent,
  QueueItem,
  RecentItem,
  SystemCapabilities,
  VideoInfo,
} from "./types";

const RECENT_STORAGE_KEY = "velox_recent_v1";

function loadRecent(): RecentItem[] {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 30) : [];
  } catch {
    return [];
  }
}

function saveRecent(items: RecentItem[]) {
  try {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(items.slice(0, 30)));
  } catch {
    // ignore storage quota errors
  }
}

const VIDEO_EXTS = [
  "mp4",
  "mkv",
  "mov",
  "avi",
  "webm",
  "m4v",
  "ts",
  "mts",
  "flv",
  "wmv",
  "mpg",
  "mpeg",
];

type Tier = "basic" | "strong" | "super";

function VeloxMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2.2 3H5.1L8 10.6L10.9 3H13.8L9.35 13.5H6.65L2.2 3Z" fill="#F1F2F4" />
    </svg>
  );
}

function estimateCompressedBytes(
  info: VideoInfo,
  tier: Tier,
  targetMb: number,
  resolution: string,
  trimRatio = 1
): { bytes: number; savedPct: number } {
  const orig = Math.max(1, info.size_bytes);
  if (Number.isFinite(targetMb) && targetMb > 0) {
    const bytes = Math.round(targetMb * 1024 * 1024);
    const pct = Math.round((1 - bytes / orig) * 100);
    return { bytes, savedPct: pct };
  }
  const codec = info.video_codec.toLowerCase();
  const alreadyModern = codec.includes("av1") || codec.includes("hevc") || codec.includes("h265");
  let ratio = tier === "basic" ? 0.44 : tier === "super" ? 0.24 : 0.16;
  if (alreadyModern) ratio = Math.min(0.85, ratio * 1.45);
  const shortSide = Math.min(info.width || 9999, info.height || 9999);
  if (resolution === "1080" && shortSide > 1080) ratio *= 0.62;
  if (resolution === "720" && shortSide > 720) ratio *= 0.48;
  ratio *= Math.max(0.05, Math.min(1, trimRatio));
  const bytes = Math.max(1024 * 64, Math.min(orig, Math.round(orig * ratio)));
  const savedPct = Math.max(0, Math.min(95, Math.round((1 - bytes / orig) * 100)));
  return { bytes, savedPct };
}

function folderLabel(dir: string, fallback: string): string {
  if (!dir) return fallback;
  const cleaned = dir.replace(/[\\/]+$/, "");
  return cleaned.split(/[\\/]/).pop() || cleaned || fallback;
}

export default function App() {
  const [lang, setLang] = useState<Lang>("ru");
  const t = dict[lang];

  const [caps, setCaps] = useState<SystemCapabilities | null>(null);
  const [installingFf, setInstallingFf] = useState(false);
  const [installMsg, setInstallMsg] = useState("");
  const [probeError, setProbeError] = useState<string>("");

  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [recent, setRecent] = useState<RecentItem[]>(() => loadRecent());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isRunning, setIsRunning] = useState(false);

  const runningRef = useRef(false);
  const cancelRef = useRef(false);
  const ffmpegFoundRef = useRef(false);
  const pickingRef = useRef(false);

  const [tier, setTier] = useState<Tier>("super");
  const [audioMode, setAudioMode] = useState<string>("copy");
  const [showPro, setShowPro] = useState<boolean>(false);

  const [encoder, setEncoder] = useState<string>("libsvtav1");
  const [targetMb, setTargetMb] = useState<number>(0);
  const [resolution, setResolution] = useState<string>("orig");
  const [fps, setFps] = useState<string>("orig");
  const [container, setContainer] = useState<string>("mp4");
  const [keepMetadata, setKeepMetadata] = useState<boolean>(true);
  const [outputDir, setOutputDir] = useState<string>("");

  useEffect(() => {
    ffmpegFoundRef.current = Boolean(caps?.ffmpeg_found);
  }, [caps]);

  useEffect(() => {
    let alive = true;
    invoke<SystemCapabilities>("detect_capabilities")
      .then((c) => {
        if (!alive) return;
        setCaps(c);
        if (c.recommended_encoder) setEncoder(c.recommended_encoder);
        if (
          c.recommended_tier === "basic" ||
          c.recommended_tier === "strong" ||
          c.recommended_tier === "super"
        ) {
          setTier(c.recommended_tier);
        }
        if (c.recommended_audio) setAudioMode(c.recommended_audio);
      })
      .catch(() => {
        if (!alive) return;
        setCaps({
          ffmpeg_found: false,
          ffmpeg_path: "",
          ffprobe_path: "",
          ffmpeg_version: "",
          has_vmaf: false,
          cpu_threads: 4,
          encoders: [],
          recommended_encoder: "libx264",
          recommended_tier: "basic",
          recommended_audio: "copy",
          default_output_dir: "",
        });
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        !e.repeat &&
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === "o" &&
        !runningRef.current &&
        ffmpegFoundRef.current
      ) {
        e.preventDefault();
        pickVideos();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    let disposed = false;

    const unlistenProgress = listen<ProgressEvent>("velox-progress", (e) => {
      if (disposed) return;
      const ev = e.payload;
      setQueue((prev) =>
        prev.map((item) => (item.id === ev.id ? { ...item, progress: ev } : item))
      );
    });

    const unlistenInstall = listen<string>("velox-ffmpeg-install", (e) => {
      if (disposed) return;
      setInstallMsg(e.payload);
    });

    const unlistenDrop = listen<{ paths?: string[] }>("tauri://drag-drop", (e) => {
      if (disposed) return;
      setIsDragging(false);
      if (runningRef.current || !ffmpegFoundRef.current) return;
      const paths = e.payload?.paths;
      if (paths && paths.length > 0) addPaths(paths);
    });

    const unlistenEnter = listen("tauri://drag-enter", () => {
      if (!disposed && !runningRef.current && ffmpegFoundRef.current) setIsDragging(true);
    });
    const unlistenLeave = listen("tauri://drag-leave", () => {
      if (!disposed) setIsDragging(false);
    });

    return () => {
      disposed = true;
      unlistenProgress.then((f) => f());
      unlistenInstall.then((f) => f());
      unlistenDrop.then((f) => f());
      unlistenEnter.then((f) => f());
      unlistenLeave.then((f) => f());
    };
  }, []);

  async function addPaths(paths: string[]) {
    setProbeError("");
    let lastAddedId: string | null = null;
    for (const p of paths) {
      try {
        const info = await invoke<VideoInfo>("probe_video", { path: p });
        const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const dur = Number.isFinite(info.duration_sec) && info.duration_sec > 0 ? info.duration_sec : 0;
        setQueue((prev) => {
          if (prev.some((x) => x.info.path === info.path && x.status !== "error")) {
            return prev;
          }
          lastAddedId = id;
          return [
            ...prev,
            {
              id,
              info,
              status: "queued",
              trimStart: 0,
              trimEnd: dur > 0 ? Math.ceil(dur) : 0,
            },
          ];
        });
      } catch (err) {
        setProbeError(`${t.probeFailed}: ${String(err)}`);
      }
    }
    if (lastAddedId && !runningRef.current) {
      setActiveId(lastAddedId);
    }
  }

  async function pickVideos() {
    if (pickingRef.current || runningRef.current) return;
    pickingRef.current = true;
    try {
      const selected = await open({
        multiple: true,
        filters: [{ name: "Video", extensions: VIDEO_EXTS }],
      });
      if (!selected) return;
      const list = Array.isArray(selected) ? selected : [selected];
      await addPaths(list);
    } catch (err) {
      setProbeError(String(err));
    } finally {
      pickingRef.current = false;
    }
  }

  async function pickOutputFolder() {
    if (pickingRef.current) return;
    pickingRef.current = true;
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        defaultPath: outputDir || caps?.default_output_dir || undefined,
      });
      if (typeof selected === "string") setOutputDir(selected);
    } catch {
      // ignore dialog cancel
    } finally {
      pickingRef.current = false;
    }
  }

  async function openOutputFolder() {
    try {
      await invoke("open_output_folder", { path: outputDir || null });
    } catch (err) {
      setProbeError(String(err));
    }
  }

  async function handleInstallFfmpeg() {
    setInstallingFf(true);
    setInstallMsg(t.installing);
    try {
      const c = await invoke<SystemCapabilities>("install_ffmpeg");
      setCaps(c);
      if (c.recommended_encoder) setEncoder(c.recommended_encoder);
    } catch (err) {
      setInstallMsg(String(err));
    } finally {
      setInstallingFf(false);
    }
  }

  async function startCompression() {
    if (runningRef.current) return;
    const targets = queue.filter(
      (q) => q.status === "queued" || q.status === "error" || q.status === "cancelled"
    );
    if (targets.length === 0) return;

    runningRef.current = true;
    setIsRunning(true);
    cancelRef.current = false;
    setProbeError("");

    const targetVmaf = tier === "basic" ? 95 : tier === "super" ? 92 : 88;
    const qualityCrf = tier === "basic" ? 24 : tier === "super" ? 28 : 34;
    const speedPreset = tier === "super" ? "max_compression" : "balanced";
    const mode = targetMb > 0 ? "target_size" : caps?.has_vmaf ? "vmaf" : "quality";

    try {
      for (const item of targets) {
        if (cancelRef.current) break;

        setActiveId(item.id);
        setQueue((prev) =>
          prev.map((x) =>
            x.id === item.id
              ? { ...x, status: "running", progress: undefined, error: undefined, result: undefined }
              : x
          )
        );

        try {
          const dur = item.info.duration_sec;
          const trimStartActive = item.trimStart > 0.5;
          const trimEndActive = dur > 2 && item.trimEnd > 0 && item.trimEnd < Math.floor(dur) - 0.5;

          const res = await invoke<CompressResult>("compress_video", {
            req: {
              id: item.id,
              input_path: item.info.path,
              output_dir: outputDir || null,
              encoder,
              mode,
              target_vmaf: targetVmaf,
              quality_crf: qualityCrf,
              target_size_mb: targetMb > 0 ? targetMb : 50,
              speed_preset: speedPreset,
              resolution,
              fps,
              audio_mode: audioMode,
              container,
              trim_start: trimStartActive ? item.trimStart : null,
              trim_end: trimEndActive ? item.trimEnd : null,
              duration_sec: dur,
              width: item.info.width ?? 0,
              height: item.info.height ?? 0,
              audio_bitrate_kbps: item.info.audio_bitrate_kbps ?? 192,
              rotation: item.info.rotation ?? 0,
              keep_metadata: keepMetadata,
            },
          });

          setQueue((prev) =>
            prev.map((x) => (x.id === item.id ? { ...x, status: "done", result: res } : x))
          );
          setRecent((prev) => {
            const outName =
              res.output_path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || item.info.file_name;
            const entry: RecentItem = {
              id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              fileName: outName,
              outputPath: res.output_path,
              inputBytes: res.input_size_bytes,
              outputBytes: res.output_size_bytes,
              savedPercent: res.saved_percent,
              vmaf: res.measured_vmaf,
              createdAt: Date.now(),
            };
            const next = [entry, ...prev.filter((r) => r.outputPath !== res.output_path)].slice(
              0,
              30
            );
            saveRecent(next);
            return next;
          });
        } catch (err) {
          const msg = String(err);
          const isCancel = cancelRef.current || msg.includes("Отменено");
          setQueue((prev) =>
            prev.map((x) =>
              x.id === item.id
                ? {
                    ...x,
                    status: isCancel ? "cancelled" : "error",
                    error: isCancel ? undefined : msg,
                  }
                : x
            )
          );
          if (isCancel) break;
        }
      }
    } finally {
      runningRef.current = false;
      setIsRunning(false);
    }
  }

  async function stopCompression() {
    cancelRef.current = true;
    try {
      await invoke("cancel_compression");
    } catch {
      // ignore if process already exited
    }
  }

  function removeActiveOrReset() {
    if (runningRef.current) {
      stopCompression();
      return;
    }
    if (!activeItem) return;
    const targetId = activeItem.id;
    const remaining = queue.filter((x) => x.id !== targetId);
    setQueue(remaining);
    setActiveId(remaining[0]?.id ?? null);
  }

  const activeItem = useMemo(
    () => queue.find((x) => x.id === activeId) ?? queue[0] ?? null,
    [queue, activeId]
  );

  const activeEncoderInfo = useMemo(
    () => caps?.encoders.find((e) => e.id === encoder),
    [caps, encoder]
  );

  const ffmpegShortVer = useMemo(() => {
    if (!caps?.ffmpeg_version) return "";
    const parts = caps.ffmpeg_version.split(/\s+/);
    const v = parts[2] || parts[1] || "";
    return v.split("-")[0];
  }, [caps]);

  const activeTrimRatio = useMemo(() => {
    if (!activeItem || activeItem.info.duration_sec <= 2) return 1;
    const dur = activeItem.info.duration_sec;
    const end = Math.min(dur, activeItem.trimEnd || dur);
    return Math.max(0.05, Math.min(1, (end - activeItem.trimStart) / dur));
  }, [activeItem]);

  const estimate = useMemo(() => {
    if (!activeItem) return null;
    return estimateCompressedBytes(activeItem.info, tier, targetMb, resolution, activeTrimRatio);
  }, [activeItem, tier, targetMb, resolution, activeTrimRatio]);

  const pendingCount = useMemo(
    () =>
      queue.filter((q) => q.status === "queued" || q.status === "error" || q.status === "cancelled")
        .length,
    [queue]
  );

  const doneCount = useMemo(() => queue.filter((q) => q.status === "done").length, [queue]);

  const safePercent =
    activeItem?.progress && Number.isFinite(activeItem.progress.percent)
      ? Math.max(0, Math.min(100, activeItem.progress.percent))
      : 0;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <VeloxMark />
          <span className="brand-name">Velox</span>
        </div>

        <div className="topbar-right">
          {queue.length > 0 && !isRunning && (
            <button type="button" className="ghost-btn" onClick={pickVideos}>
              <Plus size={14} aria-hidden="true" />
              {t.addMore}
            </button>
          )}
          <button
            type="button"
            className="ghost-btn"
            onClick={openOutputFolder}
            onContextMenu={(e) => {
              e.preventDefault();
              if (!isRunning) pickOutputFolder();
            }}
            title={`${outputDir || caps?.default_output_dir || t.sameFolder}`}
          >
            <FolderOpen size={14} aria-hidden="true" />
            {folderLabel(outputDir, t.sameFolder)}
          </button>
          <button
            type="button"
            className="ghost-btn mono"
            onClick={() => setLang((l) => (l === "ru" ? "en" : "ru"))}
          >
            {lang === "ru" ? "RU" : "EN"}
          </button>
        </div>
      </header>

      {caps && !caps.ffmpeg_found && (
        <div className="notice-bar">
          <div className="notice-text">
            <strong>{t.ffmpegMissing}</strong>
            {installMsg && <span>{installMsg}</span>}
          </div>
          <button
            type="button"
            className="ghost-btn"
            disabled={installingFf}
            onClick={handleInstallFfmpeg}
          >
            <Download size={14} aria-hidden="true" />
            {installingFf ? t.installing : t.installFfmpeg}
          </button>
        </div>
      )}

      <main className={`stage ${isDragging ? "dragging" : ""}`}>
        {!activeItem ? (
          <section className="hero">
            <h1>{t.heroTitle}</h1>
            <p className="hero-sub">{t.heroSub}</p>
            <button
              type="button"
              className="hero-btn"
              disabled={!caps?.ffmpeg_found}
              onClick={pickVideos}
            >
              <Plus size={18} aria-hidden="true" />
              {t.pickFile}
            </button>
            {probeError && <div className="error-box">{probeError}</div>}
            <div className="hero-formats">
              <span>mp4</span>
              <span>mkv</span>
              <span>mov</span>
              <span>avi</span>
              <span>webm</span>
              <span>100+ GB</span>
            </div>

            {recent.length > 0 && (
              <div className="recent-panel">
                <div className="recent-head">
                  <span>
                    {t.recentTitle} ({recent.length})
                  </span>
                  <button
                    type="button"
                    className="recent-clear"
                    onClick={() => {
                      setRecent([]);
                      saveRecent([]);
                    }}
                  >
                    {t.clearRecent}
                  </button>
                </div>
                <div className="recent-list">
                  {recent.map((r) => (
                    <div className="recent-row" key={r.id}>
                      <div className="recent-info">
                        <span className="recent-name" title={r.outputPath}>
                          {r.fileName}
                        </span>
                        <span className="recent-meta">
                          <span>
                            {formatBytes(r.inputBytes)} → {formatBytes(r.outputBytes)}
                          </span>
                          <span className={`recent-pct ${r.savedPercent < 0 ? "worse" : ""}`}>
                            {r.savedPercent >= 0
                              ? `-${r.savedPercent}%`
                              : `+${Math.abs(r.savedPercent)}%`}
                          </span>
                          {r.vmaf != null && r.vmaf > 0 && <span>VMAF {r.vmaf.toFixed(1)}</span>}
                        </span>
                      </div>
                      <div className="recent-actions">
                        <button
                          type="button"
                          className="recent-icon-btn"
                          aria-label={t.openVideo}
                          title={t.openVideo}
                          onClick={() =>
                            invoke("open_video_file", { path: r.outputPath }).catch((e) =>
                              setProbeError(String(e))
                            )
                          }
                        >
                          <Play size={13} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="recent-icon-btn"
                          aria-label={t.showFolder}
                          title={t.showFolder}
                          onClick={() =>
                            invoke("reveal_in_folder", { path: r.outputPath }).catch((e) =>
                              setProbeError(String(e))
                            )
                          }
                        >
                          <FolderOpen size={13} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        ) : (
          <section className="compressor-panel">
            {queue.length > 1 && (
              <div className="batch-strip">
                {queue.map((q) => (
                  <button
                    type="button"
                    key={q.id}
                    className={`batch-tab ${q.id === activeItem.id ? "active" : ""} ${q.status}`}
                    onClick={() => setActiveId(q.id)}
                  >
                    <span className="batch-tab-name">{q.info.file_name}</span>
                    <span className="mono">{formatBytes(q.info.size_bytes)}</span>
                  </button>
                ))}
              </div>
            )}

            <div className="card-head">
              <div className="file-ident">
                <div className="thumb-mini">
                  {activeItem.info.thumbnail_data_url ? (
                    <img src={activeItem.info.thumbnail_data_url} alt="" />
                  ) : (
                    <Film size={15} aria-hidden="true" />
                  )}
                </div>
                <div className="file-title-wrap">
                  <div className="file-title" title={activeItem.info.path}>
                    {activeItem.info.file_name}
                  </div>
                  <div className="file-sub">
                    <span>
                      {activeItem.info.width}×{activeItem.info.height}
                    </span>
                    <span>{Math.round(activeItem.info.fps)}fps</span>
                    <span>{activeItem.info.video_codec.toLowerCase()}</span>
                    <span>{formatTime(activeItem.info.duration_sec)}</span>
                  </div>
                </div>
              </div>

              <div className="size-metrics">
                <div className="metric-col">
                  <span className="metric-label">{t.origSize}</span>
                  <span className="metric-val">{formatBytes(activeItem.info.size_bytes)}</span>
                </div>
                {estimate && activeItem.status !== "done" && (
                  <div className="metric-col">
                    <span className="metric-label">{t.estSize}</span>
                    <span className="metric-val">
                      ~{formatBytes(estimate.bytes)}
                      {estimate.savedPct > 0 && (
                        <span className="pct">(-{estimate.savedPct}%)</span>
                      )}
                    </span>
                  </div>
                )}
              </div>

              <button
                type="button"
                className="close-btn"
                aria-label={t.cancel}
                onClick={removeActiveOrReset}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>

            {activeItem.status === "running" ? (
              <div className="progress-view">
                <div className="progress-title">
                  {t.compressing}
                  {queue.length > 1
                    ? ` (${Math.min(doneCount + 1, queue.length)}/${queue.length})`
                    : ""}
                  : <span className="mono">{Math.round(safePercent)}%</span>
                </div>
                <div className="progress-track">
                  <div
                    className="progress-fill"
                    style={{
                      transform: `scaleX(${Math.max(0.02, safePercent / 100)})`,
                    }}
                  />
                </div>
                <div className="progress-sub">
                  {activeItem.progress?.detail || "FFmpeg"}
                  {activeItem.progress?.speed ? `  ${activeItem.progress.speed}` : ""}
                  {activeItem.progress && activeItem.progress.eta_sec > 0
                    ? `  ETA ${formatTime(activeItem.progress.eta_sec)}`
                    : ""}
                </div>
                <button type="button" className="ghost-btn" onClick={stopCompression}>
                  {t.cancel}
                </button>
              </div>
            ) : activeItem.status === "done" && activeItem.result ? (
              <div className="done-view">
                <div className="done-banner">
                  <div className="done-nums">
                    <span className="done-old">
                      {formatBytes(activeItem.result.input_size_bytes)}
                    </span>
                    <span className="done-new">
                      {formatBytes(activeItem.result.output_size_bytes)}
                    </span>
                    {Number.isFinite(activeItem.result.saved_percent) && (
                      <span
                        className={`done-saved ${activeItem.result.saved_percent < 0 ? "worse" : ""}`}
                      >
                        {activeItem.result.saved_percent >= 0
                          ? `-${activeItem.result.saved_percent}%`
                          : `+${Math.abs(activeItem.result.saved_percent)}%`}
                      </span>
                    )}
                  </div>
                  <div className="done-meta">
                    {activeItem.result.measured_vmaf != null &&
                      activeItem.result.measured_vmaf > 0 && (
                        <span>VMAF {activeItem.result.measured_vmaf.toFixed(1)}</span>
                      )}
                    <span>{activeItem.result.elapsed_sec}s</span>
                  </div>
                </div>

                {probeError && <div className="error-box">{probeError}</div>}

                <div className="done-actions">
                  <div className="done-left-btns">
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() =>
                        invoke("reveal_in_folder", {
                          path: activeItem.result!.output_path,
                        }).catch((e) => setProbeError(String(e)))
                      }
                    >
                      <FolderOpen size={14} aria-hidden="true" />
                      {t.showFolder}
                    </button>
                    <button
                      type="button"
                      className="ghost-btn"
                      disabled={isRunning}
                      onClick={() => {
                        setQueue([]);
                        setActiveId(null);
                        setProbeError("");
                      }}
                    >
                      {t.compressMore}
                    </button>
                  </div>

                  <button
                    type="button"
                    className="primary-btn"
                    onClick={() =>
                      invoke("open_video_file", {
                        path: activeItem.result!.output_path,
                      }).catch((e) => setProbeError(String(e)))
                    }
                  >
                    <Play size={15} aria-hidden="true" />
                    {t.openVideo}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="card-body">
                  <div className="tier-grid">
                    {[
                      { id: "basic" as const, name: t.tierBasic, desc: t.tierBasicDesc, tag: "" },
                      {
                        id: "strong" as const,
                        name: t.tierStrong,
                        desc: t.tierStrongDesc,
                        tag: "",
                      },
                      {
                        id: "super" as const,
                        name: t.tierSuper,
                        desc: t.tierSuperDesc,
                        tag: t.tierSuperTag,
                      },
                    ].map((card) => {
                      const est = estimateCompressedBytes(
                        activeItem.info,
                        card.id,
                        0,
                        resolution,
                        activeTrimRatio
                      );
                      return (
                        <button
                          type="button"
                          key={card.id}
                          disabled={isRunning}
                          className={`tier-option ${tier === card.id ? "active" : ""}`}
                          onClick={() => {
                            setTier(card.id);
                            setTargetMb(0);
                          }}
                        >
                          <div className="tier-top">
                            <span className="tier-name">{card.name}</span>
                            {card.tag && <span className="tier-tag">{card.tag}</span>}
                          </div>
                          <span className="tier-desc">{card.desc}</span>
                          <span className="tier-est">
                            ~{formatBytes(est.bytes)} (-{est.savedPct}%)
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {(activeItem.status === "error" && activeItem.error) || probeError ? (
                    <div className="error-box">{activeItem.error || probeError}</div>
                  ) : null}

                  <div className="card-footer">
                    <div className="footer-controls">
                      <label className="inline-field" htmlFor="audio-select">
                        <span>{t.audioLabel}</span>
                        <select
                          id="audio-select"
                          className="inline-select"
                          disabled={isRunning}
                          value={audioMode}
                          onChange={(e) => setAudioMode(e.target.value)}
                        >
                          <option value="copy">{t.audioKeep}</option>
                          <option value="opus_128">{t.audioOpus}</option>
                          <option value="aac_128">{t.audioAac}</option>
                          <option value="none">{t.audioRemove}</option>
                        </select>
                      </label>

                      <button
                        type="button"
                        className="ghost-btn"
                        disabled={isRunning}
                        onClick={() => setShowPro((v) => !v)}
                      >
                        <SlidersHorizontal size={13} aria-hidden="true" />
                        {t.proSettings}
                      </button>
                    </div>

                    <button
                      type="button"
                      className="primary-btn"
                      disabled={isRunning || !caps?.ffmpeg_found || pendingCount === 0}
                      onClick={startCompression}
                    >
                      {t.compress}
                      {pendingCount > 1 ? ` (${pendingCount})` : ""}
                    </button>
                  </div>
                </div>

                {showPro && (
                  <div className="pro-drawer">
                    <div className="pro-grid">
                      <div className="pro-field">
                        <label htmlFor="enc-sel">{t.encoder}</label>
                        <select
                          id="enc-sel"
                          disabled={isRunning}
                          value={encoder}
                          onChange={(e) => setEncoder(e.target.value)}
                        >
                          {(caps?.encoders ?? []).map((enc) => (
                            <option key={enc.id} value={enc.id}>
                              {enc.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="pro-field">
                        <label htmlFor="mb-inp">{t.targetMb}</label>
                        <input
                          id="mb-inp"
                          type="number"
                          disabled={isRunning}
                          min={0}
                          max={100000}
                          value={targetMb}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            setTargetMb(Number.isFinite(v) ? Math.max(0, v) : 0);
                          }}
                        />
                      </div>
                      <div className="pro-field">
                        <label htmlFor="res-sel">{t.resolution}</label>
                        <select
                          id="res-sel"
                          disabled={isRunning}
                          value={resolution}
                          onChange={(e) => setResolution(e.target.value)}
                        >
                          <option value="orig">{t.orig}</option>
                          <option value="2160">2160p (4K)</option>
                          <option value="1440">1440p</option>
                          <option value="1080">1080p</option>
                          <option value="720">720p</option>
                        </select>
                      </div>
                      <div className="pro-field">
                        <label htmlFor="fps-sel">{t.fps}</label>
                        <select
                          id="fps-sel"
                          disabled={isRunning}
                          value={fps}
                          onChange={(e) => setFps(e.target.value)}
                        >
                          <option value="orig">{t.orig}</option>
                          <option value="60">60 fps</option>
                          <option value="30">30 fps</option>
                        </select>
                      </div>
                      <div className="pro-field">
                        <label htmlFor="cnt-sel">{t.container}</label>
                        <select
                          id="cnt-sel"
                          disabled={isRunning}
                          value={container}
                          onChange={(e) => setContainer(e.target.value)}
                        >
                          <option value="mp4">MP4</option>
                          <option value="mkv">MKV</option>
                          <option value="webm">WEBM</option>
                        </select>
                      </div>
                      <div className="pro-field" style={{ justifyContent: "flex-end" }}>
                        <label className="check-row">
                          <input
                            type="checkbox"
                            disabled={isRunning}
                            checked={keepMetadata}
                            onChange={(e) => setKeepMetadata(e.target.checked)}
                          />
                          {t.keepMeta}
                        </label>
                      </div>
                    </div>

                    {activeItem.info.duration_sec > 2 && (
                      <div className="trim-row">
                        <div className="trim-col">
                          <span className="mono">IN {formatTime(activeItem.trimStart)}</span>
                          <input
                            type="range"
                            disabled={isRunning}
                            min={0}
                            max={Math.max(1, Math.floor(activeItem.info.duration_sec) - 1)}
                            value={activeItem.trimStart}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              const tid = activeItem.id;
                              setQueue((prev) =>
                                prev.map((x) =>
                                  x.id === tid
                                    ? {
                                        ...x,
                                        trimStart: Math.min(val, Math.max(1, x.trimEnd) - 1),
                                      }
                                    : x
                                )
                              );
                            }}
                          />
                        </div>
                        <div className="trim-col">
                          <span className="mono">OUT {formatTime(activeItem.trimEnd)}</span>
                          <input
                            type="range"
                            disabled={isRunning}
                            min={1}
                            max={Math.max(1, Math.ceil(activeItem.info.duration_sec))}
                            value={activeItem.trimEnd}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              const tid = activeItem.id;
                              setQueue((prev) =>
                                prev.map((x) =>
                                  x.id === tid
                                    ? { ...x, trimEnd: Math.max(val, x.trimStart + 1) }
                                    : x
                                )
                              );
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </section>
        )}
      </main>

      <footer className="statusbar">
        <div className="status-left">
          <span className="status-item">
            <span className={`live-dot ${caps?.ffmpeg_found ? "" : "err"}`} />
            {caps?.ffmpeg_found ? `FFmpeg ${ffmpegShortVer || "OK"}` : "FFmpeg"}
          </span>
          {activeEncoderInfo && (
            <span className="status-item">
              {activeEncoderInfo.hw
                ? `GPU ${activeEncoderInfo.vendor} ${activeEncoderInfo.codec.toUpperCase()}`
                : `CPU ${activeEncoderInfo.codec.toUpperCase()}`}
            </span>
          )}
          {caps?.ffmpeg_found && (
            <span className="status-item">VMAF {caps.has_vmaf ? "ready" : "off"}</span>
          )}
        </div>
        <span>v1.4.2 / {t.statusRight}</span>
      </footer>
    </div>
  );
}
