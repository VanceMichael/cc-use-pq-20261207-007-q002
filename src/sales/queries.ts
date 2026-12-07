import { reconcileMerchants } from '../finance/merchant.js';
import { recallFor } from '../fulfillment/recall.js';
import type { Actor,State } from '../core/model.js';
import { manager,station } from '../core/access.js';
import { check,found } from '../core/validate.js';
import { sellable } from './catalogue.js';

export function inventorySales(state:State,who:Actor,stationId:string) {
  const at=station(state,who,stationId,'vendor');
  const products=Object.values(state.products).filter(x=>x.vendorId===at.id)
    .map(product=>{
      const lots=Object.values(state.lots).filter(x=>x.productId===product.id);
      const eligible=sellable(state,product,state.clock);
      return {...product,stock:eligible.reduce((sum,row)=>sum+row.remaining,0),
        expired:lots.filter(x=>x.expiresAt<=state.clock).reduce((sum,row)=>sum+row.remaining,0),
        lots:lots.sort((a,b)=>a.expiresAt-b.expiresAt||a.id.localeCompare(b.id))};
    }).sort((a,b)=>a.id.localeCompare(b.id));
  return {stationId,products};
}

export function pickupDesk(state:State,who:Actor,stationId:string) {
  station(state,who,stationId,'vendor');
  const open=Object.values(state.orders).filter(row=>row.vendorId===stationId && row.status==='paid')
    .sort((a,b)=>a.paidAt-b.paidAt||a.id.localeCompare(b.id));
  const comboLines=Object.values(state.combos).flatMap(combo=>
    combo.lines.filter(line=>line.vendorId===stationId&&(line.status==='paid'||line.status==='replaced'))
      .map(line=>({
        comboId:combo.id,lineId:line.lineId,customerRef:combo.customerRef,
        productId:line.productId,productName:line.productName,status:line.status,
        revision:line.revision,waiting:line.units.filter(unit=>!unit.collected).length,
        expiredProducts:line.units.filter(unit=>!unit.collected&&
          state.lots[unit.lotId].expiresAt<=state.clock).map(()=>line.productId),
        recalledProducts:line.units.filter(unit=>!unit.collected&&recallFor(state,unit.lotId))
          .map(()=>line.productId),
        returnedCups:line.loanIds.filter(key=>state.loans[key].status==='returned')
      })))
    .sort((a,b)=>a.comboId.localeCompare(b.comboId)||a.lineId.localeCompare(b.lineId));
  return {
    stationId,waiting:open.length,
    orders:open.map(order=>({...order,
      expiredProducts:order.lines.filter(line=>line.lots.some(a=>state.lots[a.lotId].expiresAt<=state.clock))
        .map(line=>line.productId),
      recalledProducts:order.lines.filter(line=>line.lots.some(a=>recallFor(state,a.lotId))).map(line=>line.productId),
      returnedCups:order.loanIds.filter(id=>state.loans[id].status==='returned')
    })),
    comboWaiting:comboLines.length,
    comboLines
  };
}

export function receipt(state:State,who:Actor,orderId:string,customerRef:string) {
  const order=found(state.orders,orderId,'订单');
  station(state,who,order.vendorId);
  check(who.role==='manager'||order.customerRef===customerRef,'wrong_customer','取货凭证不匹配',403);
  return {
    order,
    deposits:order.loanIds.map(key=>{
      const loan=found(state.loans,key,'借用');
      return {loanId:key,cupId:loan.cupId,status:loan.status,amount:loan.amount};
    })
  };
}

/** 套餐回执：说明哪些行仍需取货、哪些已退；杯具借用与商品退款独立展示。 */
export function comboReceipt(state:State,who:Actor,comboId:string,customerRef:string) {
  const combo=found(state.combos,comboId,'套餐单');
  if(who.role!=='manager') {
    const at=station(state,who,who.scope);
    check(at.marketId===combo.marketId&&combo.vendorIds.includes(at.id),
      'forbidden','非套餐柜台不能查询该套餐',403);
  }
  check(who.role==='manager'||combo.customerRef===customerRef,'wrong_customer','取货凭证不匹配',403);
  return {
    combo,
    lines:combo.lines.map(line=>({
      lineId:line.lineId,vendorId:line.vendorId,status:line.status,
      lineCents:line.lineCents,
      waiting:line.units.filter(unit=>!unit.collected).length,
      collected:line.units.filter(unit=>unit.collected).length,
      refunded:line.refunds.reduce((sum,refund)=>sum+refund.quantity,0),
      refundedCents:line.refunds.reduce((sum,refund)=>sum+refund.cents,0),
      deposits:line.loanIds.map(key=>{
        const loan=found(state.loans,key,'借用');
        return {loanId:key,cupId:loan.cupId,status:loan.status,amount:loan.amount};
      })
    }))
  };
}

export function settlementSales(state:State,who:Actor,marketId:string,from:number,until:number) {
  manager(who);
  found(state.markets,marketId,'市集');
  check(from<until,'invalid_range','统计范围无效',400);
  const vendors=Object.values(state.stations).filter(x=>x.marketId===marketId&&x.kind==='vendor');
  const rows=vendors.map(vendor=>{
    const orders=Object.values(state.orders).filter(row=>row.vendorId===vendor.id);
    const byPeriod=orders.filter(row=>row.paidAt>=from&&row.paidAt<until);
    const refunds=orders.filter(row=>row.cancelledAt!==undefined&&row.cancelledAt>=from&&row.cancelledAt<until);
    const collected=orders.filter(row=>row.collectedAt!==undefined&&row.collectedAt>=from&&row.collectedAt<until);
    const comboLines=Object.values(state.combos).flatMap(combo=>
      combo.lines.filter(line=>line.vendorId===vendor.id).map(line=>({combo,line})));
    const comboSales=comboLines.filter(({combo})=>combo.paidAt>=from&&combo.paidAt<until);
    const comboRefunds=comboLines.flatMap(({combo,line})=>
      line.refunds.filter(refund=>refund.at>=from&&refund.at<until)
        .map(refund=>({comboId:combo.id,lineId:line.lineId,...refund})));
    const sale=byPeriod.reduce((sum,row)=>sum+row.total,0)+
      comboSales.reduce((sum,{line})=>sum+line.lineCents,0);
    const refund=refunds.reduce((sum,row)=>sum+row.total,0)+
      comboRefunds.reduce((sum,row)=>sum+row.cents,0);
    return {vendorId:vendor.id,received:sale,refunded:refund,net:sale-refund,
      orders:byPeriod.map(x=>x.id),refunds:refunds.map(x=>x.id),collected:collected.map(x=>x.id),
      comboSales:comboSales.map(({combo,line})=>({comboId:combo.id,lineId:line.lineId,
        amount:line.lineCents})),
      comboRefunds};
  });
  return {marketId,from,until,vendors:rows};
}

export function checkSales(state:State,who:Actor,marketId:string) {
  manager(who);
  found(state.markets,marketId,'市集');
  const lots=Object.values(state.lots).filter(x=>x.marketId===marketId);
  const orders=Object.values(state.orders).filter(x=>x.marketId===marketId);
  const combos=Object.values(state.combos).filter(x=>x.marketId===marketId);
  const problems:Array<{id:string;reason:string}>=[];
  const ordered=new Map<string,number>();
  const references=new Set<string>();
  const loans=new Set<string>();
  const addProblem=(id:string,reason:string)=>problems.push({id,reason});
  const reserve=(lotId:string,quantity:number)=>
    ordered.set(lotId,(ordered.get(lotId)??0)+quantity);
  for(const order of orders) {
    for(const value of [order.saleRef,order.refundRef]) {
      if(!value) continue;
      if(references.has(value)) addProblem(order.id,'商品款凭证重复');
      references.add(value);
    }
    const total=order.lines.reduce((sum,row)=>sum+row.quantity*row.cents,0);
    if(total!==order.total) addProblem(order.id,'商品款与成交快照不符');
    for(const line of order.lines) {
      if(line.lots.reduce((sum,row)=>sum+row.quantity,0)!==line.quantity)
        addProblem(order.id,'订单分配数量不符');
      for(const alloc of line.lots) {
        const lot=state.lots[alloc.lotId];
        if(!lot||lot.productId!==line.productId||lot.vendorId!==order.vendorId) {
          addProblem(order.id,'库存批次归属不一致');
          continue;
        }
        if(order.status!=='cancelled') reserve(lot.id,alloc.quantity);
      }
    }
    const expected=order.lines.filter(line=>line.cupKind).reduce((sum,line)=>sum+line.quantity,0);
    if(expected!==order.loanIds.length) addProblem(order.id,'订单配套杯具数量不符');
    for(const key of order.loanIds) {
      const loan=state.loans[key];
      if(loans.has(key)||!loan||loan.vendorId!==order.vendorId||loan.customerRef!==order.customerRef||
        (order.status==='cancelled'&&!['returned','forfeited'].includes(loan.status)))
        addProblem(order.id,'借用归属或取消结清不一致');
      loans.add(key);
    }
  }
  // 联营套餐：分摊精确闭合、批次与杯具各归各柜台、退款只按成交快照冲回本方份额。
  for(const combo of combos) {
    if(references.has(combo.saleRef)) addProblem(combo.id,'套餐款凭证重复');
    references.add(combo.saleRef);
    const shareTotal=combo.lines.reduce((sum,line)=>sum+line.lineCents,0);
    if(shareTotal!==combo.total) addProblem(combo.id,'套餐分摊金额不能闭合');
    if(new Set(combo.vendorIds).size!==2) addProblem(combo.id,'套餐柜台不是两个独立柜台');
    for(const line of combo.lines) {
      for(const refund of line.refunds) {
        if(references.has(refund.refundRef)) addProblem(combo.id,'套餐退款凭证重复');
        references.add(refund.refundRef);
      }
      const unitSum=line.units.reduce((sum,unit)=>sum+unit.unitCents,0);
      const refunded=line.refunds.reduce((sum,refund)=>sum+refund.cents,0);
      if(unitSum+refunded!==line.lineCents) addProblem(combo.id,'退款金额与成交分摊不符');
      const refundedQty=line.refunds.reduce((sum,refund)=>sum+refund.quantity,0);
      if(refundedQty+line.units.length!==line.quantity) addProblem(combo.id,'套餐行数量不能闭合');
      for(const unit of line.units) {
        const lot=state.lots[unit.lotId];
        if(!lot||lot.productId!==line.productId||lot.vendorId!==line.vendorId) {
          addProblem(combo.id,'库存批次归属不一致');
          continue;
        }
        reserve(lot.id,1);
      }
      const expected=line.cupKind?line.quantity:0;
      if(expected!==line.loanIds.length) addProblem(combo.id,'套餐配套杯具数量不符');
      for(const key of line.loanIds) {
        const loan=state.loans[key];
        if(loans.has(key)||!loan||loan.vendorId!==line.vendorId||
          loan.customerRef!==combo.customerRef) addProblem(combo.id,'借用归属或顾客凭证不一致');
        loans.add(key);
      }
    }
  }
  for(const lot of lots) {
    if(lot.quantity!==lot.remaining+lot.withdrawn+(ordered.get(lot.id)??0))
      problems.push({id:lot.id,reason:'批次数量不能闭合'});
  }
  for(const finding of reconcileMerchants(state,marketId)) problems.push({id:finding.bill,reason:finding.message});
  return {marketId,consistent:problems.length===0,problems};
}
