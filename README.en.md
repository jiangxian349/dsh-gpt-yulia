# dsh-gpt-yulia

> **Rust 2.2.0**. The GitHub Release ZIP and TGZ include the Windows x64 kernel. A Git checkout uses the JavaScript fallback until you build the native library. Enable one copy, then hot reload in DSH. See [installation and rollback](RUST.md).

Select **ChatGPT (Yulia)** in DeepSeek Harness (DSH) to use the models exposed by your local Codex ChatGPT sign-in. The provider ID is `chatgpt-yulia`. Enable only one copy of `dsh-gpt-yulia`. Other providers may stay enabled.

In **Settings → ChatGPT subscription → Diagnostics**, select **导出详细日志** to download a local JSON report before reloading the plugin. It includes bridge and tool timings, error codes and up to 256 recent events per bridge. If the backend does not respond, the file contains only panel request metadata. Messages, tool payloads, credentials, account names and proxy addresses are excluded.

In **Settings → ChatGPT subscription → 模型列表**, check the models you want to see in DSH. Changes are saved locally. Hiding the active model keeps the current chat and pending tool calls intact. By default all models appear. After filtering a provider, select newly discovered models here to show them. **清空** hides every model from this plugin. **全选** restores automatic discovery.

## Setup

1. Use Node.js 20.12+ and a Codex version that supports `isolatedDynamicTools` and `thread/inject_items`. This release was tested offline on Windows with the DSH runtime and a mock Codex process.
2. Sign in to ChatGPT in Codex. You can check the session with `codex login status`. API key accounts are rejected.
3. [Download the 2.2.0 ZIP](https://github.com/jiangxian349/dsh-gpt-yulia/releases/download/v2.2.0/dsh-gpt-yulia-2.2.0.zip) and extract it into a separate folder. In DSH Settings → Plugins, add the absolute path of the folder containing both `package.json` and `chatgpt/`, enable the plugin and hot reload.
4. Pick a model under ChatGPT (Yulia). The ChatGPT subscription panel refreshes the catalog and quota windows. The badge shows remaining quota for this provider.

To install the release TGZ with npm, run this command in a persistent folder.

```sh
npm install --ignore-scripts --no-audit --no-fund --prefix ./dsh-plugins --save-exact https://github.com/jiangxian349/dsh-gpt-yulia/releases/download/v2.2.0/dsh-gpt-yulia-2.2.0.tgz
```

Add the absolute path of `dsh-plugins/node_modules/dsh-gpt-yulia` to DSH, enable the plugin and hot reload it. Keep only one installation of this plugin enabled.

The adapter talks to the local Codex app server over stdio. It opens ephemeral threads with tool isolation, empty `baseInstructions`, and only the DSH system prompt in `developerInstructions`. When DSH supplies no instructions, both fields stay empty. Codex's default coding prompt, personal instructions and project AGENTS.md are excluded. DSH system updates enter the transcript as `developer` messages. These are application instructions, subject to platform rules. User content, including text labeled `[system]`, keeps its DSH role.

DSH owns tools, plugin execution, approvals and durable history. Consecutive turns on an unchanged thread send only new items to the app server. After a restart, edit or change of model or tools, the adapter restores the transcript using `thread/inject_items`. It preserves message roles, images, function calls and results with their original DSH IDs. Older clients without typed replay must be updated.

DSH chooses the compaction threshold, retained history, summary prompt and format. The adapter preserves tool declarations during summarization and rejects any tool call. It buffers the final text and rejects incomplete or failed summaries. A thread-local `model_auto_compact_token_limit` prevents a low personal Codex threshold from triggering early compaction. It does not increase model capacity. A Codex compaction notification interrupts the current request with a context error so DSH can recover. The plugin cannot disable service-side policies or fix earlier checkpoints.

DSH controls message retries. The adapter can repair a connection before any output or tool handoff. A generic 403 response affects only the current request. During recovery, the adapter guards against repeating successful operations with identical arguments and allows retrying failed tools. It cannot guarantee exactly-once execution when history is missing or arguments differ.

Optional settings live in `~/.dsh/dsh-gpt-yulia.local.json`. Copy the [example](dsh-gpt-yulia.local.example.json) and hot reload after changes. Use `DSH_GPT_CODEX_BIN` for an explicit executable and `DSH_GPT_LOCAL_FILE` for a different settings file. Network modes include `inherit` (default), `direct`, `custom`, `clash_shared` and `clash_isolated`. Isolated mode can fall back to a shared Clash port. See [the Chinese guide](README.md) for details.

The subscription panel reuses ACP's diagnostic card and collapsible sections. Codex plan identifiers `pro` and `prolite` display as ChatGPT Pro. A weekly-only response produces one full-width quota card. A five-hour card appears only when Codex reports that window. Missing limits remain unknown and a reported 0% remains visible.

Expand the proxy section to change modes, adjust the first response timeout, sync local nodes, test latency, drag nodes into priority order or switch the isolated node. Only the isolated sidecar can switch nodes automatically. Changes to the mode and priority save immediately. Custom addresses require explicit saving. Proxy credentials are masked in the panel and stored locally in the settings file. Set `autoRepair` to `false` to disable automatic connection repair. The default thread limit is 12 and `queueTimeoutMs` defaults to 0.

Set `proxy.isolated.allowSharedFallback` to `false` to require a verified isolated node. When the active node cannot be verified, the gateway refuses new requests. Shared fallback is enabled by default. Global mode follows the selected GLOBAL chain and rejects direct, blocked and unverified exits. Shared mode also supports a SOCKS5-only listener. With `proxy-providers`, update any local provider cache in Clash before syncing the isolated copy.

You can run diagnostics or repair while the status check is pending. After three seconds the panel offers the first enabled alternative on an isolated route, if available. Choosing it saves the new preference. The panel stops waiting for a status response after 25 seconds and lets you refresh again.

The initial account lookup has a six-second timeout. With both `autoRepair` and `proxy.isolated.autoFailover` enabled, an idle plugin can try one reachable alternative after a connection timeout or interruption. An explicit repair can also try a backup when automatic failover is enabled. These changes last for the current run and preserve the saved preference. After login the model catalog and quota load in parallel. A missing quota, rate limit or invalid login alone will never trigger a switch.

Switching nodes cancels stale account, model and quota lookups. Active turns and pending tools block changes. The first response timeout remains adjustable when automatic repair is off.

Automatic failover checks eligible backups in priority order, four at a time. If a batch has no reachable nodes it continues to the next batch. A rejected login clears the previous account's model list, quota and temporary threads. Sign in again with `codex login` and refresh the panel. When the workspace becomes ready during discovery, the adapter restarts model pagination from the first page.

The default `inherit` mode preserves the local Codex network settings. Other modes disable system proxy fallback for the plugin's child process. Gateway modes restrict `NO_PROXY` to loopback addresses. If Codex would overwrite the route using proxy settings in `$CODEX_HOME/.env`, the plugin creates a private temporary subdirectory under the original Codex home. It links the login, lock, configuration and instruction files and leaves the original `.env` alone. Other variables from that file must be supplied through the DSH environment. If file symlinks are unavailable or login uses only a keyring, choose `inherit` to avoid this conflict. Normal shutdown removes the temporary directory. Never share residual `dsh-gpt-yulia-*` directories after a forced exit.

Open **Settings → ChatGPT subscription → Context window** (上下文窗口) to select a preset or enter a custom token count. `512000`, `512,000` and `512K` all mean 512,000 tokens. Save and apply after the current generation and tool calls finish. The DSH meter updates on the next message. Restore automatic mode at any time between turns.

Automatic mode uses the current Codex process's model cache for the first request, then prioritizes its reported window. DSH receives the full effective window or a 128,000-token estimate if neither source is available. The panel filters presets against DSH's active compaction policy and warns about conflicting custom values. The DSH 0.4.0-rc.1 default checkpoint policy reserves 32,768 tokens and accepts a 64K window. Custom policies can require extra space for the summary and retained messages.

The adapter uses the DSH token meter when available and rejects oversized input without truncation. A requested `maxTokens` reserves space in the input budget. The tested Codex protocol provides no hard per-turn output limit or `temperature` control.

Manual mode sets `contextWindowMode` to `"manual"` and stores the desired usable `contextWindow` in the plugin settings. The adapter accounts for each model's effective percentage when setting `model_context_window` on its temporary threads. It caps the result at the model's known or observed capacity. Larger histories may increase latency and quota use. A standalone legacy `contextWindow` remains a ceiling on the automatic DSH value. Resetting to automatic removes both keys. The plugin leaves the global Codex configuration unchanged.

The panel follows the selected GPT model before the first message. Changes apply to newly prepared requests. A prepared request and its tool results keep the original window. On replay the adapter preserves the order of text and images within each message. After a window change it rebuilds threads from DSH history as needed and ignores incompatible estimates or measurements above the current model maximum.

The [local benchmark guide](tools/perf/README.md) covers offline screenshots, interleaved comparisons and CSV output.

Run `npm test` offline. Use `npm run test:dsh:offline` with an installed DSH runtime and mock Codex. For custom paths set `DSH_LIB` to the unpacked `@deepseek-ai` directory or `DSH_ASAR` to the desktop archive. The archive loader uses Node's module hooks and was tested with Node 24.15.0 on Windows.

Use `npm run test:codex:local` to inspect requests from a real Codex process with a temporary home, dummy account and a loopback test service. Run `npm run test:soak:offline` for simulated tool rounds and `npm run test:mihomo:local` to exercise the installed core with local fixtures. Optional live scripts consume ChatGPT quota. Use `npm run test:real` for the adapter, `npm run test:roles` for live instruction updates and tool-result recovery, `npm run test:dsh` for an isolated DSH runtime, `npm run test:summary` for compaction, `npm run test:long` for 262 KB of history, and `npm run test:soak` for concurrent tool rounds.

Derived from [dsh-acp-yulia](https://github.com/jiangxian349/dsh-acp-yulia/tree/3e345483a6c204970bd6851df9aa3cc79adf97b5) and [dsh-antigravity-acp](https://github.com/angusggsimid/dsh-antigravity-acp). [MIT license](LICENSE).
