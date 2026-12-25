# dsh-gpt-yulia · 2.0.0-rc.1

这是可单独安装的 Rust 候选版，使用原插件的标识和配置文件。当前提供 Windows x64 预编译包。其他平台可在目标机器编译，或者使用随包提供的 JavaScript 兼容实现。未对其他平台的原生构建做验收。

## 安装与回退

1. 记下原插件的安装路径和当前线路，等正在进行的工具调用结束。保留旧目录和配置。
2. 核对安装包 SHA-256，解压到独立的长期目录。使用本地 npm 包时，可运行下面的离线安装命令。
3. 在 DSH 的“设置 → 插件”中将原插件切换到新的根目录。该目录同时含有 `package.json` 与 `chatgpt/`。同名插件仅启用一份，然后执行热重载。
4. 打开“设置 → ChatGPT 订阅 → 连接与安全详情”，核对“插件内核”。Windows x64 正常显示 **Rust · Node-API**。若显示 **JavaScript · 兼容模式**，请检查平台、文件完整性和运行时日志。
5. 回退时切回原目录并热重载即可。请保留原有 `~/.dsh/dsh-gpt-yulia.local.json`。不会迁移或删除账号、登录态和节点配置。

```powershell
npm install --offline --ignore-scripts --no-audit --no-fund --prefix ./dsh-rust ./dsh-gpt-yulia-2.0.0-rc.1.tgz
# 插件根目录为 ./dsh-rust/node_modules/dsh-gpt-yulia
```

如果校验一致但日志提示 `ERR_DLOPEN_FAILED`，请确认运行插件的 DSH 进程是 x64，且能加载 Microsoft Visual C++ x64 运行库（包括 `VCRUNTIME140.dll`）。默认自动模式会在加载失败时改用兼容实现。请勿从第三方网站单独下载 DLL。

源码版通过 `tools/build-native.mjs` 以相同方式构建。发布构建会移除本机的编译目录前缀，并在打包前再次检查。

## 运行边界

DSH 负责历史、系统指令、工具声明与执行、审批、插件、压缩决策和窗口设置。Codex app-server 提供登录与模型通道。保留原有 `baseInstructions` 置空与 `developerInstructions` 映射，系统消息不会拼成用户输入。模型服务自身的窗口和策略仍然有效。已确认的完整输出在进程正常关闭时可继续读完。缺少终态时不会宣称成功。

- Rust 通过 Node-API 8 在宿主进程中运行。每条连接有各自的字节缓冲区。仅在同一次读取内合并相邻且标识一致的普通文本增量，不等待批次，不跨过工具、用量和终态事件。
- Rust 处理历史校验与投影、角色映射、文本估算、工具别名和签名、摘要校验、增量回复与终态一致性。
- Rust 还负责代理节点解析和配置预处理。JS 保留 DSH 插件接口、UI、异步 I/O、鉴权与生命周期，以及非标准消息的兼容路径。原有 CLI 和独立代理进程继续按需运行。Rust 不新增常驻服务。
- 单帧上限 64 MiB。每个输出步骤最多 64 Mi 个 UTF-16 码元，待读队列另计。超限会明确终止，避免截掉一部分后继续当成完整结果。上限保护插件自身的资源，不改变模型的 token 窗口。
- 每轮以工具调用 ID 和参数签名去重。近期结果按约 8 MiB 文本预算保留，移除大结果后仍阻止同一 ID 重复下发。
- 自动加载校验平台、二进制的 SHA-256、引擎标识和必需方法。文件校验可检测损坏，无法证明来源可信。只安装可信构建。自动回退只发生在加载阶段，进程内原生代码崩溃无法通过 JS 回退恢复。

## 从源码构建

运行时 Node.js ≥ 20.12。此版验证使用 Node.js 24、Rust 1.101.0、Windows x64 MSVC 与 Windows SDK。测试与打包推荐 Node.js 24。工具目录内单独锁定 Rolldown，无插件运行期 npm 依赖，安装时不会运行下载或编译脚本。

```powershell
npm run build:rust
cargo fmt --manifest-path native/Cargo.toml -- --check
cargo clippy --manifest-path native/Cargo.toml --locked --all-targets -- -D warnings
npm run test:rust
$env:DSH_YULIA_ENGINE = 'rust'
npm test
$env:DSH_YULIA_ENGINE = 'js'
npm test
```

在新的 PowerShell 进程中运行打包。需要可用的 Cargo 本机目标依赖和含标准库版权说明的 Rust 工具链。源码根目录的 `npm pack` 仅用于开发检查，正式候选包使用以下命令。

```powershell
npm ci --ignore-scripts --prefix tools/bundle
npm run pack:rust
```

输出位于 `dist/perf-rust/release/`。运行包内含编译后的入口、前端、语言包、图标、单个平台的内核和第三方声明。插件目录原有的 DLL 即使被 Windows 锁定，也不会进入新包。源码、单元测试和测量脚本在独立源码包内。

## 配对复测

在源码根目录执行。将 `$baseline` 设为未改动的 1.4.0 仓库绝对路径。测量仅使用本机模拟进程、回环或内存输入。先单独执行完整测试，暂停其他压测，再进行配对。

```powershell
New-Item -ItemType Directory -Force dist/perf-20261225,dist/perf-rust | Out-Null
$env:DSH_YULIA_ENGINE = 'rust'
node tools/perf/wire.mjs $baseline dist/perf-rust/wire 15 .
node tools/perf/rust-gpt.mjs $baseline dist/perf-rust/gpt 15
```

`DSH_YULIA_ENGINE` 默认 `auto`。指定 `rust` 会在加载失败时直接报错，指定 `js` 可复核兼容实现。测试只设置当前进程及其子进程的环境，关闭该 PowerShell 即可还原。不要把测试用的隔离环境用于日常登录。

## 复核候选包

在独立的 PowerShell 中运行，每种引擎使用独立进程。设置 `$baseline` 为上文的旧版目录，`$installed` 为已安装的候选包根目录。脚本只针对本机测试数据。需要 Node.js 24，使用设置页面测试时需另备 Playwright Core、React 与 Chromium，详见 `tools/perf`。

```powershell
pwsh -NoProfile -File tools/perf/audit/run.ps1 -Engine rust -Strict
pwsh -NoProfile -File tools/perf/audit/run.ps1 -Engine js -Strict
pwsh -NoProfile -File tools/perf/audit/run.ps1 -Engine rust -History
New-Item -ItemType Directory -Force dist/perf-20261225,dist/perf-rust | Out-Null
$env:DSH_YULIA_ENGINE = 'rust'
node --expose-gc tools/perf/rust-proxy.mjs $baseline 21 rust-proxy-rc.json
node tools/perf/rust-proxy-memory.mjs $baseline 9
$env:DSH_GPT_TEST_ENTRY = Join-Path $installed 'chatgpt/index.js'
$env:DSH_GPT_OFFLINE_ROUNDS = '250'
node chatgpt/test/offline-soak.mjs
node chatgpt/test/dsh-host.mjs --offline
node tools/perf/paired.mjs $baseline $installed dist/perf-rust/paired 21 11 . 7
```

双插件测试还需已安装的 DSH、ACP 候选包目录和相应的 ACP 源码目录。另开 PowerShell 运行 `pwsh -NoProfile -File tools/perf/host-dual.ps1 -Gpt $installed -Acp $acpInstalled -AcpSource $acpSource -Engine rust -Repeat 20`。这会从本机 app.asar 读取宿主库，在隔离配置中使用本地模拟进程，不会连接日常桌面。

工具往返和传输测试检验本地处理与资源回收。它们无法预测真实联网首字延迟、模型推理速度或长期可用率。
