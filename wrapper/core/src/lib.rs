//! Sekisho wrapper core: shared by the aggregation guest (`wrapper/guest`) and the host
//! (`wrapper/host`). See wrapper/README.md for the trust argument.

pub mod check;
pub mod claim;
pub mod input;
pub mod journal;
pub mod pins;
#[cfg(any(test, feature = "testkit"))]
pub mod testkit;

/// Why a whole call was refused. `code` is stable and used by tests; `detail` is for people.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub code: &'static str,
    pub detail: String,
}

impl Refusal {
    pub fn new(code: &'static str, detail: impl Into<String>) -> Refusal {
        Refusal { code, detail: detail.into() }
    }
}

impl core::fmt::Display for Refusal {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "refused ({}): {}", self.code, self.detail)
    }
}

#[cfg(test)]
mod tests;
