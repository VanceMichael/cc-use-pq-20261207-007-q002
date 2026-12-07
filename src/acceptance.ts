import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './core/store.js';
import { Service } from './service.js';
import type { Actor } from './core/model.js';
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
function run(action:string,data:Record<string,unknown>,at=0,as:Actor=actor) {
  return service.submit({id:'demo-'+(++sequence),action,data,at,actor:as});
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
  run('finish-wash',{batchId:'wash-a',revision:1,outcomes:[{cupId:'cup-a',result:'clean'}]},57);

  // 联营下午茶套餐：第二个柜台出面包，套餐优惠价按清单价分摊到两边，各自履约与退款。
  run('add-station',{marketId:'winter',stationId:'bakery-desk',name:'bakery',kind:'vendor',
    operator:'bakery-staff'},58);
  run('register-cups',{stationId:'vendor-desk',kind:'mug',cupIds:['cup-b']},58);
  run('add-product',{productId:'scone',stationId:'bakery-desk',name:'司康',cents:1000,cupKind:null},58);
  run('receive-lot',{lotId:'scone-pot',productId:'scone',quantity:3,expiresAt:90},58);
  const bakery={id:'bakery-staff',role:'vendor' as const,scope:'bakery-desk'};
  const drinkDesk={id:'vendor-staff',role:'vendor' as const,scope:'vendor-desk'};
  run('pay-combo',{comboId:'combo-a',stationId:'vendor-desk',customerRef:'buyer-c',saleRef:'combo-sale',
    paidCents:1800,lines:[
      {productId:'coffee',revision:1,quantity:1,cups:[{cupId:'cup-b',loanId:'loan-c',
        paymentId:'dep-c',paymentRef:'paper-c',stationId:'vendor-desk'}]},
      {productId:'scone',revision:1,quantity:1,cups:[]}
    ]},60,drinkDesk);
  const combo=store.snapshot().combos['combo-a'];
  assert.deepEqual(combo.lines.map(line=>[line.vendorId,line.lineCents]),
    [['vendor-desk',1080],['bakery-desk',720]]);
  run('collect-combo-line',{comboId:'combo-a',lineId:'coffee',revision:1,stationId:'vendor-desk',
    customerRef:'buyer-c'},61,drinkDesk);
  // 面包批次临时无法兑现，只退未取的面包份额；热饮已取，杯仍在借，退款按成交分摊而非当天价。
  run('refund-combo-line',{comboId:'combo-a',lineId:'scone',revision:1,stationId:'bakery-desk',
    customerRef:'buyer-c',refundRef:'combo-refund',reason:'面包批次到期'},62,bakery);
  const afterRefund=store.snapshot().combos['combo-a'];
  assert.equal(afterRefund.lines[1].refunds[0].cents,720);
  assert.equal(store.snapshot().loans['loan-c'].status,'open');
  // 商品退款不结束杯具借用，杯在原归还站退押后走完调拨洗消。
  run('return-cup',{loanId:'loan-c',revision:1,cupId:'cup-b',stationId:'return-desk',
    customerRef:'buyer-c',refundId:'refund-c',refundRef:'paper-d'},63);
  run('start-transfer',{transferId:'trip-b',source:'return-desk',target:'wash-desk',cupIds:['cup-b']},64);
  run('receive-transfer',{transferId:'trip-b',revision:1,cupIds:['cup-b']},65);
  run('start-wash',{batchId:'wash-b',stationId:'wash-desk',cupIds:['cup-b']},67);
  run('finish-wash',{batchId:'wash-b',revision:1,outcomes:[{cupId:'cup-b',result:'clean'}]},72);

  run('sign-closing',{closingId:'close-v',stationId:'vendor-desk',from:0,until:100,counted:1600,
    expectedPayments:['dep-a','dep-c']},100);
  run('sign-closing',{closingId:'close-r',stationId:'return-desk',from:0,until:100,counted:-1600,
    expectedPayments:['refund-a','refund-c']},100);
  // 套餐份额按各自柜台结算：面包柜台销售与退款在同一账期对冲为零。
  run('issue-merchant-bill',{billId:'bill-v',stationId:'vendor-desk',from:0,until:100,
    references:['sale-a','combo-sale'],expectedPayable:2516},100);
  run('issue-merchant-bill',{billId:'bill-bakery',stationId:'bakery-desk',from:0,until:100,
    references:['combo-sale','combo-refund'],expectedPayable:0},100);
  const ready=store.snapshot();
  assert.equal(closingDesk(ready,actor,'winter').mayClose,true);
  assert.equal(merchantStatement(ready,actor,'vendor-desk').bills[0].commission,64);
  assert.equal(ready.cups['cup-a'].cycles,1);
  assert.equal(cupTimeline(ready,actor,'cup-a',0,100).entries.length,6);
  assert.equal(checkSales(ready,actor,'winter').consistent,true);
  assert.equal(reconcile(ready,actor,'winter').consistent,true);
  run('close-market',{marketId:'winter'},101);
  const final=store.snapshot();
  assert.deepEqual({ status:final.markets.winter.status,stock:final.lots.pot.remaining,
    loan:final.loans['loan-a'].status },{status:'closed',stock:2,loan:'returned'});
  process.stdout.write(JSON.stringify({market:final.markets.winter,charge:final.merchantBills['bill-v'].payable,
    cash:reconcile(final,actor,'winter').ledger})+'\n');
} finally {
  store.close();
  rmSync(directory,{recursive:true,force:true});
}
