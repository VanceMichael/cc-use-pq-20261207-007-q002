import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chief,drink,other,products,refund,returns,setup,vendor,wash } from './setup.js';
import { stationInventory,transferList,loanStatus } from '../src/market/queries.js';
import { washDesk,overdueDesk } from '../src/fulfillment/queue.js';
import { cupTimeline } from '../src/market/audit-item.js';
import { reconcile } from '../src/finance/reconcile.js';
import { flows } from '../src/finance/flow.js';

test('发杯、异站退杯、调拨、洗消和再次发杯的业务路径',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  h.send('pay-order',drink('a'),11,vendor);
  h.send('collect-order',{orderId:'a',revision:1,customerRef:'customer-a'},12,vendor);
  assert.throws(()=>h.send('return-cup',refund('a','cup-b'),13,returns),{code:'wrong_cup'});
  h.send('return-cup',refund('a'),13,returns);
  h.send('start-transfer',{transferId:'dirty-trip',source:'return-a',target:'wash-a',cupIds:['cup-a']},
    14,returns);
  let state=h.store.snapshot();
  assert.equal(stationInventory(state,returns,'return-a').totals.inTransit,1);
  assert.equal(washDesk(state,wash,'wash-a').awaiting.length,0);
  assert.equal(washDesk(state,wash,'wash-a').incoming[0].count,1);
  assert.equal(transferList(state,returns,'return-a',true)[0].direction,'outbound');
  assert.equal(transferList(state,wash,'wash-a',true)[0].direction,'inbound');
  assert.throws(()=>h.send('receive-transfer',{transferId:'dirty-trip',revision:1,cupIds:['cup-b']},15,wash),
    {code:'transfer_mismatch'});
  assert.deepEqual(h.store.snapshot(),state);
  h.send('receive-transfer',{transferId:'dirty-trip',revision:1,cupIds:['cup-a']},16,wash);
  h.send('start-wash',{batchId:'soap',stationId:'wash-a',cupIds:['cup-a']},17,wash);
  assert.throws(()=>h.send('finish-wash',{batchId:'soap',revision:1,
    outcomes:[{cupId:'cup-a',result:'clean'}]},21,wash),{code:'wash_too_short'});
  h.send('finish-wash',{batchId:'soap',revision:1,outcomes:[{cupId:'cup-a',result:'clean'}]},22,wash);
  state=h.store.snapshot();
  assert.equal(stationInventory(state,wash,'wash-a').totals.available,1);
  assert.equal(state.cups['cup-a'].cycles,1);
  h.send('start-transfer',{transferId:'clean-trip',source:'wash-a',target:'vendor-a',cupIds:['cup-a']},23,wash);
  assert.throws(()=>h.send('pay-order',drink('b'),24,vendor),{code:'cup_unavailable'});
  h.send('receive-transfer',{transferId:'clean-trip',revision:1,cupIds:['cup-a']},25,vendor);
  h.send('pay-order',drink('b'),26,vendor);
  state=h.store.snapshot();
  assert.equal(state.cups['cup-a'].loanId,'loan-b');
  assert.equal(state.loans['loan-a'].status,'returned');
  assert.equal(loanStatus(state,returns,'loan-b','customer-b').loan.amount,500);
  assert.throws(()=>loanStatus(state,other,'loan-b','customer-b'),{code:'forbidden'});
  assert.deepEqual(cupTimeline(state,chief,'cup-a',0,100).entries.map(x=>x.kind),
    ['loan','return','dispatch','receive','wash-start','wash-finish','dispatch','receive','loan']);
  assert.equal(reconcile(state,chief,'market').consistent,true);
});

test('洗涤到使用上限进入隔离，修复不能增加可售量',t=>{
  const h=setup(':memory:',1);
  t.after(()=>h.store.close());
  products(h);
  h.send('pay-order',drink('only'),12,vendor);
  h.send('return-cup',refund('only'),13,returns);
  h.send('start-transfer',{transferId:'dirty',source:'return-a',target:'wash-a',cupIds:['cup-a']},14,returns);
  h.send('receive-transfer',{transferId:'dirty',revision:1,cupIds:['cup-a']},15,wash);
  h.send('start-wash',{batchId:'batch',stationId:'wash-a',cupIds:['cup-a']},16,wash);
  h.send('finish-wash',{batchId:'batch',revision:1,outcomes:[{cupId:'cup-a',result:'clean'}]},21,wash,'wash-end');
  const state=h.store.snapshot();
  assert.equal(state.cups['cup-a'].status,'quarantine');
  assert.equal(state.washes.batch.outcomes[0].reason,'已达洗涤循环上限');
  assert.equal(washDesk(state,wash,'wash-a').incidents[0].id,'wash-end-cup-a');
  assert.throws(()=>h.send('resolve-incident',{incidentId:'wash-end-cup-a',revision:1,outcome:'repair'},22),
    {code:'cycle_limit'});
  assert.deepEqual(h.store.snapshot(),state);
  h.send('resolve-incident',{incidentId:'wash-end-cup-a',revision:1,outcome:'retire'},23);
  const final=h.store.snapshot();
  assert.equal(final.cups['cup-a'].status,'retired');
  assert.equal(final.incidents['wash-end-cup-a'].state,'resolved');
  assert.equal(reconcile(final,chief,'market').consistent,true);
  const load=flows(final,chief,'market',10,30,10);
  assert.equal(load.intervals[0].returns,1);
  assert.equal(load.intervals[0].averageLoanMinutes,1);
  assert.equal(load.intervals[1].washes,1);
  assert.equal(load.intervals[1].isolated,1);
  assert.equal(load.intervals[1].usable,0);
});

test('调拨取消后库存原处可用且版本拒绝滞后收货',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  h.send('start-transfer',{transferId:'pending',source:'vendor-a',target:'vendor-b',cupIds:['cup-c']},12,vendor);
  assert.throws(()=>h.send('cancel-transfer',{transferId:'pending',revision:1,reason:'原站要求取消'},13,other),
    {code:'forbidden'});
  h.send('cancel-transfer',{transferId:'pending',revision:1,reason:'原站要求取消'},13,vendor);
  assert.throws(()=>h.send('receive-transfer',{transferId:'pending',revision:1,cupIds:['cup-c']},14,other),
    {code:'stale_revision'});
  const state=h.store.snapshot();
  assert.equal(state.cups['cup-c'].stationId,'vendor-a');
  assert.equal(state.cups['cup-c'].transferId,undefined);
  assert.equal(transferList(state,other,'vendor-b',true).length,0);
  assert.equal(stationInventory(state,vendor,'vendor-a').totals.available,4);
});

test('超过归还期限才允许主管结清，趋势区间保持实际结清口径',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  h.send('pay-order',drink('late'),12,vendor);
  const item={loanId:'loan-late',revision:1,paymentId:'forfeit',reference:'loss-proof',reason:'闭场后未处理'};
  assert.throws(()=>h.send('forfeit-loan',item,110),{code:'forfeit_early'});
  assert.throws(()=>h.send('return-cup',refund('late'),111,returns),{code:'late_return'});
  assert.throws(()=>h.send('forfeit-loan',item,111,vendor),{code:'forbidden'});
  h.send('set-product',{productId:'tea',revision:1,cents:1400,active:false},111,vendor);
  assert.equal(overdueDesk(h.store.snapshot(),chief,'market',10).liability,500);
  h.send('forfeit-loan',item,112);
  const state=h.store.snapshot();
  assert.equal(state.loans['loan-late'].status,'forfeited');
  assert.equal(state.cups['cup-a'].status,'retired');
  assert.deepEqual(flows(state,chief,'market',100,120,10).opening,{count:1,amount:500});
  assert.equal(flows(state,chief,'market',100,120,10).intervals[1].forfeited,1);
  assert.equal(reconcile(state,chief,'market').ledger.cashNet,500);
  assert.equal(reconcile(state,chief,'market').ledger.liability,0);
  h.send('cancel-order',{orderId:'late',revision:1,refundRef:'money-late',reason:'商品未领取'},113,vendor);
  assert.equal(h.store.snapshot().orders.late.status,'cancelled');
});
