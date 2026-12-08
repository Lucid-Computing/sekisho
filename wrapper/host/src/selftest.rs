//! `sekisho-wrap selftest`: the execute-mode tests of the wrapper (wrapper/README.md, "Tests").
//!
//! Everything runs in SP1's executor. No proof is made. Stage runs are cached by (ELF, input) hash in
//! WORK/cache, so a second run takes seconds. Results go to WORK/selftest.json. The command exits 1 if any
//! expectation fails.

use crate::{
    agg_inputs, arg, flag, load_cpv, need, read, read_journals, run_agg, run_stages, write, write_inputs, Case, Exec,
    Res,
};
use sekisho_wrap_core::check::Rules;
use sekisho_wrap_core::claim::hex;
use sekisho_wrap_core::input::STAGES;
use sekisho_wrap_core::testkit::Call;
use std::path::{Path, PathBuf};
use std::process::Command;

struct Tally {
    rows: Vec<serde_json::Value>,
    failed: usize,
}

impl Tally {
    fn row(&mut self, name: &str, pass: bool, detail: serde_json::Value) {
        println!("{} {name}", if pass { "PASS" } else { "FAIL" });
        if !pass {
            self.failed += 1;
            println!("     {detail}");
        }
        self.rows.push(serde_json::json!({"name": name, "pass": pass, "detail": detail}));
    }
}

/// claim.py's digest for these exact bytes (`python -m sekisho.claim digest`), if a pipeline dir is given.
fn claim_py(pipeline: Option<&Path>, work: &Path, label: &str, case: &Case) -> Res<Option<String>> {
    let Some(p) = pipeline else { return Ok(None) };
    let d = work.join("claim-py").join(label);
    write(&d.join("config/policy.txt"), &case.policy_txt)?;
    write(&d.join("config/KL.bin"), &case.kl_bin)?;
    write(&d.join("config/layout.txt"), &case.layout_txt)?;
    write(&d.join("request.req"), &case.request)?;
    let out = Command::new("uv")
        .args(["run", "--quiet", "--directory"])
        .arg(p)
        .args(["python", "-m", "sekisho.claim", "digest", "--config"])
        .arg(d.join("config"))
        .arg("--request")
        .arg(d.join("request.req"))
        .args(["--id", &case.id_hex])
        .output()
        .map_err(|e| format!("uv: {e}"))?;
    if !out.status.success() {
        return Err(format!("claim.py failed: {}", String::from_utf8_lossy(&out.stderr)));
    }
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).map_err(|e| format!("claim.py output: {e}"))?;
    Ok(v["claim_digest"].as_str().map(String::from))
}

fn exec_detail(x: &Exec) -> serde_json::Value {
    serde_json::json!({"exit_code": x.exit_code, "cycles": x.cycles, "seconds": x.seconds,
        "public": format!("0x{}", hex(&x.public)), "guest_stderr_tail": x.stderr_tail.trim_end().rsplit('\n').next()})
}

/// Expect the aggregation to commit exactly `case`'s claim, and claim.py to agree.
async fn expect_commit(
    t: &mut Tally,
    name: &str,
    agg: &[u8],
    inputs: &[Vec<u8>],
    rules: Rules,
    case: &Case,
    py: Option<String>,
) -> Res<()> {
    let (x, _) = run_agg(agg, inputs, rules).await?;
    let want = case.expected()["claim_digest"].as_str().unwrap().to_string();
    let got = format!("0x{}", hex(&x.public));
    let py_ok = py.as_ref().map(|p| *p == want).unwrap_or(true);
    let mut d = exec_detail(&x);
    d["expected_rust"] = want.clone().into();
    d["claim_py"] = py.clone().into();
    t.row(name, x.accepted() && x.public.len() == 32 && got == want && py_ok, d);
    Ok(())
}

/// Expect the aggregation to commit nothing, refusing with `code`: the native check and the guest itself must
/// both name that reason, so a guest that fails for another reason does not pass.
async fn expect_refusal(
    t: &mut Tally,
    name: &str,
    agg: &[u8],
    inputs: &[Vec<u8>],
    rules: Rules,
    code: &str,
) -> Res<()> {
    let (x, native) = run_agg(agg, inputs, rules).await?;
    let tag = format!("refused ({code})");
    let native_ok = native.as_ref().err().map(|r| r.starts_with(&tag)).unwrap_or(false);
    let guest_says = x.stderr_tail.contains(&tag) || x.stdout_tail.contains(&tag);
    let mut d = exec_detail(&x);
    d["native"] = format!("{native:?}").into();
    d["guest_names_the_reason"] = guest_says.into();
    t.row(name, !x.accepted() && x.public.is_empty() && x.exit_code != 0 && native_ok && guest_says, d);
    Ok(())
}

/// Run stages on a tampered case and expect one of them to commit nothing, with last line `want` (the
/// `NO:` reason), so a stage that fails for another reason (out of memory, an internal error) does not pass.
#[allow(clippy::too_many_arguments)]
async fn expect_stage_refusal(
    t: &mut Tally,
    name: &str,
    case: &Case,
    run: &Path,
    cpv: &[u8],
    stages: &[&str],
    cache: &Path,
    want: &str,
) -> Res<()> {
    write_inputs(case, run)?;
    let runs = run_stages(run, cpv, stages, Some(cache)).await?;
    let refused = runs.iter().find(|r| !r.1.accepted());
    let d = serde_json::json!({
        "runs": runs.iter().map(|(s, x)| serde_json::json!({"stage": s, "exit_code": x.exit_code, "cycles": x.cycles,
            "seconds": x.seconds, "public_bytes": x.public.len(), "last_line": x.last_line()})).collect::<Vec<_>>(),
        "refused_by": refused.map(|r| r.0.clone()),
        "expected_last_line": want,
    });
    t.row(name, refused.map(|r| r.1.last_line() == want).unwrap_or(false), d);
    Ok(())
}

async fn genuine(
    t: &mut Tally,
    label: &str,
    case: &Case,
    work: &Path,
    cpv: &[u8],
    cache: &Path,
) -> Res<Option<[Vec<u8>; 4]>> {
    let run = work.join(label);
    write_inputs(case, &run)?;
    let runs = run_stages(&run, cpv, &STAGES, Some(cache)).await?;
    let ok = runs.len() == 4 && runs.iter().all(|r| r.1.accepted());
    let total: u64 = runs.iter().map(|r| r.1.cycles).sum();
    let d = serde_json::json!({
        "runs": runs.iter().map(|(s, x)| serde_json::json!({"stage": s, "cycles": x.cycles, "seconds": x.seconds,
            "cached": x.cached, "last_line": x.last_line()})).collect::<Vec<_>>(),
        "total_cycles": total,
    });
    t.row(&format!("{label}: the four stage runs of cpv.elf pass (parent last line YES)"), ok, d);
    Ok(if ok { Some(read_journals(&run)?) } else { None })
}

pub async fn run(a: &[String]) -> Res<()> {
    let fp = PathBuf::from(need(a, "--flashprove")?);
    let cpv = load_cpv(Path::new(&need(a, "--cpv-elf")?))?;
    let agg = read(Path::new(&need(a, "--agg-elf")?))?;
    let agg_test = read(Path::new(&need(a, "--agg-test-elf")?))?;
    // Absolute: claim.py runs under `uv run --directory`, which changes the working directory.
    let work = std::path::absolute(need(a, "--work")?).map_err(|e| e.to_string())?;
    let cache = work.join("cache");
    let pipeline = arg(a, "--pipeline").map(std::path::absolute).transpose().map_err(|e| e.to_string())?;
    let py = pipeline.as_deref();
    let mut t = Tally { rows: Vec::new(), failed: 0 };

    // 1. The small upstream example (accepted-proof, T = 64, e = T), with its own config and ID.
    let small = Case::load(&fp.join("examples/accepted-proof"), true, None)?;
    let Some(journals) = genuine(&mut t, "small", &small, &work, &cpv, &cache).await? else {
        return finish(&work, t);
    };
    let inputs = agg_inputs(&journals, &small);
    let p = claim_py(py, &work, "small", &small)?;
    expect_commit(
        &mut t,
        "small: the test guest commits the claimDigest of these files",
        &agg_test,
        &inputs,
        Rules::TEST_FULL_REPLY,
        &small,
        p,
    )
    .await?;
    expect_refusal(
        &mut t,
        "small: the production guest refuses e = T",
        &agg,
        &inputs,
        Rules::PRODUCTION,
        "e-not-below-t",
    )
    .await?;

    // 1b. `prove --dry-run`: every check prove makes before the network, on the small example's RUN.
    prove_preflight(&mut t, a, &fp, &work, &agg, &agg_test).await?;

    // 2. The aggregation, given other bytes than the stages checked (test guest, genuine journals).
    let tampered = |f: &dyn Fn(&mut Case)| {
        let mut c = small.clone();
        f(&mut c);
        agg_inputs(&journals, &c)
    };
    let cases: [(&str, Vec<Vec<u8>>, &str); 5] = [
        ("agg: one request token changed (token 30)", tampered(&|c| c.request[4 * 30] ^= 1), "request"),
        ("agg: the checked reply token changed (token 63)", tampered(&|c| c.request[4 * 63] ^= 1), "request"),
        ("agg: one config byte changed (KL.bin byte 0)", tampered(&|c| c.kl_bin[0] ^= 1), "config"),
        (
            "agg: one config byte changed (policy.txt last byte)",
            tampered(&|c| *c.policy_txt.last_mut().unwrap() ^= 1),
            "config",
        ),
        ("agg: a wrong commitment ID", tampered(&|c| c.model_id[31] ^= 1), "model-id"),
    ];
    for (name, inp, code) in cases {
        expect_refusal(&mut t, name, &agg_test, &inp, Rules::TEST_FULL_REPLY, code).await?;
    }

    // 3. The stage guest, given tampered files: a stage commits nothing, so no aggregation can follow.
    let mut c = small.clone();
    c.proof[2_072_650] ^= 1;
    expect_stage_refusal(
        &mut t,
        "stages: one proof byte changed (byte 2,072,650)",
        &c,
        &work.join("t-proof"),
        &cpv,
        &["request"],
        &cache,
        "NO: proof-refused",
    )
    .await?;
    let mut c = small.clone();
    c.request[4 * 30] ^= 1;
    expect_stage_refusal(
        &mut t,
        "stages: one request token changed (token 30)",
        &c,
        &work.join("t-request"),
        &cpv,
        &["request"],
        &cache,
        "NO: proof-refused",
    )
    .await?;
    let mut c = small.clone();
    c.kl_bin[0] ^= 1;
    expect_stage_refusal(
        &mut t,
        "stages: one config byte changed (KL.bin byte 0)",
        &c,
        &work.join("t-config"),
        &cpv,
        &STAGES[..3],
        &cache,
        "NO: model-statement",
    )
    .await?;
    let mut c = small.clone();
    c.model_id[31] ^= 1;
    c.id_hex = hex(&c.model_id);
    expect_stage_refusal(
        &mut t,
        "stages: a wrong commitment ID",
        &c,
        &work.join("t-id"),
        &cpv,
        &STAGES[..3],
        &cache,
        "NO: model-statement",
    )
    .await?;
    let mut c = small.clone();
    c.token = 200u32.to_le_bytes().to_vec();
    expect_stage_refusal(
        &mut t,
        "stages: another token file (y = 200 instead of 199, e = T)",
        &c,
        &work.join("t-token"),
        &cpv,
        &["request"],
        &cache,
        "NO: reply-differs",
    )
    .await?;

    // 4. The production rule e < T, on journals rewritten from the genuine ones (synthetic: no stage proof
    // exists for them, so A1 would refuse them in proving; execute mode skips A1).
    let base = Call::parse([&journals[0], &journals[1], &journals[2], &journals[3]]).map_err(|r| r.to_string())?;
    let mut syn = small.clone();
    let n = syn.request.len();
    syn.request[n - 4..].copy_from_slice(&63u32.to_le_bytes()); // e = 63 < T = 64
    syn.token = vec![0; 4];
    let mut call = base.clone();
    call.set_file("example.req", &syn.request);
    call.set_file("example.y", &syn.token);
    call.edit_result_line(" e=64 ", " e=63 ");
    call.edit_result_line(" y=yes ", " y=no ");
    let p = claim_py(py, &work, "synthetic-e63", &syn)?;
    expect_commit(
        &mut t,
        "synthetic e < T: the production guest commits the claimDigest",
        &agg,
        &agg_inputs(&call.to_raw(), &syn),
        Rules::PRODUCTION,
        &syn,
        p,
    )
    .await?;
    let mut c = call.clone();
    c.set_file("example.y", &1u32.to_le_bytes());
    expect_refusal(
        &mut t,
        "synthetic e < T: a non-zero token file is refused",
        &agg,
        &agg_inputs(&c.to_raw(), &syn),
        Rules::PRODUCTION,
        "token-file",
    )
    .await?;
    let mut c = call.clone();
    c.set_last_line("WITHIN LIMITS: clipped-gap C=9244130 theta=323343 cap=1 s=16 sh=8");
    expect_refusal(
        &mut t,
        "synthetic e < T: a WITHIN LIMITS verdict is refused",
        &agg,
        &agg_inputs(&c.to_raw(), &syn),
        Rules::PRODUCTION,
        "verdict",
    )
    .await?;
    let mut c = call.clone();
    c.edit_result_line("claim=exact-match", "claim=clipped-gap");
    expect_refusal(
        &mut t,
        "synthetic e < T: claim=clipped-gap is refused",
        &agg,
        &agg_inputs(&c.to_raw(), &syn),
        Rules::PRODUCTION,
        "policy",
    )
    .await?;
    let mut syn2 = syn.clone();
    syn2.request[4 * 63] ^= 1; // the filler token at T-1, after e
    expect_refusal(
        &mut t,
        "synthetic e < T: a changed filler token is refused",
        &agg,
        &agg_inputs(&call.to_raw(), &syn2),
        Rules::PRODUCTION,
        "request",
    )
    .await?;

    // 5. Optional: the full-size example (about 37 minutes on an Apple M3 Max).
    if flag(a, "--full-size") {
        let full = Case::load(&fp.join("examples/full-size"), true, None)?;
        if let Some(j) = genuine(&mut t, "full", &full, &work, &cpv, &cache).await? {
            let inputs = agg_inputs(&j, &full);
            let p = claim_py(py, &work, "full", &full)?;
            expect_commit(
                &mut t,
                "full: the test guest commits the claimDigest of these files",
                &agg_test,
                &inputs,
                Rules::TEST_FULL_REPLY,
                &full,
                p,
            )
            .await?;
            expect_refusal(
                &mut t,
                "full: the production guest refuses e = T",
                &agg,
                &inputs,
                Rules::PRODUCTION,
                "e-not-below-t",
            )
            .await?;
        }
    }
    if py.is_none() {
        println!("NOTE claim.py cross-check skipped (no --pipeline)");
    }
    finish(&work, t)
}

/// Expect `prove`'s preflight to pass (`want_err` None) or to refuse with a message containing `want_err`.
async fn expect_preflight(t: &mut Tally, name: &str, args: Vec<String>, want_err: Option<&str>) {
    let r = crate::prove::preflight(&args).await;
    let pass = match (&r, want_err) {
        (Ok(_), None) => true,
        (Err(e), Some(w)) => e.contains(w),
        _ => false,
    };
    let got = match &r {
        Ok(p) => format!("passed, claimDigest {}", p.claim_digest),
        Err(e) => format!("refused: {e}"),
    };
    t.row(name, pass, serde_json::json!({"result": got, "expected_refusal": want_err}));
}

/// `prove`'s checks before any network request (finding: wrong ELF or key, stale inputs, the e = T test path).
async fn prove_preflight(t: &mut Tally, a: &[String], fp: &Path, work: &Path, agg: &[u8], agg_test: &[u8]) -> Res<()> {
    let (prod_key, test_key) = (crate::prove::local_vkey(agg).await?, crate::prove::local_vkey(agg_test).await?);
    let small_case = fp.join("examples/accepted-proof").display().to_string();
    let args = |run: &Path, elf: &str, key: &str, full: bool| -> Vec<String> {
        let mut v: Vec<String> = ["sekisho-wrap", "prove"].iter().map(|s| s.to_string()).collect();
        v.extend([run.display().to_string(), work.join("prove-out").display().to_string(), "--dry-run".into()]);
        for (k, val) in [
            ("--cpv-elf", need(a, "--cpv-elf").unwrap()),
            ("--agg-elf", need(a, elf).unwrap()),
            ("--case", small_case.clone()),
            ("--program-vkey", key.to_string()),
        ] {
            v.extend([k.to_string(), val]);
        }
        if full {
            v.push("--allow-full-reply".into());
        }
        v
    };
    let small = work.join("small");
    expect_preflight(
        t,
        "prove --dry-run: TEST ELF, its own key, --allow-full-reply: every check before the network passes",
        args(&small, "--agg-test-elf", &test_key, true),
        None,
    )
    .await;
    expect_preflight(
        t,
        "prove --dry-run: --allow-full-reply with the production ELF is refused (it refuses e = T)",
        args(&small, "--agg-elf", &prod_key, true),
        Some("must be the TEST build"),
    )
    .await;
    expect_preflight(
        t,
        "prove --dry-run: a program key other than the ELF's is refused",
        args(&small, "--agg-test-elf", &prod_key, true),
        Some("program key"),
    )
    .await;
    expect_preflight(
        t,
        "prove --dry-run: e = T without --allow-full-reply is refused",
        args(&small, "--agg-test-elf", &test_key, false),
        Some("Sekisho requires e < T"),
    )
    .await;
    let stale = work.join("t-prove-stale");
    for s in STAGES {
        for ext in ["input", "journal"] {
            if let Ok(b) = read(&small.join(format!("{s}.{ext}"))) {
                write(&stale.join(format!("{s}.{ext}")), &b)?;
            }
        }
    }
    let mut req = read(&stale.join("request.input"))?;
    let n = req.len();
    req[n - 1] ^= 1;
    write(&stale.join("request.input"), &req)?;
    expect_preflight(
        t,
        "prove --dry-run: a stage input that is not the --case input is refused",
        args(&stale, "--agg-test-elf", &test_key, true),
        Some("is not the input --case gives"),
    )
    .await;
    Ok(())
}

fn finish(work: &Path, t: Tally) -> Res<()> {
    let n = t.rows.len();
    write(&work.join("selftest.json"), &serde_json::to_vec_pretty(&t.rows).unwrap())?;
    println!("{} of {n} passed; details in {}", n - t.failed, work.join("selftest.json").display());
    if t.failed > 0 {
        std::process::exit(1);
    }
    Ok(())
}
