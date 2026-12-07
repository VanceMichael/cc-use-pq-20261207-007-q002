import type { Loan, Payment, State } from '../core/model.js';
import { check, found, unused } from '../core/validate.js';

export function post(
  state: State, loan: Loan, stationId: string, kind: Payment['kind'],
  reference: string, transactionId: string, at: number
): Payment {
  unused(state.payments,transactionId,'流水');
  check(!Object.values(state.orders).some(row=>row.saleRef===reference||row.refundRef===reference),
    'reference_reused','该凭证已经用于商品款');
  check(!Object.values(state.payments).some(row=>row.reference===reference),
    'reference_reused','同一收退凭证已经登记');
  const previous=Object.values(state.payments).filter(row=>row.loanId===loan.id);
  if (kind==='deposit') {
    check(previous.length===0 && stationId===loan.vendorId,
      'deposit_state','借用已经收取押金或站点不匹配');
  } else {
    check(previous.length===1 && previous[0].kind==='deposit' && previous[0].amount===loan.amount,
      'refund_state','借用没有可结清的押金');
  }
  const value={
    id:transactionId,marketId:loan.marketId,loanId:loan.id,stationId,
    amount:loan.amount,at,kind,reference
  };
  state.payments[transactionId]=value;
  return value;
}

export function signedCash(row: Payment): number {
  switch (row.kind) {
    case 'deposit': return row.amount;
    case 'refund': return -row.amount;
    case 'forfeit': return 0;
  }
}

export function depositPosition(state: State, marketId: string) {
  found(state.markets,marketId,'市集');
  const rows=Object.values(state.payments).filter(x=>x.marketId===marketId);
  let deposits=0;
  let refunds=0;
  let forfeits=0;
  for (const row of rows) {
    if (row.kind==='deposit') {
      deposits+=row.amount;
    } else if (row.kind==='refund') {
      refunds+=row.amount;
    } else {
      forfeits+=row.amount;
    }
  }
  return { marketId,deposits,refunds,forfeits,
    cashNet:deposits-refunds,liability:deposits-refunds-forfeits };
}

export function unclosedPayments(state: State, stationId: string, from: number, until: number) {
  const closed=new Set(Object.values(state.closings).flatMap(x=>x.payments));
  return Object.values(state.payments).filter(row=>row.stationId===stationId &&
    row.at>=from && row.at<until && !closed.has(row.id))
    .sort((a,b)=>a.at-b.at || a.id.localeCompare(b.id));
}

export function aggregate(rows: Payment[]) {
  const value={deposits:0,refunds:0,forfeits:0,cashNet:0};
  for(const row of rows) {
    if(row.kind==='deposit') value.deposits+=row.amount;
    if(row.kind==='refund') value.refunds+=row.amount;
    if(row.kind==='forfeit') value.forfeits+=row.amount;
    value.cashNet+=signedCash(row);
  }
  return value;
}
