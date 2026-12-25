use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineItem {
    pub title: String,
    pub page: usize,
    pub depth: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComicSource {
    pub name: String,
    pub w: u32,
    pub h: u32,
    pub wide: bool,
    #[serde(default)]
    pub cover_wide: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComicPageSpec {
    pub src: usize,
    pub crop: String, // "full" | "left" | "right"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookRecord {
    pub id: String,
    pub path: String,
    pub file_name: String,
    pub kind: String,         // "comic" | "novel" | "pdf"
    pub format: String,       // "cbz" | "folder" | "epub" | "txt" | "pdf"
    pub title: String,
    pub author: String,
    pub series: String,
    pub page_count: usize,
    pub aspect: f64,
    pub rtl: bool,
    pub spread_offset: usize, // 1, 2, or 3
    pub form: String,         // "paperback" | "hardcover"
    pub paper_type: String,   // "news" | "coated" | "antique" | "wove"
    pub cover_color: String,
    pub has_cover: bool,
    pub current_spread: usize,
    pub size_bytes: u64,
    pub fingerprint: String,
    pub outline: Vec<OutlineItem>,
    pub added_at: i64,
    pub opened_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkRecord {
    pub id: i64,
    pub book_id: String,
    pub spread: usize,
    pub label: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySnapshot {
    pub books: Vec<BookRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookOpenPayload {
    pub book: BookRecord,
    pub sources: Vec<ComicSource>,
    pub pages: Vec<ComicPageSpec>,
    pub bookmarks: Vec<BookmarkRecord>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookPrefsPatch {
    pub title: Option<String>,
    pub author: Option<String>,
    pub rtl: Option<bool>,
    pub spread_offset: Option<usize>,
    pub form: Option<String>,
    pub paper_type: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfMetaSyncPayload {
    pub kind: String,
    pub title: Option<String>,
    pub author: Option<String>,
    pub page_count: usize,
    pub aspect: f64,
    pub rtl: bool,
    pub spread_offset: usize,
    pub form: String,
    pub paper_type: String,
    pub cover_color: String,
    pub has_cover: bool,
    pub fingerprint: String,
    pub sources: Vec<ComicSource>,
    pub outline: Vec<OutlineItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpubSpineDoc {
    pub path: String,
    pub html: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpubTocEntry {
    pub title: String,
    pub href: String,
    pub fragment: String,
    pub depth: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpubNovelBundle {
    pub title: String,
    pub author: String,
    pub page_dir: String,
    pub cover_path: Option<String>,
    pub spine_docs: Vec<EpubSpineDoc>,
    pub toc: Vec<EpubTocEntry>,
    pub image_dims: std::collections::HashMap<String, [u32; 2]>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub added: usize,
    pub skipped: usize,
    pub failed: usize,
    pub total: usize,
}
