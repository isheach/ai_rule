<!-- ai-rule-managed: 2026-12-02.dispatch-paths-r1 -->
# Antigravity 内容、用量与图片

本参考统一说明 Antigravity Gemini 与 Antigravity Claude 的三个门禁。它不新增配置字段、运行参数、默认同意或持久状态，也不修改注册脚本；`requireUsageConsent`、`strictTextOnly`、`dispatchVia` 和已登记入口照原值。

## 三个门禁

- **内容**：任务和实际提交的最小文本必须本来允许外发。保密、敏感或未授权输入，用户或项目更窄的要求，角色与最小权限，账号、条款、预算、额度、禁令、既有受理、幂等和审批都照原规则。未满足时不用 Antigravity，沿原授权路径完成可做部分，并报告真实原因。
- **用量**：本机有效 AGENTS 可以把每项 Antigravity 任务的 Google 用量决定长期委托给 Sol。满足时无须逐单再问用量，但每次调用仍显式传 `acceptAntigravityUsage:true`；缺省或 false 按原门禁拒绝或不进入候选，不得悄悄改成 true。该字段只记录被委托的用量决定，本身不授权，也不证明用户逐项亲自确认。
- **图片**：用户须按项点名并明确同意向 Google 发送指定附件，传 `acceptImageAttachments:true`，同时 Google 用量为 true。只发送点名图片，保持内置路径、权限、固定入口和隔离；文本或用量授权不扩大图片范围。

Google 用量与内容外发是两个独立门禁。API 计费和其他模型费用继续按原授权单独处理。

## 决策层级

- 一般任务由原 Sol 判断确有使用收益，并在现有额度、预算、角色、路径和授权内决定；直连 Sol 自行裁定，不为它创建或假称 Astra。
- 只有 Sol 无法判断且确有原上级 Astra 时，才请其在内部裁定用量；仍由原 Sol 沿原入口提交。内部裁定不是新的直派路径，不伪造角色；普通调用者、DSF 或布尔字段不能借它自批。
- 旧直派仍走原 `dispatchVia:"entry"` 授权；待处理的 Sol handoff 不得静默变成直派。路由冲突、截止拒绝或入口不可用时按原选择报告受阻。
- 不为了验证或消耗额度另发模型请求；用实际任务回执和只读状态核对。

## 入口与 API 协作

- 本机中央 `dsh-framework` 和 `sol-coordinator-framework` 的专用 `purpose:"writing"` 走 Terra。已明确选择 Antigravity Claude 处理正文时，包括撰写文字，使用 `purpose:"general"` 和 `backend:"Antigravity Claude"`。专用 `writing` 与 Antigravity Claude 的组合会被拒绝。旧版独立入口按其已核验的配置及写作映射执行。

- 「Antigravity Gemini」使用 Gemini 后端；「Antigravity Claude」是明确的主/直达/执行后端，使用同一官方 `agy`。普通 Claude Code 是另一独立入口，使用 `backend: "Claude"` 和官方 `claude` CLI，授权不变。
- `providerChildren` 以实际加载的 schema 为准，只接受 `gemini` 和普通 `claude`，所以普通 Claude 子任务与 Antigravity Claude 不同。不要写 `peer:"antigravity"`，也不要把 Antigravity Claude 当作现有 peer。
- 受保护 API 的 Gemini 可选协作须同时满足：父 handoff 的 `providerChildren` 已列 `gemini`、本次路径允许、已有 Google 用量授权且显式 `acceptAntigravityUsage:true`。模型只在 Sol 主动 `delegate_peer` 时使用；显式 false 优先。
- 旧聊天无法刷新工具说明时，先重读本机有效全局 AGENTS 与技能/项目说明，按实际缓存 schema 使用原有 flag 和已登记入口。核对身份，签自己的 `context`，保留原任务和选择。图片字段缺失沿原兼容 CLI，不借别的聊天身份、不迁移、不以新任务键重提未知旧任务。

## 调用示例

示例使用经核验的订阅 Sol 沿 Astra → Sol 的现有根池派发 Gemini。先核实内容外发与用量授权。已有明确获准的 Astra 直派仍使用该直派的原路径。

```json
{
  "context": "<root-pool context_ref>",
  "idempotencyKey": "<new key>",
  "prompt": "把已交接材料整理为三条要点。",
  "cwd": "<absolute approved directory>",
  "permissionMode": "read-only",
  "capability": "text-only",
  "backend": "Gemini",
  "acceptAntigravityUsage": true,
  "entryStructure": "astra",
  "stopAt": "executor",
  "dispatchVia": "sol"
}
```

受保护 API Sol 的 Gemini 子任务示例。先取得原有的 OpenAI 付费协调授权，Google 用量沿对应授权单独裁定。`providerChildren` 的 `claude` 仍指普通 Claude Code。

```json
{
  "context": "<sol-coordinator context_ref>",
  "idempotencyKey": "<new key>",
  "coordinatorMode": "api",
  "acceptSolCharges": true,
  "goal": "完成主任务，并在需要时把独立材料核查交给 Gemini。",
  "cwd": "<absolute approved directory>",
  "permissionMode": "read-only",
  "capability": "text-only",
  "acceptance": "主任务完成，子任务有实际回执。",
  "providerChildren": ["gemini"],
  "acceptAntigravityUsage": true,
  "stopAt": "executor",
  "allowedAgents": ["dsh", "gemini"]
}
```

已选择 Antigravity Claude 的普通纯文本任务可用以下参数。再按原入口补齐上下文、获准的 cwd、新任务键和已获准外发的文本。

```json
{"purpose":"general","backend":"Antigravity Claude","capability":"text-only","permissionMode":"read-only","acceptAntigravityUsage":true}
```

图片任务沿真实 Sol 入口提交。另加点名且获准发送的 `imageAttachments` 和 `acceptImageAttachments:true`，保持只读和原有隔离，并开启新图片会话。

```json
{
  "context": "<root-pool context_ref>",
  "idempotencyKey": "<new image key>",
  "backend": "Antigravity Claude",
  "model": "<registered allowed model>",
  "capability": "text-only",
  "permissionMode": "read-only",
  "cwd": "<absolute approved directory>",
  "imageAttachments": [{"relativePath": "review/ui.png"}],
  "acceptImageAttachments": true,
  "acceptAntigravityUsage": true,
  "prompt": "Review the spacing and visual hierarchy.",
  "entryStructure": "astra",
  "stopAt": "executor",
  "dispatchVia": "sol"
}
```

## 旧接入与其他安装

- 当前用户本机的启用方式是在该机有效 AGENTS 中记录明确长期委托；本文和通用模板不把该委托复制到其他环境。已有 `acceptAntigravityUsage` 的旧入口继续按原字段提交；旧聊天没有该字段时，不伪造或补写，先按实际缓存 schema 和已登记入口核对。已受理任务保留原回执、幂等键、路径、权限和限制。其他入口、并行调度段和原图片权限不变。
- 其他安装环境采用既有逐项授权。当地用户有意委托时，在实际生效 AGENTS 的本机自定义段登记适用后端、任务范围、账号与额度限制。保留内容和图片许可及每次使用时的显式 true。把该声明放在安装器管理块之外，以便升级保留。
- 本机已登记的委托只及用量；内容外发、图片附件、账号、配额、预算、渠道、真钱费用和正式审批仍按各自授权。
