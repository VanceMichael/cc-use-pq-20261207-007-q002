import { cupTimeline,lotTimeline } from '../market/audit-item.js';
import { draftMerchantBill,merchantStatement } from '../finance/merchant.js';
import { recallDesk } from '../fulfillment/recall.js';
import { closingDesk } from '../market/handover.js';
import { inventorySales,pickupDesk,receipt,settlementSales,checkSales,comboReceipt } from '../sales/queries.js';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Actor } from '../core/model.js';
import { manager } from '../core/access.js';
import { BusinessError, check, id, number, object, only } from '../core/validate.js';
import type { Service } from '../service.js';
import type { Accounts } from './accounts.js';
import { stationInventory,transferList,marketOverview,loanStatus } from '../market/queries.js';
import { overdueDesk,washDesk } from '../fulfillment/queue.js';
import { closingPreview,marketCash } from '../finance/closing.js';
import { reconcile } from '../finance/reconcile.js';
import { flows } from '../finance/flow.js';

interface Dependencies {
  service: Service;
  accounts: Accounts;
  clock:()=>number;
  onError:(error:unknown)=>void;
}

function respond(res: ServerResponse, status: number, value: unknown) {
  const body=JSON.stringify(value);
  res.writeHead(status,{
    'Content-Type':'application/json; charset=utf-8',
    'Content-Length':Buffer.byteLength(body),
    'Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff',
    ...(status===401?{'WWW-Authenticate':'Bearer'}:{})
  });
  res.end(body);
}

async function body(req: IncomingMessage) {
  const type=(req.headers['content-type']??'').split(';')[0].trim().toLowerCase();
  check(type==='application/json','unsupported_media','请发送 JSON',415);
  const limit=65536;
  if(Number(req.headers['content-length']??0)>limit) {
    req.resume();
    throw new BusinessError('body_too_large','办理材料太大',413);
  }
  const chunks:Buffer[]=[];
  let length=0;
  for await(const item of req.iterator({destroyOnReturn:false})) {
    const chunk=Buffer.isBuffer(item)?item:Buffer.from(item);
    length+=chunk.length;
    if(length>limit) {
      req.resume();
      throw new BusinessError('body_too_large','办理材料太大',413);
    }
    chunks.push(chunk);
  }
  let value:unknown;
  try {
    value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,length)));
  }catch{
    throw new BusinessError('invalid_json','无效的 UTF-8 JSON',400);
  }
  return object(value);
}

function queryArgs(args:URLSearchParams, keys:string[]) {
  for(const name of args.keys()) {
    check(keys.includes(name) && args.getAll(name).length===1,'invalid_query','查询参数不合法 '+name,400);
  }
}

function minute(args:URLSearchParams,key:string,fallback?:number,max=Number.MAX_SAFE_INTEGER) {
  const value=args.get(key);
  if(value===null && fallback!==undefined) return fallback;
  check(value!==null && /^\d+$/.test(value),'invalid_query',key+' 需要非负整数',400);
  return number(Number(value),key,0,max);
}

function query(service:Service,user:Actor,url:URL):unknown {
  const args=url.searchParams;
  if(url.pathname==='/v1/journal') {
    manager(user);
    queryArgs(args,['after','limit']);
    return service.store.journal(minute(args,'after',0),number(minute(args,'limit',50,200),'limit',1,200));
  }
  const pieces=url.pathname.split('/');
  check(pieces.length===5 && pieces[1]==='v1','not_found','未知查询入口',404);
  const [, , group,key,action]=pieces;
  const objectId=id(key,'查询对象');
  const state=service.store.snapshot();
  switch(group+'/'+action) {
    case 'stations/products':
      queryArgs(args,[]);
      return inventorySales(state,user,objectId);
    case 'stations/pickup':
      queryArgs(args,[]);
      return pickupDesk(state,user,objectId);
    case 'orders/receipt':
      queryArgs(args,['customer']);
      return receipt(state,user,objectId,args.get('customer')??'');
    case 'combos/receipt':
      queryArgs(args,['customer']);
      return comboReceipt(state,user,objectId,args.get('customer')??'');
    case 'markets/sales':
      queryArgs(args,['from','until']);
      return settlementSales(state,user,objectId,minute(args,'from'),minute(args,'until'));
    case 'markets/check-sales':
      queryArgs(args,[]);
      return checkSales(state,user,objectId);
    case 'stations/bills':
      queryArgs(args,[]);
      return merchantStatement(state,user,objectId);
    case 'stations/preview-bill':
      queryArgs(args,['from','until']);
      return draftMerchantBill(state,user,objectId,minute(args,'from'),minute(args,'until'));
    case 'stations/recalls':
      queryArgs(args,[]);
      return recallDesk(state,user,objectId);
    case 'markets/handover':
      queryArgs(args,[]);
      return closingDesk(state,user,objectId);
    case 'cups/timeline':
      queryArgs(args,['from','until']);
      return cupTimeline(state,user,objectId,minute(args,'from'),minute(args,'until'));
    case 'lots/timeline':
      queryArgs(args,[]);
      return lotTimeline(state,user,objectId);
    case 'stations/inventory':
      queryArgs(args,[]);
      return stationInventory(state,user,objectId);
    case 'stations/transfers': {
      queryArgs(args,['pending']);
      const pending=args.get('pending');
      check(pending===null||pending==='true'||pending==='false','invalid_query','pending 应为布尔值',400);
      return transferList(state,user,objectId,pending==='true');
    }
    case 'stations/wash':
      queryArgs(args,[]);
      return washDesk(state,user,objectId);
    case 'stations/closing':
      queryArgs(args,['from','until']);
      return closingPreview(state,user,objectId,minute(args,'from'),minute(args,'until'));
    case 'markets/overview':
      queryArgs(args,[]);
      return marketOverview(state,user,objectId);
    case 'markets/cash':
      queryArgs(args,[]);
      return marketCash(state,user,objectId);
    case 'markets/reconcile':
      queryArgs(args,[]);
      return reconcile(state,user,objectId);
    case 'markets/overdue':
      queryArgs(args,['limit']);
      return overdueDesk(state,user,objectId,minute(args,'limit',50,200));
    case 'markets/flows':
      queryArgs(args,['from','until','width']);
      return flows(state,user,objectId,minute(args,'from'),minute(args,'until'),minute(args,'width',60));
    case 'loans/status':
      queryArgs(args,['customer']);
      return loanStatus(state,user,objectId,args.get('customer')??'');
    default:
      throw new BusinessError('not_found','未知查询入口',404);
  }
}

async function dispatch(deps:Dependencies,req:IncomingMessage,res:ServerResponse) {
  const target=req.url??'';
  check(target.startsWith('/') && !target.startsWith('//') && target.length<=2048,
    'invalid_target','请求地址无效',400);
  const url=new URL(target,'http://market.local');
  if(req.method==='GET' && url.pathname==='/health') {
    queryArgs(url.searchParams,[]);
    respond(res,200,{status:'ok'});
    return;
  }
  const user=deps.accounts.identify(req.headers.authorization);
  if(url.pathname==='/v1/commands') {
    if(req.method!=='POST') {
      res.setHeader('Allow','POST');
      throw new BusinessError('method','请用 POST 办理',405);
    }
    queryArgs(url.searchParams,[]);
    const row=await body(req);
    only(row,['id','action','data']);
    respond(res,200,deps.service.submit({...row,actor:user,at:deps.clock()}));
    return;
  }
  if(req.method!=='GET') {
    res.setHeader('Allow','GET');
    throw new BusinessError('method','请用 GET 查询',405);
  }
  respond(res,200,query(deps.service,user,url));
}

export function server(deps:Dependencies) {
  return createServer({requestTimeout:10000,headersTimeout:5000},(req,res)=>{
    void dispatch(deps,req,res).catch((error:unknown)=>{
      if(res.destroyed) return;
      if(error instanceof BusinessError && error.status<500) {
        respond(res,error.status,{error:error.code,message:error.message});
      }else if(error instanceof Error && /database is locked|database is busy/.test(error.message)) {
        res.setHeader('Retry-After','1');
        respond(res,503,{error:'busy',message:'请用原办理单号重试'});
      } else {
        deps.onError(error);
        respond(res,500,{error:'internal',message:'办理没有完成'});
      }
    });
  });
}
