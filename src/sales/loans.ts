import { result } from '../core/model.js';
import type { Command, Loan, State } from '../core/model.js';
import { manager, selling, station } from '../core/access.js';
import { check, found, id, only, string, unused, version } from '../core/validate.js';
import { planFor } from '../market/catalogue.js';
import { advance, availableCup } from '../market/stock.js';
import { post } from '../finance/ledger.js';

export function issueCup(state: State, cmd: Command) {
  const data=cmd.data;
  only(data,['loanId','stationId','cupId','customerRef','paymentId','paymentRef']);
  const vendor=station(state,cmd.actor,id(data.stationId,'经营站'),'vendor');
  const market=found(state.markets,vendor.marketId,'市集');
  selling(market,cmd.at);
  const cup=availableCup(state,id(data.cupId,'杯具'),vendor.id);
  const plan=planFor(state,vendor.marketId,cup.kind);
  check(cup.cycles<plan.washLimit,'cup_cycle_limit','杯具使用次数已经到达上限');
  const loanId=id(data.loanId,'借用');
  unused(state.loans,loanId,'借用');
  const loan: Loan={
    id:loanId,marketId:market.id,vendorId:vendor.id,planId:plan.id,cupId:cup.id,
    customerRef:id(data.customerRef,'顾客收据'),amount:plan.deposit,
    issuedAt:cmd.at,dueAt:market.ends+plan.graceMinutes,status:'open',revision:1
  };
  const payment=post(state,loan,vendor.id,'deposit',id(data.paymentRef,'收据'),
    id(data.paymentId,'流水'),cmd.at);
  state.loans[loanId]=loan;
  cup.loanId=loan.id;
  advance(cup,'issued');
  return result(loanId,{loan,payment,cup});
}

function openLoan(state: State, cmd: Command) {
  const loan=found(state.loans,id(cmd.data.loanId,'借用'),'借用');
  version(cmd.data.revision,loan.revision);
  check(loan.status==='open','loan_closed','借用已经结清');
  const cup=found(state.cups,loan.cupId,'杯具');
  check(cup.loanId===loan.id && cup.status==='issued','loan_stock_mismatch','借用关联的杯具状态异常',500);
  return {loan,cup};
}

export function returnCup(state: State, cmd: Command) {
  const data=cmd.data;
  only(data,['loanId','revision','cupId','stationId','customerRef','refundId','refundRef']);
  const at=station(state,cmd.actor,id(data.stationId,'归还站'),'return');
  const {loan,cup}=openLoan(state,cmd);
  check(at.marketId===loan.marketId && cup.id===id(data.cupId,'归还杯具'),
    'wrong_cup','实物须与借用凭证一致');
  check(loan.customerRef===id(data.customerRef,'顾客收据'),'wrong_customer','顾客凭证不匹配');
  check(cmd.at<=loan.dueAt,'late_return','借用已过归还时限，需主管处理');
  const payment=post(state,loan,at.id,'refund',id(data.refundRef,'退款凭证'),
    id(data.refundId,'流水'),cmd.at);
  loan.status='returned';
  loan.returnStation=at.id;
  loan.returnedAt=cmd.at;
  loan.refundId=payment.id;
  loan.revision+=1;
  delete cup.loanId;
  cup.stationId=at.id;
  advance(cup,'dirty');
  return result(loan.id,{loan,cup,payment});
}

export function forfeitLoan(state: State, cmd: Command) {
  manager(cmd.actor);
  only(cmd.data,['loanId','revision','paymentId','reference','reason']);
  const {loan,cup}=openLoan(state,cmd);
  check(cmd.at>loan.dueAt,'forfeit_early','归还宽限期尚未到期');
  const reason=string(cmd.data.reason,'处理依据');
  const payment=post(state,loan,loan.vendorId,'forfeit',id(cmd.data.reference,'结清凭证'),
    id(cmd.data.paymentId,'流水'),cmd.at);
  loan.status='forfeited';
  loan.revision+=1;
  delete cup.loanId;
  advance(cup,'retired');
  return result(loan.id,{loan,cup,payment,reason});
}
