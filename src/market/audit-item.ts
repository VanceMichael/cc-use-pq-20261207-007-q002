import type { Actor,State } from '../core/model.js';
import { manager } from '../core/access.js';
import { found,check } from '../core/validate.js';

interface Event {
  at: number;
  kind: 'loan'|'return'|'forfeit'|'dispatch'|'receive'|'recall'|'wash-start'|
    'wash-finish'|'isolation'|'resolution';
  reference: string;
  station: string;
  detail?: string;
}

export function cupTimeline(state:State,who:Actor,cupId:string,from:number,until:number) {
  manager(who);
  check(from<until,'invalid_range','筛选区间不合法',400);
  const cup=found(state.cups,cupId,'杯具');
  const entries:Event[]=[];
  for(const loan of Object.values(state.loans).filter(row=>row.cupId===cupId)) {
    entries.push({at:loan.issuedAt,kind:'loan',reference:loan.id,station:loan.vendorId});
    if(loan.returnedAt!==undefined&&loan.returnStation) {
      entries.push({at:loan.returnedAt,kind:'return',reference:loan.id,station:loan.returnStation});
    }
    const forfeit=Object.values(state.payments).find(row=>row.loanId===loan.id&&row.kind==='forfeit');
    if(forfeit) entries.push({at:forfeit.at,kind:'forfeit',reference:loan.id,station:forfeit.stationId});
  }
  for(const transfer of Object.values(state.transfers).filter(row=>row.items.includes(cupId))) {
    entries.push({at:transfer.createdAt,kind:'dispatch',reference:transfer.id,station:transfer.source});
    if(transfer.completedAt!==undefined) {
      entries.push({at:transfer.completedAt,kind:transfer.status==='received'?'receive':'recall',
        reference:transfer.id,station:transfer.status==='received'?transfer.target:transfer.source});
    }
  }
  for(const wash of Object.values(state.washes).filter(row=>row.items.includes(cupId))) {
    entries.push({at:wash.startedAt,kind:'wash-start',reference:wash.id,station:wash.stationId});
    if(wash.finishedAt!==undefined) {
      const outcome=wash.outcomes.find(row=>row.cupId===cupId);
      entries.push({at:wash.finishedAt,kind:'wash-finish',reference:wash.id,station:wash.stationId,
        detail:outcome?.result});
    }
  }
  for(const incident of Object.values(state.incidents).filter(row=>row.cupId===cupId)) {
    entries.push({at:incident.reportedAt,kind:'isolation',reference:incident.id,station:incident.stationId,
      detail:incident.reason});
    if(incident.resolvedAt!==undefined) {
      entries.push({at:incident.resolvedAt,kind:'resolution',reference:incident.id,station:incident.stationId,
        detail:incident.outcome});
    }
  }
  return {cup,from,until,entries:entries.filter(row=>row.at>=from&&row.at<until)
    .sort((a,b)=>a.at-b.at||a.reference.localeCompare(b.reference)||a.kind.localeCompare(b.kind))};
}

export function lotTimeline(state:State,who:Actor,lotId:string) {
  manager(who);
  const lot=found(state.lots,lotId,'进货批次');
  const rows=Object.values(state.orders).flatMap(order=>{
    const quantity=order.lines.flatMap(line=>line.lots).filter(a=>a.lotId===lotId)
      .reduce((sum,item)=>sum+item.quantity,0);
    return quantity?[{orderId:order.id,quantity,status:order.status,
      paidAt:order.paidAt,collectedAt:order.collectedAt,cancelledAt:order.cancelledAt}]:[];
  }).sort((a,b)=>a.paidAt-b.paidAt||a.orderId.localeCompare(b.orderId));
  const comboRows=Object.values(state.combos).flatMap(combo=>
    combo.lines.flatMap(line=>{
      const units=line.units.filter(unit=>unit.lotId===lotId);
      return units.length?[{comboId:combo.id,lineId:line.lineId,vendorId:line.vendorId,
        quantity:units.length,status:line.status,paidAt:combo.paidAt}]:[];
    })).sort((a,b)=>a.paidAt-b.paidAt||a.comboId.localeCompare(b.comboId));
  const recall=Object.values(state.recalls).find(item=>item.lotId===lotId);
  const committed=rows.filter(row=>row.status!=='cancelled').reduce((sum,row)=>sum+row.quantity,0)+
    comboRows.reduce((sum,row)=>sum+row.quantity,0);
  return {lot,rows,comboRows,recall:recall??null,committed,
    balance:lot.quantity-lot.remaining-lot.withdrawn-committed};
}
