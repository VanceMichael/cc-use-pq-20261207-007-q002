import type { Actor, Closing, Command, State } from '../core/model.js';
import { result } from '../core/model.js';
import { manager, station } from '../core/access.js';
import { check, found, id, number, only, unused } from '../core/validate.js';
import { aggregate, signedCash, unclosedPayments } from './ledger.js';

export function closingPreview(state: State, actor: Actor, stationId: string, from: number, until: number) {
  station(state,actor,stationId);
  check(from<until && until<=state.clock,'invalid_window','只能预览已到期的有效区间',400);
  const overlaps=Object.values(state.closings).some(row=>row.stationId===stationId &&
    row.from<until && from<row.until);
  check(!overlaps,'closing_overlap','本区间与已签账单重叠');
  const rows=unclosedPayments(state,stationId,from,until);
  return { stationId,from,until, ...aggregate(rows),
    payments:rows.map(row=>({ id:row.id,kind:row.kind,amount:row.amount,at:row.at,cash:signedCash(row) })) };
}

export function signClosing(state: State, cmd: Command) {
  const data=cmd.data;
  only(data,['closingId','stationId','from','until','counted','expectedPayments']);
  const closingId=id(data.closingId,'结算单');
  unused(state.closings,closingId,'结算单');
  const stationId=id(data.stationId,'站点');
  const at=station(state,cmd.actor,stationId);
  const from=number(data.from,'起始',0);
  const until=number(data.until,'截止',from+1,cmd.at);
  check(Array.isArray(data.expectedPayments),'invalid_list','需提交已核对的流水编号清单',400);
  const expected=data.expectedPayments.map(x=>id(x,'流水'));
  check(new Set(expected).size===expected.length,'duplicate_item','清单含重复流水');
  const draft=closingPreview(state,cmd.actor,stationId,from,until);
  check(expected.length===draft.payments.length && draft.payments.every(x=>expected.includes(x.id)),
    'closing_stale','对账凭证已变化，请重取本期清单');
  const counted=number(data.counted,'实点净额',-100000000,100000000);
  const value: Closing={
    id:closingId,stationId,marketId:at.marketId,from,until,
    deposits:draft.deposits,refunds:draft.refunds,forfeits:draft.forfeits,
    counted,variance:counted-draft.cashNet,payments:expected.sort(),signedAt:cmd.at
  };
  check(value.variance===0 || cmd.actor.role==='manager',
    'cash_variance','有差异时须由主管签账');
  state.closings[closingId]=value;
  return result(closingId,value);
}

export function marketCash(state: State, actor: Actor, marketId: string) {
  manager(actor);
  found(state.markets,marketId,'市集');
  const signed=Object.values(state.closings).filter(row=>row.marketId===marketId);
  const closedIds=new Set(signed.flatMap(row=>row.payments));
  const stations=Object.values(state.stations).filter(row=>row.marketId===marketId).map(at=>{
    const payments=Object.values(state.payments).filter(row=>row.stationId===at.id);
    const closed=payments.filter(row=>closedIds.has(row.id));
    const missing=payments.filter(row=>!closedIds.has(row.id));
    const statements=signed.filter(row=>row.stationId===at.id);
    return {
      stationId:at.id,kind:at.kind,
      posted:aggregate(payments),
      closed:aggregate(closed),
      unclosed:aggregate(missing),
      variance:statements.reduce((sum,row)=>sum+row.variance,0),
      signed:statements.map(row=>row.id),
      pending:missing.map(row=>row.id)
    };
  });
  return {marketId,stations};
}
