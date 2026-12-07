import { createHash, timingSafeEqual } from 'node:crypto';
import type { Actor } from '../core/model.js';
import { actor } from '../core/access.js';
import { check, object, only } from '../core/validate.js';

function digest(key: string): Buffer {
  return createHash('sha256').update(key).digest();
}

export class Accounts {
  private readonly records: Array<{ key:Buffer; actor:Actor }>;
  constructor(data: unknown) {
    check(Array.isArray(data) && data.length>0 && data.length<=1000,
      'invalid_accounts','账号配置须是非空清单',500);
    const seen=new Set<string>();
    this.records=data.map(item=>{
      const row=object(item);
      only(row,['key','actor']);
      check(typeof row.key==='string' && /^[A-Za-z0-9_-]{32,128}$/.test(row.key),
        'invalid_key','凭据必须是长度合适的随机字符串',500);
      const hash=digest(row.key);
      check(!seen.has(hash.toString('hex')),'duplicate_key','账号凭据重复',500);
      seen.add(hash.toString('hex'));
      return {key:hash,actor:actor(row.actor)};
    });
  }

  identify(header: string|undefined): Actor {
    const match=/^Bearer ([A-Za-z0-9_-]{32,128})$/i.exec(header??'');
    check(match,'unauthenticated','需提供访问凭据',401);
    const key=digest(match[1]);
    let result:Actor|undefined;
    for(const record of this.records) {
      if(timingSafeEqual(key,record.key)) result=record.actor;
    }
    check(result,'unauthenticated','凭据无效',401);
    return result;
  }
}
