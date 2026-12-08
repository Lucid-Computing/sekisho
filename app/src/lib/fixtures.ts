// The scenario fixtures (fixtures/scenarios/D1.json, D2.json), for matching a request hash to its fixture.
import d1 from '@fixtures/scenarios/D1.json';
import d2 from '@fixtures/scenarios/D2.json';

export interface FixtureMatch {
  scenario: string;
  withdrawalId: number;
  verdict: 'CLEAN' | 'SUSPICIOUS';
}

const FIXTURES = [d1, d2];

/** The fixture withdrawal whose expected request hash equals `requestHash`, if any. */
export function fixtureFor(requestHash: string): FixtureMatch | undefined {
  const h = requestHash.toLowerCase();
  for (const f of FIXTURES) {
    for (const w of f.withdrawals) {
      for (const v of ['CLEAN', 'SUSPICIOUS'] as const) {
        if (w.request_hash[v].toLowerCase() === h) return { scenario: f.scenario, withdrawalId: w.id, verdict: v };
      }
    }
  }
  return undefined;
}
