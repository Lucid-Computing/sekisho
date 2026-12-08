//! The aggregation checks: from four stage journals and the exact file bytes to one claim digest.
//!
//! Checks A2 to A6 follow ethorhil's aggregation guest (`agg/src/main.rs` of
//! ethorhil/flashprove-sp1-ethereum at 0cdfcc3d7ec8b16092b84fe3d5ace9816f75cc59, Apache-2.0, steps 2 to
//! 6b). A7 to A12 are Sekisho's. A1, the SP1 proof check of each journal, sits in the guest
//! (`wrapper/guest`), because it needs the zkVM. The numbers match wrapper/README.md.

use crate::claim::{claim_digest, config_hash, hex, request_hash, POLICY_EXACT_MATCH};
use crate::input::{request_shape, PLACES, STAGES};
use crate::journal::{FileEntry, Journal};
use crate::pins::FP_BUILD;
use crate::Refusal;
use sha2::{Digest, Sha256};

/// What the aggregation guest reads, in this order.
#[derive(Clone, Copy, Debug)]
pub struct AggInput<'a> {
    /// The public values of the key, leaf, request and parent runs of `cpv.elf`.
    pub journals: [&'a [u8]; 4],
    /// The request file the stages opened (`example.req`).
    pub request: &'a [u8],
    /// `policy.txt`, `KL.bin`, `layout.txt`.
    pub policy_txt: &'a [u8],
    pub kl_bin: &'a [u8],
    pub layout_txt: &'a [u8],
    /// The commitment ID, as `modelId` bytes.
    pub model_id: [u8; 32],
}

/// Rules that differ between the production guest and the test-only guest.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rules {
    /// Accept e = T (the token file is then the checked reply token, bound by SHA-256 but not by the
    /// claim). False in the production guest. True only in the test guest built with the cargo feature
    /// `allow-full-reply`, whose program key differs, so its proofs cannot pass a `ZkVmVerifier` that pins
    /// the production key. Never deploy its key outside Anvil (SPEC § 2.6).
    pub allow_full_reply: bool,
}

impl Rules {
    pub const PRODUCTION: Rules = Rules { allow_full_reply: false };
    pub const TEST_FULL_REPLY: Rules = Rules { allow_full_reply: true };
}

/// The accepted claim.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Accepted {
    pub claim_digest: [u8; 32],
    pub model_id: [u8; 32],
    pub config_hash: [u8; 32],
    pub request_hash: [u8; 32],
    pub policy: u8,
    pub t: u32,
    pub r: u32,
    pub e: u32,
}

fn no(code: &'static str, detail: impl Into<String>) -> Refusal {
    Refusal::new(code, detail)
}

fn sha256(b: &[u8]) -> [u8; 32] {
    Sha256::digest(b).into()
}

/// SHA-256 of the four zero bytes of the token file y = 0.
pub fn zero_token_sha256() -> [u8; 32] {
    sha256(&[0u8; 4])
}

/// The first word of every line of a test build of FlashProve, whose runs never count.
const TEST_BUILD: &[u8] = b"TEST BUILD:";
/// The clause that ends the `commitment:` line when the parameter file says `record 1`.
const RECORD_CLAUSE: &[u8] = b"; the table has a record: ";

/// The `commitment:` line (`integrations/check_proof.py`, ON_THE_COMMITMENT and RECORD_CLAUSE): returns the
/// number of closeness rounds it names.
fn commitment_rounds(l: &[u8]) -> Result<&[u8], Refusal> {
    let bad = || no("acceptance", "the closing lines do not start with the commitment line of a record");
    let rest = l.strip_prefix(b"commitment: ".as_slice()).ok_or_else(bad)?;
    let at = rest.windows(RECORD_CLAUSE.len()).position(|w| w == RECORD_CLAUSE).ok_or_else(bad)?;
    let (head, words) = (&rest[..at], &rest[at + RECORD_CLAUSE.len()..]);
    if words.is_empty()
        || words.windows(RECORD_CLAUSE.len() - 1).any(|w| w == &RECORD_CLAUSE[..RECORD_CLAUSE.len() - 1])
    {
        return Err(bad());
    }
    let n_end = head.iter().position(|c| *c == b' ').ok_or_else(bad)?;
    let (n, tail) = (&head[..n_end], &head[n_end..]);
    let one = tail == b" closeness round of the one-time files rests on another source than the bound within a third of the distance";
    let many = tail == b" closeness rounds of the one-time files rest on another source than the bound within a third of the distance";
    let digits = !n.is_empty() && n.iter().all(u8::is_ascii_digit) && n[0] != b'0';
    if !digits || (n == b"1") != one || (n != b"1" && !many) {
        return Err(bad());
    }
    Ok(n)
}

/// Fields of the `result-v1` line: `key=value` words. A key that comes twice is refused.
fn result_fields(line: &[u8]) -> Result<Vec<(&[u8], &[u8])>, Refusal> {
    let mut out: Vec<(&[u8], &[u8])> = Vec::new();
    for w in line.split(|c| *c == b' ').skip(1) {
        if let Some(k) = w.iter().position(|c| *c == b'=') {
            let (key, val) = (&w[..k], &w[k + 1..]);
            if out.iter().any(|(k2, _)| *k2 == key) {
                return Err(no("result-line", format!("field {} twice", String::from_utf8_lossy(key))));
            }
            out.push((key, val));
        }
    }
    Ok(out)
}

fn field<'a>(fields: &[(&'a [u8], &'a [u8])], key: &str) -> Result<&'a [u8], Refusal> {
    fields
        .iter()
        .find(|(k, _)| *k == key.as_bytes())
        .map(|(_, v)| *v)
        .ok_or_else(|| no("result-line", format!("no {key}= field")))
}

fn want_field(fields: &[(&[u8], &[u8])], key: &str, want: &[u8], code: &'static str) -> Result<(), Refusal> {
    let v = field(fields, key)?;
    if v != want {
        return Err(no(
            code,
            format!("{key}={} where {} is required", String::from_utf8_lossy(v), String::from_utf8_lossy(want)),
        ));
    }
    Ok(())
}

/// Check one whole call and compute its claim digest. Any refusal means the guest commits nothing.
pub fn check(input: &AggInput, rules: Rules) -> Result<Accepted, Refusal> {
    let js: Vec<Journal> = input.journals.iter().map(|j| Journal::parse(j)).collect::<Result<_, _>>()?;

    // A2. Modes key=1 leaf=2 request=4 parent=5; stages passed (3, or 12 with work), parent exit 0.
    for (i, j) in js.iter().enumerate() {
        if j.mode != [1, 2, 4, 5][i] {
            return Err(no("mode", format!("journal {i} has mode {}", j.mode)));
        }
        let ok = if i < 3 { j.status == 3 || j.status == 12 } else { j.status == 0 };
        if !ok {
            return Err(no("status", format!("{} run ended with status {}", STAGES[i], j.status)));
        }
        // A3. The pinned FlashProve build word.
        if &j.build != FP_BUILD {
            return Err(no("build-word", format!("{} run has another build word", STAGES[i])));
        }
        // A4. Same whole-call arguments, only the stage selector differs.
        if j.argv.len() < 3 || j.argv[0] != b"cp_verify" {
            return Err(no("argv", "not a cp_verify call"));
        }
        if j.argv[1] != format!("-stage-{}", STAGES[i]).as_bytes() {
            return Err(no("argv", format!("journal {i} has the wrong stage selector")));
        }
        if j.argv[2..] != js[0].argv[2..] {
            return Err(no("argv", "whole-call arguments differ between runs"));
        }
    }
    // A4b. The canonical whole call: cfg ivk example.req example.y example.proof -id <ID> -j 1 -show-stages.
    let a = &js[0].argv;
    let canonical = a.len() == 12
        && a[2..7].iter().zip(PLACES).all(|(x, p)| x == p.as_bytes())
        && a[7] == b"-id"
        && a[9] == b"-j"
        && a[10] == b"1"
        && a[11] == b"-show-stages";
    if !canonical {
        return Err(no("argv", "not the canonical whole-call arguments"));
    }

    // A5. The three stages opened the same files; the parent those plus exactly the three journals.
    let files = |j: &Journal| -> Vec<FileEntry> { j.files.iter().filter(|f| f.name != b"@argv").cloned().collect() };
    let stage_files = files(&js[0]);
    if files(&js[1]) != stage_files || files(&js[2]) != stage_files {
        return Err(no("files", "stage input files differ"));
    }
    let mut expect = stage_files.clone();
    for i in 0..3 {
        expect.push(FileEntry {
            name: format!("journal/{}", STAGES[i]).into_bytes(),
            size: input.journals[i].len() as u64,
            sha256: sha256(input.journals[i]),
        });
    }
    expect.sort();
    let mut got = files(&js[3]);
    got.sort();
    if got != expect {
        return Err(no("files", "parent did not run on exactly these stage journals and files"));
    }

    // A6. The parent's verdict. Standard output split on line feeds only (FlashProve's
    // integrations/check_proof.py): no line begins `TEST BUILD:` in any run, the last line is exactly YES,
    // and exactly one line begins `result-v1 `, the second-to-last.
    for (i, j) in js.iter().enumerate() {
        if j.stdout.split(|c| *c == b'\n').any(|l| l.starts_with(TEST_BUILD)) {
            return Err(no("test-build", format!("the {} run printed a TEST BUILD line", STAGES[i])));
        }
    }
    let out = &js[3].stdout;
    let body = out.strip_suffix(b"\n").unwrap_or(out);
    let lines: Vec<&[u8]> = body.split(|c| *c == b'\n').collect();
    let last = lines[lines.len() - 1];
    if last != b"YES" {
        return Err(no("verdict", format!("last line is {:?}, not YES", String::from_utf8_lossy(last))));
    }
    let mut results = lines.iter().enumerate().filter(|(_, l)| l.starts_with(b"result-v1 "));
    let (at, line) = results.next().ok_or_else(|| no("result-line", "no result-v1 line"))?;
    if results.next().is_some() {
        return Err(no("result-line", "more than one result-v1 line"));
    }
    if at + 2 != lines.len() {
        return Err(no("result-line", "the result-v1 line is not the second-to-last line"));
    }
    let f = result_fields(line)?;
    // A7. FlashProve's acceptance rule (verifier/docs/output.md, "What a program must check"): status 0,
    // claim and policy exact-match, sh = 8 (point 5); bits = 128, the default, as the canonical call passes
    // no -bits; sT = sh - 4 = 4 and F = 24; record = 1 (point 7).
    want_field(&f, "status", b"0", "verdict")?;
    want_field(&f, "claim", b"exact-match", "policy")?;
    want_field(&f, "policy", b"exact-match", "policy")?;
    want_field(&f, "sh", b"8", "policy")?;
    want_field(&f, "sT", b"4", "policy")?;
    want_field(&f, "F", b"24", "policy")?;
    want_field(&f, "bits", b"128", "acceptance")?;
    want_field(&f, "record", b"1", "acceptance")?;
    // A7b. Point 7: the first of the four closing lines is the `commitment:` line. It ends with the clause
    // that begins `; the table has a record: `, and its count of rounds equals commitment-assumed-rounds=.
    let rounds = commitment_rounds(if lines.len() >= 4 { lines[lines.len() - 4] } else { b"" })?;
    want_field(&f, "commitment-assumed-rounds", rounds, "acceptance")?;

    // A8. The commitment ID: the input, the -id argument and the result line agree.
    let id_hex = hex(&input.model_id);
    if a[8] != id_hex.as_bytes() {
        return Err(no("model-id", "the -id argument is not the commitment ID given"));
    }
    want_field(&f, "id", id_hex.as_bytes(), "model-id")?;

    // A6b. Exactly the eight files the call opens; the leaf is the one the result line names.
    let k = field(&f, "leaf")?;
    if k.is_empty() || !k.iter().all(|c| c.is_ascii_digit()) {
        return Err(no("result-line", "leaf= is not a number"));
    }
    let leaf_name = [b"ivk/leaf/".as_slice(), k, b".bin"].concat();
    let mut want: Vec<Vec<u8>> = [
        b"cfg/policy.txt".as_slice(),
        b"cfg/KL.bin",
        b"cfg/layout.txt",
        b"ivk/key.bin",
        &leaf_name,
        b"example.req",
        b"example.y",
        b"example.proof",
    ]
    .iter()
    .map(|n| n.to_vec())
    .collect();
    want.sort();
    let mut have: Vec<Vec<u8>> = stage_files.iter().map(|f| f.name.clone()).collect();
    have.sort();
    if have != want {
        return Err(no("files", "input files are not exactly the ones the call opens"));
    }
    let entry = |name: &[u8]| js[0].file(name).ok_or_else(|| no("files", "file named twice"));
    let same = |name: &[u8], bytes: &[u8], code: &'static str| -> Result<(), Refusal> {
        let e = entry(name)?;
        if e.size != bytes.len() as u64 || e.sha256 != sha256(bytes) {
            return Err(no(
                code,
                format!("{} differs from the file the stages checked", String::from_utf8_lossy(name)),
            ));
        }
        Ok(())
    };

    // A9. The request: the exact bytes the stages opened, and the range the result line reports.
    same(b"example.req", input.request, "request")?;
    let (t, r, e) = request_shape(input.request).ok_or_else(|| no("request", "not a request file"))?;
    want_field(&f, "T", t.to_string().as_bytes(), "request")?;
    want_field(&f, "r", r.to_string().as_bytes(), "request")?;
    want_field(&f, "e", e.to_string().as_bytes(), "request")?;

    // A10. The token file. Sekisho's layout has e < T, so y = 0: four zero bytes, and y is not checked.
    if e < t {
        let y = entry(b"example.y")?;
        if y.size != 4 || y.sha256 != zero_token_sha256() {
            return Err(no("token-file", "e < T and the token file is not four zero bytes"));
        }
        want_field(&f, "y", b"no", "token-file")?;
    } else if e == t && rules.allow_full_reply {
        want_field(&f, "y", b"yes", "token-file")?;
    } else {
        return Err(no("e-not-below-t", format!("e = {e}, T = {t}: Sekisho requires e < T")));
    }

    // A11. The configuration files: the exact bytes the stages opened.
    same(b"cfg/policy.txt", input.policy_txt, "config")?;
    same(b"cfg/KL.bin", input.kl_bin, "config")?;
    same(b"cfg/layout.txt", input.layout_txt, "config")?;

    // A12. The claim, from those same bytes.
    let rh = request_hash(input.request);
    let ch = config_hash(input.policy_txt, input.kl_bin, input.layout_txt);
    let digest = claim_digest(&input.model_id, &ch, &rh, POLICY_EXACT_MATCH);
    Ok(Accepted {
        claim_digest: digest,
        model_id: input.model_id,
        config_hash: ch,
        request_hash: rh,
        policy: POLICY_EXACT_MATCH,
        t,
        r,
        e,
    })
}
