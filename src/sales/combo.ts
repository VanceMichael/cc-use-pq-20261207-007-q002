import { recallFor } from '../fulfillment/recall.js';
import { result } from '../core/model.js';
import type { Command, State } from '../core/model.js';
import { selling, station } from '../core/access.js';
import { check, found, id, number, object, only, string, unused, version } from '../core/validate.js';
import { checkReference } from '../core/references.js';
import { allocate, releaseAllocation, sellable } from './catalogue.js';
import type { Allocation, Product } from './catalogue.js';
import { issueCupLoan } from './loans.js';
import type { CupIssue } from './loans.js';

export type ComboLineStatus = 'paid' | 'collected' | 'replaced' | 'refunded';

export interface ComboCup extends CupIssue {
  stationId: string;
}
export interface ComboUnit {
  unitCents: number;
  listCents: number;
  lotId: string;
  collected: boolean;
  collectedAt?: number;
}
export interface ComboExchange {
  productId: string;
  at: number;
  reason: string;
  units: ComboUnit[];
}
export interface ComboRefund {
  quantity: number;
  cents: number;
  refundRef: string;
  reason: string;
  at: number;
}
export interface ComboLine {
  lineId: string;
  vendorId: string;
  productId: string;
  productName: string;
  cupKind: string | null;
  quantity: number;
  /** 成交时按清单价分摊到本柜台本行的套餐价，优惠金额已固定，不随当日单买价变化。 */
  lineCents: number;
  listCents: number;
  units: ComboUnit[];
  loanIds: string[];
  status: ComboLineStatus;
  revision: number;
  collectedAt?: number;
  exchanges: ComboExchange[];
  refunds: ComboRefund[];
}
export interface Combo {
  id: string;
  marketId: string;
  customerRef: string;
  vendorIds: string[];
  lines: ComboLine[];
  /** 套餐优惠价，等于各行分摊金额之和。 */
  total: number;
  listTotal: number;
  saleRef: string;
  paidAt: number;
  revision: number;
}

/**
 * 按清单价用最大余数法把套餐成交总额拆到每个商品单位，
 * 每个单位为正整数且总和精确等于套餐价；同商品单位取相同分摊。
 */
export function unitShares(list: number[], paidTotal: number): number[] {
  const base = paidTotal / list.reduce((sum, value) => sum + value, 0);
  const floats = list.map(value => value * base);
  const floors = floats.map(value => Math.floor(value));
  let remainder = paidTotal - floors.reduce((sum, value) => sum + value, 0);
  const order = floats
    .map((value, index) => ({ index, frac: value - floors[index] }))
    .sort((a, b) => b.frac - a.frac || list[b.index] - list[a.index] || a.index - b.index);
  const shares = floors.slice();
  for (const item of order) {
    if (remainder === 0) break;
    shares[item.index] += 1;
    remainder -= 1;
  }
  return shares;
}

interface SelectedLine {
  product: Product;
  quantity: number;
  cups: ComboCup[];
}

function cupMaterial(raw: unknown): ComboCup {
  const row = object(raw);
  only(row, ['cupId', 'loanId', 'paymentId', 'paymentRef', 'stationId']);
  return {
    cupId: id(row.cupId, '杯具'), loanId: id(row.loanId, '借用'),
    paymentId: id(row.paymentId, '押金流水'), paymentRef: id(row.paymentRef, '押金凭证'),
    stationId: id(row.stationId, '发杯柜台')
  };
}

export function payCombo(state: State, cmd: Command) {
  const data = cmd.data;
  only(data, ['comboId', 'stationId', 'customerRef', 'saleRef', 'paidCents', 'lines']);
  const cashier = station(state, cmd.actor, id(data.stationId, '收款柜台'), 'vendor');
  selling(found(state.markets, cashier.marketId, '市集'), cmd.at);
  const comboId = id(data.comboId, '套餐单');
  unused(state.combos, comboId, '套餐单');
  const customerRef = id(data.customerRef, '顾客');
  const saleRef = id(data.saleRef, '套餐收款凭证');
  checkReference(state, saleRef);
  check(Array.isArray(data.lines) && data.lines.length >= 2 && data.lines.length <= 20,
    'invalid_lines', '套餐清单无效', 400);

  // 第一阶段：只读校验，任何一边库存或杯具不满足都不产生改动。
  const selected: SelectedLine[] = data.lines.map((raw) => {
    const row = object(raw);
    only(row, ['productId', 'revision', 'quantity', 'cups']);
    const product = found(state.products, id(row.productId, '商品'), '商品');
    const at = found(state.stations, product.vendorId, '经营站');
    // 下单时各柜台只确认本方商品与库存有效；跨柜台的办理权限在各自履约环节校验。
    check(at.kind === 'vendor' && at.active, 'station_kind', '站点不能办理该类业务');
    check(at.marketId === cashier.marketId, 'cross_market', '套餐柜台必须属于同一市集');
    version(row.revision, product.revision);
    const quantity = number(row.quantity, '数量', 1, 80);
    check(Array.isArray(row.cups) && row.cups.length <= 80, 'invalid_cups', '杯具清单无效', 400);
    const cups = row.cups.map(cupMaterial);
    if (product.cupKind) {
      check(cups.length === quantity, 'cup_count', '杯具与饮品数量不一致');
    } else {
      check(cups.length === 0, 'cup_count', '无配套杯商品不应发杯');
    }
    for (const cup of cups) {
      check(cup.stationId === at.id, 'wrong_vendor', '配套杯只能由商品所属柜台发放');
      const physical = found(state.cups, cup.cupId, '杯具');
      check(physical.stationId === at.id && !physical.transferId && physical.status === 'clean',
        'cup_unavailable', '发放需要在本站、干净且未调拨的杯具');
      check(physical.kind === product.cupKind, 'cup_kind', '杯型与所购商品不一致');
      checkReference(state, cup.paymentRef);
      check(cup.paymentRef !== saleRef, 'reference_reused', '商品和押金要分别登记凭证');
    }
    return { product, quantity, cups };
  });

  const vendorIds = [...new Set(selected.map(row => row.product.vendorId))];
  check(vendorIds.length === 2, 'combo_vendors', '套餐须由两个不同柜台联卖');
  check(new Set(selected.map(row => row.product.id)).size === selected.length,
    'duplicate_product', '商品行重复');
  const allCups = selected.flatMap(row => row.cups);
  check(new Set(allCups.map(row => row.cupId)).size === allCups.length, 'duplicate_cup', '实物杯具重复');
  check(new Set(allCups.map(row => row.loanId)).size === allCups.length, 'duplicate_id', '借用编号重复');
  check(new Set(allCups.map(row => row.paymentId)).size === allCups.length, 'duplicate_id', '押金流水重复');
  const listTotal = selected.reduce((sum, row) => sum + row.product.cents * row.quantity, 0);
  const paidCents = number(data.paidCents, '套餐款', 1, listTotal);

  // 第二阶段：确定分摊，再统一占用库存与发杯；失败由写事务整体回滚。
  const flat = selected.flatMap(row => Array.from({ length: row.quantity }, () => row.product));
  const shares = unitShares(flat.map(product => product.cents), paidCents);
  const lines: ComboLine[] = [];
  let cursor = 0;
  for (const row of selected) {
    const allocations: Allocation[] = allocate(state, row.product, row.quantity, cmd.at);
    const units: ComboUnit[] = [];
    for (const alloc of allocations) {
      for (let i = 0; i < alloc.quantity; i += 1) {
        units.push({
          unitCents: shares[cursor], listCents: row.product.cents,
          lotId: alloc.lotId, collected: false
        });
        cursor += 1;
      }
    }
    const loanIds: string[] = [];
    for (const cup of row.cups) {
      const vendor = found(state.stations, cup.stationId, '经营站');
      const issued = issueCupLoan(state, cmd, vendor, customerRef, cup);
      loanIds.push(issued.loan.id);
    }
    const lineCents = units.reduce((sum, unit) => sum + unit.unitCents, 0);
    lines.push({
      lineId: row.product.id, vendorId: row.product.vendorId, productId: row.product.id,
      productName: row.product.name, cupKind: row.product.cupKind, quantity: row.quantity,
      lineCents, listCents: row.product.cents, units, loanIds,
      status: 'paid', revision: 1, exchanges: [], refunds: []
    });
  }
  check(lines.reduce((sum, line) => sum + line.lineCents, 0) === paidCents,
    'allocation_mismatch', '套餐分摊金额不能闭合', 500);
  const combo: Combo = {
    id: comboId, marketId: cashier.marketId, customerRef, vendorIds, lines,
    total: paidCents, listTotal, saleRef, paidAt: cmd.at, revision: 1
  };
  state.combos[combo.id] = combo;
  return result(comboId, combo);
}

function comboLine(state: State, cmd: Command, comboIdKey: string, lineIdKey: string) {
  const combo = found(state.combos, id(cmd.data[comboIdKey], '套餐单'), '套餐单');
  const lineId = id(cmd.data[lineIdKey], '套餐行');
  const line = combo.lines.find(row => row.lineId === lineId);
  check(line, 'not_found', '套餐行不存在', 404);
  return { combo, line };
}

/** 待交付单位的批次必须仍有效；配套杯仍在借，柜台只判断本行本柜台的履约。 */
function assertDeliverable(state: State, line: ComboLine, at: number) {
  const waiting = line.units.filter(unit => !unit.collected);
  check(waiting.length > 0, 'line_closed', '本行没有待取货的单位');
  for (const unit of waiting) {
    const lot = found(state.lots, unit.lotId, '批次');
    check(!recallFor(state, lot.id), 'recalled_order', '存在召回批次，不能交货');
    check(lot.expiresAt > at, 'expired_order', '已分配批次到期，请换货或退掉未取部分');
  }
  check(line.loanIds.every(key => state.loans[key]?.status === 'open'),
    'cup_returned', '已退还配套杯具的套餐行不能交货');
}

export function collectComboLine(state: State, cmd: Command) {
  only(cmd.data, ['comboId', 'lineId', 'revision', 'stationId', 'customerRef']);
  const { combo, line } = comboLine(state, cmd, 'comboId', 'lineId');
  station(state, cmd.actor, id(cmd.data.stationId, '取货柜台'), 'vendor');
  check(cmd.data.stationId === line.vendorId, 'wrong_vendor', '柜台不能替其他独立柜台核销');
  version(cmd.data.revision, line.revision);
  check(id(cmd.data.customerRef, '取货凭证') === combo.customerRef, 'wrong_customer', '取货凭证不同');
  check(line.status === 'paid' || line.status === 'replaced',
    'line_closed', '套餐行已取货或退清');
  assertDeliverable(state, line, cmd.at);
  for (const unit of line.units) {
    if (!unit.collected) {
      unit.collected = true;
      unit.collectedAt = cmd.at;
    }
  }
  line.status = 'collected';
  line.collectedAt = cmd.at;
  line.revision += 1;
  combo.revision += 1;
  return result(combo.id, { combo, line });
}

export function replaceComboLine(state: State, cmd: Command) {
  only(cmd.data, ['comboId', 'lineId', 'revision', 'stationId', 'customerRef',
    'productId', 'productRevision', 'consent', 'reason']);
  const { combo, line } = comboLine(state, cmd, 'comboId', 'lineId');
  check(id(cmd.data.stationId, '换货柜台') === line.vendorId, 'wrong_vendor', '只能在原柜台办理换货');
  station(state, cmd.actor, line.vendorId, 'vendor');
  version(cmd.data.revision, line.revision);
  check(id(cmd.data.customerRef, '取货凭证') === combo.customerRef, 'wrong_customer', '取货凭证不同');
  check(line.status === 'paid' || line.status === 'replaced',
    'line_closed', '已取货或已退清的套餐行不能换货');
  check(cmd.data.consent === true, 'consent_required', '换货必须取得顾客同意', 400);
  const reason = string(cmd.data.reason, '换货原因');
  const product = found(state.products, id(cmd.data.productId, '替代商品'), '商品');
  check(product.vendorId === line.vendorId, 'wrong_vendor', '替代品必须由原柜台提供');
  version(cmd.data.productRevision, product.revision);
  check(product.cupKind === line.cupKind, 'cup_kind', '替代品的配套杯要求须与原商品一致');
  check(product.active && sellable(state, product, cmd.at).length > 0,
    'no_substitute', '原柜台没有可兑现的有效批次替代品');
  const waiting = line.units.filter(unit => !unit.collected);
  check(waiting.length > 0, 'line_closed', '本行没有待换货的单位');
  // 旧批次可能已到期或被召回，正是换货的适用情形；能否兑现只看替代商品的新批次。
  check(line.loanIds.every(key => state.loans[key]?.status === 'open'),
    'cup_returned', '已退还配套杯具的套餐行不能交货');

  // 新批次先占用成功，再释放旧分配；分摊价沿用成交快照，不另收顾客款项。
  const allocations = allocate(state, product, waiting.length, cmd.at);
  for (const unit of waiting) {
    releaseAllocation(state, { lotId: unit.lotId, quantity: 1 }, cmd.at);
  }
  const replaced: ComboUnit[] = [];
  let index = 0;
  for (const alloc of allocations) {
    for (let i = 0; i < alloc.quantity; i += 1) {
      const previous = waiting[index];
      const unit: ComboUnit = {
        unitCents: previous.unitCents, listCents: previous.listCents,
        lotId: alloc.lotId, collected: false
      };
      replaced.push(unit);
      index += 1;
    }
  }
  line.units = line.units.filter(unit => unit.collected).concat(replaced);
  line.exchanges.push({ productId: product.id, at: cmd.at, reason, units: replaced });
  line.productId = product.id;
  line.productName = product.name;
  line.status = 'replaced';
  line.revision += 1;
  combo.revision += 1;
  return result(combo.id, { combo, line });
}

/** 已退单位金额按成交时固定的单位分摊求和，绝不改用当天单买价。 */
function refundableUnits(line: ComboLine) {
  return line.units.filter(unit => !unit.collected);
}

export function refundComboLine(state: State, cmd: Command) {
  only(cmd.data, ['comboId', 'lineId', 'revision', 'stationId', 'customerRef',
    'quantity', 'refundRef', 'reason']);
  const { combo, line } = comboLine(state, cmd, 'comboId', 'lineId');
  check(id(cmd.data.stationId, '退款柜台') === line.vendorId, 'wrong_vendor', '柜台只能冲回本方份额');
  station(state, cmd.actor, line.vendorId, 'vendor');
  version(cmd.data.revision, line.revision);
  check(id(cmd.data.customerRef, '取货凭证') === combo.customerRef, 'wrong_customer', '取货凭证不同');
  check(line.status === 'paid' || line.status === 'replaced',
    'line_closed', '已取货或已退清的套餐行不能再退');
  const waiting = refundableUnits(line);
  check(waiting.length > 0, 'line_closed', '本行没有可退的未取部分');
  const quantity = cmd.data.quantity === undefined ? waiting.length
    : number(cmd.data.quantity, '退款数量', 1, waiting.length);
  const refundRef = id(cmd.data.refundRef, '商品退款凭证');
  checkReference(state, refundRef);
  const reason = string(cmd.data.reason, '退款原因');

  // 按成交快照的单位分摊，先退批次序最早的未取单位，金额与库存一一对应。
  const target = waiting.slice(0, quantity);
  const cents = target.reduce((sum, unit) => sum + unit.unitCents, 0);
  for (const unit of target) {
    releaseAllocation(state, { lotId: unit.lotId, quantity: 1 }, cmd.at);
  }
  line.units = line.units.filter(unit => !target.includes(unit));
  line.refunds.push({ quantity, cents, refundRef, reason, at: cmd.at });
  // 全部退清才结束本行；部分退款时保留 paid/replaced，剩余单位仍可领取或换货。
  if (line.units.length === 0) line.status = 'refunded';
  line.revision += 1;
  combo.revision += 1;
  return result(combo.id, { combo, line, refunded: cents, refundRef });
}

/** 套餐整体是否还有未结束的履约。 */
export function comboOpen(combo: Combo): boolean {
  return combo.lines.some(line => line.status === 'paid' || line.status === 'replaced');
}
