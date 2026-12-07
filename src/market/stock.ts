import { result } from '../core/model.js';
import type { Command, Cup, State } from '../core/model.js';
import { manager, station } from '../core/access.js';
import { check, found, id, ids, number, only, string, unused, version } from '../core/validate.js';
import { planFor } from './catalogue.js';

export function registerCups(state: State, cmd: Command) {
  manager(cmd.actor);
  const data=cmd.data;
  only(data,['stationId','kind','cupIds']);
  const at=station(state,cmd.actor,id(data.stationId,'站点'));
  const market=found(state.markets,at.marketId,'市集');
  check(market.status!=='closed','market_closed','市集已关闭');
  const kind=id(data.kind,'杯型');
  planFor(state,at.marketId,kind);
  const cupIds=ids(data.cupIds,'杯具编号');
  for (const cupId of cupIds) {
    unused(state.cups,cupId,'杯具');
    state.cups[cupId]={
      id:cupId,marketId:at.marketId,kind,status:'clean',stationId:at.id,revision:1,cycles:0
    };
  }
  return result(at.id,{registered:cupIds});
}

export function availableCup(state: State, cupId: string, stationId: string) {
  const cup=found(state.cups,cupId,'杯具');
  check(cup.stationId===stationId && !cup.transferId && cup.status==='clean',
    'cup_unavailable','发放需要在本站、干净且未调拨的杯具');
  return cup;
}

export function advance(cup: Cup, status: Cup['status']): void {
  cup.status=status;
  cup.revision+=1;
}

export function startTransfer(state: State, cmd: Command) {
  const data=cmd.data;
  only(data,['transferId','source','target','cupIds']);
  const source=station(state,cmd.actor,id(data.source,'出站'));
  const target=found(state.stations,id(data.target,'入站'),'入站');
  check(target.active && source.marketId===target.marketId && source.id!==target.id,
    'invalid_destination','入站须为同市集另一有效站点');
  check(found(state.markets,source.marketId,'市集').status!=='closed','market_closed','市集已关闭');
  const transferId=id(data.transferId,'调拨');
  unused(state.transfers,transferId,'调拨');
  const cupIds=ids(data.cupIds,'调拨杯具');
  for (const cupId of cupIds) {
    const cup=found(state.cups,cupId,'杯具');
    check(cup.stationId===source.id && !cup.transferId &&
      (cup.status==='clean' || cup.status==='dirty'),'transfer_unavailable','杯具不能参与调拨');
    check(cup.status!=='dirty' || target.kind==='wash' || target.kind==='return',
      'dirty_for_vendor','脏杯不可送到经营柜台');
    cup.transferId=transferId;
    cup.revision+=1;
  }
  const value={
    id:transferId,marketId:source.marketId,source:source.id,target:target.id,
    items:cupIds,status:'pending' as const,createdAt:cmd.at,revision:1
  };
  state.transfers[transferId]=value;
  return result(transferId,value);
}

function pendingTransfer(state: State, cmd: Command) {
  const transfer=found(state.transfers,id(cmd.data.transferId,'调拨'),'调拨');
  version(cmd.data.revision,transfer.revision);
  check(transfer.status==='pending','transfer_completed','调拨已经结束');
  return transfer;
}

export function receiveTransfer(state: State, cmd: Command) {
  only(cmd.data,['transferId','revision','cupIds']);
  const transfer=pendingTransfer(state,cmd);
  station(state,cmd.actor,transfer.target);
  const received=ids(cmd.data.cupIds,'实收编号');
  check(received.length===transfer.items.length &&
    received.every(x=>transfer.items.includes(x)),'transfer_mismatch','实收清单与发出清单不同');
  for (const cupId of transfer.items) {
    const cup=found(state.cups,cupId,'杯具');
    check(cup.transferId===transfer.id && cup.stationId===transfer.source,
      'stock_mismatch','杯具与当前调拨不一致',500);
    cup.stationId=transfer.target;
    delete cup.transferId;
    cup.revision+=1;
  }
  transfer.status='received';
  transfer.completedAt=cmd.at;
  transfer.revision+=1;
  return result(transfer.id,transfer);
}

export function cancelTransfer(state: State, cmd: Command) {
  only(cmd.data,['transferId','revision','reason']);
  const transfer=pendingTransfer(state,cmd);
  station(state,cmd.actor,transfer.source);
  const reason=string(cmd.data.reason,'撤销理由');
  for (const cupId of transfer.items) {
    const cup=found(state.cups,cupId,'杯具');
    check(cup.transferId===transfer.id,'stock_mismatch','杯具调拨关联失效',500);
    delete cup.transferId;
    cup.revision+=1;
  }
  transfer.status='cancelled';
  transfer.completedAt=cmd.at;
  transfer.revision+=1;
  return result(transfer.id,{transfer,reason});
}

export function relocateInventory(state: State, cmd: Command) {
  manager(cmd.actor);
  const data=cmd.data;
  only(data,['cupId','stationId','revision','reason','verifiedCycles']);
  const cup=found(state.cups,id(data.cupId,'杯具'),'杯具');
  const at=station(state,cmd.actor,id(data.stationId,'实物所在地'));
  version(data.revision,cup.revision);
  check(at.marketId===cup.marketId && !cup.transferId &&
    (cup.status==='clean' || cup.status==='dirty'),
    'correction_unavailable','只允许更正在库且无调拨的杯具位置');
  const verified=number(data.verifiedCycles,'核实循环数');
  check(verified===cup.cycles,'cycle_mismatch','循环数与已有洗涤记录不同');
  check(at.kind!=='vendor' || cup.status==='clean','dirty_for_vendor','脏杯不得核入经营柜台');
  const from=cup.stationId;
  const reason=string(data.reason,'更正原因');
  cup.stationId=at.id;
  cup.revision+=1;
  return result(cup.id,{cup,from,reason});
}
