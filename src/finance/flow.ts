import type { Actor, State } from '../core/model.js';
import { manager } from '../core/access.js';
import { check, found } from '../core/validate.js';

interface Interval {
  from: number;
  until: number;
  issued: number;
  returns: number;
  forfeited: number;
  outstanding: number;
  outstandingAmount: number;
  averageLoanMinutes: number | null;
  washes: number;
  usable: number;
  isolated: number;
}
interface Movement {
  at: number;
  amount: number;
  count: number;
  type: 'issue' | 'return' | 'forfeit';
  duration: number;
}

export function flows(state: State, who: Actor, marketId: string, from: number, until: number, width: number) {
  manager(who);
  found(state.markets,marketId,'市集');
  check(Number.isInteger(width) && width>=1 && until>from && (until-from)/width<=2000,
    'invalid_range','统计窗口不合法',400);
  const movements: Movement[]=[];
  const loans=Object.values(state.loans).filter(x=>x.marketId===marketId);
  for(const loan of loans) {
    movements.push({at:loan.issuedAt,amount:loan.amount,count:1,type:'issue',duration:0});
    if(loan.status==='returned') {
      movements.push({at:loan.returnedAt!,amount:-loan.amount,count:-1,type:'return',
        duration:loan.returnedAt!-loan.issuedAt});
    }
    if(loan.status==='forfeited') {
      const row=Object.values(state.payments).find(x=>x.loanId===loan.id&&x.kind==='forfeit');
      check(row,'missing_forfeit','借用缺少结清凭证',500);
      movements.push({at:row.at,amount:-loan.amount,count:-1,type:'forfeit',duration:0});
    }
  }
  movements.sort((a,b)=>a.at-b.at);
  const washBatches=Object.values(state.washes).filter(x=>x.marketId===marketId&&x.status==='complete')
    .sort((a,b)=>a.finishedAt!-b.finishedAt!);
  let cursor=0;
  let washing=0;
  let outstanding=0;
  let outstandingAmount=0;
  while(cursor<movements.length&&movements[cursor].at<from) {
    const row=movements[cursor++];
    outstanding+=row.count;
    outstandingAmount+=row.amount;
  }
  while(washing<washBatches.length&&washBatches[washing].finishedAt!<from) washing++;
  const intervals: Interval[]=[];
  const opening={count:outstanding,amount:outstandingAmount};
  for(let start=from;start<until;start+=width) {
    const end=Math.min(until,start+width);
    const interval: Interval={from:start,until:end,issued:0,returns:0,forfeited:0,
      outstanding,outstandingAmount,averageLoanMinutes:null,washes:0,usable:0,isolated:0};
    let minutes=0;
    while(cursor<movements.length&&movements[cursor].at<end) {
      const row=movements[cursor++];
      outstanding+=row.count;
      outstandingAmount+=row.amount;
      if(row.type==='issue') interval.issued++;
      if(row.type==='return') {
        interval.returns++;
        minutes+=row.duration;
      }
      if(row.type==='forfeit') interval.forfeited++;
    }
    while(washing<washBatches.length&&washBatches[washing].finishedAt!<end) {
      const batch=washBatches[washing++];
      interval.washes++;
      for(const outcome of batch.outcomes) {
        if(outcome.result==='clean') interval.usable++;
        else interval.isolated++;
      }
    }
    interval.outstanding=outstanding;
    interval.outstandingAmount=outstandingAmount;
    interval.averageLoanMinutes=interval.returns?minutes/interval.returns:null;
    intervals.push(interval);
  }
  return {marketId,opening,intervals};
}
