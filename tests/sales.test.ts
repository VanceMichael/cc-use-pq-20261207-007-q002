import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bread,chief,drink,other,products,refund,returns,setup,vendor } from './setup.js';
import { checkSales,inventorySales,pickupDesk,receipt,settlementSales } from '../src/sales/queries.js';
import { lotTimeline } from '../src/market/audit-item.js';
import { recallDesk } from '../src/fulfillment/recall.js';

test('订单先批次后杯具原子占用，错杯和重复凭证不消耗批次',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  const old=h.store.snapshot();
  assert.throws(()=>h.send('pay-order',drink('bad','cup-glass'),12,vendor),{code:'cup_kind'});
  assert.deepEqual(h.store.snapshot(),old);
  const dirty=drink('bad');
  dirty.cups[0].paymentRef=dirty.saleRef;
  assert.throws(()=>h.send('pay-order',dirty,12,vendor),{code:'reference_reused'});
  assert.deepEqual(h.store.snapshot(),old);
  assert.throws(()=>h.send('pay-order',drink('bad'),12,other),{code:'forbidden'});
  const first=h.send('pay-order',drink('first'),12,vendor,'order-first');
  let state=h.store.snapshot();
  assert.equal(state.lots['tea-early'].remaining,0);
  assert.equal(state.lots['tea-late'].remaining,3);
  assert.equal(state.cups['cup-a'].status,'issued');
  assert.equal(state.orders.first.total,1400);
  assert.equal(state.loans['loan-first'].amount,500);
  assert.deepEqual(h.send('pay-order',drink('first'),13,vendor,'order-first'),first);
  assert.deepEqual(h.store.snapshot(),state);
  assert.throws(()=>h.send('pay-order',{...drink('second','cup-b'),saleRef:'paper-first'},13,vendor),
    {code:'reference_reused'});
  h.send('pay-order',drink('second','cup-b'),13,vendor);
  state=h.store.snapshot();
  assert.equal(state.orders.second.lines[0].lots[0].lotId,'tea-late');
  assert.equal(state.lots['tea-late'].remaining,2);
  assert.equal(checkSales(state,chief,'market').consistent,true);
});

test('同一笔饮品费用和押金各走一份凭证，改价不影响旧取货',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  h.send('pay-order',drink('old'),12,vendor);
  h.send('set-product',{productId:'tea',revision:1,cents:1600,active:true},13,vendor);
  assert.throws(()=>h.send('pay-order',drink('new','cup-b'),14,vendor),{code:'stale_revision'});
  const newOrder=drink('new','cup-b');
  newOrder.paidCents=1600;
  newOrder.lines[0].revision=2;
  h.send('pay-order',newOrder,14,vendor);
  assert.throws(()=>h.send('collect-order',{orderId:'old',revision:1,customerRef:'bad'},15,vendor),
    {code:'wrong_customer'});
  h.send('collect-order',{orderId:'old',revision:1,customerRef:'customer-old'},16,vendor);
  const state=h.store.snapshot();
  const old=receipt(state,vendor,'old','customer-old');
  assert.equal(old.order.total,1400);
  assert.equal(old.order.status,'collected');
  assert.equal(old.deposits[0].amount,500);
  assert.equal(state.orders.new.lines[0].cents,1600);
  assert.equal(state.orders.new.status,'paid');
  assert.throws(()=>receipt(state,vendor,'old','bad'),{code:'wrong_customer'});
  assert.throws(()=>receipt(state,returns,'old','customer-old'),{code:'forbidden'});
  assert.deepEqual(pickupDesk(state,vendor,'vendor-a').orders.map(x=>x.id),['new']);
  assert.equal(settlementSales(state,chief,'market',10,17).vendors[0].net,3000);
});

test('到期分配不能交付，先退杯再取消且陈货不回到可售',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  h.send('pay-order',drink('late'),12,vendor);
  const snapshot=h.store.snapshot();
  assert.throws(()=>h.send('collect-order',{orderId:'late',revision:1,customerRef:'customer-late'},30,vendor),
    {code:'expired_order'});
  assert.deepEqual(h.store.snapshot(),snapshot);
  assert.throws(()=>h.send('cancel-order',{orderId:'late',revision:1,refundRef:'money-late',reason:'未取'},
    31,vendor),{code:'return_cups_first'});
  h.send('return-cup',refund('late'),32,returns);
  assert.deepEqual(pickupDesk(h.store.snapshot(),vendor,'vendor-a').orders[0].recalledProducts,[]);
  h.send('cancel-order',{orderId:'late',revision:1,refundRef:'money-late',reason:'批次已过期'},32,vendor);
  const state=h.store.snapshot();
  assert.equal(state.orders.late.status,'cancelled');
  assert.equal(state.lots['tea-early'].remaining,0);
  assert.equal(state.lots['tea-early'].withdrawn,1);
  assert.equal(state.cups['cup-a'].stationId,'return-a');
  assert.equal(state.cups['cup-a'].status,'dirty');
  assert.equal(inventorySales(state,vendor,'vendor-a').products.find(x=>x.id==='tea')?.stock,3);
  assert.equal(checkSales(state,chief,'market').consistent,true);
  assert.equal(settlementSales(state,chief,'market',30,50).vendors[0].net,-1400);
});

test('召回批次分离已交货的通知义务和未交货的关单义务',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  h.send('pay-order',bread('first'),12,vendor);
  h.send('pay-order',bread('second'),13,vendor);
  h.send('collect-order',{orderId:'first',revision:1,customerRef:'customer-first'},14,vendor);
  h.send('recall-lot',{recallId:'recall-a',lotId:'roll-a',revision:3,reason:'供应方召回通知'},20);
  const before=h.store.snapshot();
  const desk=recallDesk(before,vendor,'vendor-a').recalls[0];
  assert.equal(desk.withdrawn,8);
  assert.deepEqual(desk.cases.map(x=>[x.orderId,x.state,x.complete]),
    [['first','collected',false],['second','waiting',false]]);
  assert.throws(()=>h.send('collect-order',{orderId:'second',revision:1,customerRef:'customer-second'},
    21,vendor),{code:'recalled_order'});
  assert.throws(()=>h.send('pay-order',bread('third'),21,vendor),{code:'short_stock'});
  assert.throws(()=>h.send('close-recall',{recallId:'recall-a',revision:1},21),{code:'recall_pending'});
  assert.deepEqual(h.store.snapshot(),before);
  h.send('acknowledge-contact',{recallId:'recall-a',revision:1,orderId:'first',note:'已告知处理办法'},22,vendor);
  h.send('cancel-order',{orderId:'second',revision:1,refundRef:'money-second',reason:'停止交货'},23,vendor);
  h.send('close-recall',{recallId:'recall-a',revision:2},24);
  const state=h.store.snapshot();
  const journal=lotTimeline(state,chief,'roll-a');
  assert.equal(journal.recall?.state,'closed');
  assert.equal(journal.lot.withdrawn,9);
  assert.equal(journal.committed,1);
  assert.equal(journal.balance,0);
  assert.equal(checkSales(state,chief,'market').consistent,true);
  assert.equal(recallDesk(state,vendor,'vendor-a').recalls[0].cases.every(x=>x.complete),true);
});

test('一行批次短缺时多行购买整体退回',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  const state=h.store.snapshot();
  const data=drink('combo');
  data.lines.push({productId:'roll',revision:1,quantity:11});
  data.paidCents+=601*11;
  assert.throws(()=>h.send('pay-order',data,20,vendor),{code:'short_stock'});
  assert.deepEqual(h.store.snapshot(),state);
  assert.equal(Object.keys(h.store.snapshot().orders).length,0);
  assert.equal(Object.keys(h.store.snapshot().payments).length,0);
  data.lines[1].quantity=2;
  data.paidCents=1400+1202;
  h.send('pay-order',data,20,vendor);
  const current=h.store.snapshot();
  assert.equal(current.lots['roll-a'].remaining,8);
  assert.equal(current.orders.combo.lines.length,2);
  assert.equal(current.orders.combo.total,2602);
});
