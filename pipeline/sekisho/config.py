"""Pipeline configuration, read from the environment only. SPEC § 3 and AGENTS.md (secrets).

Keys and the RPC URL come from environment variables, never from files in the repository. On Anvil
(chain id 31337) the pipeline falls back to Anvil's well-known public dev keys; on any other chain a
missing key is an error, and an Anvil dev key is refused.

Variables (all optional unless a command needs them):

    SEKISHO_RPC_URL          JSON-RPC endpoint (default http://127.0.0.1:8545)
    SEKISHO_DEPLOYMENT       deployment written by scripts/devnet.sh: a name under deployments/ (default
                             "anvil") or a path ending in .json. The app reads the same variable
    SEKISHO_BACKEND          auto | mock | fixtures | local | gateway | offline (default auto)
    SEKISHO_SUBMITTER_KEY    key that sends submitVerdict, escalate, finalize (Anvil default: account 4)
    SEKISHO_OPERATOR_KEY     bridge operator, for staging scenarios only (Anvil default: account 2)
    SEKISHO_COUNCIL_KEY      council, for the D2 cancel only (Anvil default: account 1)
    SEKISHO_WORK_DIR         request, token and proof files per job (default $TMPDIR/sekisho-pipeline)
    SEKISHO_JOURNAL          JSON lines journal of pipeline events (default WORK_DIR/journal.jsonl)
    SEKISHO_MANIFEST         fixtures manifest (default fixtures/manifest.json)
    SEKISHO_ARTIFACTS_DIR    local copies of the release files the manifest lists
                             (default ~/.cache/sekisho/artifacts)
    SEKISHO_CP_VERIFY        pinned FlashProve cp_verify binary
    SEKISHO_FP_CONFIG_DIR    FlashProve configuration directory (policy.txt, KL.bin, layout.txt)
    SEKISHO_FP_IVK_DIR       FlashProve public key directory (key.bin, leaf/0.bin)
    SEKISHO_COMMITMENT_ID    the commitment ID (64 hex digits); must equal the epoch's modelId
    SEKISHO_VERIFY_THREADS   cp_verify -j (default 4)
    SEKISHO_CP_PROVE         FlashProve cp_prove binary (local backend; GPU host only)
    SEKISHO_FP_ISK_DIR       cp_prove -isk directory
    SEKISHO_FP_PUBLIC_SEED   cp_prove -public-weights seed file
    SEKISHO_WRAPPER_HOST     sekisho-wrap binary (default wrapper/target/release/sekisho-wrap)
    SEKISHO_CPV_ELF          the FlashProve stage guest ELF (default: ethorhil's elf/cpv.elf in
                             ../sekisho-deps, as wrapper/scripts/env.sh)
    SEKISHO_AGG_ELF          the aggregation guest ELF (default wrapper/build/sekisho-agg.elf)
    SEKISHO_WRAP_PROVE       1 to let the pipeline run `sekisho-wrap prove`. Off by default: the wrap
                             spends on the prover network, which needs the owner's approval
    SEKISHO_WRAP_STAGE_GAS_LIMIT, SEKISHO_WRAP_AGG_GAS_LIMIT, SEKISHO_WRAP_MAX_PRICE_PER_PGU
                             the spend caps passed to `sekisho-wrap prove`
    SEKISHO_STATUS_PORT      port of the HTTP status feed (default 8787)
    SEKISHO_POLL_SECONDS     watch and keeper poll interval (default 1)
"""

from __future__ import annotations

import os
import tempfile
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from pathlib import Path

from sekisho.codec import REPO_ROOT

ANVIL_CHAIN_ID = 31337

# Anvil's well-known public dev keys (the default mnemonic). Public test keys: Anvil only.
ANVIL_KEYS: tuple[str, ...] = (
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",  # 0 deployer
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",  # 1 council
    "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",  # 2 operator
    "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",  # 3 depositor
    "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",  # 4 pipeline submitter
)
ANVIL_ROLE_INDEX = {"council": 1, "operator": 2, "submitter": 4}

BACKENDS = ("auto", "mock", "fixtures", "local", "gateway", "offline")


class ConfigError(RuntimeError):
    """The environment does not give what a command needs."""


def _path(env: Mapping[str, str], name: str) -> Path | None:
    value = env.get(name, "").strip()
    return Path(value).expanduser() if value else None


def deployment_path(value: str) -> Path:
    """SEKISHO_DEPLOYMENT as the app reads it (app/vite.config.ts): a path if it ends in .json, else a name
    under deployments/."""
    if value.endswith(".json"):
        return Path(value).expanduser().resolve()
    return REPO_ROOT / "deployments" / f"{value}.json"


@dataclass(frozen=True)
class Config:
    """Everything the pipeline reads from the environment."""

    rpc_url: str = "http://127.0.0.1:8545"
    deployment: Path = REPO_ROOT / "deployments" / "anvil.json"
    backend: str = "auto"
    keys: dict[str, str] = field(default_factory=dict)
    work_dir: Path = Path(tempfile.gettempdir()) / "sekisho-pipeline"
    journal: Path | None = None
    manifest: Path = REPO_ROOT / "fixtures" / "manifest.json"
    artifacts_dir: Path = Path.home() / ".cache" / "sekisho" / "artifacts"
    cp_verify: Path | None = None
    fp_config_dir: Path | None = None
    fp_ivk_dir: Path | None = None
    commitment_id: str | None = None
    verify_threads: int = 4
    cp_prove: Path | None = None
    fp_isk_dir: Path | None = None
    fp_public_seed: Path | None = None
    wrapper_host: Path | None = REPO_ROOT / "wrapper" / "target" / "release" / "sekisho-wrap"
    cpv_elf: Path | None = (
        REPO_ROOT.parent / "sekisho-deps" / "sp1" / "flashprove-sp1-ethereum" / "elf" / "cpv.elf"
    )
    agg_elf: Path | None = REPO_ROOT / "wrapper" / "build" / "sekisho-agg.elf"
    wrap_prove: bool = False
    wrap_stage_gas_limit: int | None = None
    wrap_agg_gas_limit: int | None = None
    wrap_max_price_per_pgu: int | None = None
    status_port: int = 8787
    poll_seconds: float = 1.0

    @staticmethod
    def from_env(env: Mapping[str, str] | None = None) -> Config:
        """Read the configuration from `env` (default: os.environ)."""
        e = os.environ if env is None else env
        backend = e.get("SEKISHO_BACKEND", "auto").strip() or "auto"
        if backend not in BACKENDS:
            raise ConfigError(f"SEKISHO_BACKEND={backend!r}: expected one of {', '.join(BACKENDS)}")
        keys = {
            role: e[var].strip()
            for role, var in (
                ("submitter", "SEKISHO_SUBMITTER_KEY"),
                ("operator", "SEKISHO_OPERATOR_KEY"),
                ("council", "SEKISHO_COUNCIL_KEY"),
            )
            if e.get(var, "").strip()
        }
        work = _path(e, "SEKISHO_WORK_DIR") or Config.work_dir
        commitment = e.get("SEKISHO_COMMITMENT_ID", "").strip().lower().removeprefix("0x") or None
        if commitment is not None and (
            len(commitment) != 64 or any(c not in "0123456789abcdef" for c in commitment)
        ):
            raise ConfigError("SEKISHO_COMMITMENT_ID must be 64 hex digits")
        try:
            limits = [
                int(e[v]) if e.get(v, "").strip() else None
                for v in (
                    "SEKISHO_WRAP_STAGE_GAS_LIMIT",
                    "SEKISHO_WRAP_AGG_GAS_LIMIT",
                    "SEKISHO_WRAP_MAX_PRICE_PER_PGU",
                )
            ]
            threads = int(e.get("SEKISHO_VERIFY_THREADS", "4"))
            port = int(e.get("SEKISHO_STATUS_PORT", "8787"))
            poll = float(e.get("SEKISHO_POLL_SECONDS", "1"))
        except ValueError as err:
            raise ConfigError(f"bad number in the environment: {err}") from err
        return Config(
            rpc_url=e.get("SEKISHO_RPC_URL", "").strip() or Config.rpc_url,
            deployment=deployment_path(e.get("SEKISHO_DEPLOYMENT", "").strip() or "anvil"),
            backend=backend,
            keys=keys,
            work_dir=work,
            journal=_path(e, "SEKISHO_JOURNAL") or work / "journal.jsonl",
            manifest=_path(e, "SEKISHO_MANIFEST") or Config.manifest,
            artifacts_dir=_path(e, "SEKISHO_ARTIFACTS_DIR") or Config.artifacts_dir,
            cp_verify=_path(e, "SEKISHO_CP_VERIFY"),
            fp_config_dir=_path(e, "SEKISHO_FP_CONFIG_DIR"),
            fp_ivk_dir=_path(e, "SEKISHO_FP_IVK_DIR"),
            commitment_id=commitment,
            verify_threads=threads,
            cp_prove=_path(e, "SEKISHO_CP_PROVE"),
            fp_isk_dir=_path(e, "SEKISHO_FP_ISK_DIR"),
            fp_public_seed=_path(e, "SEKISHO_FP_PUBLIC_SEED"),
            wrapper_host=_path(e, "SEKISHO_WRAPPER_HOST") or Config.wrapper_host,
            cpv_elf=_path(e, "SEKISHO_CPV_ELF") or Config.cpv_elf,
            agg_elf=_path(e, "SEKISHO_AGG_ELF") or Config.agg_elf,
            wrap_prove=e.get("SEKISHO_WRAP_PROVE", "") == "1",
            wrap_stage_gas_limit=limits[0],
            wrap_agg_gas_limit=limits[1],
            wrap_max_price_per_pgu=limits[2],
            status_port=port,
            poll_seconds=poll,
        )

    def with_overrides(self, **changes: object) -> Config:
        """A copy with some fields changed (command line flags)."""
        return replace(self, **changes)  # type: ignore[arg-type]

    def key(self, role: str, chain_id: int) -> str:
        """The private key for `role` (submitter, operator, council).

        From the environment; on Anvil only, Anvil's public dev key for the role. Refuses an Anvil dev
        key on any other chain.
        """
        key = self.keys.get(role)
        if key is not None:
            if chain_id != ANVIL_CHAIN_ID and key.lower() in ANVIL_KEYS:
                raise ConfigError(f"the {role} key is a public Anvil dev key; refused on chain {chain_id}")
            return key
        if chain_id == ANVIL_CHAIN_ID:
            return ANVIL_KEYS[ANVIL_ROLE_INDEX[role]]
        var = f"SEKISHO_{role.upper()}_KEY"
        raise ConfigError(f"set {var} in the environment: chain {chain_id} is not Anvil")
