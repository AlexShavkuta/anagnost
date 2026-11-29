//! SQLite storage: documents, per-page text, the section tree (the "map"), and notes.

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::path::Path;

pub fn open(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path)?;
    conn.execute_batch(
        r#"
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS documents (
            id          TEXT PRIMARY KEY,           -- sha256 of file bytes
            path        TEXT NOT NULL,
            title       TEXT NOT NULL,
            page_count  INTEGER NOT NULL,
            last_page   INTEGER NOT NULL DEFAULT 1,
            overview    TEXT,
            opened_at   INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS pages (
            doc_id  TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            page    INTEGER NOT NULL,
            text    TEXT NOT NULL,
            PRIMARY KEY (doc_id, page)
        );

        CREATE TABLE IF NOT EXISTS sections (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id      TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            parent_id   INTEGER REFERENCES sections(id) ON DELETE CASCADE,
            ord         INTEGER NOT NULL,
            depth       INTEGER NOT NULL,
            title       TEXT NOT NULL,
            start_page  INTEGER NOT NULL,
            end_page    INTEGER NOT NULL,
            summary     TEXT,
            concepts    TEXT,       -- JSON array of {term, explanation}
            questions   TEXT,       -- JSON array of strings
            studied     INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS sections_doc ON sections(doc_id);

        CREATE TABLE IF NOT EXISTS notes (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id      TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            page        INTEGER,
            text        TEXT NOT NULL,
            source      TEXT NOT NULL,   -- 'user' | 'claude-app' | 'claude-code'
            created_at  INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS settings (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        "#,
    )?;
    // v2: pages recognized with OCR.
    let has_ocr: bool = conn
        .prepare("SELECT 1 FROM pragma_table_info('pages') WHERE name = 'ocr'")?
        .exists([])?;
    if !has_ocr {
        conn.execute_batch("ALTER TABLE pages ADD COLUMN ocr INTEGER NOT NULL DEFAULT 0;")?;
    }
    // v3: highlights. Rectangles are fractions of the page's width and height, so they stay put
    // at any zoom: [[x, y, w, h], ...].
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS highlights (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id      TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            page        INTEGER NOT NULL,
            rects       TEXT NOT NULL,
            text        TEXT NOT NULL,
            color       TEXT NOT NULL,
            note        TEXT NOT NULL DEFAULT '',
            created_at  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS highlights_doc ON highlights(doc_id, page);
        "#,
    )?;
    // v4: marks drawn on the page (shapes, freehand ink, handwritten text). `data` is JSON owned
    // by the frontend: points as fractions of the page, stroke width, text and its size.
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS marks (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id      TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            page        INTEGER NOT NULL,
            kind        TEXT NOT NULL,
            color       TEXT NOT NULL,
            data        TEXT NOT NULL,
            created_at  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS marks_doc ON marks(doc_id, page);
        "#,
    )?;
    Ok(conn)
}

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

// ---------- settings ----------

pub fn get_setting(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0))
        .optional()?)
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO settings(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

// ---------- documents ----------

#[derive(Serialize, Clone, Debug)]
pub struct Document {
    pub id: String,
    pub path: String,
    pub title: String,
    pub page_count: i64,
    pub last_page: i64,
    pub overview: Option<String>,
}

fn row_to_doc(r: &rusqlite::Row) -> rusqlite::Result<Document> {
    Ok(Document {
        id: r.get(0)?,
        path: r.get(1)?,
        title: r.get(2)?,
        page_count: r.get(3)?,
        last_page: r.get(4)?,
        overview: r.get(5)?,
    })
}

pub fn get_document(conn: &Connection, id: &str) -> Result<Option<Document>> {
    Ok(conn
        .query_row(
            "SELECT id, path, title, page_count, last_page, overview FROM documents WHERE id = ?1",
            [id],
            row_to_doc,
        )
        .optional()?)
}

pub fn recent_documents(conn: &Connection) -> Result<Vec<Document>> {
    let mut st = conn.prepare(
        "SELECT id, path, title, page_count, last_page, overview FROM documents
         ORDER BY opened_at DESC LIMIT 20",
    )?;
    let rows = st.query_map([], row_to_doc)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn touch_document(conn: &Connection, id: &str, path: &str) -> Result<()> {
    conn.execute(
        "UPDATE documents SET opened_at = ?2, path = ?3 WHERE id = ?1",
        params![id, now(), path],
    )?;
    Ok(())
}

pub fn set_last_page(conn: &Connection, id: &str, page: i64) -> Result<()> {
    conn.execute("UPDATE documents SET last_page = ?2 WHERE id = ?1", params![id, page])?;
    Ok(())
}

pub fn set_overview(conn: &Connection, id: &str, overview: &str) -> Result<()> {
    conn.execute("UPDATE documents SET overview = ?2 WHERE id = ?1", params![id, overview])?;
    Ok(())
}

// ---------- ingest ----------

#[derive(Deserialize, Debug, Clone)]
pub struct OutlineItem {
    pub title: String,
    /// 1-based page, if the outline entry resolved to a page.
    pub page: Option<i64>,
    #[serde(default)]
    pub items: Vec<OutlineItem>,
}

/// Insert a new document with its page texts and section tree.
/// Sections come from the PDF outline when it has one, otherwise from fixed page chunks.
pub fn ingest(
    conn: &mut Connection,
    id: &str,
    path: &str,
    title: &str,
    pages: &[String],
    outline: &[OutlineItem],
) -> Result<()> {
    let tx = conn.transaction()?;
    let page_count = pages.len() as i64;
    tx.execute(
        "INSERT INTO documents(id, path, title, page_count, opened_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, path, title, page_count, now()],
    )?;
    {
        let mut st = tx.prepare("INSERT INTO pages(doc_id, page, text) VALUES (?1, ?2, ?3)")?;
        for (i, text) in pages.iter().enumerate() {
            st.execute(params![id, (i + 1) as i64, text])?;
        }
    }

    let outline = clean_outline(outline, page_count);
    if outline.len() >= 2 {
        insert_outline(&tx, id, None, &outline, 0, 1, page_count)?;
    } else {
        insert_chunks(&tx, id, pages)?;
    }
    tx.commit()?;
    Ok(())
}

/// Drop entries without a page, and keep siblings in page order.
fn clean_outline(items: &[OutlineItem], page_count: i64) -> Vec<OutlineItem> {
    let mut out: Vec<OutlineItem> = items
        .iter()
        .filter_map(|it| {
            let page = it.page?;
            if page < 1 || page > page_count {
                return None;
            }
            Some(OutlineItem {
                title: it.title.trim().to_string(),
                page: Some(page),
                items: clean_outline(&it.items, page_count),
            })
        })
        .collect();
    out.sort_by_key(|it| it.page);
    out
}

fn insert_outline(
    tx: &rusqlite::Transaction,
    doc_id: &str,
    parent: Option<i64>,
    items: &[OutlineItem],
    depth: i64,
    range_start: i64,
    range_end: i64,
) -> Result<()> {
    for (i, it) in items.iter().enumerate() {
        let start = it.page.unwrap_or(range_start).max(range_start);
        let end = match items.get(i + 1).and_then(|n| n.page) {
            Some(next) => (next - 1).max(start),
            None => range_end,
        }
        .min(range_end);
        tx.execute(
            "INSERT INTO sections(doc_id, parent_id, ord, depth, title, start_page, end_page)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![doc_id, parent, i as i64, depth, it.title, start, end],
        )?;
        let sid = tx.last_insert_rowid();
        // Outline depth beyond 3 levels is too fine-grained to be useful as a study map.
        if !it.items.is_empty() && depth < 2 {
            insert_outline(tx, doc_id, Some(sid), &it.items, depth + 1, start, end)?;
        }
    }
    Ok(())
}

/// No usable outline: group pages into chunks of roughly CHUNK_WORDS words.
fn insert_chunks(tx: &rusqlite::Transaction, doc_id: &str, pages: &[String]) -> Result<()> {
    const CHUNK_WORDS: usize = 4000;
    let mut start = 1usize;
    let mut words = 0usize;
    let mut ord = 0i64;
    for (i, text) in pages.iter().enumerate() {
        words += text.split_whitespace().count();
        let page = i + 1;
        if words >= CHUNK_WORDS || page == pages.len() {
            let title = if start == page {
                format!("Page {start}")
            } else {
                format!("Pages {start}–{page}")
            };
            tx.execute(
                "INSERT INTO sections(doc_id, parent_id, ord, depth, title, start_page, end_page)
                 VALUES (?1, NULL, ?2, 0, ?3, ?4, ?5)",
                params![doc_id, ord, title, start as i64, page as i64],
            )?;
            ord += 1;
            start = page + 1;
            words = 0;
        }
    }
    Ok(())
}

// ---------- pages ----------

pub fn page_text(conn: &Connection, doc_id: &str, start: i64, end: i64) -> Result<String> {
    let mut st = conn.prepare(
        "SELECT page, text FROM pages WHERE doc_id = ?1 AND page BETWEEN ?2 AND ?3 ORDER BY page",
    )?;
    let mut out = String::new();
    let rows = st.query_map(params![doc_id, start, end], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (p, t) = row?;
        out.push_str(&format!("[page {p}]\n{t}\n\n"));
    }
    Ok(out)
}

/// A page with fewer characters than this has no usable text layer (likely a scan).
const MIN_PAGE_CHARS: i64 = 20;

#[derive(Serialize, Clone, Debug)]
pub struct TextStatus {
    /// Pages with no usable text that haven't been recognized yet.
    pub missing: Vec<i64>,
    /// Pages whose text came from OCR.
    pub recognized: Vec<i64>,
}

pub fn text_status(conn: &Connection, doc_id: &str) -> Result<TextStatus> {
    let mut st = conn.prepare(
        "SELECT page FROM pages WHERE doc_id = ?1 AND ocr = 0 AND length(trim(text)) < ?2 ORDER BY page",
    )?;
    let missing = st
        .query_map(params![doc_id, MIN_PAGE_CHARS], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<i64>>>()?;
    let mut st = conn.prepare("SELECT page FROM pages WHERE doc_id = ?1 AND ocr = 1 ORDER BY page")?;
    let recognized = st.query_map([doc_id], |r| r.get(0))?.collect::<rusqlite::Result<Vec<i64>>>()?;
    Ok(TextStatus { missing, recognized })
}

pub fn set_ocr_text(conn: &Connection, doc_id: &str, page: i64, text: &str) -> Result<()> {
    conn.execute(
        "UPDATE pages SET text = ?3, ocr = 1 WHERE doc_id = ?1 AND page = ?2",
        params![doc_id, page, text],
    )?;
    Ok(())
}

/// After OCR: a scanned PDF without bookmarks was split into page chunks by word count,
/// with no words, so it ended up as one big section. Re-split it now that it has text,
/// unless the user already has map data or progress on those sections.
pub fn rechunk_if_generated(conn: &mut Connection, doc_id: &str) -> Result<bool> {
    let secs = sections(conn, doc_id)?;
    let generated = !secs.is_empty()
        && secs.iter().all(|s| {
            s.depth == 0
                && s.summary.is_none()
                && !s.studied
                && (s.title.starts_with("Page ") || s.title.starts_with("Pages "))
        });
    if !generated {
        return Ok(false);
    }
    let pages: Vec<String> = {
        let mut st = conn.prepare("SELECT text FROM pages WHERE doc_id = ?1 ORDER BY page")?;
        st.query_map([doc_id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
    };
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM sections WHERE doc_id = ?1", [doc_id])?;
    insert_chunks(&tx, doc_id, &pages)?;
    tx.commit()?;
    Ok(true)
}

#[derive(Serialize, Clone, Debug)]
pub struct SearchHit {
    pub page: i64,
    /// Which match on its page this is, from 0, in reading order.
    pub index: usize,
    pub snippet: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct SearchResults {
    pub hits: Vec<SearchHit>,
    /// Matches in the whole document, which can exceed the hits returned.
    pub total: usize,
    pub pages: usize,
}

/// Matches returned with snippets; the total still counts every one.
const MAX_HITS: usize = 1000;

/// Every case-insensitive match of `query` in the document, page by page. Whitespace in the
/// query matches any run of whitespace in the text, since page text breaks lines anywhere.
pub fn search(conn: &Connection, doc_id: &str, query: &str) -> Result<SearchResults> {
    let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    let mut st = conn.prepare("SELECT page, text FROM pages WHERE doc_id = ?1 ORDER BY page")?;
    let rows = st.query_map([doc_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
    let (mut hits, mut total, mut pages) = (Vec::new(), 0, 0);
    for row in rows {
        let (page, text) = row?;
        let found = find_all_ci(&text, &words);
        if !found.is_empty() {
            pages += 1;
        }
        for (index, (pos, end)) in found.into_iter().enumerate() {
            total += 1;
            if hits.len() < MAX_HITS {
                // Start and end the snippet on whole words.
                let mut start = floor_char(&text, pos.saturating_sub(70));
                if start > 0 {
                    start = text[start..pos].find(char::is_whitespace).map_or(pos, |i| start + i);
                }
                let mut stop = floor_char(&text, (end + 90).min(text.len()));
                if stop < text.len() {
                    stop = text[end..stop].rfind(char::is_whitespace).map_or(stop, |i| end + i);
                }
                let snippet = text[start..stop].split_whitespace().collect::<Vec<_>>().join(" ");
                hits.push(SearchHit { page, index, snippet });
            }
        }
    }
    Ok(SearchResults { hits, total, pages })
}

/// All non-overlapping matches of the lowercased `words`, separated by any whitespace, as byte
/// ranges in `text` itself (lowercasing can change byte lengths, so a lowercased copy won't do).
fn find_all_ci(text: &str, words: &[String]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    if words.is_empty() {
        return out;
    }
    let first = words[0].chars().next();
    let mut from = 0;
    while from < text.len() {
        let Some((i, _)) = text[from..].char_indices().find(|(_, c)| c.to_lowercase().next() == first) else { break };
        let at = from + i;
        match match_words(text, at, words) {
            Some(end) => {
                out.push((at, end));
                from = end;
            }
            None => from = at + text[at..].chars().next().map_or(1, char::len_utf8),
        }
    }
    out
}

/// If `words` match at byte `at`, separated by whitespace, the byte where the match ends.
fn match_words(text: &str, at: usize, words: &[String]) -> Option<usize> {
    let mut pos = at;
    for (w, word) in words.iter().enumerate() {
        if w > 0 {
            let rest = &text[pos..];
            let gap = rest.len() - rest.trim_start().len();
            if gap == 0 {
                return None;
            }
            pos += gap;
        }
        pos = match_word(text, pos, word)?;
    }
    Some(pos)
}

fn match_word(text: &str, pos: usize, word: &str) -> Option<usize> {
    let mut want = word.chars().peekable();
    for (j, c) in text[pos..].char_indices() {
        for lc in c.to_lowercase() {
            if want.next() != Some(lc) {
                return None;
            }
        }
        if want.peek().is_none() {
            return Some(pos + j + c.len_utf8());
        }
    }
    None
}

fn floor_char(s: &str, mut i: usize) -> usize {
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

// ---------- highlights ----------

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Highlight {
    pub id: i64,
    pub page: i64,
    pub rects: Vec<[f64; 4]>,
    pub text: String,
    pub color: String,
    pub note: String,
    pub created_at: i64,
}

pub fn highlights(conn: &Connection, doc_id: &str) -> Result<Vec<Highlight>> {
    let mut st = conn.prepare(
        "SELECT id, page, rects, text, color, note, created_at FROM highlights WHERE doc_id = ?1 ORDER BY page, id",
    )?;
    let rows = st.query_map([doc_id], |r| {
        let rects: String = r.get(2)?;
        Ok(Highlight {
            id: r.get(0)?,
            page: r.get(1)?,
            rects: serde_json::from_str(&rects).unwrap_or_default(),
            text: r.get(3)?,
            color: r.get(4)?,
            note: r.get(5)?,
            created_at: r.get(6)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn add_highlight(conn: &Connection, doc_id: &str, page: i64, rects: &[[f64; 4]], text: &str, color: &str, note: &str) -> Result<Highlight> {
    let created_at = now();
    conn.execute(
        "INSERT INTO highlights(doc_id, page, rects, text, color, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![doc_id, page, serde_json::to_string(rects)?, text, color, note, created_at],
    )?;
    Ok(Highlight { id: conn.last_insert_rowid(), page, rects: rects.to_vec(), text: text.into(), color: color.into(), note: note.into(), created_at })
}

pub fn update_highlight(conn: &Connection, doc_id: &str, id: i64, color: Option<&str>, note: Option<&str>) -> Result<()> {
    if let Some(c) = color {
        conn.execute("UPDATE highlights SET color = ?3 WHERE doc_id = ?1 AND id = ?2", params![doc_id, id, c])?;
    }
    if let Some(n) = note {
        conn.execute("UPDATE highlights SET note = ?3 WHERE doc_id = ?1 AND id = ?2", params![doc_id, id, n])?;
    }
    Ok(())
}

pub fn delete_highlight(conn: &Connection, doc_id: &str, id: i64) -> Result<()> {
    conn.execute("DELETE FROM highlights WHERE doc_id = ?1 AND id = ?2", params![doc_id, id])?;
    Ok(())
}

// ---------- marks ----------

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Mark {
    pub id: i64,
    pub page: i64,
    pub kind: String,
    pub color: String,
    pub data: serde_json::Value,
    pub created_at: i64,
}

pub fn marks(conn: &Connection, doc_id: &str) -> Result<Vec<Mark>> {
    let mut st = conn.prepare("SELECT id, page, kind, color, data, created_at FROM marks WHERE doc_id = ?1 ORDER BY page, id")?;
    let rows = st.query_map([doc_id], |r| {
        let data: String = r.get(4)?;
        Ok(Mark {
            id: r.get(0)?,
            page: r.get(1)?,
            kind: r.get(2)?,
            color: r.get(3)?,
            data: serde_json::from_str(&data).unwrap_or(serde_json::Value::Null),
            created_at: r.get(5)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn add_mark(conn: &Connection, doc_id: &str, page: i64, kind: &str, color: &str, data: &serde_json::Value) -> Result<Mark> {
    let created_at = now();
    conn.execute(
        "INSERT INTO marks(doc_id, page, kind, color, data, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![doc_id, page, kind, color, data.to_string(), created_at],
    )?;
    Ok(Mark { id: conn.last_insert_rowid(), page, kind: kind.into(), color: color.into(), data: data.clone(), created_at })
}

pub fn update_mark(conn: &Connection, doc_id: &str, id: i64, color: Option<&str>, data: Option<&serde_json::Value>) -> Result<()> {
    if let Some(c) = color {
        conn.execute("UPDATE marks SET color = ?3 WHERE doc_id = ?1 AND id = ?2", params![doc_id, id, c])?;
    }
    if let Some(d) = data {
        conn.execute("UPDATE marks SET data = ?3 WHERE doc_id = ?1 AND id = ?2", params![doc_id, id, d.to_string()])?;
    }
    Ok(())
}

pub fn delete_mark(conn: &Connection, doc_id: &str, id: i64) -> Result<()> {
    conn.execute("DELETE FROM marks WHERE doc_id = ?1 AND id = ?2", params![doc_id, id])?;
    Ok(())
}

// ---------- sections ----------

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Concept {
    pub term: String,
    pub explanation: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct Section {
    pub id: i64,
    pub parent_id: Option<i64>,
    pub ord: i64,
    pub depth: i64,
    pub title: String,
    pub start_page: i64,
    pub end_page: i64,
    pub summary: Option<String>,
    pub concepts: Vec<Concept>,
    pub questions: Vec<String>,
    pub studied: bool,
}

pub fn sections(conn: &Connection, doc_id: &str) -> Result<Vec<Section>> {
    let mut st = conn.prepare(
        "SELECT id, parent_id, ord, depth, title, start_page, end_page, summary, concepts, questions, studied
         FROM sections WHERE doc_id = ?1 ORDER BY start_page, depth, ord",
    )?;
    let rows = st
        .query_map([doc_id], |r| {
            let concepts: Option<String> = r.get(8)?;
            let questions: Option<String> = r.get(9)?;
            Ok(Section {
                id: r.get(0)?,
                parent_id: r.get(1)?,
                ord: r.get(2)?,
                depth: r.get(3)?,
                title: r.get(4)?,
                start_page: r.get(5)?,
                end_page: r.get(6)?,
                summary: r.get(7)?,
                concepts: concepts.and_then(|c| serde_json::from_str(&c).ok()).unwrap_or_default(),
                questions: questions.and_then(|q| serde_json::from_str(&q).ok()).unwrap_or_default(),
                studied: r.get::<_, i64>(10)? != 0,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn section(conn: &Connection, doc_id: &str, id: i64) -> Result<Option<Section>> {
    Ok(sections(conn, doc_id)?.into_iter().find(|s| s.id == id))
}

pub fn save_section_analysis(
    conn: &Connection,
    doc_id: &str,
    id: i64,
    summary: &str,
    concepts: &[Concept],
    questions: &[String],
) -> Result<bool> {
    let n = conn.execute(
        "UPDATE sections SET summary = ?3, concepts = ?4, questions = ?5 WHERE id = ?1 AND doc_id = ?2",
        params![
            id,
            doc_id,
            summary,
            serde_json::to_string(concepts)?,
            serde_json::to_string(questions)?
        ],
    )?;
    Ok(n > 0)
}

pub fn set_studied(conn: &Connection, doc_id: &str, id: i64, studied: bool) -> Result<()> {
    conn.execute(
        "UPDATE sections SET studied = ?3 WHERE id = ?1 AND doc_id = ?2",
        params![id, doc_id, studied as i64],
    )?;
    Ok(())
}

// ---------- notes ----------

#[derive(Serialize, Clone, Debug)]
pub struct Note {
    pub id: i64,
    pub page: Option<i64>,
    pub text: String,
    pub source: String,
    pub created_at: i64,
}

pub fn add_note(conn: &Connection, doc_id: &str, page: Option<i64>, text: &str, source: &str) -> Result<i64> {
    conn.execute(
        "INSERT INTO notes(doc_id, page, text, source, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![doc_id, page, text, source, now()],
    )?;
    Ok(conn.last_insert_rowid())
}

pub fn notes(conn: &Connection, doc_id: &str) -> Result<Vec<Note>> {
    let mut st = conn.prepare(
        "SELECT id, page, text, source, created_at FROM notes WHERE doc_id = ?1 ORDER BY created_at DESC",
    )?;
    let rows = st
        .query_map([doc_id], |r| {
            Ok(Note {
                id: r.get(0)?,
                page: r.get(1)?,
                text: r.get(2)?,
                source: r.get(3)?,
                created_at: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn delete_note(conn: &Connection, doc_id: &str, id: i64) -> Result<()> {
    conn.execute("DELETE FROM notes WHERE id = ?1 AND doc_id = ?2", params![id, doc_id])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem() -> Connection {
        let dir = std::env::temp_dir().join(format!("anagnost-test-{}.db", uuid::Uuid::new_v4()));
        open(&dir).unwrap()
    }

    fn item(title: &str, page: Option<i64>, items: Vec<OutlineItem>) -> OutlineItem {
        OutlineItem { title: title.into(), page, items }
    }

    #[test]
    fn outline_becomes_nested_sections_with_page_ranges() {
        let mut c = mem();
        let pages: Vec<String> = (1..=20).map(|i| format!("text of page {i}")).collect();
        let outline = vec![
            item("Intro", Some(1), vec![]),
            item("Part A", Some(3), vec![item("A.1", Some(3), vec![]), item("A.2", Some(7), vec![])]),
            item("Broken link", None, vec![]),
            item("Part B", Some(12), vec![]),
        ];
        ingest(&mut c, "d", "/x.pdf", "Doc", &pages, &outline).unwrap();
        let s = sections(&c, "d").unwrap();
        let get = |t: &str| s.iter().find(|x| x.title == t).unwrap().clone();
        assert_eq!(s.len(), 5, "entry without a page is dropped");
        assert_eq!((get("Intro").start_page, get("Intro").end_page), (1, 2));
        assert_eq!((get("Part A").start_page, get("Part A").end_page), (3, 11));
        assert_eq!((get("A.1").start_page, get("A.1").end_page), (3, 6));
        assert_eq!((get("A.2").start_page, get("A.2").end_page), (7, 11));
        assert_eq!(get("A.2").parent_id, Some(get("Part A").id));
        assert_eq!((get("Part B").start_page, get("Part B").end_page), (12, 20));
    }

    #[test]
    fn no_outline_falls_back_to_word_chunks() {
        let mut c = mem();
        let page = "word ".repeat(1500); // 1500 words per page -> chunks of 3 pages
        let pages: Vec<String> = (0..7).map(|_| page.clone()).collect();
        ingest(&mut c, "d", "/x.pdf", "Doc", &pages, &[]).unwrap();
        let s = sections(&c, "d").unwrap();
        let ranges: Vec<_> = s.iter().map(|x| (x.start_page, x.end_page)).collect();
        assert_eq!(ranges, vec![(1, 3), (4, 6), (7, 7)]);
    }

    #[test]
    fn search_and_analysis_roundtrip() {
        let mut c = mem();
        let pages = vec!["Alpha beta".to_string(), "Gamma Délta epsilon".to_string()];
        ingest(&mut c, "d", "/x.pdf", "Doc", &pages, &[]).unwrap();
        let hits = search(&c, "d", "délta").unwrap();
        assert_eq!(hits.hits.len(), 1);
        assert_eq!(hits.hits[0].page, 2);
        let id = sections(&c, "d").unwrap()[0].id;
        let concepts = vec![Concept { term: "t".into(), explanation: "e".into() }];
        assert!(save_section_analysis(&c, "d", id, "sum", &concepts, &["q?".into()]).unwrap());
        let s = section(&c, "d", id).unwrap().unwrap();
        assert_eq!(s.summary.as_deref(), Some("sum"));
        assert_eq!(s.concepts.len(), 1);
        assert!(!save_section_analysis(&c, "other-doc", id, "x", &[], &[]).unwrap());
    }

    #[test]
    fn scanned_pdf_is_rechunked_after_ocr() {
        let mut c = mem();
        let pages: Vec<String> = (0..7).map(|_| String::new()).collect();
        ingest(&mut c, "d", "/x.pdf", "Doc", &pages, &[]).unwrap();
        assert_eq!(sections(&c, "d").unwrap().len(), 1, "no words: one section for the whole scan");
        assert_eq!(text_status(&c, "d").unwrap().missing, (1..=7).collect::<Vec<_>>());

        let page = "word ".repeat(1500);
        for p in 1..=7 {
            set_ocr_text(&c, "d", p, &page).unwrap();
        }
        let st = text_status(&c, "d").unwrap();
        assert!(st.missing.is_empty());
        assert_eq!(st.recognized, (1..=7).collect::<Vec<_>>());
        assert!(rechunk_if_generated(&mut c, "d").unwrap());
        let ranges: Vec<_> = sections(&c, "d").unwrap().iter().map(|s| (s.start_page, s.end_page)).collect();
        assert_eq!(ranges, vec![(1, 3), (4, 6), (7, 7)]);
    }

    #[test]
    fn rechunk_keeps_outline_sections() {
        let mut c = mem();
        let pages: Vec<String> = (0..4).map(|_| String::new()).collect();
        let outline = vec![item("One", Some(1), vec![]), item("Two", Some(3), vec![])];
        ingest(&mut c, "d", "/x.pdf", "Doc", &pages, &outline).unwrap();
        assert!(!rechunk_if_generated(&mut c, "d").unwrap());
        assert_eq!(sections(&c, "d").unwrap().len(), 2);
    }

    #[test]
    fn finds_every_match_case_insensitively() {
        // "İ" lowercases to two chars, so offsets in a lowercased copy would be wrong.
        let text = "İstanbul and Ünïcode Straße. straße again; STRASSE is different.";
        let w = |q: &str| q.split_whitespace().map(str::to_lowercase).collect::<Vec<_>>();
        let found = find_all_ci(text, &w("straße"));
        assert_eq!(found.len(), 2);
        assert_eq!(&text[found[0].0..found[0].1], "Straße");
        let (a, b) = find_all_ci(text, &w("ünïcode"))[0];
        assert_eq!(&text[a..b], "Ünïcode");
        assert!(find_all_ci(text, &w("missing")).is_empty());
    }

    #[test]
    fn highlights_persist_across_connections() {
        let path = std::env::temp_dir().join(format!("anagnost-hl-{}.db", uuid::Uuid::new_v4()));
        {
            let mut c = open(&path).unwrap();
            ingest(&mut c, "d", "/x.pdf", "Doc", &["one".into(), "two".into()], &[]).unwrap();
            let h = add_highlight(&c, "d", 2, &[[0.1, 0.2, 0.5, 0.02]], "some text", "yellow", "").unwrap();
            update_highlight(&c, "d", h.id, Some("blue"), Some("why does this hold?")).unwrap();
            add_highlight(&c, "d", 1, &[[0.0, 0.0, 0.1, 0.1]], "gone", "pink", "").unwrap();
            let gone = highlights(&c, "d").unwrap().into_iter().find(|x| x.text == "gone").unwrap();
            delete_highlight(&c, "d", gone.id).unwrap();
        }
        // A fresh connection, as after restarting the app.
        let c = open(&path).unwrap();
        let hs = highlights(&c, "d").unwrap();
        assert_eq!(hs.len(), 1);
        assert_eq!((hs[0].page, hs[0].color.as_str(), hs[0].note.as_str()), (2, "blue", "why does this hold?"));
        assert_eq!(hs[0].rects, vec![[0.1, 0.2, 0.5, 0.02]]);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn marks_persist_across_connections() {
        let path = std::env::temp_dir().join(format!("anagnost-mk-{}.db", uuid::Uuid::new_v4()));
        {
            let mut c = open(&path).unwrap();
            ingest(&mut c, "d", "/x.pdf", "Doc", &["one".into()], &[]).unwrap();
            let m = add_mark(&c, "d", 1, "rect", "red", &serde_json::json!({"points": [[0.1, 0.1], [0.3, 0.2]], "width": 2})).unwrap();
            update_mark(&c, "d", m.id, Some("blue"), Some(&serde_json::json!({"points": [[0.2, 0.2], [0.4, 0.3]], "width": 2}))).unwrap();
            let t = add_mark(&c, "d", 1, "text", "graphite", &serde_json::json!({"points": [[0.5, 0.5]], "text": "gone"})).unwrap();
            delete_mark(&c, "d", t.id).unwrap();
        }
        let c = open(&path).unwrap();
        let ms = marks(&c, "d").unwrap();
        assert_eq!(ms.len(), 1);
        assert_eq!((ms[0].kind.as_str(), ms[0].color.as_str()), ("rect", "blue"));
        assert_eq!(ms[0].data["points"][0][0], 0.2);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn multi_word_queries_match_across_line_breaks() {
        let text = "a hash\nfunction maps keys; a hash  function again";
        let w: Vec<String> = vec!["hash".into(), "function".into()];
        assert_eq!(find_all_ci(text, &w).len(), 2);
    }
}
