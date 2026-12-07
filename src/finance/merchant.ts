import type { Actor,Command,State } from '../core/model.js';
import { result } from '../core/model.js';
import { manager,station } from '../core/access.js';
import { check,found,id,number,only,unused } from '../core/validate.js';

export interface TradingLine {
  reference: string;
  orderId: string;
  at: number;
  kind: 'sale'|'refund';
  amount: number;
}
export interface MerchantBill {
  id: string;
  marketId: string;
  stationId: string;
  from: number;
  until: number;
  gross: number;
  refunded: number;
  remitted: number;
  commission: number;
  payable: number;
  lines: TradingLine[];
  signedAt: number;
}

function tradingLines(state:State,stationId:string):TradingLine[] {
  const rows:TradingLine[]=[];
  for(const order of Object.values(state.orders)) {
    if(order.vendorId!==stationId) continue;
    rows.push({reference:order.saleRef,orderId:order.id,at:order.paidAt,kind:'sale',amount:order.total});
    if(order.refundRef&&order.cancelledAt!==undefined) {
      rows.push({reference:order.refundRef,orderId:order.id,at:order.cancelledAt,
        kind:'refund',amount:order.total});
    }
  }
  // 联营套餐按柜台自己的份额入账；退款在实际发生期冲回本方份额，不触碰另一柜台。
  for(const combo of Object.values(state.combos)) {
    for(const line of combo.lines) {
      if(line.vendorId!==stationId) continue;
      rows.push({reference:combo.saleRef,orderId:combo.id,at:combo.paidAt,
        kind:'sale',amount:line.lineCents});
      for(const refund of line.refunds) {
        rows.push({reference:refund.refundRef,orderId:combo.id,at:refund.at,
          kind:'refund',amount:refund.cents});
      }
    }
  }
  return rows.sort((a,b)=>a.at-b.at||a.reference.localeCompare(b.reference));
}

function figures(lines:TradingLine[],rate:number) {
  const gross=lines.filter(x=>x.kind==='sale').reduce((sum,row)=>sum+row.amount,0);
  const refunded=lines.filter(x=>x.kind==='refund').reduce((sum,row)=>sum+row.amount,0);
  const remitted=gross-refunded;
  const commission=Math.sign(remitted)*Math.floor(Math.abs(remitted)*rate/10000);
  return {gross,refunded,remitted,commission,payable:remitted-commission};
}

export function marketRate(state:State,cmd:Command) {
  manager(cmd.actor);
  only(cmd.data,['marketId','commissionBps']);
  const market=found(state.markets,id(cmd.data.marketId,'市集'),'市集');
  check(market.status==='planned','rate_frozen','市集开放后费率已经冻结');
  const bps=number(cmd.data.commissionBps,'万分费率',0,5000);
  state.marketRates[market.id]=bps;
  return result(market.id,{commissionBps:bps});
}

export function unbilledTrading(state:State,stationId:string) {
  // 联营套餐的同一收款凭证在两个柜台各生成一条本方份额流水；
  // 已结算判断改为逐条计数，避免同柜台的套餐销售流水被账单引用后整组误排除。
  const used=new Map<string,number>();
  for(const bill of Object.values(state.merchantBills).filter(row=>row.stationId===stationId)) {
    for(const line of bill.lines) used.set(line.reference,(used.get(line.reference)??0)+1);
  }
  const remaining=new Map(used);
  return tradingLines(state,stationId).filter(row=>{
    const left=remaining.get(row.reference)??0;
    if(left>0) {
      remaining.set(row.reference,left-1);
      return false;
    }
    return true;
  });
}

export function draftMerchantBill(state:State,who:Actor,stationId:string,from:number,until:number) {
  const at=station(state,who,stationId,'vendor');
  check(until>from&&until<=state.clock,'invalid_range','只能结算已结束的有效区间');
  check(!Object.values(state.merchantBills).some(row=>
    row.stationId===stationId&&row.from<until&&from<row.until),'bill_overlap','区间与已出账单重叠');
  const lines=unbilledTrading(state,stationId).filter(row=>row.at>=from&&row.at<until);
  const rate=state.marketRates[at.marketId]??0;
  return {stationId,marketId:at.marketId,from,until,lines,...figures(lines,rate),rate};
}

export function issueMerchantBill(state:State,cmd:Command) {
  manager(cmd.actor);
  only(cmd.data,['billId','stationId','from','until','references','expectedPayable']);
  const billId=id(cmd.data.billId,'经营方账单');
  unused(state.merchantBills,billId,'经营方账单');
  const stationId=id(cmd.data.stationId,'经营站');
  const from=number(cmd.data.from,'起始');
  const until=number(cmd.data.until,'结束');
  const draft=draftMerchantBill(state,cmd.actor,stationId,from,until);
  check(draft.lines.length>0,'empty_bill','本期无待结清的商品款');
  check(Array.isArray(cmd.data.references),'invalid_list','请提交原核对凭证清单',400);
  const references=new Set(cmd.data.references.map(x=>id(x,'凭证')));
  check(references.size===draft.lines.length && references.size===cmd.data.references.length &&
    draft.lines.every(row=>references.has(row.reference)),'bill_stale','结算凭证已变化');
  check(number(cmd.data.expectedPayable,'应划款',-Number.MAX_SAFE_INTEGER)===draft.payable,
    'bill_amount','确认金额与成交款和退款不一致');
  const {rate,...fields}=draft;
  const bill:MerchantBill={id:billId,...fields,signedAt:cmd.at};
  state.merchantBills[bill.id]=bill;
  return result(bill.id,{bill,commissionBps:rate});
}

export function merchantStatement(state:State,who:Actor,stationId:string) {
  const at=station(state,who,stationId,'vendor');
  const rate=state.marketRates[at.marketId]??0;
  const closed=Object.values(state.merchantBills).filter(row=>row.stationId===stationId)
    .sort((a,b)=>a.from-b.from||a.id.localeCompare(b.id));
  const lines=unbilledTrading(state,stationId);
  return {stationId,rate,bills:closed,pending:{...figures(lines,rate),lines}};
}

export function reconcileMerchants(state:State,marketId:string) {
  const errors:Array<{bill:string;message:string}>=[];
  // 同一份套餐凭证在两个柜台各有一条份额流水，键必须包含柜台并按出现次数核对。
  const seen=new Map<string,number>();
  for(const bill of Object.values(state.merchantBills).filter(row=>row.marketId===marketId)) {
    const current=new Map<string,TradingLine[]>();
    for(const row of tradingLines(state,bill.stationId)) {
      const list=current.get(row.reference)??[];
      list.push(row);
      current.set(row.reference,list);
    }
    const matched=new Map<string,number>();
    for(const line of bill.lines) {
      const index=matched.get(line.reference)??0;
      const entry=current.get(line.reference)?.[index];
      const key=bill.stationId+'|'+line.reference;
      if(!entry||entry.orderId!==line.orderId||entry.amount!==line.amount||entry.kind!==line.kind||
        entry.at!==line.at||line.at<bill.from||line.at>=bill.until||
        (seen.get(key)??0)!==index) {
        errors.push({bill:bill.id,message:'原收退凭证与签发明细不相符'});
      }
      matched.set(line.reference,index+1);
      seen.set(key,index+1);
    }
    const recomputed=figures(bill.lines,state.marketRates[marketId]??0);
    for(const [key,value] of Object.entries(recomputed) as Array<[keyof typeof recomputed,number]>) {
      if(bill[key]!==value) errors.push({bill:bill.id,message:'无法从凭证重算 '+key});
    }
  }
  return errors;
}
