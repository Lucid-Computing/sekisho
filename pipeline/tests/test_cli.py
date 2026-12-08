"""cli.py and config.py: arguments, environment, refusals. The commands against a devnet run in
test_e2e.py."""

from __future__ import annotations

from pathlib import Path

import pytest

from sekisho.cli import main, parser
from sekisho.codec import REPO_ROOT
from sekisho.config import ANVIL_KEYS, Config, ConfigError


def test_parser_commands() -> None:
    p = parser()
    a = p.parse_args(["replay", "D2"])
    assert a.scenario == "D2"
    a = p.parse_args(["--backend", "fixtures", "prove", "--withdrawal", "5", "--no-submit"])
    assert (a.backend, a.withdrawal, a.no_submit) == ("fixtures", 5, True)
    a = p.parse_args(["run", "--once", "--no-status"])
    assert a.once and a.no_status
    with pytest.raises(SystemExit):
        p.parse_args(["replay", "D5"])
    with pytest.raises(SystemExit):
        p.parse_args(["--backend", "tee", "status"])


def test_missing_deployment_exits_2(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["--deployment", str(tmp_path / "none.json"), "status"]) == 2
    assert "no deployment JSON" in capsys.readouterr().err


def test_bad_environment_exits_2(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    monkeypatch.setenv("SEKISHO_BACKEND", "signer")
    assert main(["status"]) == 2
    assert "SEKISHO_BACKEND" in capsys.readouterr().err


def test_config_from_env(tmp_path: Path) -> None:
    cfg = Config.from_env(
        {
            "SEKISHO_RPC_URL": "http://node:8545",
            "SEKISHO_BACKEND": "fixtures",
            "SEKISHO_WORK_DIR": str(tmp_path),
            "SEKISHO_COMMITMENT_ID": "0x" + "AB" * 32,
            "SEKISHO_WRAP_PROVE": "1",
            "SEKISHO_SUBMITTER_KEY": "0x" + "02" * 32,
        }
    )
    assert cfg.rpc_url == "http://node:8545" and cfg.backend == "fixtures"
    assert cfg.journal == tmp_path / "journal.jsonl"
    assert cfg.commitment_id == "ab" * 32 and cfg.wrap_prove
    assert Config.from_env({}).wrap_prove is False
    with pytest.raises(ConfigError, match="64 hex"):
        Config.from_env({"SEKISHO_COMMITMENT_ID": "abc"})


def test_deployment_is_read_as_the_app_reads_it(tmp_path: Path) -> None:
    """SEKISHO_DEPLOYMENT: a name under deployments/ or a .json path, as in app/vite.config.ts."""
    deployments = REPO_ROOT / "deployments"
    assert Config.from_env({}).deployment == deployments / "anvil.json"
    assert Config.from_env({"SEKISHO_DEPLOYMENT": "sepolia"}).deployment == deployments / "sepolia.json"
    path = tmp_path / "x.json"
    assert Config.from_env({"SEKISHO_DEPLOYMENT": str(path)}).deployment == path.resolve()


def test_keys_come_from_the_environment_and_anvil_keys_stay_on_anvil() -> None:
    cfg = Config.from_env({})
    assert cfg.key("submitter", 31337) == ANVIL_KEYS[4]
    assert cfg.key("council", 31337) == ANVIL_KEYS[1]
    with pytest.raises(ConfigError, match="SEKISHO_SUBMITTER_KEY"):
        cfg.key("submitter", 11155111)
    own = Config.from_env({"SEKISHO_SUBMITTER_KEY": "0x" + "02" * 32})
    assert own.key("submitter", 11155111) == "0x" + "02" * 32
    dev = Config.from_env({"SEKISHO_SUBMITTER_KEY": ANVIL_KEYS[0]})
    with pytest.raises(ConfigError, match="public Anvil dev key"):
        dev.key("submitter", 11155111)
