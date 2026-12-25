# 本地性能测试

所有请求都走离线测试数据。适配器使用仓库内的模拟 Codex 子进程，设置页由 React 的生产构建挂载实际客户端代码。浏览器使用临时配置，离线运行，任何对外资源请求都会使测试失败。测试不需要 ChatGPT 凭证。

## 准备环境

建议从仓库根目录用 PowerShell 7 运行。浏览器测试需要本机 Chrome 或 Chromium，Node.js 版本、机器负载和浏览器版本会影响耗时。跨版本比较时固定这些条件。

```powershell
$run = Join-Path $PWD 'dist/perf-local'
$env:PERF_DEPS = Join-Path $run 'deps'
$env:TEMP = $env:TMP = $env:TMPDIR = Join-Path $run 'tmp'
$env:npm_config_cache = Join-Path $run 'npm-cache'
$env:NODE_DISABLE_COMPILE_CACHE = '1'
$env:NODE_COMPILE_CACHE = $null
New-Item -ItemType Directory -Force -Path $env:TEMP, $env:PERF_DEPS | Out-Null
npm install --prefix $env:PERF_DEPS --ignore-scripts --no-audit --no-fund --save-exact playwright-core@1.56.1 react@19.2.3 react-dom@19.2.3
```

可用环境变量 `CHROME_PATH` 指定 Chrome 的完整路径。以上依赖仅用于测试，插件安装包无需打入这些库。以下命令中 `$run` 应指向本轮专用目录，重复运行同一路径会覆盖此前的输出。

## 建立基准和保存截图

先固定源码，在改动业务文件之前执行基准测试。`git archive` 只包含已提交文件。如需测试尚未提交的改动，传入对应源码目录。

```powershell
$src = Join-Path $run 'source'
$out = Join-Path $run 'before'
New-Item -ItemType Directory -Force -Path $src, $out | Out-Null
git archive --format=tar --output="$run/source.tar" HEAD
tar -xf "$run/source.tar" -C $src
node tools/perf/panel.mjs $src $out screens
node tools/perf/panel.mjs $src $out bench 11
node tools/perf/adapter.mjs $src $out 21 11
node --expose-gc tools/perf/frames.mjs $src $out 11
```

完成修改后，替换 `$src` 和 `$out`，用相同参数运行。截图使用固定时间和样例账号、节点、模型、额度。计时使用真实的高精度时钟。截图覆盖 Pro 概览、诊断与上下文、节点设置、换线失败、模型列表、浅色双额度、窄屏和额度暂不可用。报告应明确说明这是隔离环境中的组件渲染。

## 交替复测

以下命令对照冻结源码和当前工作树。可以把 `.` 替换成另一份已解包的源码目录。适配器和压力用例每个样本新建进程，浏览器每个样本新建隔离上下文。每对先后顺序交替，两版不同时执行。

```powershell
node tools/perf/paired.mjs $src . "$run/paired" 41 21
node tools/perf/summary.mjs "$run/paired/before" "$run/paired/after" "$run/paired/comparison.csv"
node tools/perf/memory.mjs "$run/memory" 21 $src .
```

CSV 输出两版中位数、变化率、耗时比、P95 和最小最大值。P95 取升序第 `ceil(0.95 × n)` 个观测值。不要在跑分时同时执行压力测试或其他耗时任务。

## 测量范围

- `adapter.mjs` 从导入入口开始计时，初始化、首次状态和首次模拟回复均为累计耗时。该脚本使用沿用 Codex 模式，模拟子进程完成登录状态、模型、额度、工具和流式回复。工作负载包括八会话并发工具往返、缓存查询、逐步增长的短对话和 400 条历史后的长对话。
- `panel.mjs` 在已加载 React 与测试外壳的环境中计时。就绪包含插件求值、网络与状态模拟响应、控件启用及同步布局。展开、搜索和模型切换同样等待实际 DOM 更新。每次测量交替输入和清空 12 次，再切换 12 次模型。
- `frames.mjs` 直接向真实会话队列输入 32,768 个文本增量并逐个核对顺序。每批 8 个与一次全部积压分开计时。另有暂停消费时的 20,000 个无关通知和强制 GC 后的堆读数。这是补充压力场景。
- `memory.mjs` 在常规工作负载结束后额外执行两次 GC，再次记录总堆和 RSS。每组可以传入两份或更多源码目录，用轮换顺序核对临时分配与回收后的差异。
- 首轮 Node 堆增量在强制 GC 后读取，RSS 属于当前 Node 进程。工作负载结束时总堆在 GC 前读取，会随回收时机波动。页面堆增量来自 Chromium 的 `Runtime.getHeapUsage`，减去 React 与测试外壳的基线。各进程、原生 DOM、显存及网络服务的成本无法由单一堆指标代表。
- 离线结果只能说明本地处理开销，无法推算 ChatGPT 网络延迟、推理速度或完整桌面软件的启动时间。

## 回归与压力

```powershell
npm test
node tools/perf/panel.mjs . "$run/after" verify
node tools/perf/panel.mjs . "$run/after" logs
node tools/perf/panel.mjs . "$run/after" flows
$env:DSH_GPT_OFFLINE_ROUNDS = '250'
npm run test:soak:offline
npm run test:dsh:offline
npm run test:mihomo:local
```

后两个集成测试依赖本机 DSH 宿主库与 Mihomo，详见[仓库测试说明](../../README.md)。浏览器测试会遍历列表、跨视口调整顺序、切换窗口尺寸、回收订阅和样式，并检查热重载、键盘、输入、额度与换线异常恢复。
