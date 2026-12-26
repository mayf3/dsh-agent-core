# WTI/1 · 受控来源交换协议

这是 [WTC](../../specs/AGENT_CORE_WORKFLOW_TRACE_IMPLEMENTATION_V1.md) CTR-WTC-001 至 009 的规范性附录，随该文档一同评审和生效。只约束接入 Core 的实现。来源保留原始事实、独立授权与最终拒绝权。任何外部适配器未通过双方匹配验证时关闭对应通道。

## 编码和信任

本页代码块是封闭记录，花括号内为必需键，无序，列表按文中次序。所有控制字符串非空，不允许额外键、空缺、重复、非规范数字、非 Unicode 标量或 BOM。显式允许的空列表和 null 如下。协议序号、偏移、长度和 Unix 毫秒为不带前导零的非负十进制字符串，比较用整数。UUID 为小写。摘要 H(x) 为 JCS UTF-8 字节的 SHA-256 小写十六进制，B(bytes) 对原始字节直接计算。控制体仅容许安全整数，禁止负零。传输必须等于 JCS 重编码，原生材料按原始字节另存，不要求其为 JCS。字节和签名用无填充、可逐字节回编码的 base64url。控制体与业务体不得拼接。

```text
Signed = {kind,signerKeyId,body,signature}
signature = Ed25519.sign(privateKey, JCS({kind,signerKeyId,body}))
Root = [tenantId,environmentId,workflowInstanceId,rootRevision]
Key = [sourceId,streamId,writerEpoch,sourceSeq,itemOrdinal]
Node = [Root,Key]
Edge = [fromRoot,fromKey,toRoot,toKey,kind,launchId,invocationId,edgeOrdinal]
```

完全限定的 kind 枚举为 HANDOFF、REQUEST、RESPONSE、CANDIDATE、SEAL、RECEIPT、FENCE。按 kind、环境、角色、来源和时段从安装方持有的只读清册选定单一公钥。禁止跨角色重用密钥、由消息或请求端提供信任根。私钥只留在各签发边界。信任清册绑定协议、附录与向量摘要、部署制品和实际路由、逐角色键版本和有效期、撤销代、来源域与策略版本、允许的入口和承载者。启动、接管及读取时验证供给链、根、角色、制品、失效和权限，缺失、撤销、陈旧、同号异键、角色不符都拒绝。测试现场生成密钥，只以公钥和摘要出证。附带 [向量](vectors.json) 中的测试公钥永远不能成为信任根。Auth JWT 仍按原 RS256 规则，绝不混用。

## 受信交接

```text
HANDOFF.body = {wireProfile,schemaVersion,tenantId,environmentId,rootSet,parentEventIds,senderKey,
  launchId,operationId,invocationId,attemptOrdinal,producerEpoch,retryOf,
  sender,recipient,routeId,actorPrincipalId,inputDigest,issuedAt,expiresAt}
```

wireProfile 为 WTI/1，schemaVersion 为 "1"。sender、recipient 取 svc、core、harness，独立外部调用由实际执行的受信适配器负责记录。routeId 绑定方法、原始相对目标含查询或内部命名操作，HTTP 为大写方法、空格和完整 origin-form。inputDigest 为 B(实际无凭据应用体)，无 body 用空字节。launchId、invocationId 为每次物理调用新 UUID，operationId 为本次逻辑操作的不透明 ID。attemptOrdinal 与 producerEpoch 从 1 开始。retryOf 为上次 invocationId，首次为 null。parentEventIds 为发送端已预留的 Node 数组，rootSet 为确切 Root 数组。创建前或独立系统触发可用空集合，必须以持久的原始预留和同一 launchId 回接，发送前未知的根和节点禁止猜测。正式受理必须核对签发者、域、任期、目标、实际主体及原文。

专用受信 HTTP 通道传单个 x-wti-handoff，值为 base64url(JCS(Signed))。普通外部入口不处理该头，受保护入口缺包、错包或无权拒绝，原有业务鉴权和封闭 DTO 不变。进程私有调用用独立有界报文，禁止进入提示、普通日志或用户可选元数据。重复同包只读原收据或拒绝，不能再执行。

## 请求和返回

在安装时绑定的双向认证专用通道使用 POST /internal/wti/v1/加操作名，禁止重定向、环境代理和可变目的地。跨进程默认固定根和对端身份的 mTLS。隔离同主机也可用受保护的私有 IPC，权限和对端进程须由宿主绑定，双方仍验签。普通 loopback 地址本身不授予信任。操作不在原业务路由暴露。Svc 另核原主体的独立 svc-workflow 票，不收 workflow-trace 票。进程内同址适配器执行相同检查和数据约束，可直接传类型化记录。错误一律拒绝放行，未授权与不存在同形，响应无原始错误。

```text
REQUEST.body = {wireProfile,action,sourceId,barrierId,requestId,context,issuedAt,expiresAt,args}
context = {tenantId,environmentId,actorPrincipalId,clientId,sourceClientId,agentId,
  recipient,channelId,purpose,runId,view,authEpoch,deliveryId,releaseId}
RESPONSE.body = {wireProfile,action,sourceId,barrierId,requestId,requestDigest,result}
openInstanceSnapshot.args = {workflowInstanceId,rootRevision,mode,upstream}
openInstanceSnapshot.result = {candidate,manifest}
readPartition.args = {sourceSnapshotId,partition,cursor}
readPartition.result = {sourceSnapshotId,partition,firstOrdinal,itemCount,items,nextCursor,pageDigest}
seal.args = {sourceSnapshotId,mode,catalogDigest,manifestDigest,vector,barrierVectorDigest,closureDigest}
seal.result = {seal}
hold.args = {sourceSnapshotId,snapshotId,manifestDigest,range}
hold.result = {holdId,expiresAt}
release.args = {sourceSnapshotId,holdId,outcome}
release.result = {released}
```

各操作名和路径、sourceId 及签名身份均对应。REQUEST 和 RESPONSE 均为 Signed，requestDigest 是完整已签请求的 H。请求身份 requestId、屏障 barrierId、整包 deliveryId 与单次 releaseId 为不同 UUID。上下文来自安装方，对应原机器主体、Trace 客户与本源客户、Agent（service 为 null）、目的、接收端、通道、运行、视图及授权代。每次操作要有新鲜、单次的 requestId 和 releaseId。来源冻结不含这两个短命标识的授权上下文。所有重取需重新核权和审计。不得用其中任何字符串取代对真实对端与独立授权记录的核验。

仅首次 Svc 允许 CURRENT，返回确定的正整数 rootRevision。mode 取 LIVE 或 FINAL，upstream 是已知预留 HANDOFF 的摘要数组。view 为 FULL、CAUSAL 或 SUMMARY。打开时的首跳由安装方在已持有授权屏障下分配单次请求，来源先解析根和 sourceSnapshotId 后将其纳入审计与实际释放再返回，后续必须匹配已有快照。pageDigest 覆盖除自身外的结果字段。items 为顺序数组，firstOrdinal 自 0，itemCount 与实际长度相符，nextCursor 只能为本源不透明串或末页 null。拒绝错序、无进度循环、跨屏障、跨身份和未到末尾的 EOF。

## 快照和事件

```text
CANDIDATE.body = {wireProfile,sourceId,sourceSnapshotId,barrierId,roots,domainId,
  mode,view,purpose,catalogDigest,cutDigest,manifestDigest,policyVersion,scopeDigest,
  closed,issuedAt,expiresAt}
manifest = {catalog,partitions,obligations,closure,gaps}
catalog = {version,sourceVersion,policyVersion,producers}
producer = {routeId,streamId,writerEpoch,allowedFactKinds}
partition = {streamId,writerEpoch,firstSeq,lastSeq,count,membersDigest,previousSealDigest,cursor}
closure = {protectedFromStart,admissionClosed,drained,fenced,checkpointDigest}
obligation = {launchId,from,to,status}
event = {eventKey,root,kind,stage,native,parents,handoff,objects}
object = {objectId,sourceVersion,stage,mediaType,encoding,byteLength,sha256,
  chunkMap,classification,expiresAt}
chunk = {offset,byteLength,sha256,data}
```

roots、root 按 Root，eventKey 按 Key，parents 是所有入边 Edge。native 只容许经版本化来源规则明确列举的原生坐标、状态和非敏感关联对象，未识别的事实、处置与所需原始材料不能签完整。handoff 是完整 HANDOFF 或在无 WTI 对端时为 null。一次交接的发送方和接收方各提供同一包和独立的原生结果，发送事件不将自身摘要写回包。入边以发端冻结的义务、收端映射和阶段依据共同核验。from、to 是 Node，尚未知对端可为 null，status 为 OPEN、UNKNOWN、RECEIVED、REFUSED 或 SETTLED，未证实影响必须另列缺口。纯本地派生以无物理交接的边、原生段和阶段清单核验。gaps 为非空原因码的数组，空数组只表达本源未报告已知缺口。分区须包含本根的零行流，由清册逐项反查，全量生产者不能从有数据的流倒推。

读取分区使用 partition 字段 [streamId,writerEpoch]，事件 items 逐项传 event。对象与事件同页时允许把 data 直接放入 chunkMap 的各 chunk。独立分片时 data 为 null，另以 ["object",objectId,sourceVersion] 读取逐个含 data 的 chunk，首游标采用本次目录绑定的 objectId。空字节对象只有零长度、空 chunkMap 和空字节摘要。遇到空流仍核对 count 与 membersDigest。超页事件将原生材料分对象，超过硬限制须返回 RESOURCE_LIMIT，不得裁剪。受保护对象不可用须记录原因，不允许以空字节冒充。

scopeDigest 为 H(context 去掉 releaseId)，catalogDigest 为 H(catalog)，manifestDigest 为 H(manifest)，cutDigest 为 H([partitions,obligations,closure])。closed 仅在该修订关闸、排空、隔离、封存和独立检查点均已核验时为 true。sourceSnapshotId 为不可猜的单次本源快照 ID，不得跨屏障复用。所有摘要和签名均验原始传输值，不得在填充对象后改算。checkpointDigest 引用由不同于读取器的保管者固定的权威水位。不能使用待签清单本身作为独立检查点。来源记录不可用时保持 UNKNOWN。

## 封印、放行与签收

```text
vector = ["WTI/1",barrierId,roots,[[sourceId,sourceSnapshotId,localProofDigest],...]]
SEAL.body = {candidate,localProofDigest,barrierVectorDigest,closureDigest}
range = {partition,firstOrdinal,itemCount,pageDigest}
RECEIPT.body = {wireProfile,receiptId,deliveryId,receiver,subject,authEpoch,view,snapshotId,
  manifestDigest,verifiedBytes,verifiedMembers,EOF,expiresAt}
```

candidate 为完整 Signed CANDIDATE，localProofDigest = H(candidate)。元组列表分别按 JCS UTF-8 字节升序且严格唯一，barrierVectorDigest = H(vector)。协调者在签 REQUEST 前先验证全部来源、固定闭包和所有义务，closureDigest 为 H([barrierVectorDigest,按向量次序的 manifestDigest 列表,按 JCS 字节升序的完整 Edge 列表])。来源复核本源、预期根与来源集合、协调者角色和闭包证明后按 barrierId 固定唯一向量，再签 SEAL。未通过闭包时只能交付标明限制的获准事实，不能签发完整回执。不同用途的签名不可替代。

hold 是下一跳的单次发布屏障，绑定全球快照和最终范围。来源均按域、来源、资源顺序持有至交付完成。range.partition 可使用终端操作名定位目录或签收。holdId 单次使用。release 使用原授权绑定、独立请求及明确的 DELIVERED、ABORTED 或 UNKNOWN 结果。released 为 true 只表示已结束该次屏障，不证明交付。失联或过期时停止出口，不得把自动解锁当作隔离旧读者的证明。重开另走撤权规则。RECEIPT 必须由独立受管接收者核对实际字节、成员和 EOF 后签出。FENCE 仅用于独立控制面确认实际停发，不能作业务票或来源证明，其绑定以配对 Auth 变更契约为准。

## 首条受保护路径的来源字典

只对以下明确限定的运行域启用正证。其他版本、混合部署、未列路径或不可约束的写者一律不能凭此字典进入受保护域。增加路径要先确定其原生规则及负向试验。已观测到域外效果时保全已有部分，停止继续签发。这个准入限制不缩小已有实例的分母。

**跨源配对。** senderKey 是本次专用的预留 Key，按发送端持久序列分配，即使同一父项重试也换键。每个发送预留仅可指向一次接纳。受端接纳事件的 parents 中含且仅含一条对应的物理边 `[root,senderKey,root,eventKey,"HANDOFF",launchId,invocationId,"0"]`。根在创建后确立的，两端仅凭原始 launchId 和原生创建绑定回接后使用同一个 root。其余因果边按发端的原始序号及原生绑定核验。每份证据可在不同阶段引用同一封套，不能按重复引用多算发出次数。仅谈外部模型或工具物理操作、没有 WTI 对端时 handoff 为 null，本源仍须独立记录该次调用和重试，不得代外部服务签收。

**Svc。** 版本 1 每条 native 包含 recordId、recordVersion。另按事实只可给出 routeId、entryId、actorPrincipalId、commandId、commandType、outcome、statusCode、eventId、eventSequence、eventType、definitionVersionId、nodeVisitId、activationId、assigneePrincipalId、submissionId、contextRevisionId、workflowStateVersion、outboxId、outboxKind、sendOrdinal、invocationId、launchId。保留原始应用体、实例和定义所用图、上下文、签收及允许的来源记录在 objects。专属审计只在源内核验。适用键不能缺失。

| kind | stage | 正向与反向必核 |
|---|---|---|
| SVC_INGRESS | RECEIVED | 精确 HANDOFF、实际认证身份、原始请求、预留和收件 |
| SVC_DECISION / SVC_DISPATCH_READ | RESULT | 原生处置、命令或派发查询依据，区分失败、重放、无变化和新提交 |
| SVC_EVENT / SVC_SUBMISSION | COMMITTED | 事件、所属原命令、版本、Visit 与提交原件 |
| SVC_VISIT / SVC_ACTIVATION | OPENED / CLOSED | Visit、指派、资格及其开始结束依据 |
| SVC_RESPONSE | GENERATED | 实际放行的应用层响应、状态、接收侧字节或明确失败 |
| SVC_OUTBOX | QUEUED / RESERVED / SETTLED | 逐项关联真实发件箱行、每次物理请求及接收端原生 ACK。受控 KICK 另配对 HANDOFF。外部投递在实际适配器留存发送及回执，不得凭 worker 停止推定已结清 |
| SVC_CHECKPOINT | FENCED | 独立关闸和写者排空、无额外副作用与未决事项 |

**Core。** 版本 1 每条 native 有 recordId、recordVersion。适用时使用 routeId、actorPrincipalId、statusCode、outcome、operationId、invocationId、attemptOrdinal、retryOf、entryId、eventType、commandId、nodeVisitId、dispatchIntentId、ownerPrincipalId、generation、attemptId、requestId、agentId、sessionId、trajectoryEpoch、turnExecutionId、messageId、processGeneration、callId、toolName、reconciliationHandle。原生记录仍随 objects 验证。

| kind | stage | 正向与反向必核 |
|---|---|---|
| ORIGIN | ACCEPTED | 可信系统或人类的初始输入、原始预留和实际创建 |
| TRANSFER | SEND / RECEIVE / SETTLE | 每次向 Svc 或 Harness 发出或接收的独立预留、入站、返回与结果原件 |
| DISPATCH | OBSERVED / BLOCKED | 逐 Visit、Intent、Owner 的权威观察与原业务判据 |
| EXECUTION | LEDGER | 原账本事件和真实身份、代次、顺序、投递与最终记录 |
| ROUTER | ADMIT / RESULT | 预留到实际会话代、原生消息及轮次、Router 对账和处置 |
| BROKER | INVOKE / RETURN | 原生工具调用与实际下游尝试、最终结果及阶段原件 |
| CHECKPOINT | FENCED | 入站关闭、已接工作结清、实际写者独立核对 |

**Harness。** native 的共同键为 version="1"、agentId、sessionId、trajectoryEpoch、seq、turn、step、invocationId、outcome。outcome 取 OPEN、OK、ERROR、DENIED、CANCELLED、UNKNOWN、SYNTHETIC。下表按 kind 列其他键。所有适用键均需有值，尚未产生或确实不适用的坐标用 null，messageIds 可为空数组。每一代完整原生记录、每次发送、解析前接收、可见输出和工具实际 I/O 以对象逐字节保留。外部 provider 无法合法提供的内部状态按 WTC-005 的范围处理。不可用的域内字节不能计入完整。

| kind | stage | 额外键 |
|---|---|---|
| SESSION | OPEN / EVENT / FLUSH / CLOSE | eventType、messageIds |
| TRANSFER | RECEIVE / SEND / SETTLE | messageId、turnExecutionId |
| MODEL | PREPARE / SEND / RECEIVE / CHUNK / SETTLE | provider、model、attemptOrdinal、retryOf、statusCode、offset |
| TOOL | ARGUMENTS / POLICY / ENTER / INPUT / OUTPUT / RETURN / PRESENT / SETTLE | callId、toolName、channel、offset、attemptOrdinal、retryOf |
| CHILD | RESERVE / START / SETTLE | childSessionId、runId、provider |

模型与工具调用的 invocationId 各自唯一，重试用新 ID 和原 invocationId 的 retryOf。一次逻辑工具请求与各个跨源交接另有真实 ID。seq 从原生格式读取，不替代来源连续号。原生字段遗漏、状态矛盾、无子 Agent 接管证明、拒绝后的实际执行、失效的归档衔接和 SYNTHETIC 补录均不满足对应正证。

## Auth 变更联锁

```text
FENCE.body = {wireProfile,changeId,tenantId,environmentId,audience,clientId,operation,
  planDigest,beforeDigest,afterDigest,closedEpoch,closureDigest,issuedAt,expiresAt}
```

changeId 为迁移 UUID。audience 为 workflow-trace。operation 取 REGISTER、CREATE、REPLACE、REVOKE。clientId 为公开 ID，唯有 REGISTER 用 null 且全域关闭。closedEpoch 为持久不可复用的停发代 UUID。planDigest 为 H(独立批准的不可变迁移计划，不含 FENCE)，beforeDigest 和 afterDigest 为对应注册或授权投影的 H，缺行取 H(null)。closureDigest 为控制面实际关闭记录的 H。该凭证一次使用，必须另验全域隔离、排空和持续关闭。不能用单域凭证替多域客户撤权。禁止靠签名自报停发。
