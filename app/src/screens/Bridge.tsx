import { useState } from 'react';
import { useReadContracts } from 'wagmi';
import { isAddress, isHex, keccak256, parseUnits, toBytes, type Address, type Hex } from 'viem';
import d1 from '@fixtures/scenarios/D1.json';
import d2 from '@fixtures/scenarios/D2.json';
import { mockRollupBridgeAbi, mockTokenAbi, sekishoGateAbi } from '../generated/abis';
import { useApp } from '../state/app';
import { useFeed, type TokenInfo } from '../state/feed';
import { formatAmount } from '../lib/format';
import { ActionButton, IdLink, Note } from '../components/common';
import { ROLE_LABELS } from '../devnet/accounts';

function BalanceTable({ tokens }: { tokens: TokenInfo[] }) {
  const { cfg } = useApp();
  const feed = useFeed();
  const d = cfg.deployment;
  const contracts = tokens.flatMap((t) => [
    { address: t.address, abi: mockTokenAbi, functionName: 'balanceOf', args: [d.bridge] } as const,
    { address: d.bridge, abi: mockRollupBridgeAbi, functionName: 'totalDeposited', args: [t.address] } as const,
    { address: d.bridge, abi: mockRollupBridgeAbi, functionName: 'totalPaidOut', args: [t.address] } as const,
    { address: d.gate, abi: sekishoGateAbi, functionName: 'outflow24h', args: [t.address] } as const,
    { address: d.gate, abi: sekishoGateAbi, functionName: 'fastOutflow24h', args: [t.address] } as const,
  ]);
  const { data } = useReadContracts({ contracts, blockNumber: feed.blockNumber, query: { enabled: feed.blockNumber !== undefined } });
  const capBps = BigInt(feed.params?.fastCapBps ?? 0);
  return (
    <table data-testid="bridge-balances">
      <thead>
        <tr>
          <th>Token</th>
          <th>Bridge balance</th>
          <th>Total deposited</th>
          <th>Total paid out</th>
          <th>Queued outflow, 24h</th>
          <th>Fast-path outflow, 24h</th>
          <th>Fast-path cap, 24h</th>
        </tr>
      </thead>
      <tbody>
        {tokens.map((t, i) => {
          const v = (k: number) => data?.[i * 5 + k]?.result as bigint | undefined;
          const fmt = (x?: bigint) => (x === undefined ? '...' : formatAmount(x, t.decimals));
          const bal = v(0);
          return (
            <tr key={t.address} data-testid={`balance-${t.symbol}`}>
              <td>{t.symbol}</td>
              <td data-testid={`bridge-balance-${t.symbol}`}>{fmt(bal)}</td>
              <td>{fmt(v(1))}</td>
              <td>{fmt(v(2))}</td>
              <td>{fmt(v(3))}</td>
              <td>{fmt(v(4))}</td>
              <td>{bal === undefined ? '...' : `${fmt((bal * capBps) / 10_000n)} (${Number(capBps) / 100}% of the balance)`}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function randomRecipient(): Address {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return `0x${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}` as Address;
}

function randomL2Hash(): Hex {
  return keccak256(toBytes(`sekisho l2 tx ${Date.now()} ${Math.random()}`));
}

export function BridgeScreen() {
  const { devnet } = useApp();
  const feed = useFeed();
  const tokens = feed.tokens;
  const [depToken, setDepToken] = useState(0);
  const [depAmount, setDepAmount] = useState('10');
  const [wToken, setWToken] = useState(0);
  const [wAmount, setWAmount] = useState('1.5');
  const [wRecipient, setWRecipient] = useState<string>(() => randomRecipient());
  const [wL2, setWL2] = useState<string>(() => randomL2Hash());
  const [lastId, setLastId] = useState<bigint>();

  const dt = tokens[depToken];
  const wt = tokens[wToken];
  const wValid = wt && isAddress(wRecipient) && isHex(wL2) && wL2.length === 66 && Number(wAmount) > 0;

  return (
    <section>
      <h1>Bridge</h1>
      <p>
        The mock rollup bridge holds deposits. Funds leave only through the gate. An operator posts withdrawals as if the rollup had
        finalised them; in scenario D2 that operator key is stolen.
      </p>
      <BalanceTable tokens={tokens} />
      <Note>Read from the chain at block {feed.blockNumber?.toString() ?? '...'}. Amounts in token units (mWETH: 18 decimals, mUSDC: 6).</Note>

      {!devnet ? (
        <p className="muted">Deposits and operator withdrawals from the browser are available on the Anvil devnet only.</p>
      ) : (
        <div className="forms">
          <form className="card" onSubmit={(e) => e.preventDefault()}>
            <h2>Deposit</h2>
            <p className="muted">Mints mock tokens to {ROLE_LABELS.depositor}, approves the bridge, and deposits.</p>
            <label>
              Token
              <select value={depToken} onChange={(e) => setDepToken(Number(e.target.value))} data-testid="deposit-token">
                {tokens.map((t, i) => (
                  <option key={t.address} value={i}>
                    {t.symbol}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Amount
              <input value={depAmount} onChange={(e) => setDepAmount(e.target.value)} data-testid="deposit-amount" />
            </label>
            <ActionButton
              label="Deposit"
              kind="primary"
              testId="deposit-submit"
              disabled={!dt || !(Number(depAmount) > 0)}
              run={() => devnet.deposit(dt.address, parseUnits(depAmount, dt.decimals))}
            />
          </form>

          <form className="card" onSubmit={(e) => e.preventDefault()}>
            <h2>Request a withdrawal (operator)</h2>
            <p className="muted">
              Sent as {ROLE_LABELS.operator}. The bridge queues it in the gate, which computes its features from contract state.
            </p>
            <div className="presets">
              <button
                type="button"
                onClick={() => {
                  setWToken(0);
                  setWAmount('1.5');
                  setWRecipient(d1.withdrawals[0].recipient);
                  setWL2(d1.withdrawals[0].l2_tx_hash);
                }}
              >
                D1 inputs
              </button>
              <button
                type="button"
                onClick={() => {
                  setWToken(0);
                  setWAmount('150');
                  setWRecipient(d2.withdrawals[0].recipient);
                  setWL2(d2.withdrawals[0].l2_tx_hash);
                }}
              >
                One D2 drain withdrawal
              </button>
              <button
                type="button"
                onClick={() => {
                  setWRecipient(randomRecipient());
                  setWL2(randomL2Hash());
                }}
              >
                New recipient
              </button>
            </div>
            <label>
              Token
              <select value={wToken} onChange={(e) => setWToken(Number(e.target.value))} data-testid="withdraw-token">
                {tokens.map((t, i) => (
                  <option key={t.address} value={i}>
                    {t.symbol}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Amount
              <input value={wAmount} onChange={(e) => setWAmount(e.target.value)} data-testid="withdraw-amount" />
            </label>
            <label>
              L1 recipient
              <input value={wRecipient} onChange={(e) => setWRecipient(e.target.value)} data-testid="withdraw-recipient" />
            </label>
            <label>
              L2 transaction hash
              <input value={wL2} onChange={(e) => setWL2(e.target.value)} />
            </label>
            <ActionButton
              label="Post withdrawal"
              kind="primary"
              testId="withdraw-submit"
              disabled={!wValid}
              run={async () => {
                const { id } = await devnet.requestWithdrawal(wt.address, parseUnits(wAmount, wt.decimals), wRecipient as Address, wL2 as Hex);
                setLastId(id);
              }}
            />
            {lastId !== undefined && (
              <p data-testid="withdraw-result">
                Queued as withdrawal <IdLink id={lastId} />. It waits for a verdict; see the Monitor.
              </p>
            )}
          </form>
        </div>
      )}
    </section>
  );
}
