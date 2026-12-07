import type { Actor,Command,State } from '../core/model.js';
import { result } from '../core/model.js';
import { manager,station } from '../core/access.js';
import { check,found,id,only,string,unused,version } from '../core/validate.js';

export interface Recall {
  id: string;
  marketId: string;
  lotId: string;
  vendorId: string;
  reason: string;
  at: number;
  withdrawn: number;
  affected: Array<{orderId:string;quantity:number;state:'waiting'|'collected'}>;
  done: string[];
  state: 'open'|'closed';
  revision: number;
}
export function recallLot(state:State,cmd:Command) {
  manager(cmd.actor);
  only(cmd.data,['recallId','lotId','revision','reason']);
  const recallId=id(cmd.data.recallId,'召回单');
  unused(state.recalls,recallId,'召回单');
  const lot=found(state.lots,id(cmd.data.lotId,'批次'),'批次');
  version(cmd.data.revision,lot.revision);
  check(found(state.markets,lot.marketId,'市集').status!=='closed','market_closed','市集已结束');
  check(!Object.values(state.recalls).some(row=>row.lotId===lot.id),'lot_recalled','批次已经召回');
  const affected:Recall['affected']=[];
  for(const order of Object.values(state.orders)) {
    if(order.status==='cancelled'||order.vendorId!==lot.vendorId) continue;
    const quantity=order.lines.flatMap(line=>line.lots).filter(x=>x.lotId===lot.id)
      .reduce((sum,x)=>sum+x.quantity,0);
    if(quantity) affected.push({orderId:order.id,quantity,state:order.status==='paid'?'waiting':'collected'});
  }
  const row:Recall={
    id:recallId,marketId:lot.marketId,lotId:lot.id,vendorId:lot.vendorId,
    reason:string(cmd.data.reason,'召回依据'),at:cmd.at,withdrawn:lot.remaining,
    affected,done:[],state:'open',revision:1
  };
  lot.withdrawn+=lot.remaining;
  lot.remaining=0;
  lot.revision+=1;
  state.recalls[recallId]=row;
  return result(recallId,row);
}

export function recallFor(state:State,lotId:string) {
  return Object.values(state.recalls).find(row=>row.lotId===lotId);
}

export function acknowledgeContact(state:State,cmd:Command) {
  only(cmd.data,['recallId','revision','orderId','note']);
  const recall=found(state.recalls,id(cmd.data.recallId,'召回单'),'召回单');
  station(state,cmd.actor,recall.vendorId,'vendor');
  version(cmd.data.revision,recall.revision);
  const orderId=id(cmd.data.orderId,'订单');
  check(recall.state==='open'&&!recall.done.includes(orderId),'recall_state','不需要再次登记通知');
  check(recall.affected.some(row=>row.orderId===orderId&&row.state==='collected'),
    'not_collected','只有已取货的接触人需要登记通知');
  const note=string(cmd.data.note,'联络结果');
  recall.done.push(orderId);
  recall.revision+=1;
  return result(recall.id,{recall,note});
}

export function closeRecall(state:State,cmd:Command) {
  manager(cmd.actor);
  only(cmd.data,['recallId','revision']);
  const recall=found(state.recalls,id(cmd.data.recallId,'召回单'),'召回单');
  version(cmd.data.revision,recall.revision);
  check(recall.state==='open','recall_state','召回已经闭合');
  const pending=recall.affected.filter(row=>row.state==='collected'?!recall.done.includes(row.orderId):
    state.orders[row.orderId]?.status!=='cancelled');
  check(!pending.length,'recall_pending','仍有未取消订单或未联系的已取货人');
  recall.state='closed';
  recall.revision+=1;
  return result(recall.id,recall);
}

export function recallDesk(state:State,who:Actor,stationId:string) {
  const at=station(state,who,stationId,'vendor');
  return {
    stationId,
    recalls:Object.values(state.recalls).filter(row=>row.vendorId===at.id)
      .sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id))
      .map(row=>({...row,cases:row.affected.map(item=>{
        const order=found(state.orders,item.orderId,'订单');
        const complete=item.state==='collected'?row.done.includes(item.orderId):order.status==='cancelled';
        return {...item,complete,customerRef:order.customerRef};
      })}))
  };
}
