//! sekisho-wrap: drive the FlashProve stage guest and Sekisho's aggregation guest.
//!
//! Commands (wrapper/README.md has the details):
//!
//! ```text
//! sekisho-wrap digest   CASE [--allow-full-reply]                      the claim of a case, computed natively
//! sekisho-wrap inputs   CASE RUN [--allow-full-reply] [--token-file F] [--id HEX]
//! sekisho-wrap stages   RUN --cpv-elf ELF [--cache DIR]                  key, leaf, request, then parent (execute)
//! sekisho-wrap agg      RUN --agg-elf ELF                                aggregation (execute): cycles, claimDigest
//! sekisho-wrap execute  CASE RUN --cpv-elf ELF --agg-elf ELF [--allow-full-reply] [--cache DIR]
//! sekisho-wrap selftest --flashprove DIR --cpv-elf ELF --agg-elf ELF --agg-test-elf ELF --work DIR
//!                       [--pipeline DIR] [--full-size]
//! sekisho-wrap vk       ELF                                              program key (local setup, no network)
//! sekisho-wrap params                                                 network balance and prices (read only, no spend)
//! sekisho-wrap request-info ID...                                     cycles, PGU, base fee, times per request (read only)
//! sekisho-wrap prove    RUN OUT ... --program-vkey 0x.. [--allow-full-reply] [--dry-run]   refuses without approval
//! ```
//!
//! A CASE directory holds `config/` (policy.txt, KL.bin, layout.txt), `ivk/` (key.bin, leaf/<k>.bin),
//! the request (`request.req` or `example.req`), the FlashProve proof (`proof` or `example.proof`) and the
//! commitment ID (`id.txt` or `ID.txt`). The host writes the token file itself: four zero bytes. Only the
//! test path `--allow-full-reply` (e = T) takes the case's own `example.y`.
//!
//! Execute mode runs SP1's executor: no proof is made, nothing is sent anywhere. The prove path is in
//! `prove.rs`. Parts of the structure follow ethorhil/flashprove-sp1-ethereum `host/src/main.rs` at
//! 0cdfcc3d7ec8b16092b84fe3d5ace9816f75cc59 (Apache-2.0).

mod prove;
mod selftest;

use sekisho_wrap_core::check::{check, AggInput, Rules};
use sekisho_wrap_core::claim::{claim_digest, config_hash, hex, model_id_from_hex, request_hash, POLICY_EXACT_MATCH};
use sekisho_wrap_core::input::{pack, parent_input, request_shape, stage_argv, unpack, STAGES};
use sekisho_wrap_core::pins::CPV_ELF_SHA256;
use sha2::{Digest, Sha256};
use sp1_sdk::{Elf, HashableKey, LightProver, Prover, ProvingKey, SP1Stdin};
use std::path::{Path, PathBuf};
use std::time::Instant;
use std::{env, fs};

pub type Res<T> = Result<T, String>;

pub fn sha_hex(b: &[u8]) -> String {
    hex(&Sha256::digest(b))
}

pub fn read(p: &Path) -> Res<Vec<u8>> {
    fs::read(p).map_err(|e| format!("{}: {e}", p.display()))
}

pub fn write(p: &Path, b: &[u8]) -> Res<()> {
    if let Some(d) = p.parent() {
        fs::create_dir_all(d).map_err(|e| format!("{}: {e}", d.display()))?;
    }
    fs::write(p, b).map_err(|e| format!("{}: {e}", p.display()))
}

fn first_existing(dir: &Path, names: &[&str]) -> Res<PathBuf> {
    names
        .iter()
        .map(|n| dir.join(n))
        .find(|p| p.is_file())
        .ok_or_else(|| format!("{}: none of {names:?}", dir.display()))
}

/// The files of one FlashProve check, as the stages will open them.
#[derive(Clone, Debug)]
pub struct Case {
    pub policy_txt: Vec<u8>,
    pub kl_bin: Vec<u8>,
    pub layout_txt: Vec<u8>,
    pub key_bin: Vec<u8>,
    pub leaf: (u32, Vec<u8>),
    pub request: Vec<u8>,
    pub token: Vec<u8>,
    pub proof: Vec<u8>,
    pub id_hex: String,
    pub model_id: [u8; 32],
}

impl Case {
    /// Load a case. `token_override` is for negative controls only.
    pub fn load(dir: &Path, allow_full_reply: bool, token_override: Option<Vec<u8>>) -> Res<Case> {
        // An upstream example carries SHA256SUMS: check it first, as ethorhil's make_inputs.py does.
        if let Ok(sums) = fs::read_to_string(dir.join("SHA256SUMS")) {
            for l in sums.lines().filter(|l| !l.trim().is_empty()) {
                let (h, name) = l.split_once(char::is_whitespace).ok_or("bad SHA256SUMS line")?;
                let name = name.trim().trim_start_matches('*');
                if sha_hex(&read(&dir.join(name))?) != h {
                    return Err(format!("{}: {name} differs from SHA256SUMS", dir.display()));
                }
            }
        }
        let id_raw = fs::read_to_string(first_existing(dir, &["id.txt", "ID.txt"])?).map_err(|e| e.to_string())?;
        let model_id = model_id_from_hex(&id_raw)?;
        let proof = read(&first_existing(dir, &["proof", "example.proof"])?)?;
        if proof.len() < 12 || &proof[..4] != b"CPPF" {
            return Err("the proof file does not start with CPPF".into());
        }
        // The leaf index the proof names (ethorhil make_inputs.py: u32 at offset 8).
        let k = u32::from_le_bytes(proof[8..12].try_into().unwrap());
        let request = read(&first_existing(dir, &["request.req", "example.req"])?)?;
        let (t, _r, e) = request_shape(&request).ok_or("not a request file")?;
        let token = match token_override {
            Some(y) => y,
            None if e < t => vec![0; 4],
            None if e == t && allow_full_reply => read(&first_existing(dir, &["token.y", "example.y"])?)?,
            None => return Err(format!("e = {e}, T = {t}: Sekisho requires e < T (tests: --allow-full-reply)")),
        };
        let c = dir.join("config");
        Ok(Case {
            policy_txt: read(&c.join("policy.txt"))?,
            kl_bin: read(&c.join("KL.bin"))?,
            layout_txt: read(&c.join("layout.txt"))?,
            key_bin: read(&dir.join("ivk/key.bin"))?,
            leaf: (k, read(&dir.join(format!("ivk/leaf/{k}.bin")))?),
            request,
            token,
            proof,
            id_hex: hex(&model_id),
            model_id,
        })
    }

    /// Files in ethorhil's packing order, so stage inputs and journals match theirs byte for byte.
    pub fn named_files(&self) -> Vec<(String, Vec<u8>)> {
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

    pub fn expected(&self) -> serde_json::Value {
        let rh = request_hash(&self.request);
        let ch = config_hash(&self.policy_txt, &self.kl_bin, &self.layout_txt);
        let (t, r, e) = request_shape(&self.request).unwrap();
        serde_json::json!({
            "model_id": format!("0x{}", hex(&self.model_id)),
            "config_hash": format!("0x{}", hex(&ch)),
            "request_hash": format!("0x{}", hex(&rh)),
            "policy": POLICY_EXACT_MATCH,
            "claim_digest": format!("0x{}", hex(&claim_digest(&self.model_id, &ch, &rh, POLICY_EXACT_MATCH))),
            "T": t, "r": r, "e": e, "leaf": self.leaf.0,
            "token_file_hex": hex(&self.token),
        })
    }
}

/// Write the three stage inputs and case.json into RUN. Stale journals are removed.
pub fn write_inputs(case: &Case, run: &Path) -> Res<()> {
    let files = case.named_files();
    for s in &STAGES[..3] {
        write(&run.join(format!("{s}.input")), &pack(&stage_argv(s, &case.id_hex), &files)?)?;
    }
    for s in STAGES {
        let _ = fs::remove_file(run.join(format!("{s}.journal")));
    }
    let _ = fs::remove_file(run.join("parent.input"));
    let mut meta = case.expected();
    meta["id"] = case.id_hex.clone().into();
    meta["files"] = files
        .iter()
        .map(|(n, b)| serde_json::json!({"name": n, "size": b.len(), "sha256": sha_hex(b)}))
        .collect::<Vec<_>>()
        .into();
    meta["note"] = "expected values computed natively by sekisho-wrap-core; the guest must commit claim_digest".into();
    write(&run.join("case.json"), &serde_json::to_vec_pretty(&meta).unwrap())
}

/// One SP1 execution.
#[derive(Clone, Debug)]
pub struct Exec {
    pub exit_code: u64,
    pub cycles: u64,
    /// SP1's prover gas (PGU) estimate, normalized (`ExecutionReport::gas`). None when not computed.
    pub gas: Option<u64>,
    pub public: Vec<u8>,
    pub seconds: f64,
    pub stdout_tail: String,
    pub stderr_tail: String,
    pub cached: bool,
}

impl Exec {
    pub fn accepted(&self) -> bool {
        self.exit_code == 0 && !self.public.is_empty()
    }

    /// The guest's last output line, leaving out SP1's cycle-tracker lines.
    pub fn last_line(&self) -> String {
        let last = |s: &str| {
            s.lines().rev().find(|l| !l.trim().is_empty() && !l.starts_with("cycle-tracker")).map(String::from)
        };
        last(&self.stdout_tail).or_else(|| last(&self.stderr_tail)).unwrap_or_default()
    }

    pub fn json(&self) -> serde_json::Value {
        serde_json::json!({
            "exit_code": self.exit_code, "cycles": self.cycles, "gas": self.gas, "public_bytes": self.public.len(),
            "public_sha256": sha_hex(&self.public), "seconds": self.seconds, "cached": self.cached,
            "last_line": self.last_line(), "stderr_tail": self.stderr_tail,
        })
    }
}

/// Run an ELF in SP1's executor. With `cache`, a run with the same ELF and input is read back instead
/// (execution is deterministic). Verification of deferred proofs is not part of execute mode.
pub async fn execute(elf: &[u8], inputs: &[Vec<u8>], cache: Option<&Path>) -> Res<Exec> {
    let mut h = Sha256::new();
    h.update(Sha256::digest(elf));
    for i in inputs {
        h.update((i.len() as u64).to_le_bytes());
        h.update(i);
    }
    let key = hex(&h.finalize());
    if let Some(c) = cache {
        if let (Ok(meta), Ok(public)) =
            (fs::read(c.join(format!("{key}.json"))), fs::read(c.join(format!("{key}.public"))))
        {
            let m: serde_json::Value = serde_json::from_slice(&meta).map_err(|e| e.to_string())?;
            return Ok(Exec {
                exit_code: m["exit_code"].as_u64().unwrap_or(u64::MAX),
                cycles: m["cycles"].as_u64().unwrap_or(0),
                gas: m["gas"].as_u64(),
                public,
                seconds: m["seconds"].as_f64().unwrap_or(0.0),
                stdout_tail: m["stdout_tail"].as_str().unwrap_or("").into(),
                stderr_tail: m["stderr_tail"].as_str().unwrap_or("").into(),
                cached: true,
            });
        }
    }
    let mut stdin = SP1Stdin::new();
    for i in inputs {
        stdin.write_vec(i.clone());
    }
    let (otx, orx) = tokio::sync::watch::channel(String::new());
    let (etx, erx) = tokio::sync::watch::channel(String::new());
    let client = LightProver::new().await;
    let t = Instant::now();
    let r = client.execute(Elf::from(elf.to_vec()), stdin).stdout(otx).stderr(etx).await;
    let seconds = t.elapsed().as_secs_f64();
    let (public, exit_code, cycles, gas) = match r {
        Ok((pv, rep)) => (pv.as_slice().to_vec(), rep.exit_code, rep.total_instruction_count(), rep.gas()),
        Err(e) => (
            Vec::new(),
            u64::MAX,
            {
                eprintln!("executor error: {e:?}");
                0
            },
            None,
        ),
    };
    let out = Exec {
        exit_code,
        cycles,
        gas,
        public,
        seconds,
        stdout_tail: orx.borrow().clone(),
        stderr_tail: erx.borrow().clone(),
        cached: false,
    };
    if let Some(c) = cache {
        let mut m = out.json();
        m["stdout_tail"] = out.stdout_tail.clone().into();
        write(&c.join(format!("{key}.public")), &out.public)?;
        write(&c.join(format!("{key}.json")), &serde_json::to_vec_pretty(&m).unwrap())?;
    }
    Ok(out)
}

/// Read and pin-check the stage ELF.
pub fn load_cpv(p: &Path) -> Res<Vec<u8>> {
    let elf = read(p)?;
    if sha_hex(&elf) != CPV_ELF_SHA256 {
        return Err(format!("{}: sha256 {} is not the pinned cpv.elf {CPV_ELF_SHA256}", p.display(), sha_hex(&elf)));
    }
    Ok(elf)
}

/// Run the given stages in order; stop at the first that commits nothing. Writes <stage>.journal and
/// <stage>.exec.json. Builds parent.input once the three stages have journals. Returns the runs made.
pub async fn run_stages(run: &Path, cpv: &[u8], only: &[&str], cache: Option<&Path>) -> Res<Vec<(String, Exec)>> {
    let mut done = Vec::new();
    for s in only {
        if *s == "parent" {
            let req_input = read(&run.join("request.input"))?;
            let entries = unpack(&req_input)?;
            let id = String::from_utf8_lossy(&entries[0].1).split('\0').nth(8).unwrap_or("").to_string();
            let j: Vec<Vec<u8>> =
                STAGES[..3].iter().map(|x| read(&run.join(format!("{x}.journal")))).collect::<Res<_>>()?;
            write(&run.join("parent.input"), &parent_input(&entries[1..], &id, [&j[0], &j[1], &j[2]])?)?;
        }
        let input = read(&run.join(format!("{s}.input")))?;
        let x = execute(cpv, &[input], cache).await?;
        println!(
            "  {s:8} exit={} cycles={} public_bytes={} {:.1} s{}  last: {}",
            x.exit_code,
            x.cycles,
            x.public.len(),
            x.seconds,
            if x.cached { " (cached)" } else { "" },
            x.last_line()
        );
        write(&run.join(format!("{s}.exec.json")), &serde_json::to_vec_pretty(&x.json()).unwrap())?;
        let ok = x.accepted();
        if ok {
            write(&run.join(format!("{s}.journal")), &x.public)?;
        }
        done.push((s.to_string(), x));
        if !ok {
            println!("  stage {s} committed nothing: no parent run, no aggregation, no claim");
            break;
        }
    }
    Ok(done)
}

/// The aggregation guest's input, from RUN's journals and the case's files.
pub fn agg_inputs(journals: &[Vec<u8>; 4], case: &Case) -> Vec<Vec<u8>> {
    let mut v: Vec<Vec<u8>> = journals.to_vec();
    v.extend([
        case.request.clone(),
        case.policy_txt.clone(),
        case.kl_bin.clone(),
        case.layout_txt.clone(),
        case.model_id.to_vec(),
    ]);
    v
}

pub fn read_journals(run: &Path) -> Res<[Vec<u8>; 4]> {
    let j: Vec<Vec<u8>> = STAGES.iter().map(|s| read(&run.join(format!("{s}.journal")))).collect::<Res<_>>()?;
    Ok(j.try_into().unwrap())
}

/// Run the aggregation in execute mode and report. Also runs the same checks natively and requires the
/// two to agree.
pub async fn run_agg(agg_elf: &[u8], inputs: &[Vec<u8>], rules: Rules) -> Res<(Exec, Result<[u8; 32], String>)> {
    let x = execute(agg_elf, inputs, None).await?;
    let mid: [u8; 32] = inputs[8].as_slice().try_into().map_err(|_| "modelId is not 32 bytes")?;
    let native = check(
        &AggInput {
            journals: [&inputs[0], &inputs[1], &inputs[2], &inputs[3]],
            request: &inputs[4],
            policy_txt: &inputs[5],
            kl_bin: &inputs[6],
            layout_txt: &inputs[7],
            model_id: mid,
        },
        rules,
    )
    .map(|a| a.claim_digest)
    .map_err(|r| r.to_string());
    match (&native, x.accepted()) {
        (Ok(d), true) if x.public == d.to_vec() => {}
        (Err(_), false) => {}
        _ => return Err(format!("guest and native checks disagree: guest exit {}, native {native:?}", x.exit_code)),
    }
    Ok((x, native))
}

pub(crate) fn arg(a: &[String], name: &str) -> Option<String> {
    a.iter().position(|x| x == name).and_then(|i| a.get(i + 1).cloned())
}

pub(crate) fn need(a: &[String], name: &str) -> Res<String> {
    arg(a, name).ok_or_else(|| format!("missing {name}"))
}

pub(crate) fn flag(a: &[String], name: &str) -> bool {
    a.iter().any(|x| x == name)
}

pub(crate) fn rules(allow_full_reply: bool) -> Rules {
    if allow_full_reply {
        Rules::TEST_FULL_REPLY
    } else {
        Rules::PRODUCTION
    }
}

async fn cmd_execute(a: &[String]) -> Res<()> {
    let (case_dir, run) = (PathBuf::from(&a[2]), PathBuf::from(&a[3]));
    let full = flag(a, "--allow-full-reply");
    let case = Case::load(&case_dir, full, None)?;
    write_inputs(&case, &run)?;
    let cpv = load_cpv(Path::new(&need(a, "--cpv-elf")?))?;
    let cache = arg(a, "--cache").map(PathBuf::from);
    let runs = run_stages(&run, &cpv, &STAGES, cache.as_deref()).await?;
    let total: u64 = runs.iter().map(|r| r.1.cycles).sum();
    println!("  stages total {total} cycles");
    if runs.len() < 4 || !runs[3].1.accepted() {
        println!("REFUSED: a stage committed nothing");
        std::process::exit(1);
    }
    let agg = read(Path::new(&need(a, "--agg-elf")?))?;
    let (x, native) = run_agg(&agg, &agg_inputs(&read_journals(&run)?, &case), rules(full)).await?;
    report_agg(&run, &x, &native, &case)
}

fn report_agg(run: &Path, x: &Exec, native: &Result<[u8; 32], String>, case: &Case) -> Res<()> {
    let mut j = x.json();
    j["expected"] = case.expected();
    write(&run.join("agg.exec.json"), &serde_json::to_vec_pretty(&j).unwrap())?;
    println!("  agg      exit={} cycles={} {:.2} s", x.exit_code, x.cycles, x.seconds);
    match native {
        Ok(d) => {
            println!("COMMITTED claimDigest 0x{}", hex(d));
            println!("  expected claimDigest {}", case.expected()["claim_digest"].as_str().unwrap());
            Ok(())
        }
        Err(r) => {
            println!("REFUSED: {r}");
            std::process::exit(1)
        }
    }
}

async fn cmd_vk(path: &str) -> Res<()> {
    let elf = read(Path::new(path))?;
    let client = LightProver::new().await;
    let pk = client.setup(Elf::from(elf.clone())).await.map_err(|e| format!("setup: {e:?}"))?;
    let vk = pk.verifying_key();
    println!(
        "{}",
        serde_json::json!({"elf_sha256": sha_hex(&elf), "vk_bytes32": vk.bytes32(), "vk_hash_u32": vk.hash_u32()})
    );
    Ok(())
}

async fn main_inner(a: Vec<String>) -> Res<()> {
    match a.get(1).map(String::as_str) {
        Some("digest") if a.len() >= 3 => {
            let case = Case::load(Path::new(&a[2]), flag(&a, "--allow-full-reply"), None)?;
            println!("{}", serde_json::to_string_pretty(&case.expected()).unwrap());
            Ok(())
        }
        Some("inputs") if a.len() >= 4 => {
            let tok = arg(&a, "--token-file").map(|p| read(Path::new(&p))).transpose()?;
            let mut case = Case::load(Path::new(&a[2]), flag(&a, "--allow-full-reply"), tok)?;
            if let Some(id) = arg(&a, "--id") {
                case.model_id = model_id_from_hex(&id)?;
                case.id_hex = hex(&case.model_id);
            }
            write_inputs(&case, Path::new(&a[3]))?;
            println!("{}", serde_json::to_string_pretty(&case.expected()).unwrap());
            Ok(())
        }
        Some("stages") if a.len() >= 3 => {
            let cpv = load_cpv(Path::new(&need(&a, "--cpv-elf")?))?;
            let cache = arg(&a, "--cache").map(PathBuf::from);
            run_stages(Path::new(&a[2]), &cpv, &STAGES, cache.as_deref()).await.map(|_| ())
        }
        Some("agg") if a.len() >= 3 => {
            let run = PathBuf::from(&a[2]);
            let case_dir = PathBuf::from(need(&a, "--case")?);
            let full = flag(&a, "--allow-full-reply");
            let case = Case::load(&case_dir, full, None)?;
            let agg = read(Path::new(&need(&a, "--agg-elf")?))?;
            let (x, native) = run_agg(&agg, &agg_inputs(&read_journals(&run)?, &case), rules(full)).await?;
            report_agg(&run, &x, &native, &case)
        }
        Some("execute") if a.len() >= 4 => cmd_execute(&a).await,
        Some("selftest") => selftest::run(&a).await,
        Some("vk") if a.len() == 3 => cmd_vk(&a[2]).await,
        Some("prove") => prove::run(&a).await,
        Some("params") => prove::params().await,
        Some("request-info") if a.len() >= 3 => prove::request_info(&a[2..]).await,
        _ => Err("usage: see the top of wrapper/host/src/main.rs, or wrapper/README.md".into()),
    }
}

#[tokio::main]
async fn main() {
    let a: Vec<String> = env::args().collect();
    if let Err(e) = main_inner(a).await {
        eprintln!("error: {e}");
        std::process::exit(2);
    }
}
