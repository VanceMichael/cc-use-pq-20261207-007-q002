import { Store } from '../src/core/store.js';
import { Service } from '../src/service.js';
import type { Actor } from '../src/core/model.js';

export const chief:Actor={id:'chief',scope:'all',role:'manager'};
export const vendor:Actor={id:'vendor-staff',scope:'vendor-a',role:'vendor'};
export const other:Actor={id:'other-staff',scope:'vendor-b',role:'vendor'};
export const returns:Actor={id:'return-staff',scope:'return-a',role:'return-desk'};
export const wash:Actor={id:'wash-staff',scope:'wash-a',role:'wash-desk'};

export function setup(file=':memory:',limit=4) {
  const store=new Store(file);
  const service=new Service(store);
  let sequence=0;
  const send=(action:string,data:Record<string,unknown>,at=0,actor=chief,id?:string)=>
    service.submit({action,data,at,actor,id:id??'test-'+(++sequence)});
  send('create-market',{marketId:'market',name:'站台市集',starts:10,ends:100});
  for(const [kind,stationId,operator] of [
    ['vendor','vendor-a',vendor.id],['vendor','vendor-b',other.id],
    ['return','return-a',returns.id],['wash','wash-a',wash.id]
  ]) {
    send('add-station',{marketId:'market',kind,stationId,operator,name:stationId});
  }
  send('add-plan',{planId:'mug',marketId:'market',kind:'mug',deposit:500,graceMinutes:10,washLimit:limit});
  send('add-plan',{planId:'glass',marketId:'market',kind:'glass',deposit:700,graceMinutes:15,washLimit:5});
  send('market-rate',{marketId:'market',commissionBps:250});
  send('register-cups',{stationId:'vendor-a',kind:'mug',cupIds:['cup-a','cup-b','cup-c']});
  send('register-cups',{stationId:'vendor-a',kind:'glass',cupIds:['cup-glass']});
  send('open-market',{marketId:'market'});
  return {store,service,send};
}

export type Harness=ReturnType<typeof setup>;

export function products(h:Harness) {
  h.send('add-product',{productId:'tea',stationId:'vendor-a',name:'热茶',cents:1400,cupKind:'mug'},1,vendor);
  h.send('add-product',{productId:'roll',stationId:'vendor-a',name:'面包卷',cents:601,cupKind:null},1,vendor);
  h.send('receive-lot',{lotId:'tea-early',productId:'tea',quantity:1,expiresAt:30},2,vendor);
  h.send('receive-lot',{lotId:'tea-late',productId:'tea',quantity:3,expiresAt:90},3,vendor);
  h.send('receive-lot',{lotId:'roll-a',productId:'roll',quantity:10,expiresAt:80},3,vendor);
}

export function drink(orderId:string,cupId='cup-a') {
  return {orderId,stationId:'vendor-a',customerRef:'customer-'+orderId,saleRef:'sale-'+orderId,
    paidCents:1400,lines:[{productId:'tea',revision:1,quantity:1}],
    cups:[{cupId,loanId:'loan-'+orderId,paymentId:'dep-'+orderId,paymentRef:'paper-'+orderId}]};
}

export function bread(orderId:string,quantity=1) {
  return {orderId,stationId:'vendor-a',customerRef:'customer-'+orderId,saleRef:'sale-'+orderId,
    paidCents:601*quantity,lines:[{productId:'roll',revision:1,quantity}],cups:[]};
}

export function refund(orderId:string,cupId='cup-a') {
  return {loanId:'loan-'+orderId,cupId,revision:1,stationId:'return-a',customerRef:'customer-'+orderId,
    refundId:'refund-'+orderId,refundRef:'return-'+orderId};
}
