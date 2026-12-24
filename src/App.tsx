import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { openPath } from "@tauri-apps/plugin-opener";
import {
  Cpu,
  Download,
  Film,
  FolderOpen,
  Play,
  Plus,
  Scissors,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Zap,
} from "lucide-react";
import { dict, formatBytes, formatTime } from "./i18n";
import {
  CompressResult,
  Lang,
  Mode,
  ProgressEvent,
  QueueItem,
  SpeedPreset,
  SystemCapabilities,
  VideoInfo,
} from "./types";

const VIDEO_EXTS = ["mp4", "mkv", "mov", "avi", "webm", "m4v", "ts", "mts", "flv", "wmv", "mpg", "mpeg"];

export default function App() {
  const [lang, setLang] = useState<Lang>("ru");
  const t = dict[lang];

  const [caps, setCaps] = useState<SystemCapabilities | null>(null);
  const [installingFf, setInstallingFf] = useState(false);
  const [installMsg, setInstallMsg] = useState("");

  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const cancelRef = useRef(false);

  // Settings
  const [mode, setMode] = useState<Mode>("vmaf");
  const [targetVmaf, setTargetVmaf] = useState<number>(95);
  const [qualityCrf, setQualityCrf] = useState<number>(26);
  const [targetSizeMb, setTargetSizeMb] = useState<number>(50);
  const [encoder, setEncoder] = useState<string>("libsvtav1");
  const [speedPreset, setSpeedPreset] = useState<SpeedPreset>("balanced");
  const [resolution, setResolution] = useState<string>("orig");
  const [fps, setFps] = useState<string>("orig");
  const [audioMode, setAudioMode] = useState<string>("opus_128");
  const [container, setContainer] = useState<string>("mp4");
  const [keepMetadata, setKeepMetadata] = useState<boolean>(true);
  const [outputDir, setOutputDir] = useState<string>("");

  // Detect system capabilities on mount
  useEffect(() => {
    invoke<SystemCapabilities>("detect_capabilities").then((c) => {
      setCaps(c);
      if (c.recommended_encoder) setEncoder(c.recommended_encoder);
      if (!c.has_vmaf) setMode("quality");
    });
  }, []);

  // Listen for progress & ffmpeg install & drag-drop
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
      if (paths && paths.length > 0) {
        addPaths(paths);
      }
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
          return [
            ...prev,
            {
              id,
              info,
              status: "queued",
              trimStart: 0,
              trimEnd: Math.max(1, Math.floor(info.duration_sec)),
              showTrim: false,
            },
          ];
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
    if (typeof selected === "string") {
      setOutputDir(selected);
    }
  }

  async function handleInstallFfmpeg() {
    setInstallingFf(true);
    setInstallMsg("Подготовка...");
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
    const targets = queue.filter((q) => q.status === "queued" || q.status === "error" || q.status === "cancelled");
    if (targets.length === 0) return;

    setIsRunning(true);
    cancelRef.current = false;

    for (const item of targets) {
      if (cancelRef.current) break;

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
            target_size_mb: targetSizeMb,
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
              ? { ...x, status: isCancel ? "cancelled" : "error", error: isCancel ? undefined : msg }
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

  const pendingCount = useMemo(
    () => queue.filter((q) => q.status === "queued" || q.status === "error" || q.status === "cancelled").length,
    [queue]
  );

  const totalSavedBytes = useMemo(
    () =>
      queue.reduce((acc, q) => {
        if (q.result && q.result.input_size_bytes > q.result.output_size_bytes) {
          return acc + (q.result.input_size_bytes - q.result.output_size_bytes);
        }
        return acc;
      }, 0),
    [queue]
  );

  const hwAvailable = caps?.encoders.some((e) => e.hw) ?? false;

  return (
    <div className="app">
      {/* Header */}
      <header className="header">
        <div className="brand">
          <div className="brand-mark">
            <Zap size={18} color="#22d3ee" strokeWidth={2.4} />
          </div>
          <div>
            <div className="brand-title">
              <h1>Velox</h1>
              <span className="version-pill">v1.0.0</span>
            </div>
            <div className="brand-sub">{t.subtitle}</div>
          </div>
        </div>

        <div className="header-right">
          {caps?.ffmpeg_found && (
            <>
              <span className={`badge ${hwAvailable ? "ok" : ""}`}>
                <Cpu size={13} />
                {hwAvailable ? t.hwReady : t.cpuOnly}
              </span>
              {caps.has_vmaf && (
                <span className="badge vmaf">
                  <Sparkles size={13} />
                  {t.vmafReady}
                </span>
              )}
            </>
          )}
          <button className="icon-btn" onClick={pickOutputFolder} title={outputDir || t.sameFolder}>
            <FolderOpen size={14} />
            {outputDir ? outputDir.split(/[\\/]/).pop() : t.sameFolder}
          </button>
          <button
            className="icon-btn"
            onClick={() => setLang((l) => (l === "ru" ? "en" : "ru"))}
          >
            {lang === "ru" ? "RU" : "EN"}
          </button>
        </div>
      </header>

      {/* Missing FFmpeg Banner */}
      {caps && !caps.ffmpeg_found && (
        <div className="missing-banner">
          <div>
            <strong>{t.ffmpegMissingTitle}</strong>
            <div className="hint-text" style={{ marginTop: 3 }}>
              {installMsg || t.ffmpegMissingDesc}
            </div>
          </div>
          <button className="btn-primary" disabled={installingFf} onClick={handleInstallFfmpeg}>
            <Download size={15} />
            {installingFf ? t.installing : t.installFfmpeg}
          </button>
        </div>
      )}

      {/* Main 2-column Workspace */}
      <main className="workspace">
        {/* Left: Queue / Dropzone */}
        <section className="panel">
          <div className="queue-toolbar">
            <div className="queue-actions">
              <button className="icon-btn" onClick={pickVideos} disabled={isRunning}>
                <Plus size={14} />
                {queue.length === 0 ? t.pickFiles : t.addMore}
              </button>
              {queue.some((q) => q.status === "done") && (
                <button
                  className="icon-btn"
                  disabled={isRunning}
                  onClick={() => setQueue((prev) => prev.filter((x) => x.status !== "done"))}
                >
                  {t.clearDone}
                </button>
              )}
            </div>
            {queue.length > 0 && (
              <button
                className="icon-btn"
                disabled={isRunning}
                onClick={() => setQueue([])}
              >
                <Trash2 size={13} />
                {t.clearAll}
              </button>
            )}
          </div>

          <div className="dropzone-wrap">
            {queue.length === 0 ? (
              <div
                className={`dropzone ${isDragging ? "dragging" : ""}`}
                onClick={pickVideos}
              >
                <div className="drop-icon">
                  <Upload size={26} />
                </div>
                <h2>{t.dropTitle}</h2>
                <p>{t.dropSub}</p>
                <button
                  className="btn-primary"
                  onClick={(e) => {
                    e.stopPropagation();
                    pickVideos();
                  }}
                >
                  <Film size={15} />
                  {t.pickFiles}
                </button>
                <div className="format-chips">
                  {["MP4", "MKV", "MOV", "AVI", "WEBM", "TS", "4K HDR", "100+ GB"].map((f) => (
                    <span className="chip" key={f}>
                      {f}
                    </span>
                  ))}
                </div>
              </div>
            ) : (
              <div className="queue-list">
                {queue.map((item) => (
                  <div className={`video-card ${item.status}`} key={item.id}>
                    <div className="video-row">
                      <div className="thumb">
                        {item.info.thumbnail_data_url ? (
                          <img src={item.info.thumbnail_data_url} alt="" />
                        ) : (
                          <Film size={20} />
                        )}
                      </div>

                      <div className="video-meta">
                        <div className="video-name" title={item.info.path}>
                          {item.info.file_name}
                        </div>
                        <div className="video-specs">
                          <span>
                            {item.info.width}×{item.info.height}
                          </span>
                          <span>·</span>
                          <span>{Math.round(item.info.fps)} FPS</span>
                          <span>·</span>
                          <span>{item.info.video_codec}</span>
                          <span>·</span>
                          <span>{formatTime(item.info.duration_sec)}</span>
                          <span>·</span>
                          <strong style={{ color: "var(--text)" }}>
                            {formatBytes(item.info.size_bytes)}
                          </strong>
                          {item.info.is_hdr && <span className="hdr-tag">10-bit / HDR</span>}
                        </div>
                      </div>

                      <div className="card-btns">
                        {item.status !== "running" && item.info.duration_sec > 2 && (
                          <button
                            className={`mini-btn ${item.showTrim ? "active" : ""}`}
                            onClick={() =>
                              setQueue((prev) =>
                                prev.map((x) =>
                                  x.id === item.id ? { ...x, showTrim: !x.showTrim } : x
                                )
                              )
                            }
                            title={t.trim}
                          >
                            <Scissors size={12} />
                            {t.trim}
                          </button>
                        )}
                        {item.status !== "running" && (
                          <button
                            className="mini-btn"
                            onClick={() =>
                              setQueue((prev) => prev.filter((x) => x.id !== item.id))
                            }
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Trim controls */}
                    {item.showTrim && (
                      <div className="trim-box">
                        <div className="trim-col">
                          <span>Start: {formatTime(item.trimStart)}</span>
                          <input
                            type="range"
                            min={0}
                            max={Math.max(1, Math.floor(item.info.duration_sec) - 1)}
                            value={item.trimStart}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              setQueue((prev) =>
                                prev.map((x) =>
                                  x.id === item.id
                                    ? { ...x, trimStart: Math.min(val, x.trimEnd - 1) }
                                    : x
                                )
                              );
                            }}
                          />
                        </div>
                        <div className="trim-col">
                          <span>End: {formatTime(item.trimEnd)}</span>
                          <input
                            type="range"
                            min={1}
                            max={Math.max(1, Math.floor(item.info.duration_sec))}
                            value={item.trimEnd}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              setQueue((prev) =>
                                prev.map((x) =>
                                  x.id === item.id
                                    ? { ...x, trimEnd: Math.max(val, x.trimStart + 1) }
                                    : x
                                )
                              );
                            }}
                          />
                        </div>
                      </div>
                    )}

                    {/* Running Progress */}
                    {item.status === "running" && item.progress && (
                      <div className="progress-box">
                        <div className="progress-head">
                          <span>{item.progress.detail}</span>
                          <span>
                            <strong>{item.progress.percent.toFixed(1)}%</strong>
                            {item.progress.speed ? ` · ${item.progress.speed}` : ""}
                            {item.progress.eta_sec > 0
                              ? ` · ETA ${formatTime(item.progress.eta_sec)}`
                              : ""}
                          </span>
                        </div>
                        <div className="progress-track">
                          <div
                            className="progress-fill"
                            style={{ width: `${Math.max(2, item.progress.percent)}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {/* Done Result */}
                    {item.status === "done" && item.result && (
                      <div className="result-strip">
                        <div className="result-nums">
                          <span>
                            {formatBytes(item.result.input_size_bytes)} →{" "}
                            <strong>{formatBytes(item.result.output_size_bytes)}</strong>
                          </span>
                          <span className="saved-badge">
                            {item.result.saved_percent >= 0
                              ? `-${item.result.saved_percent}%`
                              : `+${Math.abs(item.result.saved_percent)}%`}
                          </span>
                          {item.result.measured_vmaf && (
                            <span className="vmaf-pill">
                              VMAF {item.result.measured_vmaf.toFixed(1)}
                            </span>
                          )}
                          <span className="hint-text">{item.result.elapsed_sec}s</span>
                        </div>
                        <div className="card-btns">
                          <button
                            className="mini-btn"
                            onClick={() => openPath(item.result!.output_path)}
                          >
                            <Play size={11} />
                            {t.openFile}
                          </button>
                          <button
                            className="mini-btn"
                            onClick={() =>
                              invoke("reveal_in_folder", { path: item.result!.output_path })
                            }
                          >
                            <FolderOpen size={11} />
                            {t.showInFolder}
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Error */}
                    {item.status === "error" && item.error && (
                      <div className="error-strip">{item.error}</div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* Right: Settings Panel */}
        <aside className="panel">
          <div className="settings-body">
            {/* Mode Tabs */}
            <div>
              <div className="seg-tabs">
                <button
                  className={`seg-tab ${mode === "vmaf" ? "active" : ""}`}
                  onClick={() => setMode("vmaf")}
                >
                  {t.modeVmaf}
                </button>
                <button
                  className={`seg-tab ${mode === "quality" ? "active" : ""}`}
                  onClick={() => setMode("quality")}
                >
                  {t.modeQuality}
                </button>
                <button
                  className={`seg-tab ${mode === "target_size" ? "active" : ""}`}
                  onClick={() => setMode("target_size")}
                >
                  {t.modeSize}
                </button>
              </div>
            </div>

            {/* Mode-specific Controls */}
            {mode === "vmaf" && (
              <div>
                <div className="preset-row">
                  <button
                    className={`preset-btn ${targetVmaf === 95 ? "active" : ""}`}
                    onClick={() => setTargetVmaf(95)}
                  >
                    {t.vmafIndistinguishable}
                  </button>
                  <button
                    className={`preset-btn ${targetVmaf === 92 ? "active" : ""}`}
                    onClick={() => setTargetVmaf(92)}
                  >
                    {t.vmafBalanced}
                  </button>
                  <button
                    className={`preset-btn ${targetVmaf === 88 ? "active" : ""}`}
                    onClick={() => setTargetVmaf(88)}
                  >
                    {t.vmafCompact}
                  </button>
                </div>
                <div className="slider-row">
                  <div className="slider-top">
                    <span>{t.vmafTarget}</span>
                    <strong>VMAF {targetVmaf}</strong>
                  </div>
                  <input
                    type="range"
                    min={82}
                    max={98}
                    step={1}
                    value={targetVmaf}
                    onChange={(e) => setTargetVmaf(Number(e.target.value))}
                  />
                  <div className="hint-text">
                    {caps && !caps.has_vmaf ? t.noVmafNote : t.vmafHint}
                  </div>
                </div>
              </div>
            )}

            {mode === "quality" && (
              <div>
                <div className="preset-row four">
                  {[
                    { label: t.crfStudio, q: 20 },
                    { label: t.crfBalance, q: 26 },
                    { label: t.crfCompact, q: 32 },
                    { label: t.crfUltra, q: 38 },
                  ].map((p) => (
                    <button
                      key={p.q}
                      className={`preset-btn ${qualityCrf === p.q ? "active" : ""}`}
                      onClick={() => setQualityCrf(p.q)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <div className="slider-row">
                  <div className="slider-top">
                    <span>{t.crfLabel}</span>
                    <strong>Q {qualityCrf}</strong>
                  </div>
                  <input
                    type="range"
                    min={14}
                    max={45}
                    step={1}
                    value={qualityCrf}
                    onChange={(e) => setQualityCrf(Number(e.target.value))}
                  />
                </div>
              </div>
            )}

            {mode === "target_size" && (
              <div>
                <div className="preset-row five">
                  {[8, 25, 50, 100, 500].map((mb) => (
                    <button
                      key={mb}
                      className={`preset-btn ${targetSizeMb === mb ? "active" : ""}`}
                      onClick={() => setTargetSizeMb(mb)}
                    >
                      {mb} MB
                    </button>
                  ))}
                </div>
                <div className="section-label">{t.targetMbLabel}</div>
                <input
                  type="number"
                  min={1}
                  max={100000}
                  value={targetSizeMb}
                  onChange={(e) => setTargetSizeMb(Math.max(1, Number(e.target.value)))}
                />
              </div>
            )}

            {/* Encoder */}
            <div>
              <div className="section-label">{t.encoder}</div>
              <select value={encoder} onChange={(e) => setEncoder(e.target.value)}>
                {(caps?.encoders ?? []).map((enc) => (
                  <option key={enc.id} value={enc.id}>
                    {enc.label}
                  </option>
                ))}
              </select>
            </div>

            {/* Speed / Efficiency */}
            <div>
              <div className="section-label">{t.speed}</div>
              <div className="preset-row">
                {(
                  [
                    ["fast", t.speedFast],
                    ["balanced", t.speedBalanced],
                    ["max_compression", t.speedMax],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    className={`preset-btn ${speedPreset === val ? "active" : ""}`}
                    onClick={() => setSpeedPreset(val)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* Compact 2x2 Grid */}
            <div className="grid-2">
              <div>
                <div className="section-label">{t.resolution}</div>
                <select value={resolution} onChange={(e) => setResolution(e.target.value)}>
                  <option value="orig">{t.orig}</option>
                  <option value="2160">4K (2160p)</option>
                  <option value="1440">2K (1440p)</option>
                  <option value="1080">Full HD (1080p)</option>
                  <option value="720">HD (720p)</option>
                </select>
              </div>
              <div>
                <div className="section-label">{t.fps}</div>
                <select value={fps} onChange={(e) => setFps(e.target.value)}>
                  <option value="orig">{t.orig}</option>
                  <option value="60">60 FPS</option>
                  <option value="30">30 FPS</option>
                </select>
              </div>
              <div>
                <div className="section-label">{t.audio}</div>
                <select value={audioMode} onChange={(e) => setAudioMode(e.target.value)}>
                  <option value="opus_128">Opus 128k (Best)</option>
                  <option value="aac_192">AAC 192k</option>
                  <option value="aac_128">AAC 128k</option>
                  <option value="copy">{t.audioCopy}</option>
                  <option value="none">{t.audioNone}</option>
                </select>
              </div>
              <div>
                <div className="section-label">{t.container}</div>
                <select value={container} onChange={(e) => setContainer(e.target.value)}>
                  <option value="mp4">MP4 (Universal)</option>
                  <option value="mkv">MKV (Pro)</option>
                  <option value="webm">WebM (Web)</option>
                </select>
              </div>
            </div>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={keepMetadata}
                onChange={(e) => setKeepMetadata(e.target.checked)}
              />
              {t.keepMeta}
            </label>
          </div>

          <div className="settings-footer">
            {totalSavedBytes > 0 && (
              <div className="saved-summary">
                <span>{t.savedTotal}:</span>
                <span>{formatBytes(totalSavedBytes)}</span>
              </div>
            )}
            {isRunning ? (
              <button className="btn-danger" onClick={stopCompression}>
                <Square size={14} />
                {t.stopBtn}
              </button>
            ) : (
              <button
                className="btn-primary"
                disabled={!caps?.ffmpeg_found || pendingCount === 0}
                onClick={startCompression}
              >
                <Zap size={15} />
                {t.compressBtn} {pendingCount > 0 ? `(${pendingCount})` : ""}
              </button>
            )}
          </div>
        </aside>
      </main>

      <footer className="footer-bar">
        <span>{t.noLimits}</span>
        <span>by w3ritt</span>
      </footer>
    </div>
  );
}
