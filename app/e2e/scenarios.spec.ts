// D1 to D4 from the Scenarios screen, with outcomes checked in Monitor, Council, Inspector and Bridge.
// The devnet uses MockVerifier: every verdict is a mock stand-in, and the app must never call it verified by proof.
import { expect, test, type Page } from '@playwright/test';

const APP = () => process.env.APP_URL ?? 'http://127.0.0.1:5173/';

/** With E2E_SCREENSHOTS=<dir>, save full-page screenshots at key points (for a visual check). */
async function snap(page: Page, name: string) {
  const dir = process.env.E2E_SCREENSHOTS;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
}

async function go(page: Page, hash: string) {
  await page.goto(`${APP()}${hash}`);
}

async function runScenario(page: Page, id: string) {
  await go(page, '#/scenarios');
  await page.getByTestId(`run-${id}`).click();
  await expect(page.getByTestId(`state-${id}`)).toHaveText('passed', { timeout: 120_000 });
}

async function expectRow(page: Page, id: number, status: RegExp, verdict?: RegExp) {
  await go(page, '#/monitor');
  await expect(page.getByTestId(`status-${id}`)).toHaveText(status);
  if (verdict) await expect(page.getByTestId(`verdict-${id}`)).toHaveText(verdict);
}

test.describe.configure({ mode: 'serial' });

test('D1 to D4 on the Anvil devnet with the mock route', async ({ page }) => {
  page.on('pageerror', (err) => console.log(`page error: ${err.message}`));

  // The app loads the devnet deployment and labels the mock route.
  await go(page, '#/monitor');
  await expect(page.getByTestId('mock-banner')).toContainText('not verified by proof');
  await expect(page.getByTestId('monitor-empty')).toBeVisible();

  // ---------------------------------------------------------------- D1: CLEAN, fast path
  await runScenario(page, 'D1');
  await expect(page.getByTestId('scenario-D1')).toContainText('Request hash for CLEAN equals fixtures/scenarios/D1.json');
  await expectRow(page, 1, /Released\s*fast/, /Clean \(CLEAN\)\s*mock: no proof checked/);
  await expect(page.locator('.route-proof')).toHaveCount(0);

  await go(page, '#/inspector/1');
  await expect(page.getByTestId('inspector-title')).toContainText('Released');
  await expect(page.getByTestId('check-request-hash')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('check-claim-digest')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('check-features')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('check-verdict')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('check-domain')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('fixture-match')).toContainText('fixtures/scenarios/D1.json, withdrawal 1, CLEAN');
  await expect(page.getByTestId('request-hash')).toHaveText('0x4d4f5ff369e6ea56a16f55724c53ad948331dbe9640c2a7dd46e7af223f263a2');
  await expect(page.getByTestId('model-placeholder')).toBeVisible();
  await expect(page.getByTestId('proof-box-mock')).toContainText('No proof was checked');
  await expect(page.getByTestId('inspector-verification-tx')).toContainText('MockVerifier, which checks no proof');
  // The scenario code chose CLEAN on the mock route: the model is not credited with it.
  await expect(page.getByTestId('inspector-verdict')).toContainText('prompt word: CLEAN; chosen by the mock stand-in, no model ran');
  await expect(page.getByTestId('inspector-verdict')).not.toContainText("model's word");
  await expect(page.getByTestId('decoded-prompt')).toContainText('amount_bps: 00015');
  await expect(page.getByTestId('seg-verdict')).toHaveText('CLEAN');
  await expect(page.getByTestId('seg-withdrawalId')).toHaveText('00000000000000000001');
  await expect(page.locator('.route-proof')).toHaveCount(0);
  await snap(page, 'inspector-1');

  // ---------------------------------------------------------------- D2: FLAG on each, 7-day lock, council acts
  await runScenario(page, 'D2');
  for (const id of [2, 3, 4, 5, 6]) await expectRow(page, id, /Locked\s*suspicious/, /Suspicious \(FLAG\)\s*mock: no proof checked/);

  await go(page, '#/inspector/2');
  await expect(page.getByTestId('seg-verdict')).toHaveText('FLAG');
  await expect(page.getByTestId('check-request-hash')).toHaveAttribute('data-ok', 'true');

  await go(page, '#/council');
  await expect(page.getByTestId('council-row-2')).toBeVisible();
  await snap(page, 'council');
  await expect(page.getByTestId('pending-config')).toHaveText('None pending.');
  await page.getByTestId('cancel-2').click();
  await expect(page.getByTestId('council-row-2')).toHaveCount(0);
  await page.getByTestId('release-3').click();
  await expect(page.getByTestId('council-row-3')).toHaveCount(0);
  await expectRow(page, 2, /Cancelled/);
  await expectRow(page, 3, /Released\s*council/);

  // ---------------------------------------------------------------- D3: bad proofs refused, no state change
  await runScenario(page, 'D3');
  for (const key of ['other-withdrawal', 'wrong-model', 'wrong-verdict', 'tampered-proof']) {
    await expect(page.getByTestId(`d3-attempt-${key}`)).toHaveAttribute('data-refused', 'true');
    await expect(page.getByTestId(`d3-status-${key}`)).toHaveText('reverted');
    await expect(page.getByTestId(`d3-error-${key}`)).toHaveText('ProofRejected');
  }
  await expect(page.getByTestId('d3-attempt-other-withdrawal')).toContainText('withdrawalId');
  await expect(page.getByTestId('d3-attempt-wrong-verdict')).toContainText('differ in: verdict');
  await expect(page.getByTestId('d3-attempt-wrong-model')).toContainText('modelId (differs)');
  await snap(page, 'scenarios-d3');
  await expectRow(page, 7, /Pending/, /none yet/);
  // With no verdict, the proof box says nothing was verified, whatever the epoch's route.
  await go(page, '#/inspector/7');
  await expect(page.getByTestId('proof-box-none')).toContainText('No verdict yet: nothing has been verified');
  await expect(page.getByTestId('proof-box-verified')).toHaveCount(0);

  // ---------------------------------------------------------------- D4: prover offline, escalate, then finalize
  await runScenario(page, 'D4');
  await expect(page.getByTestId('scenario-D4')).toContainText('(reason timeout)');
  await expectRow(page, 9, /Locked\s*timeout/, /none yet/);
  await expect(page.getByTestId('timer-9')).toContainText('unlock in 6d 22h');

  await go(page, '#/scenarios');
  await page.getByTestId('continue-D4').click();
  await expect(page.getByTestId('state-D4')).toHaveText('passed', { timeout: 120_000 });
  await expectRow(page, 9, /Released\s*timelock/);

  // The D3 withdrawal is past GRACE now (D4 moved the clock): anyone can escalate it from the Monitor.
  await go(page, '#/monitor');
  await expect(page.getByTestId('timer-7')).toHaveText('grace over: escalate');
  await page.getByTestId('escalate-7').click();
  await expect(page.getByTestId('status-7')).toHaveText(/Locked\s*timeout/);

  // ---------------------------------------------------------------- Bridge balances follow the payouts
  // WETH: 1,000 seeded - 1.5 (D1, fast path) - 150 (D2 #3, council release). USDC: 2,500,000 - 2,000 (D4, timelock).
  await go(page, '#/bridge');
  await expect(page.getByTestId('bridge-balance-mWETH')).toHaveText('848.5');
  await expect(page.getByTestId('bridge-balance-mUSDC')).toHaveText('2,498,000');

  // Deposit from the Bridge screen (Anvil account 3), then post a withdrawal as the operator (Anvil account 2).
  await page.getByTestId('deposit-amount').fill('10');
  await page.getByTestId('deposit-submit').click();
  await expect(page.getByTestId('bridge-balance-mWETH')).toHaveText('858.5');
  await page.getByTestId('withdraw-amount').fill('2');
  await page.getByTestId('withdraw-submit').click();
  await expect(page.getByTestId('withdraw-result')).toContainText('#10');
  await snap(page, 'bridge');
  await expectRow(page, 10, /Pending/, /none yet/);
  await expect(page.locator('.route-proof')).toHaveCount(0);
  await snap(page, 'monitor');
  await go(page, '#/scenarios');
  await snap(page, 'scenarios');
});
