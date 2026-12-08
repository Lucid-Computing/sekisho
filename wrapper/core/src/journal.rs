//! E23J2 journals: the public values of one run of the FlashProve stage guest (`cpv.elf`).
//!
//! Adapted from `agg/src/main.rs` (`parse`) of ethorhil/flashprove-sp1-ethereum at
//! 0cdfcc3d7ec8b16092b84fe3d5ace9816f75cc59, Apache-2.0. Changes: owned fields, errors instead of
//! panics, and a serializer for tests. The format is written by that repo's `guest/guest_main.cpp`:
//!
//! ```text
//! "E23J2" | mode u8 | status u8 | build word (64 ASCII hex) |
//! u32 n | argv (n bytes, NUL-separated, NUL-ended) |
//! u32 k | k x (u32 name_len | name | u64 size | sha256 (32 bytes)) |
//! u32 n | notes | u32 n | stdout
//! ```
//! All integers are little-endian.

use crate::Refusal;

pub const MAGIC: &[u8; 5] = b"E23J2";

/// One input file as a stage journal names it.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct FileEntry {
    pub name: Vec<u8>,
    pub size: u64,
    pub sha256: [u8; 32],
}

/// A parsed stage journal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Journal {
    pub mode: u8,
    pub status: u8,
    pub build: [u8; 64],
    pub argv: Vec<Vec<u8>>,
    pub files: Vec<FileEntry>,
    pub notes: Vec<u8>,
    pub stdout: Vec<u8>,
}

fn refuse(detail: &str) -> Refusal {
    Refusal::new("journal-format", detail)
}

impl Journal {
    /// Parse a journal. Refuses trailing bytes, a short journal and an argv that is not NUL-ended.
    pub fn parse(j: &[u8]) -> Result<Journal, Refusal> {
        let mut at = 0usize;
        let mut take = |n: usize| -> Result<&[u8], Refusal> {
            if n > j.len() - at {
                return Err(refuse("journal too short"));
            }
            at += n;
            Ok(&j[at - n..at])
        };
        let u32_ = |b: &[u8]| u32::from_le_bytes(b.try_into().unwrap()) as usize;
        if take(5)? != MAGIC {
            return Err(refuse("journal magic"));
        }
        let mode = take(1)?[0];
        let status = take(1)?[0];
        let build: [u8; 64] = take(64)?.try_into().unwrap();
        let n = u32_(take(4)?);
        let argv_raw = take(n)?;
        if argv_raw.last() != Some(&0) {
            return Err(refuse("argv not NUL-ended"));
        }
        let argv = argv_raw[..argv_raw.len() - 1].split(|c| *c == 0).map(|a| a.to_vec()).collect();
        let k = u32_(take(4)?);
        let mut files = Vec::new();
        for _ in 0..k {
            let nl = u32_(take(4)?);
            let name = take(nl)?.to_vec();
            let size = u64::from_le_bytes(take(8)?.try_into().unwrap());
            let sha256: [u8; 32] = take(32)?.try_into().unwrap();
            files.push(FileEntry { name, size, sha256 });
        }
        let n = u32_(take(4)?);
        let notes = take(n)?.to_vec();
        let n = u32_(take(4)?);
        let stdout = take(n)?.to_vec();
        if at != j.len() {
            return Err(refuse("journal has trailing bytes"));
        }
        Ok(Journal { mode, status, build, argv, files, notes, stdout })
    }

    /// Serialize in the same format. `parse(&j.to_bytes()) == j` for any journal with a non-empty argv.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut o = MAGIC.to_vec();
        o.push(self.mode);
        o.push(self.status);
        o.extend(self.build);
        let mut argv = Vec::new();
        for a in &self.argv {
            argv.extend(a);
            argv.push(0);
        }
        o.extend((argv.len() as u32).to_le_bytes());
        o.extend(argv);
        o.extend((self.files.len() as u32).to_le_bytes());
        for f in &self.files {
            o.extend((f.name.len() as u32).to_le_bytes());
            o.extend(&f.name);
            o.extend(f.size.to_le_bytes());
            o.extend(f.sha256);
        }
        o.extend((self.notes.len() as u32).to_le_bytes());
        o.extend(&self.notes);
        o.extend((self.stdout.len() as u32).to_le_bytes());
        o.extend(&self.stdout);
        o
    }

    /// The entry for `name`, if the journal has exactly one.
    pub fn file(&self, name: &[u8]) -> Option<&FileEntry> {
        let mut it = self.files.iter().filter(|f| f.name == name);
        let first = it.next()?;
        if it.next().is_some() {
            return None;
        }
        Some(first)
    }
}
