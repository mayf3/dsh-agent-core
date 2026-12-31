import { exactTape } from '../../../packages/execution-history/src/workflow-trace-validation/conservation.js'

// Black-box observer of the same JS comparison used on native session rows.
// Additional bits exercise the logical premises, not a synthetic release.
const letters = [[0,0],[0,1],[1,0]]
const words = [[],...letters.map(x => [x]),...letters.flatMap(x => letters.map(y => [x,y]))]
let bits = ''
for (let flags = 0; flags < 32; flags++) {
  for (const a of words) for (const b of words) {
    const same = exactTape(a,structuredClone(b))
    bits += same && flags === 31 ? '1' : '0'
  }
}
console.log(bits)
