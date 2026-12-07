import type { Actor, Market, State, Station } from './model.js';
import { check, choice, found, id, object, only } from './validate.js';

export function actor(value: unknown): Actor {
  const raw = object(value);
  only(raw,['id','scope','role']);
  const role = choice(raw.role,'角色',['manager','vendor','return-desk','wash-desk']);
  const scope = id(raw.scope,'范围');
  check(role !== 'manager' || scope === 'all','invalid_scope','主管范围必须为 all',400);
  return { id:id(raw.id,'人员'),scope,role };
}

export function manager(user: Actor): void {
  check(user.role === 'manager','forbidden','需要市集主管办理',403);
}

export function accessStation(user: Actor, station: Station): void {
  const kindRole = { vendor:'vendor',return:'return-desk',wash:'wash-desk' } as const;
  check(user.role === 'manager' ||
    (user.id === station.operator && user.scope === station.id && user.role === kindRole[station.kind]),
    'forbidden','不能办理本站业务',403);
}

export function station(state: State, user: Actor, stationId: string, kind?: Station['kind']): Station {
  const value = found(state.stations,stationId,'站点');
  accessStation(user,value);
  check(value.active,'inactive_station','站点已停用');
  check(!kind || value.kind === kind,'station_kind','站点不能办理该类业务');
  return value;
}

export function sameMarket(state: State, ids: string[]): Market {
  const entries = ids.map((key) => found(state.stations,key,'站点'));
  const first = entries[0];
  check(first && entries.every((item) => item.marketId === first.marketId),
    'cross_market','站点必须属于同一市集');
  return found(state.markets,first.marketId,'市集');
}

export function selling(market: Market, at: number): void {
  check(market.status === 'open' && at >= market.starts && at < market.ends,
    'market_closed','市集当前不办理销售或新借用');
}
