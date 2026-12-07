import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './core/store.js';
import { Service } from './service.js';
import { closingDesk } from './market/handover.js';
import { reconcile } from './finance/reconcile.js';
import { checkSales } from './sales/queries.js';
import { merchantStatement } from './finance/merchant.js';
import { cupTimeline } from './market/audit-item.js';

const directory=mkdtempSync(join(tmpdir(),'market-cups-'));
const path=join(directory,'event.sqlite');
let store=new Store(path);
let service=new Service(store);
const actor={id:'chief',role:'manager' as const,scope:'all'};
let sequence=0;
function run(action:string,data:Record<string,unknown>,at=0) {
  return service.submit({id:'demo-'+(++sequence),action,data,at,actor});
}
try {
  run('create-market',{marketId:'winter',name:'冬日站台',starts:10,ends:100});
  for(const kind of ['vendor','return','wash']) {
    run('add-station',{marketId:'winter',stationId:kind+'-desk',name:kind,kind,operator:kind+'-staff'});
  }
  run('add-plan',{planId:'mug',marketId:'winter',kind:'mug',deposit:800,graceMinutes:10,washLimit:4});
  run('market-rate',{marketId:'winter',commissionBps:250});
  run('register-cups',{stationId:'vendor-desk',kind:'mug',cupIds:['cup-a']});
  run('add-product',{productId:'coffee',stationId:'vendor-desk',name:'热饮',cents:1500,cupKind:'mug'});
  run('receive-lot',{lotId:'pot',productId:'coffee',quantity:4,expiresAt:90});
  run('open-market',{marketId:'winter'});
  run('pay-order',{orderId:'order-a',stationId:'vendor-desk',customerRef:'buyer-a',saleRef:'sale-a',
    paidCents:1500,lines:[{productId:'coffee',revision:1,quantity:1}],
    cups:[{cupId:'cup-a',loanId:'loan-a',paymentId:'dep-a',paymentRef:'paper-a'}]},12);
  run('collect-order',{orderId:'order-a',revision:1,customerRef:'buyer-a'},15);
  const active=store.snapshot();
  store.close();
  store=new Store(path);
  service=new Service(store);
  assert.deepEqual(store.snapshot(),active);
  run('return-cup',{loanId:'loan-a',revision:1,cupId:'cup-a',stationId:'return-desk',customerRef:'buyer-a',
    refundId:'refund-a',refundRef:'paper-b'},45);
  run('start-transfer',{transferId:'trip-a',source:'return-desk',target:'wash-desk',cupIds:['cup-a']},46);
  run('receive-transfer',{transferId:'trip-a',revision:1,cupIds:['cup-a']},50);
  run('start-wash',{batchId:'wash-a',stationId:'wash-desk',cupIds:['cup-a']},51);
  run('finish-wash',{batchId:'wash-a',revision:1,outcomes:[{cupId:'cup-a',result:'clean'}]},56);
  run('sign-closing',{closingId:'close-v',stationId:'vendor-desk',from:0,until:100,counted:800,
    expectedPayments:['dep-a']},100);
  run('sign-closing',{closingId:'close-r',stationId:'return-desk',from:0,until:100,counted:-800,
    expectedPayments:['refund-a']},100);
  run('issue-merchant-bill',{billId:'bill-v',stationId:'vendor-desk',from:0,until:100,
    references:['sale-a'],expectedPayable:1463},100);
  const ready=store.snapshot();
  assert.equal(closingDesk(ready,actor,'winter').mayClose,true);
  assert.equal(merchantStatement(ready,actor,'vendor-desk').bills[0].commission,37);
  assert.equal(ready.cups['cup-a'].cycles,1);
  assert.equal(cupTimeline(ready,actor,'cup-a',0,100).entries.length,6);
  assert.equal(checkSales(ready,actor,'winter').consistent,true);
  assert.equal(reconcile(ready,actor,'winter').consistent,true);
  run('close-market',{marketId:'winter'},101);
  const final=store.snapshot();
  assert.deepEqual({ status:final.markets.winter.status,stock:final.lots.pot.remaining,
    loan:final.loans['loan-a'].status },{status:'closed',stock:3,loan:'returned'});
  process.stdout.write(JSON.stringify({market:final.markets.winter,charge:final.merchantBills['bill-v'].payable,
    cash:reconcile(final,actor,'winter').ledger})+'\n');
} finally {
  store.close();
  rmSync(directory,{recursive:true,force:true});
}
