# Velox Design System (`DESIGN.md`)

Professional desktop utility design specification for **Velox** (Local Video Compressor).
References: **Linear**, **Raycast**, **DaVinci Resolve**, **CleanShot X**.

---

## 1. BAN LIST (Zero Tolerance)
- **NO gradients** on buttons, text, icons, panels, or backgrounds (zero cyan-to-purple, zero radial glows).
- **NO neon glows** (`box-shadow` with colored glow), glassmorphism (`backdrop-filter`), or colored outlines around cards.
- **NO decorative pill badges** (`border-radius: 999px`) in the header (`GPU готов`, `VMAF ✓`, version pills). Never show version numbers next to the app name in the header — keep only the clean brand name; place version only in GitHub release notes or tiny text in the bottom status bar.
- **NO lightning bolts (⚡), sparkles (✨), rockets, or emojis** anywhere in the UI, buttons, or logo.
- **NO giant empty dashed dropzone boxes** (`border-dashed`) with a bright CTA button floating in the center.
- **NO nested boxes** (cards inside bordered cards inside bordered panels). Use `1px` hairline dividers to separate flat regions.
- **NO low-contrast dark-on-dark disabled buttons** (every state must pass WCAG AA legibility).
- **Zero Explaining Copy (Slop-Bench / Anthropic v1.1):** Delete obvious secondary captions and marketing explanations inside the utility (no long sentences like "Прямой стриминг с диска без загрузки в ОЗУ — файлы любого объёма..." or hand-holding hints under sliders). Keep crisp technical labels only; hide extra context inside native `title` tooltips when needed.
- **No Over-Correction (No Reverse-Slop):** Do not over-correct into an acid-green hacker terminal with `0px` radii. Maintain calm native desktop engineering craft (`4px–6px` radii, neutral graphite) with **exactly ONE signature focal detail**: a custom calibrated VMAF tick-scale slider (`82 · 88 · 92 · 95 · 98`) with hairline graduation ticks and an exact numeric readout.

---

## 2. Color Palette (Strict Neutral Dark)

```css
:root {
  --bg-window: #0B0C0E;      /* Neutral graphite canvas, zero blue/green cast */
  --bg-surface: #111214;     /* Main workspace & inspector base */
  --bg-elevated: #16181D;    /* Inputs, selects, segmented controls, toolbar */
  --bg-hover: #1E2028;       /* Interactive hover */
  --bg-active: #252830;      /* Active / pressed state */

  --border-hairline: rgba(255, 255, 255, 0.07);
  --border-control: rgba(255, 255, 255, 0.11);
  --border-focus: rgba(255, 255, 255, 0.28);

  --text-primary: #EDEDEF;   /* >14:1 contrast on #0B0C0E */
  --text-secondary: #989BA6; /* ~6.6:1 contrast on #0B0C0E (WCAG AA) */
  --text-muted: #767985;     /* ~4.5:1 contrast on #0B0C0E (WCAG AA) */

  /* Single primary solid CTA accent: pure off-white with dark text */
  --cta-bg: #EDEDEF;
  --cta-hover: #FFFFFF;
  --cta-text: #0B0C0E;
  --cta-disabled-bg: #23252C;
  --cta-disabled-text: #7C7F8A;

  /* Single calm technical control accent (slider / active indicator / progress) */
  --accent: #3B82F6;

  /* Semantic 6px status dots & deltas only */
  --status-ok: #34D399;
  --status-warn: #EAB308;
  --status-err: #EF4444;
}
```

---

## 3. Typography & Desktop Density
- **UI Font:** `"Geist", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`, base `12.5px` / `13px`, crisp `1.35` line-height.
- **Technical Monospace:** `"JetBrains Mono", "Geist Mono", "Cascadia Mono", ui-monospace, SFMono-Regular, monospace` with `font-variant-numeric: tabular-nums` on **every** number, bitrate, FPS, resolution, VMAF score, CRF value, file size, ETA, codec (`AV1`, `HEVC`, `H264`, `OPUS`), and container (`MP4`, `MKV`, `WEBM`).
- **Control Geometry:**
  - Input / select / button height: `28px–32px`.
  - Border radius: `4px–6px` strictly. Zero `999px` pills.
  - Dividers: `1px solid var(--border-hairline)` full-bleed between toolbar, queue table, property inspector, and bottom status bar.

---

## 4. Layout Structure (Native Desktop Utility)
1. **Top Native Toolbar (`40px` height):**
   - Left: Minimalist geometric `V` SVG mark + `Velox` wordmark (plain text, `13px`, weight `600`).
   - Center/Left actions: `+ Добавить видео`, `Очистить готовые`, `Очистить`.
   - Right: Output directory selector (`Папка: ...`) + `RU / EN` toggle. Zero status pills.
2. **Main Split View (Hairline vertical divider, zero outer card padding):**
   - **Left — Queue & File Workspace (`flex: 1`):**
     - Column header row (`Файл`, `Параметры`, `Размер`, `Статус`) — looks like a real pro media queue from the very first second, even when empty.
     - Empty state: compact, understated centered table prompt (single subtle file icon, concise text `Перетащите видеофайлы или нажмите «Добавить видео»`, monospace format strip `MP4 · MKV · MOV · AVI · WEBM · TS`, zero dashed border box, zero bright floating CTA).
     - Populated state: crisp horizontal rows separated by `1px` hairlines — 16:9 thumbnail (`64×36`, `4px` radius), filename, monospace specs (`1920×1080 · 60 FPS · H264 · 03:45`), original size, trim toggle, inline `2px` progress bar, and `Before → After (-XX%)` delta + action buttons (`Открыть`, `Папка`).
   - **Right — Property Inspector (`320px` fixed width):**
     - Flat hairline-separated sections:
       1. **Режим сжатия** (3-way segmented control: `VMAF` / `CRF` / `Размер`) + compact preset strip + slim range slider with monospace readout.
       2. **Кодировщик** (select + 3-way speed priority `Быстро` / `Баланс` / `Макс`).
       3. **Параметры вывода** (dense 2-column form rows: `Разрешение`, `FPS`, `Аудио`, `Контейнер`, checkbox `Метаданные`).
     - Docked inspector footer: total saved bytes (when >0) + full-width solid `#EDEDEF` button `Сжать` (black `#0B0C0E` text; readable `#23252C` / `#7C7F8A` when disabled) or solid dark-red `Остановить`.
3. **Bottom System Status Bar (`26px` height):**
   - Monospace status indicators with `6px` solid dots:
     - `● GPU · AMD AMF AV1` (or CPU mode)
     - `● VMAF` (available / fallback)
     - `● FFmpeg 9.0.2`
   - Right side: `Direct Disk Stream · Offline · w3ritt`.
