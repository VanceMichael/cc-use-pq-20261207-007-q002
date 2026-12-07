import { marketRate,issueMerchantBill } from './finance/merchant.js';
import { recallLot,acknowledgeContact,closeRecall } from './fulfillment/recall.js';
import { addProduct,setProduct,receiveLot,withdrawLot } from './sales/catalogue.js';
import { payOrder,collectOrder,cancelOrder } from './sales/orders.js';
import { payCombo,collectComboLine,replaceComboLine,refundComboLine } from './sales/combo.js';
import type { Command, Result, State } from './core/model.js';
import { actor } from './core/access.js';
import { check, id, number, object, only } from './core/validate.js';
import type { Store } from './core/store.js';
import { addPlan,addStation,createMarket,openMarket,closeMarket } from './market/catalogue.js';
import { registerCups,startTransfer,receiveTransfer,cancelTransfer,relocateInventory } from './market/stock.js';
import { issueCup,returnCup,forfeitLoan } from './sales/loans.js';
import { startWash,finishWash,isolateCup,resolveIncident } from './fulfillment/washing.js';
import { signClosing } from './finance/closing.js';

const actions=new Map<string,(state:State,cmd:Command)=>Result>([
  ['add-product',addProduct],
  ['set-product',setProduct],
  ['receive-lot',receiveLot],
  ['withdraw-lot',withdrawLot],
  ['pay-order',payOrder],
  ['collect-order',collectOrder],
  ['cancel-order',cancelOrder],
  ['pay-combo',payCombo],
  ['collect-combo-line',collectComboLine],
  ['replace-combo-line',replaceComboLine],
  ['refund-combo-line',refundComboLine],
  ['market-rate',marketRate],
  ['issue-merchant-bill',issueMerchantBill],
  ['recall-lot',recallLot],
  ['acknowledge-contact',acknowledgeContact],
  ['close-recall',closeRecall],
  ['create-market',createMarket],
  ['add-station',addStation],
  ['add-plan',addPlan],
  ['open-market',openMarket],
  ['close-market',closeMarket],
  ['register-cups',registerCups],
  ['start-transfer',startTransfer],
  ['receive-transfer',receiveTransfer],
  ['cancel-transfer',cancelTransfer],
  ['relocate-inventory',relocateInventory],
  ['issue-cup',issueCup],
  ['return-cup',returnCup],
  ['forfeit-loan',forfeitLoan],
  ['start-wash',startWash],
  ['finish-wash',finishWash],
  ['isolate-cup',isolateCup],
  ['resolve-incident',resolveIncident],
  ['sign-closing',signClosing]
]);

export class Service {
  constructor(readonly store: Store) {}
  submit(input: unknown) {
    const row=object(input);
    only(row,['id','actor','at','action','data']);
    const action=id(row.action,'操作名');
    const execute=actions.get(action);
    check(execute,'unknown_action','未知办理类型',404);
    const cmd: Command={
      id:id(row.id,'办理单'),action,actor:actor(row.actor),at:number(row.at,'业务分钟'),data:object(row.data)
    };
    return this.store.transact(cmd,state=>execute(state,cmd));
  }
}
