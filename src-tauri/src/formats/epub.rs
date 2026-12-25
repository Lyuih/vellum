use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use quick_xml::events::Event;
use quick_xml::Reader as XmlReader;
use zip::ZipArchive;

use crate::formats::comic::{build_comic_epub_record, probe_dims_from_bytes};
use crate::formats::{is_image_ext, now_ms, pretty_stem_from_name, save_cover_thumbnail};
use crate::models::{BookRecord, ComicSource, EpubNovelBundle, EpubSpineDoc, EpubTocEntry};

fn resolve_rel(base_dir: &str, href: &str) -> String {
    let clean = href.split('#').next().unwrap_or("").split('?').next().unwrap_or("");
    let decoded = urlencoding::decode(clean)
        .map(|s| s.into_owned())
        .unwrap_or_else(|_| clean.to_string());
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
    let mut bytes = Vec::new();
    ent.read_to_end(&mut bytes).ok()?;
    // Strip UTF-8 BOM if present
    let slice = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &bytes[3..]
    } else {
        &bytes[..]
    };
    Some(String::from_utf8_lossy(slice).into_owned())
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

struct ParsedOpf {
    all_names: HashMap<String, String>,
    title: String,
    author: String,
    fixed_layout: bool,
    page_dir: String,
    cover_path: Option<String>,
    nav_path: Option<String>,
    ncx_path: Option<String>,
    spine_items: Vec<(String, String)>, // (full_path, media_type)
}

fn parse_opf(archive: &mut ZipArchive<File>) -> Result<ParsedOpf, String> {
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
        if let Some(xml) = read_zip_text(archive, &container_key) {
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
    let opf_xml = read_zip_text(archive, &opf_path).ok_or_else(|| "Unreadable OPF".to_string())?;
    let opf_dir = dir_of(&opf_path).to_string();

    let mut title = String::new();
    let mut author = String::new();
    let mut fixed_layout = false;
    let mut cover_id: Option<String> = None;
    let mut cover_path: Option<String> = None;
    let mut nav_path: Option<String> = None;
    let mut ncx_path: Option<String> = None;
    let mut toc_attr_id: Option<String> = None;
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
            Ok(ev @ Event::Start(_)) | Ok(ev @ Event::Empty(_)) => {
                let is_start = matches!(ev, Event::Start(_));
                let e = match ev {
                    Event::Start(e) | Event::Empty(e) => e,
                    _ => unreachable!(),
                };
                let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if tag == "meta" {
                    if is_start && attr_val(&e, "property").as_deref() == Some("rendition:layout") {
                        in_layout_meta = true;
                    }
                    if attr_val(&e, "name").as_deref().map(|s| s.eq_ignore_ascii_case("cover")).unwrap_or(false) {
                        if let Some(c) = attr_val(&e, "content") {
                            if !c.is_empty() {
                                cover_id = Some(c);
                            }
                        }
                    }
                } else if tag == "spine" {
                    if let Some(dir) = attr_val(&e, "page-progression-direction") {
                        page_dir = dir.to_ascii_lowercase();
                    }
                    if let Some(t) = attr_val(&e, "toc") {
                        if !t.is_empty() {
                            toc_attr_id = Some(t);
                        }
                    }
                } else if tag == "item" {
                    // Handle BOTH self-closing `<item .../>` AND paired `<item ...></item>`!
                    if let (Some(id), Some(href)) = (attr_val(&e, "id"), attr_val(&e, "href")) {
                        let media = attr_val(&e, "media-type").unwrap_or_default().to_ascii_lowercase();
                        let props = attr_val(&e, "properties").unwrap_or_default();
                        let resolved = resolve_rel(&opf_dir, &href);
                        if let Some(actual) = all_names.get(&resolved.to_ascii_lowercase()).cloned() {
                            if props.split_whitespace().any(|p| p == "cover-image") {
                                cover_path = Some(actual.clone());
                            }
                            if props.split_whitespace().any(|p| p == "nav") {
                                nav_path = Some(actual.clone());
                            }
                            if media == "application/x-dtbncx+xml" || actual.to_ascii_lowercase().ends_with(".ncx") {
                                ncx_path = Some(actual.clone());
                            }
                            manifest.insert(id, (actual, media));
                        }
                    }
                } else if tag == "itemref" {
                    // Handle BOTH self-closing `<itemref .../>` AND paired `<itemref ...></itemref>`!
                    if attr_val(&e, "linear").as_deref() != Some("no") {
                        if let Some(idref) = attr_val(&e, "idref") {
                            spine.push(idref);
                        }
                    }
                }
                if is_start {
                    cur_tag = tag;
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

    if ncx_path.is_none() {
        if let Some(ref tid) = toc_attr_id {
            if let Some((p, _)) = manifest.get(tid) {
                ncx_path = Some(p.clone());
            }
        }
    }

    // Robust cover lookup: manifest ID -> direct relative path -> image item named "cover"
    if cover_path.is_none() {
        if let Some(ref cid) = cover_id {
            if let Some((p, m)) = manifest.get(cid) {
                if m.starts_with("image/") || is_image_ext(p) {
                    cover_path = Some(p.clone());
                }
            } else {
                let resolved = resolve_rel(&opf_dir, cid);
                if let Some(actual) = all_names.get(&resolved.to_ascii_lowercase()) {
                    if is_image_ext(actual) {
                        cover_path = Some(actual.clone());
                    }
                }
            }
        }
    }
    if cover_path.is_none() {
        for (id, (p, m)) in &manifest {
            let is_img = m.starts_with("image/") || is_image_ext(p);
            if is_img && (id.to_ascii_lowercase().contains("cover") || p.to_ascii_lowercase().contains("cover")) {
                cover_path = Some(p.clone());
                break;
            }
        }
    }

    let spine_items: Vec<(String, String)> = spine
        .iter()
        .filter_map(|id| manifest.get(id).cloned())
        .collect();

    Ok(ParsedOpf {
        all_names,
        title,
        author,
        fixed_layout,
        page_dir,
        cover_path,
        nav_path,
        ncx_path,
        spine_items,
    })
}

fn split_href_fragment(base_dir: &str, raw_href: &str, all_names: &HashMap<String, String>) -> (String, String) {
    let (file_part, frag) = match raw_href.split_once('#') {
        Some((f, fr)) => (f, fr.to_string()),
        None => (raw_href, String::new()),
    };
    let resolved = resolve_rel(base_dir, file_part);
    let actual = all_names
        .get(&resolved.to_ascii_lowercase())
        .cloned()
        .unwrap_or(resolved);
    (actual, frag)
}

/// Parse EPUB 3 Nav XHTML or EPUB 2 NCX table of contents into structured `EpubTocEntry` items.
fn parse_epub_toc(
    archive: &mut ZipArchive<File>,
    nav_path: Option<&str>,
    ncx_path: Option<&str>,
    all_names: &HashMap<String, String>,
) -> Vec<EpubTocEntry> {
    let mut out = Vec::new();

    // 1. Try EPUB 3 Nav XHTML (<nav epub:type="toc"><ol><li><a href="...">Label</a>...)
    if let Some(np) = nav_path {
        if let Some(html) = read_zip_text(archive, np) {
            let nav_dir = dir_of(np);
            let mut r = XmlReader::from_str(&html);
            r.config_mut().trim_text(true);
            let mut buf = Vec::new();
            let mut in_toc_nav = false;
            let mut nav_depth = 0usize;
            let mut ol_depth = 0usize;
            let mut in_a = false;
            let mut cur_href = String::new();
            let mut cur_label = String::new();

            loop {
                match r.read_event_into(&mut buf) {
                    Ok(Event::Start(e)) => {
                        let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                        if tag == "nav" {
                            if !in_toc_nav {
                                let kind = attr_val(&e, "type")
                                    .or_else(|| attr_val(&e, "role"))
                                    .unwrap_or_default()
                                    .to_ascii_lowercase();
                                if kind.is_empty() || kind.contains("toc") {
                                    in_toc_nav = true;
                                    nav_depth = 1;
                                }
                            } else {
                                nav_depth += 1;
                            }
                        } else if in_toc_nav {
                            if tag == "ol" {
                                ol_depth += 1;
                            } else if tag == "a" && ol_depth > 0 {
                                in_a = true;
                                cur_href = attr_val(&e, "href").unwrap_or_default();
                                cur_label.clear();
                            }
                        }
                    }
                    Ok(Event::Text(t)) => {
                        if in_a {
                            if let Ok(s) = t.unescape() {
                                if !cur_label.is_empty() && !s.is_empty() {
                                    cur_label.push(' ');
                                }
                                cur_label.push_str(s.trim());
                            }
                        }
                    }
                    Ok(Event::End(e)) => {
                        let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                        if in_toc_nav {
                            if tag == "a" && in_a {
                                in_a = false;
                                let label = cur_label.split_whitespace().collect::<Vec<_>>().join(" ");
                                if !label.is_empty() && !cur_href.is_empty() && out.len() < 400 {
                                    let (href, fragment) = split_href_fragment(nav_dir, &cur_href, all_names);
                                    out.push(EpubTocEntry {
                                        title: label,
                                        href,
                                        fragment,
                                        depth: ol_depth.saturating_sub(1).min(3),
                                    });
                                }
                                cur_href.clear();
                                cur_label.clear();
                            } else if tag == "ol" && ol_depth > 0 {
                                ol_depth -= 1;
                            } else if tag == "nav" {
                                nav_depth = nav_depth.saturating_sub(1);
                                if nav_depth == 0 {
                                    in_toc_nav = false;
                                    if !out.is_empty() {
                                        break;
                                    }
                                }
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

    // 2. Fallback to EPUB 2 NCX (<navPoint><navLabel><text>...</text></navLabel><content src="..."/>)
    if out.is_empty() {
        if let Some(ncx) = ncx_path {
            if let Some(xml) = read_zip_text(archive, ncx) {
                let ncx_dir = dir_of(ncx);
                let mut r = XmlReader::from_str(&xml);
                r.config_mut().trim_text(true);
                let mut buf = Vec::new();
                let mut depth = 0usize;
                let mut in_text = false;
                let mut label_stack: Vec<String> = Vec::new();

                loop {
                    match r.read_event_into(&mut buf) {
                        Ok(Event::Start(e)) => {
                            let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                            if tag == "navpoint" {
                                depth += 1;
                                label_stack.push(String::new());
                            } else if tag == "text" && depth > 0 {
                                in_text = true;
                            } else if tag == "content" && depth > 0 {
                                if let Some(src) = attr_val(&e, "src") {
                                    if let Some(lbl) = label_stack.last() {
                                        let title = lbl.split_whitespace().collect::<Vec<_>>().join(" ");
                                        if !title.is_empty() && out.len() < 400 {
                                            let (href, fragment) = split_href_fragment(ncx_dir, &src, all_names);
                                            out.push(EpubTocEntry {
                                                title,
                                                href,
                                                fragment,
                                                depth: depth.saturating_sub(1).min(3),
                                            });
                                        }
                                    }
                                }
                            }
                        }
                        Ok(Event::Empty(e)) => {
                            let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                            if tag == "content" && depth > 0 {
                                if let Some(src) = attr_val(&e, "src") {
                                    if let Some(lbl) = label_stack.last() {
                                        let title = lbl.split_whitespace().collect::<Vec<_>>().join(" ");
                                        if !title.is_empty() && out.len() < 400 {
                                            let (href, fragment) = split_href_fragment(ncx_dir, &src, all_names);
                                            out.push(EpubTocEntry {
                                                title,
                                                href,
                                                fragment,
                                                depth: depth.saturating_sub(1).min(3),
                                            });
                                        }
                                    }
                                }
                            }
                        }
                        Ok(Event::Text(t)) => {
                            if in_text {
                                if let (Ok(s), Some(lbl)) = (t.unescape(), label_stack.last_mut()) {
                                    if !lbl.is_empty() && !s.is_empty() {
                                        lbl.push(' ');
                                    }
                                    lbl.push_str(s.trim());
                                }
                            }
                        }
                        Ok(Event::End(e)) => {
                            let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                            if tag == "text" {
                                in_text = false;
                            } else if tag == "navpoint" && depth > 0 {
                                depth -= 1;
                                label_stack.pop();
                            }
                        }
                        Ok(Event::Eof) | Err(_) => break,
                        _ => {}
                    }
                    buf.clear();
                }
            }
        }
    }

    out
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

    let opf = parse_opf(&mut archive)?;
    let title = if opf.title.is_empty() {
        pretty_stem_from_name(original_name)
    } else {
        opf.title.clone()
    };

    // Sample spine to classify Comic EPUB vs Novel EPUB
    let sample_count = opf.spine_items.len().min(10);
    let mut img_pages = 0usize;
    let mut total_chars = 0usize;
    let mut sampled = 0usize;
    for k in 0..sample_count {
        let idx = if sample_count <= 1 {
            0
        } else {
            k * (opf.spine_items.len() - 1) / (sample_count - 1)
        };
        let (ref p, ref media) = opf.spine_items[idx];
        if media.starts_with("image/") {
            img_pages += 1;
            sampled += 1;
        } else if let Some(xml) = read_zip_text(&mut archive, p) {
            let (imgs, chars) = inspect_xhtml(&xml, dir_of(p), &opf.all_names);
            sampled += 1;
            total_chars += chars;
            if !imgs.is_empty() && chars < 80 {
                img_pages += 1;
            }
        }
    }
    let avg_chars = if sampled > 0 { total_chars / sampled } else { 0 };
    let is_comic_epub = sampled >= 2 && img_pages * 100 >= sampled * 78 && (opf.fixed_layout || avg_chars < 60);

    if is_comic_epub {
        let mut image_paths = Vec::new();
        let mut spine_img_map = HashMap::new();
        for (p, media) in &opf.spine_items {
            if media.starts_with("image/") {
                spine_img_map.entry(p.clone()).or_insert(image_paths.len());
                image_paths.push(p.clone());
            } else if let Some(xml) = read_zip_text(&mut archive, p) {
                let (imgs, _) = inspect_xhtml(&xml, dir_of(p), &opf.all_names);
                if !imgs.is_empty() {
                    spine_img_map.entry(p.clone()).or_insert(image_paths.len());
                    image_paths.extend(imgs);
                }
            }
        }
        if let Some(ref cp) = opf.cover_path {
            if image_paths.first() != Some(cp) && !image_paths.contains(cp) {
                image_paths.insert(0, cp.clone());
                for v in spine_img_map.values_mut() {
                    *v += 1;
                }
            }
        }
        let toc_entries: Vec<(String, String, usize)> = parse_epub_toc(
            &mut archive,
            opf.nav_path.as_deref(),
            opf.ncx_path.as_deref(),
            &opf.all_names,
        )
        .into_iter()
        .map(|t| (t.title, t.href, t.depth))
        .collect();
        let rtl = match opf.page_dir.as_str() {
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
            opf.author,
            rtl,
            image_paths,
            spine_img_map,
            toc_entries,
        );
    }

    // Novel EPUB: extract cover & index cleanly (exact pagination & outline computed by typesetter on open)
    let path_str = file_path.to_string_lossy().to_string();
    let id = book_id.to_string();
    let mut cover_color = "#2f4b43".to_string();
    let mut has_cover = false;
    if let Some(ref cp) = opf.cover_path {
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
        author: opf.author,
        series: String::new(),
        page_count: est_pages,
        aspect: 0.68,
        rtl: opf.page_dir == "rtl",
        spread_offset: 1,
        form: "hardcover".into(),
        paper_type: "antique".into(),
        cover_color,
        has_cover,
        current_spread: 0,
        size_bytes: meta_fs.len(),
        fingerprint: format!("epub-novel:{}:{}", opf.spine_items.len(), meta_fs.len()),
        outline: Vec::new(),
        added_at: now_ms(),
        opened_at: 0,
    };
    Ok((book, Vec::new()))
}

/// Extract all spine XHTML documents, TOC entries, and inline image dimensions for a Novel EPUB.
pub fn load_epub_novel_bundle(file_path: &Path) -> Result<EpubNovelBundle, String> {
    let file = File::open(file_path).map_err(|e| format!("open epub: {e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("read epub zip: {e}"))?;
    let opf = parse_opf(&mut archive)?;
    let toc = parse_epub_toc(
        &mut archive,
        opf.nav_path.as_deref(),
        opf.ncx_path.as_deref(),
        &opf.all_names,
    );

    let mut spine_docs = Vec::with_capacity(opf.spine_items.len());
    let mut referenced_imgs = std::collections::HashSet::new();

    for (path, media) in &opf.spine_items {
        if media.starts_with("image/") {
            referenced_imgs.insert(path.clone());
            spine_docs.push(EpubSpineDoc {
                path: path.clone(),
                html: format!("<html><body><img src=\"{path}\"/></body></html>"),
            });
            continue;
        }
        if let Some(html) = read_zip_text(&mut archive, path) {
            let (imgs, _) = inspect_xhtml(&html, dir_of(path), &opf.all_names);
            for im in imgs {
                referenced_imgs.insert(im);
            }
            spine_docs.push(EpubSpineDoc {
                path: path.clone(),
                html,
            });
        }
    }

    // Probe dimensions of referenced inline illustrations so typesetter reserves exact vertical space
    let mut image_dims = HashMap::new();
    for img_path in referenced_imgs {
        if let Ok(mut ent) = archive.by_name(&img_path) {
            let mut buf = Vec::with_capacity(ent.size().min(128 * 1024) as usize);
            if ent.read_to_end(&mut buf).is_ok() {
                let (w, h) = probe_dims_from_bytes(&buf);
                image_dims.insert(img_path, [w, h]);
            }
        }
    }

    Ok(EpubNovelBundle {
        title: opf.title,
        author: opf.author,
        page_dir: opf.page_dir,
        cover_path: opf.cover_path,
        spine_docs,
        toc,
        image_dims,
    })
}

/// Read an arbitrary asset (e.g., inline illustration) from an EPUB zip archive by entry path.
pub fn read_epub_asset_bytes(file_path: &Path, req_entry: &str) -> Result<(Vec<u8>, &'static str), String> {
    let file = File::open(file_path).map_err(|e| format!("open epub: {e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("read epub zip: {e}"))?;
    let clean = req_entry.trim_start_matches('/');
    let mut actual_name: Option<String> = None;
    if archive.by_name(clean).is_ok() {
        actual_name = Some(clean.to_string());
    } else {
        let low = clean.to_ascii_lowercase();
        for i in 0..archive.len() {
            if let Ok(ent) = archive.by_index(i) {
                if ent.name().to_ascii_lowercase() == low {
                    actual_name = Some(ent.name().to_string());
                    break;
                }
            }
        }
    }
    let name = actual_name.ok_or_else(|| format!("missing epub asset: {clean}"))?;
    let mut ent = archive.by_name(&name).map_err(|e| e.to_string())?;
    let mut bytes = Vec::with_capacity(ent.size() as usize);
    ent.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    let mime = crate::formats::comic::mime_for_name(&name);
    Ok((bytes, mime))
}
