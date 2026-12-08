//! `sekisho-wrap prove`: proves on the Succinct prover network (used for the Sepolia D1 and D2 wraps, 8 December
//! 2026, docs/spikes/S1-results.md). It spends money, so it refuses
//! unless all of these hold:
//!
//! - the flag `--network` (local CPU proving of the stages is out of scope: SP1's CPU prover ran out of
//!   memory on a 6 B-cycle program on a 30 GB machine, per ethorhil's README);
//! - the flag `--owner-approved-spend` (AGENTS.md: spending needs the owner's explicit approval, with an
//!   estimate, before the run);
//! - the environment variable `SEKISHO_ALLOW_PROVER_SPEND=yes`;
//! - `NETWORK_PRIVATE_KEY` in the environment (read by the SP1 SDK, never written anywhere).
//!
//! ```text
//! sekisho-wrap prove RUN OUTDIR --network --owner-approved-spend --cpv-elf ELF --agg-elf ELF --case CASE
//!     --program-vkey 0x... [--allow-full-reply] --stage-gas-limit N --agg-gas-limit N --max-price-per-pgu WEI
//! sekisho-wrap prove RUN OUTDIR --dry-run --cpv-elf ELF --agg-elf ELF --case CASE --program-vkey 0x...
//!     [--allow-full-reply]
//! ```
//!
//! Before the first network request, `preflight` checks, locally and without spending:
//!
//! - the aggregation ELF's program key (local setup) equals `--program-vkey`, the key the gate's
//!   `ZkVmVerifier` pins. A macOS build, or the TEST build, has another key, and its proof would be refused;
//! - `RUN/<stage>.input` are exactly the inputs `--case` gives (no stale inputs from `inputs --token-file`,
//!   `--id` or another case);
//! - RUN holds execute-mode journals of those inputs (`sekisho-wrap execute CASE RUN` first), and the
//!   aggregation ELF, run in execute mode on them, commits the case's claim digest. So `--allow-full-reply`
//!   (e = T, the upstream examples) passes only with an ELF that accepts e = T: the TEST build. The
//!   production ELF refuses e = T, so `prove` refuses before any spend.
//!
//! `--dry-run` runs exactly these checks and stops: no network client, no approval needed.
//!
//! It proves the key, leaf and request stages (compressed), the parent on their journals (compressed),
//! then the aggregation with the four proofs as deferred proofs (Groth16). The variable fee cap of each
//! request is gas limit x max price; the network's base fee comes on top. Request handling follows
//! ethorhil/flashprove-sp1-ethereum `host/src/main.rs` (`prove_stdin`, `agg_stdin`) at
//! 0cdfcc3d7ec8b16092b84fe3d5ace9816f75cc59 (Apache-2.0).

use crate::{agg_inputs, flag, load_cpv, need, read, read_journals, rules, run_agg, sha_hex, write, Case, Res};
use sekisho_wrap_core::claim::hex;
use sekisho_wrap_core::input::{pack, parent_input, stage_argv, unpack, STAGES};
use sekisho_wrap_core::journal::{FileEntry, Journal};
use sha2::{Digest, Sha256};
use sp1_sdk::network::FulfillmentStrategy;
use sp1_sdk::{
    Elf, HashableKey, LightProver, ProveRequest, Prover, ProverClient, ProvingKey, SP1Proof, SP1ProofMode,
    SP1ProofWithPublicValues, SP1Stdin, SP1VerifyingKey,
};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const SPEND_ENV: &str = "SEKISHO_ALLOW_PROVER_SPEND";

/// `sekisho-wrap request-info ID...`: read only, spends nothing. Cycles, gas limit and gas used (PGU), base fee,
/// max price per PGU and times of each request. The network left deduction and refund empty on every request of
/// 8 December 2026, so the total cost comes from the balance difference (`params`).
pub async fn request_info(ids: &[String]) -> Res<()> {
    if std::env::var("NETWORK_PRIVATE_KEY").is_err() {
        return Err("NETWORK_PRIVATE_KEY is not set".into());
    }
    let client = ProverClient::builder().network().build().await;
    for id in ids {
        let b: sp1_sdk::network::B256 = id.parse().map_err(|_| format!("not a request id: {id}"))?;
        let r = client.get_proof_request(b).await.map_err(|e| format!("details: {e}"))?;
        let Some(r) = r else {
            println!("{}", serde_json::json!({"request_id": id, "found": false}));
            continue;
        };
        println!(
            "{}",
            serde_json::json!({"request_id": id, "fulfillment_status": r.fulfillment_status,
                "created_at": r.created_at, "fulfilled_at": r.fulfilled_at, "cycles": r.cycles,
                "gas_limit": r.gas_limit, "gas_used": r.gas_used, "deduction_amount": r.deduction_amount,
                "refund_amount": r.refund_amount, "base_fee": r.base_fee, "max_price_per_pgu": r.max_price_per_pgu})
        );
    }
    Ok(())
}

/// `sekisho-wrap params`: read only, spends nothing. The requester's network balance and the current
/// auction parameters for compressed and Groth16 requests, in PROVE wei. Needs `NETWORK_PRIVATE_KEY`
/// (the SDK signs the read with it). Follows ethorhil's `fpe-host params`.
pub async fn params() -> Res<()> {
    if std::env::var("NETWORK_PRIVATE_KEY").is_err() {
        return Err("NETWORK_PRIVATE_KEY is not set".into());
    }
    let client = ProverClient::builder().network().build().await;
    let bal = client.get_balance().await.map_err(|e| format!("balance: {e}"))?;
    let mut out = serde_json::json!({"balance_wei": bal.to_string()});
    for (name, mode) in [("compressed", SP1ProofMode::Compressed), ("groth16", SP1ProofMode::Groth16)] {
        let p = client.get_proof_request_params(mode).await.map_err(|e| format!("params: {e}"))?;
        let sp1_sdk::network::proto::GetProofRequestParamsResponse::Auction(p) = p else {
            return Err("not an auction network".into());
        };
        out[name] = serde_json::json!({"max_price_per_pgu": p.max_price_per_pgu, "base_fee": p.base_fee,
            "network_floor_price_per_pgu": p.network_floor_price_per_pgu});
    }
    println!("{}", serde_json::to_string_pretty(&out).unwrap());
    Ok(())
}

/// The refusal rules, separate so they can be tested without a network.
pub fn gate(a: &[String], env_value: Option<&str>, key_present: bool) -> Res<()> {
    if flag(a, "--local") || flag(a, "--cpu") || flag(a, "--cuda") {
        return Err("local proving of the stages is out of scope for this host; use --network".into());
    }
    if !flag(a, "--network") {
        return Err("prove needs --network (the only proving backend this host offers)".into());
    }
    if !flag(a, "--owner-approved-spend") {
        return Err("prove spends PROVE on the Succinct network: pass --owner-approved-spend only after the \
                    owner approved this spend with an estimate (AGENTS.md)"
            .into());
    }
    if env_value != Some("yes") {
        return Err(format!("prove refuses unless {SPEND_ENV}=yes is set in the environment"));
    }
    if !key_present {
        return Err("NETWORK_PRIVATE_KEY is not set".into());
    }
    Ok(())
}

/// What `prove` will send, once every local check has passed.
pub struct Plan {
    pub run: PathBuf,
    pub out: PathBuf,
    pub cpv: Vec<u8>,
    pub agg: Vec<u8>,
    pub case: Case,
    pub allow_full_reply: bool,
    pub program_vkey: String,
    pub claim_digest: String,
}

/// `--program-vkey` as `0x` and 64 lower-case hex digits.
pub fn parse_vkey(s: &str) -> Res<String> {
    let h = s.strip_prefix("0x").unwrap_or(s).to_ascii_lowercase();
    if h.len() != 64 || !h.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("--program-vkey {s:?} is not 32 bytes of hex"));
    }
    Ok(format!("0x{h}"))
}

/// The ELF's key must be the key the gate pins.
pub fn check_program_key(elf_key: &str, pinned: &str) -> Res<()> {
    if !elf_key.eq_ignore_ascii_case(pinned) {
        return Err(format!(
            "the aggregation ELF's program key is {elf_key}, but --program-vkey (the key ZkVmVerifier pins) is \
             {pinned}: its proof would be refused on chain (a macOS or TEST build?)"
        ));
    }
    Ok(())
}

/// RUN's stage inputs must be exactly the ones `case` gives.
pub fn check_stage_inputs(run: &Path, case: &Case) -> Res<()> {
    let files = case.named_files();
    for s in &STAGES[..3] {
        let want = pack(&stage_argv(s, &case.id_hex), &files)?;
        let p = run.join(format!("{s}.input"));
        if read(&p)? != want {
            return Err(format!(
                "{} is not the input --case gives (stale, or from `inputs --token-file/--id`); run \
                 `sekisho-wrap execute CASE RUN` again",
                p.display()
            ));
        }
    }
    Ok(())
}

/// Each stage journal must name exactly the case's files (name, size, SHA-256).
pub fn check_journal_files(journals: &[Vec<u8>; 4], case: &Case) -> Res<()> {
    let mut want: Vec<FileEntry> = case
        .named_files()
        .into_iter()
        .map(|(n, b)| FileEntry { name: n.into_bytes(), size: b.len() as u64, sha256: Sha256::digest(&b).into() })
        .collect();
    want.sort();
    for (i, j) in journals[..3].iter().enumerate() {
        let j = Journal::parse(j).map_err(|r| r.to_string())?;
        let mut got: Vec<FileEntry> = j.files.into_iter().filter(|f| f.name != b"@argv").collect();
        got.sort();
        if got != want {
            return Err(format!("RUN/{}.journal is not a run on the --case files; run `execute` again", STAGES[i]));
        }
    }
    Ok(())
}

/// The program key of an ELF, from local setup (no network).
pub async fn local_vkey(elf: &[u8]) -> Res<String> {
    let pk = LightProver::new().await.setup(Elf::from(elf.to_vec())).await.map_err(|e| format!("setup: {e:?}"))?;
    Ok(pk.verifying_key().bytes32())
}

/// Every check `prove` makes before the network. No spend, no network.
pub async fn preflight(a: &[String]) -> Res<Plan> {
    if a.len() < 4 || a[2].starts_with("--") || a[3].starts_with("--") {
        return Err("usage: sekisho-wrap prove RUN OUTDIR (--dry-run | --network --owner-approved-spend) ...".into());
    }
    let (run, out) = (PathBuf::from(&a[2]), PathBuf::from(&a[3]));
    let cpv = load_cpv(Path::new(&need(a, "--cpv-elf")?))?;
    let agg = read(Path::new(&need(a, "--agg-elf")?))?;
    let full = flag(a, "--allow-full-reply");
    let case = Case::load(Path::new(&need(a, "--case")?), full, None)?;
    let program_vkey = parse_vkey(&need(a, "--program-vkey")?)?;
    check_program_key(&local_vkey(&agg).await?, &program_vkey)?;
    check_stage_inputs(&run, &case)?;
    let journals = read_journals(&run)
        .map_err(|e| format!("{e}: RUN needs the execute-mode journals; run `sekisho-wrap execute CASE RUN` first"))?;
    check_journal_files(&journals, &case)?;
    let want = case.expected()["claim_digest"].as_str().unwrap().to_string();
    let committed = match run_agg(&agg, &agg_inputs(&journals, &case), rules(full)).await {
        Ok((x, Ok(_))) if x.accepted() => format!("0x{}", hex(&x.public)),
        Ok((x, _)) => return Err(format!("the aggregation ELF refuses this call in execute mode: {}", x.last_line())),
        Err(e) if full => {
            return Err(format!(
                "{e}. With --allow-full-reply (e = T) the aggregation ELF must be the TEST build; the production \
                 ELF refuses e = T"
            ))
        }
        Err(e) => return Err(e),
    };
    if committed != want {
        return Err(format!("the aggregation commits {committed} in execute mode, the case's claim is {want}"));
    }
    Ok(Plan { run, out, cpv, agg, case, allow_full_reply: full, program_vkey, claim_digest: want })
}

pub async fn run(a: &[String]) -> Res<()> {
    let dry = flag(a, "--dry-run");
    if !dry {
        gate(a, std::env::var(SPEND_ENV).ok().as_deref(), std::env::var("NETWORK_PRIVATE_KEY").is_ok())?;
    }
    let plan = preflight(a).await?;
    println!("preflight passed: program key {}, claimDigest {}", plan.program_vkey, plan.claim_digest);
    if dry {
        println!("DRY RUN: nothing was sent");
        return Ok(());
    }
    let Plan { run, out, cpv, agg, case, allow_full_reply, program_vkey, claim_digest } = plan;
    let stage_gas: u64 = need(a, "--stage-gas-limit")?.parse().map_err(|_| "--stage-gas-limit")?;
    let agg_gas: u64 = need(a, "--agg-gas-limit")?.parse().map_err(|_| "--agg-gas-limit")?;
    let price: u64 = need(a, "--max-price-per-pgu")?.parse().map_err(|_| "--max-price-per-pgu")?;
    let note = serde_json::json!({"allow_full_reply": allow_full_reply, "program_vkey": program_vkey,
        "expected_claim_digest": claim_digest, "agg_elf_sha256": sha_hex(&agg)});

    let client = ProverClient::builder().network().build().await;
    let mut proofs: Vec<(SP1ProofWithPublicValues, SP1VerifyingKey)> = Vec::new();
    for s in STAGES {
        let input = if s == "parent" {
            let req_input = read(&run.join("request.input"))?;
            let entries = unpack(&req_input)?;
            let j: Vec<Vec<u8>> = proofs.iter().map(|p| p.0.public_values.to_vec()).collect();
            let pi = parent_input(&entries[1..], &case.id_hex, [&j[0], &j[1], &j[2]])?;
            write(&run.join("parent.input"), &pi)?;
            pi
        } else {
            read(&run.join(format!("{s}.input")))?
        };
        let mut stdin = SP1Stdin::new();
        stdin.write_vec(input);
        let dir = out.join(s);
        let mode = SP1ProofMode::Compressed;
        let p = prove_one(&client, &cpv, stdin, &dir, mode, stage_gas, price, None, &note).await?;
        // Fresh or reused, a stage proof must commit the journal the execute run committed on the case's files
        // (preflight checked those), or the parent and aggregation requests would be paid for nothing.
        check_stage_public(s, p.0.public_values.as_slice(), &read(&run.join(format!("{s}.journal")))?)?;
        proofs.push(p);
    }
    let journals: [Vec<u8>; 4] =
        proofs.iter().map(|p| p.0.public_values.to_vec()).collect::<Vec<_>>().try_into().unwrap();
    let mut stdin = SP1Stdin::new();
    for v in agg_inputs(&journals, &case) {
        stdin.write_vec(v);
    }
    for (p, vk) in proofs {
        let SP1Proof::Compressed(c) = p.proof else { return Err("a stage proof is not compressed".into()) };
        stdin.write_proof(*c, vk.vk);
    }
    let mode = SP1ProofMode::Groth16;
    let (p, _) =
        prove_one(&client, &agg, stdin, &out.join("agg"), mode, agg_gas, price, Some(&program_vkey), &note).await?;
    let public = format!("0x{}", hex(p.public_values.as_slice()));
    let bytes = p.bytes();
    if public != claim_digest {
        return Err(format!("the aggregation proof commits {public}, the case's claim is {claim_digest}"));
    }
    // One record for the contract fixture (wrapper/scripts/gen_wrapped_fixture.py) and the release manifest.
    let rec = serde_json::json!({
        "what": "SP1 Groth16 proof of sekisho-agg.elf over the four cpv.elf stage proofs of one FlashProve call",
        "program_vkey": program_vkey, "claim_digest": claim_digest, "public_values": public,
        "proof": format!("0x{}", hex(&bytes)), "proof_bytes": bytes.len(), "agg_elf_sha256": sha_hex(&agg),
        "cpv_elf_sha256": sha_hex(&cpv), "request_sha256": sha_hex(&case.request),
        "stages": STAGES, "receipts_dir": out.display().to_string(),
    });
    write(&out.join("wrapped.json"), &serde_json::to_vec_pretty(&rec).unwrap())?;
    println!("claimDigest {public}");
    println!("groth16 proof 0x{}", hex(&bytes));
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn prove_one(
    client: &sp1_sdk::NetworkProver,
    elf: &[u8],
    stdin: SP1Stdin,
    dir: &Path,
    mode: SP1ProofMode,
    gas_limit: u64,
    max_price: u64,
    want_vk: Option<&str>,
    note: &serde_json::Value,
) -> Res<(SP1ProofWithPublicValues, SP1VerifyingKey)> {
    let pk = client.setup(Elf::from(elf.to_vec())).await.map_err(|e| format!("setup: {e:?}"))?;
    let vk = pk.verifying_key().clone();
    if let Some(w) = want_vk {
        check_program_key(&vk.bytes32(), w)?;
    }
    if dir.join("receipt.json").exists() && dir.join("proof.bin").exists() {
        return resume_one(client, elf, dir, mode, vk, note);
    }
    if dir.join("request.json").exists() {
        return Err(format!("{} already has a request and no proof; use a new directory", dir.display()));
    }
    let req = client
        .prove(&pk, stdin)
        .mode(mode)
        .strategy(FulfillmentStrategy::Auction)
        .gas_limit(gas_limit)
        .max_price_per_pgu(max_price)
        .skip_simulation(true)
        .timeout(Duration::from_secs(4 * 3600));
    let id = req.request().await.map_err(|e| format!("request: {e:?}"))?;
    let ceiling = (gas_limit as u128) * (max_price as u128);
    let mut rec = serde_json::json!({
        "request_id": format!("{id:?}"), "mode": format!("{mode:?}"), "elf_sha256": sha_hex(elf),
        "vk_bytes32": vk.bytes32(), "gas_limit": gas_limit, "max_price_per_pgu_wei": max_price,
        "variable_fee_ceiling_wei": ceiling.to_string(), "base_fee_included": false, "run": note });
    write(&dir.join("request.json"), &serde_json::to_vec_pretty(&rec).unwrap())?;
    let t = Instant::now();
    let proof =
        client.wait_proof(id, Some(Duration::from_secs(4 * 3600)), None).await.map_err(|e| format!("wait: {e:?}"))?;
    rec["wait_seconds"] = t.elapsed().as_secs_f64().into();
    client.verify(&proof, &vk, None).map_err(|e| format!("local verification of the returned proof failed: {e:?}"))?;
    proof.save(dir.join("proof.bin")).map_err(|e| format!("save: {e:?}"))?;
    write(&dir.join("vk.json"), &serde_json::to_vec(&vk).unwrap())?;
    rec["public_sha256"] = sha_hex(proof.public_values.as_slice()).into();
    write(&dir.join("receipt.json"), &serde_json::to_vec_pretty(&rec).unwrap())?;
    Ok((proof, vk))
}

/// Reuse a proof an earlier run of `prove` already paid for and saved: same ELF, mode and key, made for the
/// same run (case, expected claim, aggregation ELF, flags), the public values its receipt records, and it must
/// verify locally again. `run` then checks a stage proof's public values against RUN's journal. The aggregation
/// guest would refuse a stale proof anyway (A1 to A12); these checks stop the spend on one before it starts.
fn resume_one(
    client: &sp1_sdk::NetworkProver,
    elf: &[u8],
    dir: &Path,
    mode: SP1ProofMode,
    vk: SP1VerifyingKey,
    note: &serde_json::Value,
) -> Res<(SP1ProofWithPublicValues, SP1VerifyingKey)> {
    let rec: serde_json::Value =
        serde_json::from_slice(&read(&dir.join("receipt.json"))?).map_err(|e| format!("receipt: {e}"))?;
    check_receipt(&rec, &sha_hex(elf), &format!("{mode:?}"), &vk.bytes32(), note)
        .map_err(|e| format!("{}: {e}; use a new OUTDIR", dir.display()))?;
    let proof = SP1ProofWithPublicValues::load(dir.join("proof.bin")).map_err(|e| format!("load: {e:?}"))?;
    if rec["public_sha256"] != sha_hex(proof.public_values.as_slice()) {
        return Err(format!("{}: the saved proof's public values differ from its receipt", dir.display()));
    }
    client.verify(&proof, &vk, None).map_err(|e| format!("local verification of the saved proof failed: {e:?}"))?;
    println!("reusing the proof in {} (request {})", dir.display(), rec["request_id"]);
    Ok((proof, vk))
}

/// A saved receipt may be reused only for the same ELF, mode, key and run note.
fn check_receipt(rec: &serde_json::Value, elf_sha: &str, mode: &str, vk: &str, note: &serde_json::Value) -> Res<()> {
    if rec["elf_sha256"] != elf_sha || rec["mode"] != mode || rec["vk_bytes32"] != vk {
        return Err("the saved proof is for another ELF, mode or key".into());
    }
    if &rec["run"] != note {
        return Err("the saved proof belongs to another run (case, claim, aggregation ELF or flags)".into());
    }
    Ok(())
}

/// A stage proof must commit exactly the journal of RUN's execute-mode run.
fn check_stage_public(stage: &str, public: &[u8], journal: &[u8]) -> Res<()> {
    if public != journal {
        return Err(format!(
            "the {stage} proof commits other public values than RUN/{stage}.journal: OUTDIR holds a proof of another run; use a new OUTDIR"
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        check_journal_files, check_program_key, check_receipt, check_stage_inputs, check_stage_public, gate, parse_vkey,
    };
    use crate::{write_inputs, Case};
    use sekisho_wrap_core::input::STAGES;
    use sekisho_wrap_core::journal::{FileEntry, Journal};
    use sekisho_wrap_core::pins::FP_BUILD;

    fn a(x: &[&str]) -> Vec<String> {
        x.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn reuse_refuses_a_receipt_of_another_run_or_build() {
        let note = serde_json::json!({"expected_claim_digest": "0x01", "allow_full_reply": false});
        let rec = serde_json::json!({"elf_sha256": "aa", "mode": "Compressed", "vk_bytes32": "0x02", "run": note});
        assert!(check_receipt(&rec, "aa", "Compressed", "0x02", &note).is_ok());
        assert!(check_receipt(&rec, "bb", "Compressed", "0x02", &note).is_err(), "other ELF");
        assert!(check_receipt(&rec, "aa", "Groth16", "0x02", &note).is_err(), "other mode");
        assert!(check_receipt(&rec, "aa", "Compressed", "0x03", &note).is_err(), "other key");
        let other = serde_json::json!({"expected_claim_digest": "0x09", "allow_full_reply": false});
        assert!(check_receipt(&rec, "aa", "Compressed", "0x02", &other).is_err(), "other run");
    }

    #[test]
    fn a_stage_proof_must_commit_the_run_journal() {
        assert!(check_stage_public("key", b"journal", b"journal").is_ok());
        assert!(check_stage_public("key", b"journal", b"journal2").is_err());
    }

    #[test]
    fn prove_refuses_without_every_approval() {
        let all = a(&["sekisho-wrap", "prove", "R", "O", "--network", "--owner-approved-spend"]);
        assert!(gate(&all, Some("yes"), true).is_ok());
        assert!(gate(&all, None, true).is_err());
        assert!(gate(&all, Some("1"), true).is_err());
        assert!(gate(&all, Some("yes"), false).is_err());
        assert!(gate(&a(&["x", "prove", "--network"]), Some("yes"), true).is_err());
        assert!(gate(&a(&["x", "prove", "--owner-approved-spend"]), Some("yes"), true).is_err());
        let mut local = all.clone();
        local.push("--local".into());
        assert!(gate(&local, Some("yes"), true).is_err());
    }

    #[test]
    fn prove_refuses_a_program_key_other_than_the_pinned_one() {
        let k = format!("0x{}", "ab".repeat(32));
        assert_eq!(parse_vkey(&k.to_uppercase().replace("0X", "0x")).unwrap(), k);
        assert_eq!(parse_vkey(&"ab".repeat(32)).unwrap(), k);
        assert!(parse_vkey("0x1234").is_err());
        assert!(parse_vkey(&format!("0x{}", "zz".repeat(32))).is_err());
        assert!(check_program_key(&k, &k).is_ok());
        assert!(check_program_key(&k, &format!("0x{}", "ab".repeat(31) + "ac")).is_err());
    }

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("sekisho-wrap-prove-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    /// A case with e < T, written as a CASE directory and loaded as `prove` loads it.
    fn case(dir: &std::path::Path, e: u32) -> Case {
        let w = |p: &str, b: &[u8]| crate::write(&dir.join(p), b).unwrap();
        w("config/policy.txt", b"version H821\nsh 8\n");
        w("config/KL.bin", &[1, 2, 3, 4]);
        w("config/layout.txt", b"layout\n");
        w("ivk/key.bin", &[9; 40]);
        w("ivk/leaf/0.bin", &[7; 40]);
        let req: Vec<u8> = [10u32, 11, 12, 13, 14, 15, 16, 0, 5, e].iter().flat_map(|x| x.to_le_bytes()).collect();
        w("request.req", &req);
        w("proof", b"CPPF\0\0\0\0\0\0\0\0proof");
        w("id.txt", "79a5a2bc7a469b40df73dedf40abeb740671e8ae8077738bd3743897aeb22183\n".as_bytes());
        Case::load(dir, false, None).unwrap()
    }

    #[test]
    fn prove_refuses_stale_stage_inputs() {
        let d = tmp("inputs");
        let c = case(&d.join("case"), 7);
        let run = d.join("run");
        write_inputs(&c, &run).unwrap();
        assert!(check_stage_inputs(&run, &c).is_ok());
        // Inputs from `inputs --token-file` (another token file), from `--id`, or from another request.
        let mut other = c.clone();
        other.token = 1u32.to_le_bytes().to_vec();
        write_inputs(&other, &run).unwrap();
        assert!(check_stage_inputs(&run, &c).is_err());
        let mut other = c.clone();
        other.model_id[31] ^= 1;
        other.id_hex = sekisho_wrap_core::claim::hex(&other.model_id);
        write_inputs(&other, &run).unwrap();
        assert!(check_stage_inputs(&run, &c).is_err());
        let other = case(&d.join("case2"), 6);
        write_inputs(&other, &run).unwrap();
        assert!(check_stage_inputs(&run, &c).is_err());
        // No inputs at all.
        assert!(check_stage_inputs(&d.join("empty"), &c).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn prove_refuses_journals_of_other_files() {
        let d = tmp("journals");
        let c = case(&d.join("case"), 7);
        let mk = |files: &[(String, Vec<u8>)]| {
            let mut fs: Vec<FileEntry> = files
                .iter()
                .map(|(n, b)| {
                    use sha2::Digest;
                    FileEntry {
                        name: n.clone().into_bytes(),
                        size: b.len() as u64,
                        sha256: sha2::Sha256::digest(b).into(),
                    }
                })
                .collect();
            fs.push(FileEntry { name: b"@argv".to_vec(), size: 0, sha256: [0; 32] });
            Journal {
                mode: 1,
                status: 12,
                build: *FP_BUILD,
                argv: vec![b"cp_verify".to_vec()],
                files: fs,
                notes: vec![],
                stdout: vec![],
            }
            .to_bytes()
        };
        let good = mk(&c.named_files());
        let js = [good.clone(), good.clone(), good.clone(), vec![]];
        assert!(check_journal_files(&js, &c).is_ok());
        let mut other = c.clone();
        other.proof.push(0);
        let bad = mk(&other.named_files());
        for i in 0..3 {
            let mut js = js.clone();
            js[i] = bad.clone();
            assert!(check_journal_files(&js, &c).is_err(), "{}", STAGES[i]);
        }
        let _ = std::fs::remove_dir_all(&d);
    }
}
