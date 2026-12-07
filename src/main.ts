import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Store } from './core/store.js';
import { Service } from './service.js';
import { Accounts } from './http/accounts.js';
import { server } from './http/server.js';
import { check,number,BusinessError } from './core/validate.js';

function main() {
  const accountsPath=process.env.MARKET_ACCOUNTS;
  const databasePath=process.env.MARKET_DATABASE;
  check(accountsPath&&databasePath&&resolve(accountsPath)!==resolve(databasePath),
    'config','请分别设置 MARKET_ACCOUNTS 与 MARKET_DATABASE',500);
  const host=process.env.HOST??'127.0.0.1';
  const port=number(Number(process.env.PORT??'8080'),'端口',1,65535);
  const accounts=new Accounts(JSON.parse(readFileSync(accountsPath,'utf8')));
  const store=new Store(databasePath);
  const listener=server({
    accounts,service:new Service(store),clock:()=>Math.floor(Date.now()/60000),
    onError:(error)=>process.stderr.write((error instanceof Error?error.name:'Error')+'\n')
  });
  let stopping=false;
  function stop() {
    if(stopping) return;
    stopping=true;
    listener.close(()=>{
      store.close();
    });
  }
  listener.once('error',()=>{
    process.stderr.write('服务无法监听\n');
    store.close();
    process.exitCode=1;
  });
  process.on('SIGTERM',stop);
  process.on('SIGINT',stop);
  listener.listen(port,host,()=>process.stdout.write('市集杯具服务 '+host+':'+port+'\n'));
}
try{
  main();
}catch(error){
  process.stderr.write((error instanceof BusinessError?error.message:'无法读取配置或数据库')+'\n');
  process.exitCode=1;
}
