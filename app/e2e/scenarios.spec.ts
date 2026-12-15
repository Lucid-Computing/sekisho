// The app on the Anvil devnet, mock route, in a real browser. First D1 to D4 from the Runs page, with their
// outcomes read in Activity and on a withdrawal's details. Then the page's own paths, one withdrawal each: a
// stand-in CLEAN released, a stand-in FLAG held and cancelled, a stand-in CLEAN over the fast path's cap, no
// stand-in at all (escalate, then finalize), the wallet menu, and the two screens of depth.
// The devnet uses MockVerifier: every word is a stand-in's, and the app must never show it as verified.
// The tests share one devnet and run in order: the scenarios need a fresh chain, and they move its clock.
import { expect, test, type Page } from '@playwright/test';

const APP = () => process.env.APP_URL ?? 'http://127.0.0.1:5173/';

/** With E2E_SCREENSHOTS=<dir>, save screenshots at key points (for a visual check). */
async function snap(page: Page, name: string) {
  const dir = process.env.E2E_SCREENSHOTS;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}

/** Anything the page logs as an error fails the test that saw it. */
function watch(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`page error: ${err.message}`));
  page.on('console', (m) => m.type() === 'error' && errors.push(`console error: ${m.text()}`));
  return errors;
}

const no = (id: number) => `No. ${String(id).padStart(2, '0')}`;

/** What the stage draws (the engine's own state, exposed by the page as window.__stage). */
interface StageState {
  door: { open: number; bolt: number; seal: boolean; verified: boolean };
  /** `red`: 0 to 1, how far the packet has turned red (held). */
  sprites: { id: string; at: string; phase: string; red: number }[];
}
const stageOf = (page: Page) => page.evaluate(() => (globalThis as unknown as { __stage?: () => StageState }).__stage?.());

async function go(page: Page, hash = '') {
  await page.goto(`${APP()}${hash}`);
}

/** The page, read from the chain: the widget is up and the form shows the vault. */
async function openPage(page: Page) {
  await go(page);
  await expect(page.getByTestId('widget')).toHaveAttribute('data-step', '1');
  await expect(page.getByTestId('vault-balance')).toHaveText(/\d/);
}

async function connect(page: Page) {
  await expect(page.getByTestId('foot')).toHaveText('Connect wallet');
  await page.getByTestId('foot').click();
  await expect(page.getByTestId('connect-dialog')).toBeVisible();
  await page.getByTestId('wallet-demo').click();
  await expect(page.getByTestId('wallet')).toBeVisible();
}

/** Type an amount and request it. Returns the number the gate gives the withdrawal. */
async function request(page: Page, amount: string): Promise<number> {
  const id = Number(await page.getByTestId('activity-count').innerText()) + 1;
  await page.getByTestId('amount').fill(amount);
  await expect(page.getByTestId('foot')).toHaveText('Request withdrawal');
  await page.getByTestId('foot').click();
  await expect(page.getByTestId('widget')).toHaveAttribute('data-step', '2');
  // The mock route has no chat with a model: pick the mock verdict directly.
  await expect(page.getByTestId('standin')).toContainText('Pick a verdict');
  await expect(page.getByTestId('thread')).toHaveCount(0);
  return id;
}

/** Choose the mock verdict, pass the proof step (there is no proof), send the verdict. */
async function standIn(page: Page, word: 'CLEAN' | 'FLAG') {
  await page.getByTestId(`word-${word}`).click();
  await expect(page.getByTestId('widget')).toHaveAttribute('data-step', '3');
  await expect(page.getByTestId('no-proof')).toContainText('MockVerifier is active here');
  // No proof, so no Succinct mark.
  await expect(page.locator('.succ')).toHaveCount(0);
  await expect(page.getByTestId('foot')).toHaveText(word === 'CLEAN' ? 'Withdraw' : 'Submit to gate');
  await page.getByTestId('foot').click();
  await expect(page.getByTestId('widget')).toHaveAttribute('data-step', '4');
}

/** On the mock route nothing is ever shown as verified: no mark, no yellow, and the gate's card says why. */
async function expectNotVerified(page: Page) {
  await expect(page.getByTestId('gate')).toContainText('Accepted on mock (no proof checked)');
  await expect(page.getByTestId('verified')).toHaveCount(0);
  await expect(page.locator('.wg .yl')).toHaveCount(0);
  await expect(page.locator('.wg .gcd.ver')).toHaveCount(0);
  const stage = await stageOf(page);
  expect(stage?.door.verified).toBe(false);
  expect(stage?.door.seal).toBe(false);
}

/** The row of a withdrawal in Activity. Opens the panel if it is closed. */
async function activityRow(page: Page, id: number) {
  if ((await page.getByTestId('activity').count()) === 0) await page.getByTestId('activity-toggle').click();
  return page.getByTestId(`arow-${id}`);
}

async function closeActivity(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('activity')).toHaveCount(0);
}

async function runScenario(page: Page, id: string) {
  await go(page, '#/runs');
  await page.getByTestId(`run-${id}`).click();
  await expect(page.getByTestId(`state-${id}`)).toHaveText('passed', { timeout: 120_000 });
}

test.describe.configure({ mode: 'serial' });

test('D1 to D4 from the Runs page, on the mock route', async ({ page }) => {
  const errors = watch(page);

  // A fresh devnet: nothing at the gate, and the page says where it is and that no model stands behind it.
  await openPage(page);
  await expect(page.getByTestId('net')).toHaveText('Anvil devnet');
  await expect(page.getByTestId('activity-count')).toHaveText('0');
  await expect(page.locator('.wg .stp[data-s="2"]')).toContainText('Mock');
  await expect(page.getByTestId('vault-balance')).toHaveText('1,000');

  // ---------------------------------------------------------------- D1: CLEAN, fast path
  await runScenario(page, 'D1');
  await expect(page.getByTestId('scenario-D1')).toContainText('Request hash for CLEAN equals fixtures/scenarios/D1.json');
  await expect(await activityRow(page, 1)).toContainText(/1\.5 mWETH\s*CLEAN\s*Released/);
  await closeActivity(page);

  await go(page, '#/pass/1');
  await expect(page.getByTestId('inspector-title')).toContainText(no(1));
  await expect(page.getByTestId('inspector-title')).toContainText('Released');
  await expect(page.getByTestId('status-1')).toHaveText('Released');
  await expect(page.getByTestId('verdict-1')).toHaveText(/Mock verdict\s*CLEAN\s*no proof checked/i);
  // Open disclosures to verify local checks, hashes, prompt, and epoch.
  await page.getByText('Local checks').click();
  await expect(page.getByTestId('check-request-hash')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('check-claim-digest')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('check-features')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('check-verdict')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('check-domain')).toHaveAttribute('data-ok', 'true');
  await page.getByText('Claim & hashes').click();
  await expect(page.getByTestId('fixture-match')).toContainText('fixtures/scenarios/D1.json (#1, CLEAN)');
  await expect(page.getByTestId('request-hash')).toHaveText('0x4d4f5ff369e6ea56a16f55724c53ad948331dbe9640c2a7dd46e7af223f263a2');
  await page.getByTestId('epoch-more').locator('summary').click();
  await expect(page.getByTestId('model-placeholder')).toBeVisible();
  await expect(page.getByTestId('proof-box-mock')).toContainText('No proof checked');
  await expect(page.getByTestId('inspector-verification-tx')).toContainText('mock · no proof checked');
  // The scenario code chose CLEAN on the mock route: the model is not credited with it.
  await expect(page.getByTestId('inspector-verdict')).toContainText('CLEAN (mock · no model ran)');
  await expect(page.getByTestId('inspector-verdict')).not.toContainText('model verdict');
  await page.getByText('Decoded prompt').click();
  await expect(page.getByTestId('decoded-prompt')).toContainText('amount_bps: 00015');
  await expect(page.getByTestId('seg-verdict')).toHaveText('CLEAN');
  await expect(page.getByTestId('seg-withdrawalId')).toHaveText('00000000000000000001');
  // Token forge is open by default and flips the claim digest live.
  await expect(page.getByTestId('trial-state')).toHaveText('Matches on-chain claim');
  await page.getByRole('button', { name: 'Flip verdict' }).click();
  await expect(page.getByTestId('trial-state')).toHaveText('Mismatch (gate reverts with ProofRejected)');
  await expect(page.locator('.route-proof')).toHaveCount(0);
  await expect(page.locator('[data-proof="true"]')).toHaveCount(0);
  await snap(page, 'details-1');

  // ---------------------------------------------------------------- D2: FLAG on each, 7-day lock, council acts
  await runScenario(page, 'D2');
  for (const id of [2, 3, 4, 5, 6]) await expect(await activityRow(page, id)).toContainText(/150 mWETH\s*FLAG\s*Held\s*suspicious/);
  await snap(page, 'activity-d2');
  // Council actions require switching to the council account first.
  await expect(page.getByTestId('cancel-2')).toHaveCount(0);
  await page.getByTestId('switch-council-2').click();
  await expect(page.getByTestId('wallet')).toContainText('Council');
  await page.getByTestId('cancel-2').click();
  await expect(page.getByTestId('arow-2')).toContainText('Cancelled');
  await page.getByTestId('release-3').click();
  await expect(page.getByTestId('arow-3')).toContainText('Released (council)');
  await expect(page.getByTestId('cancel-2')).toHaveCount(0);
  await expect(page.getByTestId('release-3')).toHaveCount(0);
  await closeActivity(page);

  await go(page, '#/pass/2');
  await page.getByText('Decoded prompt').click();
  await expect(page.getByTestId('seg-verdict')).toHaveText('FLAG');
  await page.getByText('Local checks').click();
  await expect(page.getByTestId('check-request-hash')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('status-2')).toHaveText('Cancelled');

  // ---------------------------------------------------------------- D3: bad proofs refused, no state change
  await runScenario(page, 'D3');
  for (const key of ['other-withdrawal', 'wrong-model', 'wrong-verdict', 'tampered-proof']) {
    await expect(page.getByTestId(`d3-attempt-${key}`)).toHaveAttribute('data-refused', 'true');
    await expect(page.getByTestId(`d3-status-${key}`)).toHaveText('reverted');
    await expect(page.getByTestId(`d3-error-${key}`)).toHaveText('ProofRejected');
  }
  await expect(page.getByTestId('d3-attempt-other-withdrawal')).toContainText('withdrawalId');
  await expect(page.getByTestId('d3-attempt-wrong-verdict')).toContainText('Differs in: verdict');
  await expect(page.getByTestId('d3-attempt-wrong-model')).toContainText('modelId (differs)');
  await snap(page, 'runs-d3');
  // The refused withdrawal has no word and still waits.
  const seven = await activityRow(page, 7);
  await expect(seven).toContainText('Queued');
  await expect(seven).not.toContainText(/CLEAN|FLAG/);
  await closeActivity(page);
  // With no verdict, the proof box says nothing was verified, whatever the epoch's route.
  await go(page, '#/pass/7');
  await expect(page.getByTestId('status-7')).toHaveText('Pending');
  await expect(page.getByTestId('verdict-7')).toContainText('Pending');
  await expect(page.getByTestId('proof-box-none')).toContainText('No verdict yet');
  await expect(page.getByTestId('proof-box-verified')).toHaveCount(0);

  // ---------------------------------------------------------------- D4: prover offline, escalate, then finalize
  await runScenario(page, 'D4');
  await expect(page.getByTestId('scenario-D4')).toContainText('(reason timeout)');
  const nine = await activityRow(page, 9);
  await expect(nine).toContainText(/Held\s*timeout/);
  await expect(nine).not.toContainText(/CLEAN|FLAG/);
  await closeActivity(page);
  await go(page, '#/pass/9');
  await expect(page.getByTestId('status-9')).toHaveText(/Held\s*timeout/);
  await expect(page.getByTestId('timer-9')).toContainText('unlocks in 6d 22h');

  await go(page, '#/runs');
  await page.getByTestId('continue-D4').click();
  await expect(page.getByTestId('state-D4')).toHaveText('passed', { timeout: 120_000 });
  await expect(await activityRow(page, 9)).toContainText('Finalized');

  // The D3 withdrawal is past the grace hour now (D4 moved the clock): anyone can escalate it from Activity.
  await expect(page.getByTestId('arow-7')).toContainText('Grace ended');
  await page.getByTestId('escalate-7').click();
  await expect(page.getByTestId('arow-7')).toContainText(/Held\s*timeout/);
  await closeActivity(page);

  // The vault follows the payouts: 1,000 mWETH seeded, less 1.5 (D1, fast path) and 150 (No. 03, council release).
  await openPage(page);
  await expect(page.getByTestId('vault-balance')).toHaveText('848.5');
  expect(errors).toEqual([]);
});

test('a stand-in CLEAN is released, and nothing says Verified', async ({ page }) => {
  const errors = watch(page);
  await openPage(page);
  // Nothing can be asked before a wallet is connected.
  await expect(page.getByTestId('amount')).toBeDisabled();
  await connect(page);
  await expect(page.getByTestId('amount')).toBeEnabled();
  await expect(page.getByTestId('wallet-balance')).toContainText('Balance');
  const held = (await page.getByTestId('wallet-balance').locator('b').innerText()).replace(/,/g, '');

  await page.getByTestId('amount').fill('1.5');
  // The cap line: this amount over 5% of the vault (848.5 mWETH). D1's fast release is more than 24 clock hours old.
  await expect(page.getByTestId('cap-line')).toHaveText(/^\s*1\.5 \/ 42\.425 mWETH$/);
  const id = await request(page, '1.5');
  await snap(page, 'page-stand-in');
  await standIn(page, 'CLEAN');
  await expect(page.getByTestId('outcome')).toHaveText('Released 1.5 mWETH to wallet');
  await expect(page.getByTestId('gate')).toContainText(`${no(id)} · 1.5 mWETH`);
  await expect(page.getByTestId('gate')).toContainText('None (mock)');
  await expectNotVerified(page);
  await snap(page, 'page-clean-released');

  const row = await activityRow(page, id);
  await expect(row).toContainText(/1\.5 mWETH\s*CLEAN\s*Released/);
  await expect(row.locator('.wd')).toHaveAttribute('title', 'Route mock · no proof checked');
  await closeActivity(page);

  // The money moved: out of the vault, into the wallet.
  await expect(page.getByTestId('foot')).toHaveText('New withdrawal');
  await page.getByTestId('foot').click();
  await expect(page.getByTestId('widget')).toHaveAttribute('data-step', '1');
  await expect(page.getByTestId('vault-balance')).toHaveText('847');
  await expect(page.getByTestId('wallet-balance').locator('b')).toHaveText(String(Number(held) + 1.5));
  expect(errors).toEqual([]);
});

test('a stand-in FLAG is held, reason suspicious, and the council cancels it', async ({ page }) => {
  const errors = watch(page);
  await openPage(page);
  await connect(page);
  const id = await request(page, '2');
  await standIn(page, 'FLAG');
  await expect(page.getByTestId('council')).toBeVisible();
  await expect(page.getByTestId('outcome')).toContainText('Held');
  await expect(page.getByTestId('reason')).toHaveText(/reason\s*suspicious/);
  await expectNotVerified(page);
  // The lock has seven days to run: nobody can finalize yet.
  await expect(page.getByTestId('finalize')).toHaveCount(0);
  await expect(await activityRow(page, id)).toContainText(/2 mWETH\s*FLAG\s*Held\s*suspicious/);
  await closeActivity(page);
  await snap(page, 'page-flag-held');

  await expect(page.getByTestId('council-cancel')).toHaveCount(0);
  await page.getByTestId('switch-council').click();
  await expect(page.getByTestId('wallet')).toContainText('Council');
  await page.getByTestId('council-cancel').click();
  await expect(page.getByTestId('outcome')).toHaveText('Cancelled (2 mWETH stays in the vault)');
  await expect(page.getByTestId('council')).toHaveCount(0);
  await expect(await activityRow(page, id)).toContainText('Cancelled');
  await closeActivity(page);
  await page.getByTestId('foot').click();
  await expect(page.getByTestId('vault-balance')).toHaveText('847');
  expect(errors).toEqual([]);
});

test('a stand-in CLEAN over the fast-path cap is held, reason cap, and the council releases it', async ({ page }) => {
  const errors = watch(page);
  await openPage(page);
  await connect(page);
  // 1.5 mWETH left by the fast path in the last 24 clock hours; the cap is 5% of 847 mWETH.
  await page.getByTestId('amount').fill('60');
  await expect(page.getByTestId('cap-line')).toHaveText(/Over cap\s*61\.5 \/ 42\.35 mWETH/);
  await snap(page, 'page-over-cap-form');
  const id = await request(page, '60');
  await standIn(page, 'CLEAN');
  await expect(page.getByTestId('council')).toBeVisible();
  await expect(page.getByTestId('outcome')).toContainText('Held');
  await expect(page.getByTestId('outcome')).not.toContainText('Released');
  await expect(page.getByTestId('reason')).toHaveText(/reason\s*cap/);
  // The word is still CLEAN, in the steps and at the gate: the cap held the withdrawal, not the word.
  await expect(page.locator('.wg .stp[data-s="2"] .res')).toHaveText('CLEAN');
  await expect(page.getByTestId('gate').locator('.gr').nth(2)).toHaveText(/Verdict\s*CLEAN/i);
  await expectNotVerified(page);
  // On the stage the packet stands at the shut gate, in red.
  await expect.poll(async () => (await stageOf(page))?.sprites.find((s) => s.id === String(id))).toMatchObject({ at: 'gate', phase: 'rest', red: 1 });
  expect((await stageOf(page))?.door.open).toBe(0);
  await expect(await activityRow(page, id)).toContainText(/60 mWETH\s*CLEAN\s*Held\s*cap/);
  await closeActivity(page);
  await snap(page, 'page-clean-held-cap');
  // The vault still holds it.
  await expect(page.locator('.stage')).toContainText('847 mWETH');

  await expect(page.getByTestId('council-release')).toHaveCount(0);
  await page.getByTestId('switch-council').click();
  await expect(page.getByTestId('wallet')).toContainText('Council');
  await page.getByTestId('council-release').click();
  await expect(page.getByTestId('outcome')).toHaveText('Released by council (60 mWETH to wallet)');
  await expect(page.getByTestId('council')).toHaveCount(0);
  await expectNotVerified(page);
  await expect(await activityRow(page, id)).toContainText('Released (council)');
  await closeActivity(page);
  await page.getByTestId('foot').click();
  await expect(page.getByTestId('vault-balance')).toHaveText('787');
  await snap(page, 'page-cap-released-by-council');
  expect(errors).toEqual([]);
});

test('no stand-in: +1 h, Escalate, held with reason timeout, +7 d, Finalize', async ({ page }) => {
  const errors = watch(page);
  await openPage(page);
  await connect(page);
  const id = await request(page, '3');
  // No verdict chosen. Inline +1 h advances past the grace deadline.
  await expect(page.getByTestId('foot')).toHaveCount(0);
  await page.getByTestId('skip-1h').click();
  await expect(page.getByTestId('foot')).toHaveText('Escalate');
  await expect(page.getByTestId('foot')).toBeEnabled();
  // The gate takes no verdict now: the mock verdict buttons are off.
  await expect(page.getByTestId('word-CLEAN')).toBeDisabled();
  await expect(page.getByTestId('word-FLAG')).toBeDisabled();
  await snap(page, 'page-escalate-due');
  await page.getByTestId('foot').click();

  await expect(page.getByTestId('widget')).toHaveAttribute('data-step', '4');
  await expect(page.getByTestId('council')).toBeVisible();
  await expect(page.getByTestId('reason')).toHaveText(/reason\s*timeout/);
  await expect(page.getByTestId('gate')).toContainText('Timed out, escalated');
  await expect(page.getByTestId('verified')).toHaveCount(0);
  await expect(page.locator('.wg .yl')).toHaveCount(0);
  await expect(page.getByTestId('finalize')).toHaveCount(0);
  const row = await activityRow(page, id);
  await expect(row).toContainText(/3 mWETH\s*Held\s*timeout/);
  await expect(row).not.toContainText(/CLEAN|FLAG/);
  await closeActivity(page);
  await snap(page, 'page-held-timeout');

  await page.getByTestId('skip-7d').click();
  await expect(page.getByTestId('finalize')).toBeVisible();
  await expect(page.getByTestId('outcome')).toContainText('unlocked');
  await page.getByTestId('finalize').click();
  await expect(page.getByTestId('outcome')).toHaveText('Finalized: 3 mWETH to wallet');
  await expect(page.getByTestId('finalize')).toHaveCount(0);
  await expect(page.getByTestId('council')).toHaveCount(0);
  await expect(await activityRow(page, id)).toContainText('Finalized');
  await closeActivity(page);
  await page.getByTestId('foot').click();
  await expect(page.getByTestId('vault-balance')).toHaveText('784');
  expect(errors).toEqual([]);
});

test('the wallet menu switches account and disconnects', async ({ page }) => {
  const errors = watch(page);
  await openPage(page);
  await connect(page);
  // Anvil account 0, then the council (Anvil account 1).
  await expect(page.getByTestId('wallet')).toContainText('0xf39Fd6…b92266');
  await expect(page.getByTestId('wallet')).not.toContainText('Council');
  // What the tests above paid out to it: 1.5 (fast path), 60 (council release) and 3 (after the lock).
  await expect(page.getByTestId('wallet-balance').locator('b')).toHaveText('64.5');
  await page.getByTestId('wallet').click();
  await expect(page.getByTestId('account-user')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('wallet-balance-mWETH')).toHaveText('64.5');
  await snap(page, 'wallet-menu');
  await page.getByTestId('account-council').click();
  await expect(page.getByTestId('wallet')).toContainText('Council 0x709979…dc79C8');
  // The form follows the account: the council's wallet holds nothing.
  await expect(page.getByTestId('wallet-balance').locator('b')).toHaveText('0');
  await page.getByTestId('wallet').click();
  await expect(page.getByTestId('account-council')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('wallet-balance-mWETH')).toHaveText('0');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('account-council')).toHaveCount(0);

  // The choice is kept over a reload.
  await page.reload();
  await expect(page.getByTestId('wallet')).toContainText('Council');
  await page.getByTestId('wallet').click();
  await page.getByTestId('account-user').click();
  await expect(page.getByTestId('wallet')).not.toContainText('Council');
  await expect(page.getByTestId('wallet-balance').locator('b')).toHaveText('64.5');

  await page.getByTestId('wallet').click();
  await page.getByTestId('disconnect').click();
  await expect(page.getByTestId('wallet')).toHaveCount(0);
  await expect(page.getByTestId('connect')).toHaveText('Connect wallet');
  await expect(page.getByTestId('amount')).toBeDisabled();
  await expect(page.getByTestId('foot')).toHaveText('Connect wallet');
  await expect(page.getByTestId('wallet-balance')).toHaveText('Not connected');
  await page.reload();
  await expect(page.getByTestId('connect')).toBeVisible();
  await expect(page.getByTestId('wallet')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('the details of a withdrawal and the runs open, old addresses included', async ({ page }) => {
  const errors = watch(page);
  await openPage(page);
  await connect(page);
  const id = await request(page, '1');

  // From Activity to the details: the panel closes behind the link.
  await (await activityRow(page, id)).locator('a').first().click();
  await expect(page).toHaveURL(new RegExp(`#/pass/${id}$`));
  await expect(page.getByTestId('activity')).toHaveCount(0);
  await expect(page.getByTestId('inspector-title')).toHaveText(new RegExp(`Withdrawal ${no(id)}\\s*Pending`));
  await expect(page.getByTestId('inspector-pick')).toHaveValue(String(id));
  // Open again, the panel does not cover the page's own picker.
  await page.getByTestId('activity-toggle').click();
  const panel = (await page.getByTestId('activity').boundingBox())!;
  const pick = (await page.getByTestId('inspector-pick').boundingBox())!;
  expect(pick.x + pick.width <= panel.x || pick.y >= panel.y + panel.height).toBe(true);
  await snap(page, 'details-activity-open');
  await closeActivity(page);

  // Token forge is open by default on Details.
  await expect(page.getByTestId('trial-state')).toHaveText('Matches on-chain claim');
  await page.getByRole('button', { name: 'Lower amount' }).click();
  await expect(page.getByTestId('trial-state')).toHaveText('Mismatch (gate reverts with ProofRejected)');
  await snap(page, 'details-forge');

  // The picker goes to another withdrawal.
  await page.getByTestId('inspector-pick').selectOption('1');
  await expect(page).toHaveURL(/#\/pass\/1$/);
  await expect(page.getByTestId('inspector-title')).toHaveText(/Withdrawal No\. 01\s*Released/);
  // A number the gate does not have.
  await go(page, '#/pass/999');
  await expect(page.locator('.legacy-page .title')).toHaveText('Withdrawal No. 999 not found');

  // Back on the page, the widget returns to the pending withdrawal.
  await page.getByRole('link', { name: '← Back' }).click();
  await expect(page.getByTestId('widget')).toHaveAttribute('data-step', '2');

  // Runs, from the top bar.
  await page.getByTestId('nav-runs').click();
  await expect(page).toHaveURL(/#\/runs$/);
  await expect(page.getByTestId('scenarios-mock-note')).toContainText('no model runs and no proof is checked');
  for (const s of ['D1', 'D2', 'D3', 'D4']) await expect(page.getByTestId(`run-${s}`)).toBeVisible();
  await snap(page, 'runs');

  // About, from the top bar.
  await page.getByTestId('nav-about').click();
  await expect(page).toHaveURL(/#\/about$/);
  await expect(page.getByTestId('about-screen')).toContainText('Llama 4 Maverick');
  await snap(page, 'about');

  // The addresses of the screens the page replaced still open something.
  await go(page, '#/inspector/1');
  await expect(page.getByTestId('inspector-title')).toContainText('Withdrawal No. 01');
  await go(page, '#/scenarios');
  await expect(page.getByTestId('run-D1')).toBeVisible();
  for (const old of ['#/bridge', '#/monitor', '#/council']) {
    await go(page, old);
    await expect(page.getByTestId('widget')).toBeVisible();
    await expect(page.locator('.legacy-page')).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});
