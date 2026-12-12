/**
 * Native DSH model studio. Handwritten loader envelope; React is supplied by DSH.
 * Runtime services: slots, layout. Styles are served by the host at API/style.css.
 */
window.__ModuleLoader__.load({
  id: "dsh-localinfer",
  factory: (require) => {
    const React = require("react");
    const h = React.createElement;
    const PANEL_ID = "dsh-localinfer";
    const LEGACY_PANEL_ID = "dsh-ninfer";
    const API = "/plugins/dsh-localinfer";
    const GENERIC_ENDPOINT_BACKEND = "openai-compatible";
    const ENDPOINT_FORM_ID = "localinfer-connect-service-form";
    const MODEL_DOWNLOAD_ID = "localinfer-model-download";
    const MODEL_DOWNLOAD_PATH = "/model-downloads";
    let uiLanguage = "zh";
    let englishMessages = null;
    const uiLocale = () => uiLanguage === "zh" ? "zh-CN" : "en";
    function t(source, ...values) {
      const message = uiLanguage === "en" && englishMessages && Object.hasOwn(englishMessages, source) ? englishMessages[source] : source;
      let index = 0;
      return values.length ? message.replace(/\{\}/g, () => String(values[index++])) : message;
    }
    function translatedLabels(labels) {
      const result = {};
      for (const key of Object.keys(labels)) {
        Object.defineProperty(result, key, { enumerable: true, get: () => t(labels[key]) });
      }
      return result;
    }
    const modelDownloadActive = (job) => ["queued", "downloading", "verifying"].includes(job.status);
    const modelDownloadJobAction = (job) => modelDownloadActive(job) ? "pause" : ["paused", "error"].includes(job.status) ? "resume" : null;
    const modelDownloadError = (error) => ({ code: error.code, message: error.message, details: error.details });
    const BACKENDS = [
      { id: "radiance", name: "Radiance", launchKind: "unverified" },
      { id: "avalon", name: "Avalon", launchKind: "unverified" },
      { id: "ninfer", name: "Ninfer", launchKind: "native" },
      { id: "llamacpp", name: "llama.cpp", launchKind: "native" },
      { id: "basalt", name: "Basalt", launchKind: "native", formats: ["basalt"] },
      { id: "sglang", name: "SGLang", launchKind: "python", module: "sglang.launch_server" },
      { id: "vllm", name: "vLLM", launchKind: "python", module: "vllm.entrypoints.openai.api_server" },
    ];
    const backendId = (model) => model?.backendId || model?.engineType || "ninfer";
    const backendCatalog = (data) => {
      const provided = Array.isArray(data?.backends) ? data.backends : Object.entries(data?.backends || {}).map(([id, value]) => ({ id, ...value }));
      return [...BACKENDS.map((base) => ({ ...base, ...provided.find((item) => item.id === base.id) })), ...provided.filter((item) => item?.id && !BACKENDS.some((base) => base.id === item.id))];
    };
    const endpointOnlyBackend = (backend) => backend?.endpointOnly === true || ["endpoint", "endpoint-only", "unverified"].includes(backend?.launchKind);
    const ggufBackend = (type) => type === "llamacpp" || type === "avalon";
    const backendInfo = (data, id) => backendCatalog(data).find((item) => item.id === id) || { id, name: id, launchKind: "unverified" };
    const backendRuntimes = (data, id) => (data?.runtimes || []).filter((runtime) => (runtime.backendId || "llamacpp") === id);
    const stringIds = (rows) => Array.isArray(rows) ? [...new Set(rows.filter((id) => typeof id === "string" && id))] : [];
    const backendVisible = (data, id) => !stringIds(data?.settings?.hiddenBackends).includes(id);
    const visibleBackends = (data) => backendCatalog(data).filter((backend) => backendVisible(data, backend.id));
    const runtimeBackends = (data, includeHidden) => (includeHidden ? backendCatalog(data) : visibleBackends(data)).filter((backend) => backend.id !== GENERIC_ENDPOINT_BACKEND);
    const visibleModels = (data) => (data?.models || []).filter((model) => backendVisible(data, backendId(model)));
    const endpointModel = (model) => model?.connectMode === "endpoint";
    const sshManagedModel = (model) => model?.remoteManaged === true || model?.route?.mode === "ssh-tunnel";
    function locationLabel(data, id) {
      const node = data?.nodes?.find((item) => item.id === id);
      const name = id === "local" ? t(node?.name || "本机") : node?.name || id;
      const address = node?.kind === "ssh" ? node.host : node?.baseURL;
      return address && address !== name ? `${name} · ${address}` : name;
    }
    const localModelAssets = (model) => Boolean(model && !sshManagedModel(model) && !endpointModel(model) && (model.nodeId || "local") === "local");
    const remoteInventorySupported = (node) => node?.kind === "ssh" && node.capabilities?.remoteInventory === true;
    const remoteInventoryScope = (node) => stable([node.host, node.port, node.user, node.identityFile, node.agentPath, node.nodePath, node.remoteRoot]);
    function remoteInventoryFor(state, node) {
      const inventory = state.remoteInventories[node.id];
      return inventory?.scope === remoteInventoryScope(node) ? inventory : null;
    }
    const absoluteRemotePath = (path) => typeof path === "string" && /^\/[^\u0000-\u001f\u007f]*$/.test(path);

    function remoteRoots(input, label) {
      const roots = [...new Set(input.split(/\r?\n/).map((path) => path.trim()).filter(Boolean))];
      if (roots.length < 1 || roots.length > 16 || roots.some((path) => !absoluteRemotePath(path))) {
        throw new Error(t("{}须填写 1–16 个远端绝对路径，每行一个。", label));
      }
      return roots;
    }

    function remoteScanInputs({ modelRootsText, runtimeRootsText }, allowEmpty = false) {
      const list = (value, label) => allowEmpty && !value.trim() ? [] : remoteRoots(value, label);
      return { modelRoots: list(modelRootsText, t("模型目录")), runtimeRoots: list(runtimeRootsText, t("运行时目录")) };
    }

    function remoteRuntimeCompatible(model, runtime) {
      return model?.available === true && runtime?.available === true && Array.isArray(model.compatibleBackends) && model.compatibleBackends.includes(runtime.backendId);
    }

    function remoteRegistrationInput(model, runtime, fields) {
      if (!remoteRuntimeCompatible(model, runtime)) throw new Error(t("请选择完整的模型和兼容的远端运行时。"));
      const engramPath = fields.engramPath.trim(), draftPath = fields.draftPath.trim();
      if (model.requiresEngram && !engramPath) throw new Error(t("此模型需要填写 Engram 文件路径。"));
      if ((engramPath && !absoluteRemotePath(engramPath)) || (draftPath && !absoluteRemotePath(draftPath))) throw new Error(t("Engram 和草稿须使用远端绝对路径。"));
      const rawContext = fields.contextWindow.trim();
      const contextWindow = Number(rawContext);
      if (rawContext && (!/^\d+$/.test(rawContext) || !Number.isSafeInteger(contextWindow) || contextWindow < 1)) throw new Error(t("上下文窗口须为正整数。"));
      return { modelId: model.id, runtimeId: runtime.id, ...(engramPath ? { engramPath } : {}), ...(draftPath ? { draftPath } : {}), ...(rawContext ? { contextWindow } : {}) };
    }
    const preparesEngram = (draft) => draft?.engineType === "basalt" && Boolean(draft.engramPath?.trim()) && (draft.nodeId || "local") === "local" && !endpointModel(draft);
    const supportsSpeculation = (model) => ["ninfer", "llamacpp"].includes(backendId(model)) && !endpointModel(model) && !sshManagedModel(model);
    const owns = (object, key) => Object.prototype.hasOwnProperty.call(object || {}, key);
    const copy = (value) => JSON.parse(JSON.stringify(value));
    const stable = (value) => {
      if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
      if (value && typeof value === "object") return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + stable(value[key])).join(",") + "}";
      return JSON.stringify(value);
    };
    const text = (value) => value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    const pretty = (value) => JSON.stringify(value, null, 2);
    const isRunning = (model) => /^(running|ready|loaded|serving)$/i.test(model?.status || "");
    const isTransitioning = (model) => /^(starting|loading|stopping|converting|building)$/i.test(model?.status || "");
    const canStop = (model) => isRunning(model) || isTransitioning(model) || Boolean(model?.pid || model?.runtime?.pid || model?.remotePID);
    const statusLabels = translatedLabels({
      running: "运行中", ready: "已就绪", loaded: "已加载", serving: "服务中", starting: "正在启动", loading: "正在加载",
      stopping: "正在停止", converting: "正在转换", building: "正在构建", idle: "未加载", stopped: "未加载", error: "运行出错",
      failed: "运行出错", unavailable: "产物未就绪", missing: "产物未就绪",
    });
    const statusLabel = (model) => statusLabels[model?.status] || (model?.status ? text(model.status) : t("未加载"));
    const tone = (model) => isRunning(model) ? "success" : isTransitioning(model) ? "busy" : /error|failed/.test(model?.status || "") ? "error" : "neutral";
    const deploymentActions = translatedLabels({ download: "下载", pause: "暂停下载", resume: "继续下载", start: "启动", stop: "停止", test: "验收测试" });
    const deploymentNumber = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
    function deploymentCards(data) {
      const seen = new Set();
      return (Array.isArray(data?.models) ? data.models : []).filter((model) => model && typeof model.id === "string" && model.id && !seen.has(model.id) && seen.add(model.id));
    }
    const deploymentDate = (value) => { const date = value ? new Date(value) : null; return date && Number.isFinite(date.getTime()) ? date.toLocaleString(uiLocale(), { hour12: false }) : t("时间未报告"); };
    const deploymentCleanupRequired = (model) => model?.status === "orphaned" || model?.stage === "cleanup_required" || model?.cleanupRequired === true;
    const deploymentLive = (model) => Boolean(!deploymentCleanupRequired(model) && model?.live && ["running", "serving", "healthy"].includes(model.live.status) && model.live.endpointHealthy === true && model.live.checkedAt);
    const authorityLabels = translatedLabels({ "production-bound": "已绑定生产路线", "benchmark-candidate": "基准候选 · 待生产绑定", "installed-candidate": "已安装候选 · 待模型验收", legacy: "历史路线" });
    function deploymentStatus(model) {
      const status = text(deploymentCleanupRequired(model) ? "orphaned" : model?.live ? deploymentLive(model) ? "running" : ["running", "serving", "healthy"].includes(model.live.status) ? "unknown" : model.live.status || "unknown" : model?.status || "unknown").toLowerCase();
      const labels = {
        unknown: t("状态未知"), blocked: t("部署受阻"), planned: t("待部署"), pending: t("待处理"), queued: t("排队中"), downloading: t("下载中"), paused: t("下载已暂停"),
        verifying: t("校验中"), syncing: t("同步中"), preparing: t("准备中"), provisioning: t("校验与同步中"), provisioned: t("已同步 · 待启动"), building: t("构建中"), downloaded: t("已下载 · 待验收"), ready: t("可启动 · 待验收"), starting: t("启动中"), loading: t("加载中"), running: t("运行中"), serving: t("服务中"),
        orphaned: t("遗留资源 · 需要清理"), stopping: t("停止中"), stopped: t("已停止"), offline: t("当前未运行"), disabled: t("当前停用"), testing: t("验收中"), failed: t("部署失败"), error: t("部署出错"), unavailable: t("不可用"),
      };
      const label = model?.live ? deploymentLive(model) ? t("当前运行 · 端点已核验") : status === "stopped" ? t("当前未运行") : /^(ready|downloaded|provisioned)$/.test(status) ? t("运行状态待核验") : labels[status] || t("运行状态待核验") : labels[status] || t("未识别状态 · ") + status;
      return { label, tone: /^(running|serving)$/.test(status) ? "success" : /^(downloading|verifying|syncing|preparing|provisioning|building|starting|loading|stopping|testing|queued)$/.test(status) ? "busy" : /^(failed|error)$/.test(status) ? "error" : ["blocked", "orphaned"].includes(status) ? "warning" : "neutral" };
    }
    function deploymentProgress(models) {
      const rows = Array.isArray(models) ? models : [models || {}];
      const sum = (key) => {
        const values = rows.map((model) => deploymentNumber(model[key]));
        return { value: values.some((value) => value !== null) ? values.reduce((total, value) => total + (value ?? 0), 0) : null, missing: values.filter((value) => value === null).length };
      };
      const done = sum("bytesDone"), total = sum("bytesTotal"), filesDone = sum("filesDone"), filesTotal = sum("filesTotal");
      const percent = rows.length && !done.missing && !total.missing && total.value > 0 ? Math.max(0, Math.min(100, done.value / total.value * 100)) : null;
      return { bytesDone: done.value, bytesTotal: total.missing ? null : total.value, partialDone: done.missing > 0 && done.value !== null, unknownTotals: total.missing, filesDone: filesDone.value, filesTotal: filesTotal.missing ? null : filesTotal.value, partialFiles: filesDone.missing > 0 && filesDone.value !== null, percent };
    }
    const messageText = (value) => t(text(value?.message || value?.error?.message || value));
    function ErrorMessage({ value }) {
      const message = messageText(value), full = value && typeof value === "object" ? pretty(value) : message;
      if (full.length <= 320 && full.split("\n").length <= 4) return h("span", { className: "ninfer-message-text", title: full }, message);
      return h("details", { className: "ninfer-message-details" }, h("summary", null, h("span", { className: "ninfer-message-preview" }, message.replace(/\s+/g, " ").slice(0, 160) + "…"), h("span", { className: "ninfer-message-toggle" }, t("展开详情"))), h("pre", { tabIndex: 0, "aria-label": t("完整错误详情") }, full));
    }
    const deploymentError = (value) => messageText(value);
    const deploymentNotes = (value) => (Array.isArray(value) ? value : value ? [value] : []).map(deploymentError).filter(Boolean);
    const deploymentAllowed = (model, operation) => {
      if (!model || model.placeholder || !owns(deploymentActions, operation) || !Array.isArray(model.actions) || !model.actions.includes(operation)) return false;
      if ((deploymentCleanupRequired(model) || model.authority?.kind === "legacy") && operation !== "stop") return false;
      if ((model.actionBlockers || []).some((blocker) => blocker.action === operation || blocker.action === "*")) return false;
      if (["start", "test"].includes(operation) && (model.canStart === false && operation === "start" || model.authority && model.authority.kind !== "production-bound" || model.runtime?.bindingStatus && !["bound", "production-bound", "ready", "configured"].includes(model.runtime.bindingStatus))) return false;
      return true;
    };

    function speculationMode(model) {
      if (!model?.options) return { enabled: null, neural: false, label: t("未知"), signature: "unknown" };
      const options = model.options, llama = model.engineType === "llamacpp";
      const raw = text(options[llama ? "spec-type" : "spec"]).trim().toLowerCase();
      const countKey = (llama ? ["spec-draft-n-max", "draft-max", "draft-n", "draft"] : ["draft-tokens"]).find((key) => owns(options, key) && options[key] !== "" && options[key] != null);
      const count = countKey === undefined ? null : Number(options[countKey]);
      const names = llama ? { "draft-mtp": "MTP", "draft-dflash": "DFlash", "draft-dspark": "DSpark", "draft-simple": "Draft", "draft-eagle3": "Eagle3" } : { mtp: "MTP", dflash: "DFlash", dflash2: "DFlash2" };
      const neuralKey = raw.split(",").find((mode) => names[mode]);
      const defaultNgram = !llama && Boolean(neuralKey) && !owns(options, "ngram-draft-tokens");
      const ngram = llama ? raw.split(",").some((mode) => mode.startsWith("ngram-")) : defaultNgram || Number(options["ngram-draft-tokens"]) > 0;
      let enabled = Boolean(neuralKey || ngram), neural = Boolean(neuralKey), label;
      if (neural && count === 0) { neural = false; enabled = Boolean(ngram); }
      if (neural && count !== null && (!Number.isInteger(count) || count < 0)) { enabled = null; label = t("草稿参数待校验"); }
      else if (neural) label = names[neuralKey] + " · " + (count === null ? t("默认") : count) + (ngram ? defaultNgram ? t(" + 默认 N-gram") : " + N-gram" : "");
      else if (ngram) label = t("N-gram · 文本匹配");
      else if (raw && raw !== "none" && !neuralKey) { enabled = null; label = t("未知模式 · ") + raw; }
      else label = count === 0 && neuralKey ? t("关闭 · 草稿 0") : t("关闭");
      if (llama && !raw && options["spec-default"] === true) { enabled = null; label = t("引擎自动模式"); }
      const draft = neural && /draft-(?:dflash|dspark|simple|eagle3)/.test(raw) ? options["spec-draft-model"] || options["model-draft"] || model.draftPath || "" : "";
      return { enabled, neural, count, label, signature: stable({ raw: raw || "none", count, ngram, draft }) };
    }

    function speculationState(model, draft) {
      const configured = speculationMode(model), active = isRunning(model) || /^(starting|loading|stopping)$/.test(model.status || "");
      const actual = active ? speculationMode(!model.external && model.loadedModel?.options ? { ...model, ...model.loadedModel } : null) : null;
      const pending = Boolean(actual && actual.enabled !== null && actual.signature !== configured.signature);
      const edited = draft ? speculationMode({ ...model, ...draft }) : configured;
      return { configured, actual, edited, pending, dirty: edited.signature !== configured.signature, mode: actual || configured, source: actual ? model.external ? t("远端未核验") : isRunning(model) ? t("实际") : t("加载参数") : t("启动时") };
    }

    function speculationOptions(model, draft, enabled) {
      const options = { ...draft.options }, llama = (draft.engineType || model.engineType) === "llamacpp";
      if (llama) {
        for (const key of Object.keys(options)) if (/^spec-draft-|^draft(?:-|$)|^(?:model-draft|spec-default)$/.test(key)) delete options[key];
        if (!enabled) return { ...options, "spec-type": "none" };
        const parts = model.components || model.artifact?.components;
        const components = Array.isArray(parts) ? parts : Object.keys(parts || {});
        const path = draft.draftPath || model.draftPath || "";
        const matchingDFlash = /tiel.*35b/i.test(model.id + " " + model.name) && /(?:^|\/)Ornith-1\.5-35B-A3B-DFlash-Q8_0\.gguf$/i.test(path) && model.draftAvailable !== false;
        if (matchingDFlash) return { ...options, "spec-type": "draft-dflash", "spec-draft-n-max": 4, "spec-draft-p-min": 0 };
        if (components.includes("mtp")) return { ...options, "spec-type": "draft-mtp", "spec-draft-n-max": 3, "spec-draft-p-min": 0 };
        return { ...options, "spec-type": "ngram-simple", "spec-ngram-simple-size-n": 12, "spec-ngram-simple-size-m": 48, "spec-ngram-simple-min-hits": 1 };
      }
      for (const key of ["spec", "draft-tokens", "adaptive-mtp", "lm-head-draft", "full-draft-head", "mtp-attention-window"]) delete options[key];
      const parts = model.components || model.artifact?.components;
        const components = Array.isArray(parts) ? parts : Object.keys(parts || {});
      const mode = components.includes("dflash2") ? "dflash2" : components.includes("mtp") ? "mtp" : null;
      if (!enabled || !mode) return { ...options, "ngram-draft-tokens": 0 };
      return { ...options, spec: mode, "draft-tokens": 4 };
    }

    const runtimeLabels = translatedLabels({ ready: "CLI 探测通过", incompatible: "CLI 不兼容", invalid: "路径或格式无效", unavailable: "不可用" });
    const assetTitle = (kind) => kind === "runtime" ? t("运行时包") : t("模型权重文件");
    const eligibleAsset = (asset) => asset?.exists === true && asset.eligible === true;
    const canConfirmSharedAsset = (asset, manager) => manager.kind === "model" && !manager.remote && asset?.exists === true && asset.canConfirmShared === true;
    const selectableAsset = (asset, manager) => eligibleAsset(asset) || canConfirmSharedAsset(asset, manager);
    const assetConfigLabels = translatedLabels({ archive: "归档配置", delete: "永久删除配置" });
    function matchesAssetConfigReview(confirmation, configAction) {
      // Legacy confirmations have no configuration metadata.
      if (!owns(confirmation, "configAction") && !owns(confirmation, "affectedModels")) return configAction === "archive";
      const { affectedModels } = confirmation;
      if (confirmation.configAction !== configAction || !Array.isArray(affectedModels)) return false;
      const requiredFields = ["id", "name", "engineType"];
      return affectedModels.every((model) => requiredFields.every((key) => typeof model?.[key] === "string" && model[key].trim())) &&
        new Set(affectedModels.map((model) => model.id)).size === affectedModels.length;
    }
    const libraryKinds = translatedLabels({ main: "主模型", draft: "草稿模型", projector: "投影器", auxiliary: "辅助文件", unknown: "未识别" });
    const filename = (path) => text(path).split(/[\\/]/).pop();
    function modelMatches(model, query) {
      const needle = query.trim().toLocaleLowerCase();
      return !needle || [model.id, model.name, model.architecture, model.artifactPath, model.sourcePath, model.path, model.engineRuntimeId].some((value) => text(value).toLocaleLowerCase().includes(needle));
    }
    const incompleteEntry = (entry) => entry.shards?.complete === false || Boolean(entry.errors?.length) || (entry.kind === "main" && entry.available === false);
    function libraryEntries(library, kind, query, sort = "name") {
      const rows = (library?.entries || []).filter((entry) => (!kind || kind === "all" || (kind === "incomplete" ? incompleteEntry(entry) : entry.kind === kind)) && modelMatches(entry, query));
      return [...rows].sort((a, b) => sort === "size" ? (b.totalBytes || 0) - (a.totalBytes || 0) : text(a.name || filename(a.path)).localeCompare(text(b.name || filename(b.path)), uiLocale(), { numeric: true }));
    }
    function runtimeChoice(model, data) {
      const type = backendId(model);
      if (endpointModel(model)) return { id: "", name: t("已有服务"), path: model.baseUrl || model.endpoint || "", source: "endpoint" };
      if (model.engineRuntimeId) {
        const runtime = backendRuntimes(data, type).find((item) => item.id === model.engineRuntimeId);
        return runtime ? { ...runtime, source: "registered" } : { id: model.engineRuntimeId, name: model.engineRuntimeId, path: "", source: "registered", status: "unavailable" };
      }
      if (model.enginePath) return { id: "", name: t("手动路径"), path: model.enginePath, source: "manual" };
      return { id: "", name: t("全局默认"), path: (type === "llamacpp" ? data?.settings?.llamaEnginePath : type === "ninfer" ? data?.settings?.enginePath : "") || data?.engines?.[type]?.path || (type === "ninfer" ? data?.engine?.path : "") || "", source: "default" };
    }
    function runtimeBindingState(model, data, draft) {
      const configured = runtimeChoice(model, data), edited = runtimeChoice({ ...model, ...draft, backendId: draft?.engineType || backendId(model) }, data);
      const loaded = isRunning(model) || /^(starting|loading|stopping)$/.test(model.status || "") ? model.loadedModel : null;
      const actual = !model.external && loaded ? { ...loaded.resolvedRuntime, id: loaded.resolvedRuntime?.id || loaded.engineRuntimeId || "", name: loaded.resolvedRuntime?.name || loaded.engineRuntimeId || t("加载时运行时"), path: model.actualEnginePath || loaded.resolvedEnginePath || loaded.resolvedRuntime?.path || loaded.enginePath || "" } : null;
      const differs = (a, b) => a.id !== b.id || Boolean(a.path && b.path && a.path !== b.path);
      return { configured, edited, actual, pending: Boolean(actual && differs(actual, configured)), dirty: differs(configured, edited) || configured.path !== edited.path };
    }

    function engineReady(data, model, draft) {
      const edited = { ...model, ...draft }, type = draft?.engineType || backendId(model);
      if (sshManagedModel(model)) return model.available !== false && data?.nodes?.find((node) => node.id === model.nodeId)?.enabled !== false;
      if (endpointModel(edited)) return Boolean(edited.baseUrl || edited.endpoint);
      const backend = backendInfo(data, type);
      if ((edited.nodeId || "local") !== "local") return backend.localOnly !== true;
      const runtimeId = edited.engineRuntimeId;
      if (runtimeId) return backendRuntimes(data, type).some((item) => item.id === runtimeId && bindingRuntimeReady(item));
      if (type === "tensorfold") return false;
      if (type === backendId(model) && typeof model?.engineExists === "boolean") return model.engineExists;
      if (type === backendId(model) && typeof model?.engine?.exists === "boolean") return model.engine.exists;
      if (typeof data?.engines?.[type]?.exists === "boolean") return data.engines[type].exists;
      if (backend.availability) return backend.availability === "ready";
      if (edited.enginePath) return true;
      return type === "llamacpp" ? true : type === "ninfer" && Boolean(data?.engine?.exists);
    }

    function modelSchema(data, model, type = backendId(model)) {
      return (type === backendId(model) && model?.schema) || data?.schemas?.[type] || backendInfo(data, type).parameters || (["ninfer", "llamacpp"].includes(type) ? data?.schema : []) || [];
    }

    function schemaFor(schema, options) {
      const result = [];
      const seen = new Set();
      for (const field of Array.isArray(schema) ? schema : []) {
        if (!field || typeof field.key !== "string" || !field.key || seen.has(field.key)) continue;
        seen.add(field.key);
        const entry = { ...field, type: ["boolean", "number", "string"].includes(field.type) ? field.type : "string", group: field.group || "引擎参数" };
        if (typeof field.label === "string") entry.label = t(field.label);
        if (typeof field.description === "string") entry.description = t(field.description);
        result.push(entry);
      }
      for (const key of Object.keys(options || {})) {
        if (seen.has(key)) continue;
        const type = typeof options[key];
        result.push({ key, label: key, type: ["number", "boolean"].includes(type) ? type : "string", group: "其他参数", description: t("当前配置中的扩展参数。清空后使用引擎默认值。") });
      }
      return result;
    }

    const REASONING_IDS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    function parseReasoning(value) {
      let efforts;
      try { efforts = JSON.parse(value); } catch { throw new Error(t("推理档位须为有效的 JSON 数组。")); }
      if (!Array.isArray(efforts) || !efforts.length) throw new Error(t("推理档位须为至少包含一项的 JSON 数组。"));
      const seen = new Set();
      return efforts.map((item) => {
        const effort = typeof item === "string" ? { id: item } : item;
        if (!effort || !REASONING_IDS.includes(effort.id) || (effort.name != null && typeof effort.name !== "string") || seen.has(effort.id)) throw new Error(t("推理档位须为不重复的 none / minimal / low / medium / high / xhigh / max，可自定义 name。"));
        seen.add(effort.id);
        return { id: effort.id, ...(effort.name ? { name: effort.name } : {}) };
      });
    }

    function makeDraft(model) {
      const configuredEffort = model.defaultReasoningEffort ?? model.options?.["default-reasoning-effort"] ?? model.options?.["reasoning-effort"];
      const efforts = model.reasoningEfforts?.length ? model.reasoningEfforts : /qwen3[. _-]?8/i.test(model.id + " " + model.name) ? ["none", "low", "medium", "xhigh"].map((id) => ({ id })) : [{ id: configuredEffort || "none" }];
      return {
        ...(sshManagedModel(model) ? { name: model.name || model.id } : {}),
        artifactPath: text(model.artifactPath), sourcePath: text(model.sourcePath), draftPath: text(model.draftPath), engramPath: text(model.engramPath),
        engineType: backendId(model), enginePath: text(model.enginePath), engineRuntimeId: text(model.engineRuntimeId), enabled: model.enabled !== false,
        modelPath: text(model.modelPath || model.artifactPath || model.sourcePath), connectMode: model.connectMode || "local", baseUrl: text(model.baseUrl),
        nodeId: model.nodeId || "local", remoteModelId: text(model.remoteModelId), rpcNodeIds: copy(model.rpcNodeIds || []),
        port: text(model.port ?? 8080), options: copy(model.options || {}), envText: pretty(model.env || {}), extraArgsText: pretty(model.extraArgs || []),
        reasoningEffortsText: pretty(efforts), defaultReasoningEffort: text(configuredEffort ?? efforts[0]?.id ?? ""),
        reasoningMode: model.reasoningMode || ((model.nodeId || "local") === "local" ? "engine" : "none"),
      };
    }

    const KEY_MASKS = new Set(["[hidden]", "********"]);
    const KEY_RECONFIRM = translatedLabels({
      NODE_KEY_RECONFIRM_REQUIRED: "节点连接已变化，请填写不同的新密钥或清除已保存的密钥。",
      ENDPOINT_KEY_RECONFIRM_REQUIRED: "服务来源已变化，请填写新密钥或清除已保存的密钥。",
    });

    function credentialPatch({ apiKey = "", clearApiKey = false } = {}) {
      if (clearApiKey) return { apiKey: null };
      return apiKey && !KEY_MASKS.has(apiKey) ? { apiKey } : {};
    }

    function connectionOrigin(address) {
      const value = text(address).trim();
      if (!value) return "";
      try {
        const url = new URL(value);
        return ["http:", "https:"].includes(url.protocol) ? url.origin : null;
      } catch { return null; }
    }

    function endpointKeyNeedsReview(model, entry) {
      if (!endpointModel(model) || !model.hasApiKey || !entry || owns(credentialPatch(entry.credential), "apiKey")) return false;
      const origin = connectionOrigin(entry.value.baseUrl);
      return origin !== null && origin !== connectionOrigin(model.baseUrl);
    }

    function dirty(entry) {
      return Boolean(entry && (stable(entry.value) !== stable(entry.base) || owns(credentialPatch(entry.credential), "apiKey")));
    }

    function parseJSON(value, kind) {
      const title = kind === "env" ? t("环境变量") : kind === "dirs" ? t("动态库目录") : t("附加参数");
      let parsed;
      try { parsed = JSON.parse(value); } catch { throw new Error(title + (kind === "env" ? t("必须是有效的 JSON 对象。") : t("必须是有效的 JSON 数组。"))); }
      if (kind === "env") {
        if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error(t("环境变量必须是 JSON 对象，例如 {\"CUDA_VISIBLE_DEVICES\": \"0\"}。"));
        for (const [key, item] of Object.entries(parsed)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof item !== "string") throw new Error(t("环境变量的名称须有效，值须为字符串。"));
        }
      } else if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string" || item.includes("\0"))) {
        throw new Error(title + t("必须是字符串数组。"));
      }
      return parsed;
    }

    function optionValue(field, raw) {
      if (raw === "" || raw == null) return undefined;
      let value = raw;
      if (field.type === "number") {
        value = typeof raw === "number" ? raw : Number(raw);
        if (!Number.isFinite(value)) throw new Error(t("{} 必须是有效数字。", field.label || field.key));
        if (field.min != null && value < field.min) throw new Error(t("{} 不能小于 {}。", field.label || field.key, field.min));
        if (field.max != null && value > field.max) throw new Error(t("{} 不能大于 {}。", field.label || field.key, field.max));
      } else if (field.type === "boolean") {
        if (![true, false, "true", "false"].includes(raw)) throw new Error(t("{} 必须是布尔值。", field.label || field.key));
        value = raw === true || raw === "true";
      } else value = text(raw);
      if (field.choices?.length && !field.choices.some((choice) => stable(choice && typeof choice === "object" ? choice.value : choice) === stable(value))) {
        throw new Error(t("{} 请从可用选项中选择。", field.label || field.key));
      }
      return value;
    }

    function buildModelOptions(values, schema) {
      const options = {};
      for (const field of schemaFor(schema, values)) {
        if (!owns(values, field.key)) continue;
        const value = optionValue(field, values[field.key]);
        if (value !== undefined) Object.defineProperty(options, field.key, { value, enumerable: true, writable: true, configurable: true });
      }
      return options;
    }

    function modelServicePort(value) {
      const port = Number(value);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(t("服务端口须为 1024–65535 之间的整数。"));
      return port;
    }

    function buildRemoteModelPatch(draft, schema) {
      const name = draft.name.trim();
      if (!name) throw new Error(t("请填写模型名称。"));
      return { name, port: modelServicePort(draft.port), options: buildModelOptions(draft.options, schema) };
    }

    function buildPatch(draft, schema) {
      const port = modelServicePort(draft.port);
      const reasoningEfforts = parseReasoning(draft.reasoningEffortsText || "[]");
      const defaultReasoningEffort = draft.defaultReasoningEffort || "";
      if (defaultReasoningEffort && !REASONING_IDS.includes(defaultReasoningEffort)) throw new Error(t("默认推理档位不受引擎支持。"));
      if (reasoningEfforts.length && defaultReasoningEffort && !reasoningEfforts.some((effort) => effort.id === defaultReasoningEffort)) throw new Error(t("默认推理档位须包含在可用档位中。"));
      if (!["engine", "toggle", "template", "none"].includes(draft.reasoningMode || "engine")) throw new Error(t("推理控制模式无效。"));
      const rpcNodeIds = draft.rpcNodeIds || [];
      if (!Array.isArray(rpcNodeIds) || rpcNodeIds.some((id) => typeof id !== "string" || !id) || new Set(rpcNodeIds).size !== rpcNodeIds.length) throw new Error(t("RPC 节点标识须为不重复的字符串数组。"));
      if (rpcNodeIds.length && (draft.engineType !== "llamacpp" || (draft.nodeId || "local") !== "local")) throw new Error(t("RPC 分片需要本机 llama.cpp 协调器。"));
      const options = buildModelOptions(draft.options, schema);
      return {
        artifactPath: draft.artifactPath.trim(), sourcePath: draft.sourcePath.trim(), draftPath: draft.draftPath.trim(), engramPath: (draft.engramPath || "").trim(), port, options,
        engineType: draft.engineType || "ninfer", enginePath: (draft.enginePath || "").trim(), engineRuntimeId: (draft.engineRuntimeId || "").trim(), enabled: draft.enabled !== false,
        ...(!["ninfer", "llamacpp"].includes(draft.engineType) || draft.connectMode === "endpoint" ? { modelPath: (draft.modelPath || "").trim(), connectMode: draft.connectMode || "local", baseUrl: (draft.baseUrl || "").trim() } : {}),
        nodeId: draft.nodeId || "local", remoteModelId: (draft.remoteModelId || "").trim(), rpcNodeIds: copy(draft.rpcNodeIds || []),
        reasoningEfforts, defaultReasoningEffort, reasoningMode: draft.reasoningMode || "engine",
        env: parseJSON(draft.envText, "env"), extraArgs: parseJSON(draft.extraArgsText, "args"),
      };
    }

    function launchAvailable(data, model, draft) {
      if (model && draft && sshManagedModel(model)) return true;
      return Boolean(model && draft && owns(model, "launchScript") && !endpointModel(model) && !endpointModel(draft) &&
        (model.nodeId || "local") === "local" && (draft.nodeId || "local") === "local" &&
        !endpointOnlyBackend(backendInfo(data, backendId(model))) && !endpointOnlyBackend(backendInfo(data, draft.engineType)));
    }

    function applyLaunchPatch(draft, patch) {
      const next = { ...draft };
      for (const key of ["artifactPath", "sourcePath", "draftPath", "engramPath", "modelPath", "engineType", "enginePath", "engineRuntimeId", "port", "nodeId", "remoteModelId", "connectMode", "baseUrl", "defaultReasoningEffort", "reasoningMode"]) {
        if (owns(patch, key)) next[key] = text(patch[key]);
      }
      if (owns(patch, "artifactPath") && !owns(patch, "modelPath") && ["ninfer", "llamacpp"].includes(next.engineType)) next.modelPath = next.artifactPath;
      for (const key of ["options", "rpcNodeIds", "enabled"]) if (owns(patch, key)) next[key] = copy(patch[key]);
      if (owns(patch, "env")) next.envText = pretty(patch.env);
      if (owns(patch, "extraArgs")) next.extraArgsText = pretty(patch.extraArgs);
      if (owns(patch, "reasoningEfforts")) next.reasoningEffortsText = pretty(patch.reasoningEfforts);
      return next;
    }

    const launchLocked = (editor) => editor?.input != null || Boolean(editor?.pending && editor.pending !== "preview");
    function displayedScript(model, entry, editor) {
      if (!dirty(entry) && !editor?.staged && model.launchScript) return model.launchScript;
      return editor?.view?.fingerprint === stable(entry.value) ? editor.view.script : "";
    }

    const requiresRegistryRuntime = (backend) => backend.launchKind === "python" || backend.id === "tensorfold";
    const isLocalAbsolutePath = (path) => typeof path === "string" && /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(path);
    const managedDirectoryPath = (data) => typeof data?.managedStorage?.path === "string" ? data.managedStorage.path : null;
    const validManagedDirectory = (path) => isLocalAbsolutePath(path) && path.length <= 4096 && !/[\x00-\x1f\x7f]/.test(path);
    const managedDirectoryReady = (state) => managedDirectoryPath(state.data) !== "" && state.busy?.type !== "managed-directory:save";
    const engineSetupUsesManagedDirectory = (method, source) => method !== "install" || source !== "local";
    const managedDirectoryRequired = "请先填写并保存托管目录。";
    const managedDirectoryInvalid = "请输入本机目录的绝对路径。";
    const managedDirectoryChanged = "托管目录已变更，请重新检查计划。";
    const bindingPath = (draft) => text(draft.modelPath || draft.artifactPath || draft.sourcePath).trim();
    const launchProfileLabels = translatedLabels({ cpu: "CPU 起步", "engine-default": "引擎默认" });

    function importLaunchProfiles(draft, backend) {
      if (endpointModel(draft) || !ggufBackend(backend.id) || endpointOnlyBackend(backend) || !Array.isArray(backend.launchProfiles)) return [];
      return Object.keys(launchProfileLabels).filter((profile) => backend.launchProfiles.includes(profile));
    }

    const selectedImportLaunchProfile = (draft, profiles) => profiles.includes(draft.launchProfile) ? draft.launchProfile : profiles[0];
    const bindingBackend = (binding, id) => binding?.backends?.find((row) => row.id === id);
    const bindingFormats = (backend) => Array.isArray(backend?.formats) ? backend.formats.join(" / ") : "";
    const bindingRuntimeRows = (binding, data, id) => binding ? bindingBackend(binding, id)?.runtimes || [] : backendRuntimes(data, id);
    const bindingRuntimeReady = (runtime) => runtime.status === "ready" && runtime.compatible !== false;
    const bindingRuntimeLabel = (runtime) => [runtime.name || runtime.id, runtime.version, runtimeLabels[runtime.status] || runtime.status || t("未探测"), messageText(runtime.reason || runtime.validationError?.message)].filter(Boolean).join(" · ");
    const detectedBinding = (entry) => entry.kind === "main" && entry.available !== false && Boolean(entry.path);
    function importRuntimeId(draft, backend, runtimes) {
      if (draft.engineRuntimeId || draft.enginePath?.trim()) return draft.engineRuntimeId;
      return runtimes.find(runtime => runtime.id === backend.defaultRuntimeId && bindingRuntimeReady(runtime))?.id || "";
    }

    function historyFields(result) {
      const source = result.patch || result;
      const patch = { engineType: result.backendId || source.engineType, engineRuntimeId: text(source.engineRuntimeId), enginePath: text(source.enginePath) };
      for (const key of ["modelPath", "draftPath", "engramPath"]) if (typeof source[key] === "string") patch[key] = source[key];
      if (source.options && typeof source.options === "object" && !Array.isArray(source.options)) patch.options = copy(source.options);
      return patch;
    }

    function makeModelImportDraft(data, type = "ninfer", entry = null, initialMode) {
      const backend = backendInfo(data, type);
      const runtime = backend.runtimeSelectionRequired ? null : backendRuntimes(data, type).find((option) => option.id === entry?.recommendedRuntimeId && bindingRuntimeReady(option));
      return {
        engineType: type, connectMode: initialMode === "endpoint" || endpointOnlyBackend(backend) ? "endpoint" : "local", id: "",
        name: entry ? entry.name || filename(entry.path) : "", modelPath: entry?.path || "",
        engineRuntimeId: runtime?.id || "", enginePath: "", draftPath: "", engramPath: "",
        port: "", baseUrl: "", remoteModelId: "", apiKey: "", device: "", options: {},
      };
    }
    const endpointFingerprint = (draft) => stable({ engineType: draft.engineType, baseUrl: draft.baseUrl.trim().replace(/\/+$/, "") });
    function modelImportInput(draft, data) {
      const type = draft.engineType, backend = backendInfo(data, type);
      if (!backendCatalog(data).some((item) => item.id === type)) throw new Error(t("请选择受支持的推理后端。"));
      if (!draft.name.trim()) throw new Error(t("请填写模型名称。"));
      const identity = { ...(draft.id.trim() ? { id: draft.id.trim() } : {}), name: draft.name.trim(), engineType: type };
      if (draft.connectMode === "endpoint") {
        if (!/^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/i.test(draft.baseUrl.trim())) throw new Error(t("请填写有效的 HTTP 或 HTTPS 服务地址。"));
        if (!draft.remoteModelId.trim()) throw new Error(t("请先发现并选择服务返回的模型 ID。"));
        return { ...identity, connectMode: "endpoint", baseUrl: draft.baseUrl.trim(), remoteModelId: draft.remoteModelId.trim(), ...credentialPatch(draft) };
      }
      if (endpointOnlyBackend(backend)) throw new Error(t("此后端在这里仅支持连接已有服务，请先发现并验证服务模型。"));
      if (!draft.modelPath.trim()) throw new Error(ggufBackend(type) ? t("请填写本机 GGUF 文件路径。") : t("请填写本机模型路径。"));
      const rawPort = text(draft.port).trim();
      const port = Number(rawPort);
      if (rawPort && (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1024 || port > 65535)) {
        throw new Error(t("服务端口可留空，或填写 1024–65535 之间的整数。"));
      }
      const runtimes = backendRuntimes(data, type);
      const runtimeId = importRuntimeId(draft, backend, runtimes);
      const runtime = runtimes.find((row) => row.id === runtimeId);
      if (runtimeId && !runtime) throw new Error(t("运行时与模型后端不匹配，请重新选择。"));
      if (backend.runtimeSelectionRequired && !runtimeId && !draft.enginePath?.trim()) throw new Error(t("请选择本次登记要使用的运行时。"));
      if (requiresRegistryRuntime(backend) && (!runtime || !bindingRuntimeReady(runtime))) throw new Error(backend.launchKind === "python" ? t("请先注册并选择此后端就绪的 Python 运行时。") : t("请先注册并选择就绪的 TensorFold 运行时。"));
      const launchProfile = selectedImportLaunchProfile(draft, importLaunchProfiles(draft, backend));
      const options = {};
      for (const field of schemaFor(data?.schemas?.[type] || backend.parameters || (type === "ninfer" ? data?.schema : []), draft.options)) {
        if (!owns(draft.options, field.key)) continue;
        const value = optionValue(field, draft.options[field.key]);
        if (value !== undefined) options[field.key] = value;
      }
      return { ...identity, modelPath: draft.modelPath.trim(), engineRuntimeId: runtimeId,
        ...(launchProfile ? { launchProfile } : {}),
        ...(draft.enginePath?.trim() && !runtimeId ? { enginePath: draft.enginePath.trim() } : {}),
        ...(draft.draftPath?.trim() ? { draftPath: draft.draftPath.trim() } : {}), ...(draft.engramPath?.trim() ? { engramPath: draft.engramPath.trim() } : {}),
        ...(rawPort ? { port } : {}), options, env: draft.device.trim() ? { CUDA_VISIBLE_DEVICES: draft.device.trim() } : {}, extraArgs: [] };
    }

    function makeSettingsDraft(data) {
      const settings = data.settings || {};
      return {
        enginePath: text(settings.enginePath ?? data.engine?.path), rpcEnginePath: text(settings.rpcEnginePath ?? data.cluster?.rpc?.serverPath),
        llamaEnginePath: text(settings.llamaEnginePath ?? data.engines?.llamacpp?.path),
        rootsText: (Array.isArray(settings.modelRoots) ? settings.modelRoots : []).join("\n"),
        startupTimeoutMs: text(settings.startupTimeoutMs ?? 300000),
        idleUnloadSeconds: text(settings.idleUnloadSeconds ?? 0), multiModel: settings.multiModel !== false,
        maxLoadedModels: text(settings.maxLoadedModels ?? 0),
      };
    }

    const libraryRootLabels = new Map([["localinfer", "LocalInfer"], ["lm-studio", "LM Studio"], ["huggingface", "Hugging Face"], ["gpt4all", "GPT4All"]]);

    function scanDirectories(value) {
      const roots = [...new Set(value.split(/\r?\n/).map((path) => path.trim()).filter(Boolean))];
      if (roots.length > 128 || roots.some((path) => path.length > 4096 || path.includes("\0"))) throw new Error(t("扫描目录路径无效，最多支持 128 个目录。"));
      return roots;
    }

    function buildSettingsPatch(draft) {
      const startupTimeoutMs = Number(draft.startupTimeoutMs), idleUnloadSeconds = Number(draft.idleUnloadSeconds);
      if (!Number.isInteger(startupTimeoutMs) || startupTimeoutMs < 1000 || startupTimeoutMs > 3600000) throw new Error(t("启动超时须为 1000–3600000 之间的整数，单位为毫秒。"));
      if (!Number.isInteger(idleUnloadSeconds) || idleUnloadSeconds < 0) throw new Error(t("空闲卸载时间须为非负整数，0 表示不自动卸载。"));
      const modelRoots = scanDirectories(draft.rootsText);
      const maxLoadedModels = Number(draft.maxLoadedModels ?? 0);
      if (!Number.isInteger(maxLoadedModels) || maxLoadedModels < 0 || maxLoadedModels > 32) throw new Error(t("驻留模型上限须为 0–32 的整数，0 表示不限。"));
      return { enginePath: text(draft.enginePath).trim(), rpcEnginePath: text(draft.rpcEnginePath).trim(), llamaEnginePath: text(draft.llamaEnginePath).trim(), modelRoots, startupTimeoutMs, idleUnloadSeconds, multiModel: draft.multiModel !== false, maxLoadedModels };
    }

    function normalizePublishedOrigins(values) {
      const invalid = () => new Error(t("填写最多 32 个完整的 HTTP(S) 来源，每行一个。"));
      if (!Array.isArray(values) || values.length > 32) throw invalid();
      const normalized = new Set();
      for (const value of values) {
        if (typeof value !== "string" || value.length > 2048 || !/^https?:\/\/[^/?#\\@\s*\x00-\x1f\x7f]+\/?$/i.test(value)) throw invalid();
        let url;
        try { url = new URL(value); } catch { throw invalid(); }
        if (url.hostname.includes("*") || url.origin === "null") throw invalid();
        normalized.add(url.origin);
      }
      return [...normalized];
    }

    function normalizePublishedHostname(value) {
      if (!value) return "";
      const invalid = () => new Error(t("请填写客户端访问用的域名。"));
      if (value.length > 254 || /[\s\x00-\x1f\x7f%/:\\@?#*\[\]]/.test(value)) throw invalid();
      let hostname;
      try { hostname = new URL(`https://${value}`).hostname.replace(/\.$/, ""); } catch { throw invalid(); }
      if (hostname.length > 253 || /^(?:\d+\.){3}\d+$/.test(hostname) || hostname.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
        throw invalid();
      }
      return hostname;
    }

    function publishedHostFamily(host) {
      if (typeof host !== "string" || host.length > 64) return null;
      const octets = host.split(".");
      if (octets.length === 4 && host !== "0.0.0.0" && octets.every((part) => /^(?:0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255)) return 4;
      if (host.includes(":") && /^[0-9a-f:.]+$/i.test(host)) {
        try {
          if (!["[::]", "[::ffff:0:0]"].includes(new URL(`http://[${host}]`).hostname)) return 6;
        } catch {}
      }
      return null;
    }

    function publishedApiStatus(value) {
      const { min, max, default: defaultLimit } = value?.concurrencyLimits ?? {};
      const validLimits = [min, max, defaultLimit].every(Number.isSafeInteger) && min > 0 && min <= defaultLimit && defaultLimit <= max;
      const capabilities = {
        ...(value?.supportsCors === true ? { supportsCors: true } : {}),
        ...(value?.supportsPublicHostname === true ? { supportsPublicHostname: true } : {}),
        ...(value?.supportsTLSCheck === true ? { supportsTLSCheck: true } : {}),
        ...(validLimits ? { concurrencyLimits: { min, max, default: defaultLimit } } : {}),
      };
      if (value?.status === "stopped") {
        const bindAddresses = Array.isArray(value.bindAddresses) ? value.bindAddresses.filter(row =>
          typeof row?.interfaceName === "string" && [4, 6].includes(row.family) && publishedHostFamily(row.address) === row.family
        ).map(({ address, family, interfaceName, internal }) => ({ address, family, interfaceName, internal: internal === true })) : [];
        return { status: "stopped", baseURL: null, host: null, port: null, modelIds: [], sessionId: null, ...capabilities, bindAddresses };
      }
      if (!["starting", "running", "stopping"].includes(value?.status)) return null;
      let baseURL = null;
      if (typeof value.baseURL === "string") {
        try {
          const url = new URL(value.baseURL);
          if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) {
            const path = url.pathname.replace(/\/+$/, "");
            url.pathname = path.endsWith("/v1") ? path : path + "/v1";
            baseURL = url.href;
          }
        } catch {}
      }
      if (value.status === "running" && !baseURL) return null;
      const modelIds = stringIds(value.modelIds);
      let allowedOrigins;
      if (capabilities.supportsCors && Array.isArray(value.allowedOrigins)) {
        try { allowedOrigins = normalizePublishedOrigins(value.allowedOrigins); } catch {}
      }
      const { active, succeeded, failed, rateLimited, concurrencyLimit } = value.requestStats ?? {};
      const validStats = [active, succeeded, failed, rateLimited, concurrencyLimit].every(count => Number.isSafeInteger(count) && count >= 0)
        && concurrencyLimit > 0 && active <= concurrencyLimit;
      return {
        status: value.status, baseURL, ...capabilities,
        ...(validStats ? { requestStats: { active, succeeded, failed, rateLimited, concurrencyLimit } } : {}),
        ...(allowedOrigins ? { allowedOrigins } : {}),
        ...(capabilities.supportsPublicHostname && typeof value.publicHostname === "string" ? { publicHostname: value.publicHostname } : {}),
        host: typeof value.host === "string" ? value.host : null,
        port: Number.isInteger(value.port) ? value.port : null,
        modelIds, sessionId: typeof value.sessionId === "string" ? value.sessionId : null,
        ...(Array.isArray(value.availableModelIds) ? { availableModelIds: stringIds(value.availableModelIds).filter((id) => modelIds.includes(id)) } : {}),
        ...(value.status === "running" && value.canRotateKey === true ? { canRotateKey: true } : {}),
        ...(value.status === "running" && value.canReloadTLS === true ? { canReloadTLS: true } : {}),
        ...(value.status === "running" && value.canStopBySession === true ? { canStopBySession: true } : {}),
        ...(value.status === "running" && value.canUpdateModels === true && Number.isSafeInteger(value.modelRevision) && value.modelRevision >= 1
          ? { canUpdateModels: true, modelRevision: value.modelRevision } : {}),
        ...(value.status === "running" && Number.isSafeInteger(value.drainStopSeconds) && value.drainStopSeconds > 0
          ? { drainStopSeconds: value.drainStopSeconds } : {}),
        ...(typeof value.tlsExpiresAt === "string" && Number.isFinite(Date.parse(value.tlsExpiresAt)) ? { tlsExpiresAt: value.tlsExpiresAt } : {}),
      };
    }

    const publishedApiCanRotate = (status) => status?.status === "running" && status.canRotateKey === true && Boolean(status.sessionId);
    const publishedApiCanReloadTLS = (status) => status?.status === "running" && status.canReloadTLS === true && Boolean(status.sessionId);
    const publishedApiCanUpdateModels = (status) => status?.status === "running" && status.canUpdateModels === true && Boolean(status.sessionId);
    const isPublishedApiSessionConflict = (error) => error.status === 409 && error.code === "PUBLISHED_API_SESSION_CHANGED";
    const isPublishedModelsConflict = (error) => error.status === 409 && error.code === "PUBLISHED_API_MODELS_CHANGED";

    function publishedApiIdentity(status) {
      if (!["running", "stopping"].includes(status?.status)) return null;
      return status.sessionId || stable([status.baseURL, [...status.modelIds].sort()]);
    }

    const publishableModel = (model) => model.enabled !== false && model.status === "running" && model.availableToAgents !== false;

    function publishedTLSInput(draft, supportsPublicHostname, checking = false) {
      const host = draft.host.trim();
      const publicHostname = supportsPublicHostname ? normalizePublishedHostname((draft.publicHostname ?? "").trim()) : "";
      if (!(checking && publicHostname) && !publishedHostFamily(host)) throw new Error(t("填写服务器上一个明确的 IPv4 或 IPv6 地址。"));
      const certPath = draft.certPath.trim(), keyPath = draft.keyPath.trim();
      const absolutePath = (path) => path.length <= 4096 && isLocalAbsolutePath(path) && !/[\x00-\x1f\x7f]/.test(path);
      if (!absolutePath(certPath) || !absolutePath(keyPath)) throw new Error(t("填写服务器上的证书和私钥绝对路径。"));
      return { ...(checking && publicHostname ? {} : { host }), certPath, keyPath, ...(publicHostname ? { publicHostname } : {}) };
    }

    function publishedModelIds(ids, models) {
      const modelIds = stringIds(ids);
      if (modelIds.length < 1 || modelIds.length > 128 || !modelIds.every((id) => models.some((model) => model.id === id && publishableModel(model)))) {
        throw new Error(t("选择 1–128 个已启用且正在运行的模型。"));
      }
      return modelIds;
    }

    function publishedApiInput(draft, models, { supportsCors, supportsPublicHostname, concurrencyLimits } = {}) {
      const tls = publishedTLSInput(draft, supportsPublicHostname);
      const port = Number(draft.port);
      if (!/^\d+$/.test(draft.port.trim()) || !Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) throw new Error(t("端口须为 0 或 1024–65535 的整数。"));
      const modelIds = publishedModelIds(draft.modelIds, models);
      const allowedOrigins = supportsCors ? normalizePublishedOrigins((draft.allowedOriginsText ?? "").split(/\r?\n/).map(line => line.trim()).filter(Boolean)) : [];
      const limitInput = (draft.concurrencyLimit ?? "").trim();
      let concurrencyLimit;
      if (concurrencyLimits && limitInput) {
        const { min, max } = concurrencyLimits;
        concurrencyLimit = Number(limitInput);
        if (!/^\d+$/.test(limitInput) || !Number.isSafeInteger(concurrencyLimit) || concurrencyLimit < min || concurrencyLimit > max) {
          throw new Error(t("并发请求上限须为 {}–{} 的整数。", min, max));
        }
      }
      return { ...tls, port, modelIds, ...(allowedOrigins.length ? { allowedOrigins } : {}),
        ...(concurrencyLimit ? { concurrencyLimit } : {}) };
    }

    /** Shared external store: sidebar, panel and background polling have one owner. */
    function createController(runtime = {}) {
      const fetcher = runtime.fetch || globalThis.fetch.bind(globalThis);
      const later = runtime.setTimeout || globalThis.setTimeout.bind(globalThis);
      const cancel = runtime.clearTimeout || globalThis.clearTimeout.bind(globalThis);
      const now = runtime.now || Date.now;
      const Abort = runtime.AbortController || globalThis.AbortController;
      const listeners = new Set();
      const requests = new Set();
      const testRequests = new Map();
      let state = { data: null, loading: true, error: "", actionError: "", notice: "", selectedId: null, selectedBackend: null, drafts: {}, settingsDraft: null, busy: null, logs: {}, logErrors: {}, remoteProcesses: {}, tests: {}, resourceEstimates: {}, resourcePending: {}, resourceErrors: {}, runtimePreview: null, updatedAt: 0,
        deployments: null, deploymentsLoading: false, deploymentsSupported: null, deploymentsError: "", deploymentsUpdatedAt: 0, deploymentActionErrors: {}, deploymentNotice: "", deploymentResults: {},
        endpointDiscovery: null, assetManager: null, launchEditors: {}, directoryScan: null, engineRemoval: null, remoteInventories: {},
        managedDirectory: { draft: null, error: "" },
        modelDownloads: { url: "", network: "dual", jobs: [], plan: null, pending: null, loading: false, listError: null, actionError: null },
        engineSetup: { catalog: null, jobs: [], plan: null, loading: false, error: "" }, recommendations: { sources: null, checked: null, loading: false, error: "", notice: "" },
        sourceDraft: null, sourceFetchDraft: { revision: "", sha256: "" }, sourceHardware: null, sourceProfiles: [], sourceJobs: [], sourceLoading: false, sourceSupported: null, sourceError: "", sourceActionError: "", sourceRetryPlanId: null, sourceNotice: "", sourceUpdatedAt: 0, sourcePlan: null, sourceSelectedId: null, sourceLogs: {}, sourceLogErrors: {} };
      let disposed = false, started = false, timer = null, inflight = null, statusAbort = null, revision = 0, logModel = null;
      let deploymentsInflight = null, deploymentsAbort = null, deploymentsRevision = 0, deploymentsWatchers = 0;
      let sourceInflight = null, sourceRevision = 0, sourceWatchers = 0, discoveryRevision = 0, discoveryAbort = null;
      let discoveryKey = "", managedDirectoryRevision = 0;
      let assetRequest = null, engineRemovalRequest = null;
      let settingsWatchers = 0, engineSetupInflight = null, engineSetupRevision = 0, recommendationsInflight = null;
      let modelDownloadWatchers = 0, modelDownloadTimer = null, modelDownloadList = null, modelDownloadPreview = null;
      const sourceLogRevisions = new Map();
      const logRevisions = new Map();
      const resourceRequests = new Map();
      const resourceRevisions = new Map();
      const launchRequests = new Map(), launchTimers = new Map();
      const emit = (patch) => {
        if (disposed) return;
        state = { ...state, ...patch };
        for (const listener of listeners) listener();
      };
      const models = () => state.data?.models || [];
      const modelById = (id) => models().find((model) => model.id === id);

      async function request(path, body, settings = {}) {
        const key = body?.patch?.apiKey ?? body?.node?.apiKey ?? body?.model?.apiKey ?? body?.apiKey;
        const sensitive = typeof key === "string" && key.length > 0;
        const controller = settings.controller || new Abort();
        requests.add(controller);
        const timeout = settings.long ? null : later(() => controller.abort(), settings.timeoutMs ?? 15000);
        try {
          const response = await fetcher(API + path, {
            method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal,
            headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          let payload;
          try { payload = await response.json(); } catch { const error = new Error(t("服务返回了无效响应（HTTP {}）。", response.status)); error.status = response.status; throw error; }
          if (!response.ok || payload?.error || payload?.ok === false) {
            const code = payload?.error?.code;
            const message = text(payload?.error?.message || payload?.error || payload?.message);
            const safeMessage = sensitive ? message.split(key).join("[hidden]") : message;
            const error = new Error((owns(KEY_RECONFIRM, code) ? KEY_RECONFIRM[code] : t(safeMessage)) || t("请求失败（HTTP {}）。", response.status));
            error.code = code;
            error.status = response.status;
            if (!sensitive) error.details = payload?.error?.details;
            throw error;
          }
          if (!payload || typeof payload !== "object") throw new Error(t("服务返回的数据格式无效。"));
          return payload;
        } catch (error) {
          if (controller.signal.aborted) throw new Error(settings.long ? t("已取消等待模型响应。") : t("请求已取消或超时，请重试。"));
          if (path !== "/status" && ["MANAGED_STORAGE_REQUIRED", "MANAGED_STORAGE_CHANGED"].includes(error.code)) void refresh(true);
          throw error;
        } finally {
          requests.delete(controller);
          if (timeout !== null) cancel(timeout);
        }
      }

      let preferredLanguage = "zh";
      let loadingEnglish;
      async function setLanguage(language) {
        if (disposed) return;
        const next = typeof language === "string" && language && !/^zh(?:-|$)/i.test(language) ? "en" : "zh";
        preferredLanguage = next;
        if (next === "en" && !englishMessages) {
          loadingEnglish ??= request("/locale/en").then((messages) => {
            if (typeof messages["本地推理 · LocalInfer"] === "string" && Object.values(messages).every((value) => typeof value === "string")) {
              englishMessages = messages;
            }
          }).catch(() => { /* A temporarily unavailable catalog leaves the Chinese UI usable. */ }).finally(() => { loadingEnglish = null; });
          await loadingEnglish;
        }
        if (!disposed && preferredLanguage === next && next !== uiLanguage && (next === "zh" || englishMessages)) {
          uiLanguage = next;
          emit({ language: next });
        }
      }

      function requireManagedDirectory() {
        if (managedDirectoryPath(state.data) === "") throw new Error(t(managedDirectoryRequired));
      }

      function resetManagedPlans(data) {
        if (managedDirectoryPath(data) === managedDirectoryPath(state.data)) return null;
        ++managedDirectoryRevision;
        const previewing = state.modelDownloads.pending?.action === "preview";
        if (previewing) cancelModelDownloadPreview();
        return {
          modelDownloads: { ...state.modelDownloads, plan: null, ...(previewing ? { pending: null } : {}) },
          ...(state.engineSetup.plan?.usesManagedDirectory ? { engineSetup: { ...state.engineSetup, plan: null } } : {}),
          sourcePlan: null, sourceRetryPlanId: null,
        };
      }

      function adopt(payload) {
        if (!Array.isArray(payload.models) || !Array.isArray(payload.schema)) throw new Error(t("状态响应缺少 models 或 schema。"));
        const validModels = payload.models.filter((model) => model && typeof model.id === "string");
        const data = { ...payload, models: validModels.filter((model) => model.archived !== true), archivedModels: [...(Array.isArray(payload.archivedModels) ? payload.archivedModels : []), ...validModels.filter((model) => model.archived === true)], schema: payload.schema };
        if (owns(payload, "publishedApi")) data.publishedApi = publishedApiStatus(payload.publishedApi);
        const drafts = { ...state.drafts };
        for (const model of data.models) {
          const next = makeDraft(model), previous = drafts[model.id];
          drafts[model.id] = !previous || !dirty(previous)
            ? { value: next, base: copy(next), conflict: false }
            : { ...previous, conflict: stable(next) !== stable(previous.base) };
        }
        const selectedBackend = backendVisible(data, state.selectedBackend) ? state.selectedBackend : null;
        const candidates = visibleModels(data).filter((model) => !selectedBackend || backendId(model) === selectedBackend);
        const selectedId = candidates.some((model) => model.id === state.selectedId) ? state.selectedId
          : candidates.some((model) => model.id === data.activeModelId) ? data.activeModelId : candidates[0]?.id || null;
        const settings = makeSettingsDraft(data);
        const settingsDraft = dirty(state.settingsDraft) ? state.settingsDraft : { value: settings, base: copy(settings) };
        const planReset = resetManagedPlans(data);
        emit({ data, drafts, settingsDraft, selectedBackend, selectedId, loading: false, error: state.actionError || "", updatedAt: now(), ...planReset });
        if (planReset && (state.engineSetup.catalog || engineSetupInflight)) void refreshEngineSetup(true);
      }

      function refresh(force = false) {
        if (disposed) return Promise.resolve(false);
        if (inflight && !force) return inflight;
        if (statusAbort) statusAbort.abort();
        const current = ++revision;
        const controller = new Abort();
        statusAbort = controller;
        const operation = request("/status", undefined, { controller }).then((payload) => {
          if (current !== revision || disposed) return false;
          adopt(payload);
          return true;
        }).catch((error) => {
          if (current === revision && !disposed) emit({ loading: false, error: error.message || t("无法连接本地推理服务。") });
          return false;
        }).finally(() => { if (current === revision) inflight = null; });
        inflight = operation;
        return operation;
      }

      async function publishedApiAction(operation, draft) {
        const current = state.data?.publishedApi;
        const starting = operation === "start";
        const checkingTLS = operation === "check-tls";
        const rotating = operation === "rotate-key";
        const reloading = operation === "reload-tls";
        const updatingModels = operation === "update-models";
        const draining = operation === "drain-stop";
        const stopping = operation === "stop" || draining;
        const sessionBound = rotating || reloading || updatingModels || draining || (stopping && current?.canStopBySession === true);
        if (disposed || state.busy || current?.status !== (starting || checkingTLS ? "stopped" : "running")) return null;
        if (checkingTLS && current.supportsTLSCheck !== true) return null;
        if (draining && !current.drainStopSeconds) return null;
        if (rotating && !publishedApiCanRotate(current)) return null;
        if (reloading && !publishedApiCanReloadTLS(current)) return null;
        if (updatingModels && (!publishedApiCanUpdateModels(current) || current.modelRevision !== draft?.modelRevision)) return null;
        if (sessionBound && (!current.sessionId || current.sessionId !== draft?.sessionId)) return null;
        emit({ busy: { type: `published-api:${operation}` } });
        try {
          let input = sessionBound ? { sessionId: draft.sessionId } : {};
          if (starting) input = publishedApiInput(draft, models(), current);
          if (checkingTLS) input = publishedTLSInput(draft, current.supportsPublicHostname, true);
          if (updatingModels) input = { ...input, modelRevision: draft.modelRevision, modelIds: publishedModelIds(draft.modelIds, models()) };
          const response = await request("/published-api", { action: operation, ...input });
          if (checkingTLS) {
            const { name, tlsExpiresAt } = response.certificate ?? {};
            if (typeof name !== "string" || !name || typeof tlsExpiresAt !== "string" || !Number.isFinite(Date.parse(tlsExpiresAt))) {
              throw new Error(t("服务返回了无效的证书检查结果。"));
            }
            return { name, tlsExpiresAt };
          }
          const publishedApi = publishedApiStatus(response.publishedApi);
          if (!publishedApi || publishedApi.status !== (stopping ? "stopped" : "running") ||
              (rotating && (!publishedApi.sessionId || publishedApi.sessionId === input.sessionId)) ||
              ((reloading || updatingModels) && publishedApi.sessionId !== input.sessionId) ||
              (updatingModels && (publishedApi.modelRevision !== input.modelRevision + 1 || stable(publishedApi.modelIds) !== stable(input.modelIds)))) {
            throw new Error(t("服务返回了无效的对外推理 API 状态。"));
          }
          emit({ data: { ...state.data, publishedApi } });
          await refresh(true);
          if (stopping || reloading || updatingModels) return { ok: true };
          if (typeof response.apiKey !== "string" || !response.apiKey) {
            throw new Error(rotating ? t("请再次轮换以获取 API 密钥。") : t("服务已启动，请重新启动以获取 API 密钥。"));
          }
          return { identity: publishedApiIdentity(publishedApi), apiKey: response.apiKey };
        } catch (error) {
          if ((sessionBound && isPublishedApiSessionConflict(error)) || (updatingModels && isPublishedModelsConflict(error))) await refresh(true);
          throw error;
        } finally { emit({ busy: null }); }
      }

      function setModelDownloads(patch) {
        emit({ modelDownloads: { ...state.modelDownloads, ...patch } });
      }

      function cancelModelDownloadList() {
        if (modelDownloadTimer !== null) cancel(modelDownloadTimer);
        modelDownloadTimer = null;
        modelDownloadList?.abort();
        modelDownloadList = null;
      }

      async function refreshModelDownloads(showLoading = true) {
        const { pending } = state.modelDownloads;
        if (disposed || !modelDownloadWatchers || modelDownloadList || (pending && pending.action !== "preview")) return false;
        cancelModelDownloadList();
        const controller = modelDownloadList = new Abort();
        if (showLoading) setModelDownloads({ loading: true });
        try {
          const { jobs } = await request(MODEL_DOWNLOAD_PATH, undefined, { controller });
          if (disposed || modelDownloadList !== controller) return false;
          if (!Array.isArray(jobs)) throw new Error(t("下载状态响应缺少任务清单。"));
          setModelDownloads({ jobs: jobs.filter((job) => typeof job?.id === "string" && job.id), listError: null });
          return true;
        } catch (error) {
          if (!disposed && modelDownloadList === controller) setModelDownloads({ listError: modelDownloadError(error) });
          return false;
        } finally {
          if (modelDownloadList === controller) {
            modelDownloadList = null;
            if (showLoading) setModelDownloads({ loading: false });
            if (!disposed && modelDownloadWatchers && state.modelDownloads.jobs.some(modelDownloadActive)) {
              modelDownloadTimer = later(() => { modelDownloadTimer = null; void refreshModelDownloads(false); }, 1500);
            }
          }
        }
      }

      function cancelModelDownloadPreview() {
        modelDownloadPreview?.abort();
        modelDownloadPreview = null;
      }

      function watchModelDownloads() {
        if (disposed) return;
        if (++modelDownloadWatchers === 1) void refreshModelDownloads();
        let watching = true;
        return () => {
          if (!watching) return;
          watching = false;
          if (--modelDownloadWatchers) return;
          cancelModelDownloadList();
          const previewing = Boolean(modelDownloadPreview);
          if (previewing) cancelModelDownloadPreview();
          setModelDownloads({ loading: false, ...(previewing ? { pending: null } : {}) });
        };
      }

      function editModelDownload({ url = state.modelDownloads.url, network = state.modelDownloads.network }) {
        const current = state.modelDownloads;
        if (disposed || (current.pending && current.pending.action !== "preview") || (current.url === url && current.network === network)) return;
        cancelModelDownloadPreview();
        setModelDownloads({ url, network, plan: null, pending: null, actionError: null });
      }

      async function modelDownloadAction(action, id) {
        const { url, network, plan, pending, jobs } = state.modelDownloads;
        if (disposed || !modelDownloadWatchers || pending) return false;
        const previewing = action === "preview", starting = action === "start";
        if ((previewing || starting) && !managedDirectoryReady(state)) return false;
        let body;
        if (previewing) {
          if (!url.trim()) return false;
          body = { action, url: url.trim(), network };
        } else if (starting) {
          if (!plan || plan.id !== id) return false;
          body = { action, planId: id };
        } else {
          const job = jobs.find((row) => row.id === id);
          if (!job || modelDownloadJobAction(job) !== action) return false;
          body = { action, id };
        }
        const operation = { action, id };
        const controller = new Abort();
        if (previewing) modelDownloadPreview = controller;
        else cancelModelDownloadList();
        setModelDownloads({ pending: operation, actionError: null, ...(previewing ? { plan: null } : { loading: false }) });
        try {
          const response = await request(MODEL_DOWNLOAD_PATH, body, { controller, timeoutMs: previewing ? 50000 : undefined });
          if (disposed || state.modelDownloads.pending !== operation) return false;
          if (previewing) {
            const next = response.plan;
            if (typeof next?.id !== "string" || !next.id || !Array.isArray(next.files) || next.files.length !== next.filesTotal ||
                !Number.isSafeInteger(next.bytesTotal) || next.bytesTotal < 0 ||
                next.files.some((file) => typeof file?.path !== "string" || !Number.isSafeInteger(file.size) || file.size < 0)) {
              throw new Error(t("服务未返回含确切大小的下载预览。"));
            }
            setModelDownloads({ plan: next });
          } else {
            const job = response.job;
            if (typeof job?.id !== "string" || !job.id || (!starting && job.id !== id)) throw new Error(t("服务未返回有效的下载任务。"));
            const current = state.modelDownloads.jobs;
            setModelDownloads({
              jobs: current.some((row) => row.id === job.id) ? current.map((row) => row.id === job.id ? job : row) : [job, ...current],
              ...(starting ? { plan: null } : {}),
            });
          }
          return true;
        } catch (error) {
          if (!disposed && state.modelDownloads.pending === operation) setModelDownloads({ actionError: { ...modelDownloadError(error), ...operation } });
          return false;
        } finally {
          if (!disposed && state.modelDownloads.pending === operation) {
            if (previewing) modelDownloadPreview = null;
            setModelDownloads({ pending: null });
            if (!previewing) void refreshModelDownloads(false);
          }
        }
      }

      function adoptDeployments(payload) {
        if (!payload || !Array.isArray(payload.models)) throw new Error(t("部署响应缺少 models 数组。"));
        const seen = new Set();
        const models = payload.models.filter((model) => model && typeof model.id === "string" && model.id && !seen.has(model.id) && seen.add(model.id));
        const topology = payload.topology || {};
        emit({ deployments: { ...payload, models, topology: { ...topology, nodes: Array.isArray(topology.nodes) ? topology.nodes.filter((node) => node && typeof node === "object") : [], links: Array.isArray(topology.links) ? topology.links.filter((link) => link && typeof link === "object") : [] } }, deploymentsLoading: false, deploymentsError: "", deploymentsUpdatedAt: now() });
      }

      function refreshDeployments(force = false) {
        if (disposed || (!force && state.deploymentsSupported === false)) return Promise.resolve(false);
        if (deploymentsInflight && !force) return deploymentsInflight;
        deploymentsAbort?.abort();
        const current = ++deploymentsRevision, controller = new Abort();
        deploymentsAbort = controller;
        emit({ deploymentsLoading: true });
        const operation = request("/deployments", undefined, { controller }).then((payload) => {
          if (disposed || current !== deploymentsRevision) return false;
          adoptDeployments(payload);
          emit({ deploymentsSupported: true });
          return true;
        }).catch((error) => {
          if (disposed || current !== deploymentsRevision) return false;
          const unsupported = error.status === 404 || error.status === 405;
          emit({ deploymentsLoading: false, deploymentsSupported: unsupported ? false : state.deploymentsSupported, deploymentsError: unsupported ? "" : error.message || t("无法读取双机部署状态。") });
          return false;
        }).finally(() => { if (current === deploymentsRevision) deploymentsInflight = null; });
        deploymentsInflight = operation;
        return operation;
      }

      async function refreshSources(force = false) {
        if (disposed || (!force && state.sourceSupported === false)) return false;
        if (sourceInflight && !force) return sourceInflight;
        const current = ++sourceRevision;
        emit({ sourceLoading: true });
        const operation = Promise.allSettled([request("/hardware"), request("/source-builds/profiles"), request("/source-builds")]).then((results) => {
          if (disposed || current !== sourceRevision) return false;
          const patch = { sourceLoading: false, sourceUpdatedAt: now() }, errors = [];
          if (results[0].status === "fulfilled") patch.sourceHardware = results[0].value.hardwareProfile || results[0].value.hardware || results[0].value;
          if (results[1].status === "fulfilled") {
            if (!Array.isArray(results[1].value.profiles)) errors.push(t("源码项目响应缺少 profiles 数组。"));
            else patch.sourceProfiles = results[1].value.profiles;
          }
          if (results[2].status === "fulfilled") {
            if (!Array.isArray(results[2].value.jobs)) errors.push(t("构建响应缺少 jobs 数组。"));
            else {
              patch.sourceJobs = results[2].value.jobs;
              if (!state.sourceSelectedId) patch.sourceSelectedId = patch.sourceJobs[0]?.id || null;
            }
          }
          for (const result of results) if (result.status === "rejected") errors.push(result.reason.message || t("无法读取源码构建状态。"));
          patch.sourceSupported = !results.slice(1).every((result) => result.status === "rejected" && [404, 405].includes(result.reason.status));
          patch.sourceError = state.sourceActionError || (patch.sourceSupported === false ? t("当前服务尚未提供源码构建 API。") : errors.join("\n"));
          emit(patch);
          return !errors.length;
        }).finally(() => { if (current === sourceRevision) sourceInflight = null; });
        sourceInflight = operation;
        return operation;
      }

      async function refreshSourceLogs(id = state.sourceSelectedId) {
        if (!id || disposed) return false;
        const current = (sourceLogRevisions.get(id) || 0) + 1;
        sourceLogRevisions.set(id, current);
        const previous = state.sourceLogs[id], after = previous?.cursor || 0;
        try {
          const payload = await request("/source-builds?id=" + encodeURIComponent(id) + "&after=" + after + "&limit=100");
          if (disposed || current !== sourceLogRevisions.get(id)) return false;
          const output = Array.isArray(payload.logs) ? { entries: payload.logs } : payload.logs || payload;
          if (!Array.isArray(output.entries)) throw new Error(t("构建日志响应缺少 entries 数组。"));
          const entries = [...(state.sourceLogs[id]?.entries || []), ...output.entries].filter((entry, index, all) => entry.sequence == null || all.findIndex((item) => item.sequence === entry.sequence) === index).slice(-1000);
          emit({ ...(payload.job ? { sourceJobs: state.sourceJobs.map((job) => job.id === id ? payload.job : job) } : {}), sourceLogs: { ...state.sourceLogs, [id]: { entries, cursor: output.nextCursor ?? entries.at(-1)?.sequence ?? after, truncated: Boolean(previous?.truncated || output.truncated || entries.length >= 1000) } }, sourceLogErrors: { ...state.sourceLogErrors, [id]: "" } });
          return true;
        } catch (error) {
          if (!disposed && current === sourceLogRevisions.get(id)) emit({ sourceLogErrors: { ...state.sourceLogErrors, [id]: error.message } });
          return false;
        }
      }

      async function sourceAction(operation, perform) {
        if (disposed || state.busy) return false;
        emit({ busy: { type: "source:" + operation }, sourceError: "", sourceActionError: "", sourceRetryPlanId: null, sourceNotice: "" });
        try {
          await perform();
          return true;
        } catch (error) {
          const message = error.message || t("源码构建操作失败。");
          const rejectedBeforeQueue = operation === "start" && error.status === 503 && error.code === "BUILD_HISTORY_WRITE_FAILED";
          emit({ sourceError: message, sourceActionError: message, sourceRetryPlanId: rejectedBeforeQueue ? state.sourcePlan?.value.id : null });
          return false;
        } finally { emit({ busy: null }); }
      }

      function endpointDiscoveryFor(draft) {
        const discovery = state.endpointDiscovery;
        return discovery?.fingerprint === endpointFingerprint(draft) && discoveryKey === (credentialPatch(draft).apiKey || "") ? discovery : null;
      }

      function clearEndpointDiscovery() {
        ++discoveryRevision;
        discoveryAbort?.abort();
        discoveryAbort = null;
        discoveryKey = "";
        emit({ endpointDiscovery: null });
      }

      async function discoverEndpoint(draft) {
        const fingerprint = endpointFingerprint(draft), current = ++discoveryRevision;
        const key = credentialPatch(draft);
        discoveryKey = key.apiKey || "";
        discoveryAbort?.abort();
        const controller = new Abort(); discoveryAbort = controller;
        emit({ endpointDiscovery: { fingerprint, pending: true, error: "", result: null } });
        try {
          const result = await request("/backends", { action: "discover-endpoint", engineType: draft.engineType, baseUrl: draft.baseUrl.trim(), ...key }, { controller });
          if (disposed || current !== discoveryRevision) return false;
          if (!Array.isArray(result.models)) throw new Error(t("服务发现响应缺少 models 数组。"));
          emit({ endpointDiscovery: { fingerprint, pending: false, error: "", result } });
          return true;
        } catch (error) {
          if (!disposed && current === discoveryRevision) emit({ endpointDiscovery: { fingerprint, pending: false, error: error.message || t("无法发现服务模型。"), result: null } });
          return false;
        }
      }

      async function refreshLogs(id = logModel) {
        if (!id || disposed) return;
        const current = (logRevisions.get(id) || 0) + 1;
        logRevisions.set(id, current);
        try {
          const payload = await request("/logs?model=" + encodeURIComponent(id));
          if (disposed || logRevisions.get(id) !== current) return;
          if (!Array.isArray(payload.logs)) throw new Error(t("日志响应格式无效。"));
          const { status, pid } = payload.remoteProcess ?? {};
          const remoteProcess = ["running", "stopped"].includes(status)
            ? { status, pid: status === "running" && Number.isSafeInteger(pid) && pid > 0 ? pid : null }
            : null;
          const lines = payload.logs.map(text);
          if (Array.isArray(payload.remoteLogs)) {
            for (const line of payload.remoteLogs.slice(-80)) {
              if (typeof line === "string" && line.trim()) lines.push("[SSH] " + line);
            }
          }
          emit({ logs: { ...state.logs, [id]: lines },
            logErrors: { ...state.logErrors, [id]: text(payload.remoteProcessError) },
            remoteProcesses: { ...state.remoteProcesses, [id]: remoteProcess } });
        } catch (error) {
          if (logRevisions.get(id) === current && !disposed) {
            emit({ logErrors: { ...state.logErrors, [id]: error.message }, remoteProcesses: { ...state.remoteProcesses, [id]: null } });
          }
        }
      }

      const setAssetManager = (patch) => emit({ assetManager: { ...state.assetManager, ...patch } });

      async function inspectAssets(confirm = false) {
        const manager = state.assetManager;
        if (!manager || disposed || manager.pending === "delete" || confirm && (manager.remote || manager.pending || state.busy || !manager.selectedIds.length)) return false;
        const { kind, id, selectedIds, configAction } = manager;
        const includeShared = confirm && manager.assets.some((asset) => selectedIds.includes(asset.id) && canConfirmSharedAsset(asset, manager));
        // Keep the default archive request compatible with older servers.
        const configChoice = confirm && kind === "model" && configAction === "delete" ? { configAction } : {};
        assetRequest?.abort();
        const controller = new Abort();
        assetRequest = controller;
        setAssetManager({ pending: confirm ? "confirm" : "inspect", confirmation: null, error: "", ...(!confirm ? { assets: [], selectedIds: [], reason: null } : {}) });
        try {
          const result = await request("/assets", {
            kind, id, action: "inspect", ...(confirm ? { assetIds: selectedIds } : {}), ...(includeShared ? { includeShared: true } : {}), ...configChoice,
          }, { controller });
          if (assetRequest !== controller || disposed) return false;
          const { assets, confirmation } = result;
          if (result.kind !== kind || result.id !== id || !Array.isArray(assets) || assets.some((asset) => typeof asset?.id !== "string" || !asset.id || typeof asset.path !== "string" || !asset.path) || new Set(assets.map((asset) => asset.id)).size !== assets.length) {
            throw new Error(t("文件清单响应无效，请重新读取。"));
          }
          const reviewed = confirm ? selectedIds.map((assetId) => assets.find((asset) => asset.id === assetId)).filter((asset) => selectableAsset(asset, manager)) : [];
          const selected = reviewed.map((asset) => asset.id);
          const sharedImpactVerified = reviewed.every((asset) => {
            if (!canConfirmSharedAsset(asset, manager)) return true;
            const { sharedReferences } = asset;
            return includeShared && Array.isArray(sharedReferences) && sharedReferences.length > 0 &&
              sharedReferences.every((reference) => typeof reference?.name === "string" && reference.name.trim().length > 0);
          });
          const verified = confirm && sharedImpactVerified && typeof confirmation?.token === "string" && confirmation.token &&
            Array.isArray(confirmation.assetIds) && selected.length === selectedIds.length && stable([...confirmation.assetIds].sort()) === stable([...selected].sort()) &&
            (kind !== "model" || matchesAssetConfigReview(confirmation, configAction));
          setAssetManager({ assets, selectedIds: selected, pending: null, confirmation: verified ? confirmation : null,
            reason: result.reason || null, error: confirm && !verified ? t("所选文件无法确认删除，请重新检查清单。") : "" });
          return !confirm || Boolean(verified);
        } catch (error) {
          if (assetRequest === controller && !disposed) setAssetManager({ pending: null, error: error.message });
          return false;
        } finally {
          if (assetRequest === controller) assetRequest = null;
        }
      }

      function openAssets(kind, id) {
        const item = kind === "model" ? modelById(id) : kind === "runtime" ? state.data?.runtimes?.find((runtime) => runtime.id === id) : null;
        const remote = kind === "model" && sshManagedModel(item);
        if (kind === "model" && !localModelAssets(item) && !remote) return false;
        if (!item || disposed || state.assetManager?.pending === "delete") return false;
        emit({ assetManager: { kind, id, remote, name: item.name || id, assets: [], selectedIds: [], pending: null, confirmation: null, error: "", receipt: null,
          ...(kind === "model" && !remote ? { configAction: "archive" } : {}) } });
        return inspectAssets();
      }

      async function deleteAssets() {
        const manager = state.assetManager;
        if (!manager?.confirmation || manager.remote || manager.pending || state.busy || disposed) return false;
        const { kind, id, confirmation } = manager;
        if (confirmation.expiresAt && Date.parse(confirmation.expiresAt) <= now()) {
          setAssetManager({ confirmation: null, error: t("确认已过期，请重新核对所选文件。") });
          return false;
        }
        emit({ busy: { type: "assets:delete", id }, assetManager: { ...manager, pending: "delete", confirmation: null, receipt: null, error: "" } });
        try {
          const result = await request("/assets", { kind, id, action: "delete", assetIds: confirmation.assetIds, confirmation: confirmation.token }, { long: true });
          if (!Array.isArray(result.receipt?.items)) throw new Error(t("服务未返回删除回执，请刷新清单确认文件状态。"));
          const assets = state.assetManager.assets.map((asset) => result.receipt.items.some((item) => item.id === asset.id && ["deleted", "missing"].includes(item.status)) ? { ...asset, exists: false, eligible: false, reason: t("文件已不存在。") } : asset);
          setAssetManager({ receipt: result.receipt, assets, selectedIds: [] });
          await refresh(true);
          return result.receipt.status === "deleted";
        } catch (error) {
          setAssetManager({ error: error.message });
          return false;
        } finally {
          emit({ busy: null, assetManager: { ...state.assetManager, pending: null } });
        }
      }

      function setLaunch(id, changes, other = {}) {
        emit({ ...other, launchEditors: { ...state.launchEditors, [id]: { ...state.launchEditors[id], ...changes } } });
      }

      function cancelLaunchWork(id) {
        if (launchTimers.has(id)) cancel(launchTimers.get(id));
        launchTimers.delete(id);
        const request = launchRequests.get(id);
        launchRequests.delete(id);
        request?.abort();
      }

      async function launchAction(id, operation, { name, forStart = false } = {}) {
        const model = modelById(id), entry = state.drafts[id], editor = state.launchEditors[id];
        if (disposed || !launchAvailable(state.data, model, entry?.value) || state.busy && !forStart && operation !== "preview") return false;
        if (editor?.pending && editor.pending !== "preview" && !forStart) return false;
        if (operation === "preview" && editor?.input != null) return false;
        if (operation === "parse" && editor?.input == null) return false;
        if (operation.endsWith("-preset") && (!name?.trim() || name.trim().length > 80)) {
          setLaunch(id, { error: t("预设名称须为 1–80 个字符。") });
          return false;
        }
        cancelLaunchWork(id);
        const controller = new Abort(), fingerprint = stable(entry.value);
        launchRequests.set(id, controller);
        setLaunch(id, { pending: operation, error: "", notice: "" });
        try {
          const changesDraft = operation === "parse" || operation === "load-preset";
          const body = { id, action: operation };
          if (name) body.name = name.trim();
          if (["preview", "parse", "save-preset"].includes(operation)) {
            const schema = modelSchema(state.data, model, entry.value.engineType);
            body.patch = sshManagedModel(model) ? buildRemoteModelPatch(entry.value, schema) : buildPatch(entry.value, schema);
          }
          if (operation === "parse") body.script = editor.input;
          if (operation === "save-preset") {
            const script = displayedScript(model, entry, editor);
            if (script) body.script = script;
          }
          const result = await request("/launch", body, { controller, long: sshManagedModel(model) });
          if (disposed || launchRequests.get(id) !== controller) return false;
          if (stable(state.drafts[id]?.value) !== fingerprint) throw new Error(t("可视参数已变化，请重试。"));
          if (operation !== "delete-preset" && (typeof result.script !== "string" || !result.script.trim())) throw new Error(t("服务未返回可用的启动脚本。"));
          if (changesDraft && (!result.patch || typeof result.patch !== "object" || Array.isArray(result.patch))) throw new Error(t("服务未返回解析后的可视参数。"));
          const value = changesDraft ? applyLaunchPatch(entry.value, result.patch) : entry.value;
          const other = changesDraft ? { drafts: { ...state.drafts, [id]: { ...state.drafts[id], value } } } : {};
          if (Array.isArray(result.presets)) other.data = { ...state.data, models: state.data.models.map((row) => row.id === id ? { ...row, launchPresets: result.presets } : row) };
          setLaunch(id, {
            ...(changesDraft ? { input: null } : {}),
            ...(changesDraft ? { staged: true } : {}),
            ...(operation !== "delete-preset" ? { view: { script: result.script, fingerprint: stable(value) } } : {}),
            notice: { parse: t("已同步可视参数。"), "save-preset": t("已保存启动预设。"), "load-preset": t("已恢复脚本和可视参数。"), "delete-preset": t("已删除启动预设。") }[operation] || "",
          }, other);
          return true;
        } catch (error) {
          if (!disposed && launchRequests.get(id) === controller) setLaunch(id, { error: error.message });
          return false;
        } finally {
          if (launchRequests.get(id) === controller) {
            launchRequests.delete(id);
            setLaunch(id, { pending: null });
          }
        }
      }

      function scheduleLaunchPreview(id) {
        const editor = state.launchEditors[id];
        if (!editor?.open || launchLocked(editor)) return;
        cancelLaunchWork(id);
        if (editor.pending || editor.error || editor.notice) setLaunch(id, { pending: null, error: "", notice: "" });
        if (!launchAvailable(state.data, modelById(id), state.drafts[id]?.value)) return;
        launchTimers.set(id, later(() => {
          launchTimers.delete(id);
          if (state.launchEditors[id]?.open) void launchAction(id, "preview");
        }, 250));
      }

      function editDraft(id, patch) {
        const entry = state.drafts[id];
        if (!entry || launchLocked(state.launchEditors[id])) return;
        const value = { ...entry.value, ...patch };
        const next = { ...entry, value };
        if (entry.credential?.apiKey && connectionOrigin(value.baseUrl) !== connectionOrigin(entry.value.baseUrl)) {
          next.credential = { ...entry.credential, apiKey: "" };
        }
        emit({ drafts: { ...state.drafts, [id]: next } });
        scheduleLaunchPreview(id);
      }

      async function saveDirect(id) {
        const entry = state.drafts[id], editor = state.launchEditors[id];
        if (!entry) throw new Error(t("请先选择模型。"));
        if (launchLocked(editor)) throw new Error(t("请先解析启动脚本，或从可视参数重新生成。"));
        const submitted = copy(entry.value), model = modelById(id);
        if (endpointKeyNeedsReview(model, entry)) throw new Error(KEY_RECONFIRM.ENDPOINT_KEY_RECONFIRM_REQUIRED);
        const key = endpointModel(submitted) ? credentialPatch(entry.credential) : {};
        const schema = modelSchema(state.data, model, submitted.engineType);
        const remote = sshManagedModel(model);
        let patch;
        if (remote) {
          patch = buildRemoteModelPatch(submitted, schema);
          if (patch.port === Number(entry.base.port)) delete patch.port;
        } else {
          patch = buildPatch(submitted, schema);
        }
        await request("/configure", { id, patch: { ...patch, ...key } });
        const value = remote ? { ...submitted, ...patch, port: text(patch.port ?? model.port ?? submitted.port) }
          : { ...submitted, ...makeDraft({ ...patch, id }) };
        const latest = state.drafts[id];
        if (latest) {
          const next = { base: copy(value), value: stable(latest.value) === stable(submitted) ? value : latest.value, conflict: false };
          if (latest.credential !== entry.credential && latest.credential) next.credential = latest.credential;
          emit({ drafts: { ...state.drafts, [id]: next } });
        }
        if (editor) {
          cancelLaunchWork(id);
          setLaunch(id, { staged: false, view: null, pending: null, error: "", notice: "" });
        }
      }

      async function startDirect(id) {
        const editor = state.launchEditors[id];
        const model = modelById(id);
        if (launchAvailable(state.data, model, state.drafts[id]?.value) && (editor?.staged || editor?.input != null)) {
          if (editor.input != null && !await launchAction(id, "parse", { forStart: true })) throw new Error(state.launchEditors[id]?.error || t("启动脚本尚未解析。"));
          let script = displayedScript(model, state.drafts[id], state.launchEditors[id]);
          if (!script && await launchAction(id, "preview", { forStart: true })) script = displayedScript(model, state.drafts[id], state.launchEditors[id]);
          if (!script) throw new Error(state.launchEditors[id]?.error || t("无法生成启动脚本。"));
          const draft = state.drafts[id].value;
          const schema = modelSchema(state.data, model, draft.engineType), ssh = sshManagedModel(model);
          const patch = ssh ? buildRemoteModelPatch(draft, schema) : buildPatch(draft, schema);
          await request("/start", { id, script, patch }, { long: ssh || preparesEngram(draft) });
          return;
        }
        if (dirty(state.drafts[id])) await saveDirect(id);
        await request("/start", { id }, { long: sshManagedModel(model) || preparesEngram(state.drafts[id]?.value) });
      }

      function setRemoteInventory(node, patch) {
        const previous = remoteInventoryFor(state, node);
        const inventory = { ...previous, scope: remoteInventoryScope(node), ...patch };
        emit({ remoteInventories: { ...state.remoteInventories, [node.id]: inventory } });
      }

      async function remoteInventoryAction(id, operation, perform) {
        if (state.busy || disposed) return false;
        const node = state.data?.nodes?.find((item) => item.id === id);
        if (!remoteInventorySupported(node) || node.enabled === false) return false;
        emit({ busy: { type: "node:" + operation, id } });
        setRemoteInventory(node, { error: "" });
        try {
          await perform(node);
          return true;
        } catch (error) {
          setRemoteInventory(node, { error: error.message || t("远端节点操作失败。") });
          return false;
        } finally {
          emit({ busy: null });
        }
      }

      async function action(type, id, perform, notice, scope = "status") {
        if (state.busy || disposed) return false;
        const deployment = scope === "deployment";
        emit({ busy: { type, id }, ...(deployment ? { deploymentNotice: "", deploymentActionErrors: { ...state.deploymentActionErrors, [id]: "" } } : { notice: "", error: "", actionError: "" }) });
        try {
          await perform();
          if (deployment) await refreshDeployments(true);
          else { await refresh(true); if (logModel) await refreshLogs(logModel); }
          emit(deployment ? { deploymentNotice: notice } : { notice });
          return true;
        } catch (error) {
          const message = error.message || t("操作失败，请重试。");
          emit(deployment ? { deploymentActionErrors: { ...state.deploymentActionErrors, [id]: message } } : { error: message, actionError: message });
          return false;
        } finally { emit({ busy: null }); }
      }

      async function test(id, prompt, maxTokens) {
        if (testRequests.has(id) || disposed) return false;
        if (!prompt.trim()) { emit({ tests: { ...state.tests, [id]: { ...state.tests[id], error: t("请输入测试提示词。") } } }); return false; }
        const tokens = Number(maxTokens);
        if (!Number.isInteger(tokens) || tokens < 1) { emit({ tests: { ...state.tests, [id]: { ...state.tests[id], error: t("生成上限须为正整数。") } } }); return false; }
        const controller = new Abort();
        testRequests.set(id, controller);
        emit({ tests: { ...state.tests, [id]: { ...state.tests[id], pending: true, error: "", startedAt: now() } } });
        try {
          const payload = await request("/test", { id, prompt: prompt.trim(), maxTokens: tokens }, { long: true, controller });
          const result = payload.result || payload;
          const elapsed = now() - (state.tests[id]?.startedAt || now());
          emit({ tests: { ...state.tests, [id]: { pending: false, error: "", result: { text: text(result.text ?? result.content ?? result.output), reasoning: text(result.reasoning ?? result.reasoning_content), metrics: result.metrics || payload.metrics || {} }, elapsed } } });
          return true;
        } catch (error) {
          emit({ tests: { ...state.tests, [id]: { ...state.tests[id], pending: false, error: error.message || t("测试失败。") } } });
          return false;
        } finally { testRequests.delete(id); }
      }

      async function estimate(id) {
        const entry = state.drafts[id];
        if (!entry || disposed) return false;
        const current = (resourceRevisions.get(id) || 0) + 1;
        resourceRevisions.set(id, current);
        resourceRequests.get(id)?.abort();
        const controller = new Abort();
        resourceRequests.set(id, controller);
        emit({ resourcePending: { ...state.resourcePending, [id]: true } });
        try {
          const patch = buildPatch(entry.value, modelSchema(state.data, modelById(id), entry.value.engineType));
          const payload = await request("/resources", { id, patch }, { controller });
          if (resourceRevisions.get(id) !== current || disposed) return false;
          emit({ resourceEstimates: { ...state.resourceEstimates, [id]: { value: payload.resources || payload, fingerprint: stable(entry.value) } }, resourceErrors: { ...state.resourceErrors, [id]: "" } });
          return true;
        } catch (error) {
          if (resourceRevisions.get(id) === current && !disposed) emit({ resourceErrors: { ...state.resourceErrors, [id]: error.message } });
          return false;
        } finally {
          if (resourceRevisions.get(id) === current) { resourceRequests.delete(id); emit({ resourcePending: { ...state.resourcePending, [id]: false } }); }
        }
      }

      const setSetup = (patch) => emit({ engineSetup: { ...state.engineSetup, ...patch } });
      const setRecommendations = (patch) => emit({ recommendations: { ...state.recommendations, ...patch } });
      const setEngineRemoval = (patch) => emit({ engineRemoval: { ...state.engineRemoval, ...patch } });

      function refreshEngineSetup(force = false) {
        if (disposed) return Promise.resolve(false);
        if (engineSetupInflight && !force) return engineSetupInflight;
        const current = ++engineSetupRevision;
        setSetup({ loading: true });
        engineSetupInflight = request("/engine-setup").then(({ catalog, jobs }) => {
          if (current !== engineSetupRevision || disposed) return false;
          if (!Array.isArray(catalog?.backends) || !Array.isArray(jobs)) throw new Error(t("引擎安装响应缺少后端或任务清单。"));
          setSetup({ catalog, jobs, loadError: "" });
          return true;
        }).catch((error) => { if (current === engineSetupRevision) setSetup({ loadError: error.message }); return false; })
          .finally(() => { if (current === engineSetupRevision) { engineSetupInflight = null; setSetup({ loading: false }); } });
        return engineSetupInflight;
      }

      function refreshRecommendations() {
        if (disposed) return Promise.resolve(false);
        if (recommendationsInflight) return recommendationsInflight;
        setRecommendations({ loading: true });
        recommendationsInflight = request("/recommendations").then(({ sources }) => {
          if (!Array.isArray(sources)) throw new Error(t("推荐配置响应缺少来源清单。"));
          setRecommendations({ sources, loadError: "" });
          return true;
        }).catch((error) => { setRecommendations({ loadError: error.message }); return false; })
          .finally(() => { recommendationsInflight = null; setRecommendations({ loading: false }); });
        return recommendationsInflight;
      }

      function refreshSettingsWorkspace() {
        return Promise.all([refreshEngineSetup(), refreshRecommendations()]);
      }

      async function settingsAction(scope, operation, setSection, perform) {
        if (state.busy || disposed) return false;
        emit({ busy: { type: scope + ":" + operation } });
        setSection({ error: "", notice: "" });
        try { await perform(); return true; }
        catch (error) { setSection({ error: error.message }); return false; }
        finally { emit({ busy: null }); }
      }

      const setManagedDirectory = (patch) => emit({ managedDirectory: { ...state.managedDirectory, ...patch } });

      async function saveManagedDirectory() {
        const saved = managedDirectoryPath(state.data);
        const path = (state.managedDirectory.draft ?? saved)?.trim();
        if (saved === null || path === saved || state.modelDownloads.pending?.action === "start") return false;
        return settingsAction("managed-directory", "save", setManagedDirectory, async () => {
          if (!validManagedDirectory(path)) throw new Error(t(managedDirectoryInvalid));
          const result = await request("/settings", { managedDirectory: path });
          if (!await refresh(true) && !disposed) {
            // The settings write succeeded even if the status refresh failed.
            const data = { ...state.data, managedStorage: { ...state.data.managedStorage, path: managedDirectoryPath(result) ?? path } };
            const planReset = resetManagedPlans(data);
            emit({ data, ...planReset });
            if (planReset && (state.engineSetup.catalog || engineSetupInflight)) void refreshEngineSetup(true);
          }
          setManagedDirectory({ draft: null });
        });
      }

      async function engineSetupAction(operation, input, reviewedPlanId) {
        return settingsAction("engine-setup", operation, setSetup, async () => {
          if (operation === "plan") {
            const usesManagedDirectory = engineSetupUsesManagedDirectory(input?.method, input?.source);
            if (usesManagedDirectory) requireManagedDirectory();
            const directoryRevision = managedDirectoryRevision;
            const fingerprint = stable(input);
            if (input?.source === "archive" && fingerprint !== currentArchivePlanFingerprint(state.engineSetup)) {
              throw new Error(t("请核对当前归档选项。缺少归档时填写本机绝对目录。"));
            }
            setSetup({ plan: null });
            const { plan } = await request("/engine-setup", { action: "plan", plan: input }, { long: true });
            if (usesManagedDirectory && directoryRevision !== managedDirectoryRevision) throw new Error(t(managedDirectoryChanged));
            if (!plan?.id) throw new Error(t("服务没有返回引擎计划。"));
            setSetup({ plan: { data: plan, fingerprint, source: input.source, usesManagedDirectory } });
            return;
          }
          const plan = state.engineSetup.plan;
          if (operation === "start") {
            if (!plan || plan.fingerprint !== input || plan.data.canStart !== true ||
                (reviewedPlanId && plan.data.id !== reviewedPlanId) ||
                (plan.source === "archive" && plan.fingerprint !== currentArchivePlanFingerprint(state.engineSetup))) {
              throw new Error(t("请先检查当前选项的安装或编译计划。"));
            }
            if (plan.usesManagedDirectory) requireManagedDirectory();
            if (plan.data.expiresAt && Date.parse(plan.data.expiresAt) <= now()) throw new Error(t("计划已过期，请重新生成。"));
          }
          const body = operation === "start" ? { action: "start", planId: plan.data.id, register: true } : { action: operation, id: input };
          const result = await request("/engine-setup", body, { long: true });
          if (result.job?.id) {
            const jobs = [result.job, ...state.engineSetup.jobs.filter((job) => job.id !== result.job.id)];
            setSetup({ jobs, selectedJobId: result.job.id, ...(operation === "start" ? { plan: null } : {}) });
          }
          if (operation === "register-runtime" || result.job?.registeredRuntimeId || result.job?.registration?.status === "ready") await refresh(true);
          await refreshEngineSetup(true);
        });
      }

      async function recommendationAction(operation, input) {
        return settingsAction("recommendations", operation, setRecommendations, async () => {
          if (operation === "check") {
            setRecommendations({ checked: null });
            const checked = await request("/recommendations", { action: operation, ...input }, { long: true });
            if (!checked.revision || !Array.isArray(checked.profiles) || checked.source?.id !== input.id) throw new Error(t("服务没有返回此来源的版本与推荐配置。"));
            setRecommendations({ checked: { ...checked, modelId: input.modelId || "" } });
            return;
          }
          if (operation === "apply") {
            const { checked } = state.recommendations;
            if (!checked || checked.source.id !== input.id || !checked.modelId || checked.modelId !== input.modelId || input.revision !== checked.revision || !checked.profiles.some((profile) => profile.id === input.entryId && profile.compatible === true)) throw new Error(t("请为这个模型重新检查兼容的推荐配置。"));
            const result = await request("/recommendations", { action: operation, ...input }, { long: true });
            setRecommendations({ notice: result.presetName ? t("启动预设已保存 · ") + result.presetName : t("启动预设已保存。") });
            await refresh(true);
            return;
          }
          const result = await request("/recommendations", { action: operation, ...input });
          if (!Array.isArray(result.sources)) throw new Error(t("服务未返回更新后的来源列表。"));
          setRecommendations({ sources: result.sources, checked: null, savedId: result.source?.id || null, notice: operation === "upsert" ? t("来源已保存。") : t("来源已移除。") });
        });
      }

      async function inspectEngineRemoval(review = false) {
        const removal = state.engineRemoval;
        if (!removal || disposed || state.busy || review && !removal.runtimeIds.length) return false;
        engineRemovalRequest?.abort();
        const controller = new Abort();
        engineRemovalRequest = controller;
        setEngineRemoval({ pending: review ? "review" : "inspect", confirmation: null, error: "" });
        try {
          const { backendId, runtimeIds, includeModels } = removal;
          const result = await request("/engine-management", { action: "inspect", backendId, ...(review ? { runtimeIds, includeModels } : {}) }, { controller });
          if (engineRemovalRequest !== controller || disposed) return false;
          if (result.backendId !== backendId || !Array.isArray(result.runtimes) || !Array.isArray(result.models)) throw new Error(t("服务未返回此后端的移除清单。"));
          const { confirmation } = result;
          const valid = review && typeof confirmation?.token === "string" && confirmation.token && confirmation.includeModels === includeModels && Array.isArray(confirmation.runtimeIds) && stable([...confirmation.runtimeIds].sort()) === stable([...runtimeIds].sort());
          setEngineRemoval({ data: result, confirmation: valid ? confirmation : null, pending: null });
          return !review || Boolean(valid);
        } catch (error) {
          if (engineRemovalRequest === controller && !disposed) setEngineRemoval({ pending: null, error: error.message });
          return false;
        } finally {
          if (engineRemovalRequest === controller) engineRemovalRequest = null;
        }
      }

      async function removeEngine() {
        const removal = state.engineRemoval;
        if (!removal?.confirmation || removal.pending || state.busy || disposed) return false;
        const { backendId, confirmation } = removal;
        if (confirmation.expiresAt && Date.parse(confirmation.expiresAt) <= now()) {
          setEngineRemoval({ confirmation: null, error: t("确认已过期，请重新核对。") });
          return false;
        }
        setEngineRemoval({ confirmation: null, pending: "remove", receipt: null });
        return settingsAction("engine-removal", "remove", setEngineRemoval, async () => {
          try {
            const result = await request("/engine-management", { action: "remove", backendId, runtimeIds: confirmation.runtimeIds, includeModels: confirmation.includeModels, confirmation: confirmation.token }, { long: true });
            if (!result.receipt) throw new Error(t("服务未返回引擎移除回执，请刷新后端状态。"));
            setEngineRemoval({ receipt: result.receipt, runtimeIds: [], data: result });
            await refresh(true);
          } finally { setEngineRemoval({ pending: null }); }
        });
      }

      async function tick() {
        if (deploymentsWatchers) void refreshDeployments();
        if (sourceWatchers) { void refreshSources(); if (state.sourceSelectedId) void refreshSourceLogs(); }
        if (settingsWatchers && state.engineSetup.jobs.some((job) => ["queued", "running", "registering"].includes(job.status) || job.registration?.status === "pending")) void refreshEngineSetup();
        await refresh();
        if (logModel) await refreshLogs(logModel);
        if (started && !disposed) timer = later(tick, runtime.pollMs || 2500);
      }

      return {
        getSnapshot: () => state,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        setLanguage,
        start() { if (!started && !disposed) { started = true; void tick(); } },
        refresh,
        refreshLogs,
        refreshDeployments,
        refreshSources,
        refreshSourceLogs,
        watchModelDownloads,
        refreshModelDownloads,
        editModelDownload,
        modelDownloadAction,
        editSourceDraft(sourceDraft) { emit({ sourceDraft }); },
        editSourceFetchDraft(sourceFetchDraft) { emit({ sourceFetchDraft }); },
        watchSources() { sourceWatchers++; void refreshSources(); let watching = true; return () => { if (watching) { watching = false; sourceWatchers--; } }; },
        selectSourceJob(id) { if (state.sourceJobs.some((job) => job.id === id)) { emit({ sourceSelectedId: id }); void refreshSourceLogs(id); } },
        planSourceBuild(input) { return sourceAction("plan", async () => {
          requireManagedDirectory();
          const directoryRevision = managedDirectoryRevision;
          emit({ sourcePlan: null });
          const result = await request("/source-builds/plan", input, { long: true });
          if (directoryRevision !== managedDirectoryRevision) throw new Error(t(managedDirectoryChanged));
          const plan = result.plan || result;
          if (!plan.id || !Array.isArray(plan.steps)) throw new Error(t("构建计划响应缺少标识或步骤。"));
          emit({ sourcePlan: { value: plan, fingerprint: stable(input) } });
        }); },
        startSourceBuild(fingerprint, reviewedPlanId) { return sourceAction("start", async () => {
          requireManagedDirectory();
          const plan = state.sourcePlan;
          if (!plan || plan.fingerprint !== fingerprint || plan.value.canStart !== true ||
              (reviewedPlanId && plan.value.id !== reviewedPlanId)) throw new Error(t("请先生成并检查当前输入的可执行构建计划。"));
          if (plan.value.expiresAt && new Date(plan.value.expiresAt).getTime() <= now()) throw new Error(t("构建计划已过期，请重新生成。"));
          const result = await request("/source-builds/start", { planId: plan.value.id }, { long: true }), job = result.job || result;
          emit({ sourcePlan: null, sourceSelectedId: job.id || null, sourceNotice: t("构建任务已提交，进度以任务状态与日志为准。") });
          await refreshSources(true);
          if (job.id) await refreshSourceLogs(job.id);
        }); },
        cancelSourceBuild(id) { return sourceAction("cancel", async () => {
          const job = state.sourceJobs.find((item) => item.id === id);
          if (!job || !["queued", "running"].includes(job.status)) throw new Error(t("该任务当前不可取消，请刷新任务状态。"));
          await request("/source-builds", { action: "cancel", id }, { long: true });
          emit({ sourceNotice: t("已请求取消构建，最终状态以任务日志为准。") });
          await refreshSources(true);
          await refreshSourceLogs(id);
        }); },
        fetchSource(source) { return sourceAction("fetch", async () => {
          requireManagedDirectory();
          if (!/^[a-f0-9]{40}$/i.test(source.revision || "")) throw new Error(t("官方源码版本须为完整的 40 位 Git commit。"));
          if (!/^[a-f0-9]{64}$/i.test(source.sha256 || "")) throw new Error(t("请填写官方源码归档预期的 64 位 SHA-256。"));
          const result = await request("/source-builds", { action: "fetch", source }, { long: true }), job = result.job || result;
          emit({ sourceSelectedId: job.id || null, sourceNotice: t("官方源码获取任务已提交；校验成功后可使用其路径生成构建计划。") });
          await refreshSources(true);
        }); },
        registerSourceRuntime(id) { return sourceAction("register-runtime", async () => {
          const job = state.sourceJobs.find((item) => item.id === id);
          if (!job || job.status !== "succeeded" || !job.runtimeImport) throw new Error(t("请先选择成功并产出运行时的构建任务。"));
          await request("/source-builds", { action: "register-runtime", id }, { long: true });
          emit({ sourceNotice: t("构建产物已登记为运行时，可在模型导入时选择。") });
          await refresh(true);
          await refreshSources(true);
        }); },
        discoverEndpoint,
        endpointDiscoveryFor,
        clearEndpointDiscovery,
        inspectBinding(target) { return request("/bindings", { action: "inspect", ...target }); },
        inspectLaunchHistory(target) { return request("/bindings", { action: "history", ...target }); },
        async importModel(draft) {
          let importedId;
          const ok = await action("model:import", null, async () => {
            const model = modelImportInput(draft, state.data);
            if (model.connectMode === "endpoint") {
              const discovery = endpointDiscoveryFor(draft);
              if (!discovery || discovery.pending || discovery.error || !discovery.result?.models.some((item) => item.id === model.remoteModelId)) throw new Error(t("服务地址或模型已变化，请重新发现并选择模型。"));
            }
            const result = await request("/models", { action: model.connectMode === "endpoint" ? "import-endpoint" : "create", model }, { long: true });
            importedId = result.model?.id || result.id;
          }, t("模型配置已导入；加载与主会话 / 子代理可用状态将分别显示。"));
          if (ok && endpointModel(draft)) clearEndpointDiscovery();
          if (ok && importedId && modelById(importedId)) emit({ selectedId: importedId, selectedBackend: backendId(modelById(importedId)) });
          return ok;
        },
        watchDeployments() { deploymentsWatchers++; void refreshDeployments(); let watching = true; return () => { if (watching) { watching = false; deploymentsWatchers--; } }; },
        dismissDeployments() { emit({ deploymentNotice: "", deploymentActionErrors: {} }); },
        deploymentAction(operation, id) {
          return action("deployment:" + operation, id, async () => {
            const model = state.deployments?.models.find((item) => item.id === id);
            if (!model) throw new Error(t("未找到部署模型，请刷新部署状态。"));
            if (state.deploymentsSupported !== true || state.deploymentsError) throw new Error(t("部署状态尚未确认，请先刷新后重试。"));
            if (!deploymentAllowed(model, operation)) throw new Error(t("此模型当前不支持“") + (deploymentActions[operation] || text(operation)) + t("”操作。"));
            const result = await request("/deployments", { action: operation, id }, { long: true });
            if (operation === "test" && result.result) emit({ deploymentResults: { ...state.deploymentResults, [id]: result.result } });
          }, t("已提交“") + (deploymentActions[operation] || text(operation)) + t("”请求，执行结果以部署状态为准。"), "deployment");
        },
        select(id) {
          const model = modelById(id);
          if (model && backendVisible(state.data, backendId(model))) emit({ selectedId: id, selectedBackend: backendId(model), notice: "" });
        },
        selectCatalogCategory(type, preferredId) {
          if (type !== "library" && !visibleBackends(state.data).some((backend) => backend.id === type)) return;
          const candidates = visibleModels(state.data).filter((model) => backendId(model) === type);
          emit({ selectedBackend: type, selectedId: candidates.find((model) => model.id === preferredId)?.id || candidates[0]?.id || null });
        },
        togglePin(id) {
          const model = modelById(id);
          if (!model || !backendVisible(state.data, backendId(model))) return false;
          const pinned = stringIds(state.data.settings?.pinnedModelIds);
          const pinnedModelIds = pinned.includes(id) ? pinned.filter((item) => item !== id) : [...pinned, id];
          return action("pin", id, () => request("/settings", { pinnedModelIds }), "");
        },
        setBackendVisible(id, show) {
          if (!state.data || !backendCatalog(state.data).some((backend) => backend.id === id)) return false;
          const hidden = new Set(stringIds(state.data.settings?.hiddenBackends));
          if (show) hidden.delete(id); else hidden.add(id);
          return action("backend-visibility", id, () => request("/settings", { hiddenBackends: [...hidden] }), show ? t("后端已显示。") : t("后端已隐藏。"));
        },
        bindRuntime(id, engineRuntimeId) { editDraft(id, { engineRuntimeId, ...(engineRuntimeId ? { enginePath: "" } : {}) }); },
        deleteArchivedModel(id, archivedAt) {
          const archived = state.data?.archivedModels?.find((model) => model.id === id && model.archivedAt === archivedAt);
          if (!archived || !archivedAt) return false;
          return action("archive:delete", id, async () => {
            const result = await request("/models", { action: "delete-archived", id, archivedAt });
            if (result.id !== id || result.deleted !== true) throw new Error(t("服务未确认删除归档配置。"));
          }, t("已删除归档配置。"));
        },
        deleteArchivedModels(items) {
          const archives = new Map((state.data?.archivedModels || []).map((model) => [model.id, model.archivedAt]));
          if (!items.length || !items.every(({ id, archivedAt }) => archivedAt && archives.get(id) === archivedAt)) return false;
          const ids = items.map(({ id }) => id).sort();
          return action("archive:delete-batch", null, async () => {
            const result = await request("/models", { action: "delete-archived-batch", items });
            if (!Array.isArray(result.deletedIds) || stable([...result.deletedIds].sort()) !== stable(ids)) {
              throw new Error(t("服务未确认删除所选归档配置。"));
            }
          }, t("已删除 {} 项归档配置。", items.length));
        },
        openAssets,
        closeAssets() {
          if (state.assetManager?.pending === "delete") return;
          assetRequest?.abort();
          assetRequest = null;
          emit({ assetManager: null });
        },
        refreshAssets: () => inspectAssets(),
        reviewAssets: () => inspectAssets(true),
        selectAsset(assetId, checked) {
          const manager = state.assetManager;
          if (!manager || manager.pending || manager.confirmation || !manager.assets.some((asset) => asset.id === assetId && selectableAsset(asset, manager))) return;
          const selected = new Set(manager.selectedIds);
          if (checked) selected.add(assetId); else selected.delete(assetId);
          const configDefault = manager.configAction && !manager.selectedIds.length ? { configAction: "archive" } : {};
          setAssetManager({ selectedIds: [...selected], error: "", ...configDefault });
        },
        setAssetConfigAction(configAction) {
          const manager = state.assetManager;
          if (manager?.kind !== "model" || manager.remote || manager.pending || manager.confirmation || state.busy || !manager.selectedIds.length ||
              !["archive", "delete"].includes(configAction)) return;
          setAssetManager({ configAction, error: "" });
        },
        cancelAssetReview() { if (state.assetManager?.confirmation) setAssetManager({ confirmation: null }); },
        deleteAssets,
        async discoverRuntimeOnPath() {
          const result = await request("/runtimes", { action: "discover-path" });
          if (!Array.isArray(result.candidates)) throw new Error(t("服务未返回 PATH 候选路径。"));
          return result.candidates.filter(candidate => isLocalAbsolutePath(candidate?.path));
        },
        runtimeAction(operation, payload) {
          return action("runtime:" + operation, payload.id || null, async () => {
            try {
              const result = await request("/runtimes", { action: operation, ...payload }, { long: true });
              if (result.runtime && operation === "probe") emit({ runtimePreview: result.runtime });
            } catch (error) {
              const preview = error.details?.runtime || error.details;
              if (preview?.status) emit({ runtimePreview: preview });
              throw error;
            }
          }, { import: t("运行时已导入，可绑定到模型。"), update: t("运行时配置已保存，已加载模型保持当前进程。"), probe: t("CLI 探测完成，模型兼容性仍需实测。"), remove: t("运行时已移除。") }[operation]);
        },
        setLaunchOpen(id, open) {
          const model = modelById(id), entry = state.drafts[id], editor = state.launchEditors[id];
          if (!launchAvailable(state.data, model, entry?.value) || Boolean(editor?.open) === open) return;
          setLaunch(id, { open });
          if (open && editor?.input == null && !editor?.pending && !displayedScript(model, entry, editor)) return launchAction(id, "preview");
        },
        editLaunchScript(id, input) {
          const model = modelById(id), entry = state.drafts[id], editor = state.launchEditors[id];
          if (state.busy || !launchAvailable(state.data, model, entry?.value) || editor?.pending?.endsWith("-preset")) return;
          cancelLaunchWork(id);
          setLaunch(id, { input: input === displayedScript(model, entry, editor) ? null : input, error: "", notice: "", pending: null });
        },
        parseLaunch: (id) => launchAction(id, "parse"),
        regenerateLaunch(id) {
          if (state.busy || state.launchEditors[id]?.pending?.endsWith("-preset")) return false;
          cancelLaunchWork(id);
          setLaunch(id, { input: null, staged: false, view: null, pending: null });
          return launchAction(id, "preview");
        },
        async saveLaunchPreset(id, name) {
          if (!name.trim() || name.trim().length > 80) return launchAction(id, "save-preset", { name });
          if (state.launchEditors[id]?.input != null && !await launchAction(id, "parse")) return false;
          return launchAction(id, "save-preset", { name });
        },
        loadLaunchPreset: (id, name) => launchAction(id, "load-preset", { name }),
        deleteLaunchPreset: (id, name) => launchAction(id, "delete-preset", { name }),
        edit: editDraft,
        editEndpointCredential(id, change) {
          const entry = state.drafts[id];
          if (!entry || !endpointModel(entry.value)) return;
          const credential = { ...entry.credential, ...change };
          if (credential.clearApiKey) credential.apiKey = "";
          emit({ drafts: { ...state.drafts, [id]: { ...entry, credential } } });
        },
        editOption(id, key, value) {
          const entry = state.drafts[id];
          if (!entry) return;
          const options = { ...entry.value.options };
          if (value === "" || value == null) delete options[key];
          else Object.defineProperty(options, key, { value, enumerable: true, writable: true, configurable: true });
          editDraft(id, { options });
        },
        discard(id) {
          const model = modelById(id);
          if (!model || state.launchEditors[id]?.pending?.endsWith("-preset")) return;
          const value = makeDraft(model), drafts = { ...state.drafts, [id]: { value, base: copy(value), conflict: false } };
          if (state.launchEditors[id]) {
            cancelLaunchWork(id);
            setLaunch(id, { staged: false, input: null, view: null, pending: null, error: "", notice: "" }, { drafts });
          } else emit({ drafts });
        },
        resetOptions(id) {
          const model = modelById(id), entry = state.drafts[id];
          if (model && entry) editDraft(id, { options: supportsSpeculation({ ...model, ...entry.value }) ? speculationOptions(model, { ...entry.value, options: copy(model.defaults || {}) }, true) : copy(backendInfo(state.data, entry.value.engineType).defaults || model.defaults || {}) });
        },
        setSpeculation(id, enabled) {
          const model = modelById(id), entry = state.drafts[id];
          if (model && entry) editDraft(id, { options: speculationOptions(model, entry.value, enabled) });
        },
        setRpcNode(id, nodeId, enabled) {
          const entry = state.drafts[id], rpc = state.data?.cluster?.rpc;
          if (!entry || entry.value.engineType !== "llamacpp" || entry.value.nodeId !== "local" || !rpc?.clientSupported || !rpc?.workerAvailable || !rpc?.serverPath) return false;
          const selected = new Set(entry.value.rpcNodeIds || []);
          if (enabled) selected.add(nodeId); else selected.delete(nodeId);
          const enginePath = enabled ? rpc.serverPath : entry.value.enginePath;
          editDraft(id, { rpcNodeIds: [...selected], enginePath, ...(enabled ? { engineRuntimeId: "" } : {}) });
          if (enabled && enginePath !== entry.value.enginePath) emit({ notice: t("已选择经验证的 RPC 引擎，保存后生效。") });
          return true;
        },
        editReasoningDefault(id, value) {
          const entry = state.drafts[id];
          if (entry) {
            const options = { ...entry.value.options }, key = entry.value.engineType === "llamacpp" ? "reasoning-effort" : "default-reasoning-effort";
            delete options[key === "reasoning-effort" ? "default-reasoning-effort" : "reasoning-effort"];
            options[key] = value;
            editDraft(id, { defaultReasoningEffort: value, options });
          }
        },
        setEnabled(id, enabled) { return action("enabled", id, async () => {
          await request("/configure", { id, patch: { enabled } });
          const entry = state.drafts[id];
          if (entry) {
            emit({ drafts: { ...state.drafts, [id]: { ...entry, base: { ...entry.base, enabled }, value: { ...entry.value, enabled } } } });
            scheduleLaunchPreview(id);
          }
        }, ""); },
        setMultiModel(multiModel) { return action("mode", null, async () => {
          await request("/settings", { multiModel });
          const entry = state.settingsDraft;
          if (entry) emit({ settingsDraft: { ...entry, base: { ...entry.base, multiModel }, value: { ...entry.value, multiModel } } });
        }, multiModel ? t("已开启多模型共存，模型按需加载。") : t("已切换为单模型模式。")); },
        estimate,
        editRemoteRoots(id, rootsDraft) {
          const node = state.data?.nodes?.find((item) => item.id === id);
          if (state.busy || !remoteInventorySupported(node) || node.enabled === false) return;
          setRemoteInventory(node, { rootsDraft, error: "", notice: "" });
        },
        async saveRemoteRoots(id, rootsDraft) {
          return remoteInventoryAction(id, "save-remote-roots", async (node) => {
            const roots = remoteScanInputs(rootsDraft, true);
            const result = await request("/nodes", { action: "save-remote-roots", id, roots });
            if (result.nodeId !== id || result.ok !== true) throw new Error(t("节点未确认目录已保存。"));
            setRemoteInventory(node, { rootsDraft, result: null, profileId: null, contextUpdated: false, notice: t("已保存此节点的目录。") });
            await refresh(true);
          });
        },
        async scanRemoteNode(id, modelRootsText, runtimeRootsText) {
          return remoteInventoryAction(id, "scan-remote", async (node) => {
            const rootsDraft = { modelRootsText, runtimeRootsText };
            const roots = remoteScanInputs(rootsDraft);
            setRemoteInventory(node, { rootsDraft, result: null, profileId: null, contextUpdated: false });
            const result = await request("/nodes", { action: "scan-remote", id, ...roots }, { long: true });
            if (result.nodeId !== id || typeof result.scanId !== "string" || !result.scanId || !Array.isArray(result.models) || !Array.isArray(result.runtimes) || !Array.isArray(result.issues)) {
              throw new Error(t("节点未返回完整的远端目录扫描结果。"));
            }
            setRemoteInventory(node, { result, rootsKey: stable(roots) });
          });
        },
        async registerRemoteModel(id, scanId, modelId, runtimeId, fields) {
          return remoteInventoryAction(id, "register-remote", async (node) => {
            const inventory = remoteInventoryFor(state, node);
            const result = inventory?.result;
            if (!result || result.scanId !== scanId || stable(remoteScanInputs(inventory.rootsDraft)) !== inventory.rootsKey) {
              throw new Error(t("扫描结果已变化，请重新扫描并选择模型和运行时。"));
            }
            const model = result.models.find((item) => item.id === modelId);
            const runtime = result.runtimes.find((item) => item.id === runtimeId);
            const input = remoteRegistrationInput(model, runtime, fields);
            const registered = await request("/nodes", { action: "register-remote", id, scanId, ...input }, { long: true });
            if (typeof registered.id !== "string" || !registered.id || registered.nodeId !== id) throw new Error(t("节点未返回登记后的模型 ID。"));
            await refresh(true);
            const profile = modelById(registered.id);
            setRemoteInventory(node, { profileId: registered.id, contextUpdated: registered.updated === true });
            if (profile && backendVisible(state.data, backendId(profile))) emit({ selectedId: profile.id, selectedBackend: backendId(profile) });
          });
        },
        nodeAction(operation, payload) {
          const body = typeof payload === "string" ? { id: payload } : payload;
          const messages = { upsert: t("节点配置已保存。"), remove: t("节点已移除。"), probe: t("节点探测完成。"), discover: t("模型发现完成。"), import: t("节点模型已导入。"), start: t("已发送远程启动请求。"), stop: t("已发送远程停止请求。"), "rpc-start": t("RPC Worker 已启动。"), "rpc-stop": t("RPC Worker 已停止。") };
          return action("node:" + operation, body?.id || null, async () => {
            await request("/nodes", { action: operation, ...body }, { long: ["rpc-start", "rpc-stop", "start", "stop", "probe", "discover", "import"].includes(operation) });
            const editedId = operation === "upsert" ? body?.node?.id : operation === "remove" ? body?.id : null;
            if (editedId && owns(state.remoteInventories, editedId)) {
              const remoteInventories = { ...state.remoteInventories };
              delete remoteInventories[editedId];
              emit({ remoteInventories });
            }
          }, messages[operation] || t("操作完成。"));
        },
        dismiss() { emit({ notice: "", error: "", actionError: "" }); },
        notify(notice) { emit({ notice }); },
        save(id) { return action("save", id, () => saveDirect(id), canStop(modelById(id)) ? t("配置已保存，重新加载模型后生效。") : t("配置已保存。")); },
        startModel(id) { return action("start", id, () => startDirect(id), t("已发出加载请求，可在运行日志中查看进度。")); },
        stopModel(id) { return action("stop", id, async () => { testRequests.get(id)?.abort(); await request("/stop", { id }, { long: sshManagedModel(modelById(id)) }); }, t("已发出停止请求。")); },
        convert(id) { return action("convert", id, async () => { if (dirty(state.drafts[id])) await saveDirect(id); await request("/convert", { id }); }, t("已开始准备推理产物，可在运行日志中查看进度。")); },
        async discoverLibraryRoots() {
          const result = await request("/library/roots");
          if (!Array.isArray(result.candidates)) throw new Error(t("服务未返回可用的模型目录。"));
          return result.candidates.filter(row => libraryRootLabels.has(row?.source) && isLocalAbsolutePath(row.path));
        },
        scan(input = {}) { return action("scan", null, async () => {
          const result = await request("/scan", input, { long: true });
          const register = result.register ?? input.register ?? true;
          emit({ directoryScan: { ...result, register }, ...(result.library && register ? { data: { ...state.data, library: result.library } } : {}) });
        }, input.register === false ? t("扫描预览已生成。") : t("模型库扫描完成，全部条目可在文件库查看。")); },
        saveScanDirectories() { return action("scan-directories", null, async () => {
          const rootsText = state.settingsDraft?.value.rootsText || "";
          const modelRoots = scanDirectories(rootsText);
          await request("/settings", { modelRoots });
          const entry = state.settingsDraft, normalized = modelRoots.join("\n");
          if (entry) emit({ settingsDraft: { base: { ...entry.base, rootsText: normalized }, value: { ...entry.value, rootsText: entry.value.rootsText === rootsText ? normalized : entry.value.rootsText } } });
        }, t("扫描目录已保存。")); },
        refreshSettingsWorkspace,
        refreshEngineSetup,
        refreshRecommendations,
        publishedApiAction,
        watchSettingsWorkspace() {
          settingsWatchers++;
          void refreshSettingsWorkspace();
          return () => { settingsWatchers--; };
        },
        engineSetupAction,
        prepareEngineSetup(backendId) {
          if (state.engineSetup.draft?.backendId !== backendId) {
            setSetup({ draft: makeEngineSetupDraft(backendId), plan: null, error: "" });
          }
        },
        editEngineSetup(draft) { setSetup({ draft }); },
        selectSetupJob(id) { if (state.engineSetup.jobs.some((job) => job.id === id)) setSetup({ selectedJobId: id }); },
        recommendationAction,
        openEngineRemoval(backendId) {
          if (state.busy || !backendCatalog(state.data).some((backend) => backend.id === backendId)) return false;
          emit({ engineRemoval: { backendId, runtimeIds: [], includeModels: false, data: null, pending: null, confirmation: null, receipt: null, error: "" } });
          return inspectEngineRemoval();
        },
        closeEngineRemoval() {
          if (state.engineRemoval?.pending === "remove") return;
          engineRemovalRequest?.abort();
          engineRemovalRequest = null;
          emit({ engineRemoval: null });
        },
        selectEngineRuntime(id, selected) {
          const removal = state.engineRemoval;
          if (!removal || removal.pending || removal.confirmation || !removal.data?.runtimes.some((runtime) => runtime.id === id && (runtime.eligible === true || !selected))) return;
          const ids = new Set(removal.runtimeIds);
          if (selected) ids.add(id); else ids.delete(id);
          setEngineRemoval({ runtimeIds: [...ids], error: "" });
        },
        includeEngineModels(includeModels) {
          const removal = state.engineRemoval;
          if (removal && !removal.pending && !removal.confirmation) setEngineRemoval({ includeModels, error: "" });
        },
        reviewEngineRemoval: () => inspectEngineRemoval(true),
        cancelEngineRemovalReview() { if (state.engineRemoval?.confirmation) setEngineRemoval({ confirmation: null }); },
        removeEngine,
        saveManagedDirectory,
        editManagedDirectory(draft) {
          if (managedDirectoryPath(state.data) !== null && state.busy?.type !== "managed-directory:save") setManagedDirectory({ draft, error: "" });
        },
        editSettings(patch) { if (state.settingsDraft) emit({ settingsDraft: { ...state.settingsDraft, value: { ...state.settingsDraft.value, ...patch } } }); },
        discardSettings() { if (state.data) { const value = makeSettingsDraft(state.data); emit({ settingsDraft: { value, base: copy(value) } }); } },
        saveSettings() { return action("settings", null, async () => {
          const submitted = copy(state.settingsDraft.value), patch = buildSettingsPatch(submitted);
          await request("/settings", patch);
          const latest = state.settingsDraft;
          emit({ settingsDraft: { base: copy(submitted), value: stable(latest.value) === stable(submitted) ? submitted : latest.value } });
        }, t("工作区设置已保存，可扫描模型以应用新的目录。")); },
        
        watchLogs(id) { logModel = id; void refreshLogs(id); return () => { if (logModel === id) logModel = null; }; },
        test,
        cancelTest(id) { testRequests.get(id)?.abort(); },
        dispose() {
          disposed = true; started = false; ++revision; ++deploymentsRevision;
          if (timer !== null) cancel(timer);
          cancelModelDownloadList();
          for (const timer of launchTimers.values()) cancel(timer);
          launchTimers.clear();
          launchRequests.clear();
          for (const controller of requests) controller.abort();
          listeners.clear();
        },
      };
    }

    function useStudio(controller) {
      return React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
    }

    function Icon({ name = "chip", size = 18, className = "" }) {
      const paths = {
        chip: ["M8 3v3m4-3v3m4-3v3M8 18v3m4-3v3m4-3v3M3 8h3m-3 4h3m-3 4h3m12-8h3m-3 4h3m-3 4h3", "M7 6h10a1 1 0 011 1v10a1 1 0 01-1 1H7a1 1 0 01-1-1V7a1 1 0 011-1z", "M10 10h4v4h-4z"],
        remote: ["M3 5h18v12H3zM12 17v4m-4 0h8", "m10 11 2-2 2 2m-2-2v5"],
        pin: ["M8 3h8v7l3 3v2H5v-2l3-3z", "M12 15v7"],
        gear: ["M10 3h4l.7 2.5 1.7 1 2.5-.7 2 3.5-1.8 1.8v2l1.8 1.8-2 3.5-2.5-.7-1.7 1L14 21h-4l-.7-2.5-1.7-1-2.5.7-2-3.5 1.8-1.8v-2L3.1 9.1l2-3.5 2.5.7 1.7-1z", "M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z"],
        play: ["m9 6 9 6-9 6z"], stop: ["M7 7h10v10H7z"], refresh: ["M20 10a8 8 0 00-14-4L3 9m0-5v5h5M4 14a8 8 0 0014 4l3-3m0 5v-5h-5"],
        check: ["m5 12 4 4L19 6"], chevron: ["m9 5 7 7-7 7"], search: ["M16 16l5 5", "M18 10a8 8 0 11-16 0 8 8 0 0116 0"],
        copy: ["M9 9h11v12H9z", "M15 9V3H3v12h6"], close: ["m6 6 12 12M18 6 6 18"], terminal: ["m5 7 5 5-5 5M13 17h6"], settings: ["M4 7h16M4 17h16M8 4v6m8 4v6"],
        trash: ["M3 6h18", "M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2", "m5 6 1 13a2 2 0 002 2h8a2 2 0 002-2l1-13", "M10 10v7m4-7v7"],
      };
      return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.65, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true, className },
        (paths[name] || paths.chip).map((d, index) => h("path", { d, key: index })));
    }

    function Button({ children, icon, variant = "secondary", className = "", ...props }) {
      return h("button", { type: "button", ...props, className: `ninfer-button ninfer-button--${variant} ${className}` }, icon ? h(Icon, { name: icon, size: 15 }) : null, children);
    }

    function Badge({ model }) {
      return h("span", { className: `ninfer-badge ninfer-badge--${tone(model)}` }, h("span", { className: "ninfer-dot", "aria-hidden": true }), statusLabel(model));
    }

    const labels = translatedLabels({
      name: "名称", hostname: "主机", platform: "系统", arch: "架构", architecture: "架构", cpu: "处理器", cpuModel: "处理器", cores: "核心数", threads: "线程数",
      memoryTotalBytes: "总内存", memoryAvailableBytes: "可用内存", memoryUsedBytes: "已用内存", gpuUtilization: "GPU 利用率 / %", sourcePath: "源模型路径", artifactPath: "推理产物路径", draftPath: "草稿模型路径",
      memory: "内存", memoryTotal: "总内存", memoryUsed: "已用内存", total: "总量", used: "已用", free: "可用", available: "可用", totalGiB: "总内存 / GiB", freeGiB: "可用内存 / GiB",
      memoryTotalMiB: "总显存 / MiB", memoryUsedMiB: "已用显存 / MiB", memoryFreeMiB: "可用显存 / MiB", memoryTotalMB: "总显存 / MB", memoryUsedMB: "已用显存 / MB",
      totalMemory: "总内存", freeMemory: "可用内存", unifiedMemory: "统一内存", unifiedMemoryGiB: "统一内存 / GiB", driver: "驱动", driverVersion: "驱动版本", cuda: "CUDA", cudaVersion: "CUDA 版本",
      temperature: "温度 / °C", temperatureC: "温度 / °C", utilization: "利用率 / %", utilizationGpu: "GPU 利用率 / %", powerDraw: "功耗 / W", gpu: "GPU", gpus: "GPU", nvidia: "NVIDIA", index: "设备",
      tokensPerSecond: "生成速度 / tok/s", tokens_per_second: "生成速度 / tok/s", decodeTokensPerSecond: "生成速度 / tok/s", decode_tps: "生成速度 / tok/s", decodeTps: "生成速度 / tok/s",
      prefillTokensPerSecond: "预填充 / tok/s", prefill_tps: "预填充 / tok/s", prefillTps: "预填充 / tok/s", prompt_tokens: "输入 Token", promptTokens: "输入 Token", completion_tokens: "输出 Token", completionTokens: "输出 Token", generatedTokens: "输出 Token", total_tokens: "总 Token",
      latencyMs: "耗时 / ms", elapsedMs: "耗时 / ms", totalTimeMs: "耗时 / ms", durationMs: "耗时 / ms", ttftMs: "首 Token / ms", firstTokenMs: "首 Token / ms", elapsedSeconds: "耗时 / s", totalSeconds: "耗时 / s", tps: "生成速度 / tok/s",
      pid: "进程 ID", startedAt: "启动时间", endpoint: "服务地址", status: "状态", port: "端口", command: "运行命令", args: "启动参数", error: "错误", message: "信息", source: "来源",
    });

    function facts(value, prefix = "", depth = 0) {
      if (value == null) return [];
      if (typeof value !== "object") return [{ label: prefix || t("信息"), value: text(value) }];
      return Object.entries(value).flatMap(([key, item]) => {
        const label = (prefix ? prefix + " · " : "") + (labels[key] || t(key));
        if (item == null || item === "") return [];
        if (typeof item === "object" && depth < 2) return facts(item, label, depth + 1);
        const formatted = typeof item === "number" ? new Intl.NumberFormat(uiLocale(), { maximumFractionDigits: 2 }).format(/Bytes$/.test(key) ? item / 1073741824 : item) + (/Bytes$/.test(key) ? " GiB" : "") : typeof item === "boolean" ? item ? t("是") : t("否") : text(item);
        return [{ label, value: formatted }];
      });
    }

    function FactGrid({ value, className = "" }) {
      const rows = facts(value);
      return rows.length ? h("dl", { className: "ninfer-facts " + className }, rows.map((row, index) => h("div", { key: index }, h("dt", null, row.label), h("dd", null, row.value)))) : h("p", { className: "ninfer-muted" }, t("暂无数据"));
    }

    function Hardware({ data, report }) {
      const hardware = report || data?.hardware || {}, gpus = hardware.gpus || (hardware.gpu ? [hardware.gpu] : []);
      const gpuName = Array.isArray(gpus) ? gpus.map((gpu) => typeof gpu === "string" ? gpu : gpu.name || gpu.model).filter(Boolean).join(" · ") : "";
      const cpu = typeof hardware.cpu === "object" ? hardware.cpu?.model : hardware.cpu || hardware.cpuModel;
      const total = hardware.memory?.physicalTotalBytes ?? hardware.memoryTotalBytes;
      const summary = { "主机 / 平台": hardware.host?.model || hardware.system?.productName || hardware.name || hardware.family || t("待探测"), "CPU": cpu || t("待探测"), "架构": hardware.cpu?.architecture || hardware.architecture || hardware.arch || t("待探测"), "系统": [hardware.os?.platform || hardware.platform, hardware.os?.release].filter(Boolean).join(" ") || t("待探测"), "物理内存": bytes(total), "内存类型": ({ unified: t("统一内存"), discrete: t("CPU / GPU 独立"), unknown: t("待确认") }[hardware.memory?.kind] || (hardware.unifiedMemory === true ? t("统一内存") : hardware.unifiedMemory === false ? t("CPU / GPU 独立") : t("待确认"))), "GPU": gpuName || t("未报告 GPU"), "驱动": gpus.map((gpu) => gpu.driverVersion || gpu.driver).filter(Boolean).join(" · ") || hardware.driverVersion || t("待探测"), "CUDA 工具链": hardware.cuda?.toolkitVersion || hardware.cudaVersion || t("未报告"), "CUDA 驱动 API": hardware.cuda?.driverApiVersion || t("未报告") };
      return h("details", { className: "ninfer-hardware" },
        h("summary", null,
          h("span", { className: "ninfer-hardware-icon" }, h(Icon, { size: 17 })),
          h("span", { className: "ninfer-hardware-summary" }, h("strong", null, gpuName || hardware.name || t("本机硬件")), h("span", { className: "ninfer-muted" }, cpu || hardware.architecture || hardware.cpu?.architecture || t("CPU / GPU 与工具链"))),
          h("span", { className: "ninfer-engine-state" }, t("硬件快照 · 运行能力另行核验")),
          h(Icon, { name: "chevron", size: 14, className: "ninfer-disclosure" })),
        h("div", { className: "ninfer-hardware-body" }, h(FactGrid, { value: summary }), gpus.some((gpu) => gpu.computeCapability) ? h("p", { className: "ninfer-field-hint" }, gpus.map((gpu) => [gpu.name, gpu.computeCapability ? "Compute " + gpu.computeCapability : ""].filter(Boolean).join(" · ")).join(" / ")) : null));
    }

    function SpeculationBadge({ model }) {
      const info = speculationState(model), mode = info.mode;
      const title = mode.label.includes("N-gram") ? t("N-gram 复制已有文本，不是神经草稿模型。") : t("推测解码模式来自") + (info.actual ? t("加载快照。") : t("保存的启动配置。"));
      return h("span", { className: "ninfer-spec-badge" + (mode.enabled === true ? " is-enabled" : ""), title: title + (info.pending ? t(" 已保存：") + info.configured.label + t("，重载后生效。") : "") },
        h("span", { className: "ninfer-dot", "aria-hidden": true }), info.source + " · " + mode.label, info.pending ? h("small", null, t("待重载")) : null);
    }

    function SpeculationControl({ controller, state, model, entry }) {
      const disabled = Boolean(state.busy) || launchLocked(state.launchEditors[model.id]);
      const info = speculationState(model, entry.value), configured = info.edited;
      const supported = speculationMode({ ...model, ...entry.value, options: speculationOptions(model, entry.value, true) }).enabled === true;
      return h("div", { className: "ninfer-spec-control", "aria-label": t("投机解码状态与启动配置") },
        h("div", { className: "ninfer-spec-summary" }, h(SpeculationBadge, { model }),
          info.pending || info.actual?.enabled === null ? h("span", { className: "ninfer-muted" }, t("已保存 · ") + info.configured.label + (info.pending ? t(" · 待重载") : t(" · 实际待确认"))) : null,
          info.dirty ? h("span", { className: "ninfer-spec-pending" }, t("未保存 · ") + configured.label) : null),
        h("div", { className: "ninfer-spec-actions" }, h("label", { className: "ninfer-checkbox", title: t("仅修改启动配置；保存后下次加载生效。") }, h("input", { type: "checkbox", role: "switch", "aria-label": t("启动时启用投机解码"), checked: configured.enabled === true, disabled: disabled || (!supported && configured.enabled !== true), onChange: (event) => controller.setSpeculation(model.id, event.target.checked) }), t("启动时启用投机解码")),
          h(Button, { variant: "ghost", disabled: disabled || !supported, onClick: () => controller.setSpeculation(model.id, true) }, t("推测默认"))),
        h("span", { className: "ninfer-spec-hint" }, supported ? t("保存后下次加载生效") : t("产物未包含可用的草稿组件")));
    }

    function modelDiscoveryState(model, data) {
      const discovery = data?.nativeDiscovery, row = discovery?.models?.find((item) => item.id === model.id);
      const main = row?.mainPicker === true;
      const mainLabel = main ? t("主会话可选") : discovery ? t("主会话目录未发布") : model.availableToAgents === true ? t("模型目录可用 · 选择器待核验") : t("加载后检查模型目录");
      const subagentLabel = discovery?.subagentSelection?.enabled === false ? t("子代理模型选择未启用") : row?.allowedForNewSubagents === true ? t("新子代理可用") : row?.allowedForNewSubagents === false ? t("子代理需加入允许列表") : row?.subagentPicker === true ? t("子代理选择器可见 · 权限待确认") : t("子代理可用性待核验");
      return { row, main, mainLabel, subagentLabel, currentSessionKnown: row?.allowedForCurrentSubagents != null };
    }
    function NativeAvailability({ model, data, detailed = false }) {
      const discovery = modelDiscoveryState(model, data);
      return h("span", { className: "localinfer-agent-availability" + (discovery.main ? " is-available" : ""), "data-model-discovery": model.id }, discovery.mainLabel, " · ", discovery.subagentLabel, detailed ? h("small", null, discovery.currentSessionKnown ? discovery.row.allowedForCurrentSubagents ? t("当前会话子代理策略允许") : t("当前会话子代理策略未允许") : t("当前会话子代理策略未核验；策略变更后需新会话。")) : null);
    }
    function AssetButton({ controller, kind, item, iconOnly = false }) {
      return h(Button, {
        variant: "ghost", icon: iconOnly ? "gear" : undefined, className: "localinfer-asset-button",
        title: iconOnly ? t("管理") : undefined, "aria-haspopup": "dialog",
        "aria-label": t("管理 {} 的{}", item.name || item.id, assetTitle(kind)), onClick: () => controller.openAssets(kind, item.id),
      }, iconOnly ? null : t("管理"));
    }

    function assetSize(value) {
      if (!Number.isFinite(value) || value < 0) return t("大小未知");
      if (value >= 1024 ** 3) return bytes(value);
      if (value >= 1024 ** 2) return (value / 1024 ** 2).toLocaleString(uiLocale(), { maximumFractionDigits: 2 }) + " MiB";
      return value.toLocaleString(uiLocale()) + " B";
    }

    const assetLabels = translatedLabels({ weight: "权重", shard: "权重分片", engram: "Engram", "engram-cache": "Engram 合包缓存", "runtime-package": "运行时包", "runtime-executable": "运行时可执行文件" });
    const receiptLabels = translatedLabels({ deleted: "删除完成", missing: "文件已不存在", failed: "删除失败", skipped: "未删除", partial: "部分文件已删除" });
    const assetConfigReceiptLabels = translatedLabels({ archived: "已归档配置", deleted: "已删除配置" });
    const assetReferenceLabels = translatedLabels({ model: "模型", archive: "归档模型", preset: "启动预设" });

    function AssetReferences({ asset, data }) {
      if (!Array.isArray(asset.sharedReferences)) return null;
      const names = asset.sharedReferences.filter((reference) => typeof reference?.name === "string" && reference.name.trim())
        .map(({ type, name, engineType }) => [assetReferenceLabels[type], name, engineType && (backendInfo(data, engineType).name || engineType)].filter(Boolean).join(" · "));
      return names.length ? h("small", { className: "ninfer-field-hint" }, t("共用此文件 · ") + names.join(t("、"))) : null;
    }

    function AssetManager({ controller, manager, busy, data }) {
      const dialogRef = React.useRef(null), reviewRef = React.useRef(null);
      const { assets, confirmation, configAction, pending, receipt } = manager;
      const profiles = manager.kind === "model" && Array.isArray(receipt?.profiles) ? receipt.profiles.filter((profile) =>
        typeof profile?.id === "string" && typeof profile.name === "string" && ["archived", "deleted"].includes(profile.action)) : [];
      const configError = manager.kind === "model" ? receipt?.configError : null;
      React.useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog) return;
        dialog.showModal();
        return () => { if (dialog.open) dialog.close(); };
      }, []);
      React.useEffect(() => { if (confirmation) reviewRef.current?.focus(); }, [confirmation]);
      const confirmed = confirmation?.assetIds.map((id) => assets.find((asset) => asset.id === id));
      const hasShared = confirmed?.some((asset) => canConfirmSharedAsset(asset, manager));
      const title = assetTitle(manager.kind);
      return h("dialog", {
        ref: dialogRef, className: "localinfer-asset-dialog", "aria-labelledby": "localinfer-asset-title",
        onCancel: (event) => { event.preventDefault(); controller.closeAssets(); },
      },
        h("div", { className: "localinfer-asset-header" },
          h("div", null, h("h2", { id: "localinfer-asset-title" }, title + t("管理")), h("p", { className: "ninfer-muted" }, manager.name)),
          h(Button, { variant: "ghost", icon: "close", autoFocus: true, disabled: pending === "delete", "aria-label": t("关闭文件管理"), onClick: () => controller.closeAssets() })),
        pending ? h("p", { role: "status", className: "ninfer-field-hint" }, { inspect: manager.remote ? t("正在读取远端登记清单…") : t("正在读取本机文件清单…"), confirm: t("正在核验所选文件…"), delete: t("正在删除已确认的文件…") }[pending]) : null,
        manager.error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: manager.error })) : null,
        manager.reason && !confirmation ? h("p", { className: "ninfer-field-hint" }, messageText(manager.reason)) : null,
        receipt ? h("div", { className: "localinfer-asset-receipt", role: "status" },
          h("strong", null, configError && receipt.items.every((item) => item.status === "deleted") ? t("文件删除完成") : receiptLabels[receipt.status] || t("删除回执")),
          h("ul", null, receipt.items.map((item, index) => h("li", { key: item.id || index },
            h("code", null, item.path), h("span", null, [receiptLabels[item.status] || text(item.status), item.reason ? messageText(item.reason) : ""].filter(Boolean).join(" · "))))),
          profiles.length ? h("ul", { "aria-label": t("模型配置处理结果") }, profiles.map((profile) => h("li", { key: profile.id },
            h("strong", null, profile.name || profile.id), " · ", assetConfigReceiptLabels[profile.action]))) : null,
          configError ? h("div", { className: "ninfer-inline-error", role: "alert" },
            h("strong", null, t("模型配置处理失败。")), " ", h(ErrorMessage, { value: configError })) : null) : null,
        confirmation ? h("section", { className: "localinfer-asset-review", "aria-labelledby": "localinfer-asset-review-title" },
          h("h3", { id: "localinfer-asset-review-title", tabIndex: -1, ref: reviewRef, "aria-describedby": hasShared ? "localinfer-asset-shared-impact" : undefined }, t("确认永久删除 {} 项", confirmed.length)),
          hasShared ? h("p", { id: "localinfer-asset-shared-impact", className: "ninfer-notice ninfer-notice--error" },
            h("strong", null, t("此操作会永久删除每项所列引用共用的同一物理文件。"))) : null,
          h("ul", { className: "localinfer-asset-list" }, confirmed.map((asset) => h("li", { key: asset.id },
            h("code", null, asset.path), h("small", null, assetSize(asset.bytes)),
            canConfirmSharedAsset(asset, manager) ? h(AssetReferences, { asset, data }) : null))),
          manager.kind === "model" ? (confirmation.configAction ? h("div", null,
            h("h4", null, t("模型配置 · ") + assetConfigLabels[confirmation.configAction]),
            confirmation.affectedModels.length ? h("ul", { className: "localinfer-asset-list", "aria-label": t("受影响的模型配置") },
              confirmation.affectedModels.map(({ id, name, engineType }) => h("li", { key: id },
                h("strong", null, name), h("small", null, (backendInfo(data, engineType).name || engineType) + " · " + id))))
              : h("p", { className: "ninfer-field-hint" }, t("受影响的模型配置为 0 项。")))
            : h("p", { className: "ninfer-field-hint" }, t("此次确认的范围为所选文件。"))) : null,
          h("div", { className: "localinfer-asset-actions" },
            h(Button, { onClick: () => controller.cancelAssetReview() }, t("返回清单")),
            h(Button, { icon: "trash", variant: "danger", disabled: Boolean(busy), onClick: () => controller.deleteAssets() }, hasShared ? t("确认删除共享文件") : t("确认删除文件")))) : h(React.Fragment, null,
          assets.length ? h("ul", { className: "localinfer-asset-list", "aria-label": title }, assets.map((asset) => h("li", { key: asset.id }, h("label", { className: "localinfer-asset-item" },
            h("input", { type: "checkbox", "aria-label": t("选择 {}", asset.path), checked: manager.selectedIds.includes(asset.id), disabled: Boolean(pending) || !selectableAsset(asset, manager), onChange: (event) => controller.selectAsset(asset.id, event.target.checked) }),
            h("span", null, h("code", null, asset.path),
              h("small", null, [assetLabels[asset.kind] || text(asset.kind), assetSize(asset.bytes), asset.exists === false ? t("文件不存在") : ""].filter(Boolean).join(" · ")),
              asset.reason ? h("small", { className: "ninfer-field-hint" }, messageText(asset.reason)) : null,
              canConfirmSharedAsset(asset, manager) ? h(AssetReferences, { asset, data }) : null)))))
            : !pending && !manager.error ? h("p", { className: "ninfer-muted" }, manager.remote ? t("没有可列出的远端登记路径。") : t("未发现可列出的本机文件。")) : null,
          configAction && manager.selectedIds.length ? h("fieldset", { className: "ninfer-fieldset", disabled: Boolean(pending || busy), "aria-describedby": "localinfer-asset-config-hint" },
            h("legend", { className: "ninfer-field-title" }, t("受影响的模型配置")),
            h("div", { className: "ninfer-field" }, Object.entries(assetConfigLabels).map(([action, label]) => h("label", { key: action, className: "ninfer-checkbox" },
              h("input", { type: "radio", name: "localinfer-asset-config-action", value: action, checked: configAction === action, onChange: () => controller.setAssetConfigAction(action) }), label))),
            h("small", { id: "localinfer-asset-config-hint", className: "ninfer-field-hint" }, t("下一步将列出所选主权重或必需分片对应的模型配置。"))) : null,
          h("div", { className: "localinfer-asset-actions" },
            h(Button, { icon: "refresh", disabled: Boolean(pending), onClick: () => controller.refreshAssets() }, t("刷新清单")),
            manager.remote ? null : h(Button, { icon: "trash", disabled: Boolean(pending || busy) || !manager.selectedIds.length, onClick: () => controller.reviewAssets() }, t("核对删除项")))));
    }

    function ModelEntry({ model, controller, state, pinned, inPinnedSection, choose }) {
      const type = backendId(model), name = model.name || model.id;
      const backendName = backendInfo(state.data, type).name;
      const nodeId = model.nodeId || "local";
      const remoteLocation = sshManagedModel(model) || nodeId !== "local" ? locationLabel(state.data, nodeId) : "";
      const summary = inPinnedSection ? backendName : endpointModel(model) ? t("外部服务") : model.architecture || model.format || model.artifact?.format || backendName;
      const summaryId = `localinfer-card-summary-${inPinnedSection ? "pinned" : "catalog"}-${encodeURIComponent(model.id)}`;
      const remoteId = summaryId + "-remote";
      const quick = inPinnedSection ? modelLaunchControls(state, model, state.drafts[model.id]) : null;
      const quickLabel = quick?.running ? quick.stopLabel : quick?.startLabel;
      const pinLabel = pinned ? t("取消置顶") : t("置顶");
      return h("article", { className: "ninfer-model" + (inPinnedSection ? " localinfer-pinned-card" : "") + (state.selectedId === model.id ? " is-selected" : ""), "data-model-backend": type, "data-model-id": model.id },
        h("button", { type: "button", className: "ninfer-model-select", "aria-label": name, "aria-describedby": remoteLocation ? `${summaryId} ${remoteId}` : summaryId, "aria-pressed": state.selectedId === model.id, onClick: () => choose(model) },
          h("strong", { className: "ninfer-model-name" }, remoteLocation ? h("span", {
            id: remoteId, className: "localinfer-remote-icon", role: "img", "aria-label": t("远端 · ") + remoteLocation, title: t("远端 · ") + remoteLocation,
          }, h(Icon, { name: "remote", size: 13 })) : null, name),
          h("span", { className: "localinfer-model-brief", id: summaryId }, h(Badge, { model }), h("span", { title: text(summary) }, text(summary)))),
        h("div", { className: "localinfer-card-actions" },
          (localModelAssets(model) || sshManagedModel(model)) ? h(AssetButton, { controller, kind: "model", item: model, iconOnly: true }) : null,
          h(Button, {
            variant: "ghost", icon: "pin", className: "localinfer-pin-button",
            title: pinLabel, "aria-pressed": pinned, "aria-label": `${pinLabel} ${name}`,
            disabled: Boolean(state.busy), onClick: () => controller.togglePin(model.id),
          }),
          quick ? h(Button, { variant: quick.running ? "secondary" : "primary", icon: quick.running ? "stop" : "play", className: "localinfer-pinned-action",
            "data-model-quick-action": quick.running ? "stop" : "start", disabled: quick.running ? quick.stopDisabled : quick.startDisabled,
            "aria-label": quickLabel + " " + name, title: quickLabel + " " + name,
            onClick: () => quick.running ? controller.stopModel(model.id) : controller.startModel(model.id) },
            h("span", { className: "localinfer-pinned-action-label" }, quickLabel)) : null));
    }

    function IssueList({ issues }) {
      return issues?.length ? h("ul", { className: "ninfer-issues" }, issues.map((issue, index) => h("li", { key: index }, h("code", null, issue.path || ""), " ", issue.message || text(issue), issue.code ? h("small", null, " · " + issue.code) : null))) : null;
    }
    function LibraryView({ library, models, query, sort, choose, bind }) {
      const [kind, setKind] = React.useState("all"), [rawFiles, setRawFiles] = React.useState(false);
      if (!library) return h("div", { className: "ninfer-empty ninfer-empty--small" }, t("尚未扫描文件库。点击「扫描模型库」读取全部配置目录。"));
      const entries = library.entries || [], totals = library.totals || {}, rows = libraryEntries(library, kind, query, sort);
      const kinds = [["all", t("全部"), entries.length], ...Object.entries(libraryKinds).map(([key, label]) => [key, label, entries.filter((entry) => entry.kind === key).length]), ["incomplete", t("不完整 / 错误"), entries.filter(incompleteEntry).length]];
      return h("div", { className: "ninfer-library" },
        h("div", { className: "ninfer-library-summary" }, h("span", null, entries.length + t(" 条目 · ") + (totals.files ?? library.files?.length ?? 0) + t(" 文件")), h("span", { className: library.complete === false ? "ninfer-field-error" : "ninfer-muted" }, library.complete === false ? t("扫描未完整") : t("目录遍历完成")), h("span", { className: "ninfer-muted" }, t("格式识别不代表实机兼容"))),
        h("label", { className: "ninfer-library-kind" }, t("条目类型"), h("select", { className: "ninfer-input", "aria-label": t("筛选模型库文件类型"), value: kind, onChange: (event) => setKind(event.target.value) }, kinds.map(([key, label, count]) => h("option", { key, value: key }, label + " · " + count)))),
        h("div", { className: "ninfer-library-count", role: "status" }, t("显示 {} / {} 条目", rows.length, entries.length)),
        h("div", { className: "ninfer-library-list" }, rows.map((entry) => {
          const profileId = entry.kind === "main" && entry.available === true ? entry.profileIds?.find((id) => models.some((model) => model.id === id)) : null;
          return h("details", { key: entry.id || entry.path, className: "ninfer-library-entry" },
            h("summary", null, h("span", { className: "ninfer-library-name", title: entry.path }, entry.name || filename(entry.path)), h("span", { className: "ninfer-library-tag" }, libraryKinds[entry.kind] || t("未识别")), h("span", { className: entry.available === false ? "ninfer-field-error" : "ninfer-muted" }, entry.available === false ? entry.shards?.complete === false ? t("缺片") : entry.errors?.length ? t("读取错误") : entry.kind === "main" ? t("不可用") : t("未识别") : entry.format?.toUpperCase() || t("未知格式")), h("span", { className: "ninfer-muted" }, bytes(entry.totalBytes ?? entry.bytes)), profileId ? h(Button, { variant: "ghost", onClick: (event) => { event.preventDefault(); event.stopPropagation(); choose(models.find((model) => model.id === profileId)); } }, t("打开配置")) : null),
            h("div", { className: "ninfer-library-details" }, h("code", null, entry.path), h("span", { className: "ninfer-muted" }, [entry.architecture, entry.nativeContext ? compactNumber(entry.nativeContext, "max-context") + t(" 原生上下文") : "", entry.available ? t("容器已识别 · 运行兼容性未验证") : t("容器或分片需处理")].filter(Boolean).join(" · ")),
              entry.shards ? h("span", { className: "ninfer-muted" }, t("分片 {} / {}", entry.shards.present, entry.shards.expected) + (entry.shards.missing?.length ? t(" · 缺少 ") + entry.shards.missing.join(", ") : "")) : null,
              detectedBinding(entry) && bind ? h(Button, { variant: "ghost", "data-bind-model-entry": entry.id || entry.path, onClick: () => bind(entry) }, t("绑定引擎")) : null,
              entry.warnings?.map((warning, index) => h("span", { className: "ninfer-field-hint", key: index }, warning)), h(IssueList, { issues: entry.errors })));
        })),
        h("details", { className: "ninfer-library-diagnostics" }, h("summary", null, t("扫描目录与错误 · ") + (library.roots?.length || 0) + t(" 根目录 · ") + (library.errors?.length || 0) + t(" 错误")),
          library.roots?.map((root, index) => h("div", { className: "ninfer-scan-root", key: index }, h("code", null, root.path), h("span", null, ({ scanned: t("已扫描"), overlap: t("重复目录已合并"), error: t("扫描失败") }[root.status] || root.status) + " · " + (root.files ?? 0) + t(" 文件 · ") + (root.directories ?? 0) + t(" 目录")), h(IssueList, { issues: root.errors }))), h(IssueList, { issues: library.errors })),
        h("details", { className: "ninfer-library-diagnostics", onToggle: (event) => setRawFiles(event.currentTarget.open) }, h("summary", null, t("原始文件明细 · ") + (library.files?.length || 0)), rawFiles ? h("div", { className: "ninfer-library-raw" }, library.files?.map((file, index) => h("div", { key: index }, h("code", null, file.path), h("span", null, bytes(file.bytes)), file.errors ? h(IssueList, { issues: file.errors }) : null))) : null));
    }

    function ArchivedProfiles({ data, controller, busy }) {
      const [pending, setPending] = React.useState(null);
      const [selectedVersions, setSelectedVersions] = React.useState(() => new Map());
      const [batchReview, setBatchReview] = React.useState(null);
      const rows = data?.archivedModels || [];
      const deletable = rows.filter(({ id, archivedAt }) => typeof id === "string" && id &&
        typeof archivedAt === "string" && Number.isFinite(Date.parse(archivedAt)));
      const versions = new Map(deletable.map(({ id, archivedAt }) => [id, archivedAt]));
      const selected = deletable.filter(({ id, archivedAt }) => selectedVersions.get(id) === archivedAt);
      const allSelected = deletable.length > 0 && selected.length === deletable.length;
      const selectionLocked = Boolean(busy || batchReview);
      const reviewCurrent = batchReview?.every(({ id, archivedAt }) => versions.get(id) === archivedAt);
      const setChecked = (id, archivedAt, checked) => {
        setPending(null);
        setSelectedVersions((previous) => {
          const next = new Map(previous);
          if (checked) next.set(id, archivedAt);
          else next.delete(id);
          return next;
        });
      };
      return rows.length ? h("details", { className: "localinfer-archived-models", "data-archived-models": true },
        h("summary", null, t("已归档模型配置 · ") + rows.length),
        deletable.length ? h("div", { className: "localinfer-archived-toolbar" },
          h(Button, { variant: "ghost", disabled: selectionLocked, onClick: () => {
            setPending(null);
            setSelectedVersions(allSelected ? new Map() : new Map(versions));
          } }, allSelected ? t("取消全选") : t("全选")),
          h("span", { role: "status" }, t("已选 {} 项", selected.length)),
          h(Button, { icon: "trash", disabled: selectionLocked || !selected.length, onClick: () => {
            setPending(null);
            setBatchReview(selected.map(({ id, name, archivedAt }) => ({ id, name: name || id, archivedAt })));
          } }, t("批量删除"))) : null,
        batchReview ? h("div", { className: "localinfer-archived-batch-review", role: "group", "aria-label": t("确认批量删除归档配置") },
          h("strong", null, t("永久删除所选 {} 项归档配置？", batchReview.length)),
          h("ul", { "aria-label": t("所选归档配置") }, batchReview.map(({ id, name }) => h("li", { key: id }, name))),
          !reviewCurrent ? h("p", { className: "ninfer-field-hint", role: "status" }, t("归档清单已变化，请返回重新选择。")) : null,
          h("div", { className: "localinfer-asset-actions" },
            h(Button, { autoFocus: true, disabled: Boolean(busy), onClick: () => setBatchReview(null) }, t("返回选择")),
            h(Button, { icon: "trash", variant: "danger", disabled: Boolean(busy) || !reviewCurrent, onClick: async () => {
              const items = batchReview.map(({ id, archivedAt }) => ({ id, archivedAt }));
              if (await controller.deleteArchivedModels(items)) {
                setSelectedVersions(new Map());
                setBatchReview(null);
              }
            } }, busy?.type === "archive:delete-batch" ? t("正在删除…") : t("确认批量删除")))) : null,
        rows.map((model, index) => {
          const { id, archivedAt } = model;
          const name = model.name || id;
          const canDelete = versions.has(id) && versions.get(id) === archivedAt;
          const confirming = canDelete && pending?.id === id && pending.archivedAt === archivedAt;
          const submitting = busy?.type === "archive:delete" && busy.id === id;
          return h("div", { key: id || index, className: "localinfer-archived-model", "data-archived-model-id": id },
            canDelete ? h("label", { className: "localinfer-archived-select" },
              h("input", { type: "checkbox", "aria-label": t("选择归档配置 ") + name, checked: selectedVersions.get(id) === archivedAt,
                disabled: selectionLocked, onChange: (event) => setChecked(id, archivedAt, event.target.checked) }), h("strong", null, name)) : h("strong", null, name),
            h("div", { className: "localinfer-archived-actions" },
              h("span", null, model.backendName || backendInfo(data, backendId(model)).name),
              canDelete ? h(Button, { icon: "trash", variant: "ghost", title: t("删除归档配置"), "aria-label": t("删除归档配置 ") + name,
                "aria-expanded": confirming, disabled: selectionLocked, onClick: () => setPending({ id, archivedAt }) }) : null),
            h("code", null, model.artifactPath || model.modelPath || id),
            h("span", { className: "ninfer-field-hint" }, messageText(model.archiveReason || model.archivedReason || model.archive?.reason || t("已归档"))),
            archivedAt || model.archive?.at ? h("small", null, deploymentDate(archivedAt || model.archive.at)) : null,
            model.archiveEvidence ? h("code", null, typeof model.archiveEvidence === "string" ? model.archiveEvidence : messageText(model.archiveEvidence)) : null,
            confirming ? h("div", { className: "localinfer-archived-confirm", role: "group", "aria-label": t("确认删除归档配置 ") + name },
              h("span", null, t("永久删除「{}」的归档配置？", name)),
              h("div", { className: "localinfer-asset-actions" },
                h(Button, { autoFocus: true, disabled: Boolean(busy), onClick: () => setPending(null) }, t("取消")),
                h(Button, { icon: "trash", variant: "danger", disabled: Boolean(busy), onClick: async () => {
                  if (await controller.deleteArchivedModel(id, archivedAt)) setPending(null);
                } }, submitting ? t("正在删除…") : t("确认删除配置")))) : null);
        })) : null;
    }
    function PinnedModels({ controller, state }) {
      const models = visibleModels(state.data);
      const pinned = stringIds(state.data?.settings?.pinnedModelIds).map((id) => models.find((model) => model.id === id)).filter(Boolean);
      if (!pinned.length) return null;
      const choose = (model) => controller.select(model.id);
      return h("section", { className: "localinfer-pinned-models", "aria-labelledby": "localinfer-pinned-title" },
        h("h2", { id: "localinfer-pinned-title" }, t("置顶模型")),
        h("div", { className: "ninfer-models", id: "localinfer-pinned-grid" }, pinned.map((model) =>
          h(ModelEntry, { key: model.id, model, controller, state, choose, pinned: true, inPinnedSection: true }))));
    }
    function ManagedDirectory({ state, controller, context, section = false }) {
      const saved = managedDirectoryPath(state.data);
      if (saved === null) return null;
      const { draft, error } = state.managedDirectory;
      const value = draft ?? saved;
      const path = value.trim();
      const changed = path !== saved;
      const validation = changed && !validManagedDirectory(path) ? t(managedDirectoryInvalid) : "";
      const saving = state.busy?.type === "managed-directory:save";
      const disabled = Boolean(state.busy) || state.modelDownloads.pending?.action === "start";
      const canSave = changed && !validation && !disabled;
      const id = `localinfer-managed-directory-${context}`;
      return h("form", {
        className: "localinfer-managed-directory" + (section ? " localinfer-settings-section" : ""),
        "data-managed-directory": context, "aria-labelledby": id + "-label",
        onSubmit: (event) => { event.preventDefault(); if (canSave) return controller.saveManagedDirectory(); },
      },
        h("div", { className: "localinfer-managed-directory-row" },
          h("label", { className: "ninfer-field", htmlFor: id },
            h("span", { className: "ninfer-field-title", id: id + "-label" }, t("托管目录")),
            h("input", { id, name: "managedDirectory", className: "ninfer-input ninfer-mono", value,
              placeholder: t("本机绝对路径"), spellCheck: false, autoComplete: "off", disabled,
              autoFocus: context === "model-download" && !saved && !disabled,
              "aria-describedby": id + "-hint" + (validation || error ? " " + id + "-error" : ""),
              "aria-invalid": Boolean(validation), onChange: (event) => controller.editManagedDirectory(event.target.value) })),
          saved && changed ? h(Button, { variant: "ghost", disabled, onClick: () => controller.editManagedDirectory(null) }, t("撤销修改")) : null,
          h(Button, { type: "submit", disabled: !canSave }, saving ? t("保存中…") : t("保存托管目录"))),
        h("p", { className: "ninfer-field-hint", id: id + "-hint" }, t("下载的模型权重、安装包和构建产物共用此目录。保存只记录路径，新目录会在任务开始时创建。")),
        !saved ? h("p", { className: "ninfer-field-hint", role: "status" }, t(managedDirectoryRequired))
          : changed ? h("p", { className: "ninfer-field-hint", role: "status" }, t("当前任务使用已保存的目录 · "), h("code", null, saved)) : null,
        error || validation ? h("div", { className: "ninfer-inline-error", role: "alert", id: id + "-error" }, h(ErrorMessage, { value: error || validation })) : null);
    }

    function ManagedDestination({ directory, path, label }) {
      if (!directory) return null;
      const exact = isLocalAbsolutePath(path);
      return h("p", { className: "ninfer-field-hint localinfer-managed-destination" }, exact ? label : t("托管目录"), " · ", h("code", null, exact ? path : directory));
    }

    const modelDownloadProviders = { huggingface: "Hugging Face", modelscope: "ModelScope" };
    const modelDownloadNetworks = translatedLabels({ dual: "IPv4 + IPv6", ipv6: "仅 IPv6" });
    const modelDownloadStatuses = translatedLabels({ queued: "排队中", downloading: "下载中", verifying: "校验中", paused: "已暂停", error: "下载失败", completed: "已完成" });

    function ModelDownloadPreview({ plan, directory, starting, disabled, onStart }) {
      const [showFiles, setShowFiles] = React.useState(false);
      const exactSize = plan.bytesTotal.toLocaleString(uiLocale()) + " B";
      const size = plan.bytesTotal >= 1024 ** 2 ? `${assetSize(plan.bytesTotal)}（${exactSize}）` : exactSize;
      const summary = [modelDownloadProviders[plan.provider], plan.repo, modelDownloadNetworks[plan.network]].filter(Boolean).join(" · ");
      return h("div", { className: "localinfer-model-download-preview" },
        h("div", { className: "localinfer-model-download-line", role: "status" },
          h("strong", null, t("{} 个文件 · {}", plan.filesTotal.toLocaleString(uiLocale()), size)),
          h("span", { className: "ninfer-muted", title: text(plan.revision) }, summary, plan.revision ? " · " + text(plan.revision).slice(0, 12) : "")),
        h(ManagedDestination, { directory, path: plan.destination, label: t("下载位置") }),
        h("div", { className: "localinfer-model-download-line" },
          plan.files.length === 1 ? h("code", null, plan.files[0].path) : h("details", {
            onToggle: (event) => setShowFiles(event.currentTarget.open),
          }, h("summary", null, t("查看文件清单")), showFiles ? h("ul", { className: "localinfer-model-download-files" }, plan.files.map((file) =>
            h("li", { key: file.path }, h("code", null, file.path), " · ", assetSize(file.size)))) : null),
          h(Button, { variant: "primary", disabled, onClick: onStart }, starting ? t("正在提交…") : t("开始下载"))));
    }

    function ModelDownloadJob({ job, pending, error, onAction, onImport, importDisabled }) {
      const [selection, setSelection] = React.useState("");
      const completed = job.status === "completed";
      const paths = completed ? stringIds(job.importPaths ?? [job.path]).filter(isLocalAbsolutePath) : [];
      const selectedPath = paths.length === 1 ? paths[0] : paths.includes(selection) ? selection : "";
      const action = modelDownloadJobAction(job);
      const actionLabel = action === "pause" ? t("暂停下载") : job.status === "error" ? t("重试下载") : t("继续下载");
      const repo = text(job.repo);
      return h("li", { className: "localinfer-model-download-job", "data-model-download-job": job.id },
        h("div", { className: "localinfer-model-download-line" },
          h("strong", null, repo),
          h("span", { className: "ninfer-muted" }, [modelDownloadProviders[job.provider], modelDownloadNetworks[job.network]].filter(Boolean).join(" · ")),
          action ? h(Button, { variant: "ghost", disabled: Boolean(pending), "aria-label": `${actionLabel} ${repo}`, onClick: () => onAction(action, job.id) },
            pending?.id === job.id ? t("正在提交…") : actionLabel) : null),
        h(DownloadProgress, { models: job, label: modelDownloadStatuses[job.status] || t("状态未知"), formatBytes: assetSize, completed }),
        job.error ? h("div", { className: "ninfer-inline-error" }, h(ErrorMessage, { value: job.error })) : null,
        error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: error })) : null,
        completed && job.path ? h("code", { className: "ninfer-field-hint" }, text(job.path)) : null,
        completed && paths.length ? h("div", { className: "localinfer-model-download-line" },
          paths.length > 1 ? h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("选择导入路径")),
            h("select", { className: "ninfer-input", value: selectedPath, onChange: (event) => setSelection(event.target.value) },
              h("option", { value: "" }, t("请选择模型文件或目录")), paths.map((path) => h("option", { value: path, key: path }, path)))) : null,
          h(Button, { disabled: importDisabled || !selectedPath, onClick: () => onImport(selectedPath) }, t("导入模型"))) : null,
        completed && !paths.length ? h("p", { className: "ninfer-field-hint" }, t("此下载没有可导入的模型。")) : null);
    }

    function ModelDownloadPanel({ controller, state, onImport, importDisabled }) {
      React.useEffect(() => controller.watchModelDownloads(), [controller]);
      const { url, network, plan, jobs, pending, loading, actionError, listError } = state.modelDownloads;
      const working = Boolean(pending && pending.action !== "preview");
      const directoryReady = managedDirectoryReady(state);
      const submit = (event) => { event.preventDefault(); return controller.modelDownloadAction("preview"); };
      return h("section", { id: MODEL_DOWNLOAD_ID, className: "localinfer-model-download", "aria-label": t("链接下载") },
        h(ManagedDirectory, { state, controller, context: "model-download" }),
        h("form", { className: "localinfer-model-download-form", onSubmit: submit, "aria-label": t("预览模型链接") },
          h("label", { className: "ninfer-field localinfer-model-download-url" }, h("span", { className: "ninfer-field-title" }, t("模型链接")),
            h("input", { type: "url", name: "url", className: "ninfer-input", value: url, disabled: working, required: true,
              autoFocus: managedDirectoryPath(state.data) !== "", spellCheck: false, autoComplete: "off", placeholder: "Hugging Face / ModelScope",
              "aria-describedby": MODEL_DOWNLOAD_ID + "-scope", onChange: (event) => controller.editModelDownload({ url: event.target.value }) })),
          h("label", { className: "ninfer-field localinfer-model-download-network" }, h("span", { className: "ninfer-field-title" }, t("网络策略")),
            h("select", { name: "network", className: "ninfer-input", value: network, disabled: working,
              "aria-describedby": MODEL_DOWNLOAD_ID + "-network", onChange: (event) => controller.editModelDownload({ network: event.target.value }) },
              Object.entries(modelDownloadNetworks).map(([value, label]) => h("option", { key: value, value }, label)))),
          h(Button, { type: "submit", disabled: Boolean(pending) || !url.trim() || !directoryReady }, pending?.action === "preview" ? t("正在预览…") : t("预览下载")),
          h("p", { className: "ninfer-field-hint" }, h("span", { id: MODEL_DOWNLOAD_ID + "-scope" }, t("仓库链接预览整个仓库。分片 GGUF 链接会包含同组分片。")), " ",
            h("span", { id: MODEL_DOWNLOAD_ID + "-network" }, t("仅 IPv6 适用于 API 请求、文件下载及所有重定向。")))),
        actionError && !jobs.some((job) => job.id === actionError.id) ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: actionError })) : null,
        plan ? h(ModelDownloadPreview, { key: plan.id, plan, directory: managedDirectoryPath(state.data), starting: pending?.action === "start", disabled: Boolean(pending) || !directoryReady,
          onStart: () => controller.modelDownloadAction("start", plan.id) }) : null,
        listError ? h("div", { className: "localinfer-model-download-line" },
          h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: listError })),
          h(Button, { variant: "ghost", disabled: loading || working, onClick: () => controller.refreshModelDownloads() }, t("重试读取任务"))) : null,
        loading && !jobs.length && !listError ? h("p", { className: "ninfer-field-hint", role: "status" }, t("正在读取下载任务…")) : null,
        jobs.length ? h("ul", { className: "localinfer-model-download-jobs", role: "list", "aria-label": t("模型下载任务") },
          jobs.map((job) => h(ModelDownloadJob, { key: job.id, job, pending, error: actionError?.id === job.id ? actionError : null,
            onAction: controller.modelDownloadAction, onImport, importDisabled }))) : null);
    }

    function ModelPicker({ controller, state, importRequest, requestImport, openSettings, openImportEngineSetup }) {
      const [query, setQuery] = React.useState(""), [sort, setSort] = React.useState("name");
      const [location, setLocation] = React.useState("");
      const [downloadOpen, setDownloadOpen] = React.useState(false);
      const directEndpoint = importRequest?.mode === "endpoint";
      const importing = Boolean(importRequest) && !directEndpoint;
      const remembered = React.useRef({});
      const models = visibleModels(state.data), selected = models.find((model) => model.id === state.selectedId);
      const backends = visibleBackends(state.data);
      const active = state.selectedBackend || (selected ? backendId(selected) : backends.find((backend) => backend.id === "ninfer")?.id || backends[0]?.id || "library");
      const savedDraft = importRequest?.savedDraft;
      const suggested = savedDraft?.engineType || importRequest?.recommendedBackend || importRequest?.engineType;
      const compatible = importRequest?.compatibleBackends || [];
      const importBackends = backends.filter((backend) => backend.id !== GENERIC_ENDPOINT_BACKEND);
      const firstModel = state.data?.models?.length === 0 && !state.selectedBackend;
      const firstBackend = firstModel && importBackends.find((backend) => backend.id === "llamacpp" && !endpointOnlyBackend(backend));
      const importBackend = importBackends.find((backend) => backend.id === suggested && !endpointOnlyBackend(backend))?.id
        || importBackends.find((backend) => compatible.includes(backend.id) && !endpointOnlyBackend(backend))?.id
        || firstBackend?.id || importBackends.find((backend) => backend.id === active)?.id
        || importBackends.find((backend) => backend.id === "ninfer")?.id || importBackends[0]?.id;
      const endpointBackends = backends.filter((backend) => backend.endpointSupported !== false);
      const endpointBackend = endpointBackends.find((backend) => backend.id === GENERIC_ENDPOINT_BACKEND)?.id
        || endpointBackends.find((backend) => backend.id === "ninfer")?.id || endpointBackends[0]?.id;
      const openImport = (request) => {
        if (request) setDownloadOpen(false);
        controller.clearEndpointDiscovery();
        requestImport(request);
      };
      const downloadButton = () => h(Button, {
        variant: "ghost", disabled: !state.data, "aria-expanded": downloadOpen,
        "aria-controls": downloadOpen ? MODEL_DOWNLOAD_ID : undefined,
        onClick: () => setDownloadOpen((open) => !open),
      }, t("链接下载"));
      const downloadBackend = importBackends.find((backend) => backend.id === importBackend && !endpointOnlyBackend(backend))
        || importBackends.find((backend) => !endpointOnlyBackend(backend));
      const downloadPanel = downloadOpen ? h(ModelDownloadPanel, {
        key: "model-download", controller, state,
        importDisabled: Boolean(state.busy) || !downloadBackend,
        onImport: (path) => {
          if (path && downloadBackend && !state.busy) openImport({ path, recommendedBackend: downloadBackend.id, fromDownload: true });
        },
      }) : null;
      const connectButton = () => h(Button, {
        disabled: !state.data || !endpointBackend || Boolean(state.busy),
        "data-connect-existing-service": true, "aria-expanded": directEndpoint,
        "aria-controls": directEndpoint && endpointBackend ? ENDPOINT_FORM_ID : undefined,
        onClick: () => openImport(directEndpoint ? null : { mode: "endpoint" }),
      }, t("连接已有服务"));
      const pinnedIds = new Set(stringIds(state.data?.settings?.pinnedModelIds));
      const locations = [...new Set(models.map((model) => model.nodeId || "local"))];
      const nodeFilter = locations.includes(location) ? location : "";
      const scoped = nodeFilter ? models.filter((model) => (model.nodeId || "local") === nodeFilter) : models;
      const counts = Object.fromEntries([...backends.map((backend) => [backend.id, scoped.filter((model) => backendId(model) === backend.id).length]), ["library", state.data?.library?.entries?.length || 0]]);
      const choose = (model) => { if (model) { remembered.current[backendId(model)] = model.id; controller.select(model.id); } };
      const changeCategory = (next) => { if (selected) remembered.current[backendId(selected)] = selected.id; controller.selectCatalogCategory(next, remembered.current[next]); };
      const matching = scoped.filter((model) => backendId(model) === active), visible = matching.filter((model) => modelMatches(model, query));
      visible.sort((a, b) => sort === "size" ? (b.totalBytes || b.bytes || 0) - (a.totalBytes || a.bytes || 0) : text(a.name || a.id).localeCompare(text(b.name || b.id), uiLocale(), { numeric: true }));
      const card = (model) => h(ModelEntry, { key: model.id, model, controller, state, choose, pinned: pinnedIds.has(model.id) });
      const formBackend = directEndpoint ? endpointBackend : importBackend;
      const importForm = importRequest && formBackend ? h(ModelImport, {
        key: directEndpoint ? `endpoint:${formBackend}` : `${importRequest.path || formBackend}:${importRequest.setupVisits || 0}`,
        controller, state, initialBackend: formBackend, directEndpoint, savedDraft,
        initialEntry: importRequest.path ? importRequest : null, close: () => requestImport(null),
        openEngineSetup: openImportEngineSetup,
      }) : null;
      if (state.data && !state.data.models.length && !counts.library && active !== "library") {
        return h("section", { className: "ninfer-model-section", "aria-labelledby": "ninfer-models-title" },
          h("div", { className: "ninfer-section-head" }, h("h2", { id: "ninfer-models-title" }, t("模型库"))),
          importForm || h("div", { className: "ninfer-empty ninfer-empty--small", "data-localinfer-empty": "workspace" },
            h("strong", null, t("添加第一个模型")),
            h("p", null, t("在设置中可登记运行时和扫描目录。")),
            h("div", { className: "localinfer-empty-actions" },
              h(Button, { variant: "primary", disabled: Boolean(state.busy) || !importBackend, onClick: () => openImport({}) }, t("导入模型")),
              connectButton(), downloadButton(), h(Button, { onClick: openSettings }, t("设置与扫描")))),
          downloadPanel,
          h(ArchivedProfiles, { data: state.data, controller, busy: state.busy }));
      }
      return h("section", { className: "ninfer-model-section", "aria-labelledby": "ninfer-models-title" },
        h("div", { className: "ninfer-section-head ninfer-model-heading" }, h("h2", { id: "ninfer-models-title" }, t("模型库")), h("span", { className: "ninfer-muted" }, models.length + t(" 配置 · ") + models.filter(isRunning).length + t(" 运行中")), h("label", { className: "ninfer-mode-switch" }, h("input", { type: "checkbox", role: "switch", checked: state.data?.settings?.multiModel !== false, disabled: Boolean(state.busy) || !state.data, onChange: (event) => controller.setMultiModel(event.target.checked) }), t("多模型共存")),
          h("div", { className: "localinfer-model-add-actions" },
            h(Button, { disabled: !state.data || !importBackend || Boolean(state.busy), onClick: () => openImport(importing ? null : {}) }, importing ? t("收起导入") : t("导入模型")),
            connectButton(), downloadButton())),
        downloadPanel,
        h("div", { className: "ninfer-catalog-tabs", role: "group", "aria-label": t("模型后端分类") }, [...backends.map((backend) => [backend.id, backend.name]), ["library", t("全部文件")]].map(([key, label]) => h("button", { type: "button", key, "data-model-category": key, "aria-pressed": active === key, className: active === key ? "is-active" : "", onClick: () => changeCategory(key) }, label, h("span", null, counts[key])))),
        importForm,
        h("div", { className: "ninfer-catalog-toolbar" }, h("label", { className: "ninfer-search" }, h(Icon, { name: "search", size: 15 }), h("input", { type: "search", "aria-label": t("搜索模型库"), placeholder: t("搜索名称、架构或路径…"), value: query, onChange: (event) => setQuery(event.target.value) })), locations.some((id) => id !== "local") && active !== "library" ? h("select", {
            className: "ninfer-input localinfer-location-filter", "aria-label": t("按部署节点筛选模型"), value: nodeFilter,
            onChange: (event) => setLocation(event.target.value),
          }, h("option", { value: "" }, t("所有节点")), locations.map((id) => h("option", { key: id, value: id }, locationLabel(state.data, id)))) : null,
          h("select", { className: "ninfer-input", "aria-label": t("模型库排序"), value: sort, onChange: (event) => setSort(event.target.value) }, h("option", { value: "name" }, t("名称排序")), h("option", { value: "size" }, t("大小排序")))),
        active === "library" ? h(LibraryView, { library: state.data?.library, models, query, sort, choose, bind: requestImport }) : h(React.Fragment, null,
          h("div", { className: "ninfer-library-count", role: "status" }, t("显示 {} / {} 个 {} 配置", visible.length, matching.length, backendInfo(state.data, active).name)),
          visible.length ? h("div", { id: "localinfer-catalog-grid", className: "ninfer-models" + (matching.length > 8 ? " is-scrollable" : ""), role: "group", "aria-label": t("选择部署模型") }, visible.map((model) => card(model))) : h("div", { className: "ninfer-empty ninfer-empty--small" }, state.loading ? t("正在读取模型…") : query ? t("没有匹配的模型。") : t("此后端尚无模型。导入本机模型，或连接已有推理服务。"))), h(ArchivedProfiles, { data: state.data, controller, busy: state.busy }));
    }

    function useBindingInspection(controller, target, auto) {
      const fingerprint = stable(target), revision = React.useRef(0);
      const [inspection, setInspection] = React.useState(null);
      const inspect = async () => {
        if (!target.id && !target.path) return;
        const current = ++revision.current;
        setInspection({ fingerprint, pending: true });
        try {
          const result = await controller.inspectBinding(target);
          if (!Array.isArray(result.backends) || typeof result.path !== "string") throw new Error(t("服务未返回模型绑定清单。"));
          if (revision.current === current) setInspection({ fingerprint, result });
        } catch (error) {
          if (revision.current === current) setInspection({ fingerprint, error: error.message });
        }
      };
      React.useEffect(() => {
        if (!auto || !isLocalAbsolutePath(target.path)) return;
        const timer = globalThis.setTimeout(inspect, 300);
        return () => { globalThis.clearTimeout(timer); ++revision.current; };
      }, [controller, fingerprint, auto]);
      return { ...(inspection?.fingerprint === fingerprint ? inspection : {}), inspect };
    }

    function BindingReview({ controller, data, target, inspection, id, engineType, onSuggest, onApply, disabled }) {
      const [script, setScript] = React.useState(""), [preview, setPreview] = React.useState(null);
      const revision = React.useRef(0), fingerprint = stable({ ...target, script });
      const history = preview?.fingerprint === fingerprint ? preview : null;
      const { result, pending, error } = inspection;
      const visible = new Set(visibleBackends(data).map((row) => row.id));
      const suggestion = bindingBackend(result, result?.suggestedBackend);
      const selected = bindingBackend(result, engineType);
      const currentFormats = bindingFormats(backendInfo(data, engineType));
      const applyFields = history?.result ? historyFields(history.result) : null;
      const previewHistory = async () => {
        const current = ++revision.current;
        setPreview({ fingerprint, pending: true });
        try {
          const result = await controller.inspectLaunchHistory({ ...target, ...(script.trim() ? { script: script.trim() } : {}) });
          if (revision.current === current) setPreview({ fingerprint, result });
        } catch (error) {
          if (revision.current === current) setPreview({ fingerprint, error: error.message });
        }
      };
      return h("section", { id, className: "localinfer-binding-review", "aria-label": t("本机模型引擎绑定") },
        h("div", { className: "localinfer-binding-head" },
          h("div", null, h("strong", null, t("引擎兼容性")), currentFormats ? h("span", { className: "ninfer-field-hint" }, backendInfo(data, engineType).name + " · " + currentFormats) : null),
          h(Button, { id: id + "-inspect", disabled: disabled || pending || (!target.path && !target.id), onClick: inspection.inspect }, pending ? t("正在检查…") : t("检查模型格式"))),
        error ? h("p", { className: "ninfer-field-error", role: "alert" }, error) : null,
        result ? h("div", { className: "localinfer-binding-result", "data-binding-format": text(result.format), "aria-live": "polite" },
          h("p", null, t("识别格式 · "), h("strong", null, text(result.format) || t("未知")), result.reason ? " · " + messageText(result.reason) : ""),
          selected?.compatible === false && selected.reason ? h("p", { className: "ninfer-field-error" }, selected.name + " · " + messageText(selected.reason)) : null,
          result.backends.some((row) => row.compatible && visible.has(row.id)) ? h("p", { className: "ninfer-field-hint" }, t("兼容后端 · ") + result.backends.filter((row) => row.compatible && visible.has(row.id)).map((row) => row.name || row.id).join(" / ")) : null,
          suggestion?.compatible && visible.has(suggestion.id) && onSuggest ? h(Button, { variant: "ghost", disabled, "data-binding-suggestion": suggestion.id,
            onClick: () => onSuggest(suggestion.id, suggestion.runtimes?.find((runtime) => runtime.id === result.recommendedRuntimeId && bindingRuntimeReady(runtime))?.id || "", result.path) }, t("选用建议 · ") + suggestion.name) : null) : null,
        onApply ? h("details", { className: "localinfer-binding-history" }, h("summary", null, t("历史启动参数")),
          h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("启动命令或 JSON argv")),
            h("textarea", { id: id + "-history-input", className: "ninfer-input ninfer-mono", rows: 3, spellCheck: false, value: script,
              onChange: (event) => { ++revision.current; setScript(event.target.value); setPreview(null); } })),
          h("div", { className: "localinfer-binding-head" }, h("span", { className: "ninfer-field-hint" }, target.id ? t("留空读取该模型上次记录的启动命令。") : t("粘贴启动命令、JSON argv 或基准收据。")),
            h(Button, { id: id + "-history-preview", disabled: disabled || history?.pending || !script.trim() && !target.id, onClick: previewHistory }, history?.pending ? t("正在解析…") : t("预览历史配置"))),
          history?.error ? h("p", { className: "ninfer-field-error", role: "alert" }, history.error) : null,
          applyFields ? h("div", { className: "localinfer-binding-result", role: "status" },
            h(FactGrid, { value: { [t("来源")]: history.result.source, [t("后端")]: backendInfo(data, applyFields.engineType).name, [t("模型路径")]: applyFields.modelPath,
              [t("运行时")]: applyFields.engineRuntimeId || applyFields.enginePath || t("待选择"), [t("草稿路径")]: applyFields.draftPath, [t("Engram 路径")]: applyFields.engramPath } }),
            Object.keys(applyFields.options || {}).length ? h("pre", { className: "localinfer-binding-options", "aria-label": t("历史参数预览") }, pretty(applyFields.options)) : null,
            Array.isArray(history.result.warnings) && history.result.warnings.length ? h("ul", { className: "localinfer-action-blockers" }, history.result.warnings.map((warning, index) => h("li", { key: index }, messageText(warning)))) : null,
            history.result.canApply !== true ? h("p", { className: "ninfer-field-hint" }, t("请检查模型文件和兼容运行时。")) : null,
            h(Button, { id: id + "-history-apply", variant: "primary", disabled: disabled || history.result.canApply !== true || !visible.has(applyFields.engineType), onClick: () => onApply(applyFields) }, t("应用到草稿"))) : null) : null);
    }

    function ImportParameter({ field, value, onChange, inheritProfile }) {
      const id = "localinfer-import-option-" + field.key;
      const inheritLabel = inheritProfile ? t("沿用启动配置") : t("引擎默认");
      const placeholder = inheritProfile || field.default == null ? inheritLabel : text(field.default);
      return h("label", { className: "ninfer-field", htmlFor: id }, h("span", { className: "ninfer-field-title" }, field.label || field.key),
        field.choices?.length || field.type === "boolean" ? h("select", { id, className: "ninfer-input", value: text(value), onChange: (event) => onChange(event.target.value) }, h("option", { value: "" }, inheritLabel), (field.choices || [{ value: true, label: t("启用") }, { value: false, label: t("关闭") }]).map((choice, index) => { const item = typeof choice === "object" ? choice : { value: choice, label: text(choice) }; return h("option", { key: index, value: text(item.value) }, item.label || text(item.value)); }))
          : field.type === "number" ? h(NumberControl, { field: inheritProfile ? { ...field, default: undefined } : field, value: value ?? "", id, onChange, inheritLabel: inheritProfile ? inheritLabel : undefined })
          : h("input", { id, className: "ninfer-input", value: text(value), placeholder, onChange: (event) => onChange(event.target.value) }),
        h("span", { className: "ninfer-field-hint" }, field.description || "--" + field.key));
    }
    function ModelImport({ controller, state, initialBackend, initialEntry, directEndpoint, savedDraft, close, openEngineSetup }) {
      const [draft, setDraft] = React.useState(() => savedDraft || makeModelImportDraft(state.data, initialBackend, initialEntry, directEndpoint ? "endpoint" : undefined));
      const [error, setError] = React.useState("");
      const edit = (patch) => setDraft((previous) => ({ ...previous, ...patch }));
      const backend = backendInfo(state.data, draft.engineType), local = draft.connectMode !== "endpoint";
      const launchProfiles = importLaunchProfiles(draft, backend);
      const launchProfile = selectedImportLaunchProfile(draft, launchProfiles);
      const target = { path: local ? bindingPath(draft) : "" };
      const inspection = useBindingInspection(controller, target, local);
      const binding = inspection.result;
      const runtimes = backendRuntimes(state.data, draft.engineType);
      const incompatible = local && binding && bindingBackend(binding, draft.engineType)?.compatible !== true;
      const runtimeId = importRuntimeId(draft, backend, runtimes);
      const invalidRuntime = local && Boolean(runtimeId) && !runtimes.some((runtime) => runtime.id === runtimeId && bindingRuntimeReady(runtime));
      const registryRequired = requiresRegistryRuntime(backend);
      const runtimeRequired = registryRequired || (backend.runtimeSelectionRequired && !draft.enginePath?.trim());
      const configuredRuntime = !registryRequired && (draft.enginePath?.trim() ||
        (backend.hasConfiguredRuntime ?? engineReady(state.data, { engineType: backend.id })));
      const needsEngine = local && !endpointOnlyBackend(backend) && !configuredRuntime && !runtimes.some(bindingRuntimeReady);
      const prepareEngine = () => {
        controller.clearEndpointDiscovery();
        openEngineSetup({ ...draft, apiKey: "" });
      };
      const selectEngine = (type, engineRuntimeId = "", modelPath = draft.modelPath) => edit({
        engineType: type, engineRuntimeId, modelPath, enginePath: "", remoteModelId: "",
        ...(type !== draft.engineType ? { options: {}, launchProfile: undefined } : {}),
        connectMode: endpointOnlyBackend(backendInfo(state.data, type)) ? "endpoint" : draft.connectMode,
      });
      const schema = schemaFor(state.data?.schemas?.[draft.engineType] || backend.parameters || (draft.engineType === "ninfer" ? state.data?.schema : []), draft.options);
      const discovered = controller.endpointDiscoveryFor(draft);
      const dismiss = () => { controller.clearEndpointDiscovery(); edit({ apiKey: "" }); close(); };
      const submit = async (event) => {
        event.preventDefault();
        try {
          if (incompatible || invalidRuntime) throw new Error(t("请选择接受此模型格式的后端和就绪运行时。"));
          const selected = discovered?.result?.models.find((model) => model.id === draft.remoteModelId);
          const suggestedName = typeof selected?.name === "string" ? selected.name.trim() : "";
          const submitted = directEndpoint && selected && !draft.name.trim()
            ? { ...draft, name: suggestedName || selected.id } : draft;
          modelImportInput(submitted, state.data);
          setError("");
          if (await controller.importModel(submitted)) { edit({ apiKey: "" }); close(); }
        }
        catch (cause) { setError(cause.message); }
      };
      const discover = async () => {
        if (await controller.discoverEndpoint(draft)) {
          const result = controller.endpointDiscoveryFor(draft);
          if (result) setDraft((previous) => controller.endpointDiscoveryFor(previous) === result ? { ...previous, remoteModelId: result.result?.models?.[0]?.id || "" } : previous);
        }
      };
      const endpointGuidance = backend.id === GENERIC_ENDPOINT_BACKEND
        ? t("输入 OpenAI 兼容服务的地址，然后选择服务返回的模型。")
        : backend.endpointOnly
          ? t("此后端的生产部署由集群计划管理，本面板通过已验证端点连接。")
          : backend.unavailableReason || t("本机启动命令尚未核验，可连接此后端的已有服务。");
      return h("form", {
        className: "localinfer-model-import", onSubmit: submit,
        id: directEndpoint ? ENDPOINT_FORM_ID : undefined, "data-endpoint-connection-form": directEndpoint || undefined,
        "aria-label": directEndpoint ? t("连接已有服务") : t("导入本地推理模型"),
      },
        h("fieldset", { className: "ninfer-fieldset", disabled: Boolean(state.busy) },
          h("div", { className: "ninfer-section-head" }, h("div", null,
            h("h3", directEndpoint ? null : { id: "localinfer-import-title", tabIndex: -1 }, directEndpoint ? t("连接已有服务") : t("导入模型")),
            h("p", { className: "ninfer-muted" }, directEndpoint ? t("输入 OpenAI 兼容服务的地址，然后选择服务返回的模型。") : t("登记本机权重，或验证已有 OpenAI 兼容服务。"))),
            h(Button, { variant: "ghost", icon: "close", onClick: dismiss, "aria-label": directEndpoint ? t("关闭服务连接") : t("关闭模型导入") })),
          !directEndpoint ? h("div", { className: "ninfer-paths" },
            h("label", { className: "ninfer-field", htmlFor: "localinfer-import-backend" }, h("span", { className: "ninfer-field-title" }, t("推理后端")), h("select", { id: "localinfer-import-backend", className: "ninfer-input", value: draft.engineType, onChange: (event) => selectEngine(event.target.value) }, visibleBackends(state.data).map((item) => h("option", { key: item.id, value: item.id,
               disabled: Boolean(local && binding && bindingBackend(binding, item.id)?.compatible !== true) }, item.name + (bindingFormats(item) ? " · " + bindingFormats(item) : ""))))),
            h("label", { className: "ninfer-field", htmlFor: "localinfer-import-mode" }, h("span", { className: "ninfer-field-title" }, t("模型来源")), h("select", { id: "localinfer-import-mode", className: "ninfer-input", value: draft.connectMode, onChange: (event) => edit({ connectMode: event.target.value, remoteModelId: "" }) }, h("option", { value: "local", disabled: endpointOnlyBackend(backend) }, t("本机文件 · 由 LocalInfer 管理")), h("option", { value: "endpoint" }, t("已有服务 · 连接与发现")))),
            h(PathField, { label: t("模型名称"), name: "importName", value: draft.name, onChange: (name) => edit({ name }) }),
            h(PathField, { label: t("配置 ID（可选）"), name: "importId", hint: t("留空由服务生成，供主会话与子代理识别。"), value: draft.id, onChange: (id) => edit({ id }) })) : null,
          !directEndpoint && endpointOnlyBackend(backend) ? h("p", { className: "localinfer-backend-note" }, endpointGuidance) : null,
          local ? h(React.Fragment, null,
            h("div", { className: "ninfer-paths" },
              h(PathField, { label: ggufBackend(draft.engineType) ? t("GGUF 文件路径") : draft.engineType === "basalt" ? t("Basalt 模型包路径") : t("模型路径"), name: "importModelPath", autoFocus: initialEntry?.fromDownload === true && !savedDraft, hint: bindingFormats(backend) ? t("支持格式 · ") + bindingFormats(backend) : t("填写本机模型文件或目录。"), value: draft.modelPath, onChange: (modelPath) => edit({ modelPath }) }),
              h("label", { className: "ninfer-field", htmlFor: "localinfer-import-runtime" }, h("span", { className: "ninfer-field-title" }, backend.launchKind === "python" ? t("Python 运行时") : t("推理运行时")), h("select", { id: "localinfer-import-runtime", className: "ninfer-input", value: runtimeId, onChange: (event) => edit({ engineRuntimeId: event.target.value, enginePath: "" }) }, h("option", { value: "" }, runtimeRequired ? t("请选择已登记且就绪的运行时") : needsEngine ? t("暂无就绪运行时") : draft.enginePath ? t("已选手动运行时") : t("使用此后端默认运行时")), draft.engineRuntimeId && !runtimes.some((row) => row.id === draft.engineRuntimeId) ? h("option", { value: draft.engineRuntimeId, disabled: true }, t("当前运行时不兼容 · ") + draft.engineRuntimeId) : null, runtimes.map((runtime) => h("option", { key: runtime.id, value: runtime.id, disabled: !bindingRuntimeReady(runtime) }, bindingRuntimeLabel(runtime)))), h("span", { className: "ninfer-field-hint" }, runtimes.length ? t("只列出与此后端匹配的运行时。") : t("尚无此后端的登记，可在「后端运行时」中导入。"))),
              launchProfile ? h("label", { className: "ninfer-field", htmlFor: "localinfer-import-launch-profile" },
                h("span", { className: "ninfer-field-title" }, t("启动配置")),
                h("select", { id: "localinfer-import-launch-profile", className: "ninfer-input", value: launchProfile,
                  onChange: (event) => edit({ launchProfile: event.target.value }), "aria-describedby": "localinfer-import-launch-profile-hint" },
                  launchProfiles.map((profile) => h("option", { key: profile, value: profile }, launchProfileLabels[profile]))),
                h("span", { className: "ninfer-field-hint", id: "localinfer-import-launch-profile-hint" }, t("填写的启动参数会覆盖所选配置。"))) : null,
              h(PathField, { label: t("服务端口"), name: "importPort", type: "number", placeholder: t("留空自动分配"), value: draft.port, onChange: (port) => edit({ port }) }),
              h(PathField, { label: t("CUDA 设备（可选）"), name: "importDevice", hint: t("例如 0 或 0,1；写入 CUDA_VISIBLE_DEVICES。留空继承运行时。"), value: draft.device, onChange: (device) => edit({ device }) })),
            needsEngine && !incompatible && state.data && openEngineSetup && backendVisible(state.data, backend.id) ? h("div", { className: "localinfer-discovery-row" },
              h("span", { className: "ninfer-field-hint" }, backend.name + t(" 暂无就绪运行时。安装时会保留已填写的模型配置。")),
              h(Button, { disabled: Boolean(state.busy), icon: "settings", "data-import-engine-setup": true, onClick: prepareEngine }, t("安装或编译引擎"))) : null,
            h(BindingReview, { controller, data: state.data, target, inspection, id: "localinfer-binding-import", engineType: draft.engineType,
              disabled: Boolean(state.busy), onSuggest: (type, id, path) => {
                const ready = backendRuntimes(state.data, type).some((runtime) => runtime.id === id && bindingRuntimeReady(runtime));
                selectEngine(type, ready ? id : "", path);
              }, onApply: (patch) => edit({ ...patch, launchProfile: "engine-default" }) }),
            schema.length ? h("details", { className: "localinfer-import-options", open: schema.length <= 8 }, h("summary", null, t("启动参数 · ") + schema.length + t(" 项")), h("div", { className: "ninfer-parameter-grid" }, schema.map((field) => h(ImportParameter, { key: field.key, field, value: draft.options[field.key], inheritProfile: launchProfile === "cpu", onChange: (value) => setDraft((previous) => ({ ...previous, options: { ...previous.options, [field.key]: value } })) })))) : null)
            : h("div", { className: "localinfer-endpoint-form" },
              h("div", { className: "ninfer-paths" }, h(PathField, { label: t("服务地址"), name: "importBaseUrl", autoFocus: directEndpoint, hint: t("例如 http://[::1]:8000/v1。"), value: draft.baseUrl, onChange: (baseUrl) => setDraft((previous) => ({ ...previous, baseUrl, remoteModelId: "",
                   apiKey: connectionOrigin(previous.baseUrl) === connectionOrigin(baseUrl) ? previous.apiKey : "" })) }), h("label", { className: "ninfer-field", htmlFor: "localinfer-import-api-key" }, h("span", { className: "ninfer-field-title" }, t("服务 API 密钥（可选）")), h("input", { id: "localinfer-import-api-key", className: "ninfer-input", type: "password", autoComplete: "new-password", value: draft.apiKey, onChange: (event) => edit({ apiKey: event.target.value, remoteModelId: "" }) }))),
              h("div", { className: "localinfer-discovery-row" }, h(Button, { disabled: !draft.baseUrl.trim() || Boolean(discovered?.pending), onClick: discover }, discovered?.pending ? t("正在发现…") : t("发现服务模型")), h("span", { className: "ninfer-muted" }, discovered?.result ? discovered.result.models.length + t(" 个模型 · 服务已响应") : t("读取服务的 /v1/models"))),
              discovered?.error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: discovered.error })) : null,
              discovered?.result ? h("label", { className: "ninfer-field", htmlFor: "localinfer-import-remote-model" }, h("span", { className: "ninfer-field-title" }, t("服务返回的模型 ID")), h("select", { id: "localinfer-import-remote-model", className: "ninfer-input", value: draft.remoteModelId, onChange: (event) => edit({ remoteModelId: event.target.value }) }, h("option", { value: "" }, t("请选择服务模型")), discovered.result.models.map((model) => h("option", { key: model.id, value: model.id }, model.name && model.name !== model.id ? model.name + " · " + model.id : model.id)))) : null,
              directEndpoint && draft.remoteModelId ? h(PathField, { label: t("模型显示名称（可选）"), name: "importName", hint: t("留空使用服务返回的模型名称。"), value: draft.name, onChange: (name) => edit({ name }) }) : null,
              h("p", { className: "ninfer-field-hint" }, t("登记时会再次验证所选模型。"))),
          error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: error })) : null,
          h("div", { className: "ninfer-global-settings-actions" }, h(Button, { variant: "ghost", onClick: dismiss }, t("取消")), h(Button, { type: "submit", variant: "primary", disabled: !state.data || Boolean(local && (inspection.pending || incompatible || invalidRuntime || runtimeRequired && !runtimeId)) || (!local && (!discovered?.result || !draft.remoteModelId)), "data-model-import-submit": true }, state.busy?.type === "model:import" ? t("导入中…") : local ? t("登记模型配置") : t("验证并导入服务模型")))));
    }

    const resourceParts = [
      ["weightsBytes", "模型权重", "weights"], ["deviceKVBytes", "Device KV", "kv"], ["gdnStateBytes", "GDN 状态", "gdn"],
      ["workspaceBytes", "工作区", "workspace"], ["hostKVBytes", "Host 缓存预算", "host"], ["cudaGraphBytes", "CUDA Graph", "graph"], ["otherBytes", "其他", "other"],
    ];
    const bytes = (value) => value == null || !Number.isFinite(Number(value)) ? t("未知") : (Number(value) / 1073741824).toLocaleString(uiLocale(), { maximumFractionDigits: 2 }) + " GiB";
    function memoryEstimate(totals) {
      const amount = totals?.physicalBytes;
      if (!Number.isFinite(amount) || (amount === 0 && totals.complete === false)) return t("用量待估算");
      return (totals.complete === false ? "≥ " : "") + bytes(amount);
    }
    function physicalPools(data, report) {
      if (Array.isArray(data?.occupancy?.pools) && data.occupancy.pools.length) return data.occupancy.pools;
      const hardware = report || data?.hardware || {}, memory = hardware.memory || {}, unified = memory.kind === "unified" || hardware.unifiedMemory === true;
      const totalBytes = memory.physicalTotalBytes ?? hardware.memoryTotalBytes, availableBytes = memory.availableBytes ?? hardware.memoryAvailableBytes;
      const usedBytes = hardware.memoryUsedBytes ?? (Number.isFinite(totalBytes) && Number.isFinite(availableBytes) ? Math.max(0, totalBytes - availableBytes) : null);
      const pools = [{ id: "system", name: unified ? t("统一物理内存") : t("CPU / 系统内存"), kind: unified ? "unified" : "system", totalBytes, availableBytes, usedBytes, source: hardware.memorySource || t("系统硬件快照") }];
      if (!unified && Array.isArray(hardware.gpus)) for (const [index, gpu] of hardware.gpus.entries()) {
        if (gpu.sharesSystemMemory) continue;
        pools.push({ id: "gpu-" + index, name: gpu.name || "GPU " + index, kind: "gpu", totalBytes: gpu.memoryTotalBytes, usedBytes: gpu.memoryUsedBytes, availableBytes: gpu.memoryFreeBytes ?? (Number.isFinite(gpu.memoryTotalBytes) && Number.isFinite(gpu.memoryUsedBytes) ? Math.max(0, gpu.memoryTotalBytes - gpu.memoryUsedBytes) : null), source: t("GPU 硬件快照") });
      }
      return pools;
    }
    function MemoryRing({ kind, label, value, segments }) {
      let offset = 0;
      const stops = [];
      for (const { color, width } of segments) {
        const end = Math.min(100, offset + width);
        if (end <= offset) continue;
        stops.push(`var(--localinfer-ring-${color}) ${offset}% ${end}%`);
        offset = end;
      }
      if (stops.length) stops.push(`var(--localinfer-ring-empty) ${offset}% 100%`);
      return h("div", { className: "localinfer-memory-ring", role: "img", "aria-label": label, "data-resource-ring": kind },
        h("span", { className: "localinfer-memory-ring-track", "aria-hidden": true,
          style: stops.length ? { backgroundImage: `conic-gradient(${stops.join(", ")})` } : undefined }),
        h("strong", { "aria-hidden": true }, value));
    }
    function PhysicalPool({ pool }) {
      const known = Number.isFinite(pool.totalBytes) && pool.totalBytes > 0 && Number.isFinite(pool.usedBytes) && pool.usedBytes >= 0;
      const percent = known ? Math.min(100, pool.usedBytes / pool.totalBytes * 100) : null;
      const value = percent === null ? t("未知") : Math.round(percent) + "%";
      const name = pool.kind === "unified" || pool.kind === "system" ? t(pool.name) : pool.name;
      const label = t("{} · {} · 已用 {} · 可用 {} · 总量 {}", name, percent === null ? t("占用率未知") : t("占用 ") + value, bytes(pool.usedBytes), bytes(pool.availableBytes), bytes(pool.totalBytes));
      return h("div", { className: "localinfer-physical-pool", "data-physical-pool": pool.id },
        h(MemoryRing, { kind: "observed", label, value, segments: percent === null ? [] : [{ color: "weights", width: percent }] }),
        h("div", { className: "localinfer-pool-detail" },
          h("div", { className: "localinfer-pool-heading" }, h("strong", null, name), h("span", null, bytes(pool.totalBytes))),
          h("div", { className: "localinfer-pool-values" }, h("span", null, t("已用 "), h("strong", null, bytes(pool.usedBytes))), h("span", null, t("可用 "), h("strong", null, bytes(pool.availableBytes)))),
          h("small", { className: "ninfer-field-hint" }, pool.source || t("来源未报告"))));
    }
    function ResourceOverview({ state, controller, children }) {
      const data = state.data, resource = nodeResources(data?.resources), planned = resource?.planned, pools = physicalPools(data, state.sourceHardware);
      const sampledAt = data?.occupancy?.sampledAt, time = sampledAt ? new Date(sampledAt) : null;
      const models = visibleModels(data), selected = models.find((model) => model.id === state.selectedId);
      const measured = data?.occupancy?.models || [];
      const loaded = models.filter((model) => (model.nodeId || "local") === "local" && (isRunning(model) || canStop(model))).map((model) => ({ ...model, ...(measured.find((row) => row.id === model.id) || {}) }));
      const unified = pools.length === 1 && pools[0].kind === "unified";
      const draft = selected && state.drafts?.[selected.id];
      const configuration = draft?.value ?? selected;
      const edited = dirty(draft);
      const preview = selected && state.resourceEstimates?.[selected.id];
      const previewCurrent = edited && preview?.fingerprint === stable(configuration);
      const estimates = edited ? nodeResources(previewCurrent ? preview.value : null) : resource;
      const estimate = estimates?.models?.find((row) => row.id === selected?.id);
      const totals = estimate?.totals ?? estimate;
      const hasEstimate = Number.isFinite(totals?.physicalBytes) && (totals.complete !== false || totals.physicalBytes > 0);
      const rpc = Boolean(configuration?.rpcNodeIds?.length);
      const external = endpointModel(configuration) || (configuration?.nodeId || "local") !== "local";
      const waiting = edited && !previewCurrent;
      let summary = t("请选择模型");
      if (rpc) summary = t("RPC 分片 · 按节点估算");
      else if (external) summary = t("资源由执行节点计量");
      else if (waiting) summary = t("草稿待估算");
      else if (selected) summary = memoryEstimate(totals);
      const notes = [
        unified ? t("系统和 GPU 共用此物理容量。进程 RSS 与 GPU 分配可能重叠。") : t("CPU 内存与各 GPU 显存分别计量。"),
        t("按所选模型的启动配置估算，包含缓存的容量预算。≥ 表示仅计入可估算的部分。"),
        ...(totals?.complete === false && configuration?.engramPath && ggufBackend(backendId(configuration)) ? [t("外置 Engram 的驻留用量随运行时的加载方式变化，仍待测量。")] : []),
        ...(planned?.count > 0 ? [t("假设同时加载全部 ") + planned.count + t(" 份本机已启用配置，估算合计 ") + memoryEstimate(planned.totals ?? planned) + t("。")] : []),
        ...(data?.occupancy?.notes || []).map(note => t(text(note))),
      ];
      return h("section", { className: "localinfer-resources", "aria-label": t("实测物理资源与计划预算") },
        h("div", { className: "ninfer-section-head" }, h("h2", null, t("资源占用")), h("span", { className: "ninfer-muted" }, time && Number.isFinite(time.getTime()) ? t("本机采样 ") + time.toLocaleTimeString(uiLocale(), { hour12: false }) : t("本机硬件快照"))),
        h("div", { className: "localinfer-resource-observed" }, pools.map((pool) => h(PhysicalPool, { key: pool.id, pool }))),
        selected ? h("div", { className: "localinfer-resource-planned" },
          h("div", { className: "localinfer-budget-summary" },
            h("h3", null, edited && !waiting && !rpc && !external ? t("草稿资源预算") : t("模型资源预算")),
            h("strong", { className: "localinfer-budget-total" }, summary)),
          !unified && hasEstimate && !rpc && !external && !waiting ? h("div", { className: "localinfer-budget-split" },
            h("span", null, t("主机 · ") + bytes(totals.hostBytes)), h("span", null, t("显存 · ") + bytes(totals.deviceBytes))) : null,
          children) : null, 
        h("details", { className: "localinfer-loaded-resources" }, h("summary", null, t("已加载模型 · ") + loaded.length + t(" · 进程观测")), loaded.length ? h("div", { className: "localinfer-table-scroll" }, h("table", null, h("thead", null, h("tr", null, h("th", null, t("模型 / 后端")), h("th", null, t("进程 RSS")), h("th", null, t("GPU 分配")), h("th", null, t("采样来源")))), h("tbody", null, loaded.map((model) => h("tr", { key: model.id }, h("td", null, h("button", { type: "button", onClick: () => controller.select(model.id) }, model.name || model.id), h("small", null, backendInfo(data, model.backendId || backendId(model)).name + (model.pid ? " · PID " + model.pid : ""))), h("td", null, bytes(model.rssBytes)), h("td", null, bytes(model.gpuAllocationBytes)), h("td", null, model.source || (model.processOwned === false ? t("外部服务 · 未采样") : t("未提供进程采样")))))))) : h("p", { className: "ninfer-muted" }, t("当前没有已加载模型的进程观测。")), h("p", { className: "ninfer-field-hint" }, t("RSS 和 GPU 分配是观测视图，可能重叠；每个模型的物理用量无法据此直接归属。未知值保持未知。"))),
        h("details", { className: "ninfer-estimate-notes" }, h("summary", null, t("采样与预算说明")),
          h("ul", null, notes.map((note, index) => h("li", { key: index }, note)))));
    }
    function nodeResources(resources, nodeId = "local") {
      if (!resources) return null;
      if (resources.byNode) return resources.byNode[nodeId]?.resources || resources.byNode[nodeId] || null;
      if (Array.isArray(resources.nodes)) { const node = resources.nodes.find((item) => (item.nodeId || item.id) === nodeId); return node?.resources || node || null; }
      return nodeId === "local" || resources.nodeId === nodeId ? resources : null;
    }
    function memorySegments(breakdown = {}, capacity) {
      const known = resourceParts.reduce((total, [key]) => total + (Number.isFinite(breakdown[key]) ? breakdown[key] : 0), 0);
      const denominator = Math.max(Number(capacity) || 0, known, 1);
      return { known, denominator, parts: resourceParts.map(([key, label, color]) => ({ key, label: t(label), color, value: breakdown[key] ?? null, width: Math.max(0, Number(breakdown[key]) || 0) / denominator * 100 })) };
    }
    function BudgetPool({ breakdown, capacity, amount, label, partial }) {
      const view = memorySegments(breakdown, capacity);
      const complete = !partial && Number.isFinite(amount);
      const total = (partial && amount > 0 ? "≥ " : "") + bytes(amount);
      const percent = complete && Number.isFinite(capacity) && capacity > 0 ? amount / capacity * 100 : null;
      const value = percent === null ? "—" : percent > 999 ? ">999%" : Math.round(percent) + "%";
      const description = [label, total + " / " + bytes(capacity), ...view.parts.map((part) => part.label + " " + bytes(part.value))].join(" · ");
      return h("div", { className: "localinfer-budget-pool" },
        h(MemoryRing, { kind: "estimate", label: description, value, segments: view.parts }),
        h("div", { className: "localinfer-pool-detail" }, h("strong", null, label), h("p", { className: "ninfer-muted" }, total + " / " + bytes(capacity))));
    }
    function resourceWarning(value) {
      const message = typeof value === "string" ? value : value?.message || text(value);
      if (/unknown|lower bound/i.test(message)) return t("部分用量未知");
      if (/native.*context|context.*native/i.test(message)) return t("超出原生上下文");
      if (/admission|Host.*sufficient|host.*budget/i.test(message)) return t("检查 Host 容量");
      if (/GGUF.*conversion|Source GGUF/i.test(message)) return t("待转换布局估算");
      if (/capacity|exceed|overcommit/i.test(message)) return t("容量需检查");
      if (/separate.*device|unified/i.test(message)) return t("独立显存需另核对");
      return message.length > 42 ? message.slice(0, 40) + "…" : message;
    }
    function ResourcePlan({ controller, state, model, entry }) {
      const [scope, setScope] = React.useState("model");
      const fingerprint = stable(entry.value), estimate = state.resourceEstimates[model.id];
      const current = estimate?.fingerprint === fingerprint;
      const nodeId = entry.value.nodeId || "local";
      const resource = nodeResources(dirty(entry) && current ? estimate.value : state.data?.resources, nodeId);
      const row = resource?.models?.find((item) => item.id === model.id);
      const item = scope === "planned" ? resource?.planned : scope === "active" ? resource?.active : row;
      const totals = item?.totals || item, hardware = resource?.hardware;
      const capacity = hardware?.physicalCapacityBytes;
      const components = item?.components || [];
      const warnings = [...(resource?.warnings || []), ...(scope === "model" ? row?.warnings || [] : [])];
      React.useEffect(() => {
        const timer = globalThis.setTimeout(() => controller.estimate(model.id), 350);
        return () => globalThis.clearTimeout(timer);
      }, [controller, model.id, fingerprint, state.data?.revision, state.data?.runningCount]);
      if (entry.value.rpcNodeIds?.length) {
        const nodeIds = [...new Set([nodeId, ...entry.value.rpcNodeIds])];
        return h("section", { className: "ninfer-resource-plan", "aria-label": t("RPC 节点独立容量") },
          h("div", { className: "ninfer-section-head" }, h("h3", null, t("RPC 节点容量")), h("span", { className: "ninfer-muted" }, t("分片用量待测"))),
          h("div", { className: "ninfer-node-grid" }, nodeIds.map((id) => { const node = state.data?.nodes?.find((item) => item.id === id) || { id, name: id === "local" ? t("本机协调器") : id, hardware: id === "local" ? state.data?.hardware : null }; return h("div", { className: "ninfer-node-card", key: id }, h("div", { className: "ninfer-node-card-head" }, h("strong", null, node.name || id), h("span", { className: "ninfer-muted" }, id === nodeId ? t("协调器") : "Worker")), h(NodeMemory, { hardware: node.hardware, aliasOf: node.resource?.aliasOf })); })),
          h("div", { className: "ninfer-resource-foot" }, t("按物理节点分别计量 · 不合并为单卡容量")),
          state.resourceErrors[model.id] ? h("span", { className: "ninfer-field-error" }, state.resourceErrors[model.id]) : null);
      }
      return h("section", { className: "ninfer-resource-plan", "aria-label": t("内存与显存资源预算") },
        h("div", { className: "ninfer-section-head" }, h("h3", null, t("资源预算")), h("span", { className: "ninfer-muted" }, nodeId === "local" ? t("本机") : (state.data?.nodes?.find((node) => node.id === nodeId)?.name || nodeId)),
          h(Button, { variant: "ghost", icon: "refresh", disabled: Boolean(state.resourcePending[model.id]), onClick: () => controller.estimate(model.id) }, state.resourcePending[model.id] ? t("计算中…") : t("计算"))),
        resource ? h(React.Fragment, null,
          h("div", { className: "ninfer-resource-heading" }, h("div", null, h("strong", null, (totals?.complete === false ? "≥ " : "") + bytes(totals?.physicalBytes)), h("span", { className: "ninfer-muted" }, hardware?.unifiedMemory !== false ? " / " + bytes(capacity) + t(" 统一内存") : t(" 设备与主机分池"))),
            h("div", { className: "ninfer-resource-scopes", role: "group", "aria-label": t("资源视图") }, [["model", t("当前配置")], ["planned", t("计划合计")], ["active", t("驻留配置估算")]].map(([key, name]) => h("button", { type: "button", key, className: scope === key ? "is-active" : "", "aria-pressed": scope === key, onClick: () => setScope(key) }, name)))),
          hardware?.unifiedMemory !== false ? h(BudgetPool, { breakdown: item?.breakdown, capacity, amount: totals?.physicalBytes,
             label: t("统一物理内存估算"), partial: totals?.complete === false }) : h("div", { className: "ninfer-separate-pools" },
            h(BudgetPool, { breakdown: Object.fromEntries(components.map((part) => [part.key, part.deviceBytes])),
               capacity: hardware?.cuda?.totalBytes, amount: totals?.deviceBytes, label: t("GPU 显存估算"), partial: totals?.complete === false }),
            h(BudgetPool, { breakdown: Object.fromEntries(components.map((part) => [part.key, part.hostBytes])),
               capacity, amount: totals?.hostBytes, label: t("主机内存估算"), partial: totals?.complete === false })),
          h("div", { className: "ninfer-resource-legend" }, resourceParts.map(([key, label, color]) => h("span", { key, title: t(components.find((part) => part.key === key)?.source || label) }, h("i", { className: "ninfer-resource-segment--" + color }), t(label), h("strong", null, bytes(item?.breakdown?.[key]))))),
          h("div", { className: "ninfer-resource-totals" }, h("span", null, t("计划 "), h("strong", null, bytes(resource.planned?.physicalBytes)), h("small", null, " · " + (resource.planned?.count ?? 0) + t(" 模型"))), h("span", null, t("驻留估算 "), h("strong", null, bytes(resource.active?.physicalBytes))), h("span", null, t("系统可用 "), h("strong", null, bytes(hardware?.systemAvailableBytes))), resource.capacity?.projectedUsedBytes != null ? h("span", { className: resource.capacity.projectedUsedBytes > capacity ? "ninfer-field-error" : "" }, t("计划后用量 "), h("strong", null, bytes(resource.capacity.projectedUsedBytes))) : null),
          h("div", { className: "ninfer-resource-foot" }, h("span", null, dirty(entry) ? current ? t("草稿估算") : t("等待草稿重算") : t("配置估算"), " · ", totals?.complete === false ? t("已知下限") : t("含容量预算")), row?.context?.logicalTokens ? h("span", null, compactNumber(row.context.logicalTokens, "max-context") + t(" 上下文 · ") + row.context.concurrency + t(" 并发")) : null),
          warnings.length ? h("div", { className: "ninfer-resource-warnings" }, [...new Set(warnings.map(text))].map((warning, index) => h("span", { key: index, title: warning }, resourceWarning(warning)))) : null,
          h("details", { className: "ninfer-estimate-notes" }, h("summary", null, t("估算依据")), h("ul", null, h("li", null, hardware?.unifiedMemory !== false ? t("CUDA 与主机共用同一物理容量。") : t("GPU 与主机容量分别检查。")), h("li", null, t("Host 缓存按容量预算，系统已用不重复叠加驻留估算。")), components.map((part) => h("li", { key: part.key }, t(resourceParts.find(([key]) => key === part.key)?.[1] || part.label) + " · " + t(part.fidelity) + " · " + t(part.source))))))
          : h("p", { className: "ninfer-muted" }, nodeId === "local" ? t("等待资源估算。") : t("此节点资源待探测，按节点独立计量。")),
        state.resourceErrors[model.id] ? h("div", { className: "ninfer-field-error", role: "status" }, state.resourceErrors[model.id]) : null);
    }

    function LaunchEditor({ controller, state, model, entry }) {
      const [presetName, setPresetName] = React.useState(""), [selectedPreset, setSelectedPreset] = React.useState("");
      const { id } = model, editor = state.launchEditors[id], open = editor?.open === true;
      const pending = editor?.pending, busy = Boolean(state.busy || pending), input = editor?.input;
      const generated = displayedScript(model, entry, editor), script = input ?? generated;
      const loadedScript = canStop(model) && model.loadedModel?.launchScript;
      const presets = Array.isArray(model.launchPresets) ? model.launchPresets.filter((preset) => typeof preset?.name === "string") : [];
      const selected = presets.some((preset) => preset.name === selectedPreset) ? selectedPreset : "";
      const name = presetName.trim(), overwrite = presets.some((preset) => preset.name === name);
      return h("details", { className: "localinfer-launch", open, onToggle: (event) => controller.setLaunchOpen(id, event.currentTarget.open) },
        h("summary", null, h("span", { className: "localinfer-launch-title" },
          h(Icon, { name: "terminal", size: 14 }), h("span", null, t("启动脚本")),
          input != null || editor?.staged ? h("small", null, input != null ? t("未解析") : t("按脚本加载")) : null,
          h(Icon, { name: "chevron", className: "ninfer-disclosure", size: 12 })),
          !open && script ? h("code", { className: "localinfer-launch-preview", "aria-hidden": true }, script.trim().split("\n", 1)[0]) : null),
        open ? h("div", { className: "localinfer-launch-body" },
          h("label", { className: "ninfer-field-title", htmlFor: "localinfer-launch-argv" }, t("最终启动命令（argv）")),
          h("textarea", {
            id: "localinfer-launch-argv", className: "ninfer-input ninfer-mono localinfer-launch-script",
            value: script, rows: 4, spellCheck: false, autoComplete: "off", wrap: "soft",
            disabled: Boolean(state.busy || pending?.endsWith("-preset") || !generated && input == null),
            "aria-invalid": Boolean(editor?.error && input != null), "aria-describedby": "localinfer-launch-hint",
            onChange: (event) => controller.editLaunchScript(id, event.target.value),
          }),
          h("p", { id: "localinfer-launch-hint", className: "ninfer-field-hint" }, input != null ? t("解析后同步可视参数。加载或保存预设时也会先校验。") : editor?.staged ? t("按脚本加载会使用当前命令。可通过「保存配置」持久化可视参数。") : sshManagedModel(model) ? t("命令由远端 Agent 校验。启动时通过 IPv6 SSH 下发，认证占位符由 LocalInfer 替换。") : t("命令随可视参数更新，可直接编辑。")),
          preparesEngram(entry.value) ? h("p", { className: "ninfer-field-hint" }, t("Basalt 加载时会把 Engram 合入模型包，并替换命令里的模型路径。")) : null,
          typeof loadedScript === "string" && loadedScript !== script ? h("details", { className: "localinfer-launch-loaded" }, h("summary", null, t("当前进程的实际启动命令")), h("pre", { tabIndex: 0, "aria-label": t("实际启动命令") }, loadedScript)) : null,
          pending ? h("p", { className: "ninfer-field-hint", role: "status" }, { preview: t("正在生成命令…"), parse: t("正在解析命令…"), "save-preset": t("正在保存预设…"), "load-preset": t("正在恢复预设…"), "delete-preset": t("正在删除预设…") }[pending]) : null,
          editor?.error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: editor.error })) : null,
          editor?.notice ? h("p", { className: "ninfer-field-hint", role: "status" }, editor.notice) : null,
          h("div", { className: "localinfer-launch-actions" },
            h(Button, { disabled: busy || input == null, onClick: () => controller.parseLaunch(id) }, t("解析并同步参数")),
            h(Button, { variant: "ghost", disabled: Boolean(state.busy || pending?.endsWith("-preset")), onClick: () => controller.regenerateLaunch(id) }, t("从可视参数重新生成")),
            h(Button, { variant: "ghost", icon: "copy", disabled: !script, onClick: () => copyText(controller, script) }, t("复制脚本"))),
          h("div", { className: "localinfer-launch-presets", role: "group", "aria-label": t("启动预设") },
            h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("预设名称")), h("input", { id: "localinfer-preset-name", className: "ninfer-input", value: presetName, maxLength: 80, disabled: busy, onChange: (event) => setPresetName(event.target.value) })),
            h(Button, { disabled: busy || !name || !script, onClick: async () => { if (await controller.saveLaunchPreset(id, name)) setSelectedPreset(name); } }, overwrite ? t("覆盖同名预设") : t("保存预设")),
            h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("已保存的启动预设")), h("select", { id: "localinfer-preset-select", className: "ninfer-input", value: selected, disabled: busy || !presets.length, onChange: (event) => setSelectedPreset(event.target.value) },
              h("option", { value: "" }, presets.length ? t("选择预设") : t("暂无预设")), presets.map((preset) => h("option", { value: preset.name, key: preset.name }, preset.name)))),
            h(Button, { disabled: busy || !selected, onClick: () => controller.loadLaunchPreset(id, selected) }, t("恢复预设")),
            h(Button, { icon: "trash", variant: "ghost", disabled: busy || !selected, onClick: () => controller.deleteLaunchPreset(id, selected) }, t("删除预设")))) : null);
    }

    function EngramSelection({ controller, model, draft, disabled }) {
      const nameAndPath = [model.id, model.name, model.architecture, model.artifact?.architecture, draft.modelPath, draft.artifactPath].filter(Boolean).join(" ");
      const qwen4 = /qwen[\s._-]*4(?:exp)?(?:[.\s_/-]|\d|$)/i.test(nameAndPath);
      if ((!ggufBackend(draft.engineType) && draft.engineType !== "basalt") || (!qwen4 && !draft.engramPath)) return null;
      const choices = new Map();
      for (const choice of Array.isArray(model.engramChoices) ? model.engramChoices : []) {
        if (typeof choice?.path === "string" && choice.path) choices.set(choice.path, choice.name || filename(choice.path));
      }
      const change = (engramPath) => controller.edit(model.id, { engramPath });
      return h("fieldset", { className: "ninfer-fieldset localinfer-engram", disabled, "aria-label": t("Engram 权重") },
        h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("Engram 权重")),
          h("select", { className: "ninfer-input", value: draft.engramPath, onChange: (event) => change(event.target.value) },
            h("option", { value: "" }, t("不使用独立 Engram")),
            draft.engramPath && !choices.has(draft.engramPath) ? h("option", { value: draft.engramPath }, t("自定义路径 · ") + filename(draft.engramPath)) : null,
            [...choices].map(([path, name]) => h("option", { key: path, value: path, title: path }, text(name))))),
        h(PathField, { label: t("Engram 自定义路径"), name: "engramPath", value: draft.engramPath, onChange: change, hint: draft.engineType === "basalt" && draft.engramPath ? t("Basalt 按需准备 Engram，进度可在运行日志中查看。") : t("选择已发现的权重，或填写本机文件的绝对路径。") }));
    }

    function modelLaunchControls(state, model, entry) {
      const draft = entry?.value, busy = state.busy, working = busy?.id === model.id;
      const changed = dirty(entry), running = canStop(model), readyEngine = engineReady(state.data, model, draft);
      const keyReview = endpointKeyNeedsReview(model, entry);
      const ssh = sshManagedModel(model);
      const remote = ssh || (draft?.nodeId || "local") !== "local", endpointConnection = endpointModel(draft || model);
      const canEditLaunch = launchAvailable(state.data, model, draft), editor = canEditLaunch ? state.launchEditors[model.id] : null;
      const scriptStaged = editor?.staged || editor?.input != null;
      const restartingSSH = ssh && model.status === "error" && Boolean(model.remotePID);
      const sshInUse = ssh && model.inflight > 0;
      const sshStartLabel = changed ? t("保存并启动远端模型") : restartingSSH ? t("重新启动远端模型") : t("启动远端模型");
      const startLabel = working && busy.type === "start" ? preparesEngram(draft) ? t("正在准备 Engram…") : t("正在提交…") : isTransitioning(model) ? statusLabel(model) + "…" : endpointConnection ? changed ? t("保存并连接") : t("连接 / 验证") : ssh ? sshStartLabel : scriptStaged ? t("按脚本加载") : changed ? t("保存并加载") : t("加载模型");
      const stopLabel = working && busy.type === "stop" ? endpointConnection ? t("正在断开…") : t("正在停止…") : endpointConnection ? t("断开") : ssh ? t("停止远端模型") : t("停止");
      const startDisabled = !draft || keyReview || Boolean(busy || editor?.pending && editor.pending !== "preview") ||
        (running && !restartingSSH) || sshInUse || !readyEngine || (!remote && !endpointConnection && !model.available && !changed);
      const stopDisabled = Boolean(busy) || !running || sshInUse || model.status === "stopping";
      return { changed, busy, working, running, readyEngine, remote, ssh, endpointConnection, canEditLaunch, editor, startLabel, stopLabel, startDisabled, stopDisabled, keyReview };
    }

    function Deployment({ controller, state, model, entry }) {
      const { changed, busy, working, running, readyEngine, remote, ssh, endpointConnection, canEditLaunch, editor, startLabel, stopLabel, startDisabled, stopDisabled, keyReview } = modelLaunchControls(state, model, entry);
      const endpoint = model.endpoint || model.runtime?.endpoint || (ssh ? t("SSH 隧道 · 按需连接") : `http://127.0.0.1:${model.port || 8080}/v1`);
      return h("section", { className: "ninfer-deployment", "aria-label": t("部署控制"), "data-remote-managed": ssh || undefined },
        h("div", { className: "ninfer-deployment-main" },
          h("div", { className: "ninfer-deployment-info" }, h("div", { className: "ninfer-eyebrow" }, t("当前模型")), h("h2", null, model.name || model.id), h("div", { className: "ninfer-runtime-line" }, h(Badge, { model }), h("code", { title: endpoint }, endpoint))),
          h("div", { className: "ninfer-deployment-actions" },
            !remote && !endpointConnection && entry.value.engineType === "ninfer" && !model.available && !running ? h(Button, { icon: "settings", onClick: () => controller.convert(model.id), disabled: Boolean(busy) || launchLocked(editor) || !entry.value.sourcePath.trim() }, working && busy.type === "convert" ? t("提交中…") : changed ? t("保存并准备产物") : t("准备推理产物")) : null,
            h(Button, { icon: "play", variant: "primary", onClick: () => controller.startModel(model.id), disabled: startDisabled }, startLabel),
            h(Button, { icon: "stop", onClick: () => controller.stopModel(model.id), disabled: stopDisabled }, stopLabel))),
        !ssh ? h("label", { className: "ninfer-checkbox localinfer-plan-setting" }, h("input", { type: "checkbox", checked: model.enabled !== false, disabled: Boolean(busy) || launchLocked(editor), onChange: (event) => controller.setEnabled(model.id, event.target.checked) }), t("纳入计划")) : null,
        h(NativeAvailability, { model, data: state.data, detailed: true }),
        h("div", { className: "ninfer-runtime-note" },
          !readyEngine ? ssh ? t("检查 SSH 节点和登记的模型路径。") : t("此后端运行时未就绪 · 请导入运行时或查看源码构建") : endpointConnection ? isRunning(model) ? t("已有服务已连接 · 可试运行") : t("连接前会再次验证服务模型") : remote ? t("部署节点：") + (state.data?.nodes?.find((node) => node.id === entry.value.nodeId)?.name || entry.value.nodeId) : !model.available ? t("模型文件待准备 · 在模型与服务中配置路径") : isRunning(model) ? t("已就绪 · 可试运行") : isTransitioning(model) ? t("操作进行中 · 日志自动更新") : t("按需加载 · ") + backendInfo(state.data, entry.value.engineType).name),
        changed ? h("div", { className: "ninfer-dirty-bar", role: "status" }, h("span", null, h("span", { className: "ninfer-unsaved-dot", "aria-hidden": true }), keyReview ? KEY_RECONFIRM.ENDPOINT_KEY_RECONFIRM_REQUIRED : entry.conflict ? t("服务端配置已有变化，当前修改已保留。保存会覆盖同名配置。") : running ? t("有未保存修改，保存后需停止并重新加载。") : t("有未保存修改，切换模型时会保留。")),
          h("div", null, h(Button, { variant: "ghost", disabled: Boolean(busy), onClick: () => controller.discard(model.id) }, t("撤销修改")), h(Button, { disabled: Boolean(busy) || keyReview, onClick: () => controller.save(model.id) }, working && busy.type === "save" ? t("保存中…") : t("保存配置")))) : null,
        model.lastError ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: model.lastError })) : null,
        h("details", { className: "ninfer-runtime-details" }, h("summary", null, t("运行设置与来源"), h(Icon, { name: "chevron", size: 12, className: "ninfer-disclosure" })),
          h(RuntimeBinding, { model, state, entry }),
          !ssh && canEditLaunch ? h(EngramSelection, { controller, model, draft: entry.value, disabled: Boolean(busy) || launchLocked(editor) }) : null,
          supportsSpeculation({ ...model, ...entry.value }) ? h(SpeculationControl, { controller, state, model, entry }) : null,
          h(FactGrid, { value: { sourcePath: model.sourcePath || t("未指定"), artifactPath: model.artifactPath || t("未指定"), draftPath: model.draftPath || t("未指定"), ...model.runtime, ...(model.pid ? { pid: model.pid } : {}) } })));
    }

    function ModelWorkspace({ controller, state, model, entry }) {
      return h("div", { className: "localinfer-model-workspace" },
        h(Deployment, { controller, state, model, entry }),
        h(ResourceOverview, { controller, state },
          sshManagedModel(model) ? null : h("details", { className: "localinfer-budget-details" },
            h("summary", null, t("计划预算与估算明细")), h(ResourcePlan, { controller, state, model, entry }))),
        launchAvailable(state.data, model, entry.value) ? h(LaunchEditor, { key: model.id, controller, state, model, entry }) : null);
    }

    function CredentialField({ id, stored, credential, onChange, warning }) {
      const clearing = Boolean(credential?.clearApiKey);
      return h("div", { className: "localinfer-credential-field" },
        h("label", { className: "ninfer-field", htmlFor: id }, h("span", { className: "ninfer-field-title" }, t("API 密钥")),
          h("input", { id, className: "ninfer-input", type: "password", autoComplete: "new-password", spellCheck: false,
            value: credential?.apiKey || "", disabled: clearing, "aria-describedby": id + "-hint" + (warning ? " " + id + "-warning" : ""),
            onChange: (event) => onChange({ apiKey: event.target.value }) })),
        h("p", { className: "ninfer-field-hint", id: id + "-hint" }, stored ? t("已保存密钥。填写新值可替换，留空可保留。") : t("按服务要求填写，可留空。")),
        stored ? h("label", { className: "ninfer-checkbox", htmlFor: id + "-clear" }, h("input", { id: id + "-clear", type: "checkbox", checked: clearing,
          onChange: (event) => onChange({ clearApiKey: event.target.checked }) }), t("清除已保存的密钥")) : null,
        warning ? h("p", { className: "ninfer-field-error", id: id + "-warning", role: "status" }, warning) : null);
    }

    function PathField({ label, hint, name, value, onChange, autoFocus, placeholder, type = "text" }) {
      const id = "ninfer-path-" + name;
      return h("div", { className: "ninfer-field" }, h("label", { className: "ninfer-field-title", htmlFor: id }, label),
        type === "number" ? h(NumberControl, { field: { key: name, label, min: 1024, max: 65535, step: 1 }, value, onChange, id, inheritLabel: placeholder }) : h("input", { id, name, type, className: "ninfer-input ninfer-mono", value, onChange: (event) => onChange(event.target.value), spellCheck: false, autoComplete: "off", autoFocus, placeholder }),
        hint ? h("span", { className: "ninfer-field-hint" }, hint) : null);
    }

    const defaultText = (field) => field.default == null ? t("由引擎决定") : field.default === "" ? t("空") : field.default === true ? t("启用") : field.default === false ? t("关闭") : text(field.default);

    function compactNumber(value, key = "") {
      if (/mib|host-mib/.test(key) && value >= 1024 && value % 1024 === 0) return (value / 1024) + " GiB";
      if (/ms$/.test(key) && value >= 1000 && value % 1000 === 0) return (value / 1000) + "s";
      if (/seconds$/.test(key) && value >= 60 && value % 60 === 0) return (value / 60) + "m";
      if (/context|tokens|capacity|kvmem-budget|kvmem-gen-reserve|ctx-size/i.test(key)) {
        if (value >= 1048576 && value % 1048576 === 0) return value / 1048576 + "M";
        if (value >= 1024 && value % 1024 === 0) return value / 1024 + "K";
      }
      return text(value);
    }

    function numericSpec(field, raw) {
      const key = field.key || "", actual = Number(raw === "" || raw == null ? field.default : raw);
      let presets;
      if (/^(port|sshPort)$/.test(key)) presets = [];
      else if (/^(max-context|ctx-size|context-size|kvmem-budget|kvmem-gen-reserve|kv-capacity)$/.test(key)) presets = [131072, 262144, 1048576, 4194304];
      else if (key === "max-concurrency" || key === "parallel") presets = [1, 2, 4, 8];
      else if (key === "startupTimeoutMs") presets = [60000, 300000, 600000];
      else if (key === "idleUnloadSeconds") presets = [0, 300, 900, 3600];
      else if (key === "maxLoadedModels") presets = [0, 1, 2, 4, 8];
      else if (/mib/.test(key)) presets = [4096, 8192, 16384, 32768];
      else if (/max-tokens|maxTokens/.test(key)) presets = [128, 512, 2048, 8192];
      else if (field.max === 1 && (field.min ?? 0) >= 0) presets = [0, 0.25, 0.5, 0.75, 1].filter((value) => value >= (field.min ?? 0));
      else if (field.max != null && field.max <= 16 && (field.min ?? 0) >= 0) presets = [0, 1, 2, 4, 8].filter((value) => value >= (field.min ?? 0) && value <= field.max);
      else presets = [...new Set([field.default, field.min, field.max].filter((value) => typeof value === "number"))].slice(0, 4);
      const min = field.min ?? (Number.isFinite(actual) && actual < 0 ? actual : 0);
      const max = field.max ?? Math.max(min + 1, Number.isFinite(actual) ? actual * 2 : 0, ...presets, /tokens|context|capacity/.test(key) ? 32768 : 100);
      const step = field.step ?? (Number.isFinite(actual) && !Number.isInteger(actual) ? 0.01 : 1);
      const value = Number.isFinite(actual) ? Math.max(min, Math.min(max, actual)) : min;
      return { min, max, step, value, presets };
    }

    function NumberControl({ field, value, onChange, id, hintId, inheritLabel, disabled = false }) {
      const spec = numericSpec(field, value);
      const placeholder = inheritLabel || (field.default == null ? t("默认") : text(field.default));
      return h("div", { className: "ninfer-number-control" }, h("div", { className: "ninfer-number-row" },
        h("input", { type: "range", className: "ninfer-slider", disabled, min: spec.min, max: spec.max, step: spec.step, value: spec.value, onChange: (event) => onChange(event.target.value), "aria-label": t("调整 ") + (field.label || field.key), "aria-valuetext": text(value) || inheritLabel || t("引擎默认值") }),
        h("input", { type: "number", id, className: "ninfer-input ninfer-number-input", disabled, value: text(value), min: field.min, max: field.max, step: field.step ?? "any", onChange: (event) => onChange(event.target.value), placeholder, "aria-describedby": hintId, "aria-label": field.label || field.key })),
        spec.presets.length ? h("div", { className: "ninfer-presets", "aria-label": (field.label || field.key) + t("快捷设置") }, spec.presets.map((preset) => h("button", { key: preset, type: "button", className: Number(value) === preset && value !== "" ? "is-selected" : "", "aria-pressed": Number(value) === preset && value !== "", disabled: disabled || (field.min != null && preset < field.min) || (field.max != null && preset > field.max), title: text(preset) + ((field.max != null && preset > field.max) ? t(" · 超出当前引擎 schema 上限") : ""), onClick: () => onChange(String(preset)) }, compactNumber(preset, field.key)))) : null);
    }

    function Parameter({ controller, modelId, field, draft }) {
      const id = "ninfer-option-" + encodeURIComponent(field.key), present = owns(draft.options, field.key), value = present ? draft.options[field.key] : "";
      const onChange = (event) => controller.editOption(modelId, field.key, event.target.value);
      let input;
      if (field.choices?.length || field.type === "boolean") {
        const choices = field.choices?.length ? field.choices : [{ value: true, label: t("启用") }, { value: false, label: t("关闭") }];
        input = h("select", { id, className: "ninfer-input", value: present ? text(value) : "", onChange, "aria-describedby": id + "-hint" },
          h("option", { value: "" }, t("使用默认值（") + defaultText(field) + t("）")), choices.map((choice, index) => {
            const item = choice && typeof choice === "object" ? choice : { value: choice, label: text(choice) };
            return h("option", { key: index, value: text(item.value) }, item.label || text(item.value));
          }));
      } else if (field.type === "number") input = h(NumberControl, { field, value, id, hintId: id + "-hint", onChange: (next) => controller.editOption(modelId, field.key, next) });
      else input = h("input", { id, className: "ninfer-input", type: "text", value: text(value), placeholder: t("默认：") + defaultText(field), onChange, spellCheck: false, autoComplete: "off", "aria-describedby": id + "-hint" });
      return h("div", { className: "ninfer-parameter" },
        h("div", { className: "ninfer-parameter-title" }, h("label", { htmlFor: id, title: field.description || field.key }, field.label || field.key), present ? h("button", { type: "button", className: "ninfer-field-reset", onClick: () => controller.editOption(modelId, field.key, ""), title: t("恢复此参数的默认值"), "aria-label": t("恢复 ") + (field.label || field.key) + t(" 的默认值") }, t("重置")) : null),
        h("code", { className: "ninfer-parameter-key", title: field.description }, "--" + field.key), input,
        h("span", { id: id + "-hint", className: "ninfer-sr-only" }, field.description || t("留空使用引擎默认值。")));
    }

    function JSONField({ label, value, kind, onChange, hint, idPrefix = "ninfer-json" }) {
      let error = "";
      try { parseJSON(value, kind); } catch (cause) { error = cause.message; }
      const id = idPrefix + "-" + kind;
      return h("div", { className: "ninfer-field" }, h("label", { className: "ninfer-field-title", htmlFor: id }, label),
        h("textarea", { id, className: "ninfer-input ninfer-json ninfer-mono", value, onChange: (event) => onChange(event.target.value), rows: 5, spellCheck: false, autoComplete: "off", "aria-invalid": Boolean(error), "aria-describedby": id + "-hint" }),
        h("span", { id: id + "-hint", className: error ? "ninfer-field-error" : "ninfer-field-hint" }, error || hint));
    }

    function ReasoningEditor({ controller, model, draft }) {
      let efforts = [], error = "";
      try { efforts = parseReasoning(draft.reasoningEffortsText); } catch (cause) { error = cause.message; }
      return h("details", { className: "ninfer-config-group" },
        h("summary", null, h("span", null, t("推理档位")), h("span", { className: "ninfer-group-count" }, efforts.length + t(" 档")), h(Icon, { name: "chevron", size: 13, className: "ninfer-disclosure" })),
        h("div", { className: "ninfer-paths ninfer-config-group-body" },
          h("div", { className: "ninfer-field" }, h("label", { className: "ninfer-field-title", htmlFor: "ninfer-reasoning-efforts" }, t("可用档位 · JSON 数组")), h("textarea", { id: "ninfer-reasoning-efforts", className: "ninfer-input ninfer-mono", rows: 5, value: draft.reasoningEffortsText, spellCheck: false, "aria-invalid": Boolean(error), "aria-describedby": "ninfer-reasoning-hint", onChange: (event) => controller.edit(model.id, { reasoningEffortsText: event.target.value }) }),
            h("span", { id: "ninfer-reasoning-hint", className: error ? "ninfer-field-error" : "ninfer-field-hint" }, error || t('使用 {"id":"medium","name":"均衡"} 自定义名称。'))),
          h("div", { className: "ninfer-field" }, h("label", { className: "ninfer-field-title", htmlFor: "ninfer-reasoning-mode" }, t("控制方式")), h("select", { id: "ninfer-reasoning-mode", className: "ninfer-input", value: draft.reasoningMode || "engine", onChange: (event) => controller.edit(model.id, { reasoningMode: event.target.value }) }, [["engine", t("引擎原生档位")], ["toggle", t("思考开关")], ["template", t("模板提示词 · 社区")], ["none", t("不发送思考参数")]].map(([id, label]) => h("option", { key: id, value: id }, label))), h("label", { className: "ninfer-field-title", htmlFor: "ninfer-reasoning-default" }, t("默认推理档位")), h("select", { id: "ninfer-reasoning-default", className: "ninfer-input", value: draft.defaultReasoningEffort, onChange: (event) => controller.editReasoningDefault(model.id, event.target.value) }, h("option", { value: "" }, t("由引擎决定")), (efforts.length ? efforts : REASONING_IDS.map((id) => ({ id }))).map((effort) => h("option", { key: effort.id, value: effort.id }, effort.name ? effort.name + " · " + effort.id : effort.id))),
            /qwen3[. _-]?8/i.test(model.id + " " + model.name) ? h(Button, { variant: "ghost", onClick: () => { controller.edit(model.id, { reasoningEffortsText: pretty(["none", "low", "medium", "xhigh"].map((id) => ({ id }))) }); controller.editReasoningDefault(model.id, "medium"); } }, t("使用 Qwen3.8 默认四档")) : null,
            model.reasoningSupport ? h("span", { className: "ninfer-field-hint" }, text(model.reasoningSupport)) : null)));
    }

    function RPCTargets({ controller, state, model, draft }) {
      if (draft.engineType !== "llamacpp" || endpointModel(draft)) return null;
      const rpc = state.data?.cluster?.rpc, ready = Boolean(rpc?.clientSupported && rpc?.workerAvailable && rpc?.serverPath);
      const nodes = (state.data?.nodes || []).filter((node) => node.rpcEndpoint && node.enabled !== false);
      const selected = draft.rpcNodeIds || [], local = (draft.nodeId || "local") === "local";
      return h("div", { className: "ninfer-rpc-targets" },
        h("div", { className: "ninfer-section-head" }, h("span", { className: "ninfer-field-title" }, t("RPC 跨节点分片")), h("span", { className: "ninfer-muted" }, !local ? t("协调器需在本机") : ready ? t("专用运行时可用") : t("运行时未就绪")), selected.length ? h(Button, { variant: "ghost", onClick: () => controller.edit(model.id, { rpcNodeIds: [] }) }, t("清除选择")) : null),
        nodes.length ? h("div", { className: "ninfer-rpc-choices" }, nodes.map((node) => h("label", { className: "ninfer-checkbox", key: node.id, title: node.rpcEndpoint }, h("input", { type: "checkbox", checked: selected.includes(node.id), disabled: !local || (!ready && !selected.includes(node.id)), onChange: (event) => { if (event.target.checked) controller.setRpcNode(model.id, node.id, true); else controller.edit(model.id, { rpcNodeIds: selected.filter((id) => id !== node.id) }); } }), node.name || node.id, h("span", { className: "ninfer-muted" }, node.rpcWorker?.status === "running" ? t("Worker 运行中") : t("端点已配置"))))) : h("span", { className: "ninfer-muted" }, t("在节点连接中配置 RPC 端点。")));
    }

    function RemoteProfileFields({ state, model, draft, onChange }) {
      const node = state.data?.nodes?.find((item) => item.id === model.nodeId);
      const runtime = model.resolvedRuntime;
      return h("details", { className: "ninfer-config-group localinfer-remote-profile" }, h("summary", null,
        h("span", null, t("远端模型与服务")), h("span", { className: "ninfer-muted" }, t("SSH 隧道")), h(Icon, { name: "chevron", size: 13, className: "ninfer-disclosure" })),
        h("div", { className: "ninfer-config-group-body" },
          h(PathField, { label: t("模型名称"), name: "remoteProfileName", value: draft.name, onChange: (name) => onChange({ name }) }),
          h(PathField, { label: t("远端服务端口"), name: "remoteProfilePort", type: "number", value: draft.port,
            hint: t("对端 IPv6 环回监听。保存后在下次加载时生效。"), onChange: (port) => onChange({ port }) }),
          h(FactGrid, { value: {
            [t("SSH 节点")]: node?.name || model.nodeName || model.nodeId,
            [t("推理引擎")]: backendInfo(state.data, backendId(model)).name,
            [t("远端模型路径")]: model.artifactPath || model.modelPath || model.sourcePath,
            [t("远端运行时")]: runtime?.name || runtime?.id,
            [t("远端运行时路径")]: runtime?.path || model.resolvedEnginePath || model.enginePath,
            [t("远端 Engram 路径")]: model.engramPath, [t("远端草稿路径")]: model.draftPath,
            [t("上下文窗口")]: model.contextWindow ? `${model.contextWindow} tokens` : "",
          } })));
    }

    function Parameters({ controller, state, model, entry }) {
      const [query, setQuery] = React.useState("");
      const [group, setGroup] = React.useState("");
      const [pathsOpen, setPathsOpen] = React.useState(false);
      const draft = entry.value, currentBackend = backendInfo(state.data, draft.engineType), ssh = sshManagedModel(model);
      const keyReview = endpointKeyNeedsReview(model, entry);
      const local = !ssh && !endpointModel(draft) && (draft.nodeId || "local") === "local";
      const target = { id: model.id, ...(bindingPath(draft) ? { path: bindingPath(draft) } : {}) };
      const inspection = useBindingInspection(controller, target, local && pathsOpen);
      const binding = local ? inspection.result : null;
      const chooseEngine = (type, engineRuntimeId = "", modelPath) => controller.edit(model.id, {
        engineType: type, engineRuntimeId, enginePath: "",
        ...(type !== draft.engineType ? { rpcNodeIds: [], options: copy(backendInfo(state.data, type).defaults || {}) } : {}),
        ...(modelPath ? { modelPath, artifactPath: modelPath, ...(modelPath !== bindingPath(draft) ? { sourcePath: modelPath } : {}) } : {}),
        ...(backendInfo(state.data, type).localOnly && !endpointModel(draft) ? { nodeId: "local" } : {}),
      });
      const applyHistory = (patch) => controller.edit(model.id, { ...patch,
        ...(patch.engineType !== draft.engineType ? { rpcNodeIds: [] } : {}),
        ...(patch.modelPath ? { artifactPath: patch.modelPath, ...(patch.modelPath !== bindingPath(draft) ? { sourcePath: patch.modelPath } : {}) } : {}),
      });
      const tuningKeys = ["max-context", "ctx-size", "max-concurrency", "parallel", "kvmem-budget", "kvmem-gen-reserve", "kv-capacity", "kvmem-host-mib", "kv-dtype", "cache-type-k", "cache-type-v"];
      const remoteKeys = ssh && Array.isArray(model.remoteTuningKeys) ? new Set(model.remoteTuningKeys) : null;
      const schema = schemaFor(modelSchema(state.data, model, draft.engineType), draft.options)
        .filter((field) => !remoteKeys || remoteKeys.has(field.key))
        .map((field) => tuningKeys.includes(field.key) ? { ...field, group: "上下文与 KV" } : field);
      const groups = [...new Set(schema.map((field) => field.group))];
      const needle = query.trim().replace(/^--(?=[a-z])/i, "").toLocaleLowerCase();
      const visible = schema.filter((field) => (!group || field.group === group) && (!needle || [field.key, field.label, field.description, t(field.group)].some((part) => text(part).toLocaleLowerCase().includes(needle))));
      const matchingGroups = [...new Set(visible.map((field) => field.group))].sort((a, b) => a === "上下文与 KV" ? -1 : b === "上下文与 KV" ? 1 : 0);
      const disabled = Boolean(state.busy) || launchLocked(state.launchEditors[model.id]);
      return h("div", { className: "ninfer-parameters" },
        h("fieldset", { disabled, className: "ninfer-fieldset" },
          ssh ? h(RemoteProfileFields, { state, model, draft, onChange: (patch) => controller.edit(model.id, patch) }) : h("details", { className: "ninfer-config-group ninfer-path-settings", onToggle: (event) => setPathsOpen(event.currentTarget.open) },
            h("summary", null, h("span", { id: "ninfer-paths-title" }, t("模型与服务")), h("span", { className: "ninfer-muted" }, draft.engineType + " · " + draft.port), h(Icon, { name: "chevron", size: 13, className: "ninfer-disclosure" })),
            h("div", { className: "ninfer-paths ninfer-config-group-body" },
              h("label", { className: "ninfer-field", htmlFor: "ninfer-engine-type" }, h("span", { className: "ninfer-field-title" }, t("推理引擎")), h("select", { id: "ninfer-engine-type", className: "ninfer-input", value: draft.engineType, onChange: (event) => chooseEngine(event.target.value) }, visibleBackends(state.data).map((backend) => h("option", { key: backend.id, value: backend.id,
                 disabled: !endpointModel(draft) && (endpointOnlyBackend(backend) || Boolean(binding && bindingBackend(binding, backend.id)?.compatible !== true)) }, backend.name + (bindingFormats(backend) ? " · " + bindingFormats(backend) : ""))))),
              endpointModel(draft) ? h(React.Fragment, null,
                 h(PathField, { label: t("已有服务地址"), name: "modelBaseUrl", hint: t("保存后重新连接，验证服务与模型 ID。"), value: draft.baseUrl, onChange: (baseUrl) => controller.edit(model.id, { baseUrl }) }),
                 h(CredentialField, { id: "localinfer-model-api-key", stored: model.hasApiKey, credential: entry.credential,
                   warning: keyReview ? KEY_RECONFIRM.ENDPOINT_KEY_RECONFIRM_REQUIRED : "", onChange: (change) => controller.editEndpointCredential(model.id, change) })) : null,
              h(RuntimeSelector, { controller, state, model, draft, binding }),
              !endpointModel(draft) && currentBackend.id !== "tensorfold" ? h(PathField, { label: t("手动引擎路径（高级）"), name: "modelEnginePath", hint: t("编辑此路径会解除运行时绑定；留空采用后端默认。"), value: draft.enginePath, onChange: (enginePath) => controller.edit(model.id, { enginePath, engineRuntimeId: "" }) }) : null,
              h("label", { className: "ninfer-field", htmlFor: "ninfer-model-node" }, h("span", { className: "ninfer-field-title" }, t("部署节点")), h("select", { id: "ninfer-model-node", className: "ninfer-input", value: draft.nodeId || "local", onChange: (event) => controller.edit(model.id, { nodeId: event.target.value, ...(event.target.value !== "local" ? { rpcNodeIds: [] } : {}) }) }, (state.data?.nodes?.length ? state.data.nodes : [{ id: "local", name: t("本机") }]).map((node) => h("option", { key: node.id, value: node.id, disabled: currentBackend.localOnly && !endpointModel(draft) && node.id !== "local" }, (node.name || node.id) + (node.enabled === false ? t(" · 已停用") : ""))))),
              h("label", { className: "ninfer-field", htmlFor: "ninfer-remote-model" }, h("span", { className: "ninfer-field-title" }, t("远程模型 ID")), h("input", { id: "ninfer-remote-model", className: "ninfer-input ninfer-mono", list: "ninfer-remote-models", value: draft.remoteModelId, placeholder: t("留空使用当前模型 ID"), onChange: (event) => controller.edit(model.id, { remoteModelId: event.target.value }) }), h("datalist", { id: "ninfer-remote-models" }, state.data?.nodes?.find((node) => node.id === draft.nodeId)?.models?.map((remote) => h("option", { key: remote.id, value: remote.id }, remote.name || remote.id)))),
              !endpointModel(draft) && ["ninfer", "llamacpp"].includes(draft.engineType) ? h(React.Fragment, null,
                h(PathField, { label: draft.engineType === "llamacpp" ? t("GGUF 文件路径") : t("推理产物路径"), name: "artifactPath", hint: draft.engineType === "llamacpp" ? t("本机 GGUF 文件") : t("转换后的 Ninfer 模型目录或文件"), value: draft.artifactPath, onChange: (value) => controller.edit(model.id, { artifactPath: value, modelPath: value }) }),
                h(PathField, { label: t("源模型路径"), name: "sourcePath", hint: t("原始模型目录，供扫描与产物准备使用"), value: draft.sourcePath, onChange: (value) => controller.edit(model.id, { sourcePath: value }) }),
                h(PathField, { label: t("草稿模型路径"), name: "draftPath", hint: t("推测解码使用的草稿模型，可留空"), value: draft.draftPath, onChange: (value) => controller.edit(model.id, { draftPath: value }) }))
                : !endpointModel(draft) ? h(PathField, { label: ggufBackend(draft.engineType) ? t("GGUF 文件路径") : draft.engineType === "basalt" ? t("Basalt 模型包路径") : t("模型目录路径"), name: "modelPath", hint: bindingFormats(currentBackend) ? t("支持格式 · ") + bindingFormats(currentBackend) : t("本机模型文件或目录。"), value: draft.modelPath, onChange: (modelPath) => controller.edit(model.id, { modelPath, artifactPath: modelPath, sourcePath: modelPath }) }) : null,
              !endpointModel(draft) ? h(PathField, { label: t("服务端口"), name: "port", type: "number", hint: t("保存并重新加载后生效"), value: draft.port, onChange: (value) => controller.edit(model.id, { port: value }) }) : null,
              h(RPCTargets, { controller, state, model, draft }),
               local ? h(BindingReview, { controller, data: state.data, target, inspection, id: "localinfer-binding-model", engineType: draft.engineType,
                 disabled, onSuggest: chooseEngine, onApply: model.deploymentId ? null : applyHistory }) : null)),
          h("section", { className: "ninfer-section", "aria-labelledby": "ninfer-options-title" },
            h("div", { className: "ninfer-section-head" }, h("div", null, h("h3", { id: "ninfer-options-title" }, t("引擎参数")), h("p", { className: "ninfer-muted" }, t("留空使用引擎默认值。高级参数以所选运行时的 --help 为准。"))), !ssh ? h(Button, { variant: "ghost", onClick: () => controller.resetOptions(model.id) }, t("恢复应用默认")) : null),
            h("div", { className: "ninfer-filterbar" }, h("label", { className: "ninfer-search" }, h(Icon, { name: "search", size: 16 }), h("input", { type: "search", "aria-label": t("搜索引擎参数"), placeholder: t("搜索参数名称、说明或 CLI 键…"), value: query, onChange: (event) => setQuery(event.target.value) })),
              h("select", { className: "ninfer-input ninfer-group-select", "aria-label": t("筛选参数分组"), value: group, onChange: (event) => setGroup(event.target.value) }, h("option", { value: "" }, t("所有分组")), groups.map((item) => h("option", { key: item, value: item }, t(item))))),
            h("div", { className: "ninfer-filter-count", role: "status" }, t("显示 {} / {} 项参数", visible.length, schema.length)),
            visible.length ? matchingGroups.map((name) => h("details", { key: name, className: "ninfer-config-group ninfer-parameter-group", "aria-label": t(name), open: Boolean(needle || group || name === "上下文与 KV") },
              h("summary", null, h("span", null, t(name)), h("span", { className: "ninfer-group-count" }, visible.filter((field) => field.group === name).length + t(" 项")), h(Icon, { name: "chevron", size: 13, className: "ninfer-disclosure" })),
              h("div", { className: "ninfer-parameter-grid ninfer-config-group-body" }, visible.filter((field) => field.group === name).map((field) => h(Parameter, { key: field.key, controller, modelId: model.id, field, draft })))))
              : h("div", { className: "ninfer-empty ninfer-empty--small" }, schema.length ? t("没有匹配的参数，试试其他关键词。") : t("服务端尚未提供引擎参数 schema。"))),
          !ssh ? h(ReasoningEditor, { controller, model, draft }) : null,
          !ssh ? h("details", { className: "ninfer-advanced" }, h("summary", null, h("span", null, t("高级扩展"), h("span", { className: "ninfer-muted" }, t("环境变量与附加命令行参数"))), h(Icon, { name: "chevron", size: 14, className: "ninfer-disclosure" })),
            h("div", { className: "ninfer-advanced-body" },
              h(JSONField, { label: t("环境变量 · JSON 对象"), kind: "env", value: draft.envText, onChange: (value) => controller.edit(model.id, { envText: value }), hint: t('值须为字符串，例如 {"CUDA_VISIBLE_DEVICES": "0"}。') }),
              h(JSONField, { label: t("附加参数 · JSON 数组"), kind: "args", value: draft.extraArgsText, onChange: (value) => controller.edit(model.id, { extraArgsText: value }), hint: t('每个参数单独一项，例如 ["--新参数", "值"]。无需 shell 引号。') }))) : null,
          h("div", { className: "ninfer-save-footer" }, h("span", { className: state.actionError ? "ninfer-field-error" : "ninfer-muted" }, state.actionError || (keyReview ? KEY_RECONFIRM.ENDPOINT_KEY_RECONFIRM_REQUIRED : dirty(entry) ? t("修改尚未保存") : t("配置已同步"))), h(Button, { variant: "ghost", disabled: !dirty(entry), onClick: () => controller.discard(model.id) }, t("撤销修改")), h(Button, { variant: "primary", disabled: !dirty(entry) || keyReview, onClick: () => controller.save(model.id) }, state.busy?.type === "save" ? t("保存中…") : t("保存配置")))));
    }

    function TestPanel({ controller, state, model }) {
      const [prompt, setPrompt] = React.useState(t("请用一句话介绍你自己。"));
      const [maxTokens, setMaxTokens] = React.useState("128");
      const test = state.tests[model.id], ready = isRunning(model);
      const result = test?.result;
      return h("section", { className: "ninfer-test", "aria-label": t("模型试运行") },
        h("div", { className: "ninfer-section-head" }, h("div", null, h("h3", null, t("发一个测试请求")), h("p", { className: "ninfer-muted" }, ready ? t("验证所选服务的输出与生成速度。") : t("请先加载模型，再发送测试请求。")))),
        h("label", { className: "ninfer-field", htmlFor: "ninfer-prompt" }, h("span", { className: "ninfer-field-title" }, t("提示词")), h("textarea", { id: "ninfer-prompt", className: "ninfer-input ninfer-prompt", value: prompt, onChange: (event) => setPrompt(event.target.value), rows: 4, disabled: Boolean(test?.pending), placeholder: t("输入一条提示词…") })),
        h("div", { className: "ninfer-test-toolbar" }, h("div", { className: "ninfer-token-limit" }, h("label", { htmlFor: "ninfer-test-max-tokens" }, t("生成上限")), h(NumberControl, { field: { key: "maxTokens", label: t("最大生成 Token 数"), min: 1, step: 1, default: 128 }, id: "ninfer-test-max-tokens", value: maxTokens, onChange: setMaxTokens, disabled: Boolean(test?.pending) })),
          test?.pending ? h(Button, { onClick: () => controller.cancelTest(model.id), variant: "ghost" }, t("取消等待")) : null,
          h(Button, { icon: "play", variant: "primary", disabled: !ready || Boolean(test?.pending) || !prompt.trim(), onClick: () => controller.test(model.id, prompt, maxTokens) }, test?.pending ? t("生成中…") : t("发送测试"))),
        test?.error ? h("p", { className: "ninfer-inline-error", role: "alert" }, test.error) : null,
        test?.pending ? h("div", { className: "ninfer-wait", role: "status" }, h("span", { className: "ninfer-pulse", "aria-hidden": true }), t("正在等待模型响应…")) : null,
        result ? h("div", { className: "ninfer-result" }, h("div", { className: "ninfer-section-head" }, h("h3", null, t("模型输出")), test.elapsed != null ? h("span", { className: "ninfer-muted" }, (test.elapsed / 1000).toFixed(2) + t(" 秒")) : null),
          result.reasoning ? h("details", { className: "ninfer-reasoning" }, h("summary", null, t("推理过程")), h("pre", null, result.reasoning)) : null,
          h("div", { className: "ninfer-output", "aria-label": t("模型回复") }, result.text || t("模型返回了空内容。")), h(FactGrid, { value: result.metrics, className: "ninfer-metrics" }))
          : !test?.pending ? h("div", { className: "ninfer-empty ninfer-empty--small" }, h(Icon, { name: "terminal", size: 24 }), t("模型回复与性能指标将显示在这里。")) : null,
        !result && model.metrics && Object.keys(model.metrics).length ? h("div", { className: "ninfer-last-metrics" }, h("h4", null, t("最近运行指标")), h(FactGrid, { value: model.metrics })) : null);
    }

    async function copyText(controller, value) {
      try { await globalThis.navigator.clipboard.writeText(value); controller.notify(t("已复制到剪贴板。")); }
      catch { controller.notify(t("复制未完成，可直接选择文本复制。")); }
    }

    function Logs({ controller, state, model }) {
      const [filter, setFilter] = React.useState("");
      const [follow, setFollow] = React.useState(true);
      const [wrap, setWrap] = React.useState(false);
      const viewport = React.useRef(null);
      const logs = state.logs[model.id];
      const remoteProcess = state.remoteProcesses?.[model.id];
      const lines = logs || [];
      const filtered = filter.trim() ? lines.filter((line) => line.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase())) : lines;
      React.useEffect(() => controller.watchLogs(model.id), [controller, model.id]);
      React.useEffect(() => { if (follow && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight; }, [logs, follow, filter]);
      return h("section", { className: "ninfer-logs", "aria-label": t("模型运行日志") },
        h("div", { className: "ninfer-section-head" }, h("div", null, h("h3", null, t("运行日志")), h("p", { className: "ninfer-muted" }, sshManagedModel(model) ? t("本机管理记录与远端引擎输出。") : t("来自当前模型进程，自动更新。"))), h(Button, { icon: "copy", variant: "ghost", disabled: !lines.length, onClick: () => copyText(controller, lines.join("\n")) }, t("复制")), h(Button, { icon: "refresh", variant: "ghost", onClick: () => controller.refreshLogs(model.id) }, t("刷新"))),
        remoteProcess ? h("p", { className: "ninfer-muted", role: "status", "data-remote-process-status": remoteProcess.status },
          t("SSH 进程 · "), statusLabel(remoteProcess), remoteProcess.pid ? ` · PID ${remoteProcess.pid}` : null) : null,
        h("div", { className: "ninfer-log-toolbar" }, h("label", { className: "ninfer-search" }, h(Icon, { name: "search", size: 15 }), h("input", { type: "search", "aria-label": t("筛选日志"), placeholder: t("筛选日志…"), value: filter, onChange: (event) => setFilter(event.target.value) })),
          h("label", { className: "ninfer-checkbox" }, h("input", { type: "checkbox", checked: wrap, onChange: (event) => setWrap(event.target.checked) }), t("自动换行")),
          h("label", { className: "ninfer-checkbox" }, h("input", { type: "checkbox", checked: follow, onChange: (event) => setFollow(event.target.checked) }), t("跟随最新"))),
        state.logErrors[model.id] ? h("div", { className: "ninfer-inline-error", role: "alert" }, state.logErrors[model.id]) : null,
        h("pre", { ref: viewport, className: "ninfer-log-output" + (wrap ? " is-wrapped" : ""), tabIndex: 0, "aria-label": t("日志内容") }, filtered.length ? filtered.join("\n") : logs ? filter ? t("没有匹配的日志。") : t("暂无日志。加载模型后会在此显示启动进度。") : t("正在读取日志…")),
        h("div", { className: "ninfer-log-count" }, t("{} / {} 行", filtered.length, lines.length)));
    }

    function NodeMemory({ hardware, aliasOf }) {
      if (!hardware) return h("span", { className: "ninfer-muted" }, t("资源待探测"));
      const total = hardware.memoryTotalBytes, available = hardware.memoryAvailableBytes;
      const known = Number.isFinite(total) && total > 0 && Number.isFinite(available);
      const used = known ? Math.max(0, Math.min(total, total - available)) : 0;
      const unified = hardware.memoryKind === "unified" || hardware.unifiedMemory === true;
      return h("div", { className: "ninfer-node-memory" },
        h("div", { className: "ninfer-node-memory-title" }, h("span", null, unified ? t("统一内存") : t("主机内存")), h("span", null, known ? bytes(used) + " / " + bytes(total) : bytes(total))),
        known ? h("div", { className: "ninfer-node-memory-bar", role: "img", "aria-label": (unified ? t("统一内存") : t("主机内存")) + t("已用 ") + bytes(used) + t("，总量 ") + bytes(total) }, h("span", { style: { width: used / total * 100 + "%" } })) : null,
        !unified && hardware.gpus?.filter((gpu) => !gpu.sharesSystemMemory).map((gpu, index) => h("div", { className: "ninfer-node-gpu", key: index }, gpu.name || "GPU " + index, " · ", bytes(gpu.memoryTotalBytes))) ,
        aliasOf ? h("span", { className: "ninfer-node-alias" }, t("与 ") + aliasOf + t(" 共用物理节点")) : null);
    }

    const emptyRemoteSelection = { modelId: "", runtimeId: "", engramPath: "", draftPath: "", contextWindow: "" };

    function RemoteInventory({ node, controller, state }) {
      const [selection, setSelection] = React.useState(emptyRemoteSelection);
      const inventory = remoteInventoryFor(state, node);
      const savedRoots = node.remoteScanRoots;
      const rootsDraft = inventory?.rootsDraft || {
        modelRootsText: Array.isArray(savedRoots?.modelRoots) ? savedRoots.modelRoots.join("\n") : "",
        runtimeRootsText: Array.isArray(savedRoots?.runtimeRoots) ? savedRoots.runtimeRoots.join("\n") : "",
      };
      const { modelRootsText, runtimeRootsText } = rootsDraft;
      const working = state.busy?.id === node.id;
      const scanning = working && state.busy.type === "node:scan-remote";
      const registering = working && state.busy.type === "node:register-remote";
      const busy = Boolean(state.busy);
      let rootsKey, rootsError, canSaveRoots = false;
      try {
        const parsed = remoteScanInputs(rootsDraft, true);
        canSaveRoots = stable(parsed) !== stable({ modelRoots: savedRoots?.modelRoots ?? [], runtimeRoots: savedRoots?.runtimeRoots ?? [] }) ||
          node.remoteScanRootsSaved === false && Boolean(parsed.modelRoots.length || parsed.runtimeRoots.length);
        if (parsed.modelRoots.length && parsed.runtimeRoots.length) rootsKey = stable(parsed);
      } catch (error) { rootsError = error.message; }
      const result = inventory?.rootsKey === rootsKey ? inventory?.result : null;
      const models = result?.models || [], runtimes = result?.runtimes || [];
      const model = models.find((candidate) => candidate.id === selection.modelId);
      const runtime = runtimes.find((candidate) => candidate.id === selection.runtimeId);
      let registrationError;
      if (model && runtime) {
        try { remoteRegistrationInput(model, runtime, selection); } catch (error) { registrationError = error.message; }
      }
      const update = (name, value) => setSelection((previous) => ({ ...previous, [name]: value }));
      const rootsField = (kind, title, value, onChange, placeholder) => h("label", { className: "ninfer-field" },
        h("span", { className: "ninfer-field-title" }, title),
        h("textarea", { className: "ninfer-input ninfer-mono", "data-remote-roots": kind, rows: 2, spellCheck: false, value, placeholder, onChange: (event) => onChange(event.target.value) }));
      const optionalField = (kind, title, name, props = {}) => h("label", { className: "ninfer-field" },
        h("span", { className: "ninfer-field-title" }, title),
        h("input", { className: "ninfer-input ninfer-mono", "data-remote-asset": kind, value: selection[name], onChange: (event) => update(name, event.target.value), spellCheck: false, autoComplete: "off", ...props }));
      const modelLabel = (candidate) => [candidate.name || candidate.id, candidate.format,
        candidate.available !== true && (candidate.reason ? messageText(candidate.reason) : t("不可用"))].filter(Boolean).join(" · ");
      const runtimeLabel = (candidate) => [candidate.name || candidate.id, backendInfo(state.data, candidate.backendId).name,
        candidate.reason ? messageText(candidate.reason) : candidate.available !== true ? t("不可用") : model && !remoteRuntimeCompatible(model, candidate) ? t("与所选模型不兼容") : ""].filter(Boolean).join(" · ");
      const registeredModel = state.data?.models.find((candidate) => candidate.id === inventory?.profileId);
      return h("details", { className: "localinfer-remote-inventory", "data-remote-inventory": node.id }, h("summary", null, t("扫描远端目录")),
        remoteInventorySupported(node) ? h("fieldset", { className: "ninfer-fieldset", disabled: busy || node.enabled === false },
          h("p", { className: "ninfer-field-hint" }, node.enabled === false ? t("启用此 SSH 节点后可扫描目录。") : t("每种目录填写 1–16 个远端绝对路径，每行一个。")),
          savedRoots && !inventory?.rootsDraft ? h("p", { className: "ninfer-field-hint" }, t("已带入此 SSH 节点的目录。")) : null,
          rootsField("model", t("远端模型目录"), modelRootsText, (value) => controller.editRemoteRoots(node.id, { ...rootsDraft, modelRootsText: value }), "/srv/models"),
          rootsField("runtime", t("远端运行时目录"), runtimeRootsText, (value) => controller.editRemoteRoots(node.id, { ...rootsDraft, runtimeRootsText: value }), "/opt/engines"),
          (modelRootsText || runtimeRootsText) && rootsError ? h("p", { className: "ninfer-field-hint" }, rootsError) : null,
          h("div", { className: "localinfer-remote-actions" },
            h(Button, { disabled: busy || node.enabled === false || !canSaveRoots, "data-remote-inventory-action": "save-roots",
              onClick: () => controller.saveRemoteRoots(node.id, rootsDraft) }, t("保存目录")),
            h(Button, { disabled: busy || node.enabled === false || !rootsKey, "data-remote-inventory-action": "scan",
            onClick: () => { setSelection(emptyRemoteSelection); return controller.scanRemoteNode(node.id, modelRootsText, runtimeRootsText); } }, scanning ? t("正在扫描…") : t("扫描并预览"))),
          inventory?.error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: inventory.error })) : null,
          inventory?.notice ? h("p", { className: "ninfer-field-hint", role: "status" }, inventory.notice) : null,
          inventory?.result && !result ? h("p", { className: "ninfer-field-hint" }, t("目录已变化，请重新扫描。")) : null,
          result ? h("div", { className: "localinfer-remote-results" },
            h("p", { className: "ninfer-muted", role: "status" }, t("{} 个模型 · {} 个运行时", models.length, runtimes.length), result.truncated ? t(" · 扫描结果已截断") : ""),
            h(IssueList, { issues: result.issues }),
            h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("选择远端模型")),
              h("select", { className: "ninfer-input", "data-remote-asset": "model", value: model?.id || "", onChange: (event) => setSelection({ ...emptyRemoteSelection, modelId: event.target.value }) },
                h("option", { value: "" }, t("请选择模型")),
                models.map((candidate) => h("option", { key: candidate.id, value: candidate.id, disabled: candidate.available !== true }, modelLabel(candidate))))),
            model ? h("div", { className: "localinfer-remote-selected" }, h("code", null, model.path), h("span", { className: "ninfer-field-hint" },
              [Number.isFinite(model.bytes) ? bytes(model.bytes) : "", model.contextWindow ? `${model.contextWindow} tokens` : "", Array.isArray(model.components) ? model.components.join(" / ") : ""].filter(Boolean).join(" · "))) : null,
            h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("选择兼容运行时")),
              h("select", { className: "ninfer-input", "data-remote-asset": "runtime", disabled: !model, value: runtime?.id || "", onChange: (event) => update("runtimeId", event.target.value) },
                h("option", { value: "" }, model ? t("请选择运行时") : t("请先选择模型")),
                runtimes.map((candidate) => h("option", { key: candidate.id, value: candidate.id, disabled: !remoteRuntimeCompatible(model, candidate) }, runtimeLabel(candidate))))),
            runtime ? h("code", { className: "localinfer-remote-runtime-path" }, runtime.path) : null,
            model && !runtimes.some((candidate) => remoteRuntimeCompatible(model, candidate)) ? h("p", { className: "ninfer-field-hint" }, t("本次扫描未找到与所选模型兼容的可用运行时。")) : null,
            models.length || runtimes.length ? h("details", { className: "localinfer-remote-candidates" }, h("summary", null, t("扫描路径与兼容性")),
              h("ul", null, models.map((candidate) => h("li", { key: "model:" + candidate.id }, h("span", null, modelLabel(candidate)), h("code", null, candidate.path))),
                runtimes.map((candidate) => h("li", { key: "runtime:" + candidate.id }, h("span", null, runtimeLabel(candidate)), h("code", null, candidate.path))))) : null,
            model && runtime ? h(React.Fragment, null,
              optionalField("engram", model.requiresEngram ? t("远端 Engram 文件路径（必填）") : t("远端 Engram 文件路径（可选）"), "engramPath", { required: Boolean(model.requiresEngram), placeholder: "/srv/models/engram.gguf" }),
              optionalField("draft", t("远端草稿模型路径（可选）"), "draftPath"),
              optionalField("context", t("上下文窗口（可选）"), "contextWindow", { type: "number", min: 1, step: 1, placeholder: text(model.contextWindow) }),
              registrationError ? h("p", { className: "ninfer-field-error" }, registrationError) : null) : null,
            h("div", { className: "localinfer-remote-actions" }, h(Button, { variant: "primary", disabled: busy || node.enabled === false || !model || !runtime || Boolean(registrationError),
              "data-remote-inventory-action": "register", onClick: () => controller.registerRemoteModel(node.id, result.scanId, model.id, runtime.id, selection) }, registering ? t("正在登记…") : t("登记")))) : null,
          registeredModel ? h("p", { className: "ninfer-runtime-ready", role: "status" }, (inventory.contextUpdated ? t("已更新上下文窗口 · ") : t("已登记 · ")) + (registeredModel.name || registeredModel.id),
             inventory.contextUpdated && canStop(registeredModel) ? t(" · 下次加载生效") : null,
            backendVisible(state.data, backendId(registeredModel)) ? h(Button, { variant: "ghost", onClick: () => controller.select(registeredModel.id) }, t("查看模型")) : t(" · 在设置中显示此后端可查看")) : null)
          : h("p", { className: "ninfer-field-hint" }, t("更新远端代理并重新探测，可启用远端目录扫描。")));
    }

    function NodeCard({ node, controller, state, busy, edit }) {
      const [selectedModel, setSelectedModel] = React.useState("");
      const remoteModel = node.models?.find((model) => model.id === selectedModel) || node.models?.[0];
      const healthLabels = { healthy: t("在线"), degraded: t("部分可用"), offline: t("离线"), unknown: t("未探测"), disabled: t("已停用") };
      const local = node.kind === "local";
      return h("article", { className: "ninfer-node-card" },
        h("div", { className: "ninfer-node-card-head" }, h("strong", null, node.name || node.id), h("span", { className: "ninfer-node-health ninfer-node-health--" + (node.health?.status || "unknown"), title: messageText(node.health?.error) }, h("span", { className: "ninfer-dot", "aria-hidden": true }), healthLabels[node.health?.status] || t("未探测"))),
        h("div", { className: "ninfer-node-kind" }, local ? t("本机") : node.kind === "ssh" ? t("SSH · 受管节点") : t("API · 已有服务"), node.health?.latencyMs != null ? " · " + node.health.latencyMs + " ms" : "", node.models?.length ? " · " + node.models.length + t(" 模型") : ""),
        node.kind === "ssh" && node.host ? h("code", { className: "ninfer-node-endpoint", title: node.host }, node.host) : null,
        node.baseURL ? h("code", { className: "ninfer-node-endpoint", title: node.baseURL }, node.baseURL) : null,
        h(NodeMemory, { hardware: node.hardware, aliasOf: node.resource?.aliasOf }),
        node.health?.error ? h("div", { className: "ninfer-node-error", title: messageText(node.health.error) }, h(ErrorMessage, { value: node.health.error })) : null,
        !local ? h("div", { className: "ninfer-node-actions" }, h(Button, { variant: "ghost", disabled: busy, onClick: () => edit(node) }, t("编辑")), h(Button, { variant: "ghost", disabled: busy || node.enabled === false, onClick: () => controller.nodeAction("probe", node.id) }, t("探测")), h(Button, { disabled: busy || node.enabled === false, onClick: () => controller.nodeAction("import", node.id) }, t("发现并导入"))) : null,
        node.kind === "ssh" ? h(RemoteInventory, { key: remoteInventoryScope(node), node, controller, state }) : null,
        node.rpcEndpoint ? h("div", { className: "ninfer-node-rpc" }, h("span", { className: "ninfer-muted", title: node.rpcEndpoint }, "RPC Worker · " + ({ running: t("运行中"), stopped: t("已停止"), error: t("错误"), unknown: t("未探测") }[node.rpcWorker?.status] || t("未探测"))), node.capabilities?.rpcManagedLifecycle ? h("div", null, h(Button, { disabled: busy || node.rpcWorker?.status === "running", onClick: () => controller.nodeAction("rpc-start", node.id) }, t("启动 RPC")), h(Button, { disabled: busy || node.rpcWorker?.status !== "running", onClick: () => controller.nodeAction("rpc-stop", node.id) }, t("停止 RPC"))) : null) : null,
        node.capabilities?.managedLifecycle ? h("div", { className: "ninfer-node-lifecycle" }, h("select", { className: "ninfer-input", "aria-label": (node.name || node.id) + t(" 远程受管模型"), value: remoteModel?.id || "", onChange: (event) => setSelectedModel(event.target.value) }, h("option", { value: "" }, t("选择远程模型")), node.models?.map((model) => h("option", { key: model.id, value: model.id }, model.name || model.id))), h(Button, { disabled: busy || !remoteModel, onClick: () => controller.nodeAction("start", { id: node.id, modelId: remoteModel.id }) }, t("启动")), h(Button, { disabled: busy || !remoteModel, onClick: () => controller.nodeAction("stop", { id: node.id, modelId: remoteModel.id }) }, t("停止"))) : null);
    }

    function makeNodeDraft(node = {}) {
      const draft = { id: node.id || "", name: node.name || "", kind: node.kind === "ssh" ? "ssh" : "endpoint", enabled: node.enabled !== false, apiKey: "", clearApiKey: false };
      for (const key of ["baseURL", "hardwareURL", "host", "user", "identityFile", "agentPath", "nodePath", "remoteRoot", "enginePath", "rpcEndpoint", "rpcServerPath"]) draft[key] = text(node[key]);
      draft.port = text(node.port ?? 22);
      return draft;
    }
    function identityFileScope(value) {
      const path = text(value).trim();
      if (!path.startsWith("/")) return path;
      const parts = [];
      for (const part of path.split("/")) {
        if (part === "..") parts.pop();
        else if (part && part !== ".") parts.push(part);
      }
      return "/" + parts.join("/") + (parts.length && path.endsWith("/") ? "/" : "");
    }

    function nodeCredentialScope(node) {
      const kind = node.kind || "endpoint", origin = connectionOrigin(node.baseURL);
      if (origin === null) return null;
      if (kind !== "ssh") return stable([kind, origin]);
      const [address, zone = ""] = text(node.host).trim().replace(/^\[|\]$/g, "").split("%");
      let host = address.toLowerCase();
      if (address.includes(":")) {
        try { host = new URL(`http://[${address}]`).hostname; } catch { return null; }
      }
      return stable([kind, origin, host, zone, Number(node.port ?? 22), text(node.user).trim(), identityFileScope(node.identityFile)]);
    }

    function nodePatch(draft) {
      const node = { ...(draft.id ? { id: draft.id } : {}), name: draft.name.trim(), kind: draft.kind, enabled: draft.enabled, baseURL: draft.baseURL.trim(), hardwareURL: draft.hardwareURL.trim(), rpcEndpoint: draft.rpcEndpoint.trim() };
      Object.assign(node, credentialPatch(draft));
      if (draft.kind === "ssh") Object.assign(node, { host: draft.host.trim(), user: draft.user.trim(), port: Number(draft.port), identityFile: draft.identityFile.trim(), agentPath: draft.agentPath.trim(), nodePath: draft.nodePath.trim(), remoteRoot: draft.remoteRoot.trim(), enginePath: draft.enginePath.trim(), rpcServerPath: draft.rpcServerPath.trim() });
      return node;
    }
    function NodeEditor({ node, controller, state, close }) {
      const [draft, setDraft] = React.useState(() => makeNodeDraft(node));
      const stored = state.data?.nodes?.find((item) => item.id === node.id) || node;
      const scope = nodeCredentialScope(draft);
      const keyReview = stored.hasApiKey && scope !== null && scope !== nodeCredentialScope(stored) && !owns(credentialPatch(draft), "apiKey");
      const update = (key, value) => setDraft((previous) => {
        const next = { ...previous, [key]: value };
        if (previous.apiKey && nodeCredentialScope(previous) !== nodeCredentialScope(next)) next.apiKey = "";
        return next;
      });
      const editCredential = (change) => setDraft((previous) => ({ ...previous, ...change, ...(change.clearApiKey ? { apiKey: "" } : {}) }));
      const field = (key, label, placeholder = "") => h("div", { className: "ninfer-field", key }, h("label", { className: "ninfer-field-title", htmlFor: "ninfer-node-" + key }, label), key === "port" ? h(NumberControl, { field: { key: "sshPort", label, min: 1, max: 65535, step: 1 }, value: draft.port, id: "ninfer-node-port", onChange: (value) => update("port", value) }) : h("input", { id: "ninfer-node-" + key, className: "ninfer-input" + (/URL|Path|Root|File|Endpoint/.test(key) ? " ninfer-mono" : ""), value: draft[key], placeholder, type: "text", autoComplete: "off", spellCheck: false, onChange: (event) => update(key, event.target.value) }));
      return h("fieldset", { className: "ninfer-fieldset ninfer-node-editor", disabled: Boolean(state.busy) },
        h("div", { className: "ninfer-section-head" }, h("h4", null, node?.id ? t("编辑节点") : t("添加节点")), h(Button, { variant: "ghost", icon: "close", onClick: close, "aria-label": t("关闭节点编辑") })),
        h("div", { className: "ninfer-paths" }, field("name", t("节点名称"), t("例如 Spark 02")), h("label", { className: "ninfer-field", htmlFor: "ninfer-node-kind" }, h("span", { className: "ninfer-field-title" }, t("连接方式")), h("select", { id: "ninfer-node-kind", className: "ninfer-input", value: draft.kind, onChange: (event) => update("kind", event.target.value) }, h("option", { value: "endpoint" }, t("API · 已有推理服务")), h("option", { value: "ssh" }, t("SSH · 已配置代理")))),
          field("baseURL", t("服务 URL"), "http://spark-02:8080/v1"),
           h(CredentialField, { id: "ninfer-node-apiKey", stored: stored.hasApiKey, credential: draft, onChange: editCredential, warning: keyReview ? KEY_RECONFIRM.NODE_KEY_RECONFIRM_REQUIRED : "" }),
          h("label", { className: "ninfer-checkbox" }, h("input", { type: "checkbox", checked: draft.enabled, onChange: (event) => update("enabled", event.target.checked) }), t("启用节点"))),
        draft.kind === "ssh" ? h("div", { className: "ninfer-paths ninfer-ssh-fields" }, field("host", t("SSH 主机")), field("user", t("SSH 用户")), field("port", t("SSH 端口")), field("identityFile", t("本机私钥文件"), t("留空使用已有 SSH 配置")), field("agentPath", t("远端已有代理路径")), field("nodePath", t("远端 Node.js 路径（可选）"), t("绝对路径，留空使用远端默认 Node.js")), field("remoteRoot", t("远端受管目录")), field("enginePath", t("远端推理引擎路径")), field("rpcServerPath", t("远端 RPC Worker 路径"))) : null,
        h("details", { className: "ninfer-node-advanced" }, h("summary", null, t("高级连接")), h("div", { className: "ninfer-paths" }, field("hardwareURL", t("硬件信息 URL"), t("可选")), field("rpcEndpoint", t("RPC 端点"), t("预留配置，按后端能力启用")))),
        h("div", { className: "ninfer-global-settings-actions" }, node?.id ? h(Button, { icon: "trash", variant: "ghost", onClick: async () => { if (await controller.nodeAction("remove", node.id)) close(); } }, t("移除节点")) : null, h(Button, { variant: "ghost", onClick: close }, t("取消")), h(Button, { variant: "primary", disabled: Boolean(keyReview), onClick: async () => {
           if (!keyReview && await controller.nodeAction("upsert", { node: nodePatch(draft) })) {
             editCredential({ apiKey: "", clearApiKey: false });
             close();
           }
         } }, t("保存节点"))));
    }

    function Nodes({ controller, state }) {
      const [editing, setEditing] = React.useState(null);
      const nodes = state.data?.nodes || [{ id: "local", name: t("本机"), kind: "local", hardware: { ...state.data?.hardware, memoryKind: "unified" }, health: { status: state.data ? "healthy" : "unknown" } }];
      const online = nodes.filter((node) => node.health?.status === "healthy").length;
      const rpc = state.data?.cluster?.rpc;
      return h("details", { className: "ninfer-nodes" }, h("summary", null, h(Icon, { name: "chip", size: 15 }), h("span", null, t("节点 / 集群")), h("span", { className: "ninfer-muted" }, online + " / " + nodes.length + t(" 在线 · 逐节点计量")), h(Icon, { name: "chevron", size: 13, className: "ninfer-disclosure" })),
        h("div", { className: "ninfer-nodes-body" }, h("div", { className: "ninfer-section-head" }, h("span", { className: "ninfer-cluster-capability" }, t("独立服务路由"), h("span", null, t("Ninfer 单节点")), h("span", null, rpc?.clientSupported && rpc?.workerAvailable ? t("llama RPC 可配置") : t("llama RPC 当前不可用"))), h(Button, { disabled: Boolean(state.busy), onClick: () => setEditing({}) }, t("添加节点"))),
          h("div", { className: "ninfer-node-grid" }, nodes.map((node) => h(NodeCard, { key: node.id, node, controller, state, busy: Boolean(state.busy), edit: setEditing }))),
          editing ? h(NodeEditor, { key: editing.id || "new", node: editing, controller, state, close: () => setEditing(null) }) : null));
    }

    function makeRuntimeDraft(runtime = {}) {
      const type = runtime.backendId || "llamacpp";
      return { id: runtime.id || "", backendId: type, name: runtime.name || "", path: runtime.path || runtime.pythonPath || "", module: runtime.module || backendInfo(null, type).module || "", envText: pretty(runtime.env || {}), libDirsText: pretty(runtime.libDirs || []), extraArgsText: pretty(runtime.extraArgs || []) };
    }
    function runtimeInput(draft, data = null) {
      if (!draft.path.trim()) throw new Error(t("请填写运行时目录或可执行文件路径。"));
      const type = draft.backendId || "llamacpp", backend = backendInfo(data, type);
      if (!runtimeBackends(data, true).some((item) => item.id === type)) throw new Error(t("请选择受支持的运行时后端。"));
      return { ...(type !== "llamacpp" ? { backendId: type } : {}), ...(backend.module ? { module: backend.module } : {}), ...(draft.name.trim() ? { name: draft.name.trim() } : {}), path: draft.path.trim(), env: parseJSON(draft.envText, "env"), libDirs: parseJSON(draft.libDirsText, "dirs"), extraArgs: parseJSON(draft.extraArgsText, "args") };
    }
    function RuntimeFacts({ runtime }) {
      const capabilities = runtime.capabilities || {};
      return h("div", { className: "ninfer-runtime-facts" }, h("span", { className: runtime.status === "ready" ? "ninfer-runtime-ready" : "ninfer-field-error" }, runtimeLabels[runtime.status] || t("尚未探测")), runtime.version ? h("span", null, text(runtime.version)) : null,
        capabilities.speculativeModes?.length ? h("span", null, t("推测参数 · ") + capabilities.speculativeModes.join(", ")) : null,
        capabilities.cacheTypes?.length ? h("span", null, t("KV 参数 · ") + capabilities.cacheTypes.join(", ")) : null,
        capabilities.rpc === true ? h("span", null, t("RPC 参数已声明 · 未实测")) : null, capabilities.cuda === true ? h("span", null, capabilities.cudaEvidence === "library" ? t("发现 CUDA 后端库 · 未实测") : t("CUDA CLI 线索 · 未实测")) : capabilities.cudaEvidence === "not-reported" ? h("span", null, t("CUDA 未报告")) : null,
        runtime.validationError ? h("span", { className: "ninfer-field-error" }, text(runtime.validationError?.message || runtime.validationError)) : null);
    }
    function RuntimeEditor({ runtime, controller, state, close, includeHidden = false }) {
      const backends = runtimeBackends(state.data, includeHidden);
      const [draft, setDraft] = React.useState(() => makeRuntimeDraft(runtime)), [error, setError] = React.useState("");
      const edit = (patch) => setDraft((previous) => ({ ...previous, ...patch }));
      const backend = backendInfo(state.data, draft.backendId), python = backend.launchKind === "python";
      const [pathSearch, setPathSearch] = React.useState(null);
      const canDiscoverOnPath = !draft.id && backend.canDiscoverOnPath === true;
      const findOnPath = async () => {
        if (!canDiscoverOnPath || pathSearch?.pending || state.busy) return;
        setError("");
        setPathSearch({ pending: true, candidates: [] });
        try {
          const candidates = await controller.discoverRuntimeOnPath();
          setPathSearch({ pending: false, candidates });
        } catch (cause) {
          setPathSearch(null);
          setError(cause.message);
        }
      };
      const perform = async (operation) => {
        try { const input = runtimeInput(draft, state.data); setError(""); const ok = await controller.runtimeAction(operation, operation === "update" ? { id: draft.id, patch: input } : input); if (ok && operation !== "probe") close(); }
        catch (cause) { setError(cause.message); }
      };
      return h("fieldset", { className: "ninfer-fieldset ninfer-runtime-editor", disabled: Boolean(state.busy) },
        h("div", { className: "ninfer-section-head" }, h("h4", null, draft.id ? t("编辑运行时") : t("导入后端运行时")), h(Button, { icon: "close", variant: "ghost", onClick: close, "aria-label": t("关闭运行时编辑") })),
        h("div", { className: "ninfer-paths" },
          h("label", { className: "ninfer-field", htmlFor: "localinfer-runtime-backend" }, h("span", { className: "ninfer-field-title" }, t("运行时后端")), h("select", { id: "localinfer-runtime-backend", className: "ninfer-input", disabled: Boolean(draft.id), value: draft.backendId, onChange: (event) => edit({ backendId: event.target.value, module: backendInfo(state.data, event.target.value).module || "" }) }, backends.map((item) => h("option", { key: item.id, value: item.id, disabled: endpointOnlyBackend(item) && item.id !== draft.backendId }, item.name + (item.launchKind === "unverified" ? t(" · 本机启动未核验") : ""))))),
          h(PathField, { label: t("名称"), name: "runtimeName", value: draft.name, onChange: (name) => edit({ name }) }),
          h(PathField, { label: python ? t("隔离环境 Python 路径") : t("目录或可执行文件路径"), name: "runtimeBinary", hint: python ? t("例如 /opt/localinfer/sglang/venv/bin/python；探测只验证此环境。") : t("读取本机已有运行时，不下载、不启动模型。"), value: draft.path, onChange: (path) => edit({ path }) }),
          python ? h("label", { className: "ninfer-field", htmlFor: "localinfer-runtime-module" }, h("span", { className: "ninfer-field-title" }, t("官方服务模块")), h("input", { id: "localinfer-runtime-module", className: "ninfer-input ninfer-mono", readOnly: true, value: backend.module || draft.module }), h("span", { className: "ninfer-field-hint" }, t("固定使用此后端的官方启动模块。"))) : null),
        canDiscoverOnPath ? h("div", { className: "ninfer-runtime-preview" },
          h(Button, { id: "localinfer-runtime-discover-path", disabled: pathSearch?.pending, onClick: findOnPath }, pathSearch?.pending ? t("正在查找…") : t("查找本机 llama-server")),
          pathSearch && !pathSearch.pending ? (pathSearch.candidates.length ? h("ul", { "data-runtime-path-candidates": true },
            pathSearch.candidates.map(candidate => {
              const source = { path: "PATH", homebrew: "Homebrew", winget: "WinGet", "lm-studio": "LM Studio" }[candidate.source];
              const path = isLocalAbsolutePath(candidate.realPath) ? candidate.realPath : candidate.path;
              return h("li", { key: candidate.path }, h("code", null, path),
                source ? h("span", { className: "ninfer-muted" }, ` · ${source}`) : null,
                candidate.runtimeId ? h("span", { className: "ninfer-muted" }, t("已登记")) : h(Button, {
                  variant: "ghost", "data-runtime-path-candidate": true, onClick: () => { edit({ path }); setError(""); },
                }, t("使用此路径")));
            })) : h("p", { className: "ninfer-field-hint", role: "status" }, t("未找到本机 llama-server。"))) : null) : null,
        h("details", { className: "ninfer-runtime-advanced" }, h("summary", null, t("环境、动态库与附加参数")), h("div", { className: "ninfer-runtime-json" },
          h(JSONField, { label: t("环境变量 · JSON 对象"), kind: "env", idPrefix: "ninfer-runtime-json", value: draft.envText, onChange: (envText) => edit({ envText }), hint: t("空对象移除自定义环境变量。") }),
          h(JSONField, { label: t("额外动态库目录 · JSON 数组"), kind: "dirs", idPrefix: "ninfer-runtime-json", value: draft.libDirsText, onChange: (libDirsText) => edit({ libDirsText }), hint: t("空数组清除额外目录，保留运行时自动发现与继承路径。") }),
          h(JSONField, { label: t("附加参数 · JSON 数组"), kind: "args", idPrefix: "ninfer-runtime-json", value: draft.extraArgsText, onChange: (extraArgsText) => edit({ extraArgsText }), hint: t("每个参数一项；空数组清除。") }))),
        state.runtimePreview ? h("div", { className: "ninfer-runtime-preview" }, h("span", { className: "ninfer-muted" }, t("最近一次 CLI 探测 · ") + state.runtimePreview.path), h(RuntimeFacts, { runtime: state.runtimePreview })) : null,
        error ? h("span", { className: "ninfer-field-error", role: "alert" }, error) : null,
        h("div", { className: "ninfer-global-settings-actions" }, h(Button, { variant: "ghost", onClick: close }, t("取消")), h(Button, { onClick: () => perform("probe") }, t("探测路径")), h(Button, { variant: "primary", onClick: () => perform(draft.id ? "update" : "import") }, draft.id ? t("保存运行时") : t("导入运行时"))));
    }
    function Runtimes({ controller, state, includeHidden = false }) {
      const [editing, setEditing] = React.useState(null), [selectedFilter, setFilter] = React.useState("all");
      const backends = runtimeBackends(state.data, includeHidden);
      const filter = backends.some((backend) => backend.id === selectedFilter) ? selectedFilter : "all";
      const all = (state.data?.runtimes || []).filter((runtime) => includeHidden || backendVisible(state.data, runtime.backendId || "llamacpp"));
      const runtimes = filter === "all" ? all : all.filter((runtime) => (runtime.backendId || "llamacpp") === filter);
      const importBackend = filter === "all" ? backends.find((backend) => backend.id === "llamacpp")?.id || backends.find((backend) => !endpointOnlyBackend(backend))?.id : filter;
      return h("details", { className: "ninfer-runtimes" }, h("summary", null, h(Icon, { name: "terminal", size: 15 }), h("span", null, t("后端运行时")), h("span", { className: "ninfer-muted" }, all.length + t(" 已注册 · ") + all.filter((runtime) => runtime.status === "ready").length + t(" 探测通过")), h(Icon, { name: "chevron", size: 13, className: "ninfer-disclosure" })),
        h("div", { className: "ninfer-runtimes-body" }, h("div", { className: "ninfer-section-head" }, h("span", { className: "ninfer-muted" }, t("运行时探测与模型 / GPU 实机验证分别显示。")), h("select", { className: "ninfer-input localinfer-runtime-filter", "aria-label": t("筛选运行时后端"), value: filter, onChange: (event) => setFilter(event.target.value) }, h("option", { value: "all" }, t("全部后端")), backends.map((backend) => h("option", { key: backend.id, value: backend.id }, backend.name))), h(Button, { disabled: Boolean(state.busy) || !importBackend, onClick: () => setEditing({ backendId: importBackend }) }, t("导入运行时"))),
          h("div", { className: "ninfer-runtime-list" }, runtimes.map((runtime) => h("article", { className: "ninfer-runtime-item", key: runtime.id },
            h("div", { className: "ninfer-runtime-item-head" }, h("strong", null, runtime.name || runtime.id), h("span", { className: "ninfer-library-tag" }, backendInfo(state.data, runtime.backendId || "llamacpp").name), h("span", { className: "ninfer-muted", title: runtime.boundModelIds?.join(", ") }, (runtime.boundModelIds?.length || 0) + t(" 模型绑定"))),
            h("code", { className: "ninfer-runtime-path" }, runtime.path), runtime.module ? h("span", { className: "ninfer-field-hint" }, "python -m " + runtime.module) : null, h(RuntimeFacts, { runtime }), h("div", { className: "ninfer-runtime-actions" },
              h(Button, { variant: "ghost", disabled: Boolean(state.busy), onClick: () => setEditing(runtime) }, t("编辑")), h(Button, { variant: "ghost", disabled: Boolean(state.busy), onClick: () => controller.runtimeAction("probe", { id: runtime.id }) }, t("重新探测")), h(Button, { icon: "trash", variant: "ghost", disabled: Boolean(state.busy) || Boolean(runtime.boundModelIds?.length), title: runtime.boundModelIds?.length ? t("请先解除模型绑定") : t("移除运行时登记"), "aria-label": t("移除 ") + (runtime.name || runtime.id) + t(" 的运行时登记"), onClick: () => controller.runtimeAction("remove", { id: runtime.id }) }, t("移除登记")), h(AssetButton, { controller, kind: "runtime", item: runtime }))))),
          !runtimes.length ? h("p", { className: "ninfer-muted" }, t("可导入本机已有的原生引擎或 Python 隔离环境，也可在「源码构建」中准备官方源码。")) : null,
          editing && backends.some((backend) => backend.id === (editing.backendId || "llamacpp")) ? h(RuntimeEditor, { key: editing.id || "new", runtime: editing, controller, state, includeHidden, close: () => setEditing(null) }) : null));
    }
    function RuntimeSelector({ controller, state, model, draft, binding }) {
      if (endpointModel(draft)) return null;
      const type = backendId(draft), backend = backendInfo(state.data, type), runtimes = bindingRuntimeRows(binding, state.data, type);
      return h("div", { className: "ninfer-field" }, h("label", { className: "ninfer-field-title", htmlFor: "ninfer-model-runtime" }, t("绑定 ") + backendInfo(state.data, type).name + t(" 运行时")), h("select", { id: "ninfer-model-runtime", className: "ninfer-input", disabled: (draft.nodeId || "local") !== "local", value: draft.engineRuntimeId || "", onChange: (event) => controller.bindRuntime(model.id, event.target.value) },
        h("option", { value: "" }, requiresRegistryRuntime(backend) ? t("请选择就绪运行时") : t("手动路径 / 全局默认")), draft.engineRuntimeId && !runtimes.some((runtime) => runtime.id === draft.engineRuntimeId) ? h("option", { value: draft.engineRuntimeId }, t("未找到 · ") + draft.engineRuntimeId) : null,
        runtimes.map((runtime) => h("option", { key: runtime.id, value: runtime.id, disabled: !bindingRuntimeReady(runtime) || Boolean(binding && bindingBackend(binding, type)?.compatible !== true) }, bindingRuntimeLabel(runtime)))), h("span", { className: "ninfer-field-hint" }, (draft.nodeId || "local") !== "local" ? t("远端运行时由节点配置，本机登记不应用于远端。") : t("优先级：已绑定运行时 > 手动路径 > 全局默认。选择运行时会清空路径覆盖；保存不重启模型。")));
    }
    function RuntimeBinding({ model, state, entry }) {
      if (sshManagedModel(model)) {
        const runtime = model.resolvedRuntime;
        return h("div", { className: "ninfer-runtime-binding" }, [t("远端运行时"), runtime?.name || runtime?.id, runtime?.path || model.resolvedEnginePath || model.enginePath].filter(Boolean).join(" · "));
      }
      if (endpointModel(entry.value)) return h("div", { className: "ninfer-runtime-binding" }, model.endpointVerification?.verifiedAt ? t("已有服务已验证 · ") + text(model.loadedModel?.baseUrl || model.baseUrl) : t("已有服务尚未验证"), h("span", { className: "ninfer-muted" }, t("服务进程由外部管理；连接配置变化后需重新连接。")));
      if ((entry.value.nodeId || "local") !== "local") return h("div", { className: "ninfer-runtime-binding" }, t("远端运行时由节点配置，本机登记不代表远端实际版本。"));
      const binding = runtimeBindingState(model, state.data, entry.value);
      const describe = (runtime) => runtime.name + (runtime.path ? " · " + runtime.path : "");
      return h("div", { className: "ninfer-runtime-binding" }, h("span", null, model.external ? t("远端运行时未核验") : binding.actual ? t("已加载 · ") + describe(binding.actual) : t("启动配置 · ") + describe(binding.configured)),
        binding.pending ? h("span", { className: "ninfer-muted" }, t("已保存 · ") + describe(binding.configured) + t(" · 待重载")) : null,
        binding.dirty ? h("span", { className: "ninfer-spec-pending" }, t("未保存 · ") + describe(binding.edited)) : null);
    }

    function DownloadProgress({ models, label, formatBytes = bytes, completed = false }) {
      const progress = deploymentProgress(models);
      const percent = completed ? 100 : progress.percent;
      const count = (value) => value === null ? t("未知") : value.toLocaleString(uiLocale());
      const summary = (progress.partialDone ? "≥ " : "") + formatBytes(progress.bytesDone) + " / " + (progress.bytesTotal === null ? t("总量未知") : formatBytes(progress.bytesTotal));
      return h("div", { className: "ninfer-download-progress" },
        h("div", { className: "ninfer-download-progress-head" }, h("span", null, label), h("strong", null, percent === null ? t("进度待确认") : Math.floor(percent * 10) / 10 + "%")),
        h("progress", { max: 100, value: percent ?? undefined, "aria-label": label, "aria-valuetext": summary }),
        h("div", { className: "ninfer-download-progress-foot" }, h("span", null, summary), h("span", null, t("文件 ") + (progress.partialFiles ? "≥ " : "") + count(progress.filesDone) + " / " + count(progress.filesTotal))),
        progress.unknownTotals ? h("span", { className: "ninfer-download-hint" }, progress.unknownTotals + t(" 项总量待探测")) : null);
    }

    function DeploymentTopology({ topology = {} }) {
      const nodes = topology.nodes || [], links = topology.links || [];
      const linkLabels = { up: t("链路在线"), healthy: t("链路在线"), ready: t("链路可用"), verified: t("链路已验证"), historical: t("历史测量 · 当前未重测"), down: t("链路离线"), offline: t("链路离线"), degraded: t("链路降级"), unknown: t("待探测"), blocked: t("链路受阻") };
      const rate = (value) => deploymentNumber(value) === null ? t("未测量") : value.toLocaleString(uiLocale(), { maximumFractionDigits: 2 }) + " Gb/s";
      return h("details", { className: "ninfer-deploy-topology", "data-deployment-topology": true },
        h("summary", null, t("节点与链路"), nodes.length ? h("span", { className: "ninfer-muted" }, " · " + nodes.length + t(" 个节点")) : null),
        nodes.length ? h("div", { className: "ninfer-deploy-nodes" }, nodes.map((node, index) => {
          const hardware = { ...node.hardware, ...node }, status = node.status || node.health?.status || "unknown";
          return h("article", { className: "ninfer-deploy-node", key: node.id || index },
            h("div", { className: "ninfer-node-card-head" }, h("strong", null, node.name || node.id || t("未命名节点")), h("span", { className: "ninfer-muted" }, ({ healthy: t("在线"), online: t("在线"), ready: t("可连接"), offline: t("离线"), unknown: t("状态待探测") }[status] || text(status)))),
            h("code", { className: "ninfer-deploy-host" }, node.hostname || t("主机名待探测")), h(NodeMemory, { hardware }),
            h("dl", { className: "ninfer-deploy-node-facts" }, h("div", null, h("dt", null, t("可用内存")), h("dd", null, bytes(hardware.memoryAvailableBytes))), h("div", null, h("dt", null, t("可用存储")), h("dd", null, bytes(node.storageAvailableBytes ?? node.diskAvailableBytes)))),
            node.error || node.health?.error ? h("p", { className: "ninfer-inline-error" }, deploymentError(node.error || node.health.error)) : null);
        })) : h("p", { className: "ninfer-muted" }, t("节点容量与连接状态待后端探测。")),
        h("div", { className: "ninfer-deploy-links", "aria-label": t("节点互联链路") }, links.length ? links.map((link, index) => h("article", { className: "ninfer-deploy-link", key: link.id || index },
          h("div", null, h("strong", null, link.name || link.id || t("互联链路")), h("span", { className: "ninfer-muted" }, [link.transport || t("传输待确认"), linkLabels[link.status] || link.status || t("待探测")].join(" · "))),
          h("dl", null, h("div", null, h("dt", null, t("声明速率")), h("dd", null, deploymentNumber(link.speedGbps) === null ? t("未知") : rate(link.speedGbps))), h("div", null, h("dt", null, link.historicalMeasurement ? t("历史测量") : t("实测速率")), h("dd", null, rate(link.historicalMeasurement?.measuredGbps ?? link.measuredGbps)))),
          link.historicalMeasurement ? h("p", { className: "ninfer-field-hint" }, t("历史记录 · ") + deploymentDate(link.historicalMeasurement.observedAt), link.historicalMeasurement.source ? h("code", { className: "localinfer-source-citation" }, link.historicalMeasurement.source) : null) : null,
          link.error ? h("p", { className: "ninfer-field-error" }, deploymentError(link.error)) : null)) : h("p", { className: "ninfer-muted" }, t("链路状态与实测速率待探测。"))),
        [...deploymentNotes(topology.notes), ...deploymentNotes(topology.accounting)].map((note, index) => h("p", { className: "ninfer-deploy-note", key: index }, note)));
    }

    function DeploymentHistory({ model, result }) {
      const rows = [...(Array.isArray(model.history) ? model.history : []), ...(model.acceptance ? [{ kind: "acceptance", ...model.acceptance }] : [])];
      return rows.length || result ? h("details", { className: "ninfer-deploy-result", "data-deployment-history": true }, h("summary", null, t("历史验收与证据 · ") + rows.length),
        h("p", { className: "ninfer-field-hint" }, t("历史记录对应当时的模型、引擎与配置；不表示当前端点在线。")), rows.map((row, index) => h("div", { className: "localinfer-history-row", key: row.id || index }, h("strong", null, row.name || row.kind || t("历史记录")), h("span", null, ({ passed: t("历史验收通过"), failed: t("历史验收失败"), not_run: t("未执行") }[row.status || row.acceptance?.status] || text(row.status) || t("状态未记录")) + " · " + deploymentDate(row.checkedAt || row.acceptance?.checkedAt || row.observedAt || row.updatedAt)), row.source ? h("code", null, row.source) : null, row.summary || row.text ? h("p", null, text(row.summary || row.text)) : null, row.engine || row.repo ? h("p", { className: "ninfer-field-hint" }, [row.engine, row.repo, row.revision].filter(Boolean).join(" · ")) : null, row.weightsDeletedAt ? h("p", { className: "ninfer-field-hint" }, t("历史权重删除记录 · ") + deploymentDate(row.weightsDeletedAt), row.deletionReceipt ? h("code", null, row.deletionReceipt) : null) : null, row.metrics ? h(FactGrid, { value: row.metrics }) : null, row.error ? h(ErrorMessage, { value: row.error }) : null)), result ? h("div", { className: "localinfer-history-row" }, h("strong", null, t("本次操作返回 · 状态以重新探测为准")), h(FactGrid, { value: result.metrics }), result.text ? h("pre", null, text(result.text)) : null) : null) : null;
    }
    function DeploymentModelCard({ model, state, controller }) {
      const status = deploymentStatus(model), runtime = model.runtime, artifacts = model.artifacts, benchmark = model.benchmark, authority = model.authority, live = model.live;
      const value = (item) => item == null || item === "" || (Array.isArray(item) && !item.length) ? t("待确认") : Array.isArray(item) ? item.map(text).join(" · ") : text(item);
      const field = (label, item, code = false) => h("div", { key: label }, h("dt", null, label), h("dd", null, code ? h("code", null, value(item)) : item && typeof item === "object" && item.type ? item : value(item)));
      const repoURL = /^https?:\/\//i.test(model.repoUrl || "") ? model.repoUrl : /^[\w.-]+\/[\w.-]+$/.test(model.repo || "") ? "https://huggingface.co/" + model.repo : /^https?:\/\//i.test(model.repo || "") ? model.repo : "";
      const stageLabels = { unknown: t("阶段待确认"), blocked: t("等待解除阻塞"), planned: t("等待部署计划"), metadata: t("读取仓库元数据"), downloading: t("下载权重"), paused: t("下载已暂停"), verifying: t("校验文件"), verified: t("文件校验完成"), verify_local: t("校验本机完整权重"), sync_ipv6: t("通过 IPv6 同步权重"), verify_remote: t("校验远端完整权重"), provisioned: t("权重已同步"), awaiting_weights: t("等待完整权重"), waiting_memory: t("等待可用内存"), memory_blocked: t("可用内存不足"), binding_pending: t("等待生产绑定"), production_binding_pending: t("等待生产绑定"), plan_binding_mismatch: t("当前计划与控制器不匹配"), local_artifacts_missing: t("当前本机权重缺失"), interrupted: t("旧任务已中断"), cleanup_required: t("需先停止并清理遗留资源"), preparation_required: t("生产接入待准备"), verify_before_start: t("核验启动前置条件"), launch: t("启动双机引擎"), loading: t("加载模型与编译内核"), acceptance: t("执行实机验收"), serving: t("推理服务运行中"), stopped: t("当前未运行"), downloaded: t("权重已下载"), ready: t("等待启动"), starting: t("启动引擎"), testing: t("执行验收"), running: t("运行中") };
      const busy = state.busy?.id === model.id && state.busy?.type.startsWith("deployment:"), unavailable = Boolean(state.busy || state.deploymentsError || state.deploymentsSupported !== true);
      const blockers = Array.isArray(model.actionBlockers) ? model.actionBlockers : [];
      const cleanup = deploymentCleanupRequired(model);
      const operations = Object.entries(deploymentActions).filter(([operation]) => (!cleanup || operation === "stop") && (!authority || model.actions?.includes(operation) || blockers.some((blocker) => blocker.action === operation)));
      const available = operations.filter(([operation]) => deploymentAllowed(model, operation));
      const unavailableOperations = operations.filter(([operation]) => !deploymentAllowed(model, operation));
      const actionButton = ([operation, label]) => h(Button, {
        key: operation, "data-deployment-action": operation,
        variant: operation === "start" && deploymentAllowed(model, operation) ? "primary" : "secondary",
        disabled: unavailable || !deploymentAllowed(model, operation),
        title: blockers.find((blocker) => blocker.action === operation)?.message || (!deploymentAllowed(model, operation) ? t("当前路线未开放此操作") : state.deploymentsError ? t("请先刷新部署状态") : label),
        onClick: () => controller.deploymentAction(operation, model.id),
      }, busy && state.busy.type === "deployment:" + operation ? t("提交中…") : cleanup && operation === "stop" ? t("停止并清理") : label);
      const route = [model.engine || model.backendId, model.quantization || model.format].filter(Boolean).join(" · ");
      const stage = stageLabels[model.stage] || text(model.stage) || t("阶段待确认");
      const working = cleanup || /^(queued|downloading|paused|verifying|syncing|preparing|provisioning|building|starting|loading|stopping|testing)$/i.test(model.status || "");
      const downloading = /^(downloading|verifying|paused)$/i.test(model.status || "");
      const artifactStatus = model.servingArtifacts
        ? (artifacts?.complete === true ? t("当前服务输入完整") : artifacts?.complete === false ? t("当前服务输入不完整") : t("当前服务输入待核验"))
        : (artifacts?.localPresent === true && artifacts.complete === true ? t("当前本机文件完整") : artifacts?.localPresent === false ? t("当前本机文件缺失") : artifacts?.complete === false ? t("当前本机文件不完整") : "");
      const issue = messageText(model.error || (!available.length && blockers.find((blocker) => blocker.action === "start")) || "");
      return h("article", { className: "ninfer-deploy-model", "data-deployment-id": model.id, "data-deployment-status": cleanup ? "orphaned" : live?.status || model.status || "unknown", "data-deployment-authority": authority?.kind || "unverified" },
        h("div", { className: "ninfer-deploy-model-head" }, h("h3", null, model.name || model.id), h("span", { className: "ninfer-badge ninfer-badge--" + status.tone }, h("span", { className: "ninfer-dot", "aria-hidden": true }), status.label)),
        route ? h("p", { className: "ninfer-deploy-route" }, route) : null,
        working || artifactStatus ? h("p", { className: "ninfer-deploy-stage" }, working ? stage : artifactStatus) : null,
        downloading ? h(DownloadProgress, { models: [model], label: (model.name || model.id) + t(" 权重准备进度") }) : null,
        issue ? h("p", { className: "ninfer-deploy-issue", title: issue }, issue) : null,
        state.deploymentActionErrors[model.id] ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: state.deploymentActionErrors[model.id] })) : null,
        available.length ? h("div", { className: "ninfer-deploy-actions", role: "group", "aria-label": (model.name || model.id) + t(" 部署操作") }, available.map(actionButton)) : null,
        h("details", { className: "ninfer-deploy-details", "data-deployment-details": true },
          h("summary", null, t("部署详情")),
          h("div", { className: "ninfer-deploy-detail-body" },
        h("p", { className: "ninfer-deploy-note" }, authority ? (authorityLabels[authority.kind] || t("路线来源待确认")) + " · " : "", stage),
        h("dl", { className: "ninfer-deploy-model-facts" }, field(t("当前模型仓库"), repoURL ? h("a", { href: repoURL, target: "_blank", rel: "noopener noreferrer" }, model.repo || repoURL) : model.repo),
          field(t("模型 Revision"), model.revision, true), field(t("格式 / 量化"), [model.format, model.quantization].filter(Boolean)), field(t("推理后端"), model.backendId === "tensorfold" ? "TensorFold" : model.backendId || model.engine), field(t("引擎 / 版本"), model.engine), field(t("部署位置"), model.placement), field(t("计划上下文窗口"), deploymentNumber(model.contextWindow) === null ? null : model.contextWindow.toLocaleString(uiLocale()) + " tokens"), field(t("配置端口"), model.port, true)),
        live ? h("div", { className: "localinfer-deploy-evidence", "data-live-evidence": true }, h("strong", null, t("当前运行探测")), h("span", null, deploymentLive(model) ? t("端点在线 · 返回的模型身份已核验") : live.status === "offline" || live.status === "disabled" ? t("当前端点未在线") : t("当前运行状态未知")), h("small", null, deploymentDate(live.checkedAt)), live.source ? h("code", null, live.source) : null) : h("p", { className: "ninfer-field-hint" }, t("此响应未提供独立的实时端点探测。")),
        runtime ? h("div", { className: "localinfer-deploy-evidence", "data-runtime-evidence": true }, h("strong", null, t("运行时与生产绑定")), h("span", null, runtime.installed === true ? t("引擎已安装") : runtime.installed === false ? t("引擎未安装") : t("安装状态未知"), " · ", runtime.selected === true ? t("当前选定") : t("候选运行时"), " · ", ({ bound: t("生产绑定已就绪"), pending: t("生产绑定待完成"), mismatch: t("绑定不匹配"), unavailable: t("绑定不可用") }[runtime.bindingStatus] || t("绑定状态未知"))), runtime.imageTag || runtime.version ? h("code", null, [runtime.version, runtime.imageTag].filter(Boolean).join(" · ")) : null, h("span", { className: "ninfer-field-hint" }, runtime.wholeModelInferencePassed === true ? t("此运行时有整模型验收记录，当前运行仍以探测为准。") : t("当前选定运行时的整模型验收尚未通过或未报告。")), runtime.installedAt ? h("small", null, t("安装记录 · ") + deploymentDate(runtime.installedAt)) : null) : null,
        benchmark ? h("div", { className: "localinfer-deploy-evidence", "data-benchmark-evidence": true }, h("strong", null, t("独立基准记录")), h("span", null, benchmark.status === "passed" ? t("历史基准已通过 · 不代表生产服务已绑定") : t("尚无已通过的独立基准")), benchmark.checkedAt ? h("small", null, deploymentDate(benchmark.checkedAt)) : null, benchmark.contextWindow || benchmark.parallel || benchmark.physicalRanks ? h("span", { className: "ninfer-field-hint" }, [benchmark.contextWindow ? benchmark.contextWindow + " tokens" : "", benchmark.parallel ? benchmark.parallel + t(" 并发") : "", Array.isArray(benchmark.physicalRanks) ? benchmark.physicalRanks.length ? benchmark.physicalRanks.length + t(" 物理 ranks") : "" : benchmark.physicalRanks ? benchmark.physicalRanks + t(" 物理 ranks") : ""].filter(Boolean).join(" · ")) : null, benchmark.source ? h("code", null, benchmark.source) : null) : null,
        model.servingArtifacts ? h("details", { className: "localinfer-deploy-authority", "data-raw-source-artifacts": true }, h("summary", null, t("原始下载卷与校验记录")), h("p", null, model.rawSourceArtifacts?.localPresent === true ? t("原始下载目录可访问") : model.rawSourceArtifacts?.localPresent === false ? t("原始下载目录当前不可访问") : t("原始下载目录状态未报告")), h("p", { className: "ninfer-field-hint" }, t("原始来源卷与当前服务输入分别检查；来源卷不可访问不表示文件已删除。")), model.rawSourceArtifacts?.checkedAt ? h("small", null, t("目录检查 · ") + deploymentDate(model.rawSourceArtifacts.checkedAt)) : null, model.rawSourceArtifacts?.verifiedAt ? h("p", { className: "ninfer-field-hint" }, t("历史原始文件校验 · ") + deploymentDate(model.rawSourceArtifacts.verifiedAt)) : null, model.rawSourceArtifacts?.verificationSource ? h("code", null, model.rawSourceArtifacts.verificationSource) : null, h(DownloadProgress, { models: [model], label: (model.name || model.id) + t(" 原始下载记录") })) : h(DownloadProgress, { models: [model], label: (model.name || model.id) + t(" 权重准备进度") }),
        h("div", { className: "ninfer-deploy-checks" }, artifacts ? h("span", { className: "ninfer-muted" }, model.servingArtifacts ? artifacts.complete === true ? t("当前服务输入完整") : artifacts.complete === false ? t("当前服务输入不完整") : t("当前服务输入待核验") : artifacts.localPresent === true && artifacts.complete === true ? t("当前本机文件完整") : artifacts.localPresent === false ? t("当前本机文件缺失") : t("当前文件完整性待核验"), Number.isFinite(artifacts.missingCount) && artifacts.missingCount > 0 ? t(" · 缺少 ") + artifacts.missingCount + t(" 文件") : "", artifacts.checkedAt ? " · " + deploymentDate(artifacts.checkedAt) : "") : h("span", { className: "ninfer-muted" }, t("当前文件状态未单独报告")), h("span", { className: "ninfer-muted" }, artifacts?.verifiedAt ? (model.servingArtifacts ? t("历史输入校验记录 · ") : t("历史 SHA-256 核验 · ")) + deploymentDate(artifacts.verifiedAt) : model.sha256Verified === true ? t("历史 SHA-256 已校验 · 时间未报告") : t("SHA-256 尚未核验"))),
        model.servingArtifacts ? h("div", { className: "localinfer-deploy-evidence", "data-serving-artifacts": true }, h("strong", null, t("服务输入核对范围")), h("span", { className: "ninfer-field-hint" }, t("按已验收记录核对 rank、索引、运行套件与所需输入的本机元数据。"), model.servingArtifacts.remoteVerification === "required-at-start" ? t("远端依赖仍需在启动时复核。") : ""), model.servingArtifacts.source ? h("code", null, model.servingArtifacts.source) : null, model.servingArtifacts.root ? h("code", null, model.servingArtifacts.root) : null) : null,
        deploymentNotes(model.notes).length ? h("ul", { className: "ninfer-deploy-notes" }, deploymentNotes(model.notes).map((note, index) => h("li", { key: index }, note))) : null,
        model.error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: model.error })) : null,
        blockers.length ? h("ul", { className: "localinfer-action-blockers" }, blockers.map((blocker, index) => h("li", { key: index }, (deploymentActions[blocker.action] || blocker.action || t("操作")) + " · ", h(ErrorMessage, { value: blocker }), blocker.code ? h("code", null, blocker.code) : null))) : null,
        unavailableOperations.length ? h("div", { className: "ninfer-deploy-unavailable", role: "group", "aria-label": t("暂不可用的部署操作") }, unavailableOperations.map(actionButton)) : null,
        authority ? h("details", { className: "localinfer-deploy-authority" }, h("summary", null, t("当前路线依据 · ") + deploymentDate(authority.updatedAt)), h("code", null, authority.source || t("来源未报告")), authority.controllerSource ? h("code", null, authority.controllerSource) : null, authority.checkpointSource ? h("code", null, authority.checkpointSource) : null, runtime?.source ? h("code", null, runtime.source) : null, runtime?.imageId ? h("code", null, "Image ID · " + runtime.imageId) : null, artifacts?.verificationSource ? h("code", null, artifacts.verificationSource) : null) : null)),
        h(DeploymentHistory, { model, result: state.deploymentResults[model.id] }));
    }

    function DeploymentsView({ state, controller }) {
      const data = state.deployments, configured = data?.configured !== false, cards = configured ? deploymentCards(data) : [];
      const strictIPv6 = state.deploymentsSupported === true && !state.deploymentsError && data?.policy?.family === "IPv6" && data.policy.fallback === false;
      const running = cards.filter((model) => model.live ? deploymentLive(model) : /^(running|serving)$/i.test(model.status || "")).length;
      const smallFileException = data?.policy?.smallFileIPv4Exception;
      const plan = data?.effectivePlan;
      const updated = data?.updatedAt ?? state.deploymentsUpdatedAt, date = updated ? new Date(updated) : null;
      return h("section", { className: "ninfer-deployments", "aria-label": t("双机部署") },
        h("div", { className: "ninfer-deployments-heading" }, h("h2", null, t("双机部署")),
          data && configured ? h("span", { className: "ninfer-muted" }, running + " / " + cards.length + t(" 运行中")) : null),
        state.deploymentsSupported === false ? h("div", { className: "ninfer-deploy-api-notice", role: "status" }, h("span", null, t("当前服务尚未提供双机部署 API，部署状态未确认。")), h(Button, { icon: "refresh", disabled: state.deploymentsLoading, onClick: () => controller.refreshDeployments(true) }, t("重新探测部署 API"))) : null,
        state.deploymentsError ? h("div", { className: "ninfer-notice ninfer-notice--error", role: "alert" }, h(ErrorMessage, { value: state.deploymentsError + (data && configured ? t(" · 以下为上次读取的状态，操作暂不可用。") : "") }), h(Button, { disabled: state.deploymentsLoading, onClick: () => controller.refreshDeployments(true) }, t("重试部署状态"))) : null,
        state.deploymentNotice ? h("div", { className: "ninfer-notice", role: "status" }, h("span", null, state.deploymentNotice), h(Button, { variant: "ghost", icon: "close", onClick: () => controller.dismissDeployments(), "aria-label": t("关闭部署操作提示") })) : null,
        state.deploymentsLoading && !data ? h("p", { className: "ninfer-muted", role: "status" }, t("正在读取双机部署状态…")) : null,
        !configured ? h("div", { className: "ninfer-empty ninfer-empty--small", "data-localinfer-empty": "deployments" },
          h("strong", null, t("双机部署尚未配置")), h("p", null, t("启用外部部署控制器后，可在这里查看部署目标、拓扑和运行状态。")))
          : cards.length ? h("div", { className: "ninfer-deploy-models" }, cards.map((model) => h(DeploymentModelCard, { key: model.id, model, state, controller })))
          : !state.deploymentsLoading ? h("div", { className: "ninfer-empty ninfer-empty--small" }, t("当前尚无已读取的部署目标。")) : null,
        data && configured ? h("div", { className: "ninfer-deploy-secondary" },
          h(DeploymentTopology, { topology: data.topology }),
          h("details", { className: "ninfer-deploy-overall", "data-deployment-plan": true },
            h("summary", null, t("计划来源与下载记录")),
            h("div", { className: "ninfer-deploy-detail-body" },
              plan ? h("div", { className: "localinfer-effective-plan" },
                h("strong", null, t("当前有效计划 · ") + (plan.id || t("部署计划"))),
                h("code", null, plan.source || t("来源未报告")),
                h("span", null, t("计划更新 · ") + deploymentDate(plan.updatedAt)),
                h("span", null, t("本次读取 · ") + deploymentDate(plan.observedAt || data.updatedAt))) : null,
              h("span", { className: "ninfer-ipv6-badge" + (strictIPv6 ? " is-confirmed" : ""), "data-confirmed": strictIPv6 },
                strictIPv6 ? smallFileException ? t("权重 IPv6 · 小文件依授权") : t("仅 IPv6 · 禁止回退") : t("IPv6 策略待确认")),
              cards.length ? h(DownloadProgress, { models: cards, label: data.schemaVersion >= 2 ? t("原始权重下载记录") : t("整体下载进度") }) : null,
              deploymentNotes(data.notes).map((note, index) => h("p", { className: "ninfer-deploy-note", key: index }, note))))) : null,
        configured ? h("div", { className: "ninfer-deploy-updated", role: "status" }, state.deploymentsLoading ? t("正在刷新部署状态…") : date && Number.isFinite(date.getTime()) ? t("当前部署快照 · ") + deploymentDate(updated) : t("部署状态尚未确认")) : null);
    }

    const compatibilityLabels = translatedLabels({ "needs-build": "可评估构建 · 运行未验证", "missing-dependencies": "缺少构建依赖", unsupported: "当前硬件不支持", unknown: "兼容性未知" });
    const sourceJobLabels = translatedLabels({ queued: "排队中", running: "执行中", succeeded: "已完成", failed: "失败", cancelled: "已取消", interrupted: "已中断" });
    function sourceBuildInput(draft) {
      if (!BACKENDS.some((item) => item.id === draft.backendId)) throw new Error(t("请选择源码项目。"));
      if (!draft.sourcePath.trim() || !/^(?:\/|[A-Za-z]:[\\/])/.test(draft.sourcePath.trim())) throw new Error(t("请填写本机源码目录的绝对路径。"));
      const jobs = Number(draft.jobs);
      if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) throw new Error(t("并行构建数须为 1–8 的整数，实际可用上限以硬件计划为准。"));
      if (!["cpu", "cuda", "rocm", "metal"].includes(draft.accelerator)) throw new Error(t("请选择有效的构建目标。"));
      return { backendId: draft.backendId, sourcePath: draft.sourcePath.trim(), ...(draft.revision.trim() ? { revision: draft.revision.trim() } : {}), jobs, accelerator: draft.accelerator, ...(draft.dependencyDirectory.trim() ? { dependencyDirectory: draft.dependencyDirectory.trim() } : {}) };
    }
    function SourceBuildPlan({ plan, current, state, controller, fingerprint }) {
      const expired = plan.expiresAt && new Date(plan.expiresAt).getTime() <= Date.now();
      const retrying = state.sourceRetryPlanId === plan.id;
      const messages = (items) => (Array.isArray(items) ? items : items ? [items] : []).map((item) => typeof item === "string" ? item : item.message || item.reason || text(item));
      return h("section", { className: "localinfer-build-plan", "aria-label": t("待执行源码构建计划") },
        h("div", { className: "ninfer-section-head" }, h("h3", null, t("检查构建计划")), h("span", { className: current && plan.canStart ? "ninfer-runtime-ready" : "ninfer-field-error" }, !current ? t("输入已变化 · 请重新生成") : expired ? t("计划已过期") : plan.canStart ? t("前置检查通过 · 尚未开始") : t("前置检查未通过"))),
        h("dl", { className: "ninfer-facts" }, [[t("源码"), plan.sourcePath], [t("版本"), plan.revision || t("工作区当前版本")], [t("隔离前缀"), plan.isolationPrefix], [t("构建目录"), plan.buildDirectory], [t("并行数"), plan.jobs], [t("有效期"), plan.expiresAt]].map(([label, value]) => h("div", { key: label }, h("dt", null, label), h("dd", null, text(value) || t("未报告"))))),
        plan.dependencies?.length ? h("div", { className: "localinfer-build-dependencies" }, h("h4", null, t("依赖检查")), plan.dependencies.map((dependency, index) => h("div", { key: dependency.id || index, className: dependency.available === false ? "ninfer-field-error" : "ninfer-muted" }, h("strong", null, dependency.id || dependency.name || t("依赖")), dependency.available === true ? t(" · 已检测") : dependency.available === false ? t(" · 缺失") : t(" · 未确认"), dependency.reason ? " · " + text(dependency.reason) : ""))) : null,
        h("ol", { className: "localinfer-build-steps" }, (plan.steps || []).map((step, index) => h("li", { key: step.id || index }, h("strong", null, step.id || t("步骤 ") + (index + 1)), h("code", null, [step.command, ...(step.args || []).map((arg) => /\s/.test(text(arg)) ? JSON.stringify(arg) : text(arg))].join(" ")), h("span", { className: "ninfer-field-hint" }, t("工作目录 · ") + (step.cwd || t("未报告"))), Object.keys(step.env || {}).length ? h("details", null, h("summary", null, t("此步骤环境")), h("code", null, Object.entries(step.env).map(([key, value]) => key + "=" + text(value)).join("\n"))) : null))),
        plan.budget ? h("details", { className: "ninfer-estimate-notes" }, h("summary", null, t("构建资源约束")), h(FactGrid, { value: plan.budget })) : null,
        messages(plan.blockers).map((message, index) => h("p", { className: "ninfer-inline-error", key: "blocker-" + index }, message)), messages(plan.warnings).map((message, index) => h("p", { className: "ninfer-field-hint", key: "warning-" + index }, message)),
        h("div", { className: "ninfer-global-settings-actions" }, h("span", { className: "ninfer-field-hint" }, t("开始后在隔离目录执行以上步骤。")), h(Button, { variant: "primary", disabled: Boolean(state.busy) || !managedDirectoryReady(state) || !current || expired || plan.canStart !== true || state.sourceSupported === false || Boolean(state.sourceError && !retrying),
           onClick: () => controller.startSourceBuild(fingerprint, plan.id), "data-source-start": true },
           state.busy?.type === "source:start" ? t("提交中…") : retrying ? t("重试提交") : t("开始此构建"))));
    }
    function SourceBuilds({ state, controller }) {
      const profiles = state.sourceProfiles.length ? state.sourceProfiles : state.data?.sourceBuilds?.profiles || [];
      const initialBackend = BACKENDS.some((item) => item.id === state.selectedBackend) ? state.selectedBackend : "ninfer";
      const draft = state.sourceDraft || { backendId: initialBackend, sourcePath: "", revision: "", jobs: "1", accelerator: profiles.find((item) => item.backendId === initialBackend)?.accelerators?.includes("cpu") ? "cpu" : profiles.find((item) => item.backendId === initialBackend)?.accelerators?.[0] || "cpu", dependencyDirectory: "" }, fetchDraft = state.sourceFetchDraft;
      const [error, setError] = React.useState("");
      const edit = (patch) => controller.editSourceDraft({ ...draft, ...patch });
      const setFetchDraft = (value) => controller.editSourceFetchDraft(typeof value === "function" ? value(fetchDraft) : value);
      const profile = profiles.find((item) => item.backendId === draft.backendId), backend = backendInfo(state.data, draft.backendId);
      const hardware = state.sourceHardware || state.data?.hardwareProfile, compatibility = hardware?.compatibility?.[draft.backendId];
      const jobs = state.sourceJobs.length ? state.sourceJobs : state.data?.sourceBuilds?.jobs || [], job = jobs.find((item) => item.id === state.sourceSelectedId) || jobs[0], log = state.sourceLogs[job?.id];
      let input = null;
      try { input = sourceBuildInput(draft); } catch {}
      const fingerprint = input ? stable(input) : "", plan = state.sourcePlan, current = Boolean(plan && fingerprint === plan.fingerprint);
      const directoryReady = managedDirectoryReady(state);
      React.useEffect(() => { if (job?.status === "succeeded" && job.type === "fetch" && job.sourcePath && job.backendId === draft.backendId && !draft.sourcePath) controller.editSourceDraft({ ...draft, sourcePath: job.sourcePath, revision: job.sourceManifest?.gitCommit || draft.revision }); }, [job?.id, job?.status, job?.sourcePath, draft.backendId]);
      const generate = async (event) => { event.preventDefault(); if (!directoryReady) return; try { const payload = sourceBuildInput(draft); setError(""); await controller.planSourceBuild(payload); } catch (cause) { setError(cause.message); } };
      const startFetch = async () => { setError(""); await controller.fetchSource({ backendId: draft.backendId, revision: fetchDraft.revision.trim(), sha256: fetchDraft.sha256.trim() }); };
      const accelerators = [...new Set((profile?.accelerators?.length ? profile.accelerators : ["cpu"]).map((item) => typeof item === "string" ? item : item.id).filter((item) => ["cpu", "cuda", "rocm", "metal"].includes(item)))];
      const repo = profile?.officialRepository || backend.officialSource || "";
      return h("section", { className: "localinfer-source-builds", "aria-label": t("官方源码构建") },
        h("div", { className: "ninfer-section-head" }, h("div", null, h("h2", null, t("官方源码构建")), h("p", { className: "ninfer-muted" }, t("选择单个后端，检查硬件与依赖，再执行可复核的隔离构建。"))), h(Button, { icon: "refresh", disabled: state.sourceLoading || Boolean(state.busy), onClick: () => controller.refreshSources(true) }, state.sourceLoading ? t("读取中…") : t("刷新硬件与任务"))),
        state.data ? h(Hardware, { data: state.data, report: hardware }) : null,
        state.sourceError ? h("div", { className: "ninfer-notice ninfer-notice--error", role: "alert" }, h(ErrorMessage, { value: state.sourceError })) : null,
        state.sourceNotice ? h("div", { className: "ninfer-notice", role: "status" }, h("span", null, state.sourceNotice)) : null,
        h(ManagedDirectory, { state, controller, context: "source-builds" }),
        h("form", { onSubmit: generate, "aria-label": t("生成源码构建计划") }, h("fieldset", { className: "ninfer-fieldset", disabled: Boolean(state.busy) },
          h("div", { className: "ninfer-paths" }, h("label", { className: "ninfer-field", htmlFor: "localinfer-build-backend" }, h("span", { className: "ninfer-field-title" }, t("官方后端项目")), h("select", { id: "localinfer-build-backend", className: "ninfer-input", value: draft.backendId, onChange: (event) => { const nextProfile = profiles.find((item) => item.backendId === event.target.value); edit({ backendId: event.target.value, sourcePath: "", revision: "", accelerator: nextProfile?.accelerators?.includes("cpu") ? "cpu" : nextProfile?.accelerators?.[0] || "cpu" }); setFetchDraft({ revision: "", sha256: "" }); } }, BACKENDS.map((base) => backendInfo(state.data, base.id)).map((item) => h("option", { key: item.id, value: item.id }, item.name)))), h("label", { className: "ninfer-field", htmlFor: "localinfer-build-accelerator" }, h("span", { className: "ninfer-field-title" }, t("构建目标")), h("select", { id: "localinfer-build-accelerator", className: "ninfer-input", value: draft.accelerator, onChange: (event) => edit({ accelerator: event.target.value }) }, accelerators.map((value) => h("option", { key: value, value }, ({ cpu: "CPU", cuda: "NVIDIA CUDA", rocm: "AMD ROCm", metal: "Apple Metal" }[value])))))),
          h("div", { className: "localinfer-source-project" }, h("div", null, h("strong", null, backend.name), h("span", { className: "localinfer-compatibility", "data-compatibility": compatibility?.status || "unknown" }, compatibilityLabels[compatibility?.status] || t("兼容性未知"))), /^https:\/\//i.test(repo) ? h("a", { href: repo, target: "_blank", rel: "noopener noreferrer" }, repo) : h("span", { className: "ninfer-muted" }, repo || t("官方源码来源待核验")), h("span", { className: "ninfer-field-hint" }, [profile?.buildSystem, profile?.sourceStatus ? t("来源文档：") + profile.sourceStatus : ""].filter(Boolean).join(" · ")), (compatibility?.reasons || []).map((reason, index) => h("p", { className: "ninfer-field-hint", key: "reason-" + index }, typeof reason === "string" ? reason : reason.message || text(reason))), (Array.isArray(profile?.notes) ? profile.notes : profile?.notes ? [profile.notes] : []).map((note, index) => h("p", { className: "ninfer-field-hint", key: index }, text(note)))),
          h("details", { className: "localinfer-source-fetch" }, h("summary", null, t("获取官方源码 · 固定版本与 SHA-256")), h("p", { className: "ninfer-field-hint" }, t("从以上官方仓库获取经哈希核验的源码归档，完成后回填源码路径。")), h("div", { className: "ninfer-paths" }, h(PathField, { label: t("完整 Git commit（40 位）"), name: "fetchRevision", value: fetchDraft.revision, onChange: (revision) => setFetchDraft((previous) => ({ ...previous, revision })) }), h(PathField, { label: t("预期归档 SHA-256（64 位）"), name: "fetchSha256", value: fetchDraft.sha256, onChange: (sha256) => setFetchDraft((previous) => ({ ...previous, sha256 })) })), h("div", { className: "ninfer-global-settings-actions" }, h(Button, { disabled: !profile || state.sourceSupported === false || !directoryReady, onClick: startFetch, "data-source-fetch": true }, state.busy?.type === "source:fetch" ? t("提交中…") : t("获取并校验源码")))),
          h("div", { className: "ninfer-paths" }, h(PathField, { label: t("本机源码目录"), name: "buildSource", hint: t("选择以上官方项目的本机 checkout 或已校验源码目录。"), value: draft.sourcePath, onChange: (sourcePath) => edit({ sourcePath }) }), h(PathField, { label: t("构建版本（可选）"), name: "buildRevision", hint: t("留空核验当前目录版本。"), value: draft.revision, onChange: (revision) => edit({ revision }) }), h("label", { className: "ninfer-field", htmlFor: "localinfer-build-jobs" }, h("span", { className: "ninfer-field-title" }, t("并行构建数")), h("input", { id: "localinfer-build-jobs", type: "number", className: "ninfer-input", min: 1, max: 8, value: draft.jobs, onChange: (event) => edit({ jobs: event.target.value }) })), h(PathField, { label: t("本机依赖目录（可选）"), name: "buildDependencies", hint: profile?.buildSystem === "python" ? t("此 Python 后端所需的本机 wheelhouse 目录。") : t("本机依赖安装前缀，将用于 CMake 与动态库查找。"), value: draft.dependencyDirectory, onChange: (dependencyDirectory) => edit({ dependencyDirectory }) })),
          error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: error })) : null,
          h("div", { className: "ninfer-global-settings-actions" }, h("span", { className: "ninfer-field-hint" }, t("生成计划会检查路径、工具链与依赖。")), h(Button, { type: "submit", disabled: !profile || state.sourceSupported === false || !directoryReady, "data-source-plan": true }, state.busy?.type === "source:plan" ? t("检查中…") : t("生成构建计划"))))),
        plan ? h(SourceBuildPlan, { plan: plan.value, current, state, controller, fingerprint }) : null,
        h("section", { className: "localinfer-build-jobs", "aria-label": t("源码获取与构建任务") }, h("div", { className: "ninfer-section-head" }, h("h3", null, t("任务与日志")), h("span", { className: "ninfer-muted" }, jobs.length + t(" 个任务"))), jobs.length ? h("div", { className: "localinfer-build-job-list" }, jobs.map((item) => h("button", { type: "button", key: item.id, className: job?.id === item.id ? "is-selected" : "", onClick: () => controller.selectSourceJob(item.id), "data-source-job": item.id }, h("span", null, backendInfo(state.data, item.backendId).name + " · " + (item.type === "fetch" ? t("获取源码") : t("构建"))), h("small", null, sourceJobLabels[item.status] || text(item.status)), h("code", null, item.id)))) : h("p", { className: "ninfer-muted" }, t("暂无任务。计划生成后需点击「开始此构建」才会执行。")),
          job ? h("div", { className: "localinfer-build-job-detail" }, h("div", { className: "ninfer-section-head" }, h("strong", null, (sourceJobLabels[job.status] || text(job.status)) + (job.step ? " · " + text(job.step) : "")), h(Button, { variant: "ghost", onClick: () => controller.refreshSourceLogs(job.id) }, t("刷新日志")), h(Button, { disabled: Boolean(state.busy) || !["queued", "running"].includes(job.status), onClick: () => controller.cancelSourceBuild(job.id), "data-source-cancel": true }, t("取消此任务"))),
            job.error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: job.error })) : null,
            job.historyError ? h("p", { className: "ninfer-field-error", role: "status" }, text(job.historyError)) : null,
            job.sourcePath ? h("div", { className: "localinfer-source-result" }, h("code", null, job.sourcePath), h(Button, { disabled: job.status !== "succeeded", onClick: () => edit({ backendId: job.backendId || draft.backendId, sourcePath: job.sourcePath, revision: job.sourceManifest?.gitCommit || "" }) }, t("使用此源码路径"))) : null,
            job.runtimeImport ? h("div", { className: "localinfer-source-result" }, h("code", null, job.runtimeImport.path || job.runtimeImport.pythonPath || t("运行时产物")), h(Button, { disabled: Boolean(state.busy) || job.status !== "succeeded", onClick: () => controller.registerSourceRuntime(job.id), "data-source-register": true }, t("登记构建运行时"))) : null,
            job.artifactSha256 || job.sourceManifest?.sha256 ? h("p", { className: "ninfer-field-hint ninfer-mono" }, "SHA-256 · " + (job.artifactSha256 || job.sourceManifest.sha256)) : null,
            state.sourceLogErrors[job.id] ? h("div", { className: "ninfer-inline-error" }, h(ErrorMessage, { value: state.sourceLogErrors[job.id] })) : null,
            h("pre", { className: "ninfer-log-output is-wrapped localinfer-build-log", tabIndex: 0, "aria-label": t("源码任务日志") }, log?.entries?.length ? log.entries.map((entry) => [entry.time, entry.step, entry.stream].filter(Boolean).join(" · ") + "\n" + text(entry.text)).join("\n") : t("日志尚未返回，任务运行期间自动刷新。")), log?.truncated ? h("span", { className: "ninfer-field-hint" }, t("仅显示最近 1000 行，服务端日志可能已截断。")) : null) : null));
    }

    function DirectorySettings({ controller, state, openLibrary, openBinding }) {
      const entry = state.settingsDraft;
      const [rootSearch, setRootSearch] = React.useState(null);
      const canDiscover = state.data?.canDiscoverModelRoots === true;
      const discover = async () => {
        if (!canDiscover || state.busy || rootSearch?.pending) return;
        setRootSearch({ pending: true });
        try { setRootSearch({ candidates: await controller.discoverLibraryRoots() }); }
        catch (error) { setRootSearch({ error: error.message }); }
      };
      const add = path => {
        const current = controller.getSnapshot().settingsDraft;
        try {
          const roots = scanDirectories(current?.value.rootsText || "");
          if (current && !roots.includes(path)) controller.editSettings({ rootsText: scanDirectories([...roots, path].join("\n")).join("\n") });
        } catch (error) { setRootSearch(previous => ({ ...previous, error: error.message })); }
      };
      const value = entry?.value.rootsText || "";
      let roots = [], validation = "";
      try { roots = scanDirectories(value); } catch (error) { validation = error.message; }
      const canSave = Boolean(entry && !validation && !state.busy);
      const canScan = canSave && roots.length > 0;
      const result = state.directoryScan, counts = result?.counts;
      const entries = result?.found || result?.library?.entries || [];
      const detected = entries.filter((entry) => entry.kind === "main");
      const recognition = { existing: t("已有配置"), archived: t("有归档记录"), registerable: t("可登记"), unavailable: t("暂不可登记") };
      const countsLabels = { detected: t("检测到"), registerable: t("可登记"), registered: t("已登记"), existing: t("已有配置"), archived: t("有归档记录"), unavailable: t("不可用") };
      return h("section", { className: "localinfer-settings-section", id: "localinfer-directory-settings", "aria-labelledby": "localinfer-directory-title" },
        h("h3", { id: "localinfer-directory-title" }, t("模型扫描目录")),
        h("label", { className: "ninfer-field localinfer-settings-field" }, h("span", { className: "ninfer-field-title" }, t("本机目录 · 每行一个")),
          h("textarea", { id: "ninfer-model-roots", className: "ninfer-input ninfer-mono", rows: 4, spellCheck: false, value, disabled: !entry || Boolean(state.busy), "aria-invalid": Boolean(validation), onChange: (event) => controller.editSettings({ rootsText: event.target.value }) })),
        validation ? h("p", { className: "ninfer-field-error", role: "alert" }, validation)
          : !roots.length ? h("p", { className: "ninfer-field-hint" }, t("添加目录后可预览扫描。留空保存可清除扫描目录。")) : null,
        h("div", { className: "localinfer-settings-actions" },
          canDiscover ? h(Button, { disabled: Boolean(state.busy || rootSearch?.pending), "data-directory-action": "discover", onClick: discover }, rootSearch?.pending ? t("正在查找…") : t("查找已有模型目录")) : null,
           h(Button, { disabled: !canSave || entry?.base.rootsText === value, "data-directory-action": "save", onClick: () => controller.saveScanDirectories() }, t("保存目录")),
          h(Button, { disabled: !canScan, "data-directory-action": "preview", onClick: () => controller.scan({ roots, register: false }) }, t("预览扫描")),
          h(Button, { variant: "primary", disabled: !canScan, "data-directory-action": "scan", onClick: () => controller.scan({ roots, register: true }) }, state.busy?.type === "scan" ? t("扫描中…") : t("扫描并登记"))),
        canDiscover && rootSearch?.error ? h("p", { className: "ninfer-field-error", role: "alert" }, rootSearch.error) : null,
         canDiscover && rootSearch?.candidates ? (rootSearch.candidates.length ? h("ul", { className: "localinfer-scan-detections", "aria-label": t("找到的模型目录") },
           rootSearch.candidates.map(candidate => h("li", { key: candidate.path },
             h("strong", null, libraryRootLabels.get(candidate.source)), h("code", null, candidate.path),
             h(Button, { variant: "ghost", disabled: !canSave || roots.length >= 128 || roots.includes(candidate.path),
               "data-model-root-path": candidate.path, onClick: () => add(candidate.path),
             }, roots.includes(candidate.path) ? t("已添加") : t("添加到扫描目录"))))) : h("p", { className: "ninfer-field-hint", role: "status" }, t("未找到可访问的模型缓存目录。"))) : null,
         result ? h("div", { className: "localinfer-scan-result", role: "status" },
          h("strong", null, result.register ? t("登记扫描结果") : t("扫描预览")),
          counts ? h("dl", { className: "localinfer-setting-counts" }, Object.entries(countsLabels).flatMap(([key, label]) => Number.isFinite(counts[key]) ? [h("div", { key }, h("dt", null, label), h("dd", null, counts[key]))] : [])) : null,
          detected.length ? h("ul", { id: "localinfer-scan-detections", className: "localinfer-scan-detections", "aria-label": t("检测到的模型") }, detected.slice(0, 24).map((entry) => {
            const backend = entry.recommendedBackend || entry.engineType;
            return h("li", { key: entry.id || entry.path }, h("strong", null, entry.name || filename(entry.path)),
              h("small", null, [backend ? backendInfo(state.data, backend).name : t("未识别后端"), recognition[entry.registrationStatus] || (entry.available === true ? t("已识别") : t("不可用"))].join(" · ")), h("code", null, entry.path),
               detectedBinding(entry) ? h(Button, { variant: "ghost", "data-bind-model-entry": entry.id || entry.path, onClick: () => openBinding(entry) }, t("绑定引擎")) : null);
          })) : null,
          detected.length > 24 ? h(Button, { variant: "ghost", onClick: openLibrary }, t("查看全部文件 · ") + detected.length + t(" 个检测结果")) : null,
          result.library?.roots?.map((root) => h("div", { className: "ninfer-scan-root", key: root.path }, h("code", null, root.path), h("span", null, ({ scanned: t("已扫描"), overlap: t("重复目录已合并"), error: t("扫描失败") }[root.status] || text(root.status)) + " · " + (root.files ?? 0) + t(" 文件")), h(IssueList, { issues: root.errors }))),
          h(IssueList, { issues: result.library?.errors })) : null);
    }

    const engineProfileActions = translatedLabels({ none: "保留配置", detach: "解除运行时绑定", "archive-if-missing": "权重移除后归档配置", blocked: "无法变更配置", detached: "已解除绑定", archived: "已归档", retained: "已保留" });

    function EngineRemovalAssets({ assets = [] }) {
      return assets.length ? h("ul", { className: "localinfer-asset-list" }, assets.map((asset) => h("li", { key: asset.id || asset.path },
        h("code", null, asset.path), h("small", null, [asset.selected === true ? t("将删除") : t("保留"), assetSize(asset.bytes), asset.reason ? messageText(asset.reason) : ""].filter(Boolean).join(" · "))))) : null;
    }

    function EngineRemoval({ controller, state }) {
      const { engineRemoval: removal } = state;
      const panel = React.useRef(null);
      React.useEffect(() => {
        if (removal) panel.current?.focus();
      }, [removal?.backendId, Boolean(removal?.confirmation)]);
      if (!removal) return null;
      const { data, confirmation, receipt, includeModels, pending } = removal;
      const selected = new Set(removal.runtimeIds);
      const disabled = Boolean(pending || state.busy);
      const runtimes = data?.runtimes || [], models = (data?.models || []).filter((model) => model.affected);
      return h("section", { className: "localinfer-engine-removal", id: "localinfer-engine-removal", ref: panel, tabIndex: -1, "aria-labelledby": "localinfer-removal-title" },
        h("div", { className: "ninfer-section-head" }, h("h4", { id: "localinfer-removal-title" }, t("移除 ") + backendInfo(state.data, removal.backendId).name), h(Button, { variant: "ghost", icon: "close", disabled: pending === "remove", "aria-label": t("关闭引擎移除"), onClick: () => controller.closeEngineRemoval() })),
        pending ? h("p", { role: "status", className: "ninfer-field-hint" }, { inspect: t("正在读取运行时…"), review: t("正在核验文件和模型绑定…"), remove: t("正在移除…") }[pending]) : null,
        removal.error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: removal.error })) : null,
        receipt ? h("div", { className: "localinfer-engine-receipt", role: "status" },
          h("strong", null, ({ removed: t("移除完成"), partial: t("已部分移除"), failed: t("移除失败") }[receipt.status] || t("移除回执"))),
          receipt.hiddenBackend ? h("p", { className: "ninfer-field-hint" }, t("此后端已隐藏，可从设置中重新显示。")) : null,
          h("ul", { className: "localinfer-asset-list" }, (receipt.items || []).map((item) => h("li", { key: item.id || item.path }, h("code", null, item.path), h("small", null, [receiptLabels[item.status] || text(item.status), item.reason ? messageText(item.reason) : ""].filter(Boolean).join(" · "))))),
          (receipt.profiles || []).map((profile) => h("p", { className: "ninfer-field-hint", key: profile.id }, profile.id + " · " + (engineProfileActions[profile.action] || text(profile.action))))) : null,
        data?.blockers?.length ? h("ul", { className: "localinfer-action-blockers", role: "alert" }, data.blockers.map((blocker, index) => h("li", { key: index }, messageText(blocker)))) : null,
        confirmation ? h("div", { className: "localinfer-engine-removal-review" },
          h("strong", null, includeModels ? t("将移除运行时和下列可删除权重") : t("将移除运行时并保留模型权重")),
          runtimes.filter((runtime) => selected.has(runtime.id)).map((runtime) => h("div", { key: runtime.id }, h("h4", null, runtime.name || runtime.id), h("code", null, runtime.path), h(EngineRemovalAssets, { assets: runtime.assets }))),
          models.map((model) => h("div", { key: model.id }, h("h4", null, model.name || model.id), h("p", { className: "ninfer-muted" }, engineProfileActions[model.profileAction] || text(model.profileAction)), h(EngineRemovalAssets, { assets: model.assets }))),
          h("div", { className: "localinfer-settings-actions localinfer-asset-actions" },
            h(Button, { disabled, onClick: () => controller.cancelEngineRemovalReview() }, t("返回选择")),
            h(Button, { icon: "trash", variant: "danger", disabled, "data-engine-removal": "remove", onClick: () => controller.removeEngine() }, t("确认移除")))) : data ? h(React.Fragment, null,
          runtimes.length ? h("div", { className: "localinfer-engine-removal-list" }, runtimes.map((runtime) => h("label", { className: "localinfer-asset-item", key: runtime.id },
            h("input", { type: "checkbox", checked: selected.has(runtime.id), disabled: disabled || runtime.eligible !== true && !selected.has(runtime.id), onChange: (event) => controller.selectEngineRuntime(runtime.id, event.target.checked) }),
            h("span", null, h("strong", null, runtime.name || runtime.id), h("code", null, runtime.path), h("small", { className: "ninfer-field-hint" }, [runtime.boundModelIds?.length ? runtime.boundModelIds.length + t(" 个模型绑定") : "", runtime.reason ? messageText(runtime.reason) : ""].filter(Boolean).join(" · ")))))) : h("p", { className: "ninfer-muted" }, t("此后端没有已登记的运行时。")),
          h("fieldset", { className: "ninfer-fieldset localinfer-engine-removal-mode", disabled }, h("legend", null, t("关联模型文件")),
            h("label", { className: "ninfer-checkbox" }, h("input", { type: "radio", name: "localinfer-engine-models", checked: !includeModels, onChange: () => controller.includeEngineModels(false) }), t("保留模型文件")),
            h("label", { className: "ninfer-checkbox" }, h("input", { type: "radio", name: "localinfer-engine-models", checked: includeModels, onChange: () => controller.includeEngineModels(true) }), t("一并删除可移除的权重"))),
          h("div", { className: "localinfer-settings-actions" }, h(Button, { icon: "trash", disabled: disabled || !selected.size, "data-engine-removal": "review", onClick: () => controller.reviewEngineRemoval() }, t("核对移除清单")))) : null);
    }

    function EngineManagement({ state, controller }) {
      return h("section", { className: "localinfer-settings-section", id: "localinfer-engine-management", "aria-labelledby": "localinfer-engine-title" },
        h("h3", { id: "localinfer-engine-title" }, t("引擎管理")),
        h("div", { className: "localinfer-engine-list" }, backendCatalog(state.data).map((backend) => {
          const visible = backendVisible(state.data, backend.id), runtimes = backendRuntimes(state.data, backend.id);
          return h("article", { key: backend.id, className: "localinfer-engine-row", "data-settings-backend": backend.id },
            h("div", null, h("strong", null, backend.name), h("span", { className: "ninfer-field-hint" }, (backend.endpointOnly ? t("端点连接") : runtimes.length + t(" 个已登记运行时")) + (visible ? "" : t(" · 已隐藏")))),
            h("label", { className: "ninfer-mode-switch" }, h("input", { type: "checkbox", role: "switch", "aria-label": t("显示 ") + backend.name, checked: visible, disabled: !state.data || Boolean(state.busy), onChange: (event) => controller.setBackendVisible(backend.id, event.target.checked) }), t("显示")),
            h(Button, { icon: "trash", variant: "ghost", "aria-label": t("移除 ") + backend.name + t(" 运行时"), disabled: !state.data || Boolean(state.busy) || backend.endpointOnly === true, onClick: () => controller.openEngineRemoval(backend.id) }, t("移除…")));
        })),
        h(EngineRemoval, { state, controller }), h(Runtimes, { controller, state, includeHidden: true }));
    }

    const setupCandidate = (choices, id) => choices.find((item) => item.id === id) || choices.find((item) => item.available) || choices[0];

    function archiveChoicesFor(backend, method) {
      if (method !== "install") return [];
      return (backend?.options || []).filter((item) => item.method === "install" && item.source === "archive" &&
        typeof item.id === "string" && item.id && Array.isArray(item.archiveNames) && item.archiveNames.length > 0 &&
        item.archiveNames.every((name) => typeof name === "string" && name));
    }

    function hasCompleteArchiveCache(candidate) {
      return Array.isArray(candidate?.cachedArchiveNames) && candidate.archiveNames.every((name) => candidate.cachedArchiveNames.includes(name));
    }

    function archivePlanInput(draft, backend, candidate) {
      const archiveDir = draft.archiveDir?.trim() || "";
      if (!candidate) return null;
      if (archiveDir) {
        if (archiveDir.length > 4096 || !isLocalAbsolutePath(archiveDir) || /[\u0000-\u001f\u007f]/.test(archiveDir)) return null;
      } else if (!hasCompleteArchiveCache(candidate)) return null;
      return { backendId: backend.id, method: "install", source: "archive", candidateId: candidate.id, ...(archiveDir ? { archiveDir } : {}) };
    }

    function currentArchivePlanFingerprint({ catalog, draft }) {
      if (draft?.source !== "archive") return null;
      const backend = catalog?.backends.find((item) => item.id === draft.backendId);
      const candidate = setupCandidate(archiveChoicesFor(backend, draft.method), draft.candidateId);
      const input = archivePlanInput(draft, backend, candidate);
      return input ? stable(input) : null;
    }

    function makeEngineSetupDraft(backendId = "llamacpp") {
      return {
        backendId, method: "install", source: "official", candidateId: "", accelerator: "",
        mirrorId: "", mirrorPrefix: "", archiveDir: "", sourcePath: "", repository: "", gitCommit: "",
        sha256: "", dependencyDirectory: "", jobs: "2",
      };
    }

    function EngineSetup({ state, controller, openSourceBuilds, resumeModelImport }) {
      const setup = state.engineSetup;
      const draft = setup.draft || makeEngineSetupDraft();
      const rows = (setup.catalog?.backends || []).filter((backend) => backend.id !== GENERIC_ENDPOINT_BACKEND);
      const backend = rows.find((item) => item.id === draft.backendId) || rows[0];
      const archiveChoices = archiveChoicesFor(backend, draft.method);
      const source = draft.source === "archive" && (!archiveChoices.length || backend.id !== draft.backendId) ? "official" : draft.source;
      const usingArchive = source === "archive";
      const choices = usingArchive ? archiveChoices : (backend?.options || []).filter((item) => item.method === draft.method && item.source === source);
      const candidate = setupCandidate(choices, draft.candidateId);
      const archiveDirectoryOptional = usingArchive && hasCompleteArchiveCache(candidate);
      const cachedArchiveNames = new Set(Array.isArray(candidate?.cachedArchiveNames) ? candidate.cachedArchiveNames : []);
      const mirrors = setup.catalog?.mirrors || [];
      const mirrorId = draft.mirrorId || mirrors[0]?.id || "";
      const busy = Boolean(state.busy), compiling = draft.method === "compile";
      const directory = managedDirectoryPath(state.data);
      const usesManagedDirectory = engineSetupUsesManagedDirectory(draft.method, source);
      const directoryReady = !usesManagedDirectory || managedDirectoryReady(state);
      const edit = (patch) => controller.editEngineSetup({ ...draft, backendId: backend?.id || draft.backendId, source, ...patch });
      const changeTarget = (patch, nextBackend, method) => edit({
        candidateId: "", accelerator: "", ...patch,
        ...(usingArchive && !archiveChoicesFor(nextBackend, method).length ? { source: "official", archiveDir: "" } : {}),
      });
      const option = (value, label) => h("option", { key: value, value }, label);
      const field = (label, id, input) => h("label", { className: "ninfer-field", htmlFor: id }, h("span", { className: "ninfer-field-title" }, label), input);
      const select = (id, value, onChange, options) => h("select", { id, className: "ninfer-input", value, onChange: (event) => onChange(event.target.value) }, options);
      const input = (name, label, hint) => h(PathField, { name, label, hint, value: draft[name], onChange: (value) => edit({ [name]: value }) });
      const planInput = usingArchive ? archivePlanInput(draft, backend, candidate) : {
        backendId: backend?.id, method: draft.method, source,
        ...(candidate?.id ? { candidateId: candidate.id } : {}),
        ...(source === "mirror" && draft.mirrorPrefix.trim() ? { mirrorPrefix: draft.mirrorPrefix.trim() } : source === "mirror" && mirrorId ? { mirrorId } : {}),
        ...(compiling ? {
          ...(draft.accelerator || candidate?.accelerator ? { accelerator: draft.accelerator || candidate.accelerator } : {}), jobs: Number(draft.jobs),
          ...(draft.dependencyDirectory.trim() ? { dependencyDirectory: draft.dependencyDirectory.trim() } : {}),
          ...(source === "local" ? { sourcePath: draft.sourcePath.trim() } : Object.fromEntries(["repository", "gitCommit", "sha256"].filter((key) => draft[key].trim()).map((key) => [key, draft[key].trim()]))),
        } : {}),
      };
      const fingerprint = planInput && stable(planInput), plan = setup.plan?.data;
      const current = fingerprint !== null && setup.plan?.fingerprint === fingerprint;
      const countValid = Number.isInteger(planInput?.jobs) && planInput.jobs >= 1 && planInput.jobs <= 8;
      const waitingForArchiveCache = directory !== null && usingArchive && !draft.archiveDir?.trim() && setup.loading;
      const valid = Boolean(planInput && backend && backendInfo(state.data, backend.id).endpointOnly !== true &&
        directoryReady && !waitingForArchiveCache && (!compiling || countValid && (source !== "local" || draft.sourcePath.trim())));
      const archiveAssets = Array.isArray(plan?.assets) ? plan.assets.filter(asset => setup.plan?.source === "archive" || asset?.reuse === true) : [];
      const canStart = valid && current && plan?.canStart === true && !busy && !setup.loadError;
      const job = setup.jobs.find((item) => item.id === setup.selectedJobId) || setup.jobs[0];
      const registered = job?.registeredRuntimeId || job?.registration?.runtimeId;
      const statuses = { ...sourceJobLabels, registering: t("正在登记"), interrupted: t("已中断") };
      return h("section", { className: "localinfer-settings-section", id: "localinfer-engine-setup", "aria-labelledby": "localinfer-setup-title" },
        h("div", { className: "ninfer-section-head" }, h("h3", { id: "localinfer-setup-title", tabIndex: -1 }, t("安装或编译引擎")), h(Button, { variant: "ghost", icon: "refresh", disabled: setup.loading, onClick: () => controller.refreshEngineSetup() }, t("刷新任务")), h(Button, { variant: "ghost", onClick: openSourceBuilds }, t("源码构建进阶"))),
        resumeModelImport ? h("div", { className: "localinfer-discovery-row" },
          h("span", { className: "ninfer-field-hint" }, t("模型导入草稿已保留。")),
          h(Button, { "data-resume-model-import": true, onClick: resumeModelImport }, t("继续导入模型"))) : null,
        setup.loadError || setup.error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: setup.error || setup.loadError })) : null,
        setup.loading && !setup.catalog ? h("p", { className: "ninfer-muted", role: "status" }, t("正在读取本机候选引擎…")) : null,
        rows.length && usesManagedDirectory ? h(ManagedDirectory, { state, controller, context: "engine-setup" }) : null,
        rows.length ? h("fieldset", { className: "ninfer-fieldset localinfer-settings-field", disabled: busy },
          h("div", { className: "localinfer-settings-fields" },
            field(t("目标引擎"), "localinfer-setup-backend", select("localinfer-setup-backend", backend?.id || "", (backendId) => changeTarget({ backendId, repository: "", gitCommit: "", sha256: "", sourcePath: "" }, rows.find((row) => row.id === backendId), draft.method), rows.map((row) => option(row.id, row.name || row.id)))),
            field(t("安装方式"), "localinfer-setup-method", select("localinfer-setup-method", draft.method, (method) => changeTarget({ method }, backend, method), [option("install", t("安装预编译版本")), option("compile", t("从源码编译"))])),
            field(t("来源"), "localinfer-setup-source", select("localinfer-setup-source", source, (source) => edit({ source, candidateId: "", accelerator: "" }), [
              option("official", t("官方来源")), option("mirror", t("镜像来源")), option("local", t("本机已有文件")),
              archiveChoices.length ? option("archive", t("本机归档")) : null,
            ])),
            choices.length ? field(t("候选版本或构建目标"), "localinfer-setup-candidate", select("localinfer-setup-candidate", candidate?.id || "", (candidateId) => edit({ candidateId, accelerator: "" }), choices.map((item) => option(item.id, [item.label || item.name || item.id, item.version, item.accelerator, item.available === false ? t("不可用") : ""].filter(Boolean).join(" · "))))) : null,
            usingArchive ? field(archiveDirectoryOptional ? t("归档目录（可选）") : t("归档目录"), "localinfer-setup-archive-dir", h("input", {
              id: "localinfer-setup-archive-dir", className: "ninfer-input ninfer-mono", value: draft.archiveDir || "",
              placeholder: archiveDirectoryOptional ? t("留空使用已校验归档") : t("本机绝对路径"), spellCheck: false, autoComplete: "off", required: !archiveDirectoryOptional,
              "aria-describedby": "localinfer-setup-archive-names",
              onChange: (event) => edit({ archiveDir: event.target.value }),
            })) : null,
            source === "mirror" && mirrors.length ? field(t("镜像站"), "localinfer-setup-mirror", select("localinfer-setup-mirror", mirrorId, (mirrorId) => edit({ mirrorId, mirrorPrefix: "" }), mirrors.map((mirror) => option(mirror.id, mirror.name || mirror.id)))) : null,
            source === "mirror" ? input("mirrorPrefix", t("自定义镜像前缀（可选）"), t("填写时使用此 HTTPS 镜像地址。")) : null,
            compiling && source === "local" ? input("sourcePath", t("本机源码目录")) : null,
            compiling && source !== "local" ? input("repository", t("源码仓库（可选）"), t("留空采用此后端的默认仓库。")): null,
            compiling && source !== "local" ? input("gitCommit", t("固定 Git commit")) : null,
            compiling && source !== "local" ? input("sha256", t("源码归档 SHA-256")) : null,
            compiling ? input("dependencyDirectory", t("本机依赖目录（可选）")) : null,
            compiling ? field(t("并行构建数"), "localinfer-setup-jobs", h("input", { id: "localinfer-setup-jobs", className: "ninfer-input", type: "number", min: 1, max: 8, value: draft.jobs, onChange: (event) => edit({ jobs: event.target.value }) })) : null),
          usingArchive ? h("div", { className: "localinfer-setup-archives", id: "localinfer-setup-archive-names" },
            h("span", { className: "ninfer-field-title" }, t("安装所需归档")),
            h("ul", null, candidate.archiveNames.map((name) => h("li", { key: name },
              h("code", { "data-archive-name": name }, name),
              h("small", { className: "ninfer-field-hint" }, cachedArchiveNames.has(name) ? t(" · 已校验可复用") : t(" · 从本机目录补齐")))))) : null,
          !choices.length && !compiling ? h("p", { className: "ninfer-field-hint" }, t("此来源未列出预编译候选版本。")) : null,
          candidate?.blockers?.length || backend?.blockers?.length ? h("ul", { className: "localinfer-action-blockers" }, [...(candidate?.blockers || []), ...(backend?.blockers || [])].map((message, index) => h("li", { key: index }, messageText(message)))) : null,
          h("div", { className: "localinfer-settings-actions" }, h(Button, { disabled: busy || !valid, id: "localinfer-setup-plan", onClick: () => { if (!busy && valid) return controller.engineSetupAction("plan", planInput); } }, t("核对安装或编译计划")))) : null,
        plan ? h("section", { className: "localinfer-build-plan", "aria-label": t("引擎计划") },
          h("h4", null, plan.canStart ? t("计划已检查") : t("计划暂不可执行")),
          !current ? h("p", { className: "ninfer-field-hint" }, t("选项已变化，请重新核对。")) : null,
          setup.plan?.usesManagedDirectory ? h(ManagedDestination, { directory, path: plan.packageRoot || plan.storageRoot, label: t("目标目录") }) : null,
          plan.blockers?.length ? h("ul", { className: "localinfer-action-blockers" }, plan.blockers.map((message, index) => h("li", { key: index }, messageText(message)))) : null,
          plan.warnings?.map((message, index) => h("p", { key: index, className: "ninfer-field-hint" }, messageText(message))),
          archiveAssets.length ? h("div", { className: "localinfer-setup-archives" },
            h("span", { className: "ninfer-field-title" }, t("归档 SHA-256")),
            h("dl", null, archiveAssets.map((asset) => h("div", { key: asset.filename },
              h("dt", null, h("code", null, asset.filename), asset.reuse === true ? t(" · 复用") : null),
              h("dd", null, h("code", { "data-archive-sha256": asset.filename }, asset.sha256 || t("未提供"))))))) : null,
          plan.steps?.length ? h("ol", { className: "localinfer-build-steps" }, plan.steps.map((step, index) => h("li", { key: step.id || index }, h("strong", null, step.label || step.id || messageText(step)), step.command ? h("code", null, [step.command, ...(step.args || [])].join(" ")) : null))) : null,
          h("div", { className: "localinfer-settings-actions" }, h(Button, { id: "localinfer-setup-start", variant: "primary", disabled: !canStart, onClick: () => { if (canStart) return controller.engineSetupAction("start", fingerprint, plan.id); } }, compiling ? t("编译并登记") : t("安装并登记")))) : null,
        setup.jobs.length ? h("div", { className: "localinfer-setup-jobs" }, h("h4", null, t("安装和编译任务")),
          h("div", { className: "localinfer-build-job-list" }, setup.jobs.map((item) => h("button", { type: "button", key: item.id, "data-setup-job": item.id, className: item.id === job?.id ? "is-selected" : "", "aria-pressed": item.id === job?.id, onClick: () => controller.selectSetupJob(item.id) },
            h("span", null, backendInfo(state.data, item.backendId).name, " · ", item.method === "compile" ? t("编译") : t("安装")), h("small", null, statuses[item.status] || text(item.status)), h("code", null, item.id)))),
          job ? h("div", { className: "localinfer-build-job-detail" },
            job.stage ? h("p", { className: "ninfer-field-hint" }, text(job.stage)) : null,
            job.error || job.registration?.status === "error" ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: job.error || job.registration.message })) : null,
            job.historyError ? h("p", { className: "ninfer-field-error", role: "status" }, text(job.historyError)) : null,
            registered || job.registration?.status === "ready" ? h("p", { className: "ninfer-runtime-ready", role: "status" }, t("运行时已登记"), registered ? " · " + registered : "") : job.registration?.status === "pending" ? h("p", { className: "ninfer-field-hint", role: "status" }, t("登记待完成"))
               : job.registration?.status === "removed" ? h("p", { className: "ninfer-field-hint" }, t("登记已移除")) : null,
            job.entries?.length ? h("pre", { className: "ninfer-log-output is-wrapped localinfer-build-log", "aria-label": t("引擎任务日志"), tabIndex: 0 }, job.entries.map((entry) => text(entry.text)).join("\n")) : null,
            h("div", { className: "localinfer-settings-actions" }, ["queued", "running"].includes(job.status) ? h(Button, { disabled: busy, onClick: () => controller.engineSetupAction("cancel", job.id) }, t("取消任务")) : null,
              job.status === "succeeded" && job.runtimeImport && !registered && !["pending", "ready"].includes(job.registration?.status) ? h(Button, { disabled: busy, onClick: () => controller.engineSetupAction("register-runtime", job.id) }, t("登记运行时")) : null)) : null) : null);
    }

    function RecommendationsSettings({ state, controller }) {
      const { recommendations } = state;
      const [sourceId, setSourceId] = React.useState(""), [modelId, setModelId] = React.useState("");
      const [draft, setDraft] = React.useState(null);
      const sources = recommendations.sources || [], models = state.data?.models || [];
      const source = sources.find((item) => item.id === sourceId) || sources[0];
      const model = models.find((item) => item.id === modelId);
      const { checked } = recommendations;
      const activeCheck = checked && checked.source.id === source?.id && checked.modelId === (model?.id || "") ? checked : null;
      const busy = Boolean(state.busy || recommendations.loading);
      const edit = (patch) => setDraft((previous) => ({ ...previous, ...patch }));
      const field = (name, label, suffix) => h(PathField, { name: "recommendation" + suffix, label, value: draft[name] || "", onChange: (value) => edit({ [name]: value }) });
      const save = async (event) => {
        event.preventDefault();
        const profileSource = { ...(draft.id ? { id: draft.id } : {}), name: draft.name.trim(), url: draft.url.trim(), ref: draft.ref?.trim() || "", manifestPath: draft.manifestPath?.trim() || "" };
        if (await controller.recommendationAction("upsert", { source: profileSource })) {
          setSourceId(controller.getSnapshot().recommendations.savedId || "");
          setDraft(null);
        }
      };
      return h("section", { className: "localinfer-settings-section", id: "localinfer-recommendations", "aria-labelledby": "localinfer-recommendation-title" },
        h("div", { className: "ninfer-section-head" }, h("h3", { id: "localinfer-recommendation-title" }, t("GitHub 推荐配置")), h(Button, { disabled: busy, onClick: () => setDraft({ name: "", url: "", ref: "", manifestPath: "" }) }, t("添加来源"))),
        recommendations.error || recommendations.loadError ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: recommendations.error || recommendations.loadError })) : null,
        recommendations.notice ? h("p", { className: "ninfer-runtime-ready", role: "status" }, recommendations.notice) : null,
        recommendations.loading && !recommendations.sources ? h("p", { className: "ninfer-muted", role: "status" }, t("正在读取配置来源…")) : null,
        source ? h(React.Fragment, null,
          h("div", { className: "localinfer-settings-fields localinfer-settings-field" },
            h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("配置来源")), h("select", { id: "localinfer-recommendation-source", className: "ninfer-input", disabled: busy, value: source.id, onChange: (event) => setSourceId(event.target.value) }, sources.map((item) => h("option", { key: item.id, value: item.id }, item.name || item.id)))),
            h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("目标模型")), h("select", { id: "localinfer-recommendation-model", className: "ninfer-input", disabled: busy, value: model?.id || "", onChange: (event) => setModelId(event.target.value) },
              h("option", { value: "" }, t("仅查看来源")), models.map((row) => h("option", { key: row.id, value: row.id }, (row.name || row.id) + " · " + backendInfo(state.data, backendId(row)).name))))),
          h("div", { className: "localinfer-source-project" }, h("code", null, source.url), h("span", { className: "ninfer-field-hint" }, [source.ref, source.manifestPath].filter(Boolean).join(" · "))),
          h("div", { className: "localinfer-settings-actions" },
            h(Button, { variant: "ghost", disabled: busy, onClick: () => setDraft({ ...source }) }, t("编辑来源")),
            h(Button, { icon: "trash", variant: "ghost", disabled: busy, onClick: () => controller.recommendationAction("remove", { id: source.id }) }, t("移除来源")),
            h(Button, { id: "localinfer-recommendation-check", disabled: busy, onClick: () => controller.recommendationAction("check", { id: source.id, ...(model ? { modelId: model.id } : {}) }) }, state.busy?.type === "recommendations:check" ? t("检查中…") : t("检查配置")))) : !recommendations.loading ? h("p", { className: "ninfer-muted" }, t("暂无 GitHub 来源。")) : null,
        draft ? h("form", { className: "localinfer-recommendation-form", "aria-label": t("编辑 GitHub 配置来源"), onSubmit: save },
          h("fieldset", { className: "ninfer-fieldset", disabled: busy },
            h("div", { className: "localinfer-settings-fields" }, field("name", t("来源名称"), "Name"), field("url", t("GitHub 仓库地址"), "Url"), field("ref", t("分支、标签或提交（可选）"), "Ref"), field("manifestPath", t("清单路径（可选）"), "ManifestPath")),
            h("div", { className: "localinfer-settings-actions" }, h(Button, { variant: "ghost", onClick: () => setDraft(null) }, t("取消")), h(Button, { type: "submit", variant: "primary", disabled: !draft.name?.trim() || !draft.url?.trim(), id: "localinfer-recommendation-save" }, t("保存来源"))))) : null,
        activeCheck ? h("div", { className: "localinfer-recommendation-results" }, h("p", { className: "ninfer-field-hint" }, t("预览版本 · "), h("code", null, activeCheck.revision)),
          !activeCheck.profiles.length ? h("p", { className: "ninfer-muted" }, t("此版本没有可预览的推荐配置。")) : null,
          activeCheck.profiles.map((profile) => h("article", { key: profile.id, className: "localinfer-recommendation-entry", "data-recommendation-entry": profile.id },
            h("h4", null, profile.name || profile.id),
            h("p", { className: "ninfer-field-hint" }, [backendInfo(state.data, profile.backendId).name, profile.description ? text(profile.description) : "", model && profile.compatible !== true ? t("与所选模型不兼容") : ""].filter(Boolean).join(" · ")),
            profile.differences?.length ? h("dl", { className: "localinfer-recommendation-diff" }, profile.differences.map((difference) => h("div", { key: difference.key }, h("dt", null, difference.key), h("dd", null, text(difference.before) || t("默认"), " → ", text(difference.after) || t("默认"))))) : null,
            h(Button, { disabled: busy || !model || profile.compatible !== true, "data-apply-recommendation": profile.id, onClick: () => controller.recommendationAction("apply", { id: source.id, modelId: model.id, entryId: profile.id, revision: activeCheck.revision }) }, t("保存为启动预设"))))) : null);
    }

    function PublishedApiSettings({ controller, state }) {
      const publishedApi = state.data.publishedApi;
      const concurrencyLimits = publishedApi.concurrencyLimits;
      const bindAddresses = publishedApi.bindAddresses ?? [];
      const [draft, setDraft] = React.useState({ host: "", port: "0", publicHostname: "", concurrencyLimit: "", modelIds: [], certPath: "", keyPath: "", allowedOriginsText: "" });
      const [receipt, setReceipt] = React.useState(null);
      const [error, setError] = React.useState("");
      const [tlsCheck, setTlsCheck] = React.useState(null);
      const [tlsReloadedSessionId, setTlsReloadedSessionId] = React.useState(null);
      const [rotateSessionId, setRotateSessionId] = React.useState(null);
      const [modelEdit, setModelEdit] = React.useState(null);
      const identity = publishedApiIdentity(publishedApi);
      const receiptForSession = receipt?.identity === identity ? receipt : null;
      const canRotate = publishedApiCanRotate(publishedApi);
      const canReloadTLS = publishedApiCanReloadTLS(publishedApi);
      const canUpdateModels = publishedApiCanUpdateModels(publishedApi);
      const editingModels = canUpdateModels && modelEdit?.sessionId === publishedApi.sessionId && modelEdit.modelRevision === publishedApi.modelRevision;
      const confirmingRotation = canRotate && rotateSessionId === publishedApi.sessionId;
      React.useEffect(() => {
        setReceipt((current) => current?.identity === identity ? current : null);
        setRotateSessionId((current) => canRotate && current === publishedApi.sessionId ? current : null);
        setTlsReloadedSessionId((current) => canReloadTLS && current === publishedApi.sessionId ? current : null);
      }, [identity, canRotate, canReloadTLS, publishedApi.sessionId]);

      const models = state.data.models;
      const modelName = (id) => models.find((model) => model.id === id)?.name || id;
      const availableModels = publishedApi.availableModelIds ? new Set(publishedApi.availableModelIds) : null;
      const hasUnavailableModels = availableModels && publishedApi.modelIds.some((id) => !availableModels.has(id));
      const eligible = models.filter(publishableModel);
      const eligibleIds = new Set(eligible.map((model) => model.id));
      const modelIds = draft.modelIds.filter((id) => eligibleIds.has(id));
      const input = { ...draft, modelIds };
      let modelEditError = "";
      if (editingModels) {
        try { publishedModelIds(modelEdit.modelIds, eligible); } catch (cause) { modelEditError = cause.message; }
      }
      let invalid = "", tlsInput = null;
      try { publishedApiInput(input, eligible, publishedApi); } catch (cause) { invalid = cause.message; }
      if (publishedApi.supportsTLSCheck) {
        try { tlsInput = publishedTLSInput(draft, publishedApi.supportsPublicHostname, true); } catch {}
      }
      const tlsDraftKey = tlsInput ? stable(tlsInput) : null;
      const checkedCertificate = tlsDraftKey && tlsCheck?.key === tlsDraftKey ? tlsCheck.certificate : null;
      const checkingTLS = state.busy?.type === "published-api:check-tls";

      const starting = publishedApi.status === "starting" || state.busy?.type === "published-api:start";
      const draining = state.busy?.type === "published-api:drain-stop";
      const stopping = publishedApi.status === "stopping" || state.busy?.type === "published-api:stop" || draining;
      const rotating = state.busy?.type === "published-api:rotate-key";
      const reloading = state.busy?.type === "published-api:reload-tls";
      const busy = Boolean(state.busy || starting || stopping);
      const running = publishedApi.status === "running" || publishedApi.status === "stopping";
      const statusLabel = starting ? t("正在启动…") : draining ? t("正在等待请求完成…") : stopping ? t("正在停止…") : rotating ? t("正在轮换密钥…") : running ? t("运行中") : t("已停止");
      const edit = (patch) => { setDraft((current) => ({ ...current, ...patch })); setError(""); };
      const field = (name, id, label, hint) => h("label", { htmlFor: id, className: "ninfer-field" },
        h("span", { className: "ninfer-field-title" }, label),
        h("input", {
          id, className: "ninfer-input ninfer-mono", value: draft[name], spellCheck: false, autoComplete: "off",
          inputMode: name === "port" || name === "concurrencyLimit" ? "numeric" : undefined, onChange: (event) => edit({ [name]: event.target.value }),
        }), h("span", { className: "ninfer-field-hint" }, hint));
      const modelChoices = (choices, selected, onChange) => h("fieldset", { className: "ninfer-fieldset localinfer-published-models", disabled: busy },
        h("legend", { className: "ninfer-field-title" }, t("允许调用的模型")),
        choices.length ? choices.map((id) => {
          const checked = selected.includes(id), selectable = eligibleIds.has(id);
          return h("label", { key: id, className: "ninfer-checkbox" }, h("input", {
            type: "checkbox", "data-published-model": id, checked, disabled: !selectable && !checked,
            onChange: (event) => onChange(event.target.checked ? [...new Set([...selected, id])] : selected.filter(value => value !== id)),
          }), modelName(id), selectable ? null : t("（需先加载）"));
        }) : h("p", { className: "ninfer-field-hint" }, t("请先在模型库加载已启用的模型。")));
      const changeStatus = async (operation, sessionId) => {
        const reloadTLS = operation === "reload-tls";
        const checkTLS = operation === "check-tls";
        const updateModels = operation === "update-models";
        setError("");
        setTlsReloadedSessionId(null);
        setRotateSessionId(null);
        setTlsCheck(null);
        try {
          const draft = checkTLS || operation === "start" ? input : updateModels ? modelEdit : { sessionId };
          const result = await controller.publishedApiAction(operation, draft);
          if (!result) return;
          if (checkTLS) setTlsCheck({ key: tlsDraftKey, certificate: result });
          else if (reloadTLS) setTlsReloadedSessionId(sessionId);
          else if (updateModels) setModelEdit(null);
          else setReceipt(operation === "stop" || operation === "drain-stop" ? null : result);
        } catch (cause) {
          if (operation !== "start" && isPublishedApiSessionConflict(cause)) {
            setReceipt(null);
            setModelEdit(null);
            setError(operation === "rotate-key" ? t("发布会话已变化，请重新确认密钥轮换。") : t("发布会话已变化，请检查当前状态后重试。"));
          } else {
            if (updateModels && isPublishedModelsConflict(cause)) setModelEdit(null);
            setError(cause.message || t("无法更新对外推理 API。"));
          }
        }
      };

      return h("section", { className: "localinfer-settings-section", id: "localinfer-published-api", "aria-labelledby": "localinfer-published-title" },
        h("div", { className: "ninfer-section-head" }, h("h3", { id: "localinfer-published-title" }, t("对外推理 API")),
          h("span", { className: running && !stopping && !rotating ? "ninfer-runtime-ready" : "ninfer-muted", role: "status" }, statusLabel)),
        running ? h("div", { className: "localinfer-published-details" },
          h("p", { className: "ninfer-field-title" }, t("服务地址")),
          h("code", { "data-published-api-url": true }, publishedApi.baseURL),
           publishedApi.publicHostname && publishedApi.host ? h("p", { className: "ninfer-field-hint" }, t("监听 IP · "),
             h("code", { "data-published-api-bind-ip": true }, publishedApi.host)) : null,
          publishedApi.requestStats ? h("dl", { className: "localinfer-setting-counts", "aria-label": t("本次发布的推理请求统计"), "data-published-api-request-stats": true },
             [[t("处理中"), `${publishedApi.requestStats.active} / ${publishedApi.requestStats.concurrencyLimit}`],
              [t("成功"), publishedApi.requestStats.succeeded], [t("失败"), publishedApi.requestStats.failed],
              [t("并发拒绝"), publishedApi.requestStats.rateLimited]].map(([label, count]) =>
               h("div", { key: label }, h("dt", null, label), h("dd", null, count)))) : null,
           h("p", { className: "ninfer-field-hint" }, t("开放模型 · "),
            availableModels ? publishedApi.modelIds.map((id, index) => {
              const available = availableModels.has(id);
              return h(React.Fragment, { key: id }, index ? "、" : null,
                h("span", { "data-published-api-model": id, "data-published-api-model-status": available ? "available" : "unavailable" },
                  modelName(id), "（", h("span", { className: available ? "ninfer-runtime-ready" : "ninfer-field-error" }, available ? t("可用") : t("不可用")), "）"));
            }) : publishedApi.modelIds.map(modelName).join(t("、"))),
          hasUnavailableModels ? h("p", { className: "ninfer-field-hint", "data-published-api-model-recovery": true },
            canUpdateModels ? t("沿用已批准的目标时，请重新加载模型。更换目标后，可通过「调整发布模型」重新批准。")
              : t("沿用已批准的上游时，请重新加载该模型。更换上游后，请停止 API 并重新发布。")) : null,
          publishedApi.tlsExpiresAt ? h("p", { className: "ninfer-field-hint localinfer-published-tls-expiry" }, t("证书到期"),
            h("time", { dateTime: publishedApi.tlsExpiresAt, "data-published-api-tls-expires-at": true },
              new Date(publishedApi.tlsExpiresAt).toLocaleString(uiLocale(), { timeZone: "UTC", hour12: false, timeZoneName: "short" }))) : null,
          canReloadTLS && tlsReloadedSessionId === publishedApi.sessionId ? h("p", {
            className: "ninfer-runtime-ready", role: "status", "data-published-api-reload-tls-status": true,
          }, t("证书已重新加载。")) : null,
          publishedApi.allowedOrigins?.length ? h("div", { "data-published-api-allowed-origins": true },
             h("span", { className: "ninfer-field-title" }, t("允许的浏览器来源")),
             h("ul", null, publishedApi.allowedOrigins.map(origin => h("li", { key: origin }, h("code", null, origin))))) : null,
           receiptForSession ? h("div", { className: "localinfer-published-receipt" },
            h("strong", null, t("API 密钥")),
            h("code", { "data-published-api-key": true }, receiptForSession.apiKey),
            h("p", { className: "ninfer-field-hint" }, t("请保存密钥。离开设置后将无法再次查看。")),
            h(Button, { variant: "ghost", icon: "copy", disabled: rotating, "data-published-api-copy-key": true, onClick: () => copyText(controller, receiptForSession.apiKey) }, t("复制密钥"))) : null,
          h("div", { className: "localinfer-settings-actions" },
            canUpdateModels ? h(Button, { disabled: busy, "data-published-api-edit-models": true, "aria-expanded": editingModels,
              "aria-controls": editingModels ? "localinfer-published-model-editor" : undefined,
              onClick: () => {
                setError("");
                setModelEdit(editingModels ? null : { sessionId: publishedApi.sessionId, modelRevision: publishedApi.modelRevision, modelIds: [...publishedApi.modelIds] });
              },
            }, t("调整发布模型")) : null,
            h(Button, { disabled: busy, "data-published-api-stop": true, onClick: () => changeStatus("stop", publishedApi.sessionId) }, stopping ? t("正在停止…") : t("停止 API")),
            publishedApi.drainStopSeconds && publishedApi.sessionId ? h(Button, {
              disabled: busy, variant: "ghost", "data-published-api-drain-stop": true,
              title: t("最多等待 {} 秒", publishedApi.drainStopSeconds), onClick: () => changeStatus("drain-stop", publishedApi.sessionId),
            }, t("等待请求完成后停止")) : null,
            canReloadTLS ? h(Button, {
              disabled: busy, "data-published-api-reload-tls": true, onClick: () => changeStatus("reload-tls", publishedApi.sessionId),
            }, reloading ? t("正在重新加载证书…") : t("重新加载证书")) : null,
            canRotate ? h(Button, {
              disabled: busy, "data-published-api-rotate-key": true,
              "aria-expanded": confirmingRotation, "aria-controls": confirmingRotation ? "localinfer-published-rotate-confirmation" : undefined,
              onClick: () => { setError(""); setRotateSessionId(confirmingRotation ? null : publishedApi.sessionId); },
            }, t("轮换密钥")) : null),
          editingModels ? h("form", { id: "localinfer-published-model-editor", "aria-label": t("调整发布模型"),
            onSubmit: (event) => { event.preventDefault(); if (!busy && !modelEditError) return changeStatus("update-models"); },
          },
            modelChoices([...new Set([...publishedApi.modelIds, ...eligibleIds])], modelEdit.modelIds,
              (modelIds) => { setModelEdit({ ...modelEdit, modelIds }); setError(""); }),
            h("p", { className: "ninfer-field-hint" }, t("应用后会批准勾选模型当前的推理目标，客户端继续使用当前地址和密钥。")),
            modelEditError ? h("p", { className: "ninfer-field-hint" }, modelEditError) : null,
            h("div", { className: "localinfer-settings-actions" },
              h(Button, { type: "button", variant: "ghost", disabled: busy, onClick: () => setModelEdit(null) }, t("取消")),
              h(Button, { type: "submit", variant: "primary", disabled: busy || Boolean(modelEditError), "data-published-api-update-models": true },
                state.busy?.type === "published-api:update-models" ? t("正在更新…") : t("应用发布模型")))) : null,
          confirmingRotation ? h("div", {
            className: "localinfer-published-rotate-confirmation", id: "localinfer-published-rotate-confirmation",
            "data-published-api-rotate-confirmation": true, role: "group", "aria-label": t("确认轮换密钥"),
          },
            h("p", { className: "ninfer-field-hint" }, t("轮换后，旧密钥立即停止接受新请求。已接收的流式请求会继续完成。")),
            h("div", { className: "localinfer-settings-actions" },
              h(Button, { variant: "ghost", "data-published-api-rotate-cancel": true, onClick: () => setRotateSessionId(null) }, t("取消")),
              h(Button, { variant: "primary", disabled: busy, "data-published-api-rotate-confirm": true, onClick: () => changeStatus("rotate-key", rotateSessionId) }, t("确认轮换")))) : null)
          : h("form", { "aria-label": t("启动对外推理 API"), onSubmit: (event) => { event.preventDefault(); if (!busy && !invalid) return changeStatus("start"); } },
            h("fieldset", { className: "ninfer-fieldset", disabled: busy },
              h("div", { className: "localinfer-settings-fields" },
                bindAddresses.length ? h("label", { htmlFor: "localinfer-published-bind-address", className: "ninfer-field" },
                   h("span", { className: "ninfer-field-title" }, t("本机网卡地址")),
                   h("select", { id: "localinfer-published-bind-address", className: "ninfer-input",
                     value: bindAddresses.some(row => row.address === draft.host) ? draft.host : "",
                     onChange: event => edit({ host: event.target.value }),
                   }, h("option", { value: "", disabled: true }, t("选择地址填入监听 IP")),
                   bindAddresses.map(row => h("option", { key: row.address, value: row.address },
                     `${row.address} · IPv${row.family} · ${row.interfaceName}${row.internal ? t(" · 环回网卡") : ""}`)))) : null,
                 field("host", "localinfer-published-host", t("监听 IP"), t("填写服务器上的 IP，例如 ::1。")),
                field("port", "localinfer-published-port", t("端口"), t("0 由服务器分配端口，也可指定 1024–65535。")),
                 concurrencyLimits ? field("concurrencyLimit", "localinfer-published-concurrency-limit", t("并发请求上限"), t("填写 {}–{} 的整数。留空使用 {}。", concurrencyLimits.min, concurrencyLimits.max, concurrencyLimits.default)) : null,
                 publishedApi.supportsPublicHostname ? field("publicHostname", "localinfer-published-public-hostname", t("客户端域名（可选）"), t("填写证书覆盖的域名，例如 api.example.com。")) : null,
                field("certPath", "localinfer-published-cert-path", t("TLS 证书路径"), t("服务器上的绝对路径。")),
                field("keyPath", "localinfer-published-key-path", t("TLS 私钥路径"), t("服务器上的绝对路径。"))),
              publishedApi.supportsCors ? h("label", { htmlFor: "localinfer-published-allowed-origins", className: "ninfer-field" },
                 h("span", { className: "ninfer-field-title" }, t("允许的浏览器来源（可选）")),
                 h("textarea", { id: "localinfer-published-allowed-origins", className: "ninfer-input ninfer-mono", rows: 3,
                   value: draft.allowedOriginsText, spellCheck: false, autoComplete: "off", onChange: event => edit({ allowedOriginsText: event.target.value }) }),
                 h("span", { className: "ninfer-field-hint" }, t("每行一个 HTTP(S) 来源，例如 https://chat.example.com。留空关闭跨域访问。"))) : null,
               modelChoices([...eligibleIds], modelIds, (modelIds) => edit({ modelIds })),
              h("div", { className: "localinfer-settings-actions" },
                invalid && eligible.length ? h("p", { className: "ninfer-field-hint" }, invalid) : null,
                checkedCertificate ? h("p", { className: "ninfer-runtime-ready", role: "status", "data-published-api-tls-check-result": true },
                   t("证书匹配 "), h("code", null, checkedCertificate.name), t(" · 有效期至 "),
                   h("time", { dateTime: checkedCertificate.tlsExpiresAt }, new Date(checkedCertificate.tlsExpiresAt)
                     .toLocaleString(uiLocale(), { timeZone: "UTC", hour12: false, timeZoneName: "short" }))) : null,
                 publishedApi.supportsTLSCheck ? h(Button, { type: "button", variant: "ghost", disabled: busy || !tlsInput,
                   "data-published-api-check-tls": true, onClick: () => changeStatus("check-tls") }, checkingTLS ? t("正在检查证书…") : t("检查证书")) : null,
                 h(Button, { type: "submit", variant: "primary", disabled: busy || Boolean(invalid), "data-published-api-start": true }, starting ? t("正在启动…") : t("启动 HTTPS API"))))),
        error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: error })) : null);
    }

    function WorkspaceSettings({ controller, state }) {
      const entry = state.settingsDraft;
      if (!entry) return null;
      const value = entry.value;
      return h(React.Fragment, null,
        h(ManagedDirectory, { state, controller, context: "workspace-settings", section: true }),
        h("details", { className: "ninfer-global-settings" },
          h("summary", null, h(Icon, { name: "settings", size: 15 }), h("span", null, t("默认引擎与资源限制")), dirty(entry) ? h("span", { className: "ninfer-unsaved-dot", "aria-label": t("有未保存设置") }) : null, h("span", { className: "ninfer-muted" }, t("引擎与扫描目录")), h(Icon, { name: "chevron", size: 13, className: "ninfer-disclosure" })),
          h("fieldset", { className: "ninfer-fieldset ninfer-global-settings-body", disabled: Boolean(state.busy) },
            h("div", { className: "ninfer-paths" },
              h(PathField, { label: t("Ninfer 引擎路径"), name: "enginePath", hint: t("选填本机已编译的可执行文件。"), value: value.enginePath, onChange: (enginePath) => controller.editSettings({ enginePath }) }),
              h(PathField, { label: t("llama.cpp 默认引擎路径"), name: "llamaEnginePath", hint: t("普通推理运行时，与 RPC 引擎分别配置"), value: value.llamaEnginePath, onChange: (llamaEnginePath) => controller.editSettings({ llamaEnginePath }) }),
              h(PathField, { label: t("llama RPC 引擎路径"), name: "rpcEnginePath", hint: t("独立运行时，按实际能力启用"), value: value.rpcEnginePath, onChange: (rpcEnginePath) => controller.editSettings({ rpcEnginePath }) }),
              [{ key: "startupTimeoutMs", label: t("启动超时 · 毫秒"), min: 1000, max: 3600000, step: 1000 }, { key: "idleUnloadSeconds", label: t("空闲卸载 · 秒（0 为关闭）"), min: 0, step: 1 }, { key: "maxLoadedModels", label: t("驻留模型上限（0 为不限）"), min: 0, max: 32, step: 1 }].map((field) => h("div", { className: "ninfer-field", key: field.key }, h("label", { className: "ninfer-field-title", htmlFor: "ninfer-setting-" + field.key }, field.label), h(NumberControl, { field, value: value[field.key], id: "ninfer-setting-" + field.key, onChange: (next) => controller.editSettings({ [field.key]: next }) })))),
            h("div", { className: "ninfer-global-settings-actions" }, h(Button, { variant: "ghost", disabled: !dirty(entry), onClick: () => controller.discardSettings() }, t("撤销修改")), h(Button, { disabled: !dirty(entry), onClick: () => controller.saveSettings() }, state.busy?.type === "settings" ? t("保存中…") : t("保存设置"))))));
    }

    function Studio({ controller }) {
      const state = useStudio(controller);
      const [tab, setTab] = React.useState("parameters");
      const [importRequest, setImportRequest] = React.useState(null);
      const tabPanel = React.useRef(null), nextFocus = React.useRef(null);
      const noScanRoots = state.data?.settings?.modelRoots?.length === 0 && !state.data?.managedStorage?.weightRoots?.length;
      const tabs = [["parameters", t("部署参数")], ["test", t("试运行")], ["logs", t("运行日志")], ["sources", t("源码构建")], ["deployments", t("双机部署")], ["settings", t("设置")]];
      const model = visibleModels(state.data).find((item) => item.id === state.selectedId), entry = state.drafts[state.selectedId];
      const selectTab = (id) => {
        setTab(id);
        if (id === "deployments") void controller.refreshDeployments();
        if (id === "sources") void controller.refreshSources();
        if (id === "settings") void controller.refreshSettingsWorkspace();
      };
      const openImportEngineSetup = (draft) => {
        setImportRequest((request) => ({ ...request, savedDraft: draft, setupVisits: (request?.setupVisits || 0) + 1 }));
        controller.prepareEngineSetup(draft.engineType);
        nextFocus.current = "#localinfer-setup-title";
        selectTab("settings");
      };
      const resumeModelImport = () => {
        nextFocus.current = "#localinfer-import-title";
        selectTab("parameters");
        return controller.refresh(true);
      };
      React.useEffect(() => {
        const target = nextFocus.current;
        nextFocus.current = null;
        if (target) tabPanel.current?.querySelector(target)?.focus();
      }, [tab]);
      React.useEffect(() => {
        if (tab === "deployments") return controller.watchDeployments();
        if (tab === "sources") return controller.watchSources();
        if (tab === "settings") return controller.watchSettingsWorkspace();
      }, [controller, tab]);
      const activateTab = (event, index) => {
        let target = index;
        if (event.key === "ArrowRight") target = (index + 1) % tabs.length;
        else if (event.key === "ArrowLeft") target = (index + tabs.length - 1) % tabs.length;
        else if (event.key === "Home") target = 0;
        else if (event.key === "End") target = tabs.length - 1;
        else return;
        event.preventDefault(); selectTab(tabs[target][0]);
        event.currentTarget.parentElement.children[target]?.focus();
      };
      return h("main", { className: "ninfer-studio", lang: uiLocale(), "aria-label": t("LocalInfer 本地推理") }, h("div", { className: "ninfer-page" },
        h("header", { className: "ninfer-page-header" }, h("div", null, h("div", { className: "ninfer-brand" }, h(Icon, { size: 15 }), "LOCALINFER"), h("h1", null, t("本地推理 · LocalInfer")), h("p", null, t("管理推理后端、模型与源码构建。"))),
          h("div", { className: "ninfer-header-actions" }, tab === "deployments" ? h(Button, { icon: "refresh", disabled: state.deploymentsLoading, onClick: () => controller.refreshDeployments(true) }, state.deploymentsLoading ? t("刷新中…") : t("刷新部署")) : tab === "sources" ? h(Button, { icon: "refresh", disabled: state.sourceLoading || Boolean(state.busy), onClick: () => controller.refreshSources(true) }, state.sourceLoading ? t("读取中…") : t("刷新构建状态")) : h(Button, { icon: noScanRoots ? "settings" : "refresh", disabled: Boolean(state.busy) || (noScanRoots && tab === "settings"), onClick: () => noScanRoots ? selectTab("settings") : controller.scan() }, state.busy?.type === "scan" ? t("扫描中…") : noScanRoots ? t("设置扫描目录") : t("扫描模型库")))),
        state.error ? h("div", { className: "ninfer-notice ninfer-notice--error", role: "alert" }, h(ErrorMessage, { value: state.error }), h(Button, { variant: "ghost", onClick: () => controller.refresh(true) }, t("重试")), h(Button, { variant: "ghost", icon: "close", onClick: () => controller.dismiss(), "aria-label": t("关闭错误提示") })) : null,
        state.notice ? h("div", { className: "ninfer-notice", role: "status" }, h(Icon, { name: "check", size: 16 }), h("span", null, state.notice), h(Button, { variant: "ghost", icon: "close", onClick: () => controller.dismiss(), "aria-label": t("关闭提示") })) : null,
        h("section", { className: "ninfer-workspace" }, h("div", { className: "ninfer-tabs", role: "tablist", "aria-label": t("部署工作区") }, tabs.map(([id, title], index) => h("button", {
          type: "button", key: id, role: "tab", id: "ninfer-tab-" + id, "aria-selected": tab === id, "aria-controls": "ninfer-pane-" + id,
          tabIndex: tab === id ? 0 : -1, className: tab === id ? "is-active" : "", onClick: () => selectTab(id), onKeyDown: (event) => activateTab(event, index),
        }, title))), h("div", { className: "ninfer-tab-body", id: "ninfer-pane-" + tab, role: "tabpanel", "aria-labelledby": "ninfer-tab-" + tab, tabIndex: 0, ref: tabPanel },
          tab === "deployments" ? h(DeploymentsView, { controller, state }) : tab === "sources" ? h(SourceBuilds, { controller, state }) : tab === "settings" ? h("div", { className: "localinfer-settings", "aria-label": t("工作区设置") },
            h("h2", null, t("工作区设置")),
            state.data?.publishedApi ? h(PublishedApiSettings, { controller, state }) : null,
            h(DirectorySettings, { controller, state, openLibrary: () => { controller.selectCatalogCategory("library"); selectTab("parameters"); },
               openBinding: (entry) => { setImportRequest(entry); controller.selectCatalogCategory("library"); selectTab("parameters"); } }),
            h(EngineManagement, { controller, state }),
            h(EngineSetup, { controller, state, openSourceBuilds: () => selectTab("sources"),
               resumeModelImport: importRequest?.savedDraft ? resumeModelImport : undefined }), h(RecommendationsSettings, { controller, state }),
            h(WorkspaceSettings, { controller, state })) : h(React.Fragment, null,
            model && entry ? h(ModelWorkspace, { controller, state, model, entry }) : h(ResourceOverview, { controller, state }),
            h(PinnedModels, { controller, state }),
            state.data ? h(Hardware, { data: state.data, report: state.sourceHardware || state.data.hardwareProfile }) : null,
            h(Runtimes, { controller, state }), h(Nodes, { controller, state }),
            h(ModelPicker, { controller, state, importRequest, requestImport: setImportRequest, openSettings: () => selectTab("settings"), openImportEngineSetup }),
            model && entry ? (tab === "parameters" ? h(Parameters, { key: model.id, controller, state, model, entry }) :
              tab === "test" ? h(TestPanel, { key: model.id, controller, state, model }) : h(Logs, { key: model.id, controller, state, model })) : null))),
        state.assetManager ? h(AssetManager, { controller, manager: state.assetManager, busy: state.busy, data: state.data }) : null,
        h("footer", { className: "ninfer-page-footer" }, h("span", null, t("模型工作区 · 按节点计算")), h("span", null, state.loading ? t("连接中…") : state.error ? t("等待重新连接") : state.updatedAt ? t("状态自动更新 · ") + new Date(state.updatedAt).toLocaleTimeString(uiLocale(), { hour12: false }) : t("尚未连接")))));
    }

    function QuickAction({ controller, open, wide = true }) {
      const state = useStudio(controller);
      const model = visibleModels(state.data).find((item) => item.id === state.selectedId);
      const loaded = canStop(model), changed = dirty(state.drafts[model?.id]);
      const draft = state.drafts[model?.id]?.value, remote = (draft?.nodeId || "local") !== "local";
      const editor = launchAvailable(state.data, model, draft) ? state.launchEditors[model.id] : null;
      const scriptStaged = editor?.staged || editor?.input != null;
      const syncing = !loaded && editor?.pending && editor.pending !== "preview";
      const disabled = Boolean(state.busy || syncing) || !model || (!loaded && (endpointKeyNeedsReview(model, state.drafts[model.id]) || !engineReady(state.data, model, draft))) || (!remote && !endpointModel(draft) && !model.available && !changed) || (loaded && !isRunning(model));
      const label = isRunning(model) ? (endpointModel(draft) ? t("断开 ") : t("停止 ")) + (model.name || model.id) : (endpointModel(draft) ? t("连接 ") : t("加载 ")) + (model?.name || t("所选模型"));
      const quick = () => { if (!model) return open(); if (isRunning(model)) void controller.stopModel(model.id); else void controller.startModel(model.id); };
      return h("div", { className: "ninfer-quick" + (!wide ? " is-collapsed" : "") },
        wide ? h("div", { className: "ninfer-quick-caption" }, h("button", { type: "button", onClick: open, title: t("打开本地推理面板") }, h(Icon, { size: 13 }), h("span", null, model?.name || t("LocalInfer 本地推理"))), h("span", { className: "ninfer-dot ninfer-quick-status ninfer-quick-status--" + tone(model), title: statusLabel(model) })) : null,
        h("button", { type: "button", className: "ninfer-quick-button", onClick: quick, disabled, title: label, "aria-label": label }, h(Icon, { name: loaded ? "stop" : "play", size: 15 }), wide ? h("span", null, loaded ? isRunning(model) ? endpointModel(draft) ? t("断开服务") : t("停止模型") : statusLabel(model) : endpointModel(draft) ? t("连接服务") : scriptStaged ? t("按脚本加载") : changed ? t("保存并加载") : t("一键加载")) : null),
        wide && state.error ? h("button", { type: "button", className: "ninfer-quick-error", onClick: open }, t("查看服务状态与错误")) : null);
    }

    const inject = ["slots", "layout"];
    function apply(ctx) {
      const controller = createController();
      ctx.effect(() => {
        const link = document.createElement("link");
        link.rel = "stylesheet"; link.href = API + "/style.css";
        link.setAttribute("data-plugin-css", PANEL_ID + "/style.css");
        document.head.appendChild(link);
        const html = document.documentElement;
        const syncLanguage = () => { void controller.setLanguage(html?.lang || globalThis.navigator?.language || "zh"); };
        const observer = html && typeof globalThis.MutationObserver === "function" ? new globalThis.MutationObserver(syncLanguage) : null;
        observer?.observe(html, { attributes: true, attributeFilter: ["lang"] });
        globalThis.addEventListener?.("languagechange", syncLanguage);
        syncLanguage();
        controller.start();
        return () => {
          observer?.disconnect();
          globalThis.removeEventListener?.("languagechange", syncLanguage);
          controller.dispose();
          link.remove();
        };
      }, "dsh-localinfer: client lifecycle");
      ctx.slots.inject("main", () => {
        const main = ctx.slots.register({ name: "main", key: PANEL_ID }, () => h(Studio, { controller }));
        const legacy = ctx.slots.register({ name: "main", key: LEGACY_PANEL_ID }, () => h(Studio, { controller }));
        return () => { if (typeof legacy === "function") legacy(); if (typeof main === "function") main(); };
      });
      ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({ name: "sidebar.panellist", id: PANEL_ID, order: 20, label: "LocalInfer" }, Icon));
      ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({ name: "sidebar.footer.action", id: PANEL_ID, order: 20 }, (props) => h(QuickAction, { ...props, controller, open: () => ctx.layout.selectPanel(PANEL_ID) })));
    }

    return { apply, inject, PANEL_ID, LEGACY_PANEL_ID, API, BACKENDS, backendId, backendCatalog, backendRuntimes, modelSchema, engineReady, makeModelImportDraft, modelImportInput, endpointFingerprint, modelDiscoveryState, physicalPools, ResourceOverview, sourceBuildInput, SourceBuilds, ModelImport, RuntimeEditor, createController, ErrorMessage, messageText, deploymentCards, deploymentStatus, deploymentProgress, DeploymentsView, speculationMode, speculationState, speculationOptions, modelMatches, libraryEntries, runtimeChoice, runtimeBindingState, makeRuntimeDraft, runtimeInput, schemaFor, makeDraft, makeSettingsDraft, buildPatch, buildSettingsPatch, parseReasoning, numericSpec, memorySegments, nodeResources, makeNodeDraft, nodePatch, dirty, statusLabel, Studio, QuickAction };
  },
});
