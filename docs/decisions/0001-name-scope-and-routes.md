# 0001. Name, scope and first choices

Date: 30 November 2026. Decided by Abdel.

## Decisions

1. **Name: Sekisho** (関所), the checkpoints of Edo-period highways. Chosen over Tomeishi and Mikiri for being easy to say.
2. **Model path:** Llama 4 Maverick under FlashProve for the MVP, with proofs made ahead of time for the scripted scenarios. A dedicated small classifier is studied in parallel (spike S2) as the likely v1.
3. **On-chain route:** decided by spike S1 in week one, from measurements. Direct Solidity verification of the FlashProve proof is ruled out by size.
4. **Repository:** private under `AbdelStark` until the demo is ready.

## Consequences

- The gate talks to one interface, `IInferenceVerifier`, so S1's outcome changes one adapter.
- The prompt is defined as token ids built on chain (`PromptCodec`), not as text.
