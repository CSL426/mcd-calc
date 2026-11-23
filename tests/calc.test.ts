import { expect, test } from 'vitest';

import offers from '../public/data/offers.json';
import {
  DEFAULT_PROFILE,
  dealAllowed,
  dealSummary,
  entryStatus,
  planOrder,
  rankRedemptions,
  solveValues,
  todayIn,
  validateData,
} from '../src/calc';
import type { RankRow } from '../src/calc';
import type { Deal, OfferData, Profile } from '../src/types';

const close = (a: number | null | undefined, b: number) => expect(a).toBeCloseTo(b, 6);
const TODAY = '2026-11-18';

const fixture: OfferData = {
  currencies: [{ id: 'mp', name: 'MP', earnPerDollar: 1 }],
  items: [
    { id: 'fries_s', name: '小薯', price: 40 },
    { id: 'fries_l', name: '大薯', price: 66 },
    { id: 'cone', name: '蛋捲', price: 18 },
    { id: 'coke_m', name: '中可', price: 38 },
    { id: 'soup', name: '玉米湯', price: 48 },
  ],
  deals: [
    {
      id: 'card',
      name: '甜心卡',
      type: 'bogo',
      fee: 39,
      buy: ['fries_l', 'coke_m'],
      get: ['cone', 'fries_s'],
      start: '2026-03-18',
      end: '2027-03-31',
    },
    {
      id: 'combo',
      name: '大薯兩包',
      type: 'bundle',
      price: 99,
      items: [{ id: 'fries_l', qty: 2 }],
      start: '2026-12-01',
      end: '2026-12-31',
    },
  ],
  redemptions: [
    { id: 'r_fries', currency: 'mp', points: 800, items: [{ id: 'fries_s' }] },
    { id: 'r_cone', currency: 'mp', points: 300, items: [{ id: 'cone' }] },
    { id: 'r_soup', currency: 'mp', points: 1000, items: [{ id: 'soup' }] },
  ],
  promos: [
    {
      id: 'anniv',
      name: '週年慶',
      currency: 'mp',
      start: '2026-11-18',
      end: '2026-11-24',
      rules: [{ items: ['soup'], multiplier: 0.6 }, { multiplier: 0.8 }],
    },
  ],
};

const CURRENT: Profile = { ...DEFAULT_PROFILE, baseline: 'current' };

const row = (rows: RankRow[], id: string) => {
  const found = rows.find((r) => r.redemption.id === id);
  if (!found) throw new Error(`沒有 ${id}`);
  return found;
};

// 每條限制（每個優惠的每種拿法）都要成立：價值加總 ≤ 實付
function expectConsistent(data: OfferData, values: Map<string, { value: number }>) {
  const v = (id: string) => values.get(id)?.value ?? 0;
  for (const d of data.deals) {
    if (d.type !== 'bogo') continue;
    for (const a of d.buy) {
      for (const b of d.get) {
        const price = data.items.find((it) => it.id === a)?.price ?? 0;
        expect(v(a) + v(b)).toBeLessThanOrEqual(price + 1e-6);
      }
    }
  }
}

test('台北日期不受 UTC 換日影響', () => {
  // UTC 11/17 17:00 = 台北 11/18 01:00
  expect(todayIn('Asia/Taipei', new Date('2026-11-17T17:00:00Z'))).toBe('2026-11-18');
});

test('優惠狀態：常駐、未開始、進行中、快到期、已過期、停用', () => {
  expect(entryStatus({}, TODAY).state).toBe('always');
  expect(entryStatus({ start: '2026-12-01' }, TODAY).state).toBe('upcoming');
  expect(entryStatus({ start: '2026-11-04', end: '2026-11-24' }, TODAY)).toEqual({
    state: 'active',
    daysLeft: 6,
    expiring: true,
  });
  // 到期當天仍可用
  expect(entryStatus({ end: '2026-11-24' }, '2026-11-24').state).toBe('active');
  expect(entryStatus({ end: '2026-11-24' }, '2026-11-25').state).toBe('expired');
  expect(entryStatus({ enabled: false }, TODAY).state).toBe('disabled');
});

test('水位法：最先滿的限制先定價，剩下的錢留給其他品項', () => {
  const values = solveValues(fixture, TODAY);
  // 中可＋小薯 ≤ 38 最先滿（38/78）：兩者按牌價比例停住
  close(values.get('coke_m')?.value, (38 * 38) / 78);
  close(values.get('fries_s')?.value, (38 * 40) / 78);
  // 大薯＋小薯 ≤ 66：小薯已定，大薯拿剩下的
  close(values.get('fries_l')?.value, 66 - (38 * 40) / 78);
  expect(values.get('fries_l')).toMatchObject({ via: 'card', partners: ['fries_s'] });
  // 沒有任何限制壓得到的，就是牌價
  expect(values.get('cone')).toMatchObject({ value: 18, via: null });
  expect(values.get('soup')?.value).toBe(48);
  expectConsistent(fixture, values);
});

test('錨點＋反推：中杯買一送一 $19，1+1 的漢堡就是 50 − 19', () => {
  const data: OfferData = {
    currencies: [{ id: 'mp', name: 'MP', earnPerDollar: 1 }],
    items: [
      { id: '漢堡', name: '漢堡', price: 48 },
      { id: '可樂-小', name: '小可', price: 33, sizeGroup: '可樂', sizeRank: 1 },
      { id: '可樂-中', name: '中可', price: 38, sizeGroup: '可樂', sizeRank: 2 },
    ],
    deals: [
      { id: 'card', name: '甜心卡', type: 'bogo', buy: ['可樂-中'], get: ['可樂-中'] },
      { id: '1+1', name: '1+1', type: 'combo', price: 50, groups: [['漢堡'], ['可樂-小']] },
    ],
    redemptions: [],
  };
  const values = solveValues(data, TODAY);
  expect(values.get('可樂-中')).toMatchObject({ value: 19, via: 'card' });
  // 小杯不會比中杯貴
  expect(values.get('可樂-小')).toMatchObject({ value: 19, upsize: '可樂-中' });
  close(values.get('漢堡')?.value, 31);
  expect(values.get('漢堡')?.via).toBe('1+1');
});

test('使用條件：時段、管道、大量、期間活動', () => {
  const base = { id: 'd', name: 'd', type: 'bundle', price: 1, items: [] } as const;
  const deal = (extra: Partial<Deal>) => ({ ...base, ...extra }) as Deal;
  const P = DEFAULT_PROFILE;
  expect(dealAllowed(deal({ time: 'breakfast' }), TODAY, { ...P, time: 'regular' }, 'value')).toBe(false);
  expect(dealAllowed(deal({ time: 'breakfast' }), TODAY, { ...P, time: 'any' }, 'value')).toBe(true);
  expect(dealAllowed(deal({ requires: ['line'] }), TODAY, P, 'order')).toBe(false);
  expect(dealAllowed(deal({ requires: ['line'] }), TODAY, { ...P, channels: { line: true } }, 'order')).toBe(true);
  // 大量購買不算進平常價值，但點餐真的點那麼多時可以用
  expect(dealAllowed(deal({ bulk: true }), TODAY, P, 'value')).toBe(false);
  expect(dealAllowed(deal({ bulk: true }), TODAY, P, 'order')).toBe(true);
  // 期間活動：只看常駐時不算，含目前活動時算
  expect(dealAllowed(deal({ period: true }), TODAY, P, 'value')).toBe(false);
  expect(dealAllowed(deal({ period: true }), TODAY, CURRENT, 'value')).toBe(true);
});

test('期間限定組合：要選「含目前活動」且在期間內才會壓低價值', () => {
  const data = structuredClone(fixture);
  data.deals[0].enabled = false;
  (data.deals[1] as Deal).period = true;
  expect(solveValues(data, '2026-12-10').get('fries_l')?.value).toBe(66);
  expect(solveValues(data, '2026-12-10', CURRENT).get('fries_l')).toMatchObject({
    value: 49.5,
    via: 'combo',
  });
  expect(solveValues(data, TODAY, CURRENT).get('fries_l')?.value).toBe(66);
});

test('點數折扣只在「含目前活動」且期間內算', () => {
  const on = rankRedemptions(fixture, TODAY, CURRENT);
  expect(row(on, 'r_soup').points).toBe(600);
  expect(row(on, 'r_fries').points).toBe(640);
  expect(row(rankRedemptions(fixture, TODAY), 'r_fries').points).toBe(800);
  expect(row(rankRedemptions(fixture, '2026-11-25', CURRENT), 'r_fries').points).toBe(800);
  // 8 折時每點牌價價值 40/640
  close(row(on, 'r_fries').perPointList, 40 / 640);
  // 實際價值用反推出來的小薯價值
  close(row(on, 'r_fries').perPointAlt, (38 * 40) / 78 / 640);
});

test('優惠摘要：卡費幾次回本', () => {
  const s = dealSummary(fixture, fixture.deals[0]);
  // 每次省的就是 B 的牌價：蛋捲 18、小薯 40
  expect(s).toMatchObject({ minSave: 18, maxSave: 40, usesWorst: 3, usesBest: 1 });
});

test('combo：每組挑一個', () => {
  const data = structuredClone(fixture);
  data.deals = [
    {
      id: 'c',
      name: '1+1',
      type: 'combo',
      price: 50,
      groups: [
        ['cone', 'fries_s'],
        ['coke_m', 'soup'],
      ],
    },
  ];
  // 小薯＋玉米湯最先滿：50×40/88
  close(solveValues(data, TODAY).get('fries_s')?.value, (50 * 40) / 88);
  // 蛋捲＋可樂 56 − 50；小薯＋玉米湯 88 − 50
  expect(dealSummary(data, data.deals[0])).toMatchObject({ minSave: 6, maxSave: 38 });
});

test('附帶的 offers.json 通過驗證', () => {
  expect(validateData(offers)).toEqual([]);
});

test('附帶資料：反推出的價值滿足所有甜心卡限制，中可為 $19', () => {
  const data = offers as unknown as OfferData;
  const values = solveValues(data, TODAY);
  expect(values.get('可口可樂-中')?.value).toBeCloseTo(19, 6);
  expectConsistent(data, values);
});

test('驗證抓得到打錯的品項與日期', () => {
  const bad = structuredClone(fixture);
  bad.redemptions.push({
    id: 'x',
    currency: 'nope',
    points: 0,
    items: [{ id: 'ghost' }],
    end: '2026/11/24',
  });
  expect(validateData(bad)).toHaveLength(4);
});

test('點餐推薦：只付現金時挑最省的組合', () => {
  // 想吃中可＋小薯：甜心卡買中可送小薯，付 38（比單點 78 省 40）
  const plan = planOrder(fixture, TODAY, { coke_m: 1, fries_s: 1 });
  expect(plan.listTotal).toBe(78);
  expect(plan.cashOnly.paid).toBe(38);
  const [first] = plan.cashOnly.steps;
  expect(first.kind === 'deal' && first.deal.id).toBe('card');
  expect(plan.withPoints).toBeNull();
});

test('點餐推薦：有點數時用點數換掉一部分（用當天真的有的點數折扣）', () => {
  // 週年慶期間玉米湯 6 折：1000 → 600 點
  const plan = planOrder(fixture, TODAY, { soup: 1, cone: 1 }, { mp: 700 });
  expect(plan.cashOnly.paid).toBe(66);
  expect(plan.withPoints).toMatchObject({ paid: 18, pointsUsed: { mp: 600 }, cashSaved: 48 });
});

test('點餐推薦：買二送一這種多份數組合也湊得出來', () => {
  const data = structuredClone(fixture);
  data.deals = [
    { id: 'box', name: '分享盒', type: 'combo', price: 99, groups: [{ ids: ['fries_l'], qty: 2 }], bulk: true },
  ];
  expect(planOrder(data, TODAY, { fries_l: 3 }).cashOnly.paid).toBe(99 + 66);
});

test('點餐推薦：不符合時段的優惠不會被推薦', () => {
  const data = structuredClone(fixture);
  (data.deals[0] as Deal).time = 'breakfast';
  const plan = planOrder(data, TODAY, { coke_m: 1, fries_s: 1 }, {}, { ...DEFAULT_PROFILE, time: 'regular' });
  expect(plan.cashOnly.paid).toBe(78);
});

test('多品項兌換：價值直接相加', () => {
  const data = structuredClone(fixture);
  data.deals = [
    { id: 'meal', name: '全餐', type: 'combo', discount: 18, groups: [['soup'], ['coke_m'], ['fries_s']] },
  ];
  data.redemptions = [
    {
      id: 'r_meal',
      currency: 'mp',
      points: 1000,
      items: [{ id: 'soup' }, { id: 'coke_m' }, { id: 'fries_s' }],
    },
  ];
  data.promos = [];
  const [r] = rankRedemptions(data, TODAY);
  close(r.altTotal, 48 + 38 + 40 - 18);
  expect(r.viaDeals).toEqual(['meal']);
});
