use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{Cursor, Read};
use std::path::Path;
use image::ImageReader;
use quick_xml::events::Event;
use quick_xml::Reader as XmlReader;
use zip::ZipArchive;

use crate::formats::{
    analyze_image_palette, is_hidden_rel_path, is_image_ext, nat_path_cmp, now_ms, pretty_stem_from_name,
    save_cover_thumbnail,
};
use crate::models::{BookRecord, ComicPageSpec, ComicSource, OutlineItem};

#[derive(Debug, Default)]
pub struct ComicInfoMeta {
    pub title: Option<String>,
    pub author: Option<String>,
    pub series: Option<String>,
    pub rtl: Option<bool>,
}

pub fn parse_comic_info_xml(xml: &str) -> ComicInfoMeta {
    let mut reader = XmlReader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    let mut cur_tag = String::new();
    let mut series = String::new();
    let mut title = String::new();
    let mut number = String::new();
    let mut volume = String::new();
    let mut writer = String::new();
    let mut penciller = String::new();
    let mut manga = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                cur_tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
            }
            Ok(Event::Text(t)) => {
                let val = t.unescape().map(|s| s.trim().to_string()).unwrap_or_default();
                if val.is_empty() {
                    continue;
                }
                match cur_tag.as_str() {
                    "series" => series = val,
                    "title" => title = val,
                    "number" => number = val,
                    "volume" => volume = val,
                    "writer" => writer = val,
                    "penciller" => penciller = val,
                    "manga" => manga = val.to_ascii_lowercase(),
                    _ => {}
                }
            }
            Ok(Event::End(_)) => cur_tag.clear(),
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    let full_title = if !series.is_empty() {
        let num = if !number.is_empty() { &number } else { &volume };
        if !title.is_empty() && !title.eq_ignore_ascii_case(&series) {
            if !num.is_empty() {
                format!("{series} #{num} – {title}")
            } else {
                format!("{series} – {title}")
            }
        } else if !num.is_empty() {
            format!("{series} {num}")
        } else {
            series.clone()
        }
    } else {
        title
    };

    let author = if !writer.is_empty() { writer } else { penciller };
    let rtl = match manga.as_str() {
        "yes" | "yesandrighttoleft" => Some(true),
        "no" => Some(false),
        _ => None,
    };

    ComicInfoMeta {
        title: if full_title.is_empty() { None } else { Some(full_title) },
        author: if author.is_empty() { None } else { Some(author) },
        series: if series.is_empty() { None } else { Some(series) },
        rtl,
    }
}

pub fn probe_dims_from_bytes(bytes: &[u8]) -> (u32, u32) {
    ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()
        .and_then(|r| r.into_dimensions().ok())
        .filter(|&(w, h)| w > 0 && h > 0)
        .unwrap_or((1000, 1450))
}

pub fn probe_dims_from_file(path: &Path) -> (u32, u32) {
    ImageReader::open(path)
        .ok()
        .and_then(|r| r.with_guessed_format().ok())
        .and_then(|r| r.into_dimensions().ok())
        .filter(|&(w, h)| w > 0 && h > 0)
        .unwrap_or((1000, 1450))
}

/// Classify wide double-page spreads, build virtual pages, pick optimal spread alignment (2 vs 3),
/// and build chapter outline from subfolder names.
pub fn plan_comic(raw: Vec<(String, u32, u32)>, rtl: bool) -> (Vec<ComicSource>, Vec<ComicPageSpec>, Vec<OutlineItem>, f64, usize) {
    let mut portraits: Vec<f64> = raw
        .iter()
        .map(|(_, w, h)| *w as f64 / (*h).max(1) as f64)
        .filter(|&a| a > 0.35 && a <= 1.15)
        .collect();
    portraits.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let single_aspect = if portraits.is_empty() {
        0.7
    } else {
        portraits[portraits.len() / 2]
    };
    let wide_threshold = 1.15_f64.max(single_aspect * 1.45);
    let cover_wide_threshold = 1.25_f64.max(single_aspect * 1.6);

    let sources: Vec<ComicSource> = raw
        .into_iter()
        .enumerate()
        .map(|(i, (name, w, h))| {
            let a = w as f64 / h.max(1) as f64;
            let wide = i > 0 && a > wide_threshold;
            let cover_wide = i == 0 && a > cover_wide_threshold;
            ComicSource { name, w, h, wide, cover_wide }
        })
        .collect();

    let (pages, outline, cut) = map_comic_pages(&sources, rtl);
    (sources, pages, outline, single_aspect.clamp(0.5, 1.2), cut)
}

pub fn map_comic_pages(sources: &[ComicSource], rtl: bool) -> (Vec<ComicPageSpec>, Vec<OutlineItem>, usize) {
    // Detect single common root directory inside archives so chapter names stay clean
    let first_segs: std::collections::HashSet<&str> = sources
        .iter()
        .filter_map(|s| {
            let norm = s.name.as_str();
            let mut it = norm.split(['/', '\\']).filter(|p| !p.is_empty());
            let first = it.next()?;
            it.next()?; // must have at least 2 segments
            Some(first)
        })
        .collect();
    let strip_prefix = if first_segs.len() == 1 && sources.iter().all(|s| s.name.contains('/') || s.name.contains('\\')) {
        Some(first_segs.into_iter().next().unwrap().to_string())
    } else {
        None
    };

    let mut pages = Vec::with_capacity(sources.len() + 8);
    let mut wide_starts = Vec::new();
    let mut chapter_first: BTreeMap<String, usize> = BTreeMap::new();
    let mut chapter_order: Vec<String> = Vec::new();

    for (i, s) in sources.iter().enumerate() {
        let mut segs: Vec<&str> = s.name.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
        if let Some(ref pre) = strip_prefix {
            if segs.first().map(|x| *x == pre.as_str()).unwrap_or(false) {
                segs.remove(0);
            }
        }
        let chapter = if segs.len() > 1 {
            segs[..segs.len() - 1].join(" / ")
        } else {
            String::new()
        };
        let first_page = pages.len() + 1;
        if !chapter.is_empty() && !chapter_first.contains_key(&chapter) {
            chapter_first.insert(chapter.clone(), first_page);
            chapter_order.push(chapter);
        }

        if i == 0 && s.cover_wide {
            pages.push(ComicPageSpec {
                src: i,
                crop: if rtl { "right" } else { "left" }.into(),
            });
        } else if s.wide {
            wide_starts.push(first_page);
            if rtl {
                pages.push(ComicPageSpec { src: i, crop: "right".into() });
                pages.push(ComicPageSpec { src: i, crop: "left".into() });
            } else {
                pages.push(ComicPageSpec { src: i, crop: "left".into() });
                pages.push(ComicPageSpec { src: i, crop: "right".into() });
            }
        } else {
            pages.push(ComicPageSpec { src: i, crop: "full".into() });
        }
    }

    let cut = if wide_starts.is_empty() {
        2
    } else {
        let odd = wide_starts.iter().filter(|&&p| p % 2 == 1).count();
        let even = wide_starts.len() - odd;
        if even > odd { 3 } else { 2 }
    };

    let outline = if chapter_order.len() >= 2 {
        chapter_order
            .into_iter()
            .filter_map(|t| chapter_first.get(&t).map(|&p| OutlineItem { title: t, page: p, depth: 0 }))
            .collect()
    } else {
        Vec::new()
    };

    (pages, outline, cut)
}

pub fn scan_cbz_archive(
    file_path: &Path,
    book_id: &str,
    original_name: &str,
    covers_dir: &Path,
) -> Result<(BookRecord, Vec<ComicSource>), String> {
    let meta_fs = std::fs::metadata(file_path).map_err(|e| format!("stat cbz: {e}"))?;
    let file = File::open(file_path).map_err(|e| format!("open cbz: {e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("read zip: {e}"))?;

    let mut img_names = Vec::new();
    let mut comic_info_name = None;
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|e| e.to_string())?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().to_string();
        if is_hidden_rel_path(&name) {
            continue;
        }
        if name.to_ascii_lowercase().ends_with("comicinfo.xml") {
            comic_info_name = Some(name);
        } else if is_image_ext(&name) {
            img_names.push(name);
        }
    }
    if img_names.is_empty() {
        return Err("Archive contains no comic images".into());
    }
    img_names.sort_by(|a, b| nat_path_cmp(a, b));

    let mut info = ComicInfoMeta::default();
    if let Some(ref ci_name) = comic_info_name {
        if let Ok(mut ent) = archive.by_name(ci_name) {
            let mut s = String::new();
            if ent.read_to_string(&mut s).is_ok() {
                info = parse_comic_info_xml(&s);
            }
        }
    }

    let mut raw = Vec::with_capacity(img_names.len());
    for name in &img_names {
        let mut ent = archive.by_name(name).map_err(|e| e.to_string())?;
        let mut buf = Vec::with_capacity(ent.size().min(128 * 1024) as usize);
        ent.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        let (w, h) = probe_dims_from_bytes(&buf);
        raw.push((name.clone(), w, h));
    }

    let rtl = info.rtl.unwrap_or(true);
    let (sources, pages, outline, aspect, cut) = plan_comic(raw, rtl);
    let path_str = file_path.to_string_lossy().to_string();
    let id = book_id.to_string();
    let fp = format!("cbz:{}:{}:{}", sources[0].name, sources.len(), meta_fs.len());

    // Extract cover + detect color vs B&W from up to 3 interior pages
    let mut cover_color = "#354552".to_string();
    let mut has_cover = false;
    if let Ok(mut ent) = archive.by_name(&sources[0].name) {
        let mut buf = Vec::new();
        if ent.read_to_end(&mut buf).is_ok() {
            let crop = if sources[0].cover_wide { Some(rtl) } else { None };
            let dest = covers_dir.join(format!("{id}.jpg"));
            if let Ok((hex, _)) = save_cover_thumbnail(&buf, crop, &dest) {
                cover_color = hex;
                has_cover = true;
            }
        }
    }

    let is_color = detect_zip_color(&mut archive, &sources);
    let title = info.title.unwrap_or_else(|| pretty_stem_from_name(original_name));
    let series = info.series.unwrap_or_default();

    let book = BookRecord {
        id,
        path: path_str,
        file_name: original_name.to_string(),
        kind: "comic".into(),
        format: "cbz".into(),
        title,
        author: info.author.unwrap_or_default(),
        series,
        page_count: pages.len(),
        aspect,
        rtl,
        spread_offset: if pages.len() > 1 { cut } else { 1 },
        form: "paperback".into(),
        paper_type: if is_color { "coated" } else { "news" }.into(),
        cover_color,
        has_cover,
        current_spread: 0,
        size_bytes: meta_fs.len(),
        fingerprint: fp,
        outline,
        added_at: now_ms(),
        opened_at: 0,
    };
    Ok((book, sources))
}

fn detect_zip_color(archive: &mut ZipArchive<File>, sources: &[ComicSource]) -> bool {
    if sources.len() < 2 {
        return false;
    }
    let mut votes = 0usize;
    let mut sampled = 0usize;
    for frac in [0.25_f64, 0.5, 0.75] {
        let idx = ((sources.len() as f64 * frac) as usize).clamp(1, sources.len() - 1);
        if let Ok(mut ent) = archive.by_name(&sources[idx].name) {
            let mut buf = Vec::new();
            if ent.read_to_end(&mut buf).is_ok() {
                if let Ok(img) = image::load_from_memory(&buf) {
                    let (_, col) = analyze_image_palette(&img);
                    if col {
                        votes += 1;
                    }
                    sampled += 1;
                }
            }
        }
    }
    sampled > 0 && votes * 2 >= sampled
}

/// Index a managed comic image folder inside the app's library storage.
pub fn scan_image_folder(
    dir_path: &Path,
    book_id: &str,
    original_name: &str,
    covers_dir: &Path,
) -> Result<(BookRecord, Vec<ComicSource>), String> {
    let mut files = Vec::new();
    let mut total_size = 0u64;
    let entries = std::fs::read_dir(dir_path).map_err(|e| format!("read dir: {e}"))?;
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if is_hidden_rel_path(&name) || !is_image_ext(&name) {
            continue;
        }
        total_size += entry.metadata().map(|m| m.len()).unwrap_or(0);
        files.push((name, p));
    }
    if files.len() < 2 {
        return Err("Not enough comic images in folder".into());
    }
    files.sort_by(|a, b| nat_path_cmp(&a.0, &b.0));

    let raw: Vec<(String, u32, u32)> = files
        .iter()
        .map(|(name, p)| {
            let (w, h) = probe_dims_from_file(p);
            (name.clone(), w, h)
        })
        .collect();

    let rtl = true;
    let (sources, pages, outline, aspect, cut) = plan_comic(raw, rtl);
    let path_str = dir_path.to_string_lossy().to_string();
    let id = book_id.to_string();
    let fp = format!("dir:{}:{}:{}", sources[0].name, sources.len(), total_size);

    let mut cover_color = "#354552".to_string();
    let mut has_cover = false;
    if let Ok(bytes) = std::fs::read(&files[0].1) {
        let crop = if sources[0].cover_wide { Some(rtl) } else { None };
        let dest = covers_dir.join(format!("{id}.jpg"));
        if let Ok((hex, _)) = save_cover_thumbnail(&bytes, crop, &dest) {
            cover_color = hex;
            has_cover = true;
        }
    }

    // Color vs mono check
    let mut color_votes = 0usize;
    let mut sampled = 0usize;
    for frac in [0.25_f64, 0.5, 0.75] {
        let idx = ((files.len() as f64 * frac) as usize).clamp(1, files.len() - 1);
        if let Ok(img) = image::open(&files[idx].1) {
            let (_, col) = analyze_image_palette(&img);
            if col {
                color_votes += 1;
            }
            sampled += 1;
        }
    }
    let is_color = sampled > 0 && color_votes * 2 >= sampled;
    let title = original_name.trim().to_string();

    let book = BookRecord {
        id,
        path: path_str,
        file_name: title.clone(),
        kind: "comic".into(),
        format: "folder".into(),
        title,
        author: String::new(),
        series: String::new(),
        page_count: pages.len(),
        aspect,
        rtl,
        spread_offset: if pages.len() > 1 { cut } else { 1 },
        form: "paperback".into(),
        paper_type: if is_color { "coated" } else { "news" }.into(),
        cover_color,
        has_cover,
        current_spread: 0,
        size_bytes: total_size,
        fingerprint: fp,
        outline,
        added_at: now_ms(),
        opened_at: 0,
    };
    Ok((book, sources))
}

/// Build a Comic BookRecord from a pre-extracted Comic EPUB image spine.
pub fn build_comic_epub_record(
    file_path: &Path,
    book_id: &str,
    original_name: &str,
    covers_dir: &Path,
    title: String,
    author: String,
    rtl: bool,
    image_paths: Vec<String>,
    toc_map: HashMap<String, usize>,
    toc_entries: Vec<(String, String, usize)>,
) -> Result<(BookRecord, Vec<ComicSource>), String> {
    let meta_fs = std::fs::metadata(file_path).map_err(|e| e.to_string())?;
    let file = File::open(file_path).map_err(|e| e.to_string())?;
    let mut archive = ZipArchive::new(file).map_err(|e| e.to_string())?;

    let mut raw = Vec::with_capacity(image_paths.len());
    for name in &image_paths {
        let mut ent = archive.by_name(name).map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        ent.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        let (w, h) = probe_dims_from_bytes(&buf);
        raw.push((name.clone(), w, h));
    }
    if raw.is_empty() {
        return Err("Comic EPUB has no images".into());
    }

    let (sources, pages, fallback_outline, aspect, cut) = plan_comic(raw, rtl);
    let mut first_page_of_src = HashMap::new();
    for (idx, p) in pages.iter().enumerate() {
        first_page_of_src.entry(p.src).or_insert(idx + 1);
    }
    let mut outline = Vec::new();
    for (label, href, depth) in toc_entries {
        if let Some(&src_idx) = toc_map.get(&href) {
            if let Some(&pg) = first_page_of_src.get(&src_idx) {
                outline.push(OutlineItem { title: label, page: pg, depth });
            }
        }
    }
    if outline.is_empty() {
        outline = fallback_outline;
    }

    let path_str = file_path.to_string_lossy().to_string();
    let id = book_id.to_string();
    let fp = format!("epub-comic:{}:{}:{}", sources[0].name, sources.len(), meta_fs.len());

    let mut cover_color = "#354552".to_string();
    let mut has_cover = false;
    if let Ok(mut ent) = archive.by_name(&sources[0].name) {
        let mut buf = Vec::new();
        if ent.read_to_end(&mut buf).is_ok() {
            let crop = if sources[0].cover_wide { Some(rtl) } else { None };
            let dest = covers_dir.join(format!("{id}.jpg"));
            if let Ok((hex, _)) = save_cover_thumbnail(&buf, crop, &dest) {
                cover_color = hex;
                has_cover = true;
            }
        }
    }
    let is_color = detect_zip_color(&mut archive, &sources);

    let book = BookRecord {
        id,
        path: path_str,
        file_name: original_name.to_string(),
        kind: "comic".into(),
        format: "epub".into(),
        title,
        author,
        series: String::new(),
        page_count: pages.len(),
        aspect,
        rtl,
        spread_offset: if pages.len() > 1 { cut } else { 1 },
        form: "paperback".into(),
        paper_type: if is_color { "coated" } else { "news" }.into(),
        cover_color,
        has_cover,
        current_spread: 0,
        size_bytes: meta_fs.len(),
        fingerprint: fp,
        outline,
        added_at: now_ms(),
        opened_at: 0,
    };
    Ok((book, sources))
}

/// Stream a single source image's raw bytes + MIME type on demand for the `vellum://` protocol.
pub fn read_comic_source_bytes(book: &BookRecord, src_name: &str) -> Result<(Vec<u8>, &'static str), String> {
    if book.format == "mobi" || book.format == "azw3" || src_name.starts_with("mobi:") {
        return crate::formats::mobi::read_mobi_record_bytes(Path::new(&book.path), src_name);
    }
    let mime = mime_for_name(src_name);
    if book.format == "folder" {
        let full = Path::new(&book.path).join(src_name);
        let bytes = std::fs::read(&full).map_err(|e| format!("read page file: {e}"))?;
        return Ok((bytes, mime));
    }
    let file = File::open(&book.path).map_err(|e| format!("open archive: {e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("read zip: {e}"))?;
    let mut ent = archive.by_name(src_name).map_err(|e| format!("missing entry {src_name}: {e}"))?;
    let mut bytes = Vec::with_capacity(ent.size() as usize);
    ent.read_to_end(&mut bytes).map_err(|e| format!("read entry: {e}"))?;
    Ok((bytes, mime))
}

pub fn mime_for_name(name: &str) -> &'static str {
    let low = name.to_ascii_lowercase();
    if low.ends_with(".png") {
        "image/png"
    } else if low.ends_with(".webp") {
        "image/webp"
    } else if low.ends_with(".gif") {
        "image/gif"
    } else if low.ends_with(".bmp") {
        "image/bmp"
    } else {
        "image/jpeg"
    }
}
