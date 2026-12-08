"""Tests for the feature reference model (SPEC § 2.2)."""

from __future__ import annotations

from sekisho.features_ref import BPS_MAX, GateFeatureModel, bps

H = 3600
T0 = 1_796_126_400  # an hour boundary


def model() -> GateFeatureModel:
    m = GateFeatureModel(token_index={"WETH": 0, "USDC": 1})
    m.deposit("WETH", 1_000)
    m.deposit("USDC", 10_000)
    return m


def test_bps_clamps() -> None:
    assert bps(1, 0) == BPS_MAX
    assert bps(0, 0) == BPS_MAX
    assert bps(5, 1_000) == 50
    assert bps(10_000, 1_000) == BPS_MAX  # over 100%
    assert bps(1_000, 1_000) == 10_000


def test_first_withdrawal() -> None:
    f = model().queue("WETH", 15, "0xA", T0 + 10)
    assert (f.token_index, f.amount_bps, f.outflow_1h_bps) == (0, 150, 150)
    assert (f.outflow_24h_bps, f.count_1h) == (150, 1)
    assert f.new_recipient


def test_same_hour_accumulates_and_recipient_seen() -> None:
    m = model()
    m.queue("WETH", 10, "0xA", T0 + 1)
    f = m.queue("WETH", 20, "0xa", T0 + 100)
    assert (f.amount_bps, f.outflow_1h_bps, f.outflow_24h_bps, f.count_1h) == (200, 300, 300, 2)
    assert not f.new_recipient


def test_count_is_global_outflow_per_token() -> None:
    m = model()
    m.queue("WETH", 10, "0xA", T0 + 1)
    f = m.queue("USDC", 100, "0xB", T0 + 2)
    assert (f.token_index, f.outflow_1h_bps, f.count_1h) == (1, 100, 2)


def test_hour_rollover_and_24h_window() -> None:
    m = model()
    m.queue("WETH", 10, "0xA", T0)
    f = m.queue("WETH", 20, "0xB", T0 + H)
    assert (f.outflow_1h_bps, f.outflow_24h_bps, f.count_1h) == (200, 300, 1)
    f = m.queue("WETH", 1, "0xC", T0 + 23 * H)
    assert f.outflow_24h_bps == 310
    f = m.queue("WETH", 1, "0xD", T0 + 24 * H)  # the T0 bucket leaves the window and is overwritten
    assert f.outflow_24h_bps == 220
    assert f.outflow_1h_bps == 10


def test_stale_bucket_reads_zero() -> None:
    m = model()
    m.queue("WETH", 100, "0xA", T0)
    f = m.queue("WETH", 1, "0xB", T0 + 48 * H)  # same slot, two days later
    assert (f.outflow_1h_bps, f.outflow_24h_bps) == (10, 10)


def test_zero_balance() -> None:
    m = GateFeatureModel(token_index={"WETH": 0})
    f = m.queue("WETH", 1, "0xA", T0)
    assert (f.amount_bps, f.outflow_1h_bps, f.outflow_24h_bps) == (BPS_MAX,) * 3


def test_count_clamps() -> None:
    m = model()
    m.deposit("WETH", 10**30)
    f = None
    for i in range(10_005):
        f = m.queue("WETH", 1, f"0x{i:x}", T0 + 5)
    assert f is not None and f.count_1h == 9_999
