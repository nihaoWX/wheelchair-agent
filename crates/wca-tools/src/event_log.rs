//! Curated cursor reader for superagent's runtime event jsonl.
//!
//! The jsonl is a freshness signal, not truth: this module only consumes complete newline-terminated
//! lines and remembers how far it read in the dispatch ledger's `kv` table. It never changes dispatch
//! rows; the caller still advances them from the read-only sqlite/file evidence.
//!
//! A path change, an inode change, a shorter file, or a changed prefix fingerprint all mean the file
//! was rotated, truncated or rewritten. In each case the reader starts again at offset zero and skips
//! complete lines whose exact line-bytes SHA-256 hash is still in the cursor's recent-line ring, so
//! facts that were consumed before the reset are not replayed. The ring is capped at
//! [`RECENT_CAPACITY`] entries and stores the most recently consumed complete lines.
//!
//! Unknown fields, unknown kinds and malformed lines are ignored while the cursor still advances.
//! Append-only producers never continue a partial line, so a new complete event can be glued onto a
//! half-written prefix (`<partial>{"v":1,...}`). For a line that does not parse as JSON, the parser
//! takes the last `{` suffix that is a complete valid event object, and drops the line when no such
//! suffix exists. A trailing partial line without its newline stays unread until later bytes arrive.

use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::Error;
use self::sha256::sha256_hex;

/// The `dispatch.db` kv key holding the event-log cursor.
pub const CURSOR_KEY: &str = "event_log.cursor";

/// How many recent complete-line hashes the cursor keeps for reset dedupe.
pub const RECENT_CAPACITY: usize = 256;

/// The prefix fingerprint covers at most this many bytes from the start of the file.
const PREFIX_LIMIT: u64 = 4096;

/// Event kinds emitted by dsh-superagent. Unknown kinds are ignored.
pub const KNOWN_KINDS: [&str; 7] = [
    "ticket.created",
    "ticket.resumed",
    "ticket.reported",
    "ticket.ended",
    "assignment.created",
    "assignment.started",
    "assignment.ended",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Event {
    pub at: String,
    pub kind: String,
    pub ticket_id: String,
    pub state: String,
}

/// The persisted cursor. The first three fields are the original schema; the last two were added
/// later and default when absent so a pre-upgrade `{path,inode,offset}` cursor still loads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Cursor {
    path: String,
    inode: u64,
    offset: u64,
    /// Lowercase hex SHA-256 of the file's `[0, min(offset, 4096))` bytes. `None` only on a legacy
    /// cursor written before the fingerprint existed; the next consume upgrades it to `Some`.
    #[serde(default)]
    prefix: Option<String>,
    /// Lowercase hex SHA-256 hashes of the most recently consumed complete lines, oldest first and
    /// newest last. Each hash covers the exact line bytes between `\n` delimiters (the trailing
    /// newline is excluded, a `\r` is included); empty lines are not recorded.
    #[serde(default)]
    recent: Vec<String>,
}

/// The cursor fields exposed in `advance` output. The hash ring and prefix fingerprint are internal
/// bookkeeping, so the output shape stays `{path, inode, offset}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CursorSummary {
    pub path: String,
    pub inode: u64,
    pub offset: u64,
}

/// Consume every complete new event line from `path`, persist the cursor in `dispatch.db`'s kv
/// table, and return the known facts read. A missing file is not an error; a trailing partial line
/// stays unconsumed until its newline arrives.
///
/// On a reset read (rotation/truncation/rewrite), lines whose hash was already in the ring before
/// this read are skipped and not returned, but the cursor still advances past them. Lines added to
/// the ring during the same reset batch are still delivered; a normal forward read never skips a
/// line, even if its hash is in the ring.
pub fn consume(connection: &mut Connection, path: &Path) -> Result<Vec<Event>, Error> {
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| Error::storage(format!("cannot start the event-log transaction: {error}")))?;
    let stored = read_cursor(&transaction)?;

    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            transaction
                .commit()
                .map_err(|error| Error::storage(format!("cannot commit the event-log transaction: {error}")))?;
            return Ok(Vec::new());
        }
        Err(error) => {
            return Err(Error::storage(format!(
                "cannot open the event log {}: {error}",
                path.display()
            )));
        }
    };
    let mut file = file;
    let metadata = file.metadata().map_err(|error| {
        Error::storage(format!("cannot stat the event log {}: {error}", path.display()))
    })?;
    let inode = metadata.ino();
    let length = metadata.len();
    let path_text = path.to_string_lossy().into_owned();

    // `skip_duplicates` is true exactly when this read starts again at offset zero after a reset. The
    // ring survives resets: it belongs to the ledger, not to any single path/inode.
    let (offset, mut recent, skip_duplicates) = match stored.as_ref() {
        Some(cursor)
            if cursor.path == path_text && cursor.inode == inode && cursor.offset <= length =>
        {
            match cursor.prefix.as_deref() {
                Some(stored_prefix) => {
                    // The prefix is recomputed at the stored offset, so a truncate-and-regrow past that
                    // offset (same inode, length >= offset, but rewritten prefix) is still a reset.
                    let current_prefix = read_prefix_hex(&mut file, cursor.offset, path)?;
                    if current_prefix == stored_prefix {
                        (cursor.offset, cursor.recent.clone(), false)
                    } else {
                        (0, cursor.recent.clone(), true)
                    }
                }
                None => {
                    // Legacy cursor without a prefix/recent ring: there is no prior evidence of what
                    // the file looked like, so resume at its offset, store the current prefix so future
                    // rewrites are detectable, and seed the ring from the lines already consumed.
                    let mut recent = cursor.recent.clone();
                    seed_recent_from_prefix(&mut file, cursor.offset, &mut recent, path)?;
                    (cursor.offset, recent, false)
                }
            }
        }
        // A different path or inode is rotation, and an offset past the length is truncation. Both
        // start over at zero and rely on the ring to avoid replaying consumed lines.
        Some(cursor) => (0, cursor.recent.clone(), true),
        // No cursor yet: nothing has been consumed, so there is nothing to dedupe.
        None => (0, Vec::new(), false),
    };

    // Starting at zero with a non-empty ring is always a reset/re-read, including a reset read that
    // found no newline yet and therefore left the offset at zero. Dedupe stays on until the file has
    // actually consumed a complete line (which moves the offset forward).
    let skip_duplicates = skip_duplicates || (offset == 0 && !recent.is_empty());

    file.seek(SeekFrom::Start(offset))
        .map_err(|error| Error::storage(format!("cannot seek the event log {}: {error}", path.display())))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|error| Error::storage(format!("cannot read the event log {}: {error}", path.display())))?;

    // Only newline-terminated lines are facts. A trailing partial line is left for the next read.
    let complete = bytes
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map(|index| index + 1)
        .unwrap_or(0);
    let new_offset = offset.saturating_add(complete as u64);
    // A reset only skips lines that were consumed *before* this read. Snapshot the ring: hashes
    // added during this batch stay in `recent` for later resets but must not suppress duplicates in
    // the same batch (B,B after a reset delivers both newly appended B lines).
    let seen_before_reset = if skip_duplicates { recent.clone() } else { Vec::new() };
    let mut events = Vec::new();
    for raw_line in bytes[..complete].split(|byte| *byte == b'\n') {
        if raw_line.is_empty() {
            continue;
        }
        let hash = sha256_hex(raw_line);
        let duplicate = skip_duplicates && seen_before_reset.iter().any(|item| item == &hash);
        push_recent(&mut recent, hash);
        if duplicate {
            continue;
        }
        let Ok(line) = std::str::from_utf8(raw_line) else {
            continue;
        };
        if let Some(event) = parse_line(line) {
            events.push(event);
        }
    }

    let new_prefix = read_prefix_hex(&mut file, new_offset, path)?;
    let next = Cursor {
        path: path_text,
        inode,
        offset: new_offset,
        prefix: Some(new_prefix),
        recent,
    };
    if stored.as_ref() != Some(&next) {
        write_cursor(&transaction, &next)?;
    }
    transaction
        .commit()
        .map_err(|error| Error::storage(format!("cannot commit the event-log transaction: {error}")))?;
    Ok(events)
}

/// Read the persisted cursor summary for `advance` output. `None` means no cursor is stored.
pub fn cursor_summary(connection: &Connection) -> Result<Option<CursorSummary>, Error> {
    Ok(read_cursor(connection)?.map(|cursor| CursorSummary {
        path: cursor.path,
        inode: cursor.inode,
        offset: cursor.offset,
    }))
}

/// Hash `[0, min(offset, PREFIX_LIMIT))` of the current file.
fn read_prefix_hex(file: &mut File, offset: u64, path: &Path) -> Result<String, Error> {
    let want = offset.min(PREFIX_LIMIT) as usize;
    file.seek(SeekFrom::Start(0))
        .map_err(|error| Error::storage(format!("cannot seek the event log {}: {error}", path.display())))?;
    let mut prefix = vec![0u8; want];
    let mut filled = 0;
    while filled < want {
        match file.read(&mut prefix[filled..]) {
            Ok(0) => break,
            Ok(read) => filled += read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => {
                return Err(Error::storage(format!(
                    "cannot read the event log {}: {error}",
                    path.display()
                )));
            }
        }
    }
    prefix.truncate(filled);
    Ok(sha256_hex(&prefix))
}

/// Seed the ring from the complete lines already consumed by a legacy cursor, so a reset right after
/// the upgrade can still skip them. The legacy offset always sits on a newline boundary.
fn seed_recent_from_prefix(
    file: &mut File,
    offset: u64,
    recent: &mut Vec<String>,
    path: &Path,
) -> Result<(), Error> {
    if offset == 0 {
        return Ok(());
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|error| Error::storage(format!("cannot seek the event log {}: {error}", path.display())))?;
    let mut limited = (&*file).take(offset);
    let mut reader = BufReader::new(&mut limited);
    let mut raw_line = Vec::new();
    loop {
        raw_line.clear();
        let read = reader
            .read_until(b'\n', &mut raw_line)
            .map_err(|error| Error::storage(format!("cannot read the event log {}: {error}", path.display())))?;
        if read == 0 {
            break;
        }
        if raw_line.last() == Some(&b'\n') {
            raw_line.pop();
        }
        if raw_line.is_empty() {
            continue;
        }
        push_recent(recent, sha256_hex(&raw_line));
    }
    Ok(())
}

/// Insert a line hash as the newest entry, keeping the ring bounded and free of duplicates.
fn push_recent(recent: &mut Vec<String>, hash: String) {
    if let Some(position) = recent.iter().position(|item| item == &hash) {
        recent.remove(position);
    } else if recent.len() >= RECENT_CAPACITY {
        recent.remove(0);
    }
    recent.push(hash);
}

/// Parse one complete line into an event. A line that is not valid JSON is checked for a complete
/// valid event object starting at its last `{` (and then earlier `{` candidates): this recovers the
/// next event when an append-only producer glued it onto an unfinished prefix. A line that is valid
/// JSON but not a valid event (unknown kind or missing fields) is ignored as a whole.
fn parse_line(line: &str) -> Option<Event> {
    let line = line.trim_end_matches('\r');
    if let Some(event) = parse_event(line) {
        return Some(event);
    }
    if serde_json::from_str::<Value>(line).is_ok() {
        return None;
    }
    let mut end = line.len();
    while let Some(start) = line[..end].rfind('{') {
        if let Some(event) = parse_event(&line[start..]) {
            return Some(event);
        }
        end = start;
    }
    None
}

fn parse_event(line: &str) -> Option<Event> {
    let value: Value = serde_json::from_str(line).ok()?;
    if !value.is_object() {
        return None;
    }
    let kind = value.get("kind")?.as_str()?;
    if !KNOWN_KINDS.contains(&kind) {
        return None;
    }
    let at = value.get("at")?.as_str()?.to_string();
    let ticket_id = value.get("ticketId")?.as_str()?.to_string();
    let state = value.get("state")?.as_str()?.to_string();
    Some(Event {
        at,
        kind: kind.to_string(),
        ticket_id,
        state,
    })
}

fn read_cursor(connection: &Connection) -> Result<Option<Cursor>, Error> {
    let value: Option<String> = connection
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [CURSOR_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| Error::storage(format!("cannot read the event-log cursor: {error}")))?;
    let Some(text) = value else {
        return Ok(None);
    };
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|error| Error::storage(format!("cannot parse the event-log cursor: {error}")))
}

fn write_cursor(connection: &Connection, cursor: &Cursor) -> Result<(), Error> {
    let value = serde_json::to_string(cursor)
        .map_err(|error| Error::storage(format!("cannot serialize the event-log cursor: {error}")))?;
    connection
        .execute(
            "INSERT INTO kv(key, value) VALUES (?1, ?2) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![CURSOR_KEY, value],
        )
        .map_err(|error| Error::storage(format!("cannot write the event-log cursor: {error}")))?;
    Ok(())
}

mod sha256 {
//! A small pure-Rust SHA-256 implementation.
//!
//! The event-log cursor needs a stable SHA-256 digest for prefix fingerprints and line-dedupe
//! hashes, and this crate deliberately has no dependency on a digest crate. FIPS 180-4's algorithm
//! is self-contained enough to keep here; the test module pins it to published vectors.

const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const H0: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

/// The 32-byte SHA-256 digest of `data`.
fn sha256(data: &[u8]) -> [u8; 32] {
    let mut state = H0;
    // The padding is `0x80`, zero bytes until length ≡ 56 (mod 64), then the big-endian bit length.
    let bit_length = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_length.to_be_bytes());

    for block in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (index, word) in w.iter_mut().take(16).enumerate() {
            let start = index * 4;
            *word = u32::from_be_bytes([
                block[start],
                block[start + 1],
                block[start + 2],
                block[start + 3],
            ]);
        }
        for index in 16..64 {
            let s0 = w[index - 15].rotate_right(7)
                ^ w[index - 15].rotate_right(18)
                ^ (w[index - 15] >> 3);
            let s1 = w[index - 2].rotate_right(17)
                ^ w[index - 2].rotate_right(19)
                ^ (w[index - 2] >> 10);
            w[index] = w[index - 16]
                .wrapping_add(s0)
                .wrapping_add(w[index - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for index in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[index])
                .wrapping_add(w[index]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    let mut digest = [0u8; 32];
    for (index, word) in state.iter().enumerate() {
        digest[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    digest
}

/// Lowercase hex SHA-256 of `data`, the form stored in the cursor.
pub fn sha256_hex(data: &[u8]) -> String {
    use std::fmt::Write;
    let digest = sha256(data);
    let mut encoded = String::with_capacity(64);
    for byte in digest {
        let _ = write!(encoded, "{byte:02x}");
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::sha256_hex;

    #[test]
    fn known_vectors_match_published_sha256_digests() {
        // FIPS 180-4 / NIST examples, plus the 56-byte message that exercises multi-block padding.
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        assert_eq!(
            sha256_hex(b"abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu"),
            "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1"
        );
        assert_eq!(
            sha256_hex(&[b'a'; 1_000]),
            "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3"
        );
    }
}
}
