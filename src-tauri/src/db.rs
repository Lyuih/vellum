use std::path::Path;
use rusqlite::{params, Connection, OptionalExtension};
use crate::models::{BookPrefsPatch, BookRecord, BookmarkRecord, ComicSource, OutlineItem, PdfMetaSyncPayload};

pub struct LibraryDb {
    conn: Connection,
}

impl LibraryDb {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("create db dir: {e}"))?;
        }
        let conn = Connection::open(path).map_err(|e| format!("open sqlite: {e}"))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS books (
                 id TEXT PRIMARY KEY,
                 path TEXT NOT NULL UNIQUE,
                 file_name TEXT NOT NULL,
                 kind TEXT NOT NULL,
                 format TEXT NOT NULL,
                 title TEXT NOT NULL,
                 author TEXT NOT NULL DEFAULT '',
                 series TEXT NOT NULL DEFAULT '',
                 page_count INTEGER NOT NULL,
                 aspect REAL NOT NULL,
                 rtl INTEGER NOT NULL DEFAULT 0,
                 spread_offset INTEGER NOT NULL DEFAULT 2,
                 form TEXT NOT NULL DEFAULT 'hardcover',
                 paper_type TEXT NOT NULL DEFAULT 'wove',
                 cover_color TEXT NOT NULL DEFAULT '#344943',
                 has_cover INTEGER NOT NULL DEFAULT 0,
                 current_spread INTEGER NOT NULL DEFAULT 0,
                 size_bytes INTEGER NOT NULL DEFAULT 0,
                 fingerprint TEXT NOT NULL,
                 sources_json TEXT NOT NULL DEFAULT '[]',
                 outline_json TEXT NOT NULL DEFAULT '[]',
                 added_at INTEGER NOT NULL,
                 opened_at INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS bookmarks (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 book_id TEXT NOT NULL,
                 spread INTEGER NOT NULL,
                 label TEXT NOT NULL DEFAULT '',
                 created_at INTEGER NOT NULL,
                 UNIQUE(book_id, spread),
                 FOREIGN KEY(book_id) REFERENCES books(id) ON DELETE CASCADE
             );",
        )
        .map_err(|e| format!("init schema: {e}"))?;
        Ok(Self { conn })
    }

    fn row_to_book(r: &rusqlite::Row) -> rusqlite::Result<BookRecord> {
        let outline_json: String = r.get(19)?;
        let outline: Vec<OutlineItem> = serde_json::from_str(&outline_json).unwrap_or_default();
        Ok(BookRecord {
            id: r.get(0)?,
            path: r.get(1)?,
            file_name: r.get(2)?,
            kind: r.get(3)?,
            format: r.get(4)?,
            title: r.get(5)?,
            author: r.get(6)?,
            series: r.get(7)?,
            page_count: r.get::<_, i64>(8)? as usize,
            aspect: r.get(9)?,
            rtl: r.get::<_, i64>(10)? != 0,
            spread_offset: r.get::<_, i64>(11)? as usize,
            form: r.get(12)?,
            paper_type: r.get(13)?,
            cover_color: r.get(14)?,
            has_cover: r.get::<_, i64>(15)? != 0,
            current_spread: r.get::<_, i64>(16)? as usize,
            size_bytes: r.get::<_, i64>(17)? as u64,
            fingerprint: r.get(18)?,
            outline,
            added_at: r.get(20)?,
            opened_at: r.get(21)?,
        })
    }

    const BOOK_SELECT: &'static str =
        "SELECT id, path, file_name, kind, format, title, author, series, page_count, aspect,
                rtl, spread_offset, form, paper_type, cover_color, has_cover, current_spread, size_bytes,
                fingerprint, outline_json, added_at, opened_at FROM books";

    pub fn list_books(&self) -> Result<Vec<BookRecord>, String> {
        let sql = format!("{} ORDER BY added_at ASC", Self::BOOK_SELECT);
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], Self::row_to_book)
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn get_book(&self, book_id: &str) -> Result<Option<BookRecord>, String> {
        let sql = format!("{} WHERE id = ?1", Self::BOOK_SELECT);
        self.conn
            .query_row(&sql, params![book_id], Self::row_to_book)
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn get_book_sources(&self, book_id: &str) -> Result<Vec<ComicSource>, String> {
        let json: Option<String> = self
            .conn
            .query_row(
                "SELECT sources_json FROM books WHERE id = ?1",
                params![book_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(json
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default())
    }

    pub fn upsert_book(&self, b: &BookRecord, sources: &[ComicSource]) -> Result<(), String> {
        let sources_json = serde_json::to_string(sources).unwrap_or_else(|_| "[]".into());
        let outline_json = serde_json::to_string(&b.outline).unwrap_or_else(|_| "[]".into());
        self.conn
            .execute(
                "INSERT INTO books (
                    id, path, file_name, kind, format, title, author, series, page_count, aspect,
                    rtl, spread_offset, form, paper_type, cover_color, has_cover, current_spread, size_bytes,
                    fingerprint, sources_json, outline_json, added_at, opened_at
                 ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23)
                 ON CONFLICT(id) DO UPDATE SET
                    path = excluded.path,
                    file_name = excluded.file_name,
                    page_count = excluded.page_count,
                    aspect = excluded.aspect,
                    has_cover = excluded.has_cover,
                    size_bytes = excluded.size_bytes,
                    fingerprint = excluded.fingerprint,
                    sources_json = excluded.sources_json,
                    outline_json = excluded.outline_json",
                params![
                    b.id,
                    b.path,
                    b.file_name,
                    b.kind,
                    b.format,
                    b.title,
                    b.author,
                    b.series,
                    b.page_count as i64,
                    b.aspect,
                    if b.rtl { 1 } else { 0 },
                    b.spread_offset as i64,
                    b.form,
                    b.paper_type,
                    b.cover_color,
                    if b.has_cover { 1 } else { 0 },
                    b.current_spread as i64,
                    b.size_bytes as i64,
                    b.fingerprint,
                    sources_json,
                    outline_json,
                    b.added_at,
                    b.opened_at,
                ],
            )
            .map_err(|e| format!("upsert book: {e}"))?;
        Ok(())
    }

    pub fn delete_book(&self, book_id: &str) -> Result<(), String> {
        self.conn
            .execute("DELETE FROM books WHERE id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn update_progress(&self, book_id: &str, spread: usize, opened_at: i64) -> Result<(), String> {
        self.conn
            .execute(
                "UPDATE books SET current_spread = ?1, opened_at = ?2 WHERE id = ?3",
                params![spread as i64, opened_at, book_id],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn update_prefs(&self, book_id: &str, patch: &BookPrefsPatch) -> Result<Option<BookRecord>, String> {
        let Some(mut cur) = self.get_book(book_id)? else {
            return Ok(None);
        };
        if let Some(ref t) = patch.title {
            let clean = t.trim();
            if !clean.is_empty() {
                cur.title = clean.to_string();
            }
        }
        if let Some(ref a) = patch.author {
            cur.author = a.trim().to_string();
        }
        if let Some(rtl) = patch.rtl {
            cur.rtl = rtl;
        }
        if let Some(off) = patch.spread_offset {
            cur.spread_offset = off.clamp(1, 3);
        }
        if let Some(ref f) = patch.form {
            if f == "paperback" || f == "hardcover" {
                cur.form = f.clone();
            }
        }
        if let Some(ref p) = patch.paper_type {
            if matches!(p.as_str(), "news" | "coated" | "antique" | "wove") {
                cur.paper_type = p.clone();
            }
        }
        self.conn
            .execute(
                "UPDATE books SET title=?1, author=?2, rtl=?3, spread_offset=?4, form=?5, paper_type=?6 WHERE id=?7",
                params![
                    cur.title,
                    cur.author,
                    if cur.rtl { 1 } else { 0 },
                    cur.spread_offset as i64,
                    cur.form,
                    cur.paper_type,
                    cur.id,
                ],
            )
            .map_err(|e| e.to_string())?;
        Ok(Some(cur))
    }

    pub fn apply_pdf_meta(&self, book_id: &str, meta: &PdfMetaSyncPayload) -> Result<Option<BookRecord>, String> {
        let Some(mut cur) = self.get_book(book_id)? else {
            return Ok(None);
        };
        if meta.kind == "comic" || meta.kind == "pdf" {
            cur.kind = meta.kind.clone();
        }
        if let Some(ref t) = meta.title {
            let clean = t.trim();
            if !clean.is_empty() {
                cur.title = clean.to_string();
            }
        }
        if let Some(ref a) = meta.author {
            cur.author = a.trim().to_string();
        }
        cur.page_count = meta.page_count.max(1);
        cur.aspect = meta.aspect.clamp(0.45, 1.35);
        cur.rtl = meta.rtl;
        cur.spread_offset = meta.spread_offset.clamp(1, 3);
        if meta.form == "paperback" || meta.form == "hardcover" {
            cur.form = meta.form.clone();
        }
        if matches!(meta.paper_type.as_str(), "news" | "coated" | "antique" | "wove") {
            cur.paper_type = meta.paper_type.clone();
        }
        if !meta.cover_color.trim().is_empty() {
            cur.cover_color = meta.cover_color.trim().to_string();
        }
        cur.has_cover = meta.has_cover;
        cur.fingerprint = meta.fingerprint.clone();
        cur.outline = meta.outline.clone();

        let sources_json = serde_json::to_string(&meta.sources).unwrap_or_else(|_| "[]".into());
        let outline_json = serde_json::to_string(&cur.outline).unwrap_or_else(|_| "[]".into());

        self.conn
            .execute(
                "UPDATE books SET
                    kind=?1, title=?2, author=?3, page_count=?4, aspect=?5,
                    rtl=?6, spread_offset=?7, form=?8, paper_type=?9,
                    cover_color=?10, has_cover=?11, fingerprint=?12,
                    sources_json=?13, outline_json=?14
                 WHERE id=?15",
                params![
                    cur.kind,
                    cur.title,
                    cur.author,
                    cur.page_count as i64,
                    cur.aspect,
                    if cur.rtl { 1 } else { 0 },
                    cur.spread_offset as i64,
                    cur.form,
                    cur.paper_type,
                    cur.cover_color,
                    if cur.has_cover { 1 } else { 0 },
                    cur.fingerprint,
                    sources_json,
                    outline_json,
                    cur.id,
                ],
            )
            .map_err(|e| format!("apply pdf meta: {e}"))?;
        Ok(Some(cur))
    }

    pub fn update_novel_pagination(
        &self,
        book_id: &str,
        page_count: usize,
        outline: &[OutlineItem],
    ) -> Result<Option<BookRecord>, String> {
        let Some(mut cur) = self.get_book(book_id)? else {
            return Ok(None);
        };
        cur.page_count = page_count.max(1);
        cur.outline = outline.to_vec();
        let outline_json = serde_json::to_string(&cur.outline).unwrap_or_else(|_| "[]".into());
        self.conn
            .execute(
                "UPDATE books SET page_count=?1, outline_json=?2 WHERE id=?3",
                params![cur.page_count as i64, outline_json, cur.id],
            )
            .map_err(|e| format!("update novel pagination: {e}"))?;
        Ok(Some(cur))
    }

    pub fn list_bookmarks(&self, book_id: &str) -> Result<Vec<BookmarkRecord>, String> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, book_id, spread, label, created_at FROM bookmarks WHERE book_id = ?1 ORDER BY spread ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![book_id], |r| {
                Ok(BookmarkRecord {
                    id: r.get(0)?,
                    book_id: r.get(1)?,
                    spread: r.get::<_, i64>(2)? as usize,
                    label: r.get(3)?,
                    created_at: r.get(4)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn toggle_bookmark(&self, book_id: &str, spread: usize, label: &str, now: i64) -> Result<Vec<BookmarkRecord>, String> {
        let exists: Option<i64> = self
            .conn
            .query_row(
                "SELECT id FROM bookmarks WHERE book_id = ?1 AND spread = ?2",
                params![book_id, spread as i64],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(id) = exists {
            self.conn
                .execute("DELETE FROM bookmarks WHERE id = ?1", params![id])
                .map_err(|e| e.to_string())?;
        } else {
            self.conn
                .execute(
                    "INSERT INTO bookmarks (book_id, spread, label, created_at) VALUES (?1, ?2, ?3, ?4)",
                    params![book_id, spread as i64, label, now],
                )
                .map_err(|e| e.to_string())?;
        }
        self.list_bookmarks(book_id)
    }
}
