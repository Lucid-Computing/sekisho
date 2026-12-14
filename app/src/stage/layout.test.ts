import { describe, expect, it } from 'vitest';
import { LINE_MIN, layoutOf } from './layout';

// The large size keeps the approved draft's figures at its three sizes (design/soul/r7/polish/NOTES.md and
// its layout() run at each size). The widget stands lower than in the draft: the owner asked for more room
// under the top bar (2026-12-11).
describe('layoutOf', () => {
  it('matches the draft at 1728 x 1000', () => {
    const g = layoutOf(1728, 1000);
    expect([g.stage, g.size, g.SW, g.SH, g.m, g.gm, g.px]).toEqual([true, 'large', 1728, 364, 7, 13, 32]);
    expect([12 * g.C, 11 * g.C]).toEqual([312, 286]); // the gate, as NOTES.md gives it
    expect([g.VX, g.WX, g.GX, g.MAV, g.PRF, g.GATEF]).toEqual([38, 1341, 967, 541, 741, 938]);
    expect([g.widgetTop, g.widgetMax]).toEqual([122, 498]);
  });
  it('matches the draft at 1440 x 900 and 1280 x 720', () => {
    const a = layoutOf(1440, 900);
    expect([a.size, a.m, a.gm, 12 * a.C, 11 * a.C]).toEqual(['large', 6, 8, 192, 176]);
    const b = layoutOf(1280, 720);
    expect([b.size, b.m, b.gm, 12 * b.C, 11 * b.C, b.SH]).toEqual(['large', 5, 5, 120, 110, 188]);
    expect([b.widgetTop, b.widgetMax]).toEqual([68, 448]);
  });
  it('takes a smaller vault and wallet on a narrower window, and drops the stage under the small one', () => {
    expect([1728, 1280, 1180].map((w) => layoutOf(w, 900).size)).toEqual(['large', 'large', 'large']);
    expect([1100, 1000, 930].map((w) => layoutOf(w, 720).size)).toEqual(['medium', 'medium', 'medium']);
    expect([900, 850, 800].map((w) => layoutOf(w, 800, 88).size)).toEqual(['small', 'small', 'small']);
    expect([layoutOf(1728, 900).cells, layoutOf(1100, 720).cells, layoutOf(850, 800, 88).cells]).toEqual([1000, 500, 100]);
    expect(layoutOf(750, 800, 88).stage).toBe(false);
    expect(layoutOf(390, 844, 120).stage).toBe(false);
  });
  it('keeps the stops between the vault and the gate, the gate short of the wallet, the widget above the stage', () => {
    const sizes: [number, number, number][] = [[1728, 1000, 52], [1440, 900, 52], [1280, 720, 52], [1180, 720, 52], [1100, 700, 52], [1100, 1000, 52], [1000, 720, 52], [930, 800, 52], [900, 800, 88], [800, 800, 88], [1920, 1080, 52], [2560, 1440, 52]];
    for (const [w, h, top] of sizes) {
      const g = layoutOf(w, h, top);
      expect(g.stage).toBe(true);
      const v1 = g.VX + g.VC * g.m + 5;
      expect(g.free).toBeGreaterThanOrEqual(LINE_MIN);
      expect(g.MAV - g.BH1).toBeGreaterThanOrEqual(v1);
      expect(g.PRF - g.BH2).toBeGreaterThanOrEqual(g.MAV + g.BH1);
      expect(g.PRF + g.BH2).toBeLessThan(g.GATEF);
      expect(g.GX + 12 * g.C).toBeLessThanOrEqual(g.WX - 6 - 8 * g.m);
      expect(g.widgetTop).toBeGreaterThanOrEqual(top + 16);
      expect(g.widgetTop + g.widgetMax).toBeLessThan(h - g.SH);
      expect(g.SW).toBeLessThanOrEqual(1920);
    }
  });
  it('drops the stage on a low window', () => {
    expect(layoutOf(1280, 600).stage).toBe(false);
    expect(layoutOf(1100, 640).stage).toBe(true);
    expect(layoutOf(900, 640, 88).stage).toBe(false);
    expect(layoutOf(390, 844).widgetMax).toBe(520);
  });
});
