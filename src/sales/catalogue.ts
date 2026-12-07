import { recallFor } from '../fulfillment/recall.js';
import type { Command, State } from '../core/model.js';
import { result } from '../core/model.js';
import { selling, station } from '../core/access.js';
import { check, found, id, number, only, string, unused, version } from '../core/validate.js';

export interface Product {
  id: string;
  vendorId: string;
  marketId: string;
  name: string;
  cents: number;
  cupKind: string | null;
  active: boolean;
  revision: number;
}
export interface Lot {
  id: string;
  productId: string;
  vendorId: string;
  marketId: string;
  quantity: number;
  remaining: number;
  expiresAt: number;
  receivedAt: number;
  withdrawn: number;
  revision: number;
}

export function addProduct(state: State, cmd: Command) {
  const data=cmd.data;
  only(data,['productId','stationId','name','cents','cupKind']);
  const at=station(state,cmd.actor,id(data.stationId,'经营站'),'vendor');
  check(found(state.markets,at.marketId,'市集').status!=='closed','market_closed','市集已结束');
  const productId=id(data.productId,'商品');
  unused(state.products,productId,'商品');
  const cupKind=data.cupKind===null?null:id(data.cupKind,'杯型');
  check(cupKind===null||Object.values(state.plans).some(x=>x.kind===cupKind&&x.marketId===at.marketId),
    'unknown_cup_kind','商品所需杯型未登记');
  const value={
    id:productId,vendorId:at.id,marketId:at.marketId,name:string(data.name,'商品名'),
    cents:number(data.cents,'单价分',1,1000000),cupKind,active:true,revision:1
  };
  state.products[productId]=value;
  return result(productId,value);
}

export function setProduct(state: State,cmd: Command) {
  const data=cmd.data;
  only(data,['productId','revision','cents','active']);
  const product=found(state.products,id(data.productId,'商品'),'商品');
  station(state,cmd.actor,product.vendorId,'vendor');
  version(data.revision,product.revision);
  check(found(state.markets,product.marketId,'市集').status!=='closed','market_closed','市集已结束');
  check(typeof data.active==='boolean','invalid_active','启用状态必须为布尔值',400);
  product.active=data.active;
  product.cents=number(data.cents,'单价分',1,1000000);
  product.revision+=1;
  return result(product.id,product);
}

export function receiveLot(state: State,cmd: Command) {
  const data=cmd.data;
  only(data,['lotId','productId','quantity','expiresAt']);
  const product=found(state.products,id(data.productId,'商品'),'商品');
  station(state,cmd.actor,product.vendorId,'vendor');
  check(found(state.markets,product.marketId,'市集').status!=='closed','market_closed','市集已结束');
  const lotId=id(data.lotId,'进货批次');
  unused(state.lots,lotId,'进货批次');
  const quantity=number(data.quantity,'实收量',1,100000);
  const value={
    id:lotId,productId:product.id,vendorId:product.vendorId,marketId:product.marketId,
    quantity,remaining:quantity,expiresAt:number(data.expiresAt,'有效期',cmd.at+1),
    receivedAt:cmd.at,withdrawn:0,revision:1
  };
  state.lots[lotId]=value;
  return result(lotId,value);
}

export function withdrawLot(state: State,cmd: Command) {
  const data=cmd.data;
  only(data,['lotId','revision','quantity','reason']);
  const lot=found(state.lots,id(data.lotId,'进货批次'),'进货批次');
  station(state,cmd.actor,lot.vendorId,'vendor');
  version(data.revision,lot.revision);
  const quantity=number(data.quantity,'撤下量',1,lot.remaining);
  const reason=string(data.reason,'撤下原因');
  lot.remaining-=quantity;
  lot.withdrawn+=quantity;
  lot.revision+=1;
  return result(lot.id,{lot,reason});
}

export function sellable(state: State,product: Product,at: number): Lot[] {
  if(!product.active) return [];
  return Object.values(state.lots).filter(row=>row.productId===product.id && row.remaining>0 &&
    row.expiresAt>at).sort((a,b)=>a.expiresAt-b.expiresAt || a.receivedAt-b.receivedAt ||
      a.id.localeCompare(b.id));
}

export interface Allocation {
  lotId: string;
  quantity: number;
}

export function allocate(state: State,product:Product,quantity:number,at:number): Allocation[] {
  selling(found(state.markets,product.marketId,'市集'),at);
  check(product.active,'inactive_product','商品已下架');
  const lots=sellable(state,product,at);
  check(lots.reduce((sum,row)=>sum+row.remaining,0)>=quantity,'short_stock','可用批次库存不足');
  const allocations:Allocation[]=[];
  let needed=quantity;
  for(const lot of lots) {
    if(needed===0) break;
    const take=Math.min(lot.remaining,needed);
    lot.remaining-=take;
    lot.revision+=1;
    needed-=take;
    allocations.push({lotId:lot.id,quantity:take});
  }
  return allocations;
}

export function releaseAllocation(state: State,allocation: Allocation,at:number) {
  const lot=found(state.lots,allocation.lotId,'进货批次');
  if(at>=lot.expiresAt||recallFor(state,lot.id)) {
    lot.withdrawn+=allocation.quantity;
  }else {
    lot.remaining+=allocation.quantity;
  }
  check(lot.remaining+lot.withdrawn<=lot.quantity,'stock_mismatch','库存恢复超出原进货量',500);
  lot.revision+=1;
}
