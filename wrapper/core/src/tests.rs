//! Native tests of the aggregation checks on synthetic calls (no SP1). Each negative control changes one
//! thing from an accepted call and expects a refusal with a given code.

use crate::check::{check, AggInput, Rules};
use crate::claim::{claim_digest, config_hash, hex, keccak256, POLICY_EXACT_MATCH};
use crate::testkit::{synthetic_call, Call, SynthFiles, COMMITMENT_LINE};

const ID: &str = "79a5a2bc7a469b40df73dedf40abeb740671e8ae8077738bd3743897aeb22183";

fn request(tokens: &[u32], r: u32, e: u32) -> Vec<u8> {
    tokens.iter().chain([r, e].iter()).flat_map(|w| w.to_le_bytes()).collect()
}

fn files(e: u32, y: u32) -> SynthFiles {
    SynthFiles {
        policy_txt: b"version H821\nsh 8\n".to_vec(),
        kl_bin: vec![1, 2, 3, 4],
        layout_txt: b"layout\n".to_vec(),
        key_bin: vec![9; 40],
        leaf: (0, vec![7; 40]),
        request: request(&[10, 11, 12, 13, 14, 15, 16, 0], 5, e),
        token: y.to_le_bytes().to_vec(),
        proof: b"CPPF\0\0\0\0\0\0\0\0proof".to_vec(),
    }
}

fn line(e: u32, y: &str) -> String {
    format!(
        "result-v1 status=0 claim=exact-match id={ID} bits=128 work=32 work-rounds=38 least-round=128.00 \
         least-round-without-work=96.23 commitment-assumed-rounds=49 record=1 r=5 e={e} T=8 tokens=6..{e} y={y} \
         policy=exact-match C=256 theta=256 cap=0 s=16 sh=8 sT=4 F=24 above-clip=0 leaf=0 stages=key,leaf,request \
         dw=8 build={}",
        std::str::from_utf8(crate::pins::FP_BUILD).unwrap()
    )
}

/// An accepted call under the production rules: e = 7 < T = 8, y = 0.
fn good() -> (SynthFiles, Call) {
    let f = files(7, 0);
    let c = synthetic_call(&f, ID, &line(7, "no"), "YES");
    (f, c)
}

fn run(f: &SynthFiles, c: &Call, rules: Rules) -> Result<crate::check::Accepted, crate::Refusal> {
    let raw = c.to_raw();
    let input = AggInput {
        journals: [&raw[0], &raw[1], &raw[2], &raw[3]],
        request: &f.request,
        policy_txt: &f.policy_txt,
        kl_bin: &f.kl_bin,
        layout_txt: &f.layout_txt,
        model_id: crate::claim::model_id_from_hex(ID).unwrap(),
    };
    check(&input, rules)
}

fn refused(f: &SynthFiles, c: &Call, code: &str) {
    match run(f, c, Rules::PRODUCTION) {
        Ok(_) => panic!("accepted, expected refusal {code}"),
        Err(r) => assert_eq!(r.code, code, "{r}"),
    }
}

#[test]
fn accepts_and_commits_the_claim_of_the_exact_bytes() {
    let (f, c) = good();
    let a = run(&f, &c, Rules::PRODUCTION).unwrap();
    let mid = crate::claim::model_id_from_hex(ID).unwrap();
    let ch = config_hash(&f.policy_txt, &f.kl_bin, &f.layout_txt);
    assert_eq!(a.claim_digest, claim_digest(&mid, &ch, &keccak256(&f.request), POLICY_EXACT_MATCH));
    assert_eq!((a.t, a.r, a.e), (8, 5, 7));
    assert_eq!(hex(&a.model_id), ID);
}

#[test]
fn production_refuses_e_equal_t_and_the_test_rules_accept_it() {
    let mut f = files(8, 199);
    let c = synthetic_call(&f, ID, &line(8, "yes"), "YES");
    refused(&f, &c, "e-not-below-t");
    assert!(run(&f, &c, Rules::TEST_FULL_REPLY).is_ok());
    // e > T is refused under both rules.
    f.request = request(&[10, 11, 12, 13, 14, 15, 16, 0], 5, 9);
    let c = synthetic_call(&f, ID, &line(9, "yes"), "YES");
    assert_eq!(run(&f, &c, Rules::TEST_FULL_REPLY).unwrap_err().code, "e-not-below-t");
}

#[test]
fn request_bytes_other_than_the_checked_ones_are_refused() {
    let (mut f, c) = good();
    f.request[0] ^= 1; // one prompt token
    refused(&f, &c, "request");
    let (mut f, c) = good();
    f.request[4 * 7] = 1; // the filler token at T-1
    refused(&f, &c, "request");
    let (mut f, c) = good();
    f.request.truncate(f.request.len() - 4);
    refused(&f, &c, "request");
}

#[test]
fn config_bytes_other_than_the_checked_ones_are_refused() {
    for i in 0..3 {
        let (mut f, c) = good();
        match i {
            0 => f.policy_txt[0] ^= 1,
            1 => f.kl_bin[0] ^= 1,
            _ => f.layout_txt.push(b'\n'),
        }
        refused(&f, &c, "config");
    }
}

#[test]
fn a_wrong_commitment_id_is_refused() {
    let (f, c) = good();
    let raw = c.to_raw();
    let mut mid = crate::claim::model_id_from_hex(ID).unwrap();
    mid[31] ^= 1;
    let input = AggInput {
        journals: [&raw[0], &raw[1], &raw[2], &raw[3]],
        request: &f.request,
        policy_txt: &f.policy_txt,
        kl_bin: &f.kl_bin,
        layout_txt: &f.layout_txt,
        model_id: mid,
    };
    assert_eq!(check(&input, Rules::PRODUCTION).unwrap_err().code, "model-id");
    // The result line naming another ID than the -id argument is refused too.
    let (f, mut c) = good();
    c.edit_result_line(&format!("id={ID}"), &format!("id={}", "0".repeat(64)));
    refused(&f, &c, "model-id");
}

#[test]
fn a_non_zero_token_file_is_refused() {
    let mut f = files(7, 1);
    let c = synthetic_call(&f, ID, &line(7, "no"), "YES");
    refused(&f, &c, "token-file");
    f.token = vec![0; 8];
    let c = synthetic_call(&f, ID, &line(7, "no"), "YES");
    refused(&f, &c, "token-file");
    let (f, mut c) = good();
    c.edit_result_line("y=no", "y=yes");
    refused(&f, &c, "token-file");
}

#[test]
fn anything_but_an_exact_match_yes_is_refused() {
    let (f, mut c) = good();
    c.set_last_line("WITHIN LIMITS: clipped-gap C=9244130 theta=323343 cap=1 s=16 sh=8");
    refused(&f, &c, "verdict");
    let (f, mut c) = good();
    c.set_last_line("NO: proof-refused");
    refused(&f, &c, "verdict");
    let (f, mut c) = good();
    c.edit_result_line("claim=exact-match", "claim=clipped-gap");
    refused(&f, &c, "policy");
    let (f, mut c) = good();
    c.edit_result_line("policy=exact-match", "policy=clipped-gap");
    refused(&f, &c, "policy");
    let (f, mut c) = good();
    c.edit_result_line("sh=8", "sh=7");
    refused(&f, &c, "policy");
    let (f, mut c) = good();
    c.edit_result_line("status=0", "status=14");
    refused(&f, &c, "verdict");
    let (f, mut c) = good();
    c.journals[3].status = 1;
    refused(&f, &c, "status");
    let (f, mut c) = good();
    c.journals[2].status = 1;
    refused(&f, &c, "status");
}

#[test]
fn the_result_line_must_match_the_request() {
    for (from, to) in [("r=5", "r=4"), ("e=7", "e=6"), ("T=8", "T=9")] {
        let (f, mut c) = good();
        c.edit_result_line(from, to);
        refused(&f, &c, "request");
    }
    let (f, mut c) = good();
    c.edit_result_line("sh=8", "sh=8 sh=8");
    refused(&f, &c, "result-line");
    let (f, mut c) = good();
    let l = line(7, "no");
    c.edit_result_line("build=", &format!("build=x\n{l}\nbuild2="));
    refused(&f, &c, "result-line");
}

/// FlashProve's acceptance rule beyond point 5 (verifier/docs/output.md, "What a program must check"). One
/// negative control per check.
#[test]
fn the_rest_of_flashproves_acceptance_rule_is_checked() {
    for (from, to, code) in [
        ("record=1", "record=0", "acceptance"),
        ("bits=128", "bits=127", "acceptance"),
        ("sT=4", "sT=5", "policy"),
        ("F=24", "F=23", "policy"),
        ("commitment-assumed-rounds=49", "commitment-assumed-rounds=48", "acceptance"),
    ] {
        let (f, mut c) = good();
        c.edit_result_line(from, to);
        refused(&f, &c, code);
    }
    // A field left out entirely.
    let (f, mut c) = good();
    c.edit_result_line(" record=1", "");
    refused(&f, &c, "result-line");
    // The commitment line: missing its record clause, saying it twice, or with no words after it.
    let no_clause = COMMITMENT_LINE.split("; the table").next().unwrap().to_string();
    let twice = format!("{COMMITMENT_LINE}; the table has a record: again");
    let empty = format!("{no_clause}; the table has a record: ");
    let wrong_count = COMMITMENT_LINE.replace("49 closeness rounds", "1 closeness rounds");
    for l in [no_clause.as_str(), twice.as_str(), empty.as_str(), wrong_count.as_str()] {
        let (f, mut c) = good();
        c.set_line_starting("commitment: ", l);
        refused(&f, &c, "acceptance");
    }
    // No commitment line where it belongs: an extra line between it and the work line.
    let (f, mut c) = good();
    c.insert_line_before("proof of work:", "covered: r=5 e=7");
    refused(&f, &c, "acceptance");
    // result-v1 not the second-to-last line.
    let (f, mut c) = good();
    c.insert_line_before("YES", "a line between result-v1 and YES");
    refused(&f, &c, "result-line");
    // A TEST BUILD line, in the parent or in a stage.
    let (f, mut c) = good();
    c.insert_line_before("commitment ID:", "TEST BUILD: x");
    refused(&f, &c, "test-build");
    let (f, mut c) = good();
    c.journals[1].stdout = b"TEST BUILD: x\nSTAGE PASSED WITH WORK: leaf\n".to_vec();
    refused(&f, &c, "test-build");
}

#[test]
fn the_call_must_be_canonical_and_whole() {
    // Another build word.
    let (f, mut c) = good();
    c.journals[1].build[0] = b'0';
    refused(&f, &c, "build-word");
    // An extra argument, e.g. -bits.
    let (f, mut c) = good();
    for j in &mut c.journals {
        j.argv.push(b"-bits".to_vec());
    }
    refused(&f, &c, "argv");
    // Stages run under different arguments.
    let (f, mut c) = good();
    c.journals[0].argv[3] = b"other-ivk".to_vec();
    refused(&f, &c, "argv");
    // Modes out of order.
    let (f, mut c) = good();
    c.journals.swap(0, 1);
    refused(&f, &c, "mode");
    // A decoy file next to the opened ones.
    let (f, mut c) = good();
    let extra = crate::journal::FileEntry { name: b"ivk/leaf/1.bin".to_vec(), size: 1, sha256: [0; 32] };
    for j in &mut c.journals {
        j.files.push(extra.clone());
    }
    refused(&f, &c, "files");
    // The parent ran on another request stage journal than the one given.
    let (f, c) = good();
    let mut raw = c.to_raw();
    let mut other = c.clone();
    other.journals[2].stdout.push(b'\n');
    raw[2] = other.to_raw()[2].clone();
    let input = AggInput {
        journals: [&raw[0], &raw[1], &raw[2], &raw[3]],
        request: &f.request,
        policy_txt: &f.policy_txt,
        kl_bin: &f.kl_bin,
        layout_txt: &f.layout_txt,
        model_id: crate::claim::model_id_from_hex(ID).unwrap(),
    };
    assert_eq!(check(&input, Rules::PRODUCTION).unwrap_err().code, "files");
    // A truncated journal.
    let mut raw = c.to_raw();
    raw[0].pop();
    let input = AggInput { journals: [&raw[0], &raw[1], &raw[2], &raw[3]], ..input };
    assert_eq!(check(&input, Rules::PRODUCTION).unwrap_err().code, "journal-format");
}

#[test]
fn journals_round_trip() {
    let (_, c) = good();
    for raw in c.to_raw() {
        assert_eq!(crate::journal::Journal::parse(&raw).unwrap().to_bytes(), raw);
    }
}
