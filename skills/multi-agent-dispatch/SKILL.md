---
name: multi-agent-dispatch
description: Use only for explicitly requested model handoffs, design exchange, route choices, or recovery of existing DSH receipts. Normal tasks run in the current Codex conversation.
---
<!-- ai-rule-managed: 2026-12-16.native-tools -->

# Codex 与反重力按需协作

普通任务由当前对话直接完成。只提及模型或比较能力、费用时不派发。根据用户明确指定的工作选择下列入口。单次选择不改变设置，不额外启动代理，不使用其他付费渠道。

- 原生工具、图片评审和工具生图按 [使用范围](references/antigravity-usage.md) 与 [直接派发](references/dispatch-paths.md) 执行。
- 指定作者独立设计、双稿互评、工具贴图或多轮验收时按 [设计交付](references/studio.md) 执行。反重力 Claude 交源码时，交付署名必须区分作品和机械导出。模型仅给建议时，实际绘制者另列。
- 已受理任务沿用原入口、原键和模型会话。确需 OpenCode Go 才查 [原 DSH 入口](references/dsh.md)。用户明确指定其他已安装入口时再查对应的 WorkBuddy、HY4 或 Terra API 参考。旧的调度参数只用于该入口内明确要求的任务。
- 最终回答按实际回执说明指定与实际执行者、分工、原稿与成品、检查和缺口。没有执行证据时，明确标为建议、待验收或未知。不能在被点名者调用失败后自行接替。
