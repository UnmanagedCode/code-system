// The last line of a green `npm test`: says, unmissably, that the derivation
// drift guard did not run. Silent when it did.

import { derivationsCheckout } from './ccCheckout.mjs';

const { skip } = derivationsCheckout();
if (skip) console.log(`\n${'!'.repeat(80)}\n${skip}\n${'!'.repeat(80)}`);
