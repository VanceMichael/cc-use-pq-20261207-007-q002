import type { Actor, Cup, State } from '../core/model.js';
import { manager, station } from '../core/access.js';
import { check, found } from '../core/validate.js';
import { depositPosition } from '../finance/ledger.js';
import { planFor } from './catalogue.js';

function bucket() {
  return {clean:0,issued:0,dirty:0,washing:0,quarantine:0,retired:0,inTransit:0,available:0};
}

function add(count: ReturnType<typeof bucket>, cup: Cup) {
  count[cup.status]+=1;
  if (cup.transferId) count.inTransit+=1;
  if (cup.status==='clean' && !cup.transferId) count.available+=1;
}

export function stationInventory(state: State, who: Actor, stationId: string) {
  const at=station(state,who,stationId);
  const entries=Object.values(state.cups).filter(cup=>cup.stationId===at.id)
    .sort((a,b)=>a.id.localeCompare(b.id));
  const totals=bucket();
  const byKind=new Map<string,ReturnType<typeof bucket>>();
  const cups=entries.map(cup=>{
    const count=byKind.get(cup.kind)??bucket();
    add(totals,cup);
    add(count,cup);
    byKind.set(cup.kind,count);
    const policy=planFor(state,cup.marketId,cup.kind);
    return {...cup,remainingCycles:Math.max(0,policy.washLimit-cup.cycles)};
  });
  return {station:at,totals,byKind:[...byKind.entries()].map(([kind,count])=>({kind,...count})),cups};
}

export function transferList(state: State, who: Actor, stationId: string, pendingOnly: boolean) {
  const at=station(state,who,stationId);
  return Object.values(state.transfers).filter(x=>
    (x.source===at.id || x.target===at.id) && (!pendingOnly || x.status==='pending'))
    .sort((a,b)=>a.createdAt-b.createdAt || a.id.localeCompare(b.id))
    .map(x=>({...x,direction:x.source===at.id?'outbound':'inbound'}));
}

export function marketOverview(state: State, who: Actor, marketId: string) {
  manager(who);
  const market=found(state.markets,marketId,'市集');
  const totals=bucket();
  const inventory=Object.values(state.stations).filter(x=>x.marketId===marketId).map(at=>{
    const entries=Object.values(state.cups).filter(cup=>cup.stationId===at.id);
    const count=bucket();
    for (const cup of entries) {
      add(count,cup);
      add(totals,cup);
    }
    return {stationId:at.id,kind:at.kind,...count};
  });
  const open=Object.values(state.loans).filter(x=>x.marketId===marketId && x.status==='open');
  const late=open.filter(x=>x.dueAt<state.clock);
  const deposits=depositPosition(state,marketId);
  return {market,totals,inventory,openLoans:open.length,lateLoans:late.map(x=>x.id),deposits,
    pendingTransfers:Object.values(state.transfers).filter(x=>x.marketId===marketId && x.status==='pending').length,
    washing:Object.values(state.washes).filter(x=>x.marketId===marketId && x.status==='washing').length,
    incidents:Object.values(state.incidents).filter(x=>x.marketId===marketId && x.state==='open').length};
}

export function loanStatus(state: State, who: Actor, loanId: string, customerRef: string) {
  const loan=found(state.loans,loanId,'借用');
  check(who.role==='manager' || loan.customerRef===customerRef,
    'wrong_customer','顾客凭证不匹配',403);
  if(who.role!=='manager') {
    const at=station(state,who,who.scope);
    check(at.marketId===loan.marketId && (at.kind==='return' || at.id===loan.vendorId),
      'forbidden','本站无权查询该借用',403);
  }
  const payments=Object.values(state.payments).filter(x=>x.loanId===loan.id)
    .map(({id,kind,amount,at,stationId})=>({id,kind,amount,at,stationId}));
  return {loan,payments,overdue:loan.status==='open' && state.clock>loan.dueAt};
}
