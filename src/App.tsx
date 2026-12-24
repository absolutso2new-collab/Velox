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
  SystemCapabilities,
  VideoInfo,
} from "./types";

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
  if (targetMb > 0) {
    const bytes = Math.round(targetMb * 1024 * 1024);
    const pct = Math.max(0, Math.round((1 - bytes / Math.max(1, info.size_bytes)) * 100));
    return { bytes, savedPct: pct };
  }
  const codec = info.video_codec.toLowerCase();
  const alreadyModern = codec.includes("av1") || codec.includes("hevc") || codec.includes("h265");
  let ratio = tier === "basic" ? 0.44 : tier === "super" ? 0.24 : 0.16;
  if (alreadyModern) ratio = Math.min(0.85, ratio * 1.45);
  if (resolution === "1080" && info.height > 1080) ratio *= 0.62;
  if (resolution === "720" && info.height > 720) ratio *= 0.48;
  ratio *= Math.max(0.05, Math.min(1, trimRatio));
  const bytes = Math.max(1024 * 256, Math.round(info.size_bytes * ratio));
  const savedPct = Math.max(1, Math.min(95, Math.round((1 - bytes / Math.max(1, info.size_bytes)) * 100)));
  return { bytes, savedPct };
}

export default function App() {
  const [lang, setLang] = useState<Lang>("ru");
  const t = dict[lang];

  const [caps, setCaps] = useState<SystemCapabilities | null>(null);
  const [installingFf, setInstallingFf] = useState(false);
  const [installMsg, setInstallMsg] = useState("");

  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const [isDragging, setIsDragging] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const cancelRef = useRef(false);

  // Clideo-style simple 3-tier selector + optional Pro drawer
  const [tier, setTier] = useState<Tier>("super");
  const [audioMode, setAudioMode] = useState<string>("copy");
  const [showPro, setShowPro] = useState<boolean>(false);

  // Pro drawer controls
  const [encoder, setEncoder] = useState<string>("libsvtav1");
  const [targetMb, setTargetMb] = useState<number>(0);
  const [resolution, setResolution] = useState<string>("orig");
  const [fps, setFps] = useState<string>("orig");
  const [container, setContainer] = useState<string>("mp4");
  const [keepMetadata, setKeepMetadata] = useState<boolean>(true);
  const [outputDir, setOutputDir] = useState<string>("");

  useEffect(() => {
    invoke<SystemCapabilities>("detect_capabilities").then((c) => {
      setCaps(c);
      if (c.recommended_encoder) setEncoder(c.recommended_encoder);
      if (c.recommended_tier === "basic" || c.recommended_tier === "strong" || c.recommended_tier === "super") {
        setTier(c.recommended_tier);
      }
      if (c.recommended_audio) setAudioMode(c.recommended_audio);
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o" && !isRunning) {
        e.preventDefault();
        pickVideos();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isRunning]);

  useEffect(() => {
    const unlistenProgress = listen<ProgressEvent>("velox-progress", (e) => {
      const ev = e.payload;
      setQueue((prev) =>
        prev.map((item) => (item.id === ev.id ? { ...item, progress: ev } : item))
      );
    });

    const unlistenInstall = listen<string>("velox-ffmpeg-install", (e) => {
      setInstallMsg(e.payload);
    });

    const unlistenDrop = listen<{ paths?: string[] }>("tauri://drag-drop", (e) => {
      setIsDragging(false);
      const paths = e.payload?.paths;
      if (paths && paths.length > 0) addPaths(paths);
    });

    const unlistenEnter = listen("tauri://drag-enter", () => setIsDragging(true));
    const unlistenLeave = listen("tauri://drag-leave", () => setIsDragging(false));

    return () => {
      unlistenProgress.then((f) => f());
      unlistenInstall.then((f) => f());
      unlistenDrop.then((f) => f());
      unlistenEnter.then((f) => f());
      unlistenLeave.then((f) => f());
    };
  }, []);

  async function addPaths(paths: string[]) {
    for (const p of paths) {
      try {
        const info = await invoke<VideoInfo>("probe_video", { path: p });
        const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        setQueue((prev) => {
          if (prev.some((x) => x.info.path === info.path && x.status === "queued")) {
            return prev;
          }
          const next = [
            ...prev,
            {
              id,
              info,
              status: "queued" as const,
              trimStart: 0,
              trimEnd: Math.max(1, Math.floor(info.duration_sec)),
              showTrim: false,
            },
          ];
          setActiveIdx(next.length - 1);
          return next;
        });
      } catch (err) {
        console.error("probe error", err);
      }
    }
  }

  async function pickVideos() {
    const selected = await open({
      multiple: true,
      filters: [{ name: "Video", extensions: VIDEO_EXTS }],
    });
    if (!selected) return;
    const list = Array.isArray(selected) ? selected : [selected];
    await addPaths(list);
  }

  async function pickOutputFolder() {
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected === "string") setOutputDir(selected);
  }

  async function handleInstallFfmpeg() {
    setInstallingFf(true);
    setInstallMsg("Downloading...");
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
    if (isRunning) return;
    const targets = queue.filter(
      (q) => q.status === "queued" || q.status === "error" || q.status === "cancelled"
    );
    if (targets.length === 0) return;

    setIsRunning(true);
    cancelRef.current = false;

    const targetVmaf = tier === "basic" ? 95 : tier === "super" ? 92 : 88;
    const qualityCrf = tier === "basic" ? 22 : tier === "super" ? 27 : 34;
    const speedPreset = tier === "super" ? "max_compression" : "balanced";
    const mode =
      targetMb > 0 ? "target_size" : caps?.has_vmaf ? "vmaf" : "quality";

    for (const item of targets) {
      if (cancelRef.current) break;

      const idx = queue.findIndex((x) => x.id === item.id);
      if (idx >= 0) setActiveIdx(idx);

      setQueue((prev) =>
        prev.map((x) =>
          x.id === item.id ? { ...x, status: "running", error: undefined, result: undefined } : x
        )
      );

      try {
        const hasTrim =
          item.trimStart > 0.5 ||
          (item.info.duration_sec > 2 && item.trimEnd < Math.floor(item.info.duration_sec) - 0.5);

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
            trim_start: hasTrim ? item.trimStart : null,
            trim_end: hasTrim ? item.trimEnd : null,
            duration_sec: item.info.duration_sec,
            keep_metadata: keepMetadata,
          },
        });

        setQueue((prev) =>
          prev.map((x) => (x.id === item.id ? { ...x, status: "done", result: res } : x))
        );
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

    setIsRunning(false);
  }

  async function stopCompression() {
    cancelRef.current = true;
    await invoke("cancel_compression");
  }

  function removeActiveOrReset() {
    if (isRunning) {
      stopCompression();
      return;
    }
    setQueue((prev) => {
      const next = prev.filter((_, i) => i !== activeIdx);
      setActiveIdx(Math.max(0, Math.min(activeIdx, next.length - 1)));
      return next;
    });
  }

  const activeItem = queue[activeIdx] ?? queue[0] ?? null;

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

  const estimate = useMemo(() => {
    if (!activeItem) return null;
    const dur = Math.max(0.5, activeItem.info.duration_sec);
    const trimRatio =
      dur > 2 ? Math.max(0.05, (activeItem.trimEnd - activeItem.trimStart) / dur) : 1;
    return estimateCompressedBytes(activeItem.info, tier, targetMb, resolution, trimRatio);
  }, [activeItem, tier, targetMb, resolution]);

  const pendingCount = useMemo(
    () =>
      queue.filter((q) => q.status === "queued" || q.status === "error" || q.status === "cancelled")
        .length,
    [queue]
  );

  return (
    <div className="app">
      {/* Clean Top Bar */}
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
            onClick={pickOutputFolder}
            title={outputDir || t.sameFolder}
          >
            <FolderOpen size={14} aria-hidden="true" />
            {outputDir ? outputDir.split(/[\\/]/).pop() : t.sameFolder}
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

      {/* Missing FFmpeg Notice */}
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

      {/* Main Centered Stage */}
      <main className={`stage ${isDragging ? "dragging" : ""}`}>
        {!activeItem ? (
          /* Screen 1: Clean Centered Hero (Clideo-style) */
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
            <div className="hero-formats">
              <span>mp4</span>
              <span>mkv</span>
              <span>mov</span>
              <span>avi</span>
              <span>webm</span>
              <span>100+ GB</span>
            </div>
          </section>
        ) : (
          /* Screen 2 / 3 / 4: Focused Single Panel */
          <section className="compressor-panel">
            {/* Batch tabs if multiple files */}
            {queue.length > 1 && (
              <div className="batch-strip">
                {queue.map((q, idx) => (
                  <button
                    type="button"
                    key={q.id}
                    className={`batch-tab ${idx === activeIdx ? "active" : ""} ${q.status === "done" ? "done" : ""}`}
                    onClick={() => setActiveIdx(idx)}
                  >
                    <span>{q.info.file_name}</span>
                    <span className="mono">{formatBytes(q.info.size_bytes)}</span>
                  </button>
                ))}
              </div>
            )}

            {/* Card Header */}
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
                      <span className="pct">(-{estimate.savedPct}%)</span>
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

            {/* State: Running Progress (Clideo-style minimal green bar) */}
            {activeItem.status === "running" ? (
              <div className="progress-view">
                <div className="progress-title">
                  {t.compressing}:{" "}
                  <span className="mono">
                    {activeItem.progress ? `${Math.round(activeItem.progress.percent)}%` : "0%"}
                  </span>
                </div>
                <div className="progress-track">
                  <div
                    className="progress-fill"
                    style={{
                      transform: `scaleX(${Math.max(
                        0.02,
                        Math.min(1, (activeItem.progress?.percent ?? 0) / 100)
                      )})`,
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
              /* State: Done */
              <div className="done-view">
                <div className="done-banner">
                  <div className="done-nums">
                    <span className="done-old">{formatBytes(activeItem.result.input_size_bytes)}</span>
                    <span className="done-new">{formatBytes(activeItem.result.output_size_bytes)}</span>
                    <span className="done-saved">
                      {activeItem.result.saved_percent >= 0
                        ? `-${activeItem.result.saved_percent}%`
                        : `+${Math.abs(activeItem.result.saved_percent)}%`}
                    </span>
                  </div>
                  <div className="done-meta">
                    {activeItem.result.measured_vmaf && (
                      <span>VMAF {activeItem.result.measured_vmaf.toFixed(1)}</span>
                    )}
                    <span>{activeItem.result.elapsed_sec}s</span>
                  </div>
                </div>

                <div className="done-actions">
                  <div className="done-left-btns">
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() => invoke("reveal_in_folder", { path: activeItem.result!.output_path })}
                    >
                      <FolderOpen size={14} aria-hidden="true" />
                      {t.showFolder}
                    </button>
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() => setQueue([])}
                    >
                      {t.compressMore}
                    </button>
                  </div>

                  <button
                    type="button"
                    className="primary-btn"
                    onClick={() => invoke("open_video_file", { path: activeItem.result!.output_path })}
                  >
                    <Play size={15} aria-hidden="true" />
                    {t.openVideo}
                  </button>
                </div>
              </div>
            ) : (
              /* State: Ready to Compress (3 Clideo-style Tier Cards) */
              <>
                <div className="card-body">
                  <div className="tier-grid">
                    {(
                      [
                        { id: "basic" as const, name: t.tierBasic, desc: t.tierBasicDesc, tag: "" },
                        { id: "strong" as const, name: t.tierStrong, desc: t.tierStrongDesc, tag: "" },
                        { id: "super" as const, name: t.tierSuper, desc: t.tierSuperDesc, tag: t.tierSuperTag },
                      ]
                    ).map((card) => {
                      const est = estimateCompressedBytes(activeItem.info, card.id, 0, resolution);
                      return (
                        <button
                          type="button"
                          key={card.id}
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

                  {activeItem.status === "error" && activeItem.error && (
                    <div className="error-box">{activeItem.error}</div>
                  )}

                  <div className="card-footer">
                    <div className="footer-controls">
                      <label className="inline-field" htmlFor="audio-select">
                        <span>{t.audioLabel}</span>
                        <select
                          id="audio-select"
                          className="inline-select"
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
                        onClick={() => setShowPro((v) => !v)}
                      >
                        <SlidersHorizontal size={13} aria-hidden="true" />
                        {t.proSettings}
                      </button>
                    </div>

                    <button
                      type="button"
                      className="primary-btn"
                      disabled={!caps?.ffmpeg_found || pendingCount === 0}
                      onClick={startCompression}
                    >
                      {t.compress}
                      {pendingCount > 1 ? ` (${pendingCount})` : ""}
                    </button>
                  </div>
                </div>

                {/* Optional Pro Settings Drawer */}
                {showPro && (
                  <div className="pro-drawer">
                    <div className="pro-grid">
                      <div className="pro-field">
                        <label htmlFor="enc-sel">{t.encoder}</label>
                        <select
                          id="enc-sel"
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
                          min={0}
                          max={100000}
                          value={targetMb}
                          onChange={(e) => setTargetMb(Math.max(0, Number(e.target.value)))}
                        />
                      </div>
                      <div className="pro-field">
                        <label htmlFor="res-sel">{t.resolution}</label>
                        <select
                          id="res-sel"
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
                            min={0}
                            max={Math.max(1, Math.floor(activeItem.info.duration_sec) - 1)}
                            value={activeItem.trimStart}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              setQueue((prev) =>
                                prev.map((x, i) =>
                                  i === activeIdx
                                    ? { ...x, trimStart: Math.min(val, x.trimEnd - 1) }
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
                            min={1}
                            max={Math.max(1, Math.floor(activeItem.info.duration_sec))}
                            value={activeItem.trimEnd}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              setQueue((prev) =>
                                prev.map((x, i) =>
                                  i === activeIdx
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

      {/* Minimal Status Bar */}
      <footer className="statusbar">
        <div className="status-left">
          <span className="status-item">
            <span className={`live-dot ${caps?.ffmpeg_found ? "" : "err"}`} />
            {caps?.ffmpeg_found ? `FFmpeg ${ffmpegShortVer || "OK"}` : "FFmpeg missing"}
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
        <span>v1.2.0 / {t.statusRight}</span>
      </footer>
    </div>
  );
}
