// 純計算邏輯：不碰 DOM，方便單元測試。
// 日期一律用 "YYYY-MM-DD" 字串比較；new Date('2027-03-31') 會被當成 UTC，台灣會差一天。

import type {
  Balances,
  Cart,
  Currency,
  Dated,
  Deal,
  Group,
  Item,
  Line,
  OfferData,
  Profile,
  Promo,
  Redemption,
  Ymd,
} from './types';

export const EXPIRING_DAYS = 7;

export const DEFAULT_PROFILE: Profile = {
  time: 'any',
  channels: {},
  bulk: false,
  baseline: 'everyday',
};

export function todayIn(timeZone = 'Asia/Taipei', now = new Date()): Ymd {
  // en-CA 的日期格式剛好是 YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function dayNumber(ymd: Ymd): number {
  const [y, m, d] = ymd.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86400000;
}

export function daysBetween(fromYmd: Ymd, toYmd: Ymd): number {
  return dayNumber(toYmd) - dayNumber(fromYmd);
}

export type Status =
  | { state: 'disabled' }
  | { state: 'upcoming'; daysUntil: number }
  | { state: 'expired' }
  | { state: 'always' }
  | { state: 'active'; daysLeft: number | null; expiring: boolean };

export function entryStatus(entry: Dated, today: Ymd): Status {
  if (entry.enabled === false) return { state: 'disabled' };
  const { start, end } = entry;
  if (start && today < start) {
    return { state: 'upcoming', daysUntil: daysBetween(today, start) };
  }
  if (end && today > end) return { state: 'expired' };
  if (!start && !end) return { state: 'always' };
  if (!end) return { state: 'active', daysLeft: null, expiring: false };
  const daysLeft = daysBetween(today, end);
  return { state: 'active', daysLeft, expiring: daysLeft <= EXPIRING_DAYS };
}

export function isUsable(entry: Dated, today: Ymd): boolean {
  const { state } = entryStatus(entry, today);
  return state === 'always' || state === 'active';
}

// 這個優惠符不符合使用者的習慣。
// value：拿來反推「平常的價值」——大量購買、期間活動（依基準）都不算。
// order：拿來推薦點法——只看時段和管道，真的點了 20 塊鷄塊就該用分享盒。
export function dealAllowed(
  deal: Deal,
  today: Ymd,
  profile: Profile,
  purpose: 'value' | 'order',
): boolean {
  if (!isUsable(deal, today)) return false;
  if (deal.time && profile.time !== 'any' && deal.time !== profile.time) return false;
  if ((deal.requires ?? []).some((r) => !profile.channels[r])) return false;
  if (purpose === 'value') {
    if (deal.bulk && !profile.bulk) return false;
    if (deal.period && profile.baseline === 'everyday') return false;
  }
  return true;
}

export type ItemMap = Map<string, Item>;

export function itemMap(data: OfferData): ItemMap {
  return new Map(data.items.map((it) => [it.id, it]));
}

function priceOf(items: ItemMap, id: string): number | null {
  const it = items.get(id);
  return it && Number.isFinite(it.price) ? it.price : null;
}

function sumList(items: ItemMap, lines: Line[]): number | null {
  let total = 0;
  for (const { id, qty = 1 } of lines) {
    const p = priceOf(items, id);
    if (p === null) return null;
    total += p * qty;
  }
  return total;
}

// 組可以寫成 ["a", "b"]（各一個）或 { ids: [...], qty: 2 }
export function normalizeGroup(group: Group): { ids: string[]; qty: number } {
  return Array.isArray(group) ? { ids: group, qty: 1 } : { ids: group.ids, qty: group.qty ?? 1 };
}

export interface Selection {
  lines: Line[];
  paid: number;
  list: number;
  saved: number;
}

// 這個優惠所有可能的拿法
export function dealSelections(items: ItemMap, deal: Deal): Selection[] {
  const out: Selection[] = [];
  const push = (lines: Line[], paid: number | null) => {
    const list = sumList(items, lines);
    if (list === null || paid === null) return;
    out.push({ lines, paid, list, saved: list - paid });
  };

  if (deal.type === 'bundle') {
    push(deal.items, deal.price);
  } else if (deal.type === 'combo') {
    // 每組挑一個，例如 1+1 星級點：紅區一個＋白區一個。
    // 有 price 是固定組合價；有 discount 是「分開買的總價再折多少」（超值全餐）
    let picks: Line[][] = [[]];
    for (const group of deal.groups.map(normalizeGroup)) {
      picks = picks.flatMap((p) => group.ids.map((id) => [...p, { id, qty: group.qty }]));
    }
    for (const lines of picks) {
      const list = sumList(items, lines);
      const paid = Number.isFinite(deal.price)
        ? (deal.price as number)
        : list === null
          ? null
          : list - (deal.discount ?? 0);
      push(lines, paid);
    }
  } else {
    // 付 A 的錢拿到 A+B：甜心卡、買一送一、買全餐送點心都是這型
    for (const aId of deal.buy) {
      for (const bId of deal.get) {
        push([{ id: aId, qty: 1 }, { id: bId, qty: 1 }], priceOf(items, aId));
      }
    }
  }
  return out;
}

// ── 價值反推 ──
// 每個優惠的每種拿法都是一條限制：拿到的東西價值加總 ≤ 實付。
// 解法（水位法）：
//   1. 錨點：同一樣東西買一送一（中可配中可 $38）直接定成 $19。
//   2. 其餘品項的價值從 0 起按牌價比例一起往上漲，哪條限制先「滿」，
//      裡面還在漲的品項就停在那裡；漲到牌價為止。
//   這樣已經被錨定的飲料會先停住，1+1 剩下的錢自然留給漢堡（50 − 19 = 31），
//   和「先算出飲料、再拿去扣其他優惠」的手算結果一樣，而且全部優惠同時一致。
//   3. 小份不超過大份：大一號的價值比較低時，小的跟著它。

export interface ValueInfo {
  value: number;
  // 決定這個價值的優惠；null 代表沒有優惠壓得到，就是牌價
  via: string | null;
  // 同一組拿法裡的其他品項
  partners: string[];
  // 價值來自大一號的品項
  upsize?: string;
}

interface Constraint {
  dealId: string;
  lines: { id: string; qty: number }[];
  paid: number;
}

function mergeLines(lines: Line[]): { id: string; qty: number }[] {
  const m = new Map<string, number>();
  for (const { id, qty = 1 } of lines) m.set(id, (m.get(id) ?? 0) + qty);
  return [...m].map(([id, qty]) => ({ id, qty }));
}

export function solveValues(
  data: OfferData,
  today: Ymd,
  profile: Profile = DEFAULT_PROFILE,
): Map<string, ValueInfo> {
  const items = itemMap(data);
  const constraints: Constraint[] = [];
  for (const deal of data.deals) {
    if (!dealAllowed(deal, today, profile, 'value')) continue;
    for (const sel of dealSelections(items, deal)) {
      // 沒省到錢的拿法永遠不會比牌價先滿，不用放進來
      if (sel.saved <= 1e-9) continue;
      constraints.push({ dealId: deal.id, lines: mergeLines(sel.lines), paid: sel.paid });
    }
  }

  const fixed = new Map<string, ValueInfo>();
  const list = (id: string) => priceOf(items, id) ?? 0;

  // 大小關係：small 不超過 large
  const upsizePairs: { small: string; large: string }[] = [];
  const groups = new Map<string, Item[]>();
  for (const it of data.items) {
    if (it.sizeGroup && Number.isFinite(it.sizeRank)) {
      groups.set(it.sizeGroup, [...(groups.get(it.sizeGroup) ?? []), it]);
    }
  }
  for (const members of groups.values()) {
    for (const s of members) {
      for (const l of members) {
        if ((l.sizeRank ?? 0) > (s.sizeRank ?? 0)) upsizePairs.push({ small: s.id, large: l.id });
      }
    }
  }

  // 水位法：pending 裡的品項價值 = level × weight，一起往上漲到 cap；
  // 哪條限制先滿（或碰到大小關係），裡面還在漲的品項就停在那裡。
  const fill = (
    pending: Set<string>,
    active: Constraint[],
    weight: (id: string) => number,
    capLevel: (id: string) => number,
  ) => {
    const valueAt = (id: string, lv: number) => fixed.get(id)?.value ?? lv * weight(id);
    let level = 0;
    // 每一輪至少固定一個品項
    for (let guard = 0; pending.size && guard <= data.items.length + 1; guard++) {
      let next = Infinity;
      let binding: Constraint[] = [];
      let upsizeHits: { small: string; large: string }[] = [];
      let capHits: string[] = [];
      // 記下最先發生的事件（同時發生的一起記）
      const consider = (lv: number, record: () => void) => {
        if (lv < next - 1e-12) {
          next = lv;
          binding = [];
          upsizeHits = [];
          capHits = [];
        }
        if (Math.abs(lv - next) <= 1e-12) record();
      };

      for (const id of pending) consider(capLevel(id), () => capHits.push(id));
      for (const c of active) {
        let rising = 0;
        let rest = c.paid;
        for (const { id, qty } of c.lines) {
          if (pending.has(id)) rising += qty * weight(id);
          else rest -= qty * valueAt(id, level);
        }
        if (rising > 0) consider(Math.max(level, rest / rising), () => binding.push(c));
      }
      for (const p of upsizePairs) {
        if (!pending.has(p.small) || pending.has(p.large) || !weight(p.small)) continue;
        const lv = Math.max(level, valueAt(p.large, level) / weight(p.small));
        consider(lv, () => upsizeHits.push(p));
      }
      if (!Number.isFinite(next)) break;

      level = next;
      for (const id of capHits) {
        if (!pending.has(id)) continue;
        fixed.set(id, { value: list(id), via: null, partners: [] });
        pending.delete(id);
      }
      for (const c of binding) {
        for (const { id } of c.lines) {
          if (!pending.has(id)) continue;
          fixed.set(id, {
            value: Math.min(list(id), level * weight(id)),
            via: c.dealId,
            partners: c.lines.filter((l) => l.id !== id).map((l) => l.id),
          });
          pending.delete(id);
        }
      }
      for (const p of upsizeHits) {
        const big = fixed.get(p.large);
        if (!pending.has(p.small) || !big) continue;
        fixed.set(p.small, { ...big, upsize: p.large });
        pending.delete(p.small);
      }
    }
  };

  // 1. 錨點：有「同一樣東西買一送一」的品項（甜心卡中杯飲料）。
  //    只在它們彼此之間解，價值「等速」上升：任何一杯 $38 的都能換到另一杯，
  //    所以這群飲料會一起停在 $19，而不是牌價高的先漲比較多。
  const anchorIds = new Set(
    constraints
      .filter((c) => c.lines.length === 1 && c.lines[0].qty >= 2)
      .map((c) => c.lines[0].id),
  );
  if (anchorIds.size) {
    fill(
      new Set(anchorIds),
      constraints.filter((c) => c.lines.every((l) => anchorIds.has(l.id))),
      () => 1,
      (id) => list(id),
    );
    // 錨點沒被任何限制壓到（停在牌價）就不算錨點，留給下一階段
    for (const id of anchorIds) if (fixed.get(id)?.via === null) fixed.delete(id);
  }

  // 2. 其餘品項按牌價比例上升，最高到牌價
  const rest = new Set(
    data.items.filter((it) => Number.isFinite(it.price) && !fixed.has(it.id)).map((it) => it.id),
  );
  fill(rest, constraints, (id) => list(id), () => 1);

  // 3. 小份不超過大份（錨點和水位都跑完後再收一次）
  for (const p of upsizePairs) {
    const s = fixed.get(p.small);
    const l = fixed.get(p.large);
    if (s && l && l.value < s.value - 1e-9) fixed.set(p.small, { ...l, upsize: p.large });
  }
  return fixed;
}

// 點數兌換的期間折扣（例如週年慶 8 折），同一筆兌換取最低的倍率。
// 價值基準是「只看常駐」時，期間的點數折扣也不算。
export function pointsMultiplier(
  data: OfferData,
  redemption: Redemption,
  today: Ymd,
  profile: Profile = DEFAULT_PROFILE,
): { multiplier: number; promo: Promo | null } {
  let best: { multiplier: number; promo: Promo | null } = { multiplier: 1, promo: null };
  if (profile.baseline === 'everyday') return best;
  for (const promo of data.promos ?? []) {
    if (promo.currency !== redemption.currency || !isUsable(promo, today)) continue;
    if ((promo.excludeRedemptions ?? []).includes(redemption.id)) continue;
    const ids = redemption.items.map((l) => l.id);
    const rule = promo.rules.find((r) => !r.items || ids.every((id) => r.items?.includes(id)));
    if (rule && rule.multiplier < best.multiplier) {
      best = { multiplier: rule.multiplier, promo };
    }
  }
  return best;
}

export interface RedemptionValue {
  points: number;
  multiplier: number;
  promo: Promo | null;
  listTotal: number | null;
  altTotal: number | null;
  perPointList: number | null;
  perPointAlt: number | null;
  rebateRate: number | null;
  viaDeals: string[];
  partners: string[];
  upsize?: string;
  currency: Currency | undefined;
}

export function valueRedemption(
  data: OfferData,
  redemption: Redemption,
  values: Map<string, ValueInfo>,
  today: Ymd,
  profile: Profile = DEFAULT_PROFILE,
): RedemptionValue {
  const items = itemMap(data);
  const currency = data.currencies.find((c) => c.id === redemption.currency);
  const { multiplier, promo } = pointsMultiplier(data, redemption, today, profile);
  const points = redemption.points * multiplier;
  const cash = redemption.cash ?? 0;
  const listTotal = sumList(items, redemption.items);

  // 反推出來的價值全部優惠同時一致，所以多品項直接相加就是合理的總價值
  let altTotal: number | null = 0;
  const viaDeals = new Set<string>();
  let partners: string[] = [];
  let upsize: string | undefined;
  for (const { id, qty = 1 } of redemption.items) {
    const v = values.get(id);
    if (!v) {
      altTotal = null;
      break;
    }
    altTotal += v.value * qty;
    if (v.via) viaDeals.add(v.via);
    if (redemption.items.length === 1) {
      partners = v.partners;
      upsize = v.upsize;
    }
  }

  const perPoint = (total: number | null) =>
    total === null || !points ? null : (total - cash) / points;
  const perPointAlt = perPoint(altTotal);
  const earn = currency?.earnPerDollar;
  return {
    points,
    multiplier,
    promo,
    listTotal,
    altTotal,
    perPointList: perPoint(listTotal),
    perPointAlt,
    // 回饋率：每花 1 元拿到的點數，換成實際價值是多少錢
    rebateRate:
      perPointAlt === null || earn === undefined || !Number.isFinite(earn)
        ? null
        : perPointAlt * earn,
    viaDeals: [...viaDeals],
    partners,
    upsize,
    currency,
  };
}

export interface RankRow extends RedemptionValue {
  redemption: Redemption;
  status: Status;
  usable: boolean;
}

export function rankRedemptions(
  data: OfferData,
  today: Ymd,
  profile: Profile = DEFAULT_PROFILE,
): RankRow[] {
  const values = solveValues(data, today, profile);
  const rows: RankRow[] = data.redemptions.map((r) => ({
    redemption: r,
    status: entryStatus(r, today),
    usable: isUsable(r, today),
    ...valueRedemption(data, r, values, today, profile),
  }));
  // 不同點數的「每點價值」尺度差很多，跨幣別排序要用回饋率；同幣別時兩者順序一樣
  const key = (row: RankRow) => (row.rebateRate === null ? -Infinity : row.rebateRate);
  return rows.sort((a, b) => {
    if (a.usable !== b.usable) return a.usable ? -1 : 1;
    return key(b) - key(a);
  });
}

export interface DealSummary {
  paidMin: number;
  paidMax: number;
  minSave: number;
  maxSave: number;
  minRate: number;
  maxRate: number;
  fee: number;
  usesBest: number | null;
  usesWorst: number | null;
}

// 優惠卡片用：每次最少／最多省多少，卡費要用幾次回本
export function dealSummary(data: OfferData, deal: Deal): DealSummary | null {
  const items = itemMap(data);
  const sels = dealSelections(items, deal).filter((s) => s.list > 0);
  if (!sels.length) return null;
  const saved = sels.map((s) => s.saved);
  const rates = sels.map((s) => s.saved / s.list);
  const minSave = Math.min(...saved);
  const maxSave = Math.max(...saved);
  const fee = deal.type === 'bogo' ? (deal.fee ?? 0) : 0;
  return {
    paidMin: Math.min(...sels.map((s) => s.paid)),
    paidMax: Math.max(...sels.map((s) => s.paid)),
    minSave,
    maxSave,
    minRate: Math.min(...rates),
    maxRate: Math.max(...rates),
    fee,
    usesBest: fee && maxSave > 0 ? Math.ceil(fee / maxSave) : null,
    usesWorst: fee && minSave > 0 ? Math.ceil(fee / minSave) : null,
  };
}

// 套用草稿前的基本檢查，回傳錯誤訊息陣列。輸入來自使用者貼的 JSON，所以當 unknown 處理。
export function validateData(input: unknown): string[] {
  const errors: string[] = [];
  if (!input || typeof input !== 'object') return ['不是 JSON 物件'];
  const data = input as Record<string, unknown>;
  for (const key of ['currencies', 'items', 'deals', 'redemptions']) {
    if (!Array.isArray(data[key])) errors.push(`缺少陣列 ${key}`);
  }
  if (data.promos !== undefined && !Array.isArray(data.promos)) {
    errors.push('promos 要是陣列');
  }
  if (errors.length) return errors;

  // 陣列已確認存在；以下逐欄檢查，所以先放寬成 any 再一一驗
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 外部 JSON，逐欄驗證
  const d = data as any;
  const ids = new Set<string>(d.items.map((it: Item) => it.id));
  const currencyIds = new Set<string>(d.currencies.map((c: Currency) => c.id));
  const dateOk = (v: unknown) =>
    v == null || (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v));
  const checkIds = (where: string, idList: string[] | undefined) => {
    for (const id of idList ?? []) {
      if (!ids.has(id)) errors.push(`${where} 用到不存在的品項 ${id}`);
    }
  };
  const checkDates = (where: string, e: Dated) => {
    if (!dateOk(e.start) || !dateOk(e.end) || !dateOk(e.asOf)) {
      errors.push(`${where} 日期要寫成 YYYY-MM-DD`);
    }
  };

  for (const it of d.items) checkDates(`品項 ${it.id}`, it);
  for (const deal of d.deals) {
    const where = `優惠 ${deal.id}`;
    checkDates(where, deal);
    if (deal.time !== undefined && !['breakfast', 'regular'].includes(deal.time)) {
      errors.push(`${where} 的 time 要是 breakfast 或 regular`);
    }
    if (deal.type === 'bundle') checkIds(where, (deal.items ?? []).map((l: Line) => l.id));
    else if (deal.type === 'combo') {
      if (!Array.isArray(deal.groups)) errors.push(`${where} 需要 groups 陣列`);
      else deal.groups.forEach((g: Group) => checkIds(where, normalizeGroup(g).ids));
      if (!Number.isFinite(deal.price) && !Number.isFinite(deal.discount)) {
        errors.push(`${where} 需要 price 或 discount`);
      }
    } else if (deal.type === 'bogo') {
      if (!Array.isArray(deal.buy) || !Array.isArray(deal.get)) {
        errors.push(`${where} 需要 buy 與 get 陣列`);
        continue;
      }
      checkIds(where, deal.buy);
      checkIds(where, deal.get);
    } else errors.push(`${where} 的 type 要是 bundle、combo 或 bogo`);
  }
  for (const r of d.redemptions) {
    const where = `兌換 ${r.id}`;
    if (!currencyIds.has(r.currency)) errors.push(`${where} 的點數種類 ${r.currency} 不存在`);
    if (!(r.points > 0)) errors.push(`${where} 的點數要大於 0`);
    checkDates(where, r);
    checkIds(where, (r.items ?? []).map((l: Line) => l.id));
  }
  for (const p of d.promos ?? []) {
    const where = `點數折扣 ${p.id}`;
    if (!currencyIds.has(p.currency)) errors.push(`${where} 的點數種類 ${p.currency} 不存在`);
    checkDates(where, p);
    if (!Array.isArray(p.rules) || !p.rules.length) {
      errors.push(`${where} 需要 rules 陣列`);
      continue;
    }
    for (const rule of p.rules) {
      if (!(rule.multiplier > 0 && rule.multiplier <= 1)) {
        errors.push(`${where} 的 multiplier 要介於 0 和 1`);
      }
      checkIds(where, rule.items);
    }
  }
  return errors;
}

// ── 點餐推薦：給想吃的東西，找出最省的點法 ──
// cart: { [itemId]: qty }。只湊剛好想吃的東西，不推薦多買。

export type Step =
  | { kind: 'single'; lines: Line[]; paid: number | null }
  | { kind: 'deal'; deal: Deal; lines: Line[]; paid: number; saved: number }
  | {
      kind: 'redeem';
      redemption: Redemption;
      lines: Line[];
      paid: number;
      points: number;
      currency: string;
      promo: Promo | null;
    };

export interface Plan {
  paid: number;
  steps: Step[];
}

export type Solver = (cart: Cart) => Plan;

const cartKey = (cart: Cart) =>
  Object.keys(cart)
    .filter((id) => cart[id] > 0)
    .sort()
    .map((id) => `${id}:${cart[id]}`)
    .join('|');

function fits(cart: Cart, lines: Line[]): boolean {
  const need: Cart = {};
  for (const { id, qty = 1 } of lines) need[id] = (need[id] ?? 0) + qty;
  return Object.entries(need).every(([id, q]) => (cart[id] ?? 0) >= q);
}

function minus(cart: Cart, lines: Line[]): Cart {
  const out = { ...cart };
  for (const { id, qty = 1 } of lines) out[id] -= qty;
  return out;
}

// 現在能用、符合時段與管道、而且真的有省到錢的優惠拿法
function orderSelections(data: OfferData, today: Ymd, profile: Profile) {
  const items = itemMap(data);
  return data.deals
    .filter((d) => dealAllowed(d, today, profile, 'order'))
    .flatMap((deal) =>
      dealSelections(items, deal)
        .filter((s) => s.saved > 1e-9)
        .map((s) => ({ ...s, deal })),
    );
}

function cashPlanner(data: OfferData, today: Ymd, profile: Profile): Solver {
  const items = itemMap(data);
  const sels = orderSelections(data, today, profile);
  const memo = new Map<string, Plan>();

  const solve: Solver = (cart) => {
    const key = cartKey(cart);
    if (!key) return { paid: 0, steps: [] };
    const hit = memo.get(key);
    if (hit) return hit;

    // 每次處理排序後的第一個品項：它要嘛單點，要嘛被某個優惠帶走
    const first = key.split('|')[0].split(':')[0];
    const price = priceOf(items, first);
    const single = solve(minus(cart, [{ id: first, qty: 1 }]));
    let best: Plan = {
      paid: (price ?? Infinity) + single.paid,
      steps: [{ kind: 'single', lines: [{ id: first, qty: 1 }], paid: price }, ...single.steps],
    };
    for (const s of sels) {
      if (!s.lines.some((l) => l.id === first) || !fits(cart, s.lines)) continue;
      const rest = solve(minus(cart, s.lines));
      const paid = s.paid + rest.paid;
      if (paid < best.paid - 1e-9) {
        best = {
          paid,
          steps: [
            { kind: 'deal', deal: s.deal, lines: s.lines, paid: s.paid, saved: s.saved },
            ...rest.steps,
          ],
        };
      }
    }
    memo.set(key, best);
    return best;
  };
  return solve;
}

export interface OrderPlan {
  listTotal: number | null;
  cashOnly: Plan;
  withPoints: (Plan & { pointsUsed: Balances; cashSaved: number }) | null;
}

// balances: { [currencyId]: 手上的點數 }
export function planOrder(
  data: OfferData,
  today: Ymd,
  cart: Cart,
  balances: Balances = {},
  profile: Profile = DEFAULT_PROFILE,
): OrderPlan {
  const items = itemMap(data);
  const solve = cashPlanner(data, today, profile);
  const clean: Cart = Object.fromEntries(
    Object.entries(cart).filter(([id, q]) => q > 0 && items.has(id)),
  );
  const listTotal = sumList(
    items,
    Object.entries(clean).map(([id, qty]) => ({ id, qty })),
  );
  const cashOnly = solve(clean);

  // 點餐時用當天真的能用的點數折扣，不受「價值基準」影響
  const orderProfile: Profile = { ...profile, baseline: 'current' };
  const redeems = data.redemptions
    .filter((r) => isUsable(r, today) && (balances[r.currency] ?? 0) > 0)
    .map((r) => {
      const { multiplier, promo } = pointsMultiplier(data, r, today, orderProfile);
      return { r, promo, points: Math.round(r.points * multiplier) };
    })
    .filter((x) => x.points <= balances[x.r.currency] && fits(clean, x.r.items));

  // 列舉要用哪些兌換（可重複），剩下的交給現金最佳解；想吃的東西不多，直接窮舉
  let best = { ...cashOnly, used: {} as Balances, redeemSteps: [] as Step[] };
  const sum = (b: Balances) => Object.values(b).reduce((a, x) => a + x, 0);
  let visited = 0;
  const dfs = (cur: Cart, left: Balances, start: number, steps: Step[], used: Balances) => {
    if (++visited > 50000) return;
    const rest = solve(cur);
    const cashPaid = rest.paid + steps.reduce((s, x) => s + (x.paid ?? 0), 0);
    const better = cashPaid < best.paid - 1e-9;
    const tieFewer = Math.abs(cashPaid - best.paid) < 1e-9 && sum(used) < sum(best.used);
    if (better || tieFewer) {
      best = { paid: cashPaid, steps: rest.steps, used: { ...used }, redeemSteps: [...steps] };
    }
    for (let i = start; i < redeems.length; i++) {
      const x = redeems[i];
      const c = x.r.currency;
      if (x.points > left[c] || !fits(cur, x.r.items)) continue;
      dfs(
        minus(cur, x.r.items),
        { ...left, [c]: left[c] - x.points },
        i,
        [
          ...steps,
          {
            kind: 'redeem',
            redemption: x.r,
            lines: x.r.items,
            paid: x.r.cash ?? 0,
            points: x.points,
            currency: c,
            promo: x.promo,
          },
        ],
        { ...used, [c]: (used[c] ?? 0) + x.points },
      );
    }
  };
  if (redeems.length) dfs(clean, { ...balances }, 0, [], {});

  const withPoints = best.redeemSteps.length
    ? {
        paid: best.paid,
        steps: [...best.redeemSteps, ...best.steps],
        pointsUsed: best.used,
        // 這次用點數比只付現金少花的錢
        cashSaved: cashOnly.paid - best.paid,
      }
    : null;
  return { listTotal, cashOnly, withPoints };
}
