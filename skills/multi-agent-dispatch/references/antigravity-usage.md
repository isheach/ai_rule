<!-- ai-rule-managed: 2026-12-15.current-chat -->
# 反重力调用

只有用户明确指定执行者时才调用。Google 用量、外发范围和图片按当前用户明确授权或其本机委托执行，不能从历史默认路由推断。只传所需的材料，填写 acceptAntigravityUsage=true，发送图片时还须 acceptImageAttachments=true。

文字和独立看图使用 Gemini 或 Antigravity Claude，分别传实际 backend 和完整 model。看图使用 text-only、read-only 和一至四项 imageAttachments，每项为含 relativePath 的对象，指向获准工作区内 PNG/JPEG。新看图会话不传 sessionId 或 newSession。核对 dispatched、attachments、status 和 answer。只有模型自行声称看过时标为未核实。

Gemini 原生生图使用 purpose=image_generation、workspace-write 权限与能力，允许 0 至 4 张参考图，输出新 PNG/JPEG。保留原稿，核对 generated_image 和文件散列。模型菜单只提供建议。模型不可用或回执不明时停止并报告。独立源码设计与受控渲染见 studio.md。普通 Claude Code 使用独立 Anthropic 入口。
