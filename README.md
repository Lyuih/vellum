<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

# Vellum

> A multi-format offline personal library desktop client built around the **tactile feel of physical books**.

Place **comics, novels, and PDFs** together on one 3D European oak bookshelf, where every format keeps its own authentic binding form, paper materiality, typography, and page-turning physics.

---

## Features

### 1. Self-Managed Offline Personal Library
- **Direct upload, zero folder-watching headaches**: Upload book files, import comic image folders, or drag and drop files/folders straight onto the window.
- **Supported formats**: `CBZ`, `ZIP`, comic image folders, `EPUB` (auto-classified into Comic EPUB vs. reflowable Novel EPUB), `MOBI` / `AZW3` (comics & manga), `TXT`, `MD`, and `PDF` (auto-classified into scanned Comic PDF vs. text/document PDF).
- **Content-hash deduplication & managed storage**: Imported books are copied into Vellum's managed app library with cached JPEG covers and a local SQLite index—moving or deleting original files won't break your shelf, and deleting a book safely cleans up its managed copy.

### 2. Tactile 3D Book Craft & Physical Page Turning
- **Authentic physical bindings**: Distinguishes compact flush-trimmed **paperback tankobon** editions from taller cloth-bound **hardcovers** with board overhang, silk headbands, vertical CJK spine typography, dominant cover-palette extraction, and contact shadows.
- **4 physical paper stocks**: **Newsprint** (manga stock), **Coated** (color art stock), **Antique** (warm laid book paper), and **Book Wove**—rendered via a custom GLSL shader featuring multi-scale cellulose fiber relief, pulp clouding, Kubelka–Munk back-side ink show-through, and cut-edge catch-lights.
- **3 reading light moods**: Switch seamlessly between **Daylight** (window key), **Desk Lamp** (warm amber), and **Night** (cool moonlight).
- **240Hz page-turn physics**:
  - Strictly inextensible constant-arc-length book cross-section and turning kinematics—zero stretching and zero stack clipping.
  - **Hover corner peel & seamless handoff**: Hovering near the outer page edges gently lifts the corner and peeks at the page beneath; clicking hands off seamlessly into a full turn, while dragging dynamically tilts the fold into a conical roll.
  - **Multi-leaf cascading turns**: Rapid clicks or scroll turns cascade up to 4 airborne leaves cleanly in binding order.
  - **Real-time 2D projected soft shadows & fold-pocket occlusion**: Dynamic penumbra blur scales with lift height, with zero redraw overhead at rest.

### 3. Dedicated Comic & Manga Reading (Page-Based)
- One-click **RTL (`R ← L`)** manga and **LTR (`L → R`)** reading direction toggle, with `ComicInfo.xml` metadata support.
- **Smart double-page spread handling**: Detects wide panoramic spreads and wraparound covers, with one-click spread offset calibration (`3 ↔ 2`) so double-page artwork aligns seamlessly across the gutter.
- **Circular high-res reading loupe (`M`)**: Inspect fine screentones, linework, and small lettering up close.

### 4. Book-Grade Novel Typesetting (`EPUB 2/3`, `TXT`, `MD`)
- **CJK + Latin Canvas typesetter**: Smart line breaking with Kinsoku punctuation rules (no orphan closing marks at line start or opening marks at line end), justified alignment, 2-em Chinese first-line indents, chapter opener spacing & ornamental rules, `✦ ✦ ✦` scene dividers, running headers, centered folio numbers, and inline EPUB illustrations.
- **Encoding & TOC intelligence**: Automatic `UTF-8 / UTF-16 / GB18030` decoding and Chinese/English chapter detection for `.txt`, Markdown structure parsing for `.md`, and full EPUB 3 Nav & EPUB 2 NCX table-of-contents parsing.
- **Live anchor-preserving reflow**: Adjust typeface (**Serif / Kaiti / Sans**), font size, line height, and page margins from the **`Aa`** popover without ever losing your paragraph position.

### 5. Offline PDF Comics & Documents
- Ships with offline `pdfjs-dist` including JPEG2000 / JBIG2 WASM decoders and CJK CMaps—100% offline.
- Custom Rust `vellum://` protocol supports HTTP `Range` (`206 Partial Content`) byte-range streaming so large scanned manga PDFs open swiftly, split wide double-page spreads cleanly, and extract real covers and outlines automatically.

---

## Download & Install (Windows)

Grab the latest installer from [GitHub Releases](https://github.com/Lyuih/vellum/releases):

- **Recommended**: `Vellum_x.y.z_x64-setup.exe` (NSIS installer)
- **MSI package**: `Vellum_x.y.z_x64_en-US.msi`

> Requirements: Windows 10 / 11 (64-bit, uses the built-in WebView2 runtime).

---

## Keyboard & Mouse Controls

### Bookshelf Mode
| Shortcut / Action | Description |
| :--- | :--- |
| `←` / `→` or Mouse Wheel | Browse books along the shelf |
| `Enter` or Click active cover | Open the selected book |
| Drag & drop files/folders | Import directly into the library |
| `L` | Cycle lighting mood (Day / Lamp / Night) |
| `Esc` | Close drawers or menus |

### Reading Mode
| Shortcut / Action | Description |
| :--- | :--- |
| `←` / `→` / `Space` / `PageUp` / `PageDown` | Turn pages |
| Hover / Drag outer page corner | Preview corner peel / Interactive drag turn |
| `M` | Toggle circular high-res loupe |
| `B` | Toggle bookmark on current spread |
| `L` | Cycle lighting mood (Day / Lamp / Night) |
| `+` / `-` / `0` or Double-click | Zoom in / out / reset |
| `Esc` | Close loupe / drawer, or close book back to shelf |

---

## Development & Building

### Prerequisites
- [Node.js](https://nodejs.org/) 20+ and [pnpm](https://pnpm.io/) 9+
- [Rust](https://www.rust-lang.org/) (stable toolchain)
- Windows 10/11 with Microsoft C++ Build Tools & WebView2

### Commands

```bash
# Install frontend dependencies
pnpm install

# Run desktop app in dev mode (automatically syncs offline pdf.js assets)
pnpm tauri dev

# Run Rust backend unit tests
cd src-tauri
cargo test --no-default-features

# Type-check and build frontend bundle
pnpm build

# Build production Windows installers (NSIS .exe + MSI .msi)
pnpm tauri build
```

Installers are emitted to `src-tauri/target/release/bundle/`.

---

## Tech Stack & Project Layout

- **Desktop Shell & Backend**: [Tauri 2](https://v2.tauri.app/), Rust, SQLite (`rusqlite`), custom `vellum://` streaming protocol (covers, comic pages, EPUB assets, HTTP Range PDF stream)
- **Frontend UI**: React 19, TypeScript, Vite
- **3D & Physics Engine**: [Three.js](https://threejs.org/), custom GLSL physical paper shader, constant-arc-length book block solver, 240Hz free-edge tip spring
- **Document Engines**: Offline `pdfjs-dist` (with JPEG2000/JBIG2 WASM) + custom CJK/Latin Canvas novel typesetter

```text
.
├── scripts/
│   └── sync-pdfjs-assets.mjs   # Syncs offline pdf.js cmaps/fonts/wasm before build
├── src/
│   ├── api/bridge.ts           # Tauri IPC & vellum:// stream helpers
│   ├── components/             # Reading tray, book details drawer, TOC/bookmarks drawer
│   ├── engine/
│   │   ├── bookCurve.ts        # Constant-arc-length book stack & gutter solver
│   │   ├── bookMesh.ts         # 3D shelf book rigs (paperback & hardcover)
│   │   ├── pageCurl.ts         # Conical corner peel & 240Hz tip-spring physics
│   │   ├── paperMaterials.ts   # Physical paper relief, show-through & 2D shadow shader
│   │   ├── openBookEngine.ts   # Open-book engine, 4-leaf air pool & 2D shadow canvas
│   │   ├── pdfEngine.ts        # PDF comic detection, spread splitting & rendering
│   │   ├── novelEngine.ts      # EPUB / TXT / MD parser & encoding detector
│   │   ├── novelTypeset.ts     # CJK/Latin book typesetter & anchor-preserving reflow
│   │   └── stageController.ts  # Three.js scene, camera fitting, lighting & input
│   └── App.tsx                 # Main UI & state orchestration
└── src-tauri/
    └── src/
        ├── db.rs               # SQLite library & bookmarks storage
        ├── scanner.rs          # Managed library importer & content-hash dedup
        ├── formats/            # CBZ, image folder & EPUB 2/3 parsers
        └── lib.rs              # Tauri commands & vellum:// Range protocol handler
```

---

## Roadmap

- [x] Self-managed offline library (upload, folder import, drag-and-drop, content-hash dedup)
- [x] 3D oak bookshelf with distinct paperback & hardcover bindings
- [x] Physical paper shader, 3 light moods, 240Hz page turning & real-time 2D soft shadows
- [x] Full comic support (CBZ, ZIP, image folders, Comic EPUB, Comic MOBI / AZW3, scanned Comic PDF)
- [x] Full novel support (EPUB 2/3, TXT, MD typesetting & live reflow)
- [ ] Full-text search & inline text highlights / annotations
- [ ] Cross-platform macOS / Linux builds & automated GitHub Actions releases
