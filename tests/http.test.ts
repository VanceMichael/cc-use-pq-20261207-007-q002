import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Accounts } from '../src/http/accounts.js';
import { server } from '../src/http/server.js';
import { bread,chief,other,products,setup,vendor } from './setup.js';

test('HTTP 独立识别身份、处理重放、限制请求及营业访问',async t=>{
  const h=setup();
  products(h);
  const admin='a'.repeat(33);
  const cashier='b'.repeat(33);
  const neighbor='c'.repeat(33);
  let now=12;
  const errors:unknown[]=[];
  const app=server({service:h.service,clock:()=>now,onError:error=>errors.push(error),
    accounts:new Accounts([{key:admin,actor:chief},{key:cashier,actor:vendor},{key:neighbor,actor:other}])});
  const port=await new Promise<number>((resolve,reject)=>{
    app.once('error',reject);
    app.listen(0,'127.0.0.1',()=>resolve((app.address() as AddressInfo).port));
  });
  t.after(async()=>{
    await new Promise<void>((resolve,reject)=>app.close(error=>error?reject(error):resolve()));
    h.store.close();
  });
  const url='http://127.0.0.1:'+port;
  const head=(key:string)=>({Authorization:'Bearer '+key,'Content-Type':'application/json'});
  const auth={headers:head(cashier)};
  const get=(path:string,key?:string)=>fetch(url+path,key?{headers:head(key)}:{});
  const post=(data:unknown)=>fetch(url+'/v1/commands',{...auth,method:'POST',body:JSON.stringify(data)});
  assert.equal((await get('/health')).status,200);
  const unauthorized=await get('/v1/stations/vendor-a/products');
  assert.equal(unauthorized.status,401);
  assert.equal(unauthorized.headers.get('www-authenticate'),'Bearer');
  assert.equal((await get('/v1/stations/vendor-a/products',neighbor)).status,403);
  assert.equal((await get('/v1/commands',cashier)).headers.get('Allow'),'POST');
  const raw={id:'web',action:'pay-order',data:bread('meal')};
  assert.equal((await post({...raw,actor:chief})).status,400);
  const bad=await fetch(url+'/v1/commands',{...auth,method:'POST',body:'{bad'});
  assert.equal((await bad.json()).error,'invalid_json');
  assert.equal((await post({...raw,data:'a'.repeat(70000)})).status,413);
  const streaming=await new Promise<number>((resolve,reject)=>{
    const connection=request(url+'/v1/commands',{method:'POST',headers:head(cashier)},res=>{
      res.resume();
      res.on('end',()=>resolve(res.statusCode??0));
    });
    connection.on('error',reject);
    connection.write('x'.repeat(35000));
    connection.end('x'.repeat(35000));
  });
  assert.equal(streaming,413);
  const first=await post(raw);
  assert.equal(first.status,200);
  assert.equal(first.headers.get('cache-control'),'no-store');
  const receipt=await first.json();
  assert.equal(receipt.actor,'vendor-staff');
  assert.equal(receipt.value.total,601);
  now=20;
  assert.deepEqual(await (await post(raw)).json(),receipt);
  const queue=await get('/v1/stations/vendor-a/pickup',cashier);
  assert.equal((await queue.json()).waiting,1);
  assert.equal((await get('/v1/orders/meal/receipt?customer=no',cashier)).status,403);
  assert.equal((await get('/v1/journal?limit=2&limit=3',admin)).status,400);
  assert.equal((await get('/v1/markets/market/check-sales',admin)).status,200);
  assert.deepEqual(errors,[]);
});

test('重复账号和无效角色范围在开启 HTTP 前拒绝',()=>{
  const key='a'.repeat(35);
  assert.throws(()=>new Accounts([{key:'short',actor:chief}]),{code:'invalid_key'});
  assert.throws(()=>new Accounts([{key,actor:chief},{key,actor:vendor}]),{code:'duplicate_key'});
  assert.throws(()=>new Accounts([{key,actor:{...chief,scope:'market'}}]),{code:'invalid_scope'});
  const accounts=new Accounts([{key,actor:vendor}]);
  assert.deepEqual(accounts.identify('bearer '+key),vendor);
  assert.throws(()=>accounts.identify('Bearer '+'b'.repeat(35)),{code:'unauthenticated'});
});
