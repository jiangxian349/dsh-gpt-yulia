# dsh-gpt-yulia

在 DeepSeek Harness（DSH）的模型菜单里选择 **ChatGPT (Yulia)**，就能使用本机 Codex 通过 ChatGPT 登录后列出的 GPT 模型。DSH 继续负责工具审批、执行和展示。

[配置示例](dsh-gpt-yulia.local.example.json) · [更新日志](CHANGELOG.md) · [English](README.en.md)

## 本地安装

1. 准备 DeepSeek Harness 和支持隔离工具的 Codex。开发环境使用 Node.js 20.12 以上。Windows 上验证过 Codex CLI 0.179.0，1.2.1 的线路和额度联调使用 0.180.0-alpha.5.1。
2. 确保 Codex 已使用 ChatGPT 账号登录。终端里可用 `codex login status` 检查，未登录时运行 `codex login`。插件不接收 API Key，也不需要粘贴 Cookie 或令牌。
3. [下载源码 ZIP](https://github.com/jiangxian349/dsh-gpt-yulia/archive/refs/heads/main.zip) 并解压，或运行 `git clone https://github.com/jiangxian349/dsh-gpt-yulia.git`。在 DSH 的「设置 → 插件 → 添加插件」里填入同时包含 `package.json` 和 `chatgpt/` 的**根目录绝对路径**，启用插件并热重载。
4. 在模型菜单选择 **ChatGPT (Yulia)** 下的模型和思考强度。打开「设置 → ChatGPT 订阅」可以刷新模型列表和可用额度。

插件的 provider 为 `chatgpt-yulia`，可与 `dsh-acp-yulia` 共存。模型、思考档位和额度窗口由 Codex 动态报告，实际可用范围取决于当前账号。输入框徽章显示剩余百分比，悬停可看重置时间。未返回额度时仍可尝试对话。

## ChatGPT 订阅面板

面板复用 ACP 的诊断、额度卡、折叠区与节点列表。只安装本插件即可使用。

- **连接较慢时**，可直接点「立即诊断」或「诊断并修复」。独享模式有可选的备用节点时，等待 3 秒后诊断卡会出现「切换到…」按钮。点击会保存新首选节点。状态请求超过 25 秒会结束等待，允许重新刷新。
- **订阅额度**识别 Codex 的 `pro` 和 `prolite` 标识并显示 ChatGPT Pro。只返回周额度时，面板显示一张整行的周额度卡，输入框显示「Pro · 周额度」。五小时窗口按实际返回显示。0% 表示额度用尽，未返回额度时显示重试入口。
- **立即诊断**检查代理、额度、登录与 Codex 进程，点「诊断详情」展开各层结果。「诊断并修复」在空闲时清理旧连接并重新连接 Codex。若仍有网络故障，且已启用独享节点自动切换，会按优先级试用一个可达节点并复查四层状态，保留原首选项。仅额度不可用、限流或登录失效时不会触发这次切换。最近 30 条记录保存在「排查日志」中，热重载后清空。
- 展开 **代理与节点优先级** 可以更改模式、选择首响应超时、同步本机 Clash 节点、批量测速或点单个节点的延迟测速。拖动或使用 ↑、↓、顶 调整重试顺序，取消勾选跳过该节点。点击「切换」后以独享内核确认的节点为准。借用后台 Clash 时不提供全局节点切换。
- 展开 **模型列表** 查看模型 ID、思考档位和默认档位。展开 **连接与安全详情** 查看实际线路、会话、等待工具、上下文与用量。

## 工作方式与边界

- 插件启动 `codex app-server`，用标准输入输出收发 JSON-RPC。发送的内容包括当前请求、必要的历史、系统提示、工具定义、选中的图片和工具结果。登录由 Codex 管理。
- DSH 的 `options.system` 和消息开头连续的 `system` 内容合并为 Codex 的 `developerInstructions`。插件将简短的工具使用与历史处理规则放在 `baseInstructions`。用户输入、对话历史和随消息发送的运行时提醒走单独的输入通道。
- 每个 DSH 会话使用独立的临时线程。Codex 必须确认 `isolatedDynamicTools` 生效，插件才会发送对话。文件与终端操作只通过 DSH 提供的工具发起。没有配置时不会启动额外的代理服务。
- 发生瞬时断线或超时时，仅在还没有输出、没有工具交付或结果待处理的情况下自动重试一次。取消、限流、登录异常和上下文超限不会自动重发对话。
- 同一轮重传的同一工具调用只交给 DSH 一次。工具结果必须按 ID 配对。恢复时会拦截与本轮已完成操作同名且参数完全相同的请求。若确实要重复执行，请明确发送新指令。对参数变化或缺少历史记录的操作，插件无法保证只执行一次。
- 会话历史和工具结果由 DSH 保存。普通线程空闲 5 分钟、等待工具的线程空闲 1 小时后可以回收。重载、编辑历史、切换模型或工具列表变化后，插件从 DSH 提供的记录恢复。插件只随回复附带模型窗口数值，不在磁盘另存对话副本。
- 每个插件实例默认最多保留 12 个线程，包括正在创建和等待工具结果的线程。达到上限时优先回收空闲线程，没有空位时默认拒绝超额请求，也可配置排队时间。工具结果须匹配原调用，自动提醒不会解除恢复时的重复操作保护。
- 用户图片和工具返回图优先通过 DSH 请求图片接口处理，每张最多 4,000,000 字节。重建时保留图片所属的消息、角色与图文顺序。超限时请缩小图片后重试。

## 压缩与用量

1. 首次估算模型窗口为 128,000 token。优先使用 Codex 实测值，重建时可以参考同一模型的历史窗口记录。向 DSH 报告可用窗口的 90%，再受 `contextWindow` 上限约束，为压缩和输出留出余量。DSH 实际压缩阈值取决于宿主配置。
2. 重放取消固定字节截断及最近 3 张图片的限制，按预算保留系统指令、记录、工具和可读取的图片。估计超过输入预算时停止请求。估算值与真实分词可能有偏差。DSH 已卸载的附件或未传入的历史无法凭空恢复。
3. 压缩时禁用工具，等待完整结构化摘要并校验进度、约束和下一步。错误横幅、空白、过程性回复和不完整 JSON 不会成为摘要。若 Codex 在生成摘要时报告内部压缩，插件拒绝本次摘要。普通线程出现内部压缩通知后，下次从 DSH 重建。插件无法关闭 Codex 的内部策略，也不会改写历史上已损坏的摘要。
4. 计量使用 Codex 最近一次生成的输入、缓存和输出，重复通知按累计用量去重。设置页另外显示本轮接收到的各次用量合计。额度暂不可用时不推断余额。

## 可选配置

默认无需创建文件。复制 [配置示例](dsh-gpt-yulia.local.example.json) 到 `~/.dsh/dsh-gpt-yulia.local.json`，修改后热重载插件。也可用 `DSH_GPT_LOCAL_FILE` 指定其他路径。原版的配置和环境变量不参与解析。

| 配置 | 用途 |
| --- | --- |
| `codexBinary` | 指定可执行文件的绝对路径。环境变量 `DSH_GPT_CODEX_BIN` 优先。Windows 自动查找 PATH、npm 安装和 Codex 桌面应用。 |
| `autoRepair` | 默认为 `true`，允许对符合条件的瞬时故障恢复并重试一次。 |
| `firstResponseTimeoutMs` | 首次有效输出等待时间，默认 45000 毫秒。关闭自动修复后仍可单独设置。设为 0 时沿用空闲超时。压缩时至少等待 90000 毫秒，两者均受空闲超时限制。 |
| `maxThreads` | 同时保留的线程数，默认 12，可设 1 至 64。 |
| `queueTimeoutMs` | 满载排队时间，默认 0 毫秒，不排队。最多可设 300000 毫秒。 |
| `idleTimeoutMs` | 流中等待有效输出的空闲超时，默认 180000 毫秒。心跳不重置计时，等待 DSH 执行工具期间暂停。 |
| `contextWindow` | 可选的正整数，仅限制向 DSH 报告的窗口上限。首次估算仍用 128,000 token，调高这个值不会扩大输入预算。 |
| `proxy.mode` | 默认 `inherit` 沿用 Codex 网络设置。其他模式见下表。 |

| 代理模式 | 行为 |
| --- | --- |
| `direct` | 清除子进程的 HTTP、HTTPS、WS、WSS 和 ALL_PROXY 变量，设置 `NO_PROXY=*`。系统隧道仍可能生效。 |
| `custom` | 在 `proxy.customUrl` 填入 HTTP、HTTPS 或 SOCKS5 地址，例如 `http://127.0.0.1:7890`。 |
| `clash_shared` | 依次查找本机 Clash 或 Mihomo 的混合、HTTP 和 SOCKS5 端口，或使用已开启的 TUN。 |
| `clash_isolated` | 单独启动 Mihomo，可在 `proxy.isolated` 指定节点、内核和配置文件路径。启动失败时尝试借用本机 Clash，设置页显示降级提醒。 |

独享模式支持直接列出的节点和 `proxy-providers` 订阅节点。带本机缓存路径的订阅需要先在 Clash 更新一次。插件在独享副本里读取缓存，分别验证订阅组和 GLOBAL 的实际选择。两个 DSH 实例使用各自的内核目录和端口。

默认允许独享内核启动失败时回退到共享 Clash。全局模式按 GLOBAL 的实际选择逐层检查，排除直连、拒绝及无法确认的出口。规则模式最终由本机 Clash 的规则决定。如果只接受独享节点，请取消勾选「独享节点不可用时允许借用共享 Clash」，或设置 `proxy.isolated.allowSharedFallback` 为 `false`。预检失败会保留原设置。严格独享启用后，无法确认有效节点时网关会停止转发新请求。节点确认仅表示控制器已选中节点，无法保证外网可用。

模式与优先级修改后自动保存，自定义代理需点「保存并生效」。生成或等待工具时拒绝切换，单独查询账号或额度时可以换节点。换线后旧查询结果失效。在自定义地址栏留空可保留已保存的代理，含密码的地址会以明文写入本机配置文件，页面只回显脱敏地址。独立 Mihomo 的缓存目录为 `~/.dsh/cache/dsh-gpt-yulia/mihomo-sidecar/`。请勿提交个人配置、代理凭据或缓存。

独享模式默认启用 `proxy.isolated.autoFailover`。符合安全重试条件且没有其他活动会话时，最多并行探测 4 个未禁用的候选节点，优先选择 `nodePriority` 中可达的节点。仅切换插件自己的 Mihomo。延迟测试访问 ChatGPT 首页，不能保证模型请求一定成功。

首次检查登录时，账号请求限时 6 秒。若连接超时或中断，同时启用了 `autoRepair` 和 `proxy.isolated.autoFailover`，空闲插件可按优先级试用一个备用节点并重新连接一次。自动换线只在本次运行中生效。登录成功后并行读取模型和额度，额度查询共用 5 秒等待时间。仅缺少额度时仍可继续对话。

### Codex 的代理环境

「沿用 Codex」保留原网络设置。使用插件指定的线路时，仅对插件启动的 Codex 进程关闭系统代理回退。使用网关时，`NO_PROXY` 只保留回环地址。其他 Codex 实例、系统代理和主 Clash 的选择不变。

部分 Codex 版本会用 `$CODEX_HOME/.env` 的代理变量覆盖启动参数。遇到这类配置时，插件在 Codex 用户目录下为子进程创建临时目录，通过文件符号链接复用原登录文件、锁、配置和用户指令。插件不复制登录令牌，不改写原 `.env`。正常退出时清理临时目录。此时 `.env` 里的其他变量也不会自动加载，必要的变量请通过 DSH 的启动环境提供。

如果系统不允许创建文件符号链接，或登录只保存在系统钥匙串，遇到上述冲突时请选择「沿用 Codex」。强制结束进程后可能残留 `dsh-gpt-yulia-*` 临时目录，其中含指向原文件的链接，请勿分享。

## 排查与开发

- **找不到模型**时，先在「ChatGPT 订阅」刷新。若 DSH 找不到 Codex，可设置 `codexBinary` 指向 `codex.exe` 后热重载。若提示未确认工具隔离，请更新 Codex。
- **连接或登录异常**时，在同一用户环境中确认 Codex 能用 ChatGPT 登录。若刚刚切换了账号，热重载插件以重建连接。
- **开发测试**从源码仓库根目录执行，无需安装第三方运行依赖。除离线测试外，真实测试会发送合成请求并消耗 ChatGPT 额度。宿主测试可指定 `DSH_LIB` 指向 `node_modules/@deepseek-ai` 或指定 `DSH_ASAR` 指向桌面版的 `app.asar`。读取 ASAR 需支持 `node:module.registerHooks`，本机使用 Node.js 24.15.0。

| 命令 | 检查内容 |
| --- | --- |
| `npm test` | 离线协议、工具、会话、错误恢复、客户端和代理测试。 |
| `npm run test:mihomo:local` | 使用本机内核和临时测试节点检查端口、切换、订阅同步及回滚。 |
| `npm run test:soak:offline` | 使用模拟 Codex 检查 12 个会话、1200 次工具往返、断线恢复和输入上限。 |
| `npm run test:dsh:offline` | 使用已安装的 DSH 运行库、合成会话与模拟 Codex 检查装卸、工具和压缩，不消耗模型额度。 |
| `npm run test:real` | 真实 Codex 模型、额度和工具往返。可用 `DSH_GPT_TEST_MODEL` 指定模型。 |
| `npm run test:summary` | 验证真实压缩摘要可保留项目编号。 |
| `npm run test:long` | 发送约 262 KB 合成历史，核对首中尾标记、并发隔离和断线恢复。 |
| `npm run test:soak` | 两个会话并发执行工具往返，默认各 3 轮。可用 `DSH_GPT_SOAK_ROUNDS` 调整次数。 |
| `npm run test:dsh` | 使用已安装的 DSH 运行库，在独立 Cordis 环境验证热重载、工具调用与真实回复。非默认安装可把 `DSH_LIB` 指向 DSH 的 `node_modules/@deepseek-ai`。 |
| `npm pack` | 生成可分发的 npm 包。 |

## 来源与许可

本项目基于 [jiangxian349/dsh-acp-yulia](https://github.com/jiangxian349/dsh-acp-yulia/tree/3e345483a6c204970bd6851df9aa3cc79adf97b5) 的 `3e34548`（v5.10.2）独立维护，复用了设置面板、代理网关、Mihomo 管理、上下文处理和相应测试。早期开发记录见 [ACP 提交历史](https://github.com/jiangxian349/dsh-acp-yulia/commits/3e345483a6c204970bd6851df9aa3cc79adf97b5/)。上游源自 [angusggsimid/dsh-antigravity-acp](https://github.com/angusggsimid/dsh-antigravity-acp)。许可证为 [MIT](LICENSE)。
