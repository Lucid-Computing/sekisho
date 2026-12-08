//! Builders for synthetic and rewritten whole calls, for tests of the aggregation checks only.
//!
//! A rewritten call has no SP1 proof behind its journals. In proving, check A1 (`verify_sp1_proof`)
//! refuses it. In SP1 execute mode A1 is a no-op, so these calls test the other checks alone.

use crate::input::{stage_argv, STAGES};
use crate::journal::{FileEntry, Journal};
use crate::pins::FP_BUILD;
use crate::Refusal;
use sha2::{Digest, Sha256};

/// Four journals of one call, editable.
#[derive(Clone, Debug)]
pub struct Call {
    pub journals: [Journal; 4],
}

impl Call {
    pub fn parse(raw: [&[u8]; 4]) -> Result<Call, Refusal> {
        let p = |i: usize| Journal::parse(raw[i]);
        Ok(Call { journals: [p(0)?, p(1)?, p(2)?, p(3)?] })
    }

    /// Point every journal's entry `name` at `bytes` (size and SHA-256), as if the stages had opened them.
    pub fn set_file(&mut self, name: &str, bytes: &[u8]) {
        let sha: [u8; 32] = Sha256::digest(bytes).into();
        for j in &mut self.journals {
            for f in &mut j.files {
                if f.name == name.as_bytes() {
                    f.size = bytes.len() as u64;
                    f.sha256 = sha;
                }
            }
        }
    }

    /// Replace `from` with `to` once in the parent's `result-v1` line. Panics if `from` is absent.
    pub fn edit_result_line(&mut self, from: &str, to: &str) {
        let out = String::from_utf8(self.journals[3].stdout.clone()).expect("utf-8 stdout");
        let mut lines: Vec<String> = out.split('\n').map(String::from).collect();
        let l = lines.iter_mut().find(|l| l.starts_with("result-v1 ")).expect("result-v1 line");
        assert!(l.contains(from), "{from:?} not in the result line");
        *l = l.replacen(from, to, 1);
        self.journals[3].stdout = lines.join("\n").into_bytes();
    }

    /// Replace the parent's last line (before the final newline).
    pub fn set_last_line(&mut self, last: &str) {
        let out = String::from_utf8(self.journals[3].stdout.clone()).expect("utf-8 stdout");
        let body = out.strip_suffix('\n').unwrap_or(&out);
        let head = &body[..body.rfind('\n').map(|i| i + 1).unwrap_or(0)];
        self.journals[3].stdout = format!("{head}{last}\n").into_bytes();
    }

    /// Serialize. The parent's `journal/*` entries are recomputed from the stage journals as written.
    pub fn to_raw(&self) -> [Vec<u8>; 4] {
        let s: Vec<Vec<u8>> = self.journals[..3].iter().map(Journal::to_bytes).collect();
        let mut parent = self.journals[3].clone();
        for (i, st) in STAGES[..3].iter().enumerate() {
            let name = format!("journal/{st}");
            for f in &mut parent.files {
                if f.name == name.as_bytes() {
                    f.size = s[i].len() as u64;
                    f.sha256 = Sha256::digest(&s[i]).into();
                }
            }
        }
        [s[0].clone(), s[1].clone(), s[2].clone(), parent.to_bytes()]
    }
}

/// Files of a synthetic call.
#[derive(Clone, Debug)]
pub struct SynthFiles {
    pub policy_txt: Vec<u8>,
    pub kl_bin: Vec<u8>,
    pub layout_txt: Vec<u8>,
    pub key_bin: Vec<u8>,
    pub leaf: (u32, Vec<u8>),
    pub request: Vec<u8>,
    pub token: Vec<u8>,
    pub proof: Vec<u8>,
}

impl SynthFiles {
    pub fn named(&self) -> Vec<(String, Vec<u8>)> {
        vec![
            ("cfg/policy.txt".into(), self.policy_txt.clone()),
            ("cfg/KL.bin".into(), self.kl_bin.clone()),
            ("cfg/layout.txt".into(), self.layout_txt.clone()),
            ("ivk/key.bin".into(), self.key_bin.clone()),
            (format!("ivk/leaf/{}.bin", self.leaf.0), self.leaf.1.clone()),
            ("example.req".into(), self.request.clone()),
            ("example.y".into(), self.token.clone()),
            ("example.proof".into(), self.proof.clone()),
        ]
    }
}

/// The `commitment:` and `proof of work:` lines of FlashProve's small example, as its parent run prints them.
pub const COMMITMENT_LINE: &str = "commitment: 49 closeness rounds of the one-time files rest on another source than \
    the bound within a third of the distance; the table has a record: the binding of the weights rests on the \
    theorem on codes (ePrint 2025/2055, Theorem 4.6), taken as given";
pub const WORK_LINE: &str =
    "proof of work: up to 32 bits counted in 38 rounds; with it the least round has 128.00 bits, without it 96.23 bits";

/// Replace the parent's line that begins with `prefix` (the first one). Panics if there is none.
impl Call {
    pub fn set_line_starting(&mut self, prefix: &str, to: &str) {
        let out = String::from_utf8(self.journals[3].stdout.clone()).expect("utf-8 stdout");
        let mut lines: Vec<String> = out.split('\n').map(String::from).collect();
        let l = lines.iter_mut().find(|l| l.starts_with(prefix)).expect("a line with that prefix");
        *l = to.to_string();
        self.journals[3].stdout = lines.join("\n").into_bytes();
    }

    /// Insert `line` before the parent's line that begins with `prefix`.
    pub fn insert_line_before(&mut self, prefix: &str, line: &str) {
        let out = String::from_utf8(self.journals[3].stdout.clone()).expect("utf-8 stdout");
        let mut lines: Vec<String> = out.split('\n').map(String::from).collect();
        let i = lines.iter().position(|l| l.starts_with(prefix)).expect("a line with that prefix");
        lines.insert(i, line.to_string());
        self.journals[3].stdout = lines.join("\n").into_bytes();
    }
}

/// A synthetic call whose parent ends with the commitment and work lines, `result_line`, then `last_line`.
pub fn synthetic_call(files: &SynthFiles, id_hex: &str, result_line: &str, last_line: &str) -> Call {
    let entries: Vec<FileEntry> = files
        .named()
        .iter()
        .map(|(n, b)| FileEntry {
            name: n.clone().into_bytes(),
            size: b.len() as u64,
            sha256: Sha256::digest(b).into(),
        })
        .collect();
    let mk = |i: usize, mode: u8, status: u8, stdout: String| {
        let argv: Vec<Vec<u8>> = stage_argv(STAGES[i], id_hex).into_iter().map(String::into_bytes).collect();
        let mut fs = entries.clone();
        fs.push(FileEntry { name: b"@argv".to_vec(), size: 0, sha256: [0; 32] });
        if i == 3 {
            for st in &STAGES[..3] {
                fs.push(FileEntry { name: format!("journal/{st}").into_bytes(), size: 0, sha256: [0; 32] });
            }
        }
        Journal { mode, status, build: *FP_BUILD, argv, files: fs, notes: vec![], stdout: stdout.into_bytes() }
    };
    Call {
        journals: [
            mk(0, 1, 12, "STAGE PASSED WITH WORK: key\n".into()),
            mk(1, 2, 12, "STAGE PASSED WITH WORK: leaf\n".into()),
            mk(2, 4, 12, "STAGE PASSED WITH WORK: request\n".into()),
            mk(
                3,
                5,
                0,
                format!("commitment ID: {id_hex}\n{COMMITMENT_LINE}\n{WORK_LINE}\n{result_line}\n{last_line}\n"),
            ),
        ],
    }
}
