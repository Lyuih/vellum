use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use quick_xml::events::Event;
use quick_xml::Reader as XmlReader;
use zip::ZipArchive;

use crate::formats::comic::build_comic_epub_record;
use crate::formats::{now_ms, pretty_stem_from_name, save_cover_thumbnail};
use crate::models::{BookRecord, ComicSource};

fn resolve_rel(base_dir: &str, href: &str) -> String {
    let clean = href.split('#').next().unwrap_or("").split('?').next().unwrap_or("");
    let decoded = urlencoding::decode(clean).map(|s| s.into_owned()).unwrap_or_else(|_| clean.to_string());
    let mut out: Vec<&str> = if decoded.starts_with('/') {
        Vec::new()
    } else {
        base_dir.split('/').filter(|s| !s.is_empty()).collect()
    };
    for seg in decoded.split(['/', '\\']) {
        match seg {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            s => out.push(s),
        }
    }
    out.join("/")
}

fn dir_of(path: &str) -> &str {
    path.rfind('/').map(|i| &path[..i]).unwrap_or("")
}

fn read_zip_text(archive: &mut ZipArchive<File>, name: &str) -> Option<String> {
    let mut ent = archive.by_name(name).ok()?;
    let mut s = String::new();
    ent.read_to_string(&mut s).ok()?;
    Some(s)
}

fn attr_val(e: &quick_xml::events::BytesStart<'_>, target: &str) -> Option<String> {
    for a in e.attributes().flatten() {
        let key = String::from_utf8_lossy(a.key.local_name().as_ref()).to_ascii_lowercase();
        if key == target {
            return a.unescape_value().ok().map(|v| v.trim().to_string());
        }
    }
    None
}

/// Extract (image paths, stripped text length) from an XHTML document inside an EPUB.
fn inspect_xhtml(xml: &str, doc_dir: &str, all_names: &HashMap<String, String>) -> (Vec<String>, usize) {
    let mut reader = XmlReader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    let mut imgs = Vec::new();
    let mut text_chars = 0usize;
    let mut in_skip = 0usize;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if matches!(tag.as_str(), "script" | "style" | "head" | "title") {
                    in_skip += 1;
                } else if tag == "img" || tag == "image" {
                    let raw = attr_val(&e, "src").or_else(|| attr_val(&e, "href"));
                    if let Some(href) = raw {
                        if !href.starts_with("data:") {
                            let resolved = resolve_rel(doc_dir, &href);
                            if let Some(actual) = all_names.get(&resolved.to_ascii_lowercase()) {
                                imgs.push(actual.clone());
                            }
                        }
                    }
                }
            }
            Ok(Event::Empty(e)) => {
                let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if tag == "img" || tag == "image" {
                    let raw = attr_val(&e, "src").or_else(|| attr_val(&e, "href"));
                    if let Some(href) = raw {
                        if !href.starts_with("data:") {
                            let resolved = resolve_rel(doc_dir, &href);
                            if let Some(actual) = all_names.get(&resolved.to_ascii_lowercase()) {
                                imgs.push(actual.clone());
                            }
                        }
                    }
                }
            }
            Ok(Event::Text(t)) => {
                if in_skip == 0 {
                    if let Ok(s) = t.unescape() {
                        text_chars += s.chars().filter(|c| !c.is_whitespace()).count();
                    }
                }
            }
            Ok(Event::End(e)) => {
                let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if matches!(tag.as_str(), "script" | "style" | "head" | "title") && in_skip > 0 {
                    in_skip -= 1;
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    (imgs, text_chars)
}

/// Scan an EPUB file: automatically distinguishes visual Comic EPUBs (fixed-layout / image-per-page)
/// from Novel EPUBs so both sit naturally on the same 3D bookshelf with distinct archetypes.
pub fn scan_epub_file(
    file_path: &Path,
    book_id: &str,
    original_name: &str,
    covers_dir: &Path,
) -> Result<(BookRecord, Vec<ComicSource>), String> {
    let meta_fs = std::fs::metadata(file_path).map_err(|e| e.to_string())?;
    let file = File::open(file_path).map_err(|e| e.to_string())?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("open epub zip: {e}"))?;

    let mut all_names: HashMap<String, String> = HashMap::new();
    for i in 0..archive.len() {
        if let Ok(ent) = archive.by_index(i) {
            if !ent.is_dir() {
                let name = ent.name().to_string();
                all_names.insert(name.to_ascii_lowercase(), name);
            }
        }
    }

    // Locate OPF path from META-INF/container.xml
    let mut opf_path = None;
    if let Some(container_key) = all_names.get("meta-inf/container.xml").cloned() {
        if let Some(xml) = read_zip_text(&mut archive, &container_key) {
            let mut r = XmlReader::from_str(&xml);
            let mut buf = Vec::new();
            loop {
                match r.read_event_into(&mut buf) {
                    Ok(Event::Empty(e)) | Ok(Event::Start(e)) => {
                        if String::from_utf8_lossy(e.local_name().as_ref()).eq_ignore_ascii_case("rootfile") {
                            if let Some(fp) = attr_val(&e, "full-path") {
                                let resolved = resolve_rel("", &fp);
                                opf_path = all_names.get(&resolved.to_ascii_lowercase()).cloned();
                                break;
                            }
                        }
                    }
                    Ok(Event::Eof) | Err(_) => break,
                    _ => {}
                }
                buf.clear();
            }
        }
    }
    if opf_path.is_none() {
        opf_path = all_names.values().find(|n| n.to_ascii_lowercase().ends_with(".opf")).cloned();
    }
    let opf_path = opf_path.ok_or_else(|| "Invalid EPUB: missing OPF".to_string())?;
    let opf_xml = read_zip_text(&mut archive, &opf_path).ok_or_else(|| "Unreadable OPF".to_string())?;
    let opf_dir = dir_of(&opf_path).to_string();

    let mut title = String::new();
    let mut author = String::new();
    let mut fixed_layout = false;
    let mut cover_id: Option<String> = None;
    let mut cover_path: Option<String> = None;
    let mut page_dir = String::new();
    let mut manifest: HashMap<String, (String, String)> = HashMap::new(); // id -> (fullPath, mediaType)
    let mut spine: Vec<String> = Vec::new();
    let mut cur_tag = String::new();
    let mut in_layout_meta = false;

    let mut r = XmlReader::from_str(&opf_xml);
    r.config_mut().trim_text(true);
    let mut buf = Vec::new();
    loop {
        match r.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if tag == "meta" {
                    if attr_val(&e, "property").as_deref() == Some("rendition:layout") {
                        in_layout_meta = true;
                    }
                    if attr_val(&e, "name").as_deref() == Some("cover") {
                        cover_id = attr_val(&e, "content");
                    }
                } else if tag == "spine" {
                    if let Some(dir) = attr_val(&e, "page-progression-direction") {
                        page_dir = dir.to_ascii_lowercase();
                    }
                }
                cur_tag = tag;
            }
            Ok(Event::Empty(e)) => {
                let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if tag == "meta" && attr_val(&e, "name").as_deref() == Some("cover") {
                    cover_id = attr_val(&e, "content");
                } else if tag == "item" {
                    if let (Some(id), Some(href)) = (attr_val(&e, "id"), attr_val(&e, "href")) {
                        let media = attr_val(&e, "media-type").unwrap_or_default().to_ascii_lowercase();
                        let props = attr_val(&e, "properties").unwrap_or_default();
                        let resolved = resolve_rel(&opf_dir, &href);
                        if let Some(actual) = all_names.get(&resolved.to_ascii_lowercase()).cloned() {
                            if props.split_whitespace().any(|p| p == "cover-image") {
                                cover_path = Some(actual.clone());
                            }
                            manifest.insert(id, (actual, media));
                        }
                    }
                } else if tag == "itemref" {
                    if attr_val(&e, "linear").as_deref() != Some("no") {
                        if let Some(idref) = attr_val(&e, "idref") {
                            spine.push(idref);
                        }
                    }
                }
            }
            Ok(Event::Text(t)) => {
                let txt = t.unescape().map(|s| s.trim().to_string()).unwrap_or_default();
                if txt.is_empty() {
                    continue;
                }
                if in_layout_meta && txt.eq_ignore_ascii_case("pre-paginated") {
                    fixed_layout = true;
                } else if cur_tag == "title" && title.is_empty() {
                    title = txt;
                } else if cur_tag == "creator" && author.is_empty() {
                    author = txt;
                }
            }
            Ok(Event::End(e)) => {
                let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if tag == "meta" {
                    in_layout_meta = false;
                }
                cur_tag.clear();
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    if cover_path.is_none() {
        if let Some(ref cid) = cover_id {
            if let Some((p, m)) = manifest.get(cid) {
                if m.starts_with("image/") {
                    cover_path = Some(p.clone());
                }
            }
        }
    }
    if title.is_empty() {
        title = pretty_stem_from_name(original_name);
    }

    // Sample spine to classify Comic EPUB vs Novel EPUB
    let spine_items: Vec<(String, String)> = spine
        .iter()
        .filter_map(|id| manifest.get(id).cloned())
        .collect();
    let sample_count = spine_items.len().min(10);
    let mut img_pages = 0usize;
    let mut total_chars = 0usize;
    let mut sampled = 0usize;
    for k in 0..sample_count {
        let idx = if sample_count <= 1 {
            0
        } else {
            k * (spine_items.len() - 1) / (sample_count - 1)
        };
        let (ref p, ref media) = spine_items[idx];
        if media.starts_with("image/") {
            img_pages += 1;
            sampled += 1;
        } else if let Some(xml) = read_zip_text(&mut archive, p) {
            let (imgs, chars) = inspect_xhtml(&xml, dir_of(p), &all_names);
            sampled += 1;
            total_chars += chars;
            if !imgs.is_empty() && chars < 80 {
                img_pages += 1;
            }
        }
    }
    let avg_chars = if sampled > 0 { total_chars / sampled } else { 0 };
    let is_comic_epub = sampled >= 2 && img_pages * 100 >= sampled * 78 && (fixed_layout || avg_chars < 60);

    if is_comic_epub {
        let mut image_paths = Vec::new();
        let mut spine_img_map = HashMap::new();
        for (p, media) in &spine_items {
            if media.starts_with("image/") {
                spine_img_map.entry(p.clone()).or_insert(image_paths.len());
                image_paths.push(p.clone());
            } else if let Some(xml) = read_zip_text(&mut archive, p) {
                let (imgs, _) = inspect_xhtml(&xml, dir_of(p), &all_names);
                if !imgs.is_empty() {
                    spine_img_map.entry(p.clone()).or_insert(image_paths.len());
                    image_paths.extend(imgs);
                }
            }
        }
        if let Some(ref cp) = cover_path {
            if image_paths.first() != Some(cp) && !image_paths.contains(cp) {
                image_paths.insert(0, cp.clone());
                for v in spine_img_map.values_mut() {
                    *v += 1;
                }
            }
        }
        let rtl = match page_dir.as_str() {
            "ltr" => false,
            _ => true,
        };
        drop(archive);
        return build_comic_epub_record(
            file_path,
            book_id,
            original_name,
            covers_dir,
            title,
            author,
            rtl,
            image_paths,
            spine_img_map,
            Vec::new(),
        );
    }

    // Novel EPUB: index cleanly onto the shelf (full reflowable novel reader arrives in M3!)
    let path_str = file_path.to_string_lossy().to_string();
    let id = book_id.to_string();
    let mut cover_color = "#2f4b43".to_string();
    let mut has_cover = false;
    if let Some(ref cp) = cover_path {
        if let Ok(mut ent) = archive.by_name(cp) {
            let mut buf = Vec::new();
            if ent.read_to_end(&mut buf).is_ok() {
                let dest = covers_dir.join(format!("{id}.jpg"));
                if let Ok((hex, _)) = save_cover_thumbnail(&buf, None, &dest) {
                    cover_color = hex;
                    has_cover = true;
                }
            }
        }
    }
    let est_pages = ((meta_fs.len() / 2200) as usize).clamp(24, 1200);
    let book = BookRecord {
        id,
        path: path_str,
        file_name: original_name.to_string(),
        kind: "novel".into(),
        format: "epub".into(),
        title,
        author,
        series: String::new(),
        page_count: est_pages,
        aspect: 0.68,
        rtl: page_dir == "rtl",
        spread_offset: 1,
        form: "hardcover".into(),
        paper_type: "antique".into(),
        cover_color,
        has_cover,
        current_spread: 0,
        size_bytes: meta_fs.len(),
        fingerprint: format!("epub-novel:{}:{}", spine.len(), meta_fs.len()),
        outline: Vec::new(),
        added_at: now_ms(),
        opened_at: 0,
    };
    Ok((book, Vec::new()))
}
