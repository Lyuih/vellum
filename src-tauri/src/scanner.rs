use std::path::{Path, PathBuf};
use walkdir::WalkDir;

use crate::db::LibraryDb;
use crate::formats::comic::{scan_cbz_archive, scan_image_folder};
use crate::formats::epub::scan_epub_file;
use crate::formats::mobi::scan_mobi_file;
use crate::formats::{
    hash_file_id, hash_image_dir_id, is_hidden_segment, is_image_ext, nat_path_cmp, now_ms, pretty_stem_from_name,
};
use crate::models::{BookRecord, ComicSource, ImportReport};

enum ImportOutcome {
    Added,
    Skipped,
}

fn scan_generic_book(
    managed_path: &Path,
    book_id: &str,
    original_name: &str,
    kind: &str,
    format: &str,
) -> Result<(BookRecord, Vec<ComicSource>), String> {
    let meta_fs = std::fs::metadata(managed_path).map_err(|e| e.to_string())?;
    let path_str = managed_path.to_string_lossy().to_string();
    let est_pages = if kind == "pdf" {
        ((meta_fs.len() / 45_000) as usize).clamp(12, 800)
    } else {
        ((meta_fs.len() / 1800) as usize).clamp(16, 1200)
    };
    let book = BookRecord {
        id: book_id.to_string(),
        path: path_str,
        file_name: original_name.to_string(),
        kind: kind.into(),
        format: format.into(),
        title: pretty_stem_from_name(original_name),
        author: String::new(),
        series: String::new(),
        page_count: est_pages,
        aspect: if kind == "pdf" { 0.72 } else { 0.68 },
        rtl: false,
        spread_offset: 1,
        form: "hardcover".into(),
        paper_type: if kind == "novel" { "antique" } else { "wove" }.into(),
        cover_color: if kind == "pdf" { "#2a3e59" } else { "#57323b" }.into(),
        has_cover: false,
        current_spread: 0,
        size_bytes: meta_fs.len(),
        fingerprint: if kind == "pdf" {
            format!("pdf-pending:{}", meta_fs.len())
        } else {
            format!("{format}:{}", meta_fs.len())
        },
        outline: Vec::new(),
        added_at: now_ms(),
        opened_at: 0,
    };
    Ok((book, Vec::new()))
}

fn collect_direct_images(dir: &Path) -> Vec<(String, PathBuf)> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut imgs = Vec::new();
    for ent in rd.flatten() {
        let p = ent.path();
        if p.is_file() {
            let name = ent.file_name().to_string_lossy().to_string();
            if !is_hidden_segment(&name) && is_image_ext(&name) {
                imgs.push((name, p));
            }
        }
    }
    imgs.sort_by(|a, b| nat_path_cmp(&a.0, &b.0));
    imgs
}

/// Copy a single book file into Vellum's managed library folder, index it, and store it in SQLite.
fn import_single_file(
    db: &LibraryDb,
    src_path: &Path,
    library_dir: &Path,
    covers_dir: &Path,
) -> Result<ImportOutcome, String> {
    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(ext.as_str(), "cbz" | "zip" | "epub" | "mobi" | "azw3" | "txt" | "md" | "pdf") {
        return Err(format!("Unsupported file type: .{ext}"));
    }

    let original_name = src_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled")
        .to_string();
    let book_id = hash_file_id(src_path)?;

    if db.get_book(&book_id)?.is_some() {
        return Ok(ImportOutcome::Skipped);
    }

    std::fs::create_dir_all(library_dir).map_err(|e| format!("create library dir: {e}"))?;
    let managed_path = library_dir.join(format!("{book_id}.{ext}"));
    std::fs::copy(src_path, &managed_path).map_err(|e| format!("copy file to library: {e}"))?;

    let scanned = match ext.as_str() {
        "cbz" | "zip" => scan_cbz_archive(&managed_path, &book_id, &original_name, covers_dir),
        "epub" => scan_epub_file(&managed_path, &book_id, &original_name, covers_dir),
        "mobi" | "azw3" => scan_mobi_file(&managed_path, &book_id, &original_name, covers_dir),
        "txt" | "md" => scan_generic_book(&managed_path, &book_id, &original_name, "novel", &ext),
        "pdf" => scan_generic_book(&managed_path, &book_id, &original_name, "pdf", "pdf"),
        _ => unreachable!(),
    };

    match scanned {
        Ok((book, sources)) => {
            db.upsert_book(&book, &sources)?;
            Ok(ImportOutcome::Added)
        }
        Err(err) => {
            let _ = std::fs::remove_file(&managed_path);
            let _ = std::fs::remove_file(covers_dir.join(format!("{book_id}.jpg")));
            Err(err)
        }
    }
}

/// Copy a comic image folder into Vellum's managed library folder (`library/<book_id>/`) and index it.
fn import_image_folder(
    db: &LibraryDb,
    src_dir: &Path,
    images: &[(String, PathBuf)],
    library_dir: &Path,
    covers_dir: &Path,
) -> Result<ImportOutcome, String> {
    if images.len() < 2 {
        return Err("Folder has fewer than 2 comic images".into());
    }
    let original_name = src_dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("Comic")
        .to_string();
    let book_id = hash_image_dir_id(src_dir, images)?;

    if db.get_book(&book_id)?.is_some() {
        return Ok(ImportOutcome::Skipped);
    }

    let managed_dir = library_dir.join(&book_id);
    std::fs::create_dir_all(&managed_dir).map_err(|e| format!("create managed folder: {e}"))?;
    for (name, src_file) in images {
        let dest = managed_dir.join(name);
        if let Err(e) = std::fs::copy(src_file, &dest) {
            let _ = std::fs::remove_dir_all(&managed_dir);
            return Err(format!("copy comic page: {e}"));
        }
    }

    match scan_image_folder(&managed_dir, &book_id, &original_name, covers_dir) {
        Ok((book, sources)) => {
            db.upsert_book(&book, &sources)?;
            Ok(ImportOutcome::Added)
        }
        Err(err) => {
            let _ = std::fs::remove_dir_all(&managed_dir);
            let _ = std::fs::remove_file(covers_dir.join(format!("{book_id}.jpg")));
            Err(err)
        }
    }
}

/// Import one or more uploaded/dropped files or folders into Vellum's self-managed library.
pub fn import_paths_into_library(
    db: &LibraryDb,
    raw_paths: &[String],
    library_dir: &Path,
    covers_dir: &Path,
) -> Result<ImportReport, String> {
    let mut added = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;

    let mut handle_outcome = |res: Result<ImportOutcome, String>| match res {
        Ok(ImportOutcome::Added) => added += 1,
        Ok(ImportOutcome::Skipped) => skipped += 1,
        Err(_) => failed += 1,
    };

    for raw in raw_paths {
        let p = Path::new(raw);
        if p.is_file() {
            handle_outcome(import_single_file(db, p, library_dir, covers_dir));
        } else if p.is_dir() {
            let direct_imgs = collect_direct_images(p);
            if direct_imgs.len() >= 2 {
                handle_outcome(import_image_folder(db, p, &direct_imgs, library_dir, covers_dir));
                continue;
            }
            // Otherwise walk subdirectories to import nested book archives or comic volume folders
            let mut found_any = false;
            for entry in WalkDir::new(p)
                .follow_links(false)
                .into_iter()
                .filter_entry(|e| {
                    e.depth() == 0
                        || e.file_name()
                            .to_str()
                            .map(|s| !is_hidden_segment(s))
                            .unwrap_or(false)
                })
                .flatten()
            {
                let ep = entry.path();
                if ep == p {
                    continue;
                }
                if ep.is_dir() {
                    let imgs = collect_direct_images(ep);
                    if imgs.len() >= 2 {
                        found_any = true;
                        handle_outcome(import_image_folder(db, ep, &imgs, library_dir, covers_dir));
                    }
                } else if ep.is_file() {
                    let ext = ep
                        .extension()
                        .and_then(|e| e.to_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if matches!(ext.as_str(), "cbz" | "zip" | "epub" | "mobi" | "azw3" | "txt" | "md" | "pdf") {
                        found_any = true;
                        handle_outcome(import_single_file(db, ep, library_dir, covers_dir));
                    }
                }
            }
            if !found_any {
                handle_outcome(Err(String::new()));
            }
        } else {
            handle_outcome(Err(String::new()));
        }
    }

    let total = db.list_books()?.len();
    Ok(ImportReport {
        added,
        skipped,
        failed,
        total,
    })
}
