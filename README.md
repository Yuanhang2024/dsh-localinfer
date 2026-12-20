# dsh-localinfer · LocalInfer

[简体中文](README.zh-CN.md) · [Install](#quickstart) · [Enable or disable](#enable-or-disable-localinfer) · [Recipe Market](https://github.com/Yuanhang2024/dsh-localinfer-recipes) · [Submit a recipe](https://github.com/Yuanhang2024/dsh-localinfer-recipes/blob/main/CONTRIBUTING.md#english)

LocalInfer is a native DSH plugin for managing inference models and deployments. It can host Radiance, Avalon, Ninfer, llama.cpp, Basalt, SGLang, vLLM, and single-node TensorFold locally. A separate deployment controller manages images, models, and cluster endpoints for two-node TensorFold deployments. The LocalInfer panel is available in English and Simplified Chinese.

## Screenshots

These screenshots show an earlier version in DSH. Device identifiers, resource readings and personal settings have been cropped or masked. Select an image to enlarge it. The current interface may differ.

| Model library and memory budget | Engine parameters and context |
| :---: | :---: |
| [![Dark model library with a resource budget, backend filters and search](docs/screenshots/library.png)](docs/screenshots/library.png) | [![Searchable engine settings for context size, KV and RoPE](docs/screenshots/parameters.png)](docs/screenshots/parameters.png) |
| **Local model import** | **Two-node deployment and links** |
| [![Light import form for SGLang runtime, devices and launch options](docs/screenshots/import.png)](docs/screenshots/import.png) | [![Two-node topology with resource and link speed fields](docs/screenshots/topology.png)](docs/screenshots/topology.png) |

## Enable or disable LocalInfer

1. **Whole pack:** in the DSH sidebar, open **Plugins → Installed**. Use the switch on the LocalInfer card or at the top of its details. You don't need to uninstall it.
2. **Individual components:** leave the pack on, open **LocalInfer · Local inference** and scroll to **Components**. If switches are missing, check that you're in **Plugins**, not the marketplace, and that the pack is on. Version 0.7.x has only the core and two skills, not Recipes.
3. **GUI only:** keep Local inference on and turn off both skills. Recipes require neither a skill nor an online model. If just the core is off, enabled skills can still give manual guidance but their tools are unavailable.

If DSH reports a page sync failure, select **Retry this page**. Check the status in **Plugins** before toggling again: the host may already have applied the change.

> Turning off the pack or Local inference stops locally managed models started by the plugin and triggers each deployment's [exit policy](#releasing-gpu-memory-on-exit). Closing the panel does not disable the plugin. To stop just one model, use the model library.

| Component | Purpose |
| --- | --- |
| LocalInfer · Local inference | The model library, engines, nodes and runtime management work independently of either skill. |
| Recipes and market `localinfer-recipes` | Select a recipe and preset by weight in the **Model library**, then preview a new instance. Use **Engine management → Bundled recipes** for build drafts or save a new preset for a compatible deployment. |
| Deployment skill `localinfer-deploy` | Ask AI to hand off a local deployment. `localinfer_handoff` lists registered runtimes or proposes a local model import. |
| Maintenance skill `localinfer-maintain` | `localinfer_review` lists model IDs and statuses, distinguishes saved from loaded public tuning fields and can suggest a delta for supported local, non-RPC models. |

Check the reference, target and changes in **Model library → AI handoff**. Dismiss or fill the regular editor, then register, save or create a preset yourself. Pending proposals are in memory, shared within this profile for up to 15 minutes. Catalog revision changes, disabling the corresponding component or reloading the core invalidate them. No automatic starts, stops, deletes or replacement of unsaved drafts.

Use only with a model you trust to see the inputs, including any local path you provide. Never supply keys or shell commands. Summaries omit paths, environment values, raw logs and free text. Only allowlisted numeric, boolean and enumerated options can be proposed. Use the full editor for remaining parameters and multi-node configurations.

### Deploy from existing weights

Existing configurations stay under **Model library → My models**. A model groups weights, a weight represents files, a recipe describes a backend and matching rules, and a preset supplies tuning values. The instance is still the object you pin, configure and run. There is no mandatory conversion.

1. Start from **Recipes** on a model card, scan a directory in settings, or choose **View matching recipes** on a completed download. In **Weights**, select a model, weights, recipe and preset. Verify the source instance and path when several instances share a file. Select a verified runtime for that backend if importing for the first time.
2. Choose **Preview deployment**. Review the file, port, settings and memory estimate. **Create and edit only** opens the full editor. When eligible, use **Create and start** instead. Plans expire after five minutes, are single-use, and do not reserve ports or memory. Changes to inputs invalidate the review. Startup rechecks resources. A shortage or failed queue admission leaves the saved instance in place without stopping other models.
3. For missing files, choose a **Recipe market** entry with an exact repository, revision and filename, such as Qwen2.5 0.5B Instruct Q4_K_M. Previewing the Hugging Face manifest goes online. Confirm the size and destination before downloading. Completion never starts a model. Generic templates do not specify download targets.

Quick deployment supports **llama.cpp / GGUF** and **Basalt** on local loopback. Fresh GGUF imports start with CPU settings; existing instances retain their device settings. Recipes cannot silently enable GPU offload. Basalt requires NVIDIA CUDA to run. Register or verify a missing runtime in Engine management first. Use the existing controls for SSH, RPC, external endpoints, protected multi-node recipes and other engines. A match is not a hardware certification.

**Reuse:** Linking or separating weights changes display groups, not files, paths or launch permissions. A separate instance references the original files. New downloads compare file digests and sizes against completed snapshots in the same managed storage root. Local reuse tries a copy-on-write clone or makes an independent verified copy, which may still require full disk space. Transfer estimates exclude manifests and protocol overhead. Changed reuse inputs require a new preview rather than silently downloading more.

**Hugging Face cache:** After scanning a local Hub cache, a single-file snapshot pointing to a SHA-256-named blob in the same repository can suggest a digest-pinned recipe. Deployment preview hashes the actual file. A cache path is not a download receipt and a matching name is not proof. Generic recipes remain available for ordinary files, sharded weights and other layouts.

### Large libraries and verification

Studio first shows instances and counts. It fetches file, weight, market and installed-recipe details when needed. Unchanged matches can be reused. Retry a failed read in its own section. Long lists show a page at a time; search and filters apply to the entire list. Full parameter controls, pins and presets remain available.

When deployment preview needs a SHA-256 check, a background worker reads the local file in chunks. Follow progress, pause, resume within 30 minutes or cancel. Resuming verifies file identity again. The checkpoint is in memory for this preview only. Leaving the page, reloading, disabling the component or a prolonged loss of connectivity requires a new preview. Studio allows one background preview at a time, up to six hours including pauses. The five-minute confirmation window starts only once the review is ready.

Manual trials on one instance with different active named presets can be compared within the latest group of similar requests. The prompt, token limit, request mode, input and output token counts, and finish reason must match. Studio shows median latency and other metrics for up to five recent measurements per preset. It suggests a retest only with sufficiently consistent samples. The comparison sends no extra requests, switches no presets, stores no additional prompts or responses and clears on reload. It does not measure response quality.

### Sources, updates and sharing

The market client is included in RC2. Do not install the directory ZIP as a plugin. Open **Model library → Recipe market → Manage sources** and add this GitHub Raw URL:

```text
https://raw.githubusercontent.com/Yuanhang2024/dsh-localinfer-recipes/main/index.json
```

- Browsing uses the local cache. The three bundled v2 recipes cover generic GGUF, generic Basalt and a pinned Qwen example. For offline import, paste the entire [catalog](https://github.com/Yuanhang2024/dsh-localinfer-recipes/releases/download/v1.0.0/index.json), not a single recipe. No credentials, queries or redirects. Matching does not upload inventory. GitHub is contacted for the catalog only on explicit add or refresh. Failed refreshes preserve the cache.
- Review the source yourself. Reusing an offline label replaces its whole catalog after confirmation. Different origins never cross-update. Recorded downgrades and changes under the same version are rejected. Catalogs cannot supply commands or environment variables. Source labels and version checks are not signatures or author verification.
- Use **Installed** to preview compatible updates from the same source, recipe and preset. Compare old defaults, local changes and new settings. Unsafe migrations require manual review. A confirmed upgrade creates a separate instance. It preserves the original instance, presets and files. Opening the previous instance does not switch running services, redirect API traffic or restore deleted files.
- Under **Weights → Existing instances → Export recipe**, select saved settings or a named preset. Review the resulting draft before sharing. Only allowed numerical settings are projected, not original names, paths, keys, GPU IDs or commands. For a contribution, extract one object from `recipes`, assign a public ID and version, and submit it for directory review. The plugin does not publish.
- With Studio and Recipes enabled on a tool-capable host, `localinfer_recipes` lists cached entries or exports a draft. It cannot download, run or change sources. Disabling Recipes leaves weight management, existing instances and manual editing available.

### Upstream projects (0.9.0-rc.3 candidate)

Open **Model library → Recipe market → Upstream projects** to browse projects by MiaAI-Lab and JRB AI offline. Check pinned commits, hardware, licenses and notices. **Listing is not a submission or endorsement by the original author, nor proof of inference.** These records are separate from deployable v2 recipes. Do not paste v3 into v2 offline import. Details load on demand. The `curated` action of `localinfer_recipes` reads up to 32 local summaries without contacting the network.

- The two-node Mia DeepSeek V4.1 Flash 1214 entry links to an existing deployment only if the project, version, TensorFold and EXL3 revisions and TP2 topology match an installed template and registered deployment. Single-node projects (including JRB Ripple-65B) are references only. Directory data cannot change settings, queue jobs or launch models.
- Explicit refresh reads only the market's fixed public `index-v3.json`, not the authors' code. An unpublished, unreachable or rejected update leaves the local view available. Cache warnings disable refresh and template navigation. A withdrawal hides the entry on the next successful update; it does not delete existing models, deployments or settings.
- For corrections, withdrawals or ownership claims use [market Issues](https://github.com/Yuanhang2024/dsh-localinfer-recipes/issues) with an entry ID and public evidence only. Claims require maintainer review.

### Bundled build and tuning templates

The package includes public templates, not the developer’s personal presets, model inventory, node addresses or run history. Templates work offline without a separate install or AI. Disabling Recipes leaves drafts, jobs, presets and deployments intact. Manual builds, launches and exit protection remain with Studio.

- **Source builds:** choose **Fill build draft**. llama.cpp and Basalt include a commit and archive SHA-256 for optional source fetching. Ninfer, Radiance, Avalon, SGLang and vLLM use local checkouts. Python builds also need a local wheelhouse. Replacing a draft requires confirmation. Review the generated plan, then start it separately.
- **Multi-node tuning:** the Mia DeepSeek V4.1 Flash 1214 v1.5.1 template needs an existing two-node TensorFold plan with matching recipe, engine and checkpoint revisions. Open **Launch configuration → Save tuning as a new preset → Bundled recipe** and review changes before applying them to the copy. This sets a 32K window and shared pool, four slots, a 4096-token output limit, turns off vision and session persistence, and clears per-lane limits. Other settings remain editable. Save under a new name. An unmatched deployment remains manageable through the original interface.

Templates do not include weights, images, controllers or toolchains. They do not automatically fetch, upgrade or synchronize engines or bypass launch checks.

## Quickstart

> **Main branch: 0.9.0-rc.3** includes Upstream projects. With Node.js 24 and npm, run `npm run --silent pack:release -- .` from the repository root. Check the reported filename and SHA-256, then enter the absolute path of the generated `.tgz` under **Plugins → Add plugin**. Don't install the source or market ZIP. [RC2](https://github.com/Yuanhang2024/dsh-localinfer/releases/tag/v0.9.0-rc.2) includes the v2 market but not Upstream projects. Stable 0.7.1 does not include Recipes.

Before upgrading, manually stop any older instances you want to shut down. The new version does not take ownership of services already running.

### Install the pre-release with bundled recipes

Download the [RC2 plugin archive](https://github.com/Yuanhang2024/dsh-localinfer/releases/download/v0.9.0-rc.2/dsh-localinfer-0.9.0-rc.2.tgz), verify it against [SHA256SUMS](https://github.com/Yuanhang2024/dsh-localinfer/releases/download/v0.9.0-rc.2/SHA256SUMS) and enter its absolute path under **Plugins → Add plugin**. Alternatively, fully quit Desktop and use the Desktop CLI:

```sh
dsh plugin --profile desktop add "/absolute/path/dsh-localinfer-0.9.0-rc.2.tgz"
```

### Install the stable GitHub release (without bundled recipes)

For **DSH Desktop**, open the app once to create its profile. Enable the Desktop command through **Manage dsh Command…** if needed, fully quit Desktop, and use that installation's `dsh` in a new terminal. [Desktop CLI guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md#bundled-command-runtime)

```sh
dsh plugin --profile desktop add https://github.com/Yuanhang2024/dsh-localinfer/releases/download/v0.7.1/dsh-localinfer-0.7.1.tgz
```

For **DSH Web**, use the npm CLI with your Web profile and make sure `pnpm` is on `PATH`.

```sh
dsh plugin --profile web add https://github.com/Yuanhang2024/dsh-localinfer/releases/download/v0.7.1/dsh-localinfer-0.7.1.tgz
```

Reopen the profile and select **LocalInfer**. The panel follows the DSH interface language. Chinese locales display Simplified Chinese. Other locales display English.

### Install a downloaded tarball

Linux, macOS, and Windows use the same plugin archive. Download the `.tgz` and `SHA256SUMS` from the [GitHub release](https://github.com/Yuanhang2024/dsh-localinfer/releases/tag/v0.7.1), not a source archive. If the direct link times out, use the GitHub CLI to fetch both files through the API. Verify the SHA-256 checksum before installing.

```sh
gh release download v0.7.1 --repo Yuanhang2024/dsh-localinfer --pattern dsh-localinfer-0.7.1.tgz --pattern SHA256SUMS
```

If the Desktop command launcher is unavailable, open **Plugins → Add plugin** and enter the archive's absolute path as the source. With a working `dsh` command, you can install the downloaded archive from the terminal.

```sh
dsh plugin --profile desktop add "/absolute/path/dsh-localinfer-0.7.1.tgz"
```

To package the current source, run `npm run --silent pack:release -- .` in the LocalInfer checkout. It prints the archive name and SHA-256 digest.

### First use

Open the LocalInfer panel in that profile. To connect an existing OpenAI-compatible service, enter its address and API key if required, then choose a model ID from the discovered models. This setup requires DSH and a reachable service endpoint.

To download weights, open the model library and paste a Hugging Face or ModelScope repository or file URL into the link download form. The preview pins the repository revision and lists files and total size. Review it before starting the download. Downloads use IPv4 and IPv6 by default. You can restrict metadata, file transfers and redirects to public IPv4 or native public IPv6. You can pause and resume downloads, then import recognized models from a completed task.

Before your first weight download, runtime installation, or runtime build, set an absolute local path as the managed directory. Saving settings or previewing a plan records the path. LocalInfer creates directories as needed when a task starts. Weights go in `weights/`. Archives and build output go in `runtimes/`.

To reuse an existing installation, expand **Discover local apps** in Settings. LocalInfer automatically looks for LM Studio and Unsloth model directories and standalone `llama-server` candidates. It checks the executable format and architecture during discovery and probes the command-line interface when you import a runtime. The runtime import form also searches `PATH`, Homebrew, and WinGet. macOS supports single-architecture and universal Mach-O binaries that include the host architecture. Windows recognizes PE executables and looks for entry points in common Release and Python `Scripts` directories.

If the runtime keeps its shared libraries in separate directories, add those directories during registration. They take precedence for CLI probes and model processes through `LD_LIBRARY_PATH` on Linux, `DYLD_LIBRARY_PATH` on macOS, and the child process's `PATH` on Windows.

The first manual import in an empty workspace defaults to llama.cpp. If the selected backend has no ready runtime, you can install or build one from the import form. After registration, resume the import to return to the form with your entries intact.

If a backend has one ready runtime and no usable global default path, LocalInfer binds the new model to that runtime. If there are several candidates, select one during import. Leave the port blank to have LocalInfer request an available port from the OS and save it at registration. For a fixed port, enter a value from 1024 to 65535.

GGUF imports for llama.cpp or Avalon default to a CPU-first configuration. LocalInfer uses the runtime's supported options to disable GPU offloading and sets context to the smaller of 4096 tokens and the model's native limit. Choose the engine defaults to use the runtime's device and context settings. Explicit launch arguments take precedence. You can also add model directories in Settings and preview a scan or register models in bulk. Bulk registration requests an available port for each new model before saving the configurations together. It generates initial GGUF settings from the runtime's available options. When importing numbered GGUF shards directly, LocalInfer verifies the complete set in the directory and registers the first shard's path.

New installations store data in the `localinfer` subdirectory of the active DSH profile and assign a gateway port automatically. The gateway listens on `::1` when available and uses `127.0.0.1` when the host cannot bind IPv6 loopback. Each SSH node has its own address family. Weight transfers and engine packages keep their own network policies. When upgrading, you can point `dataDir` to an existing directory in the profile's Cordis patch. Use the same patch to enable the optional deployment controller.

```yaml
- id: localinfer-studio
  config:
    dataDir: /absolute/path/to/localinfer-data
    deploymentRoot: /absolute/path/to/deployment-checkout
```

`dataDir` is optional. `deploymentRoot` must contain the deployment controller and its manifest. Use `runtimeImportsPath` to load an existing local runtime import manifest. Users manage subagent model permissions by default. An administrator can set `allowLoadedSubagents: true` to register loaded routes automatically.

## Development and verification

Run `npm test` for the core tests, `npm run check:package` to check the release package contents, and `npm run test:install` to verify a packaged installation and first inference. The contributing guide covers separate checks for DSH host integration and the external deployment controller. [Contributing guide](CONTRIBUTING.md) · [Source provenance](PROVENANCE.md)

## Device assignment, instances and custom deployments

- Select **Local GPU → Manual binding** in a local model's parameters or during import. Supported CUDA engines receive an ordered list of full NVIDIA GPU UUIDs. The list defines the visible device set, not proof of actual allocation. Configure tensor splits or parallelism separately. Existing raw device options are not silently replaced. Change conflicting CPU-only settings or visibility masks explicitly. Missing or ambiguous devices block a bound launch rather than silently moving it. Automatic planning respects the selected set and declines layouts it cannot price safely.
- Choose **⋯ → Duplicate as independent instance** to share registered weights without inheriting a process, listener, pins or launch presets. Check the generated ID, port, runtime and settings before creating the independent configuration. Creating does not start a model. Concurrent instances require multi-model mode, available capacity and distinct ports. Take care when deleting shared files. A source with credentials, extra arguments or writable shared paths can be refused; register a fresh profile instead.
- Choose **Multi-node deployments → New deployment** or **⋯ → Create multi-node deployment** on a local llama.cpp model. Select registered GGUF weights, an RPC-capable runtime and registered workers. The local coordinator reads weights; the workers do not need their own full copy. Specify ratios only in the runtime's device order. A configuration check is not a reservation or a live start. Start and verify workers separately on a trusted network. Never expose RPC ports to the public internet.
- For controller-owned plans, **Weights and nodes** shows reported bindings and verification status. Open the launch editor to save a new named variant without changing the original draft. Tuning JSON only transfers supported fields to a compatible recipe. A variant shares its execution target and does not change the controller's checkpoint, image, ranks or TP layout.

Use **Nodes and cluster** to probe a registered SSH worker. Stable UUID binding requires an updated Agent explicitly advertising this capability. Updating the local plugin never updates remote files. Install the complete matching library and manifest on the worker. Each RPC endpoint represents one worker device. A changed worker identity requires an explicit rebind or new plan; external RPC endpoints have no managed liveness guarantee. New managed RPC copies must be started explicitly.

The RPC JSON transfer accepts a restricted set of tuning fields and split ratios from the same verifiable model catalog revision. Import requires confirmation and resets the port, workers, GPU selection and offload approval. Device suggestions require fresh dedicated GPU readings. Applying a suggestion edits the draft only and does not guarantee that weights or KV will fit.

## Releasing GPU memory on exit

- LocalInfer stops local models it starts. Linux and macOS use a private process group per engine; a guard requests shutdown and reaps remaining group members if the Host crashes. Windows supports orderly direct-child shutdown, not guaranteed crash cleanup. Closing the panel or refreshing the page does not stop the plugin.
- Under **Multi-node deployments**, supported Linux recipes have a **Stop when DSH or the plugin stops** switch. It defaults to on and is saved per recipe. Turn it off to keep serving and using GPU memory until a manual stop. Changes do not immediately stop anything. They apply to matching instances started by this plugin session and future launches. Reconnecting does not adopt a previously retained instance. Disabling or reloading the plugin also triggers the policy.
- External endpoints, reused services and independent RPC workers are excluded. SSH cleanup requires a matching Agent confirming a fresh launch. Updating this plugin does not update remote files. Check each host if the guard itself was killed, workers changed process groups, connectivity failed or the generation could not be verified.

## Deployment controller

The deployment page lists models from the effective plan returned by the server. The plan and the controller's active selections determine the current repository, revision, quantization, engine version, image, ports, and context. Expand plan details to see the source and last update time.

**Multi-node deployments** groups models by their participating machines. Distributed models and their pins appear here. Open a model by name to view its topology, parameters, tests and logs. Hardware discovery reports the CPU, architecture and detected accelerators per machine. Shared memory is counted once. Dedicated memory is listed separately. Unconfirmed memory sharing remains unknown.

**Multi-node deployments → Network topology** works without an external controller. Register SSH or API connections under **Nodes and cluster**. Add compute nodes, hardware names, switches and links in the editor. Select the two machines for a direct link, or add each switch segment separately. Each cable has its own medium, protocol and speed. The diagram distinguishes DAC, fiber, Ethernet, InfiniBand, Thunderbolt, USB, Wi-Fi, management and RPC links.

Assign two or more machines to group an external service. Clear the selection to move it back to the single-node library. Editing the diagram leaves remote processes and weights in place. Managed placement follows the controller or llama.cpp RPC settings. A trusted controller can declare `rankCount` and ordered `nodeIds` in the plan or dry run. Multiple ranks may reside on a single node. The controller owns hardware requirements and must report every rank and its command for coordinated lifecycle operations.

Use the pin, play and stop icons to prioritize and control a deployment. Confirming deletion of a stopped deployment moves its registration and launch settings to **Deleted deployments**. The weights and runtimes stay on the nodes. After restoring a deployment, pin it again if desired. Standalone llama.cpp RPC profiles use the model file manager with its own removal confirmation.

Open **Launch configuration** on an editable deployment card to change grouped recipe settings and additional CLI arguments. The preview includes the complete launch command and each rank's command. Applying a configuration uses its saved, reviewed revision. The **Context limits per lane** setting applies to every model through the LocalInfer gateway. It budgets input and generated tokens together and uses the engine's tokenizer where available. Text endpoints without a tokenizer use a conservative estimate. The engine's launch settings determine its physical KV pool.

- **Current endpoint probe** shows the time, source, online status, and model identity from the latest check. Use this probe to check whether an endpoint is currently running.
- **Runtime and production binding** shows installation, selection, production binding, and full-model acceptance for the version in use. Select an installed candidate explicitly to make it the default.
- **File readiness** shows current file presence and integrity checks alongside dated SHA-256 verification records.
- **Independent benchmarks** record the version, context, concurrency, and evidence source separately from production endpoint status.
- **History** preserves older engines, retired models, and prior acceptance results. The controller provides the available actions and their blocking reasons.

## Models and runtimes

Pinned and regular models have distinct headings and counts. Filters show each matching model once. Select a card’s name for parameters, Logs for the output, or the ellipsis for files, previews and preset controls.

“Not loaded” is a process state, not a missing file. A scanned local model may be outside the active plan. You can preview it without enabling it, or explicitly choose **Enable and start**. This enables only that configuration and starts the selected launch mode. Enabling persists even if launch subsequently fails. This shortcut does not enable remote, RPC or multi-node targets.

Manage scan directories under Settings and engine visibility, installation and removal under Engine management. In **Discover local apps**, choose **Add directory and preview** to review models from the scan directory draft. Use **Save directories** to keep the paths, preview all pages of the current scan, then explicitly **Scan and register** to add complete models. LocalInfer reads the weights at their existing paths. Discovery includes LM Studio's configured downloads folder, Unsloth's Studio models and managed cache, and the shared Hugging Face Hub cache when an Unsloth installation is found. You can also add custom directories manually. Scans use file containers, shards, directories, and model metadata to identify candidate backends. When removing an engine package, you can keep the weights or review eligible model files linked to the engine and remove them with it. [GPT4All default directories](https://github.com/nomic-ai/gpt4all/wiki/Frequently-Asked-Questions#where-are-the-default-directories-for-models-and-settings)

Model import and editing show candidate backends and registered runtimes based on detected file formats. Paste an earlier launch command or argv JSON, or read a saved run record. Review the detected engine, weights, draft model, and options before applying them to the current configuration and saving it.

Open LocalInfer from the existing DSH sidebar. All five sections share a resource header, a tasks button and a read-only refresh. The Model library is a collection: select a name to open that model’s controls, budget, parameters, launch script, test run, logs and files where supported. Back restores filters and position. Choosing a model does not launch it. Large parameter groups mount on demand; search for a flag or show only edited fields. Scrolling back pauses log following. Copy filtered matches or the full log separately.

Pinned models stay above the model list in pin order. The **All** and backend tabs show and count only unpinned models. Search, node and status filters apply to both sections. Choose **Show backends** to customize the tabs on this device. This does not remove models from **All** or change global visibility in Engine management.

The parameter editor initially expands only frequent controls. Search by name, hint or CLI spelling to open matching groups. Expand all, collapse all or return to common controls without modifying the draft. Numbers support exact entry and sliders. Edit environment variables, argument tokens and reasoning levels in rows or use the optional JSON editor. Local controls combine the backend catalog, validated runtime options and previously saved extensions. Unreported flags are marked. Authentication and other managed settings remain protected. SSH and deployment editors respect the agent or controller’s supported fields. Edits belong to the manual draft, not the currently running process or a named preset.

Manage deployments, nodes, RPC workers, network topology and removed deployments under Multi-node deployments. Engine management owns registered runtimes, installation, source builds, tasks and outputs. Hardware & resources controls the header’s host selection. Settings owns runtime policy, directories, recommendations and the external API. Copy and acknowledge any one-time key before navigating away.

**A task receipt is not a readiness check.** Start, stop, conversion and node probes return a receipt first. Follow the stage, elapsed time and outcome in Model activity. Cancel a preflight while cancellation is offered. Once execution has committed, LocalInfer does not interrupt it unsafely. Conversions have an explicit stop action. Conflicting operations on the same model or machine are refused rather than replayed later. Switching to single-model mode requires confirmation if other resident models would be stopped or disconnected.

The Studio separates catalog data from live state and receives event hints with polling as a fallback. Closing the panel stops its event stream and hardware sampling. Multi-node views can show the last verified snapshot while refreshing; stale or unverified actions are disabled. Read-only checks on supported presets show per-rank memory shortfalls. A passing check expires after 30 seconds or submission. It never launches anything or replaces server-side checks at start.

Open **Launch script** in a model’s details to edit the command. Parse the command to update the form values. Save a preset to keep both the command and form values, and restore a preset to reapply both. LocalInfer fills authentication placeholders at runtime.

**Start from a card.** Choose a launch mode on the current model, pinned, catalog, SSH, RPC or multi-node card. Press **Start** or **Connect** to act. Choosing, previewing or starring never starts a model. The bookmark-plus button saves a named preset. The star sets or clears the default for that model. Choose **Manual · Current settings** to use the editor or launch script. Managed and named launches keep unsaved drafts separate.

Cards for the same model share one selection. An explicit pick in the current workspace wins; on reopening, the pinned default takes precedence over the last selection, then automatic planning. Preferences store only the mode and versioned reference in the plugin data directory, not commands, parameters, addresses or credentials. Re-select a changed or deleted preset. Defaults do not start anything on boot. Stop a running model before starting in Auto. Named restarts require a supported controller, explicit confirmation and no active requests.

**Auto · Managed.** Preview the plan without loading weights. Start checks resources again. Inspired by Unsloth Studio’s joint context, concurrency and device budgeting, supported backends estimate weight, KV, scratch and draft costs. Unified memory counts only once. Separate machines are not pooled. Cluster planning uses controller-native fitting or verified recipe capacities subject to the weakest rank and existing guards. Estimates are not load tests. If a safe plan cannot be verified, inspect the warning or choose Manual. External services only reconnect; their processes and hardware settings remain under server control.

Multi-node presets belong to one deployment. Launching rechecks the recipe, process ownership and each rank's command. Stop the deployment manually first if its controller requires that. A preset’s output limit caps each generation, not the prompt length. For dynamic sharing, leave per-lane context limits empty rather than setting them to the output limit. Requests made directly to the upstream engine bypass this LocalInfer policy.

Qwen4 SC117 offers BF16 and Q8_0 Engram tables for GGUF and built-in BF16, Q8_0, and IQ4_NL table configurations for Basalt. Select an Engram table after choosing the model, or enter the absolute path to a compatible local GGUF table. Basalt creates a separate cached model package the first time it uses an external table.

The management view on model and runtime cards lists paths, sizes, and which files can be removed. Review files and their associated configurations before removing them. If deleting the main weights or a required shard, you can archive or permanently delete the affected configurations. The model library supports removing archived configuration records individually or in bulk. A Basalt cache built for an external table appears on its model card. Managed runtime packages carry a local registration marker. If you remove one, its runtime registration shows it as unavailable.

- **Ninfer** supports `.ninfer` files, KVMem/ActKV, speculative decoding, and compatible GB10 ports. It manages dense and MoE runtimes separately.
- **llama.cpp** supports GGUF and shards, MTP/DFlash/N-gram, custom runtimes, and RPC workers. Managed RPC accepts a device ID reported by the installed worker.
- **Avalon** uses the official dedicated llama.cpp fork server and a separate runtime. LocalInfer checks model and hardware compatibility independently.
- **Radiance** uses StillDeadcode's official project and its plugin directory. Its documented paths cover AMD HIP and listed CPU configurations. Native NVIDIA GB10 support requires separate verification.
- **SGLang and vLLM** each use a private Python environment, a fixed official serving module, and a complete local model directory.
- **TensorFold** single-node configurations use a verified native runtime and a complete local MLX or EXL3 directory. DFlash2 can use a local draft directory. Existing two-node deployments use verified endpoints from the deployment controller.

The model library groups models by their actual backend. The file library distinguishes missing shards, auxiliary files, draft models, and vision projectors. LocalInfer checks `/v1/models` and the chosen model ID before importing an existing service. The external service keeps running after you disconnect. Unsaved edits survive view changes and polling. Loaded processes keep using the configuration captured at load time.

When editing a saved service address, changing its scheme, host, or port requires re-entering or explicitly clearing the API key. Editing just the path on the same origin keeps the original key. Changing an SSH node's connection identity also requires you to re-enter or clear the existing key. Active connections keep the address and key they loaded with until you reconnect.

By default, LocalInfer derives a dedicated engine credential for each managed local model. DSH and API clients use a separate gateway key. llama.cpp and Avalon runtimes that pass CLI verification for `--api-key-file` can read the engine key through an inherited read-only descriptor. Linux uses `/proc/self/fd`. macOS and other systems with the interface can use `/dev/fd`. LocalInfer unlinks the key file before launching the process.

If descriptors are unavailable, the runtime reads its credential from a private temporary file for that launch. On Windows, LocalInfer sets directory access controls before writing the file. Cleanup runs when the engine passes an authenticated readiness check, fails to start, or exits. Launch previews show an authentication placeholder.

Archive missing or retired local configurations to keep their original IDs, paths, reasons, and receipts. Archiving preserves weights, runtimes, and past sessions. For a missing configuration, LocalInfer requires confirmation of why it is missing before reporting authorization to delete. Newly installed runtimes start as candidates. LocalInfer keeps old IDs, pinned paths, and verified builds.

## Remote directories over SSH

Add a node using a hostname, SSH alias or IP address. New SSH connections default to automatic address selection and can be restricted to IPv4 or IPv6. Existing hostname entries retain IPv6. Changing the address family requires a fresh scan and registration. Older remote agents may require an update for IPv4 loopback. After probing, enter remote model and runtime directories as separate lists with one absolute path per line. Save the lists on the node, then scan and preview them. Select a compatible model and runtime on the same node to register them. Filter the model library by node. Remote cards support pinning, loading, stopping, and viewing registered paths. The icon next to the title identifies the node. Register the same pair again to set a new context window for the next load. GGUF models that require a separate Engram table prompt for its path.

An SSH model's launch script is generated by the remote agent from the node's directories, runtime CLI, and form values. Edit and parse tuning options back into the form, or save and restore presets. Paths, listen addresses, and authentication placeholders come from the registered binding. The agent reports whether it supports script previews during probing. After updating an older agent, probe it again to enable the preview.

You can also launch a service over SSH from a terminal. This example uses a llama.cpp build that supports `--api-key-file`. The executable, weights, and key file are on `fd42:10::20`.

```sh
ssh -6 -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes \
  -L '[::1]:29100:[::1]:19100' -- operator@fd42:10::20 \
  'exec /opt/llama/bin/llama-server --model /srv/models/model.gguf --alias remote-model --host ::1 --port 19100 --ctx-size 4096 --parallel 1 --offline --api-key-file /srv/private/inference.key'
```

Keep the SSH session open and connect to `http://[::1]:29100/v1` locally. Use the existing-service option to register a service launched this way.

The agent scans file metadata and checks the model files and runtime serving capabilities before launch. For a sharded GGUF, it uses the first shard's naming pattern to verify the set and reports missing shard numbers and expected file names. Before launching with a saved context setting, it checks the current model's limit and reports which setting to lower if it exceeds that limit. Remote hosting supports llama.cpp, Avalon, Ninfer, and native TensorFold. Remote process ownership checks require Linux `/proc`. The model listens on the remote loopback address `::1` or `127.0.0.1`. An SSH tunnel forwards inference requests. Start, test, or stop the model from its card. Loaded models are available in the DSH model picker.

The model's run log shows agent-verified process state, PID, and the last 80 lines of remote engine output, including output from failed launches. When a readiness check fails during startup, LocalInfer asks the agent to verify the process. If the engine exited, LocalInfer reports the reason, ends loading, and closes the tunnel. LocalInfer also checks loaded remote processes periodically. When the agent confirms an exit, LocalInfer removes the model from the available list and closes the local tunnel.

If the agent reports that the remote `[::1]` port is unavailable, open the model's deployment settings and save an available remote service port from 1024 to 65535. Changes saved while a model is running take effect on its next load. If the model is published, update the published model selection after reloading to approve the new inference target.

For a new node, copy the plugin's `lib/` directory and its package manifest into the same directory on the remote host. Point the agent path at `lib/cluster-agent.mjs` and select a managed state directory writable by the remote account. If Node.js is outside `PATH` on the node, enter its absolute path in the node settings. [Runtime files](lib/) · [Package manifest](package.json) · [Agent entry point](lib/cluster-agent.mjs)

SSH uses the node's host alias and key configuration and verifies the registered host key. Windows uses system OpenSSH `-W` forwarding and limits local listening to loopback. Its readiness probes include SSH connection time and run within the model's startup timeout. Linux and macOS use an OpenSSH control connection. Model cards report host key, public-key authentication, and forwarding authorization errors reported by SSH. The control connection reports forwarding denials from the server and can continue probing when the remote port is not yet listening. If startup fails, LocalInfer attempts to stop the remote engine it launched. For a loaded model affected by a connection error, LocalInfer removes it from the available list. A request already in progress can finish, after which you can stop or restart the remote model.

## External inference API

Load the models you want to publish, then select them in the external inference API settings. Enter a listen IP or choose an address assigned to a local interface. The list shows IPv6 addresses first and identifies loopback interfaces. Enter the port and absolute paths to the TLS certificate and private key. Use port `0` to assign a free port automatically. Clients must trust the certificate and use an address or domain it covers.

At startup and on certificate reload, LocalInfer checks the certificate's validity period and subject alternative names for the client address. Include the IP address as a subject alternative name for IP-based access. For a domain certificate, enter the client domain and have it resolve to the listen IP that clients can reach. The panel builds the client URL from the domain, actual port, and `/v1` path.

Check the certificate before choosing a model or starting the listener. LocalInfer checks PEM encoding, the private key match, the validity period, and the client domain or IP, then displays the expiration time. Clients must trust the certificate chain.

Once published, the panel displays the HTTPS `/v1` base URL and a key for that publication. Clients send it in `Authorization: Bearer ...`. Routes include `/v1/models`, `/v1/models/{id}`, `/v1/chat/completions`, `/v1/completions`, `/v1/responses`, and `/v1/embeddings`. Capabilities depend on the selected runtime and model. Both local and external gateways can forward embedding requests to compatible upstreams. For a local llama.cpp runtime, enable `embeddings` in the launch options.

Publishing binds each selected model to its file paths, backend, and actual inference target. For an existing service, the binding includes its upstream address, model ID, and credentials. The model list exposes still-available published models by LocalInfer configuration ID. A lookup by that ID returns the same model object. If the creation time is unknown, `created` is `0`. Reload the same binding to restore access. The settings panel shows each selected model's current availability.

While the API is running, update its model selection to include 1–128 loaded models. Applying it approves the selected models' current inference targets and keeps the endpoint and key in use. Requests that already acquired a model lease can finish. Later forwarding requests use the updated list.

Monitor readiness with `GET /v1/health` and the publishing key. It uses the same loaded binding status as `/v1/models` and returns `availableModelCount` and `publishedModelCount`. It reports `200` with `ready` when at least one published model is available and `503` with `unavailable` if none are available.

The API accepts up to 4 MiB of JSON per request. Larger requests receive `413 REQUEST_TOO_LARGE` and the HTTP connection closes. Before publishing, set a concurrency limit from 1 to 64 or leave it blank to use 4. Once the local limit is reached, new inference requests receive `429` and `Retry-After: 1`. The gateway converts an upstream `429` with a valid `Retry-After` in seconds or HTTP date format to an integer number of seconds. Approved cross-origin browser clients can read that header. Send media as inline `data:` URLs.

The publishing panel counts active, successful, failed, and concurrency-rejected requests. It counts authenticated inference POST requests. A fully sent 2xx response counts as successful, a request over the local concurrency limit counts as rejected, and other outcomes count as failed. Counts live in memory and persist across key rotation and certificate reloads. Each new publication starts at zero.

For cross-origin web apps, enter allowed browser origins before publishing with one origin per line. An origin includes its scheme, host, and optional port, as in `https://chat.example.com`. A blank list rejects cross-origin browser preflights. Allowed requests still require the Bearer key in the `Authorization` header.

Rotate the publishing key while the API is running. Once confirmed, new requests with the old key receive `401`, and authenticated streams already in progress can finish. Update clients with the new key shown in the panel. The HTTPS address stays the same.

To reload a renewed certificate, write it and the private key to the original paths and reload them from the panel. LocalInfer validates the certificate and key before serving the new certificate on new connections. If validation fails, the listener keeps its current certificate. The panel shows the validity period of the loaded certificate.

Stopping the API checks that the displayed publishing session is current before closing its connections. To let inference requests finish, choose the option to stop after processing requests. The listener then closes to new connections and drops connections still in the TLS handshake. Requests still uploading their bodies receive `503 PUBLISHED_API_STOPPING`. Inference already in progress has up to 10 seconds to finish sending its response before remaining connections close. If the session has changed, review the refreshed status and stop it again. After a host reload, publish again to get a new key.

## Hardware and resources

The hardware view reports detected host, CPU, GPU, driver, and toolchain details. It tracks backend hardware compatibility, CLI verification, source build prerequisites, and model acceptance separately.

Pin up to two remote physical hosts alongside the local host. The header offers **By host** and **By GPU** views. Pin individual devices from **GPUs and allocations**. Only presentation preferences and host/device identifiers persist. SSH sampling is off by default: cached observations remain labeled. Enable it per trusted registration for low-frequency readings while the panel is visible. Reloading the UI or replacing that connection requires an explicit opt-in again. Unsupported counters are unknown, not zero. GPU load, temperature, power and memory depend on driver support. Measured local allocations use process IDs and GPU UUIDs and are distinct from configured device bindings or memory forecasts.

The main chart shows used and available memory by physical pool. Unified memory uses one pool, while dedicated GPU memory has its own pool. Process RSS and GPU allocations can overlap, so the view reports them separately from system totals. The planning area shows model capacity budgets and expandable KV cache and workspace estimates. Components without measurements are marked unknown.

## Official runtime installation

In **Engine management → Install or compile**, select llama.cpp and choose a prebuilt version. LocalInfer lists compatible packages for the host platform and architecture with pinned versions and SHA-256 digests. Install and register to verify the archive, unpack it, and validate the executable and serving CLI. If the host restarts after installation succeeds and before registration finishes, LocalInfer resumes the chosen registration on its next load. Runtime registration is saved with a completion receipt. If writing task history fails, the panel uses the saved registration. If you remove the registration later, it stays removed after reload.

Windows x64 and ARM64 can use the `b12977` CPU ZIP archives. Intel and Apple Silicon Macs use the `b12977` tar.gz archives and require macOS 13.3 or later. The Apple Silicon archive includes the upstream Metal libraries. LocalInfer uses Node.js to verify and unpack the archives and curl to download them. [llama.cpp b12977](https://github.com/ggml-org/llama.cpp/releases/tag/b12977)

Downloads for these four archives require IPv6. If the official site is unreachable from your network, enter an IPv6-capable HTTPS mirror prefix. LocalInfer checks both sources against the same official SHA-256 digests.

If you already have official llama.cpp archives, choose the local archive option and enter their directory. The plan lists the required filenames and official SHA-256 digests. When a version requires separate engine and shared library archives, put both in the same directory. LocalInfer reads the archives there and verifies, unpacks, and registers the runtime in its managed directory. A retry of the same version can reuse verified archives from recent tasks. The installer first uses readable files in the supplied directory and fills in missing ones from verified copies. The panel shows which files it can reuse and which it still needs. You can leave the directory blank if verified copies are available for all required archives. Review the install plan before starting. LocalInfer rechecks every digest before unpacking.

## Official source builds

All seven build templates accept a local checkout. Where supported, you can also use an official source archive with a pinned commit and SHA-256 digest. Check hardware, tools, dependencies, and resources, then review the plan and start the build. You can view logs and cancel the build. Register successful build output as a runtime separately.

Builds use isolated output directories or private Python environments, bounded concurrency, and offline dependencies. Existing runtime installations remain available. Ninfer upstream, community forks, and GB10 ports have different CUDA and architecture requirements. Build plans read the options from the selected source. File transfers follow the server's network policy. The UI shows the IPv6 rules for large files and any authorized exceptions for small files.

If engine installation or build task history is corrupt, LocalInfer backs up the original, logs the backup path, and starts with an empty history. It queues new tasks after saving them. If saving a submission fails, fix the storage issue and retry while the plan is still valid. If it cannot save progress during a task, the panel reports failure. Canceling a task still stops its process. LocalInfer requires a saved completion record before registering the runtime.

## Recommended configurations from GitHub

Add a public GitHub repository in Settings. You can specify a branch, tag, or commit and the JSON manifest's path in the repository. The default manifest is `localinfer-recommendations.json`. Checking it pins the manifest to the resolved commit and shows differences from the local model's settings. Saving creates a named preset you can restore in the launch script.

```json
{
  "version": 1,
  "profiles": [
    {
      "id": "qwen4-32k",
      "name": "Qwen4 32K",
      "backendId": "llamacpp",
      "match": { "nameIncludes": "Qwen4", "architecture": "qwen4exp" },
      "options": { "ctx-size": 32768, "cache-type-k": "f16", "cache-type-v": "f16" }
    }
  ]
}
```

The match can also specify `modelId`. Options must be numeric, boolean, or enum inference settings that the backend supports.

## Sessions, subagents, and compatibility

Loaded models and external models verified and connected through LocalInfer register with the native **LocalInfer · Local models** provider as `localinfer/<model-id>`. Main sessions and subagents read the same catalog. `localinfer_models` returns exact routes and subagent permissions for the calling session. LocalInfer automatically adds exact routes to the allowlist only when native model selection is enabled. New grants apply to new sessions. Existing sessions keep the policy captured when they started.

LocalInfer enables native provider registration, model discovery tools, and subagent test runs based on the services and methods available in DSH. The management API accepts local loopback requests and uses DSH's connection service to authorize the session. Hosts without that authorization interface use the previous model catalog RPC checks. If the host provides connection authorization and lacks the native provider interface, chat test runs can use LocalInfer's model routes.

The package, module, and main panel ID is `dsh-localinfer`, and the API is `/plugins/dsh-localinfer`. The previous `/plugins/dsh-ninfer` API path, `ninfer` provider, and legacy panel selection remain compatible. Find the actual gateway address in `gateway.baseURL` at `/plugins/dsh-localinfer/status`.
