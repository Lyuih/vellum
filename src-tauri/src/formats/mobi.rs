// Native Rust parser and O(1) on-demand image streamer for Comic MOBI / AZW3 (KF8) books.
//
// Handles single-stream MOBI6, pure KF8 (.azw3), and Joint MOBI6+KF8 combo files (e.g. KCC / KindleGen / Calibre):
//  - Reads PalmDB record table & MOBI/EXTH metadata (Title, Author, CoverOffset, ThumbOffset, KF8Boundary)
//  - Decompresses PalmDOC LZ77 text records (stripping trailing extra_data_flags bytes) to extract exact
//    `<img recindex="...">` reading order, falling back cleanly to image record order for HUFF/CDIC files
//  - Filters out cover thumbnails (`ThumbOffset`) and tiny spacer/logo images
//  - Detects RTL/LTR reading direction from `RESC` OPF metadata when present
//  - Streams raw JPEG/PNG/WebP/GIF/BMP image records directly via O(1) PalmDB byte offset seek

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use crate::formats::comic::{mime_for_name, plan_comic, probe_dims_from_bytes};
use crate::formats::{analyze_image_palette, now_ms, pretty_stem_from_name, save_cover_thumbnail};
use crate::models::{BookRecord, ComicSource};

fn read_be_u16(b: &[u8], off: usize) -> Option<u16> {
    let s = b.get(off..off + 2)?;
    Some(u16::from_be_bytes([s[0], s[1]]))
}

fn read_be_u32(b: &[u8], off: usize) -> Option<u32> {
    let s = b.get(off..off + 4)?;
    Some(u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
}

struct PdbTable {
    db_name: String,
    offsets: Vec<u64>,
    file_len: u64,
}

impl PdbTable {
    fn read_from_file(file: &mut File) -> Result<Self, String> {
        let file_len = file.metadata().map_err(|e| format!("stat mobi: {e}"))?.len();
        if file_len < 86 {
            return Err("Invalid MOBI file: too small".into());
        }
        let mut head = [0u8; 78];
        file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        file.read_exact(&mut head).map_err(|e| format!("read pdb header: {e}"))?;

        let type_creator = &head[60..68];
        if type_creator != b"BOOKMOBI" && type_creator != b"TEXtREAd" {
            return Err("Not a valid MOBI/AZW3 PalmDB book".into());
        }

        let name_end = head[..32].iter().position(|&c| c == 0).unwrap_or(32);
        let db_name = String::from_utf8_lossy(&head[..name_end]).trim().to_string();
        let num_records = read_be_u16(&head, 76).unwrap_or(0) as usize;
        if num_records < 2 {
            return Err("Invalid MOBI file: no records".into());
        }

        let table_bytes_len = num_records * 8;
        if 78 + (table_bytes_len as u64) > file_len {
            return Err("Invalid MOBI file: truncated record table".into());
        }
        let mut table_buf = vec![0u8; table_bytes_len];
        file.read_exact(&mut table_buf)
            .map_err(|e| format!("read pdb record table: {e}"))?;

        let mut offsets = Vec::with_capacity(num_records);
        for i in 0..num_records {
            let off = read_be_u32(&table_buf, i * 8).unwrap_or(0) as u64;
            offsets.push(off);
        }

        Ok(Self {
            db_name,
            offsets,
            file_len,
        })
    }

    fn num_records(&self) -> usize {
        self.offsets.len()
    }

    fn record_span(&self, idx: usize) -> Option<(u64, usize)> {
        let start = *self.offsets.get(idx)?;
        let end = self
            .offsets
            .get(idx + 1)
            .copied()
            .unwrap_or(self.file_len)
            .min(self.file_len);
        if start >= end || start >= self.file_len {
            return None;
        }
        let len = (end - start) as usize;
        Some((start, len))
    }

    fn read_record(&self, file: &mut File, idx: usize) -> Result<Vec<u8>, String> {
        let Some((start, len)) = self.record_span(idx) else {
            return Ok(Vec::new());
        };
        let mut buf = vec![0u8; len];
        file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
        file.read_exact(&mut buf)
            .map_err(|e| format!("read mobi record {idx}: {e}"))?;
        Ok(buf)
    }
}

#[derive(Debug, Default)]
struct MobiHeaderInfo {
    compression: u16,
    text_record_count: usize,
    encryption: u16,
    text_encoding: u32,
    first_image_index: Option<usize>,
    extra_data_flags: u32,
    full_name: Option<String>,
    exth_title: Option<String>,
    exth_author: Option<String>,
    cover_offset: Option<usize>,
    thumb_offset: Option<usize>,
    kf8_boundary: Option<usize>,
    language: Option<String>,
}

fn parse_mobi_record0(rec0: &[u8]) -> Result<MobiHeaderInfo, String> {
    if rec0.len() < 16 {
        return Err("Invalid MOBI Record 0".into());
    }
    let mut info = MobiHeaderInfo {
        compression: read_be_u16(rec0, 0).unwrap_or(1),
        text_record_count: read_be_u16(rec0, 8).unwrap_or(0) as usize,
        encryption: read_be_u16(rec0, 12).unwrap_or(0),
        ..Default::default()
    };

    if info.encryption != 0 {
        return Err("该 MOBI/AZW3 文件带有 DRM 加密，无法直接读取".into());
    }

    if rec0.get(16..20) != Some(b"MOBI") {
        return Err("Invalid MOBI header magic".into());
    }

    let mobi_header_len = read_be_u32(rec0, 20).unwrap_or(0) as usize;
    info.text_encoding = read_be_u32(rec0, 28).unwrap_or(65001);

    if let (Some(fn_off), Some(fn_len)) = (read_be_u32(rec0, 84), read_be_u32(rec0, 88)) {
        let s = fn_off as usize;
        let e = s.saturating_add(fn_len as usize);
        if fn_len > 0 && e <= rec0.len() {
            let decoded = String::from_utf8_lossy(&rec0[s..e]).trim().to_string();
            if !decoded.is_empty() {
                info.full_name = Some(decoded);
            }
        }
    }

    if let Some(fii) = read_be_u32(rec0, 108) {
        if fii != u32::MAX {
            info.first_image_index = Some(fii as usize);
        }
    }

    if mobi_header_len >= 228 {
        if let Some(flags) = read_be_u32(rec0, 240) {
            info.extra_data_flags = flags;
        }
    }

    let exth_flags = read_be_u32(rec0, 128).unwrap_or(0);
    if (exth_flags & 0x40) != 0 {
        let exth_start = 16usize.saturating_add(mobi_header_len);
        if rec0.get(exth_start..exth_start + 4) == Some(b"EXTH") {
            let count = read_be_u32(rec0, exth_start + 8).unwrap_or(0) as usize;
            let mut pos = exth_start + 12;
            for _ in 0..count {
                if pos + 8 > rec0.len() {
                    break;
                }
                let rec_type = read_be_u32(rec0, pos).unwrap_or(0);
                let rec_len = read_be_u32(rec0, pos + 4).unwrap_or(0) as usize;
                if rec_len < 8 || pos + rec_len > rec0.len() {
                    break;
                }
                let payload = &rec0[pos + 8..pos + rec_len];
                match rec_type {
                    100 => {
                        let s = String::from_utf8_lossy(payload).trim().to_string();
                        if !s.is_empty() && info.exth_author.is_none() {
                            info.exth_author = Some(s);
                        }
                    }
                    503 => {
                        let s = String::from_utf8_lossy(payload).trim().to_string();
                        if !s.is_empty() {
                            info.exth_title = Some(s);
                        }
                    }
                    201 => {
                        if let Some(v) = read_be_u32(payload, 0) {
                            if v != u32::MAX {
                                info.cover_offset = Some(v as usize);
                            }
                        }
                    }
                    203 => {
                        if let Some(v) = read_be_u32(payload, 0) {
                            if v != u32::MAX {
                                info.thumb_offset = Some(v as usize);
                            }
                        }
                    }
                    121 => {
                        if let Some(v) = read_be_u32(payload, 0) {
                            if v != u32::MAX {
                                info.kf8_boundary = Some(v as usize);
                            }
                        }
                    }
                    524 => {
                        let s = String::from_utf8_lossy(payload).trim().to_ascii_lowercase();
                        if !s.is_empty() {
                            info.language = Some(s);
                        }
                    }
                    _ => {}
                }
                pos += rec_len;
            }
        }
    }

    Ok(info)
}

/// Strip MOBI trailing extra data bytes from a text record according to `extra_data_flags`.
fn strip_extra_data(mut data: &[u8], extra_flags: u32) -> &[u8] {
    if extra_flags == 0 || data.is_empty() {
        return data;
    }
    // Bits 1..15: each set bit stores a backward-encoded variable-width integer length at the tail
    let mut flags = extra_flags >> 1;
    while flags != 0 && !data.is_empty() {
        if (flags & 1) != 0 {
            let mut size = 0usize;
            let mut shift = 0usize;
            let mut i = data.len();
            while i > 0 {
                i -= 1;
                let b = data[i];
                size |= ((b & 0x7f) as usize) << shift;
                shift += 7;
                if (b & 0x80) != 0 || shift >= 28 {
                    break;
                }
            }
            if size == 0 || size > data.len() {
                break;
            }
            data = &data[..data.len() - size];
        }
        flags >>= 1;
    }
    // Bit 0: multibyte character overlap count in lowest 2 bits of final byte (+1 includes the flag byte itself)
    if (extra_flags & 1) != 0 && !data.is_empty() {
        let overlap = ((data[data.len() - 1] & 0x03) as usize) + 1;
        if overlap <= data.len() {
            data = &data[..data.len() - overlap];
        }
    }
    data
}

/// Standard PalmDOC LZ77 decompression for MOBI text records (`compression == 2`).
fn decompress_palmdoc(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len() * 2);
    let mut i = 0;
    while i < input.len() {
        let c = input[i];
        i += 1;
        if c == 0 || (c >= 9 && c <= 0x7f) {
            out.push(c);
        } else if c >= 1 && c <= 8 {
            let count = c as usize;
            let end = (i + count).min(input.len());
            out.extend_from_slice(&input[i..end]);
            i = end;
        } else if c >= 0xc0 {
            out.push(b' ');
            out.push(c ^ 0x80);
        } else {
            // 0x80..=0xbf: 2-byte LZ77 back-reference (11-bit distance, 3-bit length + 3)
            if i >= input.len() {
                break;
            }
            let next = input[i];
            i += 1;
            let pair = (((c as usize) << 8) | (next as usize)) & 0x3fff;
            let dist = pair >> 3;
            let len = (pair & 0x07) + 3;
            if dist == 0 || dist > out.len() {
                continue;
            }
            for _ in 0..len {
                let b = out[out.len() - dist];
                out.push(b);
            }
        }
    }
    out
}

/// Extract ordered 0-based relative image indices from decompressed MOBI6 (`recindex="00001"`)
/// or KF8 (`kindle:embed:0001`) HTML markup.
fn extract_recindex_order(html: &str) -> Vec<usize> {
    let lower = html.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    // 1. Standard MOBI6 `<img recindex="00001">` (1-based decimal)
    let needle = b"recindex";
    let mut pos = 0;
    while pos + needle.len() < bytes.len() {
        let Some(rel) = lower[pos..].find("recindex") else {
            break;
        };
        let mut p = pos + rel + needle.len();
        while p < bytes.len() && bytes[p].is_ascii_whitespace() {
            p += 1;
        }
        if p < bytes.len() && bytes[p] == b'=' {
            p += 1;
            while p < bytes.len() && (bytes[p].is_ascii_whitespace() || bytes[p] == b'"' || bytes[p] == b'\'') {
                p += 1;
            }
            let start = p;
            while p < bytes.len() && bytes[p].is_ascii_digit() {
                p += 1;
            }
            if p > start {
                if let Ok(one_based) = lower[start..p].parse::<usize>() {
                    if one_based >= 1 {
                        let idx0 = one_based - 1;
                        if seen.insert(idx0) {
                            out.push(idx0);
                        }
                    }
                }
            }
        }
        pos = p.max(pos + rel + needle.len());
    }

    // 2. Pure KF8 / AZW3 `kindle:embed:0001` (1-based base-32: 0-9a-v)
    if out.is_empty() {
        let embed = "kindle:embed:";
        let mut epos = 0;
        while epos + embed.len() < bytes.len() {
            let Some(rel) = lower[epos..].find(embed) else {
                break;
            };
            let start = epos + rel + embed.len();
            let mut p = start;
            while p < bytes.len() && (bytes[p].is_ascii_digit() || (b'a'..=b'v').contains(&bytes[p])) {
                p += 1;
            }
            if p > start {
                if let Ok(one_based) = usize::from_str_radix(&lower[start..p], 32) {
                    if one_based >= 1 {
                        let idx0 = one_based - 1;
                        if seen.insert(idx0) {
                            out.push(idx0);
                        }
                    }
                }
            }
            epos = p.max(start);
        }
    }

    out
}

/// Detect raw image format by magic header bytes (skips FLIS/FCIS/FDST/RESC/FONT/BOUNDARY/EOF cleanly).
fn detect_image_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() < 32 {
        return None;
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("png")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("webp")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else if bytes.starts_with(b"BM") {
        Some("bmp")
    } else {
        None
    }
}

/// Inspect `RESC` (Kindle OPF resource record in KF8/Combo MOBIs) for explicit `page-progression-direction`.
fn detect_resc_rtl(pdb: &PdbTable, file: &mut File, search_from: usize) -> Option<bool> {
    for idx in search_from..pdb.num_records() {
        let Ok(rec) = pdb.read_record(file, idx) else {
            continue;
        };
        if rec.starts_with(b"RESC") {
            let text = String::from_utf8_lossy(&rec).to_ascii_lowercase();
            if text.contains("page-progression-direction=\"rtl\"") || text.contains("page-progression-direction='rtl'") {
                return Some(true);
            }
            if text.contains("page-progression-direction=\"ltr\"") || text.contains("page-progression-direction='ltr'") {
                return Some(false);
            }
        }
    }
    None
}

fn collect_image_records(
    pdb: &PdbTable,
    file: &mut File,
    start_rec: usize,
    end_rec: usize,
) -> Vec<(usize, usize, &'static str, u32, u32)> {
    // Returns (relative_idx_from_start_rec, abs_rec_idx, ext, width, height)
    let mut found = Vec::new();
    let end = end_rec.min(pdb.num_records());
    for abs_idx in start_rec..end {
        let Ok(bytes) = pdb.read_record(file, abs_idx) else {
            continue;
        };
        if bytes.starts_with(b"BOUNDARY") {
            break;
        }
        let Some(ext) = detect_image_ext(&bytes) else {
            continue;
        };
        let (w, h) = probe_dims_from_bytes(&bytes);
        found.push((abs_idx - start_rec, abs_idx, ext, w, h));
    }
    found
}

/// Scan a Comic MOBI / AZW3 file, build virtual spread plan & cover thumbnail, and return `(BookRecord, Vec<ComicSource>)`.
pub fn scan_mobi_file(
    file_path: &Path,
    book_id: &str,
    original_name: &str,
    covers_dir: &Path,
) -> Result<(BookRecord, Vec<ComicSource>), String> {
    let meta_fs = std::fs::metadata(file_path).map_err(|e| format!("stat mobi: {e}"))?;
    let mut file = File::open(file_path).map_err(|e| format!("open mobi: {e}"))?;
    let pdb = PdbTable::read_from_file(&mut file)?;

    let rec0 = pdb.read_record(&mut file, 0)?;
    let mut header = parse_mobi_record0(&rec0)?;

    // In Joint MOBI6+KF8 files, also inspect the KF8 Record 0 right after `BOUNDARY` for richer EXTH metadata
    let mut kf8_first_img_abs: Option<usize> = None;
    if let Some(boundary) = header.kf8_boundary {
        if boundary + 1 < pdb.num_records() {
            if let Ok(kf8_rec0) = pdb.read_record(&mut file, boundary + 1) {
                if let Ok(kf8_hdr) = parse_mobi_record0(&kf8_rec0) {
                    if header.exth_title.is_none() {
                        header.exth_title = kf8_hdr.exth_title.or(kf8_hdr.full_name);
                    }
                    if header.exth_author.is_none() {
                        header.exth_author = kf8_hdr.exth_author;
                    }
                    if header.cover_offset.is_none() {
                        header.cover_offset = kf8_hdr.cover_offset;
                    }
                    if header.thumb_offset.is_none() {
                        header.thumb_offset = kf8_hdr.thumb_offset;
                    }
                    if let Some(kf8_rel) = kf8_hdr.first_image_index {
                        kf8_first_img_abs = Some(boundary + 1 + kf8_rel);
                    }
                }
            }
        }
    }

    // Locate image records (shared pool starting at Record 0 `first_image_index`, fallback to KF8 pool or scan after text)
    let primary_start = header
        .first_image_index
        .unwrap_or_else(|| header.text_record_count + 1);
    let primary_end = header.kf8_boundary.unwrap_or_else(|| pdb.num_records());
    let mut img_records = collect_image_records(&pdb, &mut file, primary_start, primary_end);

    if img_records.is_empty() {
        if let Some(kf8_start) = kf8_first_img_abs {
            img_records = collect_image_records(&pdb, &mut file, kf8_start, pdb.num_records());
        } else if primary_end < pdb.num_records() {
            img_records = collect_image_records(&pdb, &mut file, primary_start, pdb.num_records());
        }
    }

    if img_records.is_empty() {
        return Err("该 MOBI 文件中未发现漫画图片页面".into());
    }

    // Remove the explicit cover thumbnail (`EXTH 203`) so it never shows up as a blurry comic page
    if let Some(thumb_off) = header.thumb_offset {
        if Some(thumb_off) != header.cover_offset {
            img_records.retain(|(rel, _, _, _, _)| *rel != thumb_off);
        }
    }

    // Filter out tiny icons/spacers/unlisted thumbnails when actual comic pages are substantially larger
    if img_records.len() >= 4 {
        let mut long_edges: Vec<u32> = img_records.iter().map(|(_, _, _, w, h)| (*w).max(*h)).collect();
        long_edges.sort_unstable();
        let median_long = long_edges[long_edges.len() / 2];
        if median_long >= 500 {
            let min_long = ((median_long as f64) * 0.35) as u32;
            let filtered: Vec<_> = img_records
                .iter()
                .copied()
                .filter(|(rel, _, _, w, h)| {
                    Some(*rel) == header.cover_offset || (*w).max(*h) >= min_long.min(420)
                })
                .collect();
            if filtered.len() >= 2 {
                img_records = filtered;
            }
        }
    }

    if img_records.len() < 2 {
        return Err("该 MOBI 文件仅含少量插图而非漫画（暂不支持纯文字 MOBI）".into());
    }

    // Try decompressing MOBI HTML (`compression == 1` or `2`) to preserve exact `<img recindex="...">` page order
    let mut recindex_order: Vec<usize> = Vec::new();
    let mut html_rtl: Option<bool> = None;
    if matches!(header.compression, 1 | 2) && header.text_record_count > 0 {
        let mut raw_html = Vec::new();
        let max_text_recs = header.text_record_count.min(pdb.num_records().saturating_sub(1));
        // Cap HTML decompression at 16 MB for safety on huge files (comic HTML is tiny, usually < 200 KB)
        for idx in 1..=max_text_recs {
            if raw_html.len() > 16 * 1024 * 1024 {
                break;
            }
            if let Ok(rec) = pdb.read_record(&mut file, idx) {
                let trimmed = strip_extra_data(&rec, header.extra_data_flags);
                if header.compression == 2 {
                    raw_html.extend_from_slice(&decompress_palmdoc(trimmed));
                } else {
                    raw_html.extend_from_slice(trimmed);
                }
            }
        }
        let html_str = String::from_utf8_lossy(&raw_html);
        recindex_order = extract_recindex_order(&html_str);
        let low_head = html_str.chars().take(2048).collect::<String>().to_ascii_lowercase();
        if low_head.contains("dir=\"rtl\"") || low_head.contains("page-progression-direction=\"rtl\"") {
            html_rtl = Some(true);
        } else if low_head.contains("dir=\"ltr\"") || low_head.contains("page-progression-direction=\"ltr\"") {
            html_rtl = Some(false);
        }
    }

    // Build final ordered image list:
    //  1) If HTML `recindex` covers >= 2 valid images, follow exact HTML reading order!
    //  2) Otherwise follow PalmDB image record order.
    //  3) Ensure explicit `cover_offset` (if valid) sits cleanly at page 0 without duplicating it!
    let by_rel: HashMap<usize, (usize, &'static str, u32, u32)> = img_records
        .iter()
        .map(|&(rel, abs, ext, w, h)| (rel, (abs, ext, w, h)))
        .collect();

    let valid_html_rels: Vec<usize> = recindex_order
        .into_iter()
        .filter(|rel| by_rel.contains_key(rel))
        .collect();

    let mut ordered_rels: Vec<usize> =
        if valid_html_rels.len() >= 2 && valid_html_rels.len() * 2 >= img_records.len() {
            valid_html_rels
        } else {
            img_records.iter().map(|&(rel, _, _, _, _)| rel).collect()
        };

    if let Some(cov_rel) = header.cover_offset {
        if by_rel.contains_key(&cov_rel) {
            if let Some(pos) = ordered_rels.iter().position(|&r| r == cov_rel) {
                if pos != 0 {
                    ordered_rels.remove(pos);
                    ordered_rels.insert(0, cov_rel);
                }
            } else {
                ordered_rels.insert(0, cov_rel);
            }
        }
    }

    // Detect reading direction (`RESC` OPF -> HTML dir -> default RTL for comics/manga)
    let resc_rtl = header
        .kf8_boundary
        .and_then(|b| detect_resc_rtl(&pdb, &mut file, b))
        .or_else(|| detect_resc_rtl(&pdb, &mut file, primary_start));
    let rtl = resc_rtl.or(html_rtl).unwrap_or(true);

    let raw: Vec<(String, u32, u32)> = ordered_rels
        .iter()
        .filter_map(|rel| {
            let &(abs, ext, w, h) = by_rel.get(rel)?;
            Some((format!("mobi:{abs}:{ext}"), w, h))
        })
        .collect();

    let (sources, pages, outline, aspect, cut) = plan_comic(raw, rtl);

    // Extract cover thumbnail & spine color from Page 0
    let mut cover_color = "#354552".to_string();
    let mut has_cover = false;
    if let Some(&first_rel) = ordered_rels.first() {
        if let Some(&(abs_cov, _, _, _)) = by_rel.get(&first_rel) {
            if let Ok(cov_bytes) = pdb.read_record(&mut file, abs_cov) {
                let crop = if sources[0].cover_wide { Some(rtl) } else { None };
                let dest = covers_dir.join(format!("{book_id}.jpg"));
                if let Ok((hex, _)) = save_cover_thumbnail(&cov_bytes, crop, &dest) {
                    cover_color = hex;
                    has_cover = true;
                }
            }
        }
    }

    // Sample 3 interior pages to distinguish color art comics (`coated`) vs monochrome manga (`news`)
    let mut color_votes = 0usize;
    let mut sampled = 0usize;
    if ordered_rels.len() >= 2 {
        for frac in [0.25_f64, 0.5, 0.75] {
            let idx = ((ordered_rels.len() as f64 * frac) as usize).clamp(1, ordered_rels.len() - 1);
            if let Some(&(abs_idx, _, _, _)) = by_rel.get(&ordered_rels[idx]) {
                if let Ok(bytes) = pdb.read_record(&mut file, abs_idx) {
                    if let Ok(img) = image::load_from_memory(&bytes) {
                        let (_, is_col) = analyze_image_palette(&img);
                        if is_col {
                            color_votes += 1;
                        }
                        sampled += 1;
                    }
                }
            }
        }
    }
    let is_color = sampled > 0 && color_votes * 2 >= sampled;

    let ext_format = file_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| s == "azw3" || s == "mobi")
        .unwrap_or_else(|| "mobi".to_string());

    let title = header
        .exth_title
        .or(header.full_name)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            let from_file = pretty_stem_from_name(original_name);
            if !from_file.trim().is_empty() {
                from_file
            } else {
                pdb.db_name.replace('_', " ").trim().to_string()
            }
        });

    let book = BookRecord {
        id: book_id.to_string(),
        path: file_path.to_string_lossy().to_string(),
        file_name: original_name.to_string(),
        kind: "comic".into(),
        format: ext_format,
        title,
        author: header.exth_author.unwrap_or_default(),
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
        fingerprint: format!("mobi:{}:{}:{}", ordered_rels.len(), primary_start, meta_fs.len()),
        outline,
        added_at: now_ms(),
        opened_at: 0,
    };

    Ok((book, sources))
}

/// O(1) seek & read of a single comic image record (`src_name = "mobi:<abs_record_idx>:<ext>"`).
pub fn read_mobi_record_bytes(file_path: &Path, src_name: &str) -> Result<(Vec<u8>, &'static str), String> {
    let rest = src_name
        .strip_prefix("mobi:")
        .ok_or_else(|| format!("invalid mobi source key: {src_name}"))?;
    let (idx_str, ext) = rest
        .split_once(':')
        .ok_or_else(|| format!("invalid mobi source format: {src_name}"))?;
    let rec_idx: usize = idx_str
        .parse()
        .map_err(|_| format!("invalid mobi record index: {idx_str}"))?;

    let mut file = File::open(file_path).map_err(|e| format!("open mobi: {e}"))?;
    let pdb = PdbTable::read_from_file(&mut file)?;
    let bytes = pdb.read_record(&mut file, rec_idx)?;
    if bytes.is_empty() {
        return Err(format!("empty mobi record {rec_idx}"));
    }
    let mime = mime_for_name(&format!("page.{ext}"));
    Ok((bytes, mime))
}
