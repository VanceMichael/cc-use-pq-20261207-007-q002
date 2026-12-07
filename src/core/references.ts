import type { State } from './model.js';
import { check } from './validate.js';

/** 商品款与押金收退凭证在全市集内唯一，跨柜台、跨订单和套餐也不得复用。 */
export function checkReference(state: State, reference: string): void {
  check(!Object.values(state.orders).some(row => row.saleRef === reference || row.refundRef === reference) &&
    !Object.values(state.combos).some(row => row.saleRef === reference ||
      row.lines.some(line => line.refunds.some(item => item.refundRef === reference))) &&
    !Object.values(state.payments).some(row => row.reference === reference),
    'reference_reused', '该收退凭证已用于其它业务');
}
