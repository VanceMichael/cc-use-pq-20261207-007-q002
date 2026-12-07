import { recallFor } from '../fulfillment/recall.js';
import { result } from '../core/model.js';
import type { Command,State } from '../core/model.js';
import { station,selling } from '../core/access.js';
import { check,found,id,number,object,only,string,unused,version } from '../core/validate.js';
import { allocate,releaseAllocation } from './catalogue.js';
import type { Allocation } from './catalogue.js';
import { issueCup } from './loans.js';

export interface OrderLine {
  productId: string;
  quantity: number;
  cents: number;
  productName: string;
  cupKind: string|null;
  lots: Allocation[];
}
export interface Order {
  id: string;
  vendorId: string;
  marketId: string;
  customerRef: string;
  lines: OrderLine[];
  loanIds: string[];
  total: number;
  saleRef: string;
  paidAt: number;
  status: 'paid'|'collected'|'cancelled';
  revision: number;
  collectedAt?: number;
  cancelledAt?: number;
  refundRef?: string;
}
interface DrinkCup {
  cupId:string;
  loanId:string;
  paymentId:string;
  paymentRef:string;
}

function cupMaterial(raw:unknown):DrinkCup {
  const row=object(raw);
  only(row,['cupId','loanId','paymentId','paymentRef']);
  return {cupId:id(row.cupId,'杯具'),loanId:id(row.loanId,'借用'),
    paymentId:id(row.paymentId,'押金流水'),paymentRef:id(row.paymentRef,'押金凭证')};
}

function checkReference(state:State,reference:string) {
  check(!Object.values(state.orders).some(row=>row.saleRef===reference||row.refundRef===reference) &&
    !Object.values(state.payments).some(row=>row.reference===reference),
    'reference_reused','该收退凭证已用于其它业务');
}

export function payOrder(state:State,cmd:Command) {
  const data=cmd.data;
  only(data,['orderId','stationId','customerRef','saleRef','paidCents','lines','cups']);
  const at=station(state,cmd.actor,id(data.stationId,'经营站'),'vendor');
  selling(found(state.markets,at.marketId,'市集'),cmd.at);
  const orderId=id(data.orderId,'订单');
  unused(state.orders,orderId,'订单');
  const customerRef=id(data.customerRef,'顾客');
  const saleRef=id(data.saleRef,'商品收款凭证');
  checkReference(state,saleRef);
  check(Array.isArray(data.lines)&&data.lines.length>0&&data.lines.length<=40,'invalid_lines','商品清单无效',400);
  check(Array.isArray(data.cups)&&data.cups.length<=80,'invalid_cups','杯具清单无效',400);
  const selected=data.lines.map(raw=>{
    const row=object(raw);
    only(row,['productId','revision','quantity']);
    const product=found(state.products,id(row.productId,'商品'),'商品');
    version(row.revision,product.revision);
    check(product.vendorId===at.id,'wrong_vendor','商品属于另一经营站');
    return {product,quantity:number(row.quantity,'数量',1,80)};
  });
  check(new Set(selected.map(x=>x.product.id)).size===selected.length,'duplicate_product','商品行重复');
  const required=new Map<string,number>();
  const total=selected.reduce((sum,row)=>sum+row.product.cents*row.quantity,0);
  check(number(data.paidCents,'商品款',1)===total,'wrong_amount','商品款与已报价不一致');
  for(const {product,quantity} of selected) {
    if(product.cupKind) required.set(product.cupKind,(required.get(product.cupKind)??0)+quantity);
  }
  const cups=data.cups.map(cupMaterial);
  check(new Set(cups.map(row=>row.cupId)).size===cups.length,'duplicate_cup','实物杯具重复');
  check(cups.length===[...required.values()].reduce((sum,n)=>sum+n,0),'cup_count','杯具与饮品数量不一致');
  const supplied=new Map<string,number>();
  for(const details of cups) {
    const cup=found(state.cups,details.cupId,'杯具');
    supplied.set(cup.kind,(supplied.get(cup.kind)??0)+1);
    checkReference(state,details.paymentRef);
    check(details.paymentRef!==saleRef,'reference_reused','商品和押金要分别登记凭证');
  }
  check(supplied.size===required.size&&[...required].every(([key,n])=>supplied.get(key)===n),
    'cup_kind','杯型与所购商品不一致');
  const lines:OrderLine[]=selected.map(({product,quantity})=>({
    productId:product.id,quantity,cents:product.cents,productName:product.name,cupKind:product.cupKind,
    lots:allocate(state,product,quantity,cmd.at)
  }));
  const loanIds:string[]=[];
  for(const details of cups) {
    issueCup(state,{...cmd,data:{...details,stationId:at.id,customerRef}});
    loanIds.push(details.loanId);
  }
  const order:Order={id:orderId,vendorId:at.id,marketId:at.marketId,customerRef,
    lines,loanIds,total,saleRef,paidAt:cmd.at,status:'paid',revision:1};
  state.orders[order.id]=order;
  return result(order.id,order);
}

function paidOrder(state:State,cmd:Command) {
  const order=found(state.orders,id(cmd.data.orderId,'订单'),'订单');
  station(state,cmd.actor,order.vendorId,'vendor');
  version(cmd.data.revision,order.revision);
  check(order.status==='paid','order_closed','订单已取货或取消');
  return order;
}

export function collectOrder(state:State,cmd:Command) {
  only(cmd.data,['orderId','revision','customerRef']);
  const order=paidOrder(state,cmd);
  check(id(cmd.data.customerRef,'取货凭证')===order.customerRef,'wrong_customer','取货凭证不同');
  for(const line of order.lines) {
    for(const allocation of line.lots) {
      const lot=found(state.lots,allocation.lotId,'批次');
      check(!recallFor(state,lot.id),'recalled_order','存在召回批次，不能交货');
      check(lot.expiresAt>cmd.at,'expired_order','已分配批次到期，需取消订单后重新购买');
    }
  }
  check(order.loanIds.every(id=>state.loans[id]?.status==='open'),
    'cup_returned','已退还配套杯具的订单不能取货');
  order.status='collected';
  order.collectedAt=cmd.at;
  order.revision+=1;
  return result(order.id,order);
}

export function cancelOrder(state:State,cmd:Command) {
  only(cmd.data,['orderId','revision','refundRef','reason']);
  const order=paidOrder(state,cmd);
  check(order.loanIds.every(key=>['returned','forfeited'].includes(state.loans[key]?.status)),
    'return_cups_first','取消前配套杯具须先结清押金');
  const refundRef=id(cmd.data.refundRef,'商品退款凭证');
  checkReference(state,refundRef);
  const reason=string(cmd.data.reason,'取消原因');
  for(const line of order.lines) {
    for(const alloc of line.lots) releaseAllocation(state,alloc,cmd.at);
  }
  order.status='cancelled';
  order.cancelledAt=cmd.at;
  order.refundRef=refundRef;
  order.revision+=1;
  return result(order.id,{order,reason,refunded:order.total});
}
