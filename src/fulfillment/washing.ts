import { result } from '../core/model.js';
import type { Command, State, WashBatch } from '../core/model.js';
import { manager, station } from '../core/access.js';
import { check, choice, found, id, ids, object, only, string, unused, version } from '../core/validate.js';
import { planFor } from '../market/catalogue.js';
import { advance } from '../market/stock.js';

export function reportIncident(state: State, cupId: string, stationId: string, incidentId: string,
  reason: string, at: number) {
  unused(state.incidents,incidentId,'异常单');
  const cup=found(state.cups,cupId,'杯具');
  check(!Object.values(state.incidents).some(x=>x.cupId===cup.id && x.state==='open'),
    'open_incident','该杯具已有待处理事项');
  const incident={
    id:incidentId,cupId,marketId:cup.marketId,stationId,reason,state:'open' as const,
    reportedAt:at,revision:1
  };
  state.incidents[incidentId]=incident;
  advance(cup,'quarantine');
  return incident;
}

export function startWash(state: State, cmd: Command) {
  const data=cmd.data;
  only(data,['batchId','stationId','cupIds']);
  const at=station(state,cmd.actor,id(data.stationId,'洗消站'),'wash');
  check(found(state.markets,at.marketId,'市集').status!=='closed','market_closed','市集已关闭');
  const batchId=id(data.batchId,'洗涤批');
  unused(state.washes,batchId,'洗涤批');
  const items=ids(data.cupIds,'洗涤杯具',80);
  for(const key of items) {
    const cup=found(state.cups,key,'杯具');
    check(cup.status==='dirty' && cup.stationId===at.id && !cup.transferId,
      'wash_unavailable','洗涤只接受本站已收的脏杯');
    cup.batchId=batchId;
    advance(cup,'washing');
  }
  const batch: WashBatch={
    id:batchId,marketId:at.marketId,stationId:at.id,items,startedAt:cmd.at,
    status:'washing',outcomes:[],revision:1
  };
  state.washes[batchId]=batch;
  return result(batchId,batch);
}

export function finishWash(state: State, cmd: Command) {
  const data=cmd.data;
  only(data,['batchId','revision','outcomes']);
  const batch=found(state.washes,id(data.batchId,'洗涤批'),'洗涤批');
  station(state,cmd.actor,batch.stationId,'wash');
  version(data.revision,batch.revision);
  check(batch.status==='washing','wash_completed','洗涤批已经结束');
  check(cmd.at>=batch.startedAt+5,'wash_too_short','还未达到五分钟洗涤时间');
  check(Array.isArray(data.outcomes) && data.outcomes.length===batch.items.length,
    'incomplete_wash','每件杯具都需登记结果');
  const outcomes=data.outcomes.map((raw)=>{
    const row=object(raw);
    only(row,['cupId','result','reason']);
    const outcome=choice(row.result,'检测结果',['clean','quarantine']);
    return {
      cupId:id(row.cupId,'杯具'),result:outcome,
      reason:outcome==='quarantine'?string(row.reason,'隔离原因'):undefined
    };
  });
  check(new Set(outcomes.map(x=>x.cupId)).size===batch.items.length &&
    outcomes.every(x=>batch.items.includes(x.cupId)),'wash_mismatch','杯具名册不一致');
  for (const row of outcomes) {
    const cup=found(state.cups,row.cupId,'杯具');
    check(cup.status==='washing' && cup.batchId===batch.id && cup.stationId===batch.stationId,
      'wash_state','杯具与当前洗涤批次不一致',500);
    cup.cycles+=1;
    delete cup.batchId;
    const plan=planFor(state,cup.marketId,cup.kind);
    if (row.result==='quarantine' || cup.cycles>=plan.washLimit) {
      row.result='quarantine';
      row.reason??='已达洗涤循环上限';
      reportIncident(state,cup.id,batch.stationId,cmd.id+'-'+cup.id,row.reason,cmd.at);
    } else {
      advance(cup,'clean');
    }
  }
  batch.status='complete';
  batch.finishedAt=cmd.at;
  batch.outcomes=outcomes;
  batch.revision+=1;
  return result(batch.id,batch);
}

export function isolateCup(state: State, cmd: Command) {
  const data=cmd.data;
  only(data,['incidentId','cupId','revision','reason']);
  const cup=found(state.cups,id(data.cupId,'杯具'),'杯具');
  station(state,cmd.actor,cup.stationId);
  version(data.revision,cup.revision);
  check((cup.status==='clean' || cup.status==='dirty') && !cup.transferId,
    'isolate_unavailable','仅可隔离已经在库的未调拨杯具');
  const reason=string(data.reason,'隔离原因');
  return result(cup.id,reportIncident(state,cup.id,cup.stationId,id(data.incidentId,'异常单'),reason,cmd.at));
}

export function resolveIncident(state: State, cmd: Command) {
  manager(cmd.actor);
  const data=cmd.data;
  only(data,['incidentId','revision','outcome']);
  const incident=found(state.incidents,id(data.incidentId,'异常单'),'异常单');
  version(data.revision,incident.revision);
  const cup=found(state.cups,incident.cupId,'杯具');
  check(incident.state==='open' && cup.status==='quarantine','incident_closed','隔离事项已经结束');
  const outcome=choice(data.outcome,'处理方式',['repair','retire']);
  if(outcome==='repair') {
    check(cup.cycles<planFor(state,cup.marketId,cup.kind).washLimit,
      'cycle_limit','达到循环上限不能修复后投放');
    check(state.stations[cup.stationId].kind!=='vendor',
      'repair_site','经营站不能直接恢复隔离杯具，请报废或交由主管安排');
  }
  advance(cup,outcome==='repair'?'dirty':'retired');
  incident.state='resolved';
  incident.outcome=outcome;
  incident.resolvedAt=cmd.at;
  incident.revision+=1;
  return result(incident.id,{incident,cup});
}
