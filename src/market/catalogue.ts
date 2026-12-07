import { unbilledTrading } from '../finance/merchant.js';
import { result } from '../core/model.js';
import type { Command, State } from '../core/model.js';
import { manager } from '../core/access.js';
import { check, choice, found, id, number, only, string, unused } from '../core/validate.js';

export function createMarket(state: State, cmd: Command) {
  manager(cmd.actor);
  const data = cmd.data;
  only(data,['marketId','name','starts','ends']);
  const marketId = id(data.marketId,'市集');
  unused(state.markets,marketId,'市集');
  const starts = number(data.starts,'开始时间',cmd.at);
  const ends = number(data.ends,'结束时间',starts+1);
  const value = {
    id:marketId,name:string(data.name,'名称'),starts,ends,status:'planned' as const
  };
  state.markets[marketId] = value;
  return result(marketId,value);
}

export function addStation(state: State, cmd: Command) {
  manager(cmd.actor);
  const data = cmd.data;
  only(data,['stationId','marketId','name','kind','operator']);
  const market = found(state.markets,id(data.marketId,'市集'),'市集');
  check(market.status !== 'closed','market_closed','已经结束的市集不能增加站点');
  const stationId = id(data.stationId,'站点');
  unused(state.stations,stationId,'站点');
  const value = {
    id:stationId,
    marketId:market.id,
    name:string(data.name,'名称'),
    kind:choice(data.kind,'种类',['vendor','return','wash']),
    operator:id(data.operator,'经办人'),
    active:true
  };
  state.stations[stationId] = value;
  return result(stationId,value);
}

export function addPlan(state: State, cmd: Command) {
  manager(cmd.actor);
  const data=cmd.data;
  only(data,['planId','marketId','kind','deposit','graceMinutes','washLimit']);
  const market=found(state.markets,id(data.marketId,'市集'),'市集');
  check(market.status !== 'closed','market_closed','已结束市集不能新增计划');
  const planId=id(data.planId,'押金规则');
  unused(state.plans,planId,'押金规则');
  const kind=id(data.kind,'杯型');
  check(!Object.values(state.plans).some(p=>p.marketId===market.id && p.kind===kind),
    'duplicate_plan','一个市集的同杯型只能登记一份规则');
  const value={
    id:planId,marketId:market.id,kind,
    deposit:number(data.deposit,'押金分',1,100000),
    graceMinutes:number(data.graceMinutes,'归还宽限分钟',1,10080),
    washLimit:number(data.washLimit,'洗涤循环上限',1,10000),
    currency:'CNY' as const
  };
  state.plans[planId]=value;
  return result(planId,value);
}

export function openMarket(state: State, cmd: Command) {
  manager(cmd.actor);
  only(cmd.data,['marketId']);
  const market=found(state.markets,id(cmd.data.marketId,'市集'),'市集');
  check(market.status==='planned' && cmd.at<market.ends,'market_state','市集无法开始');
  const stations=Object.values(state.stations).filter(x=>x.marketId===market.id && x.active);
  for (const kind of ['vendor','return','wash'] as const) {
    check(stations.some(x=>x.kind===kind),'missing_station','市集尚未配置 '+kind+' 站点');
  }
  check(Object.values(state.plans).some(x=>x.marketId===market.id),
    'missing_plan','至少需要一种押金规则');
  market.status='open';
  return result(market.id,market);
}

export function closeMarket(state: State, cmd: Command) {
  manager(cmd.actor);
  only(cmd.data,['marketId']);
  const market=found(state.markets,id(cmd.data.marketId,'市集'),'市集');
  check(market.status==='open' && cmd.at>=market.ends,'close_window','市集尚未到结束时间');
  check(!Object.values(state.loans).some(x=>x.marketId===market.id && x.status==='open'),
    'open_loans','还有未结束的借用');
  check(!Object.values(state.transfers).some(x=>x.marketId===market.id && x.status==='pending'),
    'open_transfers','还有未确认调拨');
  check(!Object.values(state.washes).some(x=>x.marketId===market.id && x.status==='washing'),
    'open_washes','还有洗涤批未结束');
  check(!Object.values(state.incidents).some(x=>x.marketId===market.id && x.state==='open'),
    'open_incidents','还有待处理器具');
  check(!Object.values(state.orders).some(x=>x.marketId===market.id && x.status==='paid'),
    'open_orders','还有未取或未取消的订单');
  check(!Object.values(state.combos).some(x=>x.marketId===market.id&&
    x.lines.some(line=>line.status==='paid'||line.status==='replaced')),
    'open_combos','还有未取或未退清的联营套餐');
  check(!Object.values(state.recalls).some(x=>x.marketId===market.id&&x.state==='open'),
    'open_recalls','仍有召回事项');
  check(!Object.values(state.stations).some(x=>x.marketId===market.id&&x.kind==='vendor'&&
    unbilledTrading(state,x.id).length),'open_merchant_bills','仍有未结算商品款');
  const booked= new Set(Object.values(state.closings).flatMap(x=>x.payments));
  check(!Object.values(state.payments).some(x=>x.marketId===market.id && !booked.has(x.id)),
    'unclosed_cash','还有未对账的收退凭证');
  market.status='closed';
  return result(market.id,market);
}

export function planFor(state: State, marketId: string, kind: string) {
  const match=Object.values(state.plans).find(x=>x.marketId===marketId && x.kind===kind);
  check(match,'missing_plan','该杯型没有适用规则');
  return match;
}
