# 工作区工具和图片

用户点名后才投送。DSH 保持该任务的入口、账号、模型和档位。默认任务在当前对话执行。客户端的工具、系统权限、已登录账号和服务可用性各自生效。模板或缓存中缺少新型号不构成换人的授权。

## 入口选择

| 请求 | 实际路径 | 验收 |
| --- | --- | --- |
| DSF 看图 | OpenCode Go Chat Completions。DSH 客户端自行调用 read_image，或使用中央随单附件 | image_transport.accepted、图片数量和可核对的回答 |
| 反重力工作任务 | Gemini 或 Antigravity Claude 的官方客户端，使用工作目录、原生工具和本机审核策略 | tool_policy、tool_requests、工具错误、实际文件与测试 |
| 反重力独立看图 | text-only、read-only 和命名附件。独立会话收到图片内容，无命令授权 | dispatched、attachments、answer 和实际看图问题 |
| 工具生图 | 两个反重力入口都可请求 image_generation，调用 Google generate_image | 完成事件、单张新增 PNG/JPEG、相对路径和 SHA-256 |
| 程序绘图 | 原作者用自身工具提交绘图源码。导出不改变原稿 | 原稿、独立运行记录和实际输出分别核对 |

普通工作允许客户端在宿主授权的工作目录自动选择工具。反重力工作任务传 workspace-write 或 workspace-read 并附项目图片时，客户端用文件工具读取给定路径。路径本身不算看图证据。没有权限时不扩大目录，不自动接管。精确单文件和逐条命令的限制在不支持该语义的入口依然有效。Claude Code 是另一个需要单独安装和登录的客户端。WorkBuddy 与 Terra 使用各自已有的宿主接口。

DSF 随单附图传 backend=DSH、purpose=image_recognition、acceptImageAttachments=true 和 imageAttachments 数组，每项为含 relativePath 的对象。最多四张项目相对 PNG/JPEG。直接传图不需要 Google 授权。原生客户端返回的内联图片兼容 PNG、JPEG、GIF、WebP。转发服务拒绝远程图片 URL 和本地文件 URL。工具结果中的像素跟随当前任务，旧轮中的图片不随另一个请求自动外发。不要仅凭图片请求成功推断回答正确。

Google 入口传 acceptAntigravityUsage=true，随单图片另传 acceptImageAttachments=true。Google 工具生成与会话模型原生输出是两种能力。即使是同一个会话发起，服务没有报告底层图片模型时，写明未知。遇到 PROVIDER_REGION_UNAVAILABLE 按原任务报告地区拒绝，不自动切号、重发或改用收费入口。

## 更新与恢复

1. 在干净的固定提交上，使用 Windows PowerShell 执行下列预览。已安装的旧服务如果缺少 inline_images，预览会显示需要更新。

    ./scripts/setup-sol.ps1 -ExpectedRevision (git rev-parse HEAD) -EnableOpenCodeGo

   确认空闲和备份后加 -Apply -AllowBriefRestart 更新。省略网络参数将保留原出口设置。OpenCode 的稳定模型别名跟随服务版本，改用不同模型标识、协议或计费来源需要单独核实。

2. 反重力新装使用 scripts/enable-antigravity-follow.ps1。已有安装可在原参数上加 -EnableNativeTools -Apply，或在备份后给 pool.local.json 中实际启用的 gemini、antigravity-claude 项设置 nativeTools=true。strictTextOnly 保留给纯文字和隔离任务。原有的已审核命令、账号、网络和项目授权不变。专用看图和生图仍需安装 [Windows 图片宿主](antigravity-image-review.md)。普通 Claude Code 可独立启用 nativeTools 并需满足其本机权限配置。

3. 按 [Windows 安装说明](windows-framework-install.md) 核对空闲，更新中央源码和托管规则，重启中央任务后用 probe 核对。旧聊天的 MCP 进程需要重连才会读取新工具说明。回滚时恢复原提交与配置并重启中央任务，保留原任务账本。

4. 如果回执含 WINDOWS_WORKSPACE_ACL_DENIED，表示原生工具在 Windows 写入准备时实际遇到拒绝。先确认目标是用户独立拥有的工作目录。scripts/repair-dsh-workspace.ps1 -Workspace <绝对目录> 只预览。用户明确授权该目录时加 -Apply，备份后仅给当前所有者补目录本身的 TakeOwnership，不继承，不改拒绝规则。恢复用相同目录与 -Restore <备份路径>。原生客户端首次开启写入环境可能另行设置工作目录下的权限，因此不要对混合多项目的父目录套用。服务从不自动修改项目权限。若只有已有文件报 FILE_ACCESS_DENIED，请在原授权工作目录新建独立输出目录并保留原件。不要复用其他工具生成的同名旧文件，也不要把历史权限错误归入新任务。

## Windows 上按连接选择反重力网络

可在本机的两个反重力入口设置 followWindowsVpn=true，并移除固定的 proxy 字段。此选项仅供同时使用快连驱动模式与 v2rayN 系统代理的 Windows 用户选择，不会启动、停止或切换任一 VPN。DSH 在启动新的 Google 客户端时读取本机状态，短期缓存三秒。快连主程序、网络子进程和活动默认路由同时存在时优先使用快连。两种出口同时启用时会先检查快连能否访问 Google 的公开服务。快连未连接或该检查失败时，只使用 Windows 已启用且由 v2rayN 或其子进程监听的本机代理端口。没有合适出口时不投送，不自动重发或改变账号。Google 的地区和额度限制仍适用。

独立图片进程需要 Windows 允许该应用容器访问本机代理。回环权限可覆盖其他本机端口，必须单独授权，不应对所有应用开放。去掉 followWindowsVpn 并恢复原代理配置即可还原网络策略。OpenCode Go 继续遵循自己的路由。
