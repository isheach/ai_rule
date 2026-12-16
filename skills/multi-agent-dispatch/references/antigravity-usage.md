<!-- ai-rule-managed: 2026-12-16.native-tools -->
# 反重力调用

只有用户明确指定执行者时才调用。Google 用量、外发范围和图片按当前用户明确授权或其本机委托执行，不能从历史默认路由推断。只传所需的材料，填写 acceptAntigravityUsage=true，发送图片时还须 acceptImageAttachments=true。

已启用 nativeTools 时普通工作由客户端在授权 cwd 内使用原生工具。工作区内读图与改稿可同单指定 workspace-write，提供项目相对文件名，核对实际原生读写回执和文件内容。只读工作使用 workspace-read。不要把路径列表当成图片投送证明。需要精确单文件交付时用以下独立生图入口，不能把精确授权扩大成整个目录。

文字和独立看图使用 Gemini 或 Antigravity Claude，分别传实际 backend 和完整 model。看图使用 text-only、read-only 和一至四项 imageAttachments，每项为含 relativePath 的对象，指向获准工作区内 PNG/JPEG。新看图会话不传 sessionId 或 newSession。核对 dispatched、attachments、status 和 answer。只有模型自行声称看过时标为未核实。

Gemini 和 Antigravity Claude 都可请求 Google 的 generate_image 工具，使用 purpose=image_generation、workspace-write 权限与能力，允许 0 至 4 张参考图，输出新 PNG/JPEG。保留原稿，核对 generated_image 和文件散列。会话模型只负责调用工具，底层图片模型未回报时标未知。地区错误、空答、工具未运行和缺少文件均不得宣称成功。模型菜单只提供建议。模型不可用或回执不明时停止并报告。独立源码设计与受控渲染见 studio.md。普通 Claude Code 使用独立 Anthropic 入口。
