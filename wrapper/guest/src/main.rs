//! Sekisho aggregation guest (SP1). One FlashProve whole call = four proofs of the stage guest `cpv.elf`
//! (key, leaf, request, parent). This program verifies them, checks they form one canonical
//! exact-match call over exactly the given files, and commits `abi.encode(claimDigest)` (32 bytes) as its
//! only public value. Derived from ethorhil/flashprove-sp1-ethereum `agg/src/main.rs` at
//! 0cdfcc3d7ec8b16092b84fe3d5ace9816f75cc59 (Apache-2.0); see wrapper/NOTICE and wrapper/README.md.
//!
//! Input, in this order (each one `read_vec`): the key, leaf, request and parent journals; the request
//! file; policy.txt; KL.bin; layout.txt; the 32-byte modelId. The four stage proofs come as deferred
//! proofs. Any refusal panics: the run ends with a non-zero exit code and commits nothing, and SP1's
//! recursion and Groth16 wrap cannot prove a run that did not halt with 0.
#![no_main]
sp1_zkvm::entrypoint!(main);

use sekisho_wrap_core::check::{check, AggInput, Rules};
use sekisho_wrap_core::pins::FP_VK_DIGEST;
use sha2::{Digest, Sha256};

#[cfg(not(feature = "allow-full-reply"))]
const RULES: Rules = Rules::PRODUCTION;
#[cfg(feature = "allow-full-reply")]
const RULES: Rules = Rules::TEST_FULL_REPLY;

pub fn main() {
    let journals: Vec<Vec<u8>> = (0..4).map(|_| sp1_zkvm::io::read_vec()).collect();
    // A1. Each journal is the public values of a valid proof of the pinned stage guest. In SP1 execute
    // mode this call is a no-op; only proving checks it.
    for j in &journals {
        let d: [u8; 32] = Sha256::digest(j).into();
        sp1_zkvm::lib::verify::verify_sp1_proof(&FP_VK_DIGEST, &d);
    }
    let request = sp1_zkvm::io::read_vec();
    let policy_txt = sp1_zkvm::io::read_vec();
    let kl_bin = sp1_zkvm::io::read_vec();
    let layout_txt = sp1_zkvm::io::read_vec();
    let id = sp1_zkvm::io::read_vec();
    let model_id: [u8; 32] = id.as_slice().try_into().expect("refused (model-id): modelId is not 32 bytes");
    let input = AggInput {
        journals: [&journals[0], &journals[1], &journals[2], &journals[3]],
        request: &request,
        policy_txt: &policy_txt,
        kl_bin: &kl_bin,
        layout_txt: &layout_txt,
        model_id,
    };
    match check(&input, RULES) {
        // abi.encode(bytes32) is the 32 bytes themselves.
        Ok(a) => sp1_zkvm::io::commit_slice(&a.claim_digest),
        Err(r) => panic!("{r}"),
    }
}
