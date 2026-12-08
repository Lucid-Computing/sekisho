//! Pins of the FlashProve stage guest, reused unchanged from ethorhil/flashprove-sp1-ethereum at
//! 0cdfcc3d7ec8b16092b84fe3d5ace9816f75cc59 (`agg/src/pins.rs`, `elf/cpv.elf`, `build/BUILD.json`;
//! Apache-2.0).
//!
//! `cpv.elf` is upstream FlashProve 9e2bdd8ff5bf9c62f18263d7dac189b0400b260c plus their 89-line patch,
//! compiled to RV64IM. Sekisho rebuilt it in linux/amd64 and got the same bytes (M1 check 6,
//! docs/spikes/M1-results.md). Changing any of these pins changes the aggregation guest's program key.

/// SHA-256 of `cpv.elf`. The host refuses any other stage ELF.
pub const CPV_ELF_SHA256: &str = "b61e2472261c3de6c944b4617627877cb0a343a3610d1046223e4f761003d30a";

/// SP1 verifying key of `cpv.elf`, as bytes32 (for reference; the guest uses `FP_VK_DIGEST`).
pub const CPV_VK_BYTES32: &str = "0x0032ad7a51a8922fc790fabf528bb891d1653e5ab03e1f91955e8ffbc5369093";

/// The same key as SP1's `hash_u32` words, the form `verify_sp1_proof` takes.
pub const FP_VK_DIGEST: [u32; 8] =
    [425114920, 1780780017, 1914656746, 683378973, 187298517, 1090027078, 717037559, 1161203859];

/// FlashProve's build word of the patched sources inside `cpv.elf`. Every journal must carry it.
pub const FP_BUILD: &[u8; 64] = b"6a36af9eb061f997fd1ef5b8a467b5a421e414854dd5063fd627ff4fc469c0d3";
