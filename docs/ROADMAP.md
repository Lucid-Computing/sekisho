# Sekisho: roadmap

The MVP milestones M0 to M5 are in [PRD.md § 11](PRD.md#11-milestones). This page is what comes after.

## 1. Formal verification of the gate (Verity)

The gate is small on purpose: a state machine, a codec and one external call. That makes it a good candidate for full formal verification.

[Verity](https://github.com/lfglabs-dev/verity) is a smart contract language and compiler written in Lean 4 ([documentation](https://veritylang.com), [paper](https://lfglabs.dev/papers/verity.pdf), MIT). A contract is written in its embedded language (or imported from Solidity), properties are proved about it in Lean, and its compiler layers down to Yul are themselves proved. The Yul to bytecode step uses a pinned `solc` and is trusted, as its trust documents state.

Plan:

1. **Port** `SekishoGate`'s state machine and `PromptCodec` to Verity (or import the Solidity and close the gaps).
2. **State and prove** the safety properties S1 to S5 from [SPEC.md § 2.2](SPEC.md#22-sekishogate), plus codec determinism: `requestOf(id, v)` depends only on stored features, the domain separator and `v`.
3. **Differential test** the Verity build against the Foundry build on the same test suite.
4. **Write the claim**: what is proved, under Verity's trust boundary, and what stays outside (the verifier adapter's soundness, the zkVM, FlashProve).

A collaboration with the Verity team is under consideration for this step.

## 2. Classifier v1

From spike S2: a dedicated classifier with published detection numbers, replacing or sitting beside Maverick.

## 3. Live proving

Replace precomputed fixtures with live proofs behind a proving gateway. Publish measured time from withdrawal to verdict.

## 4. Richer, bound inputs

Bring inputs a rule cannot judge (the L2 transactions behind a withdrawal, the recipient's code, call traces) into the prompt, each bound by a commitment the contract checks against rollup state.

## 5. Native recursion

Route R3 from spike S1: a hash-based proof the contract verifies directly, removing the zkVM and pairing assumptions.

## 6. Other proof-gated actions

- An agentic treasury: a model judges proposals, funds move only on a verified verdict.
- Tamper-evident logs of agent actions, with Merkle roots anchored on Ethereum, for incident reviews.
