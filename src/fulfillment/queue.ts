import type { Actor, State } from '../core/model.js';
import { manager, station } from '../core/access.js';
import { found, check } from '../core/validate.js';

export function washDesk(state: State, user: Actor, stationId: string) {
  const at=station(state,user,stationId,'wash');
  const awaiting=Object.values(state.cups).filter(cup=>cup.stationId===at.id &&
    cup.status==='dirty' && !cup.transferId);
  const incoming=Object.values(state.transfers).filter(row=>row.target===at.id && row.status==='pending');
  const washing=Object.values(state.washes).filter(row=>row.stationId===at.id && row.status==='washing');
  const byKind=new Map<string,{kind:string;cupIds:string[];count:number}>();
  for(const cup of awaiting) {
    const row=byKind.get(cup.kind)??{kind:cup.kind,cupIds:[],count:0};
    row.cupIds.push(cup.id);
    row.count+=1;
    byKind.set(cup.kind,row);
  }
  return {
    stationId,at:state.clock,
    awaiting:[...byKind.values()].sort((a,b)=>a.kind.localeCompare(b.kind)),
    incoming:incoming.map(row=>({transferId:row.id,source:row.source,count:row.items.length})),
    washing:washing.map(row=>({batchId:row.id,count:row.items.length,earliestFinish:row.startedAt+5,
      mayFinish:state.clock>=row.startedAt+5})),
    incidents:Object.values(state.incidents).filter(row=>row.stationId===at.id && row.state==='open')
  };
}

export function overdueDesk(state: State, user: Actor, marketId: string, limit: number) {
  manager(user);
  found(state.markets,marketId,'市集');
  check(Number.isInteger(limit) && limit>=1 && limit<=200,'invalid_limit','条数范围无效',400);
  const rows=Object.values(state.loans).filter(row=>row.marketId===marketId &&
    row.status==='open' && row.dueAt<state.clock).sort((a,b)=>a.dueAt-b.dueAt || a.id.localeCompare(b.id));
  return {marketId,clock:state.clock,total:rows.length,liability:rows.reduce((sum,row)=>sum+row.amount,0),
    entries:rows.slice(0,limit).map(row=>({
      loanId:row.id,cupId:row.cupId,vendorId:row.vendorId,amount:row.amount,
      dueAt:row.dueAt,lateBy:state.clock-row.dueAt,revision:row.revision
    }))};
}
