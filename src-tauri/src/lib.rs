mod db;
mod formats;
mod models;
mod scanner;

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::http::{Method, Request, Response, StatusCode};
use tauri::{Manager, State};

use crate::db::LibraryDb;
use crate::formats::comic::{map_comic_pages, read_comic_source_bytes};
use crate::formats::epub::{load_epub_novel_bundle, read_epub_asset_bytes};
use crate::formats::now_ms;
use crate::models::{
    BookOpenPayload, BookPrefsPatch, BookRecord, BookmarkRecord, EpubNovelBundle, ImportReport, LibrarySnapshot,
    OutlineItem, PdfMetaSyncPayload,
};
use crate::scanner::import_paths_into_library;

pub struct AppState {
    pub db: Mutex<LibraryDb>,
    pub library_dir: PathBuf,
    pub covers_dir: PathBuf,
}

#[tauri::command]
fn get_library(state: State<'_, AppState>) -> Result<LibrarySnapshot, String> {
    let db = state.db.lock().map_err(|_| "db lock poisoned".to_string())?;
    Ok(LibrarySnapshot {
        books: db.list_books()?,
    })
}

#[tauri::command]
fn import_paths(paths: Vec<String>, state: State<'_, AppState>) -> Result<(LibrarySnapshot, ImportReport), String> {
    let db = state.db.lock().map_err(|_| "db lock".to_string())?;
    let report = import_paths_into_library(&db, &paths, &state.library_dir, &state.covers_dir)?;
    let books = db.list_books()?;
    Ok((LibrarySnapshot { books }, report))
}

#[tauri::command]
fn remove_book(book_id: String, state: State<'_, AppState>) -> Result<LibrarySnapshot, String> {
    let db = state.db.lock().map_err(|_| "db lock".to_string())?;
    let existing = db.get_book(&book_id)?;
    db.delete_book(&book_id)?;

    // Remove cached cover thumbnail
    let cover = state.covers_dir.join(format!("{book_id}.jpg"));
    let _ = std::fs::remove_file(cover);

    // Safely remove Vellum's managed copy inside `library_dir` (never touch external files)
    if let Some(book) = existing {
        let managed = Path::new(&book.path);
        if managed.starts_with(&state.library_dir) {
            if managed.is_dir() {
                let _ = std::fs::remove_dir_all(managed);
            } else if managed.is_file() {
                let _ = std::fs::remove_file(managed);
            }
        }
    }

    Ok(LibrarySnapshot {
        books: db.list_books()?,
    })
}

#[tauri::command]
fn open_book(book_id: String, state: State<'_, AppState>) -> Result<BookOpenPayload, String> {
    let db = state.db.lock().map_err(|_| "db lock".to_string())?;
    let book = db
        .get_book(&book_id)?
        .ok_or_else(|| "Book not found".to_string())?;
    let sources = db.get_book_sources(&book_id)?;
    let (pages, _, _) = if !sources.is_empty() && (book.kind == "comic" || book.format == "pdf") {
        map_comic_pages(&sources, book.rtl)
    } else {
        (Vec::new(), Vec::new(), book.spread_offset)
    };
    let bookmarks = db.list_bookmarks(&book_id)?;
    Ok(BookOpenPayload {
        book,
        sources,
        pages,
        bookmarks,
    })
}

#[tauri::command]
fn update_book_progress(book_id: String, spread: usize, state: State<'_, AppState>) -> Result<(), String> {
    let db = state.db.lock().map_err(|_| "db lock".to_string())?;
    db.update_progress(&book_id, spread, now_ms())
}

#[tauri::command]
fn update_book_prefs(book_id: String, patch: BookPrefsPatch, state: State<'_, AppState>) -> Result<BookRecord, String> {
    let db = state.db.lock().map_err(|_| "db lock".to_string())?;
    db.update_prefs(&book_id, &patch)?
        .ok_or_else(|| "Book not found".to_string())
}

#[tauri::command]
fn toggle_bookmark(book_id: String, spread: usize, label: String, state: State<'_, AppState>) -> Result<Vec<BookmarkRecord>, String> {
    let db = state.db.lock().map_err(|_| "db lock".to_string())?;
    db.toggle_bookmark(&book_id, spread, &label, now_ms())
}

#[tauri::command]
fn sync_pdf_book_meta(
    book_id: String,
    mut meta: PdfMetaSyncPayload,
    cover_jpeg: Option<Vec<u8>>,
    state: State<'_, AppState>,
) -> Result<BookRecord, String> {
    if let Some(bytes) = cover_jpeg {
        if !bytes.is_empty() {
            std::fs::create_dir_all(&state.covers_dir).map_err(|e| format!("create covers dir: {e}"))?;
            let cover_file = state.covers_dir.join(format!("{book_id}.jpg"));
            std::fs::write(&cover_file, &bytes).map_err(|e| format!("write pdf cover: {e}"))?;
            meta.has_cover = true;
        }
    }
    let db = state.db.lock().map_err(|_| "db lock".to_string())?;
    db.apply_pdf_meta(&book_id, &meta)?
        .ok_or_else(|| "Book not found".to_string())
}

#[tauri::command]
fn load_epub_novel(book_id: String, state: State<'_, AppState>) -> Result<EpubNovelBundle, String> {
    let book_path = {
        let db = state.db.lock().map_err(|_| "db lock".to_string())?;
        db.get_book(&book_id)?
            .ok_or_else(|| "Book not found".to_string())?
            .path
    };
    load_epub_novel_bundle(Path::new(&book_path))
}

#[tauri::command]
fn sync_novel_pagination(
    book_id: String,
    page_count: usize,
    outline: Vec<OutlineItem>,
    state: State<'_, AppState>,
) -> Result<BookRecord, String> {
    let db = state.db.lock().map_err(|_| "db lock".to_string())?;
    db.update_novel_pagination(&book_id, page_count, &outline)?
        .ok_or_else(|| "Book not found".to_string())
}

fn parse_byte_range(header: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_str, end_str) = first.split_once('-')?;
    if start_str.is_empty() {
        let suffix: u64 = end_str.trim().parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start: u64 = start_str.trim().parse().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_str.trim().is_empty() {
        total - 1
    } else {
        end_str.trim().parse::<u64>().ok()?.min(total - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

fn handle_vellum_protocol(app: &tauri::AppHandle, req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    if req.method() == Method::OPTIONS {
        return Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header("Access-Control-Allow-Origin", "*")
            .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
            .header("Access-Control-Allow-Headers", "Range, Content-Type")
            .header("Access-Control-Expose-Headers", "Accept-Ranges, Content-Range, Content-Length")
            .body(Vec::new())
            .unwrap();
    }

    let uri = req.uri().to_string();
    let uri_path = req.uri().path();
    let stripped = uri
        .strip_prefix("vellum://localhost/")
        .or_else(|| uri.strip_prefix("http://vellum.localhost/"))
        .or_else(|| uri.strip_prefix("https://vellum.localhost/"))
        .unwrap_or(uri_path);
    let path_only = stripped.split('?').next().unwrap_or("");
    let parts: Vec<&str> = path_only.split('/').filter(|s| !s.is_empty()).collect();

    let state = app.state::<AppState>();

    if parts.len() == 2 && parts[0] == "cover" {
        let book_id = parts[1];
        let cover_file = state.covers_dir.join(format!("{book_id}.jpg"));
        if let Ok(bytes) = std::fs::read(&cover_file) {
            return Response::builder()
                .status(StatusCode::OK)
                .header("Content-Type", "image/jpeg")
                .header("Access-Control-Allow-Origin", "*")
                .header("Cache-Control", "public, max-age=3600")
                .body(bytes)
                .unwrap();
        }
    } else if parts.len() == 2 && parts[0] == "file" {
        let book_id = parts[1];
        let book_info = {
            let Ok(db) = state.db.lock() else {
                return Response::builder().status(StatusCode::INTERNAL_SERVER_ERROR).body(Vec::new()).unwrap();
            };
            db.get_book(book_id).ok().flatten().map(|b| (b.path, b.format))
        };
        if let Some((path_str, fmt)) = book_info {
            let content_type = match fmt.as_str() {
                "pdf" => "application/pdf",
                "epub" => "application/epub+zip",
                "md" => "text/markdown; charset=utf-8",
                "txt" => "text/plain; charset=utf-8",
                _ => "application/octet-stream",
            };
            if let Ok(mut file) = File::open(&path_str) {
                if let Ok(meta) = file.metadata() {
                    let total = meta.len();
                    if req.method() == Method::HEAD {
                        return Response::builder()
                            .status(StatusCode::OK)
                            .header("Content-Type", content_type)
                            .header("Accept-Ranges", "bytes")
                            .header("Content-Length", total.to_string())
                            .header("Access-Control-Allow-Origin", "*")
                            .header("Access-Control-Expose-Headers", "Accept-Ranges, Content-Range, Content-Length")
                            .body(Vec::new())
                            .unwrap();
                    }
                    if let Some(range_val) = req.headers().get("range").and_then(|v| v.to_str().ok()) {
                        if let Some((start, end)) = parse_byte_range(range_val, total) {
                            let len = (end - start + 1) as usize;
                            let mut buf = vec![0u8; len];
                            if file.seek(SeekFrom::Start(start)).is_ok() && file.read_exact(&mut buf).is_ok() {
                                return Response::builder()
                                    .status(StatusCode::PARTIAL_CONTENT)
                                    .header("Content-Type", content_type)
                                    .header("Accept-Ranges", "bytes")
                                    .header("Content-Range", format!("bytes {start}-{end}/{total}"))
                                    .header("Content-Length", len.to_string())
                                    .header("Access-Control-Allow-Origin", "*")
                                    .header("Access-Control-Expose-Headers", "Accept-Ranges, Content-Range, Content-Length")
                                    .header("Cache-Control", "private, max-age=3600")
                                    .body(buf)
                                    .unwrap();
                            }
                        } else {
                            return Response::builder()
                                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                                .header("Content-Range", format!("bytes */{total}"))
                                .header("Access-Control-Allow-Origin", "*")
                                .body(Vec::new())
                                .unwrap();
                        }
                    }
                    let mut all = Vec::with_capacity(total as usize);
                    if file.read_to_end(&mut all).is_ok() {
                        return Response::builder()
                            .status(StatusCode::OK)
                            .header("Content-Type", content_type)
                            .header("Accept-Ranges", "bytes")
                            .header("Content-Length", all.len().to_string())
                            .header("Access-Control-Allow-Origin", "*")
                            .header("Access-Control-Expose-Headers", "Accept-Ranges, Content-Range, Content-Length")
                            .header("Cache-Control", "private, max-age=3600")
                            .body(all)
                            .unwrap();
                    }
                }
            }
        }
    } else if parts.len() >= 3 && parts[0] == "asset" {
        let book_id = parts[1];
        let encoded_entry = parts[2..].join("/");
        let entry_path = urlencoding::decode(&encoded_entry)
            .map(|s| s.into_owned())
            .unwrap_or(encoded_entry);
        let book_path = {
            let Ok(db) = state.db.lock() else {
                return Response::builder().status(StatusCode::INTERNAL_SERVER_ERROR).body(Vec::new()).unwrap();
            };
            db.get_book(book_id).ok().flatten().map(|b| b.path)
        };
        if let Some(path_str) = book_path {
            if let Ok((bytes, mime)) = read_epub_asset_bytes(Path::new(&path_str), &entry_path) {
                return Response::builder()
                    .status(StatusCode::OK)
                    .header("Content-Type", mime)
                    .header("Access-Control-Allow-Origin", "*")
                    .header("Cache-Control", "private, max-age=3600")
                    .body(bytes)
                    .unwrap();
            }
        }
    } else if parts.len() == 3 && parts[0] == "page" {
        let book_id = parts[1];
        if let Ok(src_idx) = parts[2].parse::<usize>() {
            let lookup = {
                let Ok(db) = state.db.lock() else {
                    return Response::builder().status(StatusCode::INTERNAL_SERVER_ERROR).body(Vec::new()).unwrap();
                };
                match (db.get_book(book_id), db.get_book_sources(book_id)) {
                    (Ok(Some(b)), Ok(srcs)) => srcs.get(src_idx).map(|s| (b, s.name.clone())),
                    _ => None,
                }
            };
            if let Some((book, src_name)) = lookup {
                if let Ok((bytes, mime)) = read_comic_source_bytes(&book, &src_name) {
                    return Response::builder()
                        .status(StatusCode::OK)
                        .header("Content-Type", mime)
                        .header("Access-Control-Allow-Origin", "*")
                        .header("Cache-Control", "private, max-age=3600")
                        .body(bytes)
                        .unwrap();
                }
            }
        }
    }

    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header("Access-Control-Allow-Origin", "*")
        .body(Vec::new())
        .unwrap()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_uri_scheme_protocol("vellum", |ctx, req| {
            handle_vellum_protocol(ctx.app_handle(), &req)
        })
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let db_path = data_dir.join("library.sqlite");
            let library_dir = data_dir.join("library");
            let covers_dir = data_dir.join("covers");
            std::fs::create_dir_all(&library_dir)?;
            std::fs::create_dir_all(&covers_dir)?;
            let db = LibraryDb::open(&db_path).map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            app.manage(AppState {
                db: Mutex::new(db),
                library_dir,
                covers_dir,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_library,
            import_paths,
            remove_book,
            open_book,
            update_book_progress,
            update_book_prefs,
            toggle_bookmark,
            sync_pdf_book_meta,
            load_epub_novel,
            sync_novel_pagination,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Vellum");
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgb};
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn make_png_bytes(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let img = ImageBuffer::from_fn(w, h, |_x, _y| Rgb(rgb));
        let mut cursor = std::io::Cursor::new(Vec::new());
        img.write_to(&mut cursor, image::ImageFormat::Png).unwrap();
        cursor.into_inner()
    }

    #[test]
    fn test_managed_library_import_dedup_and_delete() {
        let root = std::env::temp_dir().join(format!("vellum_managed_test_{}", now_ms()));
        let uploads_dir = root.join("user_uploads");
        let folder_manga = uploads_dir.join("Colorful Comic Vol 02");
        let managed_lib = root.join("app_data").join("library");
        let covers_dir = root.join("app_data").join("covers");
        std::fs::create_dir_all(&folder_manga).unwrap();
        std::fs::create_dir_all(&managed_lib).unwrap();
        std::fs::create_dir_all(&covers_dir).unwrap();

        // 1. Create a CBZ without ComicInfo.xml to verify original filename becomes title
        let cbz_path = uploads_dir.join("星海剑谭 01.cbz");
        {
            let file = std::fs::File::create(&cbz_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            zw.start_file("00_cover.png", opts).unwrap();
            zw.write_all(&make_png_bytes(160, 240, [40, 60, 120])).unwrap();
            zw.start_file("01.png", opts).unwrap();
            zw.write_all(&make_png_bytes(160, 240, [242, 242, 240])).unwrap();
            zw.start_file("02.png", opts).unwrap();
            zw.write_all(&make_png_bytes(160, 240, [240, 240, 238])).unwrap();
            zw.start_file("03_spread.png", opts).unwrap();
            zw.write_all(&make_png_bytes(320, 240, [238, 238, 236])).unwrap();
            zw.finish().unwrap();
        }

        // 2. Create a loose comic image folder (3 colorful pages)
        for i in 1..=3 {
            std::fs::write(folder_manga.join(format!("page_{i:02}.png")), make_png_bytes(160, 240, [220, 60, 80])).unwrap();
        }

        let db = LibraryDb::open(&root.join("app_data").join("library.sqlite")).unwrap();

        // 3. Import both the CBZ file and the image folder into managed library
        let rep = import_paths_into_library(
            &db,
            &[
                cbz_path.to_string_lossy().to_string(),
                folder_manga.to_string_lossy().to_string(),
            ],
            &managed_lib,
            &covers_dir,
        )
        .unwrap();
        assert_eq!(rep.added, 2);
        assert_eq!(rep.skipped, 0);
        assert_eq!(rep.failed, 0);
        assert_eq!(rep.total, 2);

        // 4. Re-importing the exact same CBZ deduplicates cleanly
        let dup = import_paths_into_library(
            &db,
            &[cbz_path.to_string_lossy().to_string()],
            &managed_lib,
            &covers_dir,
        )
        .unwrap();
        assert_eq!(dup.added, 0);
        assert_eq!(dup.skipped, 1);

        // 5. Delete user's original source files — Vellum's managed copies must still read cleanly!
        std::fs::remove_dir_all(&uploads_dir).unwrap();

        let books = db.list_books().unwrap();
        let cbz_book = books.iter().find(|b| b.format == "cbz").unwrap();
        assert_eq!(cbz_book.title, "星海剑谭 01");
        assert_eq!(cbz_book.file_name, "星海剑谭 01.cbz");
        assert!(Path::new(&cbz_book.path).starts_with(&managed_lib));
        let cbz_sources = db.get_book_sources(&cbz_book.id).unwrap();
        let (raw_bytes, mime) = read_comic_source_bytes(cbz_book, &cbz_sources[3].name).unwrap();
        assert_eq!(mime, "image/png");
        assert!(raw_bytes.len() > 64);

        let folder_book = books.iter().find(|b| b.format == "folder").unwrap();
        assert_eq!(folder_book.title, "Colorful Comic Vol 02");
        assert!(Path::new(&folder_book.path).starts_with(&managed_lib));
        let folder_sources = db.get_book_sources(&folder_book.id).unwrap();
        let (f_bytes, _) = read_comic_source_bytes(folder_book, &folder_sources[0].name).unwrap();
        assert!(f_bytes.len() > 64);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_pdf_byte_range_and_meta_sync() {
        assert_eq!(parse_byte_range("bytes=0-1023", 5000), Some((0, 1023)));
        assert_eq!(parse_byte_range("bytes=4000-9999", 5000), Some((4000, 4999)));
        assert_eq!(parse_byte_range("bytes=4500-", 5000), Some((4500, 4999)));
        assert_eq!(parse_byte_range("bytes=-500", 5000), Some((4500, 4999)));
        assert_eq!(parse_byte_range("bytes=5000-6000", 5000), None);

        let root = std::env::temp_dir().join(format!("vellum_pdf_meta_test_{}", now_ms()));
        let managed_lib = root.join("library");
        let covers_dir = root.join("covers");
        std::fs::create_dir_all(&managed_lib).unwrap();
        std::fs::create_dir_all(&covers_dir).unwrap();

        let src_pdf = root.join("电锯人 01.pdf");
        std::fs::write(&src_pdf, b"%PDF-1.7\n%mock comic pdf bytes\n").unwrap();

        let db = LibraryDb::open(&root.join("library.sqlite")).unwrap();
        let rep = import_paths_into_library(
            &db,
            &[src_pdf.to_string_lossy().to_string()],
            &managed_lib,
            &covers_dir,
        )
        .unwrap();
        assert_eq!(rep.added, 1);

        let initial = db.list_books().unwrap().pop().unwrap();
        assert_eq!(initial.format, "pdf");
        assert!(initial.fingerprint.starts_with("pdf-pending:"));

        let updated = db
            .apply_pdf_meta(
                &initial.id,
                &PdfMetaSyncPayload {
                    kind: "comic".into(),
                    title: Some("电锯人 01".into()),
                    author: Some("藤本树".into()),
                    page_count: 4,
                    aspect: 0.7,
                    rtl: true,
                    spread_offset: 2,
                    form: "paperback".into(),
                    paper_type: "news".into(),
                    cover_color: "#442228".into(),
                    has_cover: true,
                    fingerprint: "pdf-v2:3:31".into(),
                    sources: vec![
                        crate::models::ComicSource { name: "pdf:1".into(), w: 700, h: 1000, wide: false, cover_wide: false },
                        crate::models::ComicSource { name: "pdf:2".into(), w: 1400, h: 1000, wide: true, cover_wide: false },
                        crate::models::ComicSource { name: "pdf:3".into(), w: 700, h: 1000, wide: false, cover_wide: false },
                    ],
                    outline: vec![crate::models::OutlineItem { title: "第 1 话".into(), page: 2, depth: 0 }],
                },
            )
            .unwrap()
            .unwrap();

        assert_eq!(updated.kind, "comic");
        assert_eq!(updated.form, "paperback");
        assert_eq!(updated.rtl, true);
        assert_eq!(updated.page_count, 4);
        assert_eq!(updated.outline.len(), 1);
        let srcs = db.get_book_sources(&updated.id).unwrap();
        assert_eq!(srcs.len(), 3);
        let (pages, _, _) = map_comic_pages(&srcs, updated.rtl);
        assert_eq!(pages.len(), 4);
        assert_eq!(pages[1].crop, "right");
        assert_eq!(pages[2].crop, "left");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_novel_epub_paired_tags_toc_and_assets() {
        let root = std::env::temp_dir().join(format!("vellum_epub_novel_test_{}", now_ms()));
        let managed_lib = root.join("library");
        let covers_dir = root.join("covers");
        std::fs::create_dir_all(&managed_lib).unwrap();
        std::fs::create_dir_all(&covers_dir).unwrap();

        let epub_path = root.join("测试小说.epub");
        {
            let file = std::fs::File::create(&epub_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            zw.start_file("META-INF/container.xml", opts).unwrap();
            zw.write_all(
                br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"></rootfile></rootfiles></container>"#,
            )
            .unwrap();
            // Intentionally use paired `<item></item>` & `<itemref></itemref>` (non-self-closing!)
            zw.start_file("OEBPS/content.opf", opts).unwrap();
            zw.write_all(
                r#"<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/opf" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>银灯书肆录</dc:title>
    <dc:creator>林深</dc:creator>
    <meta name="cover" content="cov"></meta>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"></item>
    <item id="cov" href="images/cover.png" media-type="image/png"></item>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"></item>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"></item>
  </manifest>
  <spine toc="ncx">
    <itemref idref="ch1"></itemref>
    <itemref idref="ch2"></itemref>
  </spine>
</package>"#.as_bytes(),
            )
            .unwrap();
            zw.start_file("OEBPS/toc.ncx", opts).unwrap();
            zw.write_all(
                r#"<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="np1" playOrder="1"><navLabel><text>第一章 雨夜书灯</text></navLabel><content src="text/ch1.xhtml"/></navPoint>
    <navPoint id="np2" playOrder="2"><navLabel><text>第二章 旧纸余温</text></navLabel><content src="text/ch2.xhtml"/></navPoint>
  </navMap>
</ncx>"#.as_bytes(),
            )
            .unwrap();
            zw.start_file("OEBPS/images/cover.png", opts).unwrap();
            zw.write_all(&make_png_bytes(180, 260, [48, 86, 72])).unwrap();
            zw.start_file("OEBPS/text/ch1.xhtml", opts).unwrap();
            zw.write_all(
                "<html><body><h1>第一章 雨夜书灯</h1><p>秋雨落了一整夜，巷口旧书铺的铜铃在风里轻轻作响。店主拨亮案头黄铜台灯，摊开一本泛黄的线装笔记本，纸页间透出淡淡的松烟与旧木气息。</p><img src=\"../images/cover.png\"/></body></html>".as_bytes(),
            )
            .unwrap();
            zw.start_file("OEBPS/text/ch2.xhtml", opts).unwrap();
            zw.write_all(
                "<html><body><h1>第二章 旧纸余温</h1><p>清晨雾气未散，书架顶层的银色灰尘在斜射进来的日光里缓缓漂浮。他用指腹摩挲着书脊布面，翻开折角的那一页。</p></body></html>".as_bytes(),
            )
            .unwrap();
            zw.finish().unwrap();
        }

        let db = LibraryDb::open(&root.join("library.sqlite")).unwrap();
        let rep = import_paths_into_library(
            &db,
            &[epub_path.to_string_lossy().to_string()],
            &managed_lib,
            &covers_dir,
        )
        .unwrap();
        assert_eq!(rep.added, 1);

        let book = db.list_books().unwrap().pop().unwrap();
        assert_eq!(book.kind, "novel");
        assert_eq!(book.title, "银灯书肆录");
        assert_eq!(book.author, "林深");
        assert!(book.has_cover);

        let bundle = load_epub_novel_bundle(Path::new(&book.path)).unwrap();
        assert_eq!(bundle.spine_docs.len(), 2);
        assert_eq!(bundle.toc.len(), 2);
        assert_eq!(bundle.toc[0].title, "第一章 雨夜书灯");
        assert_eq!(bundle.toc[0].href, "OEBPS/text/ch1.xhtml");
        assert_eq!(bundle.image_dims.get("OEBPS/images/cover.png"), Some(&[180, 260]));

        let (asset_bytes, mime) = read_epub_asset_bytes(Path::new(&book.path), "OEBPS/images/cover.png").unwrap();
        assert_eq!(mime, "image/png");
        assert!(asset_bytes.len() > 64);

        let _ = std::fs::remove_dir_all(&root);
    }

    fn build_mock_mobi_bytes(
        title_utf8: &str,
        author_utf8: &str,
        encryption: u16,
        html_bytes: &[u8],
        images: &[Vec<u8>],
        cover_offset: Option<u32>,
        thumb_offset: Option<u32>,
        resc_xml: Option<&str>,
    ) -> Vec<u8> {
        let mut records: Vec<Vec<u8>> = Vec::new();
        let first_image_index: u32 = 2; // rec0 = header, rec1 = HTML text, rec2.. = images
        let kf8_boundary = resc_xml.map(|_| first_image_index + images.len() as u32);

        // Build EXTH block
        let mut exth = Vec::new();
        let mut exth_entries: Vec<(u32, Vec<u8>)> = vec![
            (503, title_utf8.as_bytes().to_vec()),
            (100, author_utf8.as_bytes().to_vec()),
        ];
        if let Some(c) = cover_offset {
            exth_entries.push((201, c.to_be_bytes().to_vec()));
        }
        if let Some(t) = thumb_offset {
            exth_entries.push((203, t.to_be_bytes().to_vec()));
        }
        if let Some(b) = kf8_boundary {
            exth_entries.push((121, b.to_be_bytes().to_vec()));
        }
        let exth_payload_len: usize = exth_entries.iter().map(|(_, v)| 8 + v.len()).sum();
        exth.extend_from_slice(b"EXTH");
        exth.extend_from_slice(&((12 + exth_payload_len) as u32).to_be_bytes());
        exth.extend_from_slice(&(exth_entries.len() as u32).to_be_bytes());
        for (ty, val) in exth_entries {
            exth.extend_from_slice(&ty.to_be_bytes());
            exth.extend_from_slice(&((8 + val.len()) as u32).to_be_bytes());
            exth.extend_from_slice(&val);
        }

        // Build Record 0 (16-byte PalmDOC + 232-byte MOBI header + EXTH)
        let mut rec0 = vec![0u8; 16 + 232];
        rec0[0..2].copy_from_slice(&1u16.to_be_bytes()); // uncompressed text
        rec0[4..8].copy_from_slice(&(html_bytes.len() as u32).to_be_bytes());
        rec0[8..10].copy_from_slice(&1u16.to_be_bytes()); // 1 text record
        rec0[10..12].copy_from_slice(&4096u16.to_be_bytes());
        rec0[12..14].copy_from_slice(&encryption.to_be_bytes());
        rec0[16..20].copy_from_slice(b"MOBI");
        rec0[20..24].copy_from_slice(&232u32.to_be_bytes());
        rec0[28..32].copy_from_slice(&65001u32.to_be_bytes()); // UTF-8
        rec0[108..112].copy_from_slice(&first_image_index.to_be_bytes());
        rec0[128..132].copy_from_slice(&0x40u32.to_be_bytes()); // EXTH present
        rec0.extend_from_slice(&exth);

        records.push(rec0);
        records.push(html_bytes.to_vec());
        for im in images {
            records.push(im.clone());
        }
        if let Some(xml) = resc_xml {
            records.push(b"BOUNDARY".to_vec());
            let mut resc = b"RESC".to_vec();
            resc.extend_from_slice(xml.as_bytes());
            records.push(resc);
        }

        // Assemble PalmDB container
        let mut out = vec![0u8; 78 + records.len() * 8];
        out[0..10].copy_from_slice(b"Comic_Test");
        out[60..68].copy_from_slice(b"BOOKMOBI");
        out[76..78].copy_from_slice(&(records.len() as u16).to_be_bytes());

        let mut cur_off = out.len() as u32;
        for (i, rec) in records.iter().enumerate() {
            let entry_pos = 78 + i * 8;
            out[entry_pos..entry_pos + 4].copy_from_slice(&cur_off.to_be_bytes());
            cur_off += rec.len() as u32;
        }
        for rec in records {
            out.extend_from_slice(&rec);
        }
        out
    }

    #[test]
    fn test_mobi_comic_import_spread_ordering_and_drm() {
        let root = std::env::temp_dir().join(format!("vellum_mobi_comic_test_{}", now_ms()));
        let managed_lib = root.join("library");
        let covers_dir = root.join("covers");
        std::fs::create_dir_all(&managed_lib).unwrap();
        std::fs::create_dir_all(&covers_dir).unwrap();

        // Images relative to first_image_index:
        //  0: Page 2 (portrait)
        //  1: Tiny cover thumbnail (thumb_offset = 1 -> MUST be excluded!)
        //  2: Cover (cover_offset = 2 -> MUST be moved to index 0!)
        //  3: Page 1 (portrait, referenced first in HTML recindex="00004")
        //  4: Wide double-page spread (360x240 -> MUST split into RTL right + left!)
        let imgs = vec![
            make_png_bytes(180, 260, [242, 240, 236]),
            make_png_bytes(60, 80, [40, 60, 120]),
            make_png_bytes(180, 260, [45, 70, 130]),
            make_png_bytes(180, 260, [240, 238, 234]),
            make_png_bytes(360, 240, [235, 235, 232]),
        ];
        let html = br#"<html><body><img recindex="00004"/><img recindex="00001"/><img recindex="00005"/></body></html>"#;
        let resc = r#"<package><spine page-progression-direction="rtl"/></package>"#;

        let mobi_path = root.join("电锯人_01.mobi");
        std::fs::write(
            &mobi_path,
            build_mock_mobi_bytes("电锯人 01", "藤本树", 0, html, &imgs, Some(2), Some(1), Some(resc)),
        )
        .unwrap();

        // Also test a DRM-encrypted MOBI (must be rejected cleanly, not crash)
        let drm_path = root.join("locked.mobi");
        std::fs::write(
            &drm_path,
            build_mock_mobi_bytes("Locked", "", 2, html, &imgs, Some(2), Some(1), None),
        )
        .unwrap();

        let db = LibraryDb::open(&root.join("library.sqlite")).unwrap();
        let rep = import_paths_into_library(
            &db,
            &[
                mobi_path.to_string_lossy().to_string(),
                drm_path.to_string_lossy().to_string(),
            ],
            &managed_lib,
            &covers_dir,
        )
        .unwrap();
        assert_eq!(rep.added, 1);
        assert_eq!(rep.failed, 1);

        let book = db.list_books().unwrap().pop().unwrap();
        assert_eq!(book.kind, "comic");
        assert_eq!(book.format, "mobi");
        assert_eq!(book.title, "电锯人 01");
        assert_eq!(book.author, "藤本树");
        assert_eq!(book.rtl, true);
        assert!(book.has_cover);
        // 4 real comic images (thumb skipped): Cover + Page1 + Page2 + WideSpread(2 pages) = 5 virtual pages!
        assert_eq!(book.page_count, 5);

        let srcs = db.get_book_sources(&book.id).unwrap();
        assert_eq!(srcs.len(), 4);
        // Order must be: Cover (abs rec 4), HTML first recindex 4 -> abs rec 5, recindex 1 -> abs rec 2, wide spread -> abs rec 6
        assert_eq!(srcs[0].name, "mobi:4:png");
        assert_eq!(srcs[1].name, "mobi:5:png");
        assert_eq!(srcs[2].name, "mobi:2:png");
        assert_eq!(srcs[3].name, "mobi:6:png");
        assert!(srcs[3].wide);

        // Verify O(1) record streaming returns valid PNG bytes
        let (bytes, mime) = read_comic_source_bytes(&book, &srcs[0].name).unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!(bytes, imgs[2]);

        let _ = std::fs::remove_dir_all(&root);
    }
}
