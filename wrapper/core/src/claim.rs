//! The Sekisho claim (SPEC § 2.4 and § 2.5). Mirrors `pipeline/sekisho/claim.py` and the gate's
//! `claimDigestOf`.
//!
//! - `modelId`: the 32 bytes written by the 64 hex digits of the FlashProve commitment ID, read left to
//!   right (the first two digits are byte 0). `cp_verify` prints the ID as eight 32-bit words, each as
//!   `%08x`, so this is the order it prints. It compares the ID in lower case.
//! - `configHash`: keccak256 over, for `policy.txt`, `KL.bin`, `layout.txt` in that order, the file's
//!   length as a uint64 big-endian (8 bytes) followed by its bytes. In Solidity:
//!   `keccak256(abi.encodePacked(uint64(a.length), a, uint64(b.length), b, uint64(c.length), c))`.
//! - `requestHash`: keccak256 of the exact request file bytes.
//! - `claimDigest`: `keccak256(abi.encode(keccak256("sekisho.claim.v1"), modelId, configHash,
//!   requestHash, uint8 policy))`, five 32-byte words.

use tiny_keccak::{Hasher, Keccak};

/// The only policy Sekisho accepts: FlashProve exact match.
pub const POLICY_EXACT_MATCH: u8 = 1;

/// Ethereum keccak256.
pub fn keccak256(data: &[u8]) -> [u8; 32] {
    let mut k = Keccak::v256();
    k.update(data);
    let mut out = [0u8; 32];
    k.finalize(&mut out);
    out
}

/// `keccak256("sekisho.claim.v1")`, the claim's domain tag.
pub fn claim_tag() -> [u8; 32] {
    keccak256(b"sekisho.claim.v1")
}

/// keccak256 over each configuration file as uint64 big-endian length, then bytes.
pub fn config_hash(policy_txt: &[u8], kl_bin: &[u8], layout_txt: &[u8]) -> [u8; 32] {
    let mut k = Keccak::v256();
    for f in [policy_txt, kl_bin, layout_txt] {
        k.update(&(f.len() as u64).to_be_bytes());
        k.update(f);
    }
    let mut out = [0u8; 32];
    k.finalize(&mut out);
    out
}

/// keccak256 of the request file.
pub fn request_hash(request: &[u8]) -> [u8; 32] {
    keccak256(request)
}

/// The claim digest the gate computes (SPEC § 2.5).
pub fn claim_digest(model_id: &[u8; 32], config_hash: &[u8; 32], request_hash: &[u8; 32], policy: u8) -> [u8; 32] {
    let mut enc = [0u8; 160];
    enc[0..32].copy_from_slice(&claim_tag());
    enc[32..64].copy_from_slice(model_id);
    enc[64..96].copy_from_slice(config_hash);
    enc[96..128].copy_from_slice(request_hash);
    enc[159] = policy;
    keccak256(&enc)
}

/// Lower-case hex of bytes.
pub fn hex(b: &[u8]) -> String {
    const D: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(2 * b.len());
    for x in b {
        s.push(D[(x >> 4) as usize] as char);
        s.push(D[(x & 15) as usize] as char);
    }
    s
}

/// `modelId` from the 64 hex digits of a commitment ID. Capital letters count as small ones, as in
/// `cp_verify`. An optional `0x` prefix and surrounding whitespace are allowed.
pub fn model_id_from_hex(s: &str) -> Result<[u8; 32], String> {
    let s = s.trim();
    let s = s.strip_prefix("0x").unwrap_or(s);
    if s.len() != 64 {
        return Err(format!("a commitment ID has 64 hex digits, got {}", s.len()));
    }
    let v = |c: u8| -> Result<u8, String> {
        match c {
            b'0'..=b'9' => Ok(c - b'0'),
            b'a'..=b'f' => Ok(c - b'a' + 10),
            b'A'..=b'F' => Ok(c - b'A' + 10),
            _ => Err(format!("not a hex digit: {:?}", c as char)),
        }
    };
    let b = s.as_bytes();
    let mut out = [0u8; 32];
    for i in 0..32 {
        out[i] = v(b[2 * i])? << 4 | v(b[2 * i + 1])?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keccak_empty_is_ethereum_keccak() {
        assert_eq!(hex(&keccak256(b"")), "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
    }

    #[test]
    fn config_hash_is_length_prefixed() {
        // Moving a byte from one file to the next changes the hash: the lengths make the split unambiguous.
        assert_ne!(config_hash(b"ab", b"c", b""), config_hash(b"a", b"bc", b""));
        let mut packed = Vec::new();
        for f in [&b"ab"[..], b"c", b""] {
            packed.extend((f.len() as u64).to_be_bytes());
            packed.extend(f);
        }
        assert_eq!(config_hash(b"ab", b"c", b""), keccak256(&packed));
    }

    #[test]
    fn model_id_reads_hex_left_to_right() {
        let id = model_id_from_hex("79a5a2bc7a469b40df73dedf40abeb740671e8ae8077738bd3743897aeb22183").unwrap();
        assert_eq!(id[0], 0x79);
        assert_eq!(id[31], 0x83);
        assert_eq!(model_id_from_hex("79A5A2BC7A469B40DF73DEDF40ABEB740671E8AE8077738BD3743897AEB22183").unwrap(), id);
        assert!(model_id_from_hex("79a5").is_err());
        assert!(model_id_from_hex(&"g".repeat(64)).is_err());
    }

    #[test]
    fn digest_is_abi_encode_of_five_words() {
        let d = claim_digest(&[1; 32], &[2; 32], &[3; 32], 1);
        let mut enc = Vec::new();
        enc.extend(claim_tag());
        enc.extend([1u8; 32]);
        enc.extend([2u8; 32]);
        enc.extend([3u8; 32]);
        enc.extend([0u8; 31]);
        enc.push(1);
        assert_eq!(d, keccak256(&enc));
        assert_ne!(d, claim_digest(&[1; 32], &[2; 32], &[3; 32], 2));
    }

    /// The same vector as `VECTOR` in pipeline/tests/test_claim.py.
    #[test]
    fn cross_language_vector() {
        let mid = model_id_from_hex("79a5a2bc7a469b40df73dedf40abeb740671e8ae8077738bd3743897aeb22183").unwrap();
        let ch = config_hash(b"policy", &[0, 1], b"");
        let req: Vec<u8> = (0u8..12).collect();
        let rh = request_hash(&req);
        assert_eq!(hex(&claim_tag()), "30c77eb7131827b553c81f1c78bc9c4584e2e393d7ce32f226f69e138ae9acd7");
        assert_eq!(hex(&ch), "8923b632ed33f612eed5514cca564ba9ebc8eb0accbdc781577f4d047f614b30");
        assert_eq!(hex(&rh), "e46410456fec1d54361b354ae212982a2876e6e16d3fabc90318018823eb91be");
        assert_eq!(
            hex(&claim_digest(&mid, &ch, &rh, POLICY_EXACT_MATCH)),
            "8262d14633ec516556be732d59d1aa29fd698d595d5e84b4e38bde51d687219f"
        );
    }
}
