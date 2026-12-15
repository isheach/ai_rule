<!-- ai-rule-managed: 2026-12-15.current-chat -->
# 单次指派与持续偏好

没有外部指派时直接在当前对话处理，无需创建上下文。旧版保存的执行层和日程不会授予新任务的派发权限。

明确指派时从实际注册的中央根池，用本聊天工作目录执行 `node bridges/pool/cli.mjs context --config ABS_POOL`，取当次 `context_ref` 作为 context。中央调用 `start_pool_task`，传绝对 cwd、任务 prompt、backend、具体 model 和档位、唯一 idempotencyKey。role 标明 advice、prompt、design、source、svg、bitmap、render、modify、review、vision、implementation、code、document、research、test、device 或 discussion。子任务传 parentId。按原键用 get_pool_task 或 wait_pool_task，取消用 cancel_pool_task。不要用新键试探重复任务。

根对话点名后直达，必要时单项传 `dispatchVia:"entry",stopAt:"executor"`。受限路径和会话 hold 仍然有效。用户明确授权 Sol 才使用对应协调入口。订阅与受保护 API 相互独立，API 请求须有费用授权。保持原任务控制权、模型会话、任务号、DSF ID、controllerEpoch 和幂等键。不得根据回执文本自行重派。

只有“以后都用”等明确指令才用 set_pool_route。取消持续指派用 current-chat。一次点名、能力咨询和普通对话均不写设置。控制台显示旧选择时仍须核对原用户意图。
