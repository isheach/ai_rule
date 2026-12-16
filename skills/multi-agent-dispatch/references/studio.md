<!-- ai-rule-managed: 2026-12-15.current-chat -->
# 独立设计与真实复审

使用中央 MCP 的 `studio_task`。传 context、action 和 input，或通过当前安装的 `node bridges/studio/cli.mjs start --config ABS_POOL` 从当前对话工作目录用 UTF-8 标准输入传 input。其余动作将 start 换为所需名称。capabilities 无需输入，不消费模型额度。

双稿盲做互评示例只适用于用户已明确要求这两个模型、两次互评和修订，且本机已授权用量与素材投送的场合。

```json
{"idempotencyKey":"design-001","cwd":"D:\\project","brief":"设计一个杯子图标","authors":[{"backend":"Antigravity Claude","model":"claude-opus-5-5-high","format":"svg"},{"backend":"Gemini","model":"gemini-4-neon-xhigh","format":"svg"}],"rounds":1,"peerReview":true,"sizes":[{"width":480,"height":320}],"maxCalls":6,"timeBudgetMs":900000,"acceptAntigravityUsage":true,"acceptImageAttachments":true}
```

- 作者 1 至 4 人，format 可选 svg、html、canvas。两位作者都可选 bitmap，交给 Google generate_image 工具完成，需区分工具调用者与实际图片模型，不能附加自定义尺寸或交互测试。项目素材 referenceImages 为最多 4 张项目相对 PNG/JPEG。传入的是图片内容，模型不能遍历目录。设计输出固定到工作目录中新建的 dsh-design-任务号 目录，原稿按 author-N/vN 分开保存。需要特定父目录时选用已授权的 cwd。
- rounds 为 0 至 3。单人或 peerReview=false 时用原型号的新会话看本人的导出图。peerReview=true 时全部交稿后才交换匿名截图，逐位交叉评价，意见与本人原稿和真图再交本人修订。verifyFinal=true 另加每人一次终版审批。每个评审批次传最多 4 个真实尺寸截图。若作者指定不同格式，给各自对应的格式要求。所有看图均为独立会话。
- maxCalls 为模型请求数上限，timeBudgetMs 为总工作时限，timeoutMs 为单轮上限，最大 600000 毫秒。素材组合须用户明确授权后另传 textureTool 对象，包含 backend=Gemini、model 和 authorized=true。设计者可以请求一次纹理，额外消耗一次工具生图和一次作者合成。纹理工具只收到该请求的文字。导出时机械替换 dsh-asset:0，作者文件保持原样。不得递归派发。
- sizes 可含 1 至 4 个宽高。fonts 是需核对的字体列表。interactions 依次指定 selector 和 expectText，由浏览器真实点击并检查新文字出现。检查包含资源、空白、控件中心遮挡和尺寸边界。没有交互脚本时不声称做过交互测试。检查为局部诊断，不能证明整个应用通过。
- wait、get、pause、resume、cancel、verify 和 report 用原 taskId 或 idempotencyKey 查询。暂停在下一步前生效。仅暂停状态可在 resume 时传更长的 timeBudgetMs，最长 2 小时。调整计入回执，不增加模型调用数，不改变单轮时限或原授权。恢复重用相同的原稿与已完成步骤。未知投送仅查原回执，结算失败不自动重试。用户明确批准补做失败的一步后，用 retry 传 taskId、失败步骤的 failedTaskId、confirmRetry=true、acceptAntigravityUsage=true、additionalCalls=1，可传新的单轮 timeoutMs。保留先前回执和原稿，重复同一授权不会多发。单步至多三次。隔离目录里的 index.html、逐版 PNG、原件、评语和 report.json 供核对。部分失败保存 partial 文件。verify 返回修改或缺失的文件名，发现差异时重新确认修改者。
