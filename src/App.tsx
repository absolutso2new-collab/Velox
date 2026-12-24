import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { openPath } from "@tauri-apps/plugin-opener";
import {
  Download,
  Film,
  FolderOpen,
  Play,
  Plus,
  Scissors,
  Square,
  Trash2,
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

function VeloxMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2.2 3H5.1L8 10.6L10.9 3H13.8L9.35 13.5H6.65L2.2 3Z" fill="#EDEDEF" />
    </svg>
  );
}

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

  // Compression settings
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
    invoke<SystemCapabilities>("detect_capabilities").then((c) => {
      setCaps(c);
      if (c.recommended_encoder) setEncoder(c.recommended_encoder);
      if (!c.has_vmaf) setMode("quality");
    });
  }, []);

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

  const pendingCount = useMemo(
    () =>
      queue.filter((q) => q.status === "queued" || q.status === "error" || q.status === "cancelled")
        .length,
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

  return (
    <div className="app">
      {/* Native Top Toolbar */}
      <header className="toolbar">
        <div className="toolbar-left">
          <div className="brand">
            <VeloxMark />
            <span className="brand-name">Velox</span>
            <span className="brand-ver">1.0.2</span>
          </div>

          <button type="button" className="tool-btn" onClick={pickVideos} disabled={isRunning}>
            <Plus size={13} aria-hidden="true" />
            {t.addVideos}
          </button>

          {queue.some((q) => q.status === "done") && (
            <button
              type="button"
              className="tool-btn ghost"
              disabled={isRunning}
              onClick={() => setQueue((prev) => prev.filter((x) => x.status !== "done"))}
            >
              {t.clearDone}
            </button>
          )}

          {queue.length > 0 && (
            <button
              type="button"
              className="tool-btn ghost"
              disabled={isRunning}
              onClick={() => setQueue([])}
            >
              {t.clearAll}
            </button>
          )}
        </div>

        <div className="toolbar-right">
          <button
            type="button"
            className="tool-btn ghost"
            onClick={pickOutputFolder}
            title={outputDir || t.sameFolder}
          >
            <FolderOpen size={13} aria-hidden="true" />
            {outputDir ? outputDir.split(/[\\/]/).pop() : t.sameFolder}
          </button>
          <button
            type="button"
            className="tool-btn mono"
            onClick={() => setLang((l) => (l === "ru" ? "en" : "ru"))}
          >
            {lang === "ru" ? "RU" : "EN"}
          </button>
        </div>
      </header>

      {/* Missing FFmpeg Bar */}
      {caps && !caps.ffmpeg_found && (
        <div className="notice-bar">
          <div className="notice-text">
            <strong>{t.ffmpegMissingTitle}</strong>
            {installMsg && <span>{installMsg}</span>}
          </div>
          <button
            type="button"
            className="tool-btn"
            disabled={installingFf}
            onClick={handleInstallFfmpeg}
          >
            <Download size={13} aria-hidden="true" />
            {installingFf ? t.installing : t.installFfmpeg}
          </button>
        </div>
      )}

      {/* Main Split Workspace */}
      <main className="workspace">
        {/* Left: Technical Queue Table */}
        <section className={`queue-pane ${isDragging ? "dragging" : ""}`}>
          <div className="queue-header">
            <span>{t.colFile}</span>
            <span>{t.colSpecs}</span>
            <span>{t.colSize}</span>
            <span style={{ textAlign: "right" }}>{t.colStatus}</span>
          </div>

          <div className="queue-scroll">
            {queue.length === 0 ? (
              <div className="empty-stage">
                <div className="empty-frame" title={t.emptyTooltip}>
                  <div className="empty-main">
                    <div className="empty-icon-box">
                      <Film size={18} strokeWidth={1.6} aria-hidden="true" />
                    </div>
                    <div className="empty-title">{t.emptyTitle}</div>
                    <div className="empty-formats">
                      <span>mp4</span>
                      <span>mkv</span>
                      <span>mov</span>
                      <span>avi</span>
                      <span>webm</span>
                      <span>ts</span>
                    </div>
                    <div className="empty-actions">
                      <button type="button" className="tool-btn" onClick={pickVideos}>
                        <Plus size={13} aria-hidden="true" />
                        {t.addVideos}
                        <span className="kbd">Ctrl+O</span>
                      </button>
                    </div>
                  </div>
                  <div className="pipeline-strip">
                    <div className="pipe-cell">
                      <span className="pipe-key">{t.pipeStream}</span>
                      <span className="pipe-val">{t.pipeStreamVal}</span>
                    </div>
                    <div className="pipe-cell">
                      <span className="pipe-key">{t.pipeEngine}</span>
                      <span className="pipe-val">
                        {activeEncoderInfo
                          ? `${activeEncoderInfo.codec.toUpperCase()} ${activeEncoderInfo.vendor}`
                          : "AV1"}
                      </span>
                    </div>
                    <div className="pipe-cell">
                      <span className="pipe-key">{t.pipeProfile}</span>
                      <span className="pipe-val">
                        {mode === "vmaf"
                          ? `VMAF ${targetVmaf}`
                          : mode === "quality"
                            ? `CRF ${qualityCrf}`
                            : `${targetSizeMb} MB`}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              queue.map((item) => (
                <div className="queue-item" key={item.id}>
                  <div className="queue-row">
                    <div className="file-cell">
                      <div className="thumb">
                        {item.info.thumbnail_data_url ? (
                          <img src={item.info.thumbnail_data_url} alt="" />
                        ) : (
                          <Film size={15} aria-hidden="true" />
                        )}
                      </div>
                      <span className="file-name" title={item.info.path}>
                        {item.info.file_name}
                      </span>
                    </div>

                    <div className="specs-cell">
                      <span>
                        {item.info.width}×{item.info.height}
                      </span>
                      <span>{Math.round(item.info.fps)}fps</span>
                      <span>{item.info.video_codec.toLowerCase()}</span>
                      <span>{formatTime(item.info.duration_sec)}</span>
                      {item.info.is_hdr && <span className="hdr-mark">10-bit</span>}
                    </div>

                    <div className="size-cell">{formatBytes(item.info.size_bytes)}</div>

                    <div className="actions-cell">
                      {item.status !== "running" && item.info.duration_sec > 2 && (
                        <button
                          type="button"
                          className={`mini-btn ${item.showTrim ? "active" : ""}`}
                          onClick={() =>
                            setQueue((prev) =>
                              prev.map((x) =>
                                x.id === item.id ? { ...x, showTrim: !x.showTrim } : x
                              )
                            )
                          }
                        >
                          <Scissors size={11} aria-hidden="true" />
                          {t.trim}
                        </button>
                      )}
                      {item.status !== "running" && (
                        <button
                          type="button"
                          className="mini-btn"
                          aria-label="Remove"
                          onClick={() =>
                            setQueue((prev) => prev.filter((x) => x.id !== item.id))
                          }
                        >
                          <Trash2 size={11} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>

                  {item.showTrim && (
                    <div className="trim-bar">
                      <div className="trim-col">
                        <span className="mono">IN {formatTime(item.trimStart)}</span>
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
                        <span className="mono">OUT {formatTime(item.trimEnd)}</span>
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

                  {item.status === "running" && item.progress && (
                    <div className="progress-wrap">
                      <div className="progress-meta">
                        <span>{item.progress.detail}</span>
                        <span className="mono">
                          {item.progress.percent.toFixed(1)}%
                          {item.progress.speed ? ` · ${item.progress.speed}` : ""}
                          {item.progress.eta_sec > 0
                            ? ` · ETA ${formatTime(item.progress.eta_sec)}`
                            : ""}
                        </span>
                      </div>
                      <div className="progress-track">
                        <div
                          className="progress-fill"
                          style={{
                            transform: `scaleX(${Math.max(0.02, Math.min(1, item.progress.percent / 100))})`,
                          }}
                        />
                      </div>
                    </div>
                  )}

                  {item.status === "done" && item.result && (
                    <div className="result-bar">
                      <div className="result-stats mono">
                        <span>
                          {formatBytes(item.result.input_size_bytes)} →{" "}
                          <strong>{formatBytes(item.result.output_size_bytes)}</strong>
                        </span>
                        <span className="delta-ok">
                          {item.result.saved_percent >= 0
                            ? `-${item.result.saved_percent}%`
                            : `+${Math.abs(item.result.saved_percent)}%`}
                        </span>
                        {item.result.measured_vmaf && (
                          <span>VMAF {item.result.measured_vmaf.toFixed(1)}</span>
                        )}
                        <span>{item.result.elapsed_sec}s</span>
                      </div>
                      <div className="actions-cell">
                        <button
                          type="button"
                          className="mini-btn"
                          onClick={() => openPath(item.result!.output_path)}
                        >
                          <Play size={10} aria-hidden="true" />
                          {t.openFile}
                        </button>
                        <button
                          type="button"
                          className="mini-btn"
                          onClick={() =>
                            invoke("reveal_in_folder", { path: item.result!.output_path })
                          }
                        >
                          <FolderOpen size={10} aria-hidden="true" />
                          {t.showInFolder}
                        </button>
                      </div>
                    </div>
                  )}

                  {item.status === "error" && item.error && (
                    <div className="error-line">{item.error}</div>
                  )}
                </div>
              ))
            )}
          </div>
        </section>

        {/* Right: Property Inspector */}
        <aside className="inspector">
          <div className="inspector-scroll">
            {/* Section 1: Compression Mode */}
            <div className="insp-section">
              <div className="insp-title">{t.secMode}</div>
              <div className="seg-group" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "vmaf"}
                  className={`seg-btn mono ${mode === "vmaf" ? "active" : ""}`}
                  onClick={() => setMode("vmaf")}
                >
                  {t.modeVmaf}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "quality"}
                  className={`seg-btn mono ${mode === "quality" ? "active" : ""}`}
                  onClick={() => setMode("quality")}
                >
                  {t.modeQuality}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "target_size"}
                  className={`seg-btn ${mode === "target_size" ? "active" : ""}`}
                  onClick={() => setMode("target_size")}
                >
                  {t.modeSize}
                </button>
              </div>

              {mode === "vmaf" && (
                <>
                  <div className="preset-grid">
                    {[
                      { v: 95, label: t.vmafIndistinguishable },
                      { v: 92, label: t.vmafBalanced },
                      { v: 88, label: t.vmafCompact },
                    ].map((p) => (
                      <button
                        type="button"
                        key={p.v}
                        className={`preset-item ${targetVmaf === p.v ? "active" : ""}`}
                        onClick={() => setTargetVmaf(p.v)}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                  <div className="fader-box">
                    <label className="field-head" htmlFor="vmaf-range" title={t.vmafTooltip}>
                      <span>{t.vmafTarget}</span>
                      <span className="val">{targetVmaf}</span>
                    </label>
                    <div className="fader-track-wrap">
                      <div className="fader-rail">
                        <div
                          className="fader-fill"
                          style={{ transform: `scaleX(${(targetVmaf - 82) / 16})` }}
                        />
                      </div>
                      <input
                        id="vmaf-range"
                        className="fader-input"
                        type="range"
                        min={82}
                        max={98}
                        step={1}
                        value={targetVmaf}
                        onChange={(e) => setTargetVmaf(Number(e.target.value))}
                      />
                    </div>
                    <div className="vmaf-ruler" aria-hidden="true">
                      {[82, 84, 86, 88, 90, 92, 94, 96, 98].map((tick) => {
                        const isMajor = tick % 4 === 2;
                        const isActive = Math.abs(targetVmaf - tick) <= 1;
                        return (
                          <span
                            key={tick}
                            className={`ruler-tick ${isMajor ? "major" : ""} ${isActive ? "active" : ""}`}
                          >
                            <span className="ruler-bar" />
                            {isMajor && <span>{tick}</span>}
                          </span>
                        );
                      })}
                    </div>
                    {caps && !caps.has_vmaf && <div className="hint-warn">{t.noVmafNote}</div>}
                  </div>
                </>
              )}

              {mode === "quality" && (
                <>
                  <div className="preset-grid four">
                    {[
                      { q: 20, label: t.crfStudio },
                      { q: 26, label: t.crfBalance },
                      { q: 32, label: t.crfCompact },
                      { q: 38, label: t.crfUltra },
                    ].map((p) => (
                      <button
                        type="button"
                        key={p.q}
                        className={`preset-item ${qualityCrf === p.q ? "active" : ""}`}
                        onClick={() => setQualityCrf(p.q)}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                  <div className="fader-box">
                    <label className="field-head" htmlFor="crf-range" title={t.crfTooltip}>
                      <span>{t.crfLabel}</span>
                      <span className="val">Q {qualityCrf}</span>
                    </label>
                    <div className="fader-track-wrap">
                      <div className="fader-rail">
                        <div
                          className="fader-fill"
                          style={{ transform: `scaleX(${(qualityCrf - 14) / 31})` }}
                        />
                      </div>
                      <input
                        id="crf-range"
                        className="fader-input"
                        type="range"
                        min={14}
                        max={45}
                        step={1}
                        value={qualityCrf}
                        onChange={(e) => setQualityCrf(Number(e.target.value))}
                      />
                    </div>
                  </div>
                </>
              )}

              {mode === "target_size" && (
                <>
                  <div className="preset-grid five">
                    {[8, 25, 50, 100, 500].map((mb) => (
                      <button
                        type="button"
                        key={mb}
                        className={`preset-item ${targetSizeMb === mb ? "active" : ""}`}
                        onClick={() => setTargetSizeMb(mb)}
                      >
                        {mb}M
                      </button>
                    ))}
                  </div>
                  <div>
                    <label className="field-label" htmlFor="target-mb-input">
                      {t.targetMbLabel}
                    </label>
                    <input
                      id="target-mb-input"
                      type="number"
                      min={1}
                      max={100000}
                      value={targetSizeMb}
                      onChange={(e) => setTargetSizeMb(Math.max(1, Number(e.target.value)))}
                    />
                  </div>
                </>
              )}
            </div>

            {/* Section 2: Encoder & Preset */}
            <div className="insp-section">
              <div className="insp-head">
                <label className="insp-title" htmlFor="encoder-select">
                  {t.secEncoder}
                </label>
                {activeEncoderInfo && (
                  <span className="hw-tag">
                    {activeEncoderInfo.hw ? "GPU" : "CPU"}
                  </span>
                )}
              </div>
              <select
                id="encoder-select"
                className="mono"
                value={encoder}
                onChange={(e) => setEncoder(e.target.value)}
              >
                {(caps?.encoders ?? []).map((enc) => (
                  <option key={enc.id} value={enc.id}>
                    {enc.label}
                  </option>
                ))}
              </select>
              <div>
                <span className="field-label">{t.speed}</span>
                <div className="seg-group">
                  {(
                    [
                      ["fast", t.speedFast],
                      ["balanced", t.speedBalanced],
                      ["max_compression", t.speedMax],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      type="button"
                      key={val}
                      className={`seg-btn ${speedPreset === val ? "active" : ""}`}
                      onClick={() => setSpeedPreset(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Section 3: Output Parameters */}
            <div className="insp-section">
              <div className="insp-title">{t.secOutput}</div>
              <div className="grid-2">
                <div>
                  <label className="field-label" htmlFor="res-select">
                    {t.resolution}
                  </label>
                  <select
                    id="res-select"
                    className="mono"
                    value={resolution}
                    onChange={(e) => setResolution(e.target.value)}
                  >
                    <option value="orig">{t.orig}</option>
                    <option value="2160">2160p (4K)</option>
                    <option value="1440">1440p (2K)</option>
                    <option value="1080">1080p</option>
                    <option value="720">720p</option>
                  </select>
                </div>
                <div>
                  <label className="field-label" htmlFor="fps-select">
                    {t.fps}
                  </label>
                  <select
                    id="fps-select"
                    className="mono"
                    value={fps}
                    onChange={(e) => setFps(e.target.value)}
                  >
                    <option value="orig">{t.orig}</option>
                    <option value="60">60 FPS</option>
                    <option value="30">30 FPS</option>
                  </select>
                </div>
                <div>
                  <label className="field-label" htmlFor="audio-select">
                    {t.audio}
                  </label>
                  <select
                    id="audio-select"
                    className="mono"
                    value={audioMode}
                    onChange={(e) => setAudioMode(e.target.value)}
                  >
                    <option value="opus_128">OPUS 128k</option>
                    <option value="aac_192">AAC 192k</option>
                    <option value="aac_128">AAC 128k</option>
                    <option value="copy">{t.audioCopy}</option>
                    <option value="none">{t.audioNone}</option>
                  </select>
                </div>
                <div>
                  <label className="field-label" htmlFor="container-select">
                    {t.container}
                  </label>
                  <select
                    id="container-select"
                    className="mono"
                    value={container}
                    onChange={(e) => setContainer(e.target.value)}
                  >
                    <option value="mp4">MP4</option>
                    <option value="mkv">MKV</option>
                    <option value="webm">WEBM</option>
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
          </div>

          <div className="inspector-footer">
            <div className="summary-line">
              <span>
                {activeEncoderInfo ? activeEncoderInfo.codec.toUpperCase() : "AV1"}{" "}
                {mode === "vmaf"
                  ? `VMAF ${targetVmaf}`
                  : mode === "quality"
                    ? `CRF ${qualityCrf}`
                    : `${targetSizeMb}MB`}
              </span>
              <span>
                {container.toUpperCase()} / {audioMode === "none" ? "NO AUDIO" : audioMode.replace("_", " ").toUpperCase()}
              </span>
            </div>
            {totalSavedBytes > 0 && (
              <div className="saved-row">
                <span>{t.savedTotal}</span>
                <strong className="mono">{formatBytes(totalSavedBytes)}</strong>
              </div>
            )}
            {isRunning ? (
              <button type="button" className="stop-btn" onClick={stopCompression}>
                <Square size={12} aria-hidden="true" />
                {t.stopBtn}
              </button>
            ) : (
              <button
                type="button"
                className="cta-btn"
                disabled={!caps?.ffmpeg_found || pendingCount === 0}
                onClick={startCompression}
              >
                {t.compressBtn}
                {pendingCount > 0 ? ` (${pendingCount})` : ""}
              </button>
            )}
          </div>
        </aside>
      </main>

      {/* Compact System Status Bar */}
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
                : `${t.statusCpu} ${activeEncoderInfo.codec.toUpperCase()}`}
            </span>
          )}
          {caps?.ffmpeg_found && (
            <span className="status-item">
              VMAF {caps.has_vmaf ? "ready" : "off"}
            </span>
          )}
        </div>
        <span>{t.statusRight}</span>
      </footer>
    </div>
  );
}
