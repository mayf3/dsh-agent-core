import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, generateKeyPairSync, sign } from 'node:crypto'
import { scopesFor, machineTickets, selector } from '../../../broker/src/capabilities/workflow/trace-access/index.js'
import { bindWorkflowTrace } from '../../../broker/src/capabilities/workflow/trace.js'

test('the single instance selector does not take caller-supplied trust or a partial projection',async () => {
  const workflowInstanceId = randomUUID()
  const input = { workflowInstanceId }
  assert.deepEqual(selector(input),{workflowInstanceId,view:'FULL'})
  let enabled = true
  const calls = []
  const handle = randomUUID()
  const api = bindWorkflowTrace({verifyCaller:() => enabled, reader:{
    async read(value) {calls.push(value);return handle},
    async consume(id) {assert.equal(id,handle);return 'done'},
  }})
  for (const value of [null,[],undefined,{}, {workflowInstanceId:'not-an-id'},
    ...['CAUSAL','SUMMARY','EXPORT',undefined,null].map(view => ({...input,view})),
    ...['agentId','actor','auth','url','cursor','path','filter','viewId','scope','token'].map(k => ({...input,[k]:'other'}))]) {
    await assert.rejects(api.read(value),{code:'NOT_FOUND_OR_DENIED'})
    await assert.rejects(api.open(value),{code:'NOT_FOUND_OR_DENIED'})
  }
  assert.equal(await api.read(input),'done')
  assert.deepEqual(calls,[{workflowInstanceId,view:'FULL'}])
  assert.equal(await api.open(input),handle)
  enabled = false
  await assert.rejects(api.consume(handle),{code:'NOT_FOUND_OR_DENIED'})
})

test('revocation between snapshot and receipt blocks even a single SDK operation',async () => {
  let enabled = true
  let deliveries = 0
  const api = bindWorkflowTrace({verifyCaller:() => enabled,reader:{
    async read() { enabled = false;return randomUUID() },
    async consume() { deliveries++ },
  }})
  await assert.rejects(api.read({workflowInstanceId:randomUUID()}),{code:'NOT_FOUND_OR_DENIED'})
  assert.equal(deliveries,0)
})

test('the provisioned direct ticket is checked for subject, resource, exact scopes and signed lifetime',async () => {
  const now = 1_900_000_000
  const key = generateKeyPairSync('rsa',{modulusLength:2048})
  const kid = randomUUID()
  const jwk = {...key.publicKey.export({format:'jwk'}),kid,alg:'RS256',use:'sig'}
  const encode = json => Buffer.from(JSON.stringify(json)).toString('base64url')
  function issue(claims) {
    const data = encode({alg:'RS256',typ:'JWT',kid})+'.'+encode(claims)
    return data+'.'+sign('RSA-SHA256',Buffer.from(data),key.privateKey).toString('base64url')
  }
  const viewer = {actorPrincipalId:randomUUID(),clientId:'reader',agentId:'agt_reader',view:'FULL'}
  const issuer = 'auth-service'
  const scope = scopesFor('FULL')
  const claims = {iss:issuer,sub:viewer.actorPrincipalId,aud:'workflow-trace',principal_type:'agent',
    agent_id:viewer.agentId,client_id:viewer.clientId,scope,version:'v1',type:'access',token_use:'access',
    iat:now,nbf:now,exp:now+600,jti:randomUUID()}
  let token = issue(claims)
  const options = {issuer,jwksUrl:'https://issuer/.well-known/jwks.json',clock:() => now*1000,
    fetchImpl:async () => Response.json({keys:[jwk]}),
    obtain:async scopes => { assert.equal(scopes,scope); return token }}
  const acquire = machineTickets(options)
  assert.deepEqual(await acquire(viewer),{issuedAt:now*1000,expiresAt:(now+600)*1000})
  await assert.rejects(acquire(viewer))
  for (const invalid of [{act:{}},{azp:'other'},{version:'v0'},{aud:'svc-workflow'},
    {aud:['workflow-trace']},{agent_id:'agt_other'},{client_id:'another'},{sub:randomUUID()},
    {principal_type:'service',agent_id:undefined},{scope:'execution.history.audit'},
    {scope:'trace.inspect'},{scope:scopesFor('FULL',{exportAllowed:true})},
    {scope:scope.split(' ').reverse().join(' ')},{token_use:'id'},{type:'refresh'},
    {iat:now+1,nbf:now+1,exp:now+601},{iat:now-600,nbf:now-600,exp:now},{exp:now+599}]) {
    token = issue({...claims,jti:randomUUID(),...invalid})
    await assert.rejects(acquire(viewer))
  }
  assert.throws(() => machineTickets({...options,jwksUrl:'http://issuer/.well-known/jwks.json'}))
  assert.equal(scopesFor('CAUSAL',{structureOnly:true}),'trace.causal.read trace.inspect')
  assert.equal(scopesFor('SUMMARY'),'trace.inspect')
})
