import { readFileSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, digest, hashBytes, string } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { verifyProfile } from '../../packages/broker/src/capabilities/workflow/trace-wire/trust.js'
import { cleanPath,coreRoot } from './lab.mjs'
import { DEFAULT_RETRY_DELAY_MS } from '../../packages/workflow-execution/src/engine.js'

// Independently reviewed integration inputs. An accepted merge can have a
// different commit ID only if its complete source tree is identical.
const trees = Object.freeze({
  auth:'3d954cfa6ceb8d22bcde32e704d41fedc0128688',
  svc:'8d8dbb162ef67b254e699a3a931f614ef32aaf7f',
  harness:'d0934e38f2a7e4a92b7b46211558b1ec4770744b',
})
function git(cwd,...args) {
  return execFileSync('git',['--no-optional-locks',...args],{cwd,env:{PATH:cleanPath},encoding:'utf8',stdio:'pipe'}).trim()
}
function revision(cwd,key) {
  check(git(cwd,'rev-parse','--show-toplevel') === cwd)
  check(!git(cwd,'status','--porcelain','--untracked-files=normal'),'DIRTY_SOURCE')
  const [commit,tree] = git(cwd,'rev-parse','HEAD','HEAD^{tree}').split('\n')
  check(key === 'core' || tree === trees[key], 'UNPAIRED_BUILD')
  return {commit,tree}
}
export function preflight() {
  verifyProfile()
  const names = ['auth','svc','harness','weights','weights-sha','llama','llama-sha','svc-sha','case']
  const {values} = parseArgs({options:Object.fromEntries(names.map(k => [k,{type:'string'}]))})
  check(process.platform === 'darwin' && process.getuid() !== 0 && !process.execArgv.length)
  check(Object.keys(process.env).every(k => ['PATH','LANG','LC_ALL','PWD','SHLVL','_','__CF_USER_TEXT_ENCODING'].includes(k)),
    'UNCLEAN_ENVIRONMENT')
  check(process.env.PATH === cleanPath)
  const scenario = values.case ?? 'joint'
  check(['joint','cutoff','lost','corrupt','no-retry','all-retries','source-exit','receiver-exit',
    'exhausted','after-commit','continuation','continuation-fast','continuation-lost',
    'transport','transport-lost','continuation-transport','continuation-transport-lost'].includes(scenario))
  const dirs = {core:coreRoot}
  for (const k of Object.keys(trees)) dirs[k] = realpathSync(string(values[k]))
  check(new Set(Object.values(dirs)).size === 4)
  for (const [pkg,subdir] of [['dsh-llm','llm/llm'],['dsh-tools','core/tools']]) {
    const entry = fileURLToPath(import.meta.resolve('@deepseek-ai/' + pkg))
    check(realpathSync(entry) === join(dirs.harness,'packages',subdir,'lib/index.js'), 'UNPAIRED_BUILD')
  }
  function provenance() {
    return Object.fromEntries(Object.entries(dirs).map(([k,dir]) => [k,revision(dir,k)]))
  }
  const svcDigest = digest(values['svc-sha'])
  const runtimeDigest = digest(values['llama-sha'])
  const executable = realpathSync(string(values.llama))
  check(hashBytes(readFileSync(join(dirs.svc,'target/debug/wti-svc-isolated'))) === svcDigest &&
    hashBytes(readFileSync(executable)) === runtimeDigest, 'UNPAIRED_BUILD')
  const model = { executable, weights:realpathSync(string(values.weights)),weightsDigest:digest(values['weights-sha']),
    ...(scenario.startsWith('continuation') ? {retryDelayMs:['continuation','continuation-transport'].includes(scenario) ?
      DEFAULT_RETRY_DELAY_MS : 1500} : {}),
    exhaust:['exhausted','after-commit'].includes(scenario),
    failures:scenario.startsWith('continuation') ? [1,2] : scenario === 'no-retry' ? [] : scenario === 'all-retries' ? [1,2,3,4] :
      scenario === 'after-commit' ? [4] : [1] }
  return { dirs,scenario,model,svcDigest,runtimeDigest,provenance }
}
