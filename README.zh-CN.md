<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

# Vellum

> 一款以**实体书阅读手感**为核心的多格式离线私人图书馆（Windows 桌面端）。

将**漫画、小说与 PDF** 安放在同一座 3D 橡木书架上，让每一种题材都拥有贴合实体纸书的装帧形态、纸张触感与翻页物理体验。

---

## 核心特性

### 1. 自托管离线私人书库
- **直接上传，无需挂载复杂目录**：支持一键上传书籍文件、导入漫画图片文件夹，或直接将文件/文件夹拖放至窗口上架。
- **支持格式**：`CBZ` / `ZIP` / 漫画图片文件夹 / `EPUB`（自动区分漫画 EPUB 与文字小说 EPUB）/ `MOBI` / `AZW3`（漫画与绘本）/ `TXT` / `MD` / `PDF`（自动区分扫描漫画 PDF 与文字文档 PDF）。
- **内容哈希去重与独立托管**：导入时自动复制到应用内置书库并生成封面缩略图与 SQLite 索引，原文件移动或删除不影响阅读；从书库删除时安全清理托管副本。

### 2. 实体书 3D 质感与物理翻页
- **真实装帧建模**：自动区分**平装单行本**（紧凑比例、齐平软封）与**精装硬壳书**（布面纹理、硬壳飘口、丝质堵头布），书架支持竖排中文书脊、封面配色提取与接地阴影。
- **4 种物理纸张质感**：内置**漫画轻型纸**、**铜版彩漫纸**、**米黄轻型纸**与**胶版书纸**，基于自定义着色器还原纸张微纤维凹凸、纸浆云纹、自然背透（Kubelka-Munk Show-through）与切口高光。
- **3 种阅读环境光**：支持**日光（窗光）**、**台灯（暖黄聚光）**与**夜读（冷月台灯）**一键切换。
- **240Hz 翻页动力学**：
  - 恒定弧长书页弯曲建模，翻页全程不拉伸、不穿模。
  - **鼠标悬停卷角与无跳变接力**：指针移至左右外缘时页角柔和翘起并透出下一页边缘，单击即可无缝接力翻页，按住拖拽则随手势方向形成真实锥形卷曲。
  - **多页连续翻动**：快速连点或滚轮翻页时，最多支持 4 页错峰在空中依次层叠翻过。
  - **实时 2D 弯曲软阴影与折缝遮蔽**：随页面抬起高度动态柔化投影，静止时零重绘开销。

### 3. 漫画专项体验（实体翻页，非条漫）
- 支持日漫**右开（`R ← L`）**与欧美/常规**左开（`L → R`）**一键切换，自动读取 `ComicInfo.xml` 元数据。
- **宽幅跨页双图智能切分**：自动识别双页跨图与环绕宽幅封面，提供 `3 ↔ 2` 起页奇偶对齐一键校准，保证跨页画面在书脊处严丝合缝。
- **高清圆形阅读放大镜（`M`）**：随时贴近检视网点、分镜细节与小字对白。

### 4. 小说实体书排版（EPUB 2/3 / TXT / MD）
- **书籍级中英文排版引擎**：支持避头尾禁则（Kinsoku）、正文两端对齐、中文首行两字缩进、章节扉页留白与装饰线、`✦ ✦ ✦` 场景分隔、页眉与居中页码，以及 EPUB 内嵌插图。
- **智能编码与章节识别**：TXT 自动识别 `UTF-8 / UTF-16 / GB18030` 编码并切分中英文章节，EPUB 完整解析 EPUB 3 Nav 与 EPUB 2 NCX 目录。
- **实时重排不丢进度**：底部 **`Aa 排版`** 面板支持随时切换 **宋体 / 楷体 / 黑体**、调节字号、行距与页边距，重排时按段落锚点精准保留当前阅读位置。

### 5. PDF 漫画与文档
- 内置离线 `pdfjs-dist` 与 JPEG2000 / JBIG2 WASM 解码器、CJK 字体映射，100% 离线可用。
- Rust 后端自定义协议支持 HTTP `Range`（`206 Partial Content`）分片流式加载，大体积扫描版漫画 PDF 也能快速打开并按需渲染；自动识别扫描漫画 PDF 与跨页双图并生成真实封面和目录。

---

## 下载与安装（Windows）

前往 [GitHub Releases](https://github.com/Lyuih/vellum/releases) 下载最新版本安装包：

- **推荐**：`Vellum_x.y.z_x64-setup.exe`（NSIS 安装程序）
- **MSI 安装包**：`Vellum_x.y.z_x64_en-US.msi`

> 运行环境要求：Windows 10 / 11（64 位，系统内置 WebView2 运行时）。

---

## 快捷键一览

### 书架模式
| 快捷键 / 操作 | 功能 |
| :--- | :--- |
| `←` / `→` 或鼠标滚轮 | 左右浏览书架 |
| `Enter` 或单击当前封面 | 翻开阅读 |
| 拖入文件 / 文件夹到窗口 | 导入书籍到书库 |
| `L` | 切换环境光（日光 / 台灯 / 夜读） |
| `Esc` | 关闭侧栏或菜单 |

### 阅读模式
| 快捷键 / 操作 | 功能 |
| :--- | :--- |
| `←` / `→` / `Space` / `PageUp` / `PageDown` | 物理翻页 |
| 鼠标悬停页角 / 按住拖拽页角 | 悬停卷角预览 / 自由拖拽翻页 |
| `M` | 开启 / 关闭高清阅读放大镜 |
| `B` | 夹入 / 取下当前页书签 |
| `L` | 切换环境光（日光 / 台灯 / 夜读） |
| `+` / `-` / `0` 或双击页面 | 放大 / 缩小 / 重置缩放 |
| `Esc` | 依次关闭放大镜、侧栏，或合书返回书架 |

---

## 本地开发与构建

### 环境要求
- [Node.js](https://nodejs.org/) 20+ 与 [pnpm](https://pnpm.io/) 9+
- [Rust](https://www.rust-lang.org/)（stable 工具链）
- Windows 10/11（需安装 Microsoft C++ Build Tools 与 WebView2）

### 常用命令

```bash
# 安装前端依赖
pnpm install

# 启动桌面客户端开发模式（自动同步离线 pdf.js 资源）
pnpm tauri dev

# 运行 Rust 后端单元测试
cd src-tauri
cargo test --no-default-features

# 仅构建前端资源
pnpm build

# 打包 Windows 正式安装包（NSIS .exe + MSI .msi）
pnpm tauri build
```

打包产物位于 `src-tauri/target/release/bundle/` 目录下。

---

## 技术架构

- **桌面容器与后端**：[Tauri 2](https://v2.tauri.app/) + Rust + SQLite（`rusqlite`）+ 自定义 `vellum://` 流式协议（封面 / 漫画页 / EPUB 插图 / HTTP Range PDF 流）
- **前端界面**：React 19 + TypeScript + Vite
- **3D 渲染与物理引擎**：[Three.js](https://threejs.org/) + 自定义物理纸张 GLSL Shader + 恒定弧长书块与 240Hz 纸边动力学求解器
- **文档解析与渲染**：离线 `pdfjs-dist`（含 JPEG2000 / JBIG2 WASM）+ 自研中英文 Canvas 实体书排版引擎

### 目录结构

```text
.
├── scripts/
│   └── sync-pdfjs-assets.mjs   # 构建前自动同步 pdfjs 离线 cmaps/fonts/wasm
├── src/
│   ├── api/bridge.ts           # Tauri IPC 与 vellum:// 资源流封装
│   ├── components/             # 底部阅读条、书籍装帧抽屉、目录书签抽屉
│   ├── engine/
│   │   ├── bookCurve.ts        # 恒定弧长实体书块与书脊弧谷求解器
│   │   ├── bookMesh.ts         # 3D 书架实体书建模（平装 / 精装）
│   │   ├── pageCurl.ts         # 锥形卷角与 240Hz 纸边弹性物理
│   │   ├── paperMaterials.ts   # 多尺度纸张微纤维、背透与 2D 阴影着色器
│   │   ├── openBookEngine.ts   # 翻开书籍主引擎、4 页并行池与实时阴影
│   │   ├── pdfEngine.ts        # PDF 漫画识别、跨页切分与高清渲染
│   │   ├── novelEngine.ts      # EPUB / TXT / MD 小说解析与编码探测
│   │   ├── novelTypeset.ts     # 中英文实体书 Canvas 排版与锚点重排
│   │   └── stageController.ts  # 3D 场景、相机适配、灯光与交互调度
│   └── App.tsx                 # 主界面与状态编排
└── src-tauri/
    └── src/
        ├── db.rs               # SQLite 书库与书签持久化
        ├── scanner.rs          # 自托管导入、哈希去重与索引调度
        ├── formats/            # CBZ / 图片文件夹 / EPUB 解析器
        └── lib.rs              # Tauri 命令与 vellum:// Range 协议处理
```

---

## 路线图

- [x] 自托管私人书库（上传 / 文件夹导入 / 拖放 / 哈希去重）
- [x] 3D 橡木书架与平装/精装实体书建模
- [x] 物理纸张着色器、3 种环境光、240Hz 翻页与实时 2D 软阴影
- [x] 漫画完整支持（CBZ / ZIP / 图片文件夹 / 漫画 EPUB / 漫画 MOBI & AZW3 / 扫描漫画 PDF）
- [x] 小说完整支持（EPUB 2/3 / TXT / MD 实体书排版与实时重排）
- [ ] 全文检索与划词高亮批注
- [ ] macOS / Linux 跨平台构建与 GitHub Actions 自动发版
