# S1: the proof route (SP1 zkVM wrap)

Status: route chosen. Steps 1 to 4 (milestone M1) are done: the wrap reproduces up to execute mode ([M1-results](M1-results.md), details in [wrapper/guest-notes](../../wrapper/guest-notes/README.md)). Step 5 is done: Sekisho's aggregation guest commits the claim digest ([wrapper](../../wrapper/README.md)), and it was proved on the Succinct prover network for the two demo proofs D1 and D2 (Sepolia domain, 8 December 2026). Step 6 is half done: SP1's Groth16 verifier and `ZkVmVerifier` accept a real Groth16 proof of a test guest inside `submitVerdict` on Anvil, at 466,117 gas; the small example is not proved yet. Step 7 is done for D1 and D2 ([Real wraps](S1-results.md#real-wraps-sepolia-d1-and-d2)); the four other Sepolia proofs are not wrapped. Results so far are in [S1-results](S1-results.md).

## The route

The gate checks a small SP1 Groth16 proof that the pinned FlashProve verifier accepted the claim. The FlashProve proof itself never goes on chain: it is an input to the SP1 run.

| Option | Verdict |
|---|---|
| Verify the FlashProve proof directly in Solidity | Ruled out. Calldata alone would cost at least 187.8 million gas against a 16,777,216 cap ([SPEC § 2.7](../SPEC.md#27-direct-verification-is-ruled-out)) |
| Run the FlashProve verifier in SP1, verify the Groth16 proof on chain | Chosen |
| A server or TEE signs that it checked the proof | Rejected. A signature puts back the trust the showcase removes |
| Native recursion: a small hash-based proof verified in Solidity | Research, see [ROADMAP](../ROADMAP.md) |

Why SP1: both existing wraps of the FlashProve verifier use it, its guest is 64-bit (RV64IM), and its Groth16 verifier is deployed on Sepolia. There is no fallback route. If the wrap does not reproduce, stop and ask.

## What others report

Two third parties wrapped the FlashProve verifier in SP1 in November 2026. All numbers below are their own reports, read on 3 December 2026. We reproduced ethorhil's mainnet check and their execute-mode cycle counts (Method, steps 1 to 4). We have not reproduced their proving times, costs or gas figures. Our own wraps are measured in [S1-results](S1-results.md#real-wraps-sepolia-d1-and-d2).

| | [trustless-ai](https://github.com/trustless-ai/flashprove-onchain-verifier) ([FlashProve issue 3](https://github.com/anthropics/FlashProve/issues/3)) | [ethorhil](https://github.com/ethorhil/flashprove-sp1-ethereum) |
|---|---|---|
| Verifier code | Rust port of the C++ verifier (`no_std`) | Upstream C++ `cp_verify` at our pinned commit, plus an 89-line patch, compiled to RV64IM |
| Example | Small upstream example (4.15 MB proof, synthetic model) | Full Maverick shape (48 layers, 128 routed experts, 1,001 tokens), synthetic weights |
| SP1 cycles | About 27.5 billion | About 280 billion |
| Proving | 1 h 6 min 9 s on one A100 80 GB | Request stage 64 to 104 minutes on the Succinct prover network; 66.6 PROVE, about USD 12 at their assumed rate, no receipt |
| Memory | 11.7 GiB peak host memory (GPU run) | About 10 GB of RAM to execute locally |
| Groth16 proof | 356 bytes | 356 bytes |
| On chain | State-changing transaction on a local Anvil chain, 312,803 gas | Read-only `eth_call` to the SP1 verifier gateway on mainnet; no transaction, no gas |

Neither has done what Sekisho needs:

- Real Maverick weights. Both use synthetic models.
- A state-changing verification on a public chain.
- A contract that acts on the verdict.
- A prompt rebuilt from contract state, so the proof is bound to one withdrawal.

## Method

Cheapest first. Record machine, commit and date for every number.

1. Done. Run ethorhil's read-only check against mainnet. It costs nothing and confirms or kills their acceptance claim. Result: both genuine proofs accepted, all mutations reverted.
2. Done. Build the guest from our pinned FlashProve sources: upstream C++ `cp_verify` for SP1's RV64IM target, with the smallest patch that works. Prefer this over a Rust port, so the guest stays the pinned verifier. Review the patch. Result: ethorhil's 89-line patch, reviewed; built in linux/amd64 the ELF is byte-identical to theirs.
3. Done. Run the small upstream example in SP1 execute mode. Record cycles and peak memory. Check that the guest's verdict matches native `cp_verify`, including on a tampered proof. Result: 28.4 billion cycles, YES, 5 of 5 tampered inputs refused.
4. Done. Run a full-size proof in execute mode. Record cycles and peak memory. Result: 280.1 billion cycles, YES, output identical to native `cp_verify`.

Numbers and conditions for steps 1 to 4 are in [M1-results](M1-results.md).

5. Done. Add the Sekisho part to the guest: recompute `requestHash` and `configHash` from the files the verifier actually opened, require exit 0 with last line `YES`, and commit `claimDigest` as the only public value ([SPEC § 2.6](../SPEC.md#26-iinferenceverifier-and-the-proof-route)). Result: a Rust aggregation guest over ethorhil's unchanged stage guest; checks and tests in [wrapper/README.md](../../wrapper/README.md). The stage proof check runs only when proving: it ran when D1 and D2 were proved on 8 December 2026 ([S1-results](S1-results.md#real-wraps-sepolia-d1-and-d2)).
6. Half done. Deploy the SP1 Groth16 verifier and `ZkVmVerifier` on Anvil and measure `submitVerdict` gas with a real Groth16 proof. Result: done with a test guest that commits the D1 claim digest and checks nothing; 466,117 gas. Still to do: prove the small example end to end (the stages need prover network spend; the example has e = T, so only the test build of the aggregation guest accepts it).
7. Done for D1 and D2. Prove one full-size wrap. This is a paid step: get the owner's approval first, with an estimate. Result: the owner approved the prover network spend on 8 December 2026, with no ceiling. D1 and D2 were wrapped the same day on the Succinct prover network (mainnet auction): 217.2 PROVE for both (network balance 500 before, 282.8 after), about 108.6 PROVE per wrap. Each is a 356-byte Groth16 proof under the production key. In `RealWrapSepolia.t.sol`, `submitVerdict` releases D1 at 469,466 gas and locks D2 at 314,038 gas (gas measured inside the test around the call, not a full transaction). Conditions: [Real wraps](S1-results.md#real-wraps-sepolia-d1-and-d2) and [Cost](S1-results.md#cost). The four other Sepolia proofs (D2-w1 to D2-w4) are not wrapped.

## What steps 1 to 4 taught us for step 5

- **Four runs, then aggregation.** ethorhil's guest splits one `cp_verify` call into four SP1 runs: the key, leaf and request stages, then a parent run that combines their journals with upstream's own code. A Rust aggregation guest checks the four proofs and binds the input files by SHA-256. A parent proof alone proves nothing; only the aggregation proof counts. So the `YES` check sits in the parent and aggregation runs.
- **keccak from the same bytes.** `requestHash` and `configHash` are keccak256. Our guest must hash, with keccak, the same request and configuration bytes the stages opened: check them against the SHA-256 the statement binds, or have the stage guest commit keccak itself.
- **The token file.** The host writes the zero token file. The aggregation guest takes no token file as input; it requires that the stages bound exactly four zero bytes and that `cp_verify` reported `y=no` (SPEC § 2.3).
- **Build in linux/amd64.** Built on macOS arm64, the guest ELF differs (codegen in three `std::stable_sort` helpers, newlib build paths), and so does the program key. Build every proof ELF in linux/amd64.
- **Memory.** The full-size request stage peaked at 13.8 GiB RSS in execute mode (Apple M3 Max, 36 GB, 4 December 2026). That is close to the 16 GB Docker VM on that machine, so it ran natively.

## Done when

| Check | Pass if |
|---|---|
| Fidelity | The guest is the pinned C++ sources plus a reviewed patch. Its verdict matches native `cp_verify` on every fixture and every negative control |
| Size | A full-size proof completes in SP1 execute mode |
| Cost | The owner approves the spend first, and one full-size wrap's cost is recorded with its source and conditions. The owner set no ceiling (approval of 8 December 2026); D1 and D2 cost 217.2 PROVE together, about 108.6 PROVE per wrap ([S1-results](S1-results.md#cost)) |
| Chain | `ZkVmVerifier` accepts the wrapped proof inside `submitVerdict` on Anvil, under 500k gas |

Wall time does not matter for the showcase: the demo replays precomputed proofs.

## Output

`docs/spikes/S1-results.md`: cycles, memory, time, cost, gas, and the patch.
