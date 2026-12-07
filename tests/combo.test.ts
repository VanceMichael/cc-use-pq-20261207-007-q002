import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chief, other, returns, setup, vendor } from './setup.js';
import { checkSales, comboReceipt, pickupDesk, settlementSales } from '../src/sales/queries.js';
import { draftMerchantBill, merchantStatement } from '../src/finance/merchant.js';
import { unitShares } from '../src/sales/combo.js';

/** 两个独立柜台：vendor-a 出热饮（随杯），vendor-b 出面包，联卖一份下午茶套餐。 */
function afternoonFixture(h: ReturnType<typeof setup>) {
  h.send('register-cups', { stationId: 'vendor-b', kind: 'mug', cupIds: ['cup-d', 'cup-e'] }, 4, chief);
  h.send('add-product', { productId: 'loaf', stationId: 'vendor-b', name: '手工面包', cents: 1000, cupKind: null },
    5, other);
  h.send('receive-lot', { lotId: 'loaf-fresh', productId: 'loaf', quantity: 5, expiresAt: 95 }, 6, other);
  h.send('receive-lot', { lotId: 'loaf-soon', productId: 'loaf', quantity: 2, expiresAt: 25 }, 7, other);
}

function combo(orderId: string, opts: { paidCents?: number; cupId?: string; saleRef?: string } = {}) {
  return {
    comboId: orderId, stationId: 'vendor-a', customerRef: 'customer-' + orderId,
    saleRef: opts.saleRef ?? 'sale-' + orderId, paidCents: opts.paidCents ?? 1800,
    lines: [
      { productId: 'tea', revision: 1, quantity: 1,
        cups: [{ cupId: opts.cupId ?? 'cup-a', loanId: 'loan-' + orderId, paymentId: 'dep-' + orderId,
          paymentRef: 'paper-' + orderId, stationId: 'vendor-a' }] },
      { productId: 'loaf', revision: 1, quantity: 1, cups: [] }
    ]
  };
}

test('最大余数法把套餐价拆成正整数单位金额且精确闭合', () => {
  assert.deepEqual(unitShares([1400, 1000], 1800), [1050, 750]);
  assert.equal(unitShares([100, 100, 100], 10).reduce((a, b) => a + b, 0), 10);
  assert.ok(unitShares([100, 100, 100], 10).every(value => value >= 1));
  assert.deepEqual(unitShares([1, 2], 2), [1, 1]);
});

test('套餐原子成交：两边库存和发杯同时成立，任一边不兑现则整单不留痕', t => {
  const h = setup();
  t.after(() => h.store.close());
  h.send('add-product', { productId: 'tea', stationId: 'vendor-a', name: '热茶', cents: 1400, cupKind: 'mug' },
    1, vendor);
  h.send('receive-lot', { lotId: 'tea-early', productId: 'tea', quantity: 1, expiresAt: 90 }, 2, vendor);
  afternoonFixture(h);

  // 收款柜台无权替别人卖、杯具必须由商品所属柜台发放、面包那边库存不足都应整体失败。
  assert.throws(() => h.send('pay-combo', combo('bad-vendor'), 12, other), { code: 'forbidden' });
  const wrongCup = combo('bad-cup');
  wrongCup.lines[0].cups[0].stationId = 'vendor-b';
  assert.throws(() => h.send('pay-combo', wrongCup, 12, vendor), { code: 'wrong_vendor' });
  const dirtyCup = combo('dirty-cup');
  dirtyCup.lines[0].cups[0].cupId = 'cup-glass';
  assert.throws(() => h.send('pay-combo', dirtyCup, 12, vendor), { code: 'cup_kind' });
  h.send('withdraw-lot', { lotId: 'loaf-fresh', revision: 1, quantity: 5, reason: '整批撤下' }, 11, other);
  h.send('withdraw-lot', { lotId: 'loaf-soon', revision: 1, quantity: 2, reason: '整批撤下' }, 11, other);
  const before = h.store.snapshot();
  assert.throws(() => h.send('pay-combo', combo('short'), 12, vendor), { code: 'short_stock' });
  assert.deepEqual(h.store.snapshot(), before);

  h.send('receive-lot', { lotId: 'loaf-fresh-2', productId: 'loaf', quantity: 5, expiresAt: 95 }, 11, other);
  h.send('receive-lot', { lotId: 'loaf-soon-2', productId: 'loaf', quantity: 2, expiresAt: 25 }, 11, other);
  const receipt = h.send('pay-combo', combo('tea-time'), 12, vendor, 'cmd-tea-time');
  const state = h.store.snapshot();
  const saved = state.combos['tea-time'];
  assert.equal((receipt.value as { total: number }).total, 1800);
  assert.deepEqual(saved.vendorIds.sort(), ['vendor-a', 'vendor-b']);
  assert.deepEqual(saved.lines.map(line => [line.vendorId, line.lineCents]),
    [['vendor-a', 1050], ['vendor-b', 750]]);
  assert.equal(state.lots['tea-early'].remaining, 0);
  // 先进先出先占用最早到期的 loaf-soon-2。
  assert.equal(state.lots['loaf-soon-2'].remaining, 1);
  assert.equal(state.lots['loaf-fresh-2'].remaining, 5);
  assert.equal(state.cups['cup-a'].status, 'issued');
  assert.equal(state.loans['loan-tea-time'].vendorId, 'vendor-a');
  // 重放原办理单返回同一回执，不重复扣款或占库存。
  assert.deepEqual(h.send('pay-combo', combo('tea-time'), 13, vendor, 'cmd-tea-time'), receipt);
  assert.equal(h.store.snapshot().lots['loaf-soon-2'].remaining, 1);
  assert.equal(checkSales(state, chief, 'market').consistent, true);
});

test('柜台只能核销本行；取货校验有效批次与在借杯，过期批次挡住交货', t => {
  const h = setup();
  t.after(() => h.store.close());
  h.send('add-product', { productId: 'tea', stationId: 'vendor-a', name: '热茶', cents: 1400, cupKind: 'mug' },
    1, vendor);
  h.send('receive-lot', { lotId: 'tea-early', productId: 'tea', quantity: 2, expiresAt: 90 }, 2, vendor);
  afternoonFixture(h);
  // 面包先进先出，先分配最早到期的 loaf-soon（25 到期）。
  h.send('pay-combo', combo('expiry'), 12, vendor);
  const state12 = h.store.snapshot();
  assert.equal(state12.combos.expiry.lines[1].units[0].lotId, 'loaf-soon');

  // 面包柜台不能核销热饮行，热饮柜台也不能核销面包行。
  assert.throws(() => h.send('collect-combo-line',
    { comboId: 'expiry', lineId: 'tea', revision: 1, stationId: 'vendor-b', customerRef: 'customer-expiry' },
    14, other), { code: 'wrong_vendor' });
  assert.throws(() => h.send('collect-combo-line',
    { comboId: 'expiry', lineId: 'loaf', revision: 1, stationId: 'vendor-a', customerRef: 'customer-expiry' },
    14, vendor), { code: 'wrong_vendor' });
  // 顾客凭证不符。
  assert.throws(() => h.send('collect-combo-line',
    { comboId: 'expiry', lineId: 'tea', revision: 1, stationId: 'vendor-a', customerRef: 'wrong' },
    14, vendor), { code: 'wrong_customer' });

  // 25 之后面包批次到期，面包行无法交货；热饮行不受影响，可独立领取。
  h.send('collect-combo-line',
    { comboId: 'expiry', lineId: 'tea', revision: 1, stationId: 'vendor-a', customerRef: 'customer-expiry' },
    20, vendor);
  const blocked = h.store.snapshot();
  assert.throws(() => h.send('collect-combo-line',
    { comboId: 'expiry', lineId: 'loaf', revision: 1, stationId: 'vendor-b', customerRef: 'customer-expiry' },
    26, other), { code: 'expired_order' });
  assert.deepEqual(h.store.snapshot(), blocked);
  // 失败办理不占用时钟，用一次成功办理推进到 26，再查看到期提示。
  h.send('receive-lot', { lotId: 'loaf-extra', productId: 'loaf', quantity: 1, expiresAt: 99 }, 26, other);
  const desk = pickupDesk(h.store.snapshot(), other, 'vendor-b');
  assert.equal(desk.comboWaiting, 1);
  assert.deepEqual(desk.comboLines[0].expiredProducts, ['loaf']);
  assert.equal(checkSales(h.store.snapshot(), chief, 'market').consistent, true);
});

test('换货需顾客同意且柜台确认有效批次，成交分摊价不变且不另收款', t => {
  const h = setup();
  t.after(() => h.store.close());
  h.send('add-product', { productId: 'tea', stationId: 'vendor-a', name: '热茶', cents: 1400, cupKind: 'mug' },
    1, vendor);
  h.send('receive-lot', { lotId: 'tea-early', productId: 'tea', quantity: 2, expiresAt: 90 }, 2, vendor);
  afternoonFixture(h);
  h.send('pay-combo', combo('swap'), 12, vendor);
  const base = { comboId: 'swap', lineId: 'loaf', revision: 1, stationId: 'vendor-b',
    customerRef: 'customer-swap', productId: 'loaf', productRevision: 1 };
  // 未同意不能换货；只能在原柜台换；替代商品必须有效。
  assert.throws(() => h.send('replace-combo-line',
    { ...base, consent: false, reason: '批次到期' }, 26, other), { code: 'consent_required' });
  assert.throws(() => h.send('replace-combo-line',
    { ...base, stationId: 'vendor-a', consent: true, reason: '批次到期' }, 26, vendor),
    { code: 'wrong_vendor' });
  // 失败办理不推进时钟，补一次成功办理把业务时刻推进到面包批次到期之后。
  h.send('receive-lot', { lotId: 'loaf-backup', productId: 'loaf', quantity: 1, expiresAt: 99 }, 26, other);
  h.send('replace-combo-line', { ...base, consent: true, reason: '原批次到期' }, 27, other);
  const state = h.store.snapshot();
  const line = state.combos.swap.lines[1];
  assert.equal(line.status, 'replaced');
  assert.equal(line.units[0].lotId, 'loaf-fresh');
  assert.equal(line.units[0].unitCents, 750); // 仍按成交时份额，不按当天单买 1000。
  assert.equal(line.lineCents, 750);
  assert.equal(line.exchanges[0].productId, 'loaf');
  assert.equal(state.lots['loaf-soon'].withdrawn, 1); // 陈货留撤下账，不回可售。
  assert.equal(state.lots['loaf-fresh'].remaining, 4);
  // 换货后版本推进，旧版本被拒绝；新批次有效即可交货。
  assert.throws(() => h.send('collect-combo-line',
    { comboId: 'swap', lineId: 'loaf', revision: 1, stationId: 'vendor-b', customerRef: 'customer-swap' },
    28, other), { code: 'stale_revision' });
  h.send('collect-combo-line',
    { comboId: 'swap', lineId: 'loaf', revision: 2, stationId: 'vendor-b', customerRef: 'customer-swap' },
    28, other);
  assert.equal(h.store.snapshot().combos.swap.lines[1].status, 'collected');
  assert.equal(checkSales(state, chief, 'market').consistent, true);
});

test('只退未取部分：按成交份额退款、杯具借用继续有效、不重复扣优惠', t => {
  const h = setup();
  t.after(() => h.store.close());
  h.send('add-product', { productId: 'tea', stationId: 'vendor-a', name: '热茶', cents: 1400, cupKind: 'mug' },
    1, vendor);
  h.send('receive-lot', { lotId: 'tea-early', productId: 'tea', quantity: 2, expiresAt: 90 }, 2, vendor);
  afternoonFixture(h);
  h.send('pay-combo', combo('partial'), 12, vendor);
  // 先取热饮（含杯），面包批次随后到期。
  h.send('collect-combo-line',
    { comboId: 'partial', lineId: 'tea', revision: 1, stationId: 'vendor-a', customerRef: 'customer-partial' },
    15, vendor);
  const refundBase = { comboId: 'partial', lineId: 'loaf', revision: 1, stationId: 'vendor-b',
    customerRef: 'customer-partial', refundRef: 'refund-loaf-partial', reason: '面包批次到期无法交货' };
  // 热饮柜台不能退面包柜台的份额。
  assert.throws(() => h.send('refund-combo-line',
    { ...refundBase, stationId: 'vendor-a' }, 26, vendor), { code: 'wrong_vendor' });
  const outcome = h.send('refund-combo-line', refundBase, 26, other);
  assert.equal((outcome.value as { refunded: number }).refunded, 750);
  const state = h.store.snapshot();
  const loaf = state.combos.partial.lines[1];
  assert.equal(loaf.status, 'refunded');
  assert.equal(loaf.refunds[0].cents, 750);
  assert.equal(state.lots['loaf-soon'].withdrawn, 1);
  // 已取走的杯仍是 open 借用，商品退款不结束借用，可在原归还站退押。
  assert.equal(state.loans['loan-partial'].status, 'open');
  h.send('return-cup', { loanId: 'loan-partial', revision: 1, cupId: 'cup-a', stationId: 'return-a',
    customerRef: 'customer-partial', refundId: 'refund-cup-partial', refundRef: 'return-partial' }, 30,
    returns);
  assert.equal(h.store.snapshot().loans['loan-partial'].status, 'returned');
  // 退清的行不能再取或再退；热饮行仍记录为已取。
  assert.throws(() => h.send('collect-combo-line',
    { comboId: 'partial', lineId: 'loaf', revision: 2, stationId: 'vendor-b',
      customerRef: 'customer-partial' }, 31, other), { code: 'line_closed' });
  const view = comboReceipt(h.store.snapshot(), other, 'partial', 'customer-partial');
  assert.deepEqual(view.lines.map(line => [line.lineId, line.status, line.waiting, line.refundedCents]),
    [['tea', 'collected', 0, 0], ['loaf', 'refunded', 0, 750]]);
  assert.equal(checkSales(h.store.snapshot(), chief, 'market').consistent, true);
});

test('套餐份额按柜台独立结算，跨账期退款只冲回本方且原账单不被改写', t => {
  const h = setup();
  t.after(() => h.store.close());
  h.send('add-product', { productId: 'tea', stationId: 'vendor-a', name: '热茶', cents: 1400, cupKind: 'mug' },
    1, vendor);
  h.send('receive-lot', { lotId: 'tea-early', productId: 'tea', quantity: 2, expiresAt: 90 }, 2, vendor);
  afternoonFixture(h);
  h.send('pay-combo', combo('bill'), 12, vendor);
  // 第一账期：两边各按本方份额出账单（佣金 2.5%，向下取整）。
  h.send('issue-merchant-bill', { billId: 'bill-a', stationId: 'vendor-a', from: 0, until: 20,
    references: ['sale-bill'], expectedPayable: 1024 }, 20, chief);
  h.send('issue-merchant-bill', { billId: 'bill-b', stationId: 'vendor-b', from: 0, until: 20,
    references: ['sale-bill'], expectedPayable: 732 }, 20, chief);
  const oldA = merchantStatement(h.store.snapshot(), vendor, 'vendor-a').bills[0];
  assert.deepEqual([oldA.gross, oldA.commission, oldA.payable], [1050, 26, 1024]);

  // 第二账期面包退款，只在 vendor-b 形成负数；vendor-a 账单与余额不受影响。
  h.send('refund-combo-line', { comboId: 'bill', lineId: 'loaf', revision: 1, stationId: 'vendor-b',
    customerRef: 'customer-bill', refundRef: 'refund-bill', reason: '未取货退份额' }, 21, other);
  // 先把业务时刻推进到退款之后，预览才能使用覆盖退款时刻（21）的区间。
  h.send('receive-lot', { lotId: 'marker-lot', productId: 'loaf', quantity: 1, expiresAt: 99 }, 22, other);
  const previewB = draftMerchantBill(h.store.snapshot(), other, 'vendor-b', 20, 22);
  assert.deepEqual([previewB.gross, previewB.refunded, previewB.commission, previewB.payable],
    [0, 750, -18, -732]);
  const previewA = draftMerchantBill(h.store.snapshot(), vendor, 'vendor-a', 20, 22);
  assert.equal(previewA.lines.length, 0);
  h.send('issue-merchant-bill', { billId: 'bill-b-2', stationId: 'vendor-b', from: 20, until: 22,
    references: ['refund-bill'], expectedPayable: -732 }, 23, chief);
  const state = h.store.snapshot();
  assert.deepEqual(merchantStatement(state, vendor, 'vendor-a').bills[0], oldA);
  assert.equal(merchantStatement(state, other, 'vendor-b').pending.lines.length, 0);
  const sales = settlementSales(state, chief, 'market', 0, 40);
  const a = sales.vendors.find(row => row.vendorId === 'vendor-a')!;
  const b = sales.vendors.find(row => row.vendorId === 'vendor-b')!;
  assert.deepEqual([a.received, a.refunded, a.net], [1050, 0, 1050]);
  assert.deepEqual([b.received, b.refunded, b.net], [750, 750, 0]);
  assert.equal(checkSales(state, chief, 'market').consistent, true);
});

test('退款凭证复用和已退份额再退被拒绝，且失败不改动状态', t => {
  const h = setup();
  t.after(() => h.store.close());
  h.send('add-product', { productId: 'tea', stationId: 'vendor-a', name: '热茶', cents: 1400, cupKind: 'mug' },
    1, vendor);
  h.send('receive-lot', { lotId: 'tea-early', productId: 'tea', quantity: 2, expiresAt: 90 }, 2, vendor);
  afternoonFixture(h);
  h.send('pay-combo', combo('dup'), 12, vendor);
  const base = { comboId: 'dup', lineId: 'loaf', revision: 1, stationId: 'vendor-b',
    customerRef: 'customer-dup', reason: '退份额' };
  h.send('refund-combo-line', { ...base, refundRef: 'refund-dup' }, 26, other);
  assert.throws(() => h.send('refund-combo-line', { ...base, revision: 2, refundRef: 'refund-dup' },
    27, other), { code: 'line_closed' });
  // 同一凭证不得在另一套餐重复登记。
  h.send('pay-combo', combo('dup2', { cupId: 'cup-b' }), 28, vendor);
  const snapshot = h.store.snapshot();
  assert.throws(() => h.send('refund-combo-line',
    { comboId: 'dup2', lineId: 'loaf', revision: 1, stationId: 'vendor-b', customerRef: 'customer-dup2',
      refundRef: 'refund-dup', reason: '重复凭证' }, 29, other), { code: 'reference_reused' });
  assert.deepEqual(h.store.snapshot(), snapshot);
});

test('多单位套餐部分退款后剩余单位仍可领取，金额按成交单位份额逐笔冲回', t => {
  const h = setup();
  t.after(() => h.store.close());
  h.send('add-product', { productId: 'tea', stationId: 'vendor-a', name: '热茶', cents: 1400, cupKind: 'mug' },
    1, vendor);
  h.send('receive-lot', { lotId: 'tea-early', productId: 'tea', quantity: 4, expiresAt: 90 }, 2, vendor);
  afternoonFixture(h);
  // 1 杯热饮 + 3 个面包，套餐价 2400（清单合计 1400+3000=4400）。
  const multi = {
    comboId: 'multi', stationId: 'vendor-a', customerRef: 'customer-multi', saleRef: 'sale-multi',
    paidCents: 2400,
    lines: [
      { productId: 'tea', revision: 1, quantity: 1, cups: [{ cupId: 'cup-a', loanId: 'loan-multi',
        paymentId: 'dep-multi', paymentRef: 'paper-multi', stationId: 'vendor-a' }] },
      { productId: 'loaf', revision: 1, quantity: 3, cups: [] }
    ]
  };
  h.send('pay-combo', multi, 12, vendor);
  const line = h.store.snapshot().combos.multi.lines[1];
  assert.equal(line.lineCents, 1636); // 2400 按 1400:3000 分摊，面包侧合计。
  assert.equal(line.units.length, 3);
  // 先退 2 个未取面包，本行仍开放且剩 1 个单位可领。
  h.send('refund-combo-line', { comboId: 'multi', lineId: 'loaf', revision: 1, stationId: 'vendor-b',
    customerRef: 'customer-multi', quantity: 2, refundRef: 'refund-multi-1', reason: '部分缺货' }, 26, other);
  const mid = h.store.snapshot().combos.multi.lines[1];
  assert.equal(mid.status, 'paid');
  assert.equal(mid.units.length, 1);
  // 最大余数法下三个面包单位为 546/545/545，先进先出退最早两笔 = 546+545。
  assert.equal(mid.refunds[0].cents, 1091);
  // 剩余 1 个面包批次仍有效，可由面包柜台领取。
  h.send('collect-combo-line', { comboId: 'multi', lineId: 'loaf', revision: 2, stationId: 'vendor-b',
    customerRef: 'customer-multi' }, 28, other);
  assert.equal(h.store.snapshot().combos.multi.lines[1].status, 'collected');
  assert.equal(checkSales(h.store.snapshot(), chief, 'market').consistent, true);
});

test('召回的套餐行可换货后闭合召回；已取货的接触单走联络登记', t => {
  const h = setup();
  t.after(() => h.store.close());
  h.send('add-product', { productId: 'tea', stationId: 'vendor-a', name: '热茶', cents: 1400, cupKind: 'mug' },
    1, vendor);
  h.send('receive-lot', { lotId: 'tea-early', productId: 'tea', quantity: 2, expiresAt: 90 }, 2, vendor);
  afternoonFixture(h);
  h.send('pay-combo', combo('recall-case'), 12, vendor);
  // 面包先进先出占用最早批次 loaf-soon，随后该批次被召回。
  assert.equal(h.store.snapshot().combos['recall-case'].lines[1].units[0].lotId, 'loaf-soon');
  h.send('recall-lot', { recallId: 'recall-loaf', lotId: 'loaf-soon', revision: 2, reason: '供应方召回' }, 20);
  // 召回批次不能直接交货。
  assert.throws(() => h.send('collect-combo-line',
    { comboId: 'recall-case', lineId: 'loaf', revision: 1, stationId: 'vendor-b',
      customerRef: 'customer-recall-case' }, 21, other), { code: 'recalled_order' });
  // 顾客同意后换到有效批次 loaf-fresh，召回事项对该套餐行即视为处理完毕。
  h.send('replace-combo-line', { comboId: 'recall-case', lineId: 'loaf', revision: 1, stationId: 'vendor-b',
    customerRef: 'customer-recall-case', productId: 'loaf', productRevision: 1, consent: true,
    reason: '召回换货' }, 22, other);
  assert.equal(h.store.snapshot().combos['recall-case'].lines[1].units[0].lotId, 'loaf-fresh');
  h.send('collect-combo-line', { comboId: 'recall-case', lineId: 'loaf', revision: 2, stationId: 'vendor-b',
    customerRef: 'customer-recall-case' }, 23, other);
  h.send('collect-combo-line', { comboId: 'recall-case', lineId: 'tea', revision: 1, stationId: 'vendor-a',
    customerRef: 'customer-recall-case' }, 23, vendor);
  // 套餐行已通过换货脱离召回批次，无需联络即可闭合。
  h.send('close-recall', { recallId: 'recall-loaf', revision: 1 }, 25);
  assert.equal(h.store.snapshot().recalls['recall-loaf'].state, 'closed');
  assert.equal(checkSales(h.store.snapshot(), chief, 'market').consistent, true);
});
