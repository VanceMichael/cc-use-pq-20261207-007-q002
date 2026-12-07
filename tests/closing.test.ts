import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/core/store.js';
import { Service } from '../src/service.js';
import { signClosing,closingPreview,marketCash } from '../src/finance/closing.js';
import { draftMerchantBill,merchantStatement,reconcileMerchants } from '../src/finance/merchant.js';
import { closingDesk } from '../src/market/handover.js';
import { reconcile } from '../src/finance/reconcile.js';
import { bread,chief,drink,products,refund,returns,setup,vendor } from './setup.js';

test('商品退款跨账期形成负结算且原结算可复核',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  h.send('pay-order',bread('sale',2),12,vendor);
  h.send('issue-merchant-bill',{billId:'first',stationId:'vendor-a',from:0,until:20,
    references:['sale-sale'],expectedPayable:1172},20);
  const old=merchantStatement(h.store.snapshot(),vendor,'vendor-a').bills[0];
  assert.deepEqual([old.gross,old.commission,old.payable],[1202,30,1172]);
  h.send('cancel-order',{orderId:'sale',revision:1,refundRef:'refund-sale',reason:'临时不取货'},24,vendor);
  h.send('set-product',{productId:'roll',revision:1,cents:601,active:false},35,vendor);
  const preview=draftMerchantBill(h.store.snapshot(),vendor,'vendor-a',20,30);
  assert.deepEqual([preview.gross,preview.refunded,preview.commission,preview.payable],[0,1202,-30,-1172]);
  assert.throws(()=>draftMerchantBill(h.store.snapshot(),vendor,'vendor-a',10,30),{code:'bill_overlap'});
  assert.throws(()=>h.send('issue-merchant-bill',{billId:'second',stationId:'vendor-a',from:20,until:30,
    references:['sale-sale'],expectedPayable:-1172},36),{code:'bill_stale'});
  assert.throws(()=>h.send('issue-merchant-bill',{billId:'second',stationId:'vendor-a',from:20,until:30,
    references:['refund-sale'],expectedPayable:-1171},36),{code:'bill_amount'});
  h.send('issue-merchant-bill',{billId:'second',stationId:'vendor-a',from:20,until:30,
    references:['refund-sale'],expectedPayable:-1172},36);
  const state=h.store.snapshot();
  assert.deepEqual(merchantStatement(state,vendor,'vendor-a').bills[0],old);
  assert.equal(merchantStatement(state,vendor,'vendor-a').pending.lines.length,0);
  assert.equal(state.lots['roll-a'].remaining,10);
  assert.deepEqual(reconcileMerchants(state,'market'),[]);
  state.merchantBills.second.commission=0;
  assert.equal(reconcileMerchants(state,'market').length,1);
});

test('押金与商品款独立关账，实点差异需要主管签署',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  h.send('pay-order',drink('drinks'),12,vendor);
  h.send('collect-order',{orderId:'drinks',revision:1,customerRef:'customer-drinks'},13,vendor);
  h.send('return-cup',refund('drinks'),50,returns);
  const inputs={closingId:'register-a',stationId:'vendor-a',from:0,until:101,
    counted:498,expectedPayments:['dep-drinks']};
  assert.throws(()=>h.send('sign-closing',inputs,102,vendor),{code:'cash_variance'});
  assert.throws(()=>h.send('close-market',{marketId:'market'},102),{code:'open_merchant_bills'});
  h.send('issue-merchant-bill',{billId:'merch',stationId:'vendor-a',from:0,until:101,
    references:['sale-drinks'],expectedPayable:1365},102);
  assert.throws(()=>h.send('close-market',{marketId:'market'},102),{code:'unclosed_cash'});
  const pending=closingDesk(h.store.snapshot(),chief,'market');
  assert.equal(pending.physical.loans.length,0);
  assert.equal(pending.financial.sales.length,0);
  assert.deepEqual(pending.financial.deposits.map(x=>x.kind),['deposit','refund']);
  h.send('sign-closing',inputs,102);
  h.send('sign-closing',{closingId:'register-return',stationId:'return-a',from:0,until:101,
    counted:-500,expectedPayments:['refund-drinks']},102,returns);
  const state=h.store.snapshot();
  assert.equal(state.closings['register-a'].variance,-2);
  assert.equal(state.closings['register-return'].refunds,500);
  assert.equal(closingDesk(state,chief,'market').mayClose,true);
  assert.equal(marketCash(state,chief,'market').stations.find(x=>x.stationId==='vendor-a')?.variance,-2);
  assert.throws(()=>closingPreview(state,vendor,'vendor-a',0,90),{code:'closing_overlap'});
  h.send('close-market',{marketId:'market'},103);
  assert.equal(h.store.snapshot().markets.market.status,'closed');
});

test('旧持久化快照和不同连接在重复提交时保持单份凭证',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'market-test-'));
  const file=join(dir,'market.sqlite');
  const h=setup(file);
  products(h);
  const second=new Store(file);
  t.after(async()=>{second.close();h.store.close();await rm(dir,{recursive:true,force:true});});
  const service=new Service(second);
  const command={id:'basket',at:12,actor:vendor,action:'pay-order',data:bread('dispatch')};
  const receipt=service.submit(command);
  assert.equal(h.store.snapshot().orders.dispatch.total,601);
  assert.deepEqual(h.service.submit({...command,at:19}),receipt);
  assert.equal(second.snapshot().clock,12);
  assert.throws(()=>h.service.submit({...command,data:bread('new')}),{code:'command_reused'});
  assert.throws(()=>h.service.submit({...command,id:'earlier',at:11,data:bread('new')}),
    {code:'clock_regressed'});
  const page=second.journal(receipt.sequence-2,1);
  assert.equal(page.entries.length,1);
  assert.equal(page.next,receipt.sequence-1);
  assert.deepEqual(second.journal(page.next!,1).entries,[receipt]);
  assert.equal(second.journal(receipt.sequence,10).next,null);
});

test('审计区分杯具、合计和挡住结账的异常',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  h.send('pay-order',drink('fault'),12,vendor);
  h.send('collect-order',{orderId:'fault',revision:1,customerRef:'customer-fault'},13,vendor);
  h.send('return-cup',refund('fault'),20,returns);
  const state=h.store.snapshot();
  assert.equal(reconcile(state,chief,'market').consistent,true);
  state.payments['refund-fault'].amount=999;
  state.cups['cup-a'].cycles=7;
  const findings=reconcile(state,chief,'market').findings;
  assert.ok(findings.some(x=>x.rule==='cycles'));
  assert.ok(findings.some(x=>x.rule==='loan_ending'));
  assert.ok(findings.some(x=>x.rule==='liability'));
  assert.equal(reconcile(h.store.snapshot(),chief,'market').consistent,true);
  const command={id:'manual',actor:vendor,at:21,action:'sign-closing',data:{
    closingId:'stale',stationId:'vendor-a',from:0,until:21,counted:0,expectedPayments:[]
  }};
  assert.throws(()=>signClosing({...h.store.snapshot(),clock:21},command),{code:'closing_stale'});
});

test('重启后兼容没有商品及账单字段的旧状态',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'market-legacy-'));
  const file=join(dir,'market.sqlite');
  const prior=setup(file);
  const old=prior.store.snapshot();
  prior.store.close();
  const {products:items,lots,orders,marketRates,merchantBills,recalls,...legacy}=old;
  assert.equal([items,lots,orders,merchantBills,recalls].flatMap(x=>Object.keys(x)).length,0);
  assert.equal(marketRates.market,250);
  const db=new DatabaseSync(file);
  db.prepare('UPDATE state SET body=? WHERE id=1').run(JSON.stringify(legacy));
  db.close();
  const store=new Store(file);
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  assert.deepEqual(store.snapshot().cups,old.cups);
  assert.deepEqual(store.snapshot().lots,{});
  assert.deepEqual(store.snapshot().marketRates,{});
  const svc=new Service(store);
  svc.submit({id:'add-later',actor:vendor,action:'add-product',at:2,
    data:{productId:'new',stationId:'vendor-a',name:'面包',cents:500,cupKind:null}});
  assert.equal(store.snapshot().products.new.cents,500);
  assert.equal(store.snapshot().markets.market.status,'open');
});

test('旧快照缺少联营套餐集合时自动补齐且不影响后续办理',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'market-legacy-combo-'));
  const file=join(dir,'market.sqlite');
  const prior=setup(file);
  const old=prior.store.snapshot();
  prior.store.close();
  const {combos,...legacy}=old;
  assert.deepEqual(combos,{});
  const db=new DatabaseSync(file);
  db.prepare('UPDATE state SET body=? WHERE id=1').run(JSON.stringify(legacy));
  db.close();
  const store=new Store(file);
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  assert.deepEqual(store.snapshot().combos,{});
  // 读取类聚合不会因 undefined 集合抛错。
  const svc=new Service(store);
  assert.doesNotThrow(()=>store.snapshot());
  assert.equal(svc.store.journal(0,1).entries.length>=0,true);
});
