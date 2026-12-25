# GPT 候选包验收

先阅读 [构建与配对复测](../../RUST.md)。额外检查在源码根目录运行，推荐 PowerShell 7、Node.js 24。每次使用新的目标目录，下面的命令不连接模型或日常 DSH。双插件测试使用独立的宿主配置。

```powershell
$ErrorActionPreference = 'Stop'
$location = "dist/perf-rust/check-$([guid]::NewGuid().ToString('N'))"
$pkg = Get-Content -Raw dist/perf-rust/release/package-manifest.json | ConvertFrom-Json
$archive = Join-Path dist/perf-rust/release $pkg.artifact
if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $pkg.sha256) { throw 'Digest mismatch' }
npm install --prefix $location --offline --ignore-scripts --no-fund --no-audit --no-save --no-package-lock $archive
if ($LASTEXITCODE) { throw 'Installation failed' }
$installed = (Resolve-Path "$location/node_modules/dsh-gpt-yulia").Path
pwsh -NoProfile -File tools/bundle/zip.ps1 -Installed $installed -Destination "$location/output"
if ($LASTEXITCODE) { throw 'ZIP failed verification' }
```

验证包含两次入口导入检查、每个文件的大小和 ZIP 解压前后散列、原生库校验、导出类型与前端资源对比。破坏性测试只修改临时副本，覆盖内核损坏、无效选择文件和选择文件缺失。校验同一构建的完整性时应比对随包校验清单，仅凭内部摘要不能证明发布者身份。

## 退出顺序与并发隔离

将 `$baseline` 设为 1.4.0 源码目录。每种模式分别检查正常结束、进程先退出、收到成功帧后再退出、没有终态四种时序。数据由内存管道输入。两份候选包都安装后再运行最后一行，`$acpInstalled` 指向 ACP 安装目录。

```powershell
node tools/perf/turn-closure.mjs $baseline "$location/before.json" 250
foreach ($mode in 'rust','js') {
  $env:DSH_YULIA_ENGINE = $mode
  node tools/perf/turn-closure.mjs . "$location/$mode.json" 250
  if ($LASTEXITCODE) { throw 'Closure test failed' }
}
node --expose-gc tools/perf/worker-dual.mjs $installed $acpInstalled 32 8
```

每个工作线程按交替顺序加载两份已安装入口，并让两个独立解码器交错接收分片。每批线程结束后记录宿主 RSS。这组数据不能单独用来推算泄漏或长期故障率。

## 指标口径

- 首答与状态使用本地模拟进程。历史对比和传输测试使用源码入口，读取私有类，模拟端点或管道。代理测试使用相同字节或本地回环响应。
- 延迟比较采用同一指标的两组中位数。耗时倍率等于旧耗时除以新耗时。单次计量步骤或工具名查找的微秒数不可当作整轮响应时间。
- 进程峰值 RSS 包含 V8、原生模块和输入，不能与单次 GC 后的 JS 堆大小相加。结果受系统分配器、热缓存和调度影响。
