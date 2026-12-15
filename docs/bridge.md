# 按需协作与升级

未指定执行者的任务留在当前对话。普通工作不需要启动桥接器。对话中单次点名直接走指定模型。明确要求持续时才保存会话选择。控制台“本对话”撤销保存选择。升级只读取旧偏好，保留原日程、账号与回执。旧的默认 DSH 和没有明确来源的 DSH 记录不会作为新请求的授权。曾经手选过的非默认模型保留。旧的专用启动器属于手选入口。

[设计、互评、恢复与导出](../skills/multi-agent-dispatch/references/studio.md) · [文字与看图](../skills/multi-agent-dispatch/references/antigravity-usage.md)

## 本机边界

工具回执和控制台展示执行凭证。宿主对话的最终文字由对话模型生成，桥接器无法强制其措辞，也无法证明在桥接器之外由谁修改过文件。视图、文件名、会话锁定、服务型号及用量分别记录。未返回的量保持未知。只发建议、源文件、机械渲染、模型看图、仿真和设备验收分别标注。原稿交付后运行 verify 可核对文件完整性。

设计服务把必要的请求、原文和阶段检查点保存在本机受保护的池目录下，供原会话恢复，不写入公开日志。项目目录保存用户作品、真实评语、对照页和脱敏报告。对外只分享核对过的 report.json，避免打包私有设计稿、目录或会话记录。Google 服务可能缩放图片，附件数和实际尺寸以回执为准。浏览器诊断只覆盖指定视口、字体和点击。专用 Windows worker、已登录的 Google 账号、授权项目和可用 Chromium 是本机设计入口的依赖。

## 更新其他电脑

1. 仅传递相同版本的干净源码或 Git 包。不要复制本机密钥、运行目录、配置或会话。新电脑先按 [Windows 安装](windows-framework-install.md) 准备中央运行时与需要的反重力登录。
2. 在目标机原安装位置确认 `node bridges/runtime/cli.mjs probe --config ABS_RUNTIME` 没有运行、排队、未知、损坏回执或设计任务。备份当前修订、规则与配置。使用安装时的停止入口停中央服务，保留原池、工作区与配置。将源码切换到新修订，执行 `node scripts/manage.mjs` 预览，`node scripts/manage.mjs --apply` 合并托管规则，保存输出的回滚清单。
3. 用原入口启动原中央服务，检查 probe 的 default_execution 为 current-chat，运行 `node scripts/manage.mjs --verify`，若 Windows 托盘内嵌旧页面，还应退出托盘，使用 scripts/build-console.ps1 重建并用 scripts/verify-console-assets.ps1 核验桌面应用，再从原快捷方式打开。刷新控制台。已打开的旧会话需要重读规则。若工具表仍旧，重新连接 MCP 或使用新版本设计 CLI。无需重启 Windows。
4. 回退时同样先确认空闲，停止中央服务，使用 `node scripts/manage.mjs --rollback ABS_MANIFEST` 恢复规则，再检出原修订，启动服务。不要用旧快照覆盖之后的真实任务记录。
