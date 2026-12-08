//! Stage guest inputs (E23F) and the canonical whole call.
//!
//! Ported from `tools/make_inputs.py` and `tools/journal.py` of ethorhil/flashprove-sp1-ethereum at
//! 0cdfcc3d7ec8b16092b84fe3d5ace9816f75cc59 (Apache-2.0). The wire format is read by that repo's
//! `guest/rt/sp1_rt.c`:
//!
//! ```text
//! "E23F" | u32 n | n x (u32 name_len | name | u64 size | bytes)      (little-endian)
//! ```
//! The first entry, `@argv`, is the NUL-separated, NUL-ended argv given to `cp_verify` in the guest.
//! Same inputs, same order as their packer, so the stage journals are byte-identical to theirs.

/// Stage names in run order. The parent comes last.
pub const STAGES: [&str; 4] = ["key", "leaf", "request", "parent"];

/// The five places of the whole call, in argv order.
pub const PLACES: [&str; 5] = ["cfg", "ivk", "example.req", "example.y", "example.proof"];

/// The whole call's arguments after the stage selector: places, `-id <ID>`, `-j 1 -show-stages`.
pub fn whole_call_args(id_hex: &str) -> Vec<String> {
    let mut a: Vec<String> = PLACES.iter().map(|s| s.to_string()).collect();
    a.extend(["-id".to_string(), id_hex.to_string(), "-j".into(), "1".into(), "-show-stages".into()]);
    a
}

/// argv for one stage run.
pub fn stage_argv(stage: &str, id_hex: &str) -> Vec<String> {
    let mut a = vec!["cp_verify".to_string(), format!("-stage-{stage}")];
    a.extend(whole_call_args(id_hex));
    a
}

/// Pack argv and files into one E23F buffer.
pub fn pack(argv: &[String], files: &[(String, Vec<u8>)]) -> Result<Vec<u8>, String> {
    let mut names: Vec<&str> = files.iter().map(|f| f.0.as_str()).collect();
    names.sort();
    if names.windows(2).any(|w| w[0] == w[1]) || names.contains(&"@argv") {
        return Err("duplicate file name".into());
    }
    let mut argv_bytes = Vec::new();
    for a in argv {
        argv_bytes.extend(a.as_bytes());
        argv_bytes.push(0);
    }
    let mut out = b"E23F".to_vec();
    out.extend(((files.len() + 1) as u32).to_le_bytes());
    let mut put = |name: &str, data: &[u8]| {
        out.extend((name.len() as u32).to_le_bytes());
        out.extend(name.as_bytes());
        out.extend((data.len() as u64).to_le_bytes());
        out.extend(data);
    };
    put("@argv", &argv_bytes);
    for (n, d) in files {
        put(n, d);
    }
    Ok(out)
}

/// Unpack an E23F buffer into its entries (`@argv` first).
pub fn unpack(buf: &[u8]) -> Result<Vec<(String, Vec<u8>)>, String> {
    let bad = || "malformed E23F input".to_string();
    if buf.len() < 8 || &buf[..4] != b"E23F" {
        return Err(bad());
    }
    let n = u32::from_le_bytes(buf[4..8].try_into().unwrap()) as usize;
    let mut at = 8usize;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let nl = u32::from_le_bytes(buf.get(at..at + 4).ok_or_else(bad)?.try_into().unwrap()) as usize;
        at += 4;
        let name = String::from_utf8(buf.get(at..at + nl).ok_or_else(bad)?.to_vec()).map_err(|_| bad())?;
        at += nl;
        let sz = u64::from_le_bytes(buf.get(at..at + 8).ok_or_else(bad)?.try_into().unwrap()) as usize;
        at += 8;
        let data = buf.get(at..at + sz).ok_or_else(bad)?.to_vec();
        at += sz;
        out.push((name, data));
    }
    if at != buf.len() {
        return Err(bad());
    }
    Ok(out)
}

/// The parent's input: the request stage's files, argv with `-stage-parent`, plus the three stage
/// journals as `journal/key`, `journal/leaf`, `journal/request`.
pub fn parent_input(stage_files: &[(String, Vec<u8>)], id_hex: &str, journals: [&[u8]; 3]) -> Result<Vec<u8>, String> {
    let mut files = stage_files.to_vec();
    for (s, j) in STAGES[..3].iter().zip(journals) {
        files.push((format!("journal/{s}"), j.to_vec()));
    }
    pack(&stage_argv("parent", id_hex), &files)
}

/// Request file shape: T token words, then r, then e, each a little-endian u32.
pub fn request_shape(req: &[u8]) -> Option<(u32, u32, u32)> {
    if req.len() < 12 || req.len() % 4 != 0 || req.len() / 4 - 2 > u32::MAX as usize {
        return None;
    }
    let w = |i: usize| u32::from_le_bytes(req[4 * i..4 * i + 4].try_into().unwrap());
    let n = req.len() / 4;
    Some(((n - 2) as u32, w(n - 2), w(n - 1)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pack_round_trips() {
        let files = vec![("a".to_string(), b"xyz".to_vec()), ("b/c".to_string(), vec![])];
        let argv = stage_argv("key", &"ab".repeat(32));
        let p = pack(&argv, &files).unwrap();
        let u = unpack(&p).unwrap();
        assert_eq!(u[0].0, "@argv");
        assert_eq!(&u[1..], &files[..]);
        assert!(pack(&argv, &[("a".into(), vec![]), ("a".into(), vec![])]).is_err());
    }

    #[test]
    fn shape() {
        let mut r = Vec::new();
        for w in [5u32, 6, 7, 1, 3] {
            r.extend(w.to_le_bytes());
        }
        assert_eq!(request_shape(&r), Some((3, 1, 3)));
        assert_eq!(request_shape(&r[..19]), None);
        assert_eq!(request_shape(&r[..8]), None);
    }
}
