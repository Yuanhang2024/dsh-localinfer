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
    const LOCAL_APPS_PATH = "/local-apps";
    const localAppNames = new Map([["lm-studio", "LM Studio"], ["unsloth", "Unsloth"]]);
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
    const modelDownloadPaths = job => job.status === "completed" ? stringIds(job.importPaths ?? [job.path]).filter(isLocalAbsolutePath) : [];
    const modelDownloadJobAction = (job) => modelDownloadActive(job) ? "pause" : ["paused", "error"].includes(job.status) ? "resume" : null;
    const modelDownloadError = (error) => ({ code: error.code, message: error.message, details: error.details });
    const validDownloadPlan = plan => typeof plan?.id === "string" && plan.id && Array.isArray(plan.files) &&
      plan.files.length === plan.filesTotal && Number.isSafeInteger(plan.bytesTotal) && plan.bytesTotal >= 0 &&
      plan.files.every(file => typeof file?.path === "string" && Number.isSafeInteger(file.size) && file.size >= 0);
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
    const deploymentKey = (model) => model?.deploymentId || (model?.nodeId?.startsWith("deployment-") ? model.nodeId.slice("deployment-".length) : "");
    const rpcPeers = (model) => stringIds([...stringIds(model?.rpcNodeIds), ...(typeof model?.options?.rpc === "string"
      ? model.options.rpc.split(",").map((item) => item.trim()) : [])]);
    const distributedProfile = (model) => Boolean(deploymentKey(model) || rpcPeers(model).length || stringIds(model?.nodeIds).length > 1);
    const visibleModels = (data) => (data?.models || []).filter((model) => !distributedProfile(model) && backendVisible(data, backendId(model)));
    function singleNodeLibrary(data) {
      const library = data?.library;
      if (!library?.entries?.length) return library;
      const excluded = new Set([...(data.models || []), ...(data.archivedModels || [])].filter(distributedProfile).map((model) => model.id));
      const entries = library.entries.filter((entry) => {
        const ids = [...stringIds(entry.profileIds), ...stringIds(entry.archivedProfileIds)];
        return !distributedProfile(entry) && (!ids.length || !ids.every((id) => excluded.has(id)));
      });
      if (entries.length === library.entries.length) return library;
      const paths = new Set(entries.flatMap((entry) => [entry.path, ...(entry.files || []).map((file) => file.path || file)]));
      const files = (library.files || []).filter((file) => paths.has(file.path));
      return { ...library, entries, files, totals: { ...library.totals, files: files.length } };
    }

    // A successful scan can replace the library before the next status poll;
    // configure can advance the revision before that poll. Do not put a cached
    // detail in front of either change, even briefly.
    function catalogSection(state, field, brief = false) {
      const section = state.data?.[field], cached = state.catalogDetails?.[field];
      if (!cached || !section?.lazy && section !== cached.value) return section;
      return brief || cached.revision !== state.data.revision ? cached.summary : section;
    }

    // Download warnings are intentionally not part of the recipe token.
    function studioWarning(studio, summary) {
      if (!studio || studio.warning === summary.warning) return studio;
      const { warning, ...updated } = studio;
      if (summary.warning) updated.warning = summary.warning;
      return updated;
    }

    // Expand each match set once. Dense matches share the same key array;
    // never infer a match from a shortcut, or drop an invalid index silently.
    function unpackRecipeStudio(studio, summary) {
      const invalid = () => { throw new Error(t("服务返回的数据格式无效。")); };
      if (studio?.lazy || studio?.revision !== summary.revision || studio?.enabled !== summary.enabled ||
          !Array.isArray(studio?.matchSets) || !Array.isArray(studio.sources) ||
          ["models", "weights", "recipes", "installed"].some(key => !Array.isArray(studio[key]) || studio[key].length !== summary.counts?.[key])) invalid();
      const { matchSets, weights, ...snapshot } = studio;
      const matches = matchSets.map(indices => {
        if (!Array.isArray(indices)) invalid();
        return indices.map(index => {
          const key = Number.isSafeInteger(index) && studio.recipes[index]?.key;
          if (!key || typeof key !== "string") invalid();
          return key;
        });
      });
      return { ...snapshot, weights: weights.map(({matchSet, ...weight}) => {
        if (!Number.isSafeInteger(matchSet) || !matches[matchSet]) invalid();
        return { ...weight, recipeKeys: matches[matchSet] };
      }) };
    }
    const endpointModel = (model) => model?.connectMode === "endpoint";
    const sshManagedModel = (model) => model?.remoteManaged === true || model?.route?.mode === "ssh-tunnel";
    function locationLabel(data, id) {
      const node = data?.nodes?.find((item) => item.id === id);
      const name = id === "local" ? t(node?.name || "本机") : node?.name || id;
      const address = node?.kind === "ssh" ? node.host : node?.baseURL;
      return address && address !== name ? `${name} · ${address}` : name;
    }
    const localModelAssets = (model) => Boolean(model && !sshManagedModel(model) && !endpointModel(model) && (model.nodeId || "local") === "local");
    // Scan/import can leave an intact local model outside the active plan.
    // Its inclusion flag is not a filesystem or engine health observation.
    const localActivation = (model, draft = model) => Boolean(model?.enabled === false && !canStop(model) &&
      localModelAssets(model) && localModelAssets(draft) && !distributedProfile(model) && !distributedProfile(draft));
    const remoteInventorySupported = (node) => node?.kind === "ssh" && node.capabilities?.remoteInventory === true;
    const nodeFamily = (node) => node.addressFamily || (node.id ? /^\d+\.\d+\.\d+\.\d+$/.test(node.host || "") ? "ipv4" : "ipv6" : "auto");
    const remoteInventoryScope = (node) => stable([node.host, node.port, node.user, node.identityFile, node.agentPath, node.nodePath, node.remoteRoot, nodeFamily(node)]);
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
    const topologyRows = (value) => Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : [];
    const topologyKey = (item) => typeof item === "string" ? item.trim() : item?.nodeId || item?.id || item?.hostname || item?.host || "";
    const switchNode = (item) => [item.kind, item.type, item.role].includes("switch");
    function deploymentGraph(model, topology = {}, registered = []) {
      const scope = model.topology || {}, machines = new Map(), switches = new Map(), index = new Map();
      function addNode(input, isSwitch = false) {
        const key = topologyKey(input);
        if (!key || typeof key !== "string") return;
        const nodes = isSwitch || switchNode(input) ? switches : machines;
        const previous = nodes.get(key);
        const node = { ...previous, ...input, id: key, hostname: input.hostname || input.hardware?.hostname || previous?.hostname };
        nodes.set(key, node);
        for (const alias of stringIds([node.hostname, node.host, node.name, node.rpcEndpoint, ...stringIds(node.aliases)])) {
          if (index.has(alias) && index.get(alias) !== key) index.set(alias, null);
          else index.set(alias, key);
        }
      }
      const globalNodes = topologyRows(topology.nodes);
      for (const node of topologyRows(registered)) if (node.kind !== "endpoint" || node.rpcEndpoint) addNode(node);
      for (const node of [...globalNodes, ...topologyRows(scope.nodes)]) addNode(node);
      for (const node of [...topologyRows(topology.switches), ...topologyRows(scope.switches)]) addNode(node, true);
      const resolve = (value) => {
        const key = topologyKey(value);
        return machines.has(key) || switches.has(key) ? key : index.get(key) || key;
      };
      const ranks = topologyRows(model.pair?.ranks ?? model.ranks);
      const scopedIds = topologyRows(scope.nodes).filter((node) => !switchNode(node)).map(topologyKey);
      const declared = [model.nodeIds, model.rankPhysicalHosts, scopedIds, model.profile?.nodeIds, model.placement].find((ids) => stringIds(ids).length);
      const placement = typeof model.placement === "string" ? model.placement.split(/\s*\+\s*/).map((part) => part.split(/[（(]/)[0].trim()) : [];
      const physical = globalNodes.filter((node) => !switchNode(node));
      const rankNodes = stringIds(ranks.map((rank) => rank.nodeId || rank.host));
      const participants = declared || (rankNodes.length ? rankNodes : placement.length > 1 ? placement : []);
      const ids = stringIds(participants.map(resolve)).filter((id) => !switches.has(id));
      const nodes = ids.map((id, i) => {
        const node = machines.get(id) || { id };
        const assigned = ranks.filter((item) => {
          const bound = model.nodeIds?.[item.rank];
          return resolve(item.nodeId || bound || item.host) === id;
        });
        return { ...node, label: node.displayName || node.hostname || node.name || id, ranks: assigned };
      });
      const links = [], included = new Set(ids), usedSwitches = new Set();
      const paths = [...topologyRows(scope.links ?? topology.links), ...topologyRows(scope.managementLinks ?? topology.managementLinks)];
      for (const link of paths) {
        if (link.modelIds?.length && !stringIds(link.modelIds).includes(model.id)) continue;
        let from = resolve(link.from || link.source), to = resolve(link.to || link.target);
        if (!from && !to && nodes.length === 2 && !switches.size && (scope.links || physical.length === 2 && physical.every((node) => included.has(node.id)))) [from, to] = ids;
        if (!from || !to || from === to) continue;
        const via = link.via ?? link.switchId;
        const route = [from, ...(Array.isArray(via) ? via : via ? [via] : []).map(resolve), to];
        if (route.some((id) => !included.has(id) && !switches.has(id))) continue;
        for (let i = 0; i < route.length - 1; i++) links.push({ ...link, from: route[i], to: route[i + 1] });
      }
      if (model.profileOnly && rpcPeers(model.profile).length) {
        for (const to of ids.slice(1)) links.push({ from: ids[0], to, medium: "rpc", transport: "llama.cpp RPC" });
      }
      // Remove switch branches that do not lead to another participating node.
      for (let pass = 0; pass < switches.size; pass++) {
        const adjacent = new Map();
        for (const { from, to } of links) {
          for (const [a, b] of [[from, to], [to, from]]) if (switches.has(a)) {
            if (!adjacent.has(a)) adjacent.set(a, new Set());
            adjacent.get(a).add(b);
          }
        }
        const unused = new Set([...adjacent].filter(([, peers]) => peers.size < 2).map(([id]) => id));
        if (!unused.size) break;
        for (let i = links.length - 1; i >= 0; i--) if (unused.has(links[i].from) || unused.has(links[i].to)) links.splice(i, 1);
      }
      const reachable = new Set(ids);
      for (let pass = 0; pass < switches.size; pass++) {
        const size = reachable.size;
        for (const { from, to } of links) {
          if (reachable.has(from)) reachable.add(to);
          if (reachable.has(to)) reachable.add(from);
        }
        if (size === reachable.size) break;
      }
      const pathsInUse = links.filter((link) => reachable.has(link.from) && reachable.has(link.to));
      for (const { from, to } of pathsInUse) for (const id of [from, to]) if (switches.has(id)) usedSwitches.add(id);
      return { nodes, switches: [...usedSwitches].map((id) => switches.get(id)), links: pathsInUse };
    }

    function deploymentGroups(state) {
      const snapshot = state.deployments, profiles = (state.data?.models || []).filter(distributedProfile);
      const plan = snapshot?.configured === false ? [] : deploymentCards(snapshot);
      const claimed = new Set(plan.flatMap((row) => [row.id, row.profileId]).filter(Boolean));
      const cards = plan.map((row) => ({ ...row, profile: profiles.find((profile) => row.profileId ? profile.id === row.profileId : deploymentKey(profile) === row.id) }));
      for (const profile of profiles) {
        if (claimed.has(profile.id) || deploymentKey(profile) && snapshot?.configured !== false) continue;
        const nodeIds = profile.nodeIds?.length ? profile.nodeIds : [profile.nodeId || "local", ...rpcPeers(profile)];
        cards.push({ id: profile.id, name: profile.name, profile, nodeIds, profileOnly: true,
          status: profile.status, engine: profile.backendName || backendInfo(state.data, backendId(profile)).name });
      }
      const pins = new Set(stringIds(state.data?.settings?.pinnedModelIds));
      const groups = new Map();
      for (const card of cards) {
        const graph = deploymentGraph(card, snapshot?.topology, state.data?.nodes);
        card.graph = graph;
        card.pinned = card.pinned ?? pins.has(card.profile?.id || card.id);
        const key = stable(graph.nodes.map((node) => node.id).sort());
        if (!groups.has(key)) groups.set(key, { key, nodes: graph.nodes, models: [] });
        groups.get(key).models.push(card);
      }
      for (const group of groups.values()) group.models.sort((a, b) => Number(b.pinned) - Number(a.pinned));
      return [...groups.values()].sort((a, b) => Number(b.models[0].pinned) - Number(a.models[0].pinned));
    }
    const deploymentDate = (value) => { const date = value ? new Date(value) : null; return date && Number.isFinite(date.getTime()) ? date.toLocaleString(uiLocale(), { hour12: false }) : t("时间未报告"); };
    const deploymentCleanupRequired = (model) => model?.status === "orphaned" || model?.stage === "cleanup_required" || model?.cleanupRequired === true;
    const deploymentOperating = (model) => ["starting", "stopping"].includes(model?.launchJob?.status);
    const deploymentLive = (model) => Boolean(!deploymentCleanupRequired(model) && !deploymentOperating(model) &&
      (!model?.pair || model.pair.status === "running") && model?.live &&
      ["running", "serving", "healthy"].includes(model.live.status) && model.live.endpointHealthy === true && model.live.checkedAt);
    const authorityLabels = translatedLabels({ "production-bound": "已绑定生产路线", "benchmark-candidate": "基准候选 · 待生产绑定", "installed-candidate": "已安装候选 · 待模型验收", legacy: "历史路线" });
    function deploymentStatus(model) {
      const online = deploymentLive(model), liveStatus = model?.live?.status;
      const pair = model?.pair?.status;
      let status = text(model?.status || "unknown").toLowerCase();
      if (model?.live) status = online ? "running" : ["running", "serving", "healthy"].includes(liveStatus) ? "unknown" : liveStatus || "unknown";
      if (deploymentCleanupRequired(model)) status = "orphaned";
      if (pair === "partial" || pair === "unknown") status = pair;
      if (pair === "running" && !online) status = "ranks-running";
      if (pair === "stopped" && model.status === "stopped") status = "stopped";
      if (deploymentOperating(model)) status = model.launchJob.status;
      const labels = {
        unknown: t("状态未知"), blocked: t("部署受阻"), planned: t("待部署"), pending: t("待处理"), queued: t("排队中"), downloading: t("下载中"), paused: t("下载已暂停"),
        verifying: t("校验中"), syncing: t("同步中"), preparing: t("准备中"), provisioning: t("校验与同步中"), provisioned: t("已同步 · 待启动"), building: t("构建中"), downloaded: t("已下载 · 待验收"), ready: t("可启动 · 待验收"), starting: t("启动中"), loading: t("加载中"), running: t("运行中"), serving: t("服务中"),
        orphaned: t("遗留资源 · 需要清理"), partial: t("部分部署资源仍在运行"), "ranks-running": t("各 Rank 运行中 · 端点待核验"),
        stopping: t("停止中"), stopped: t("已停止"), offline: t("当前未运行"), disabled: t("当前停用"), testing: t("验收中"), failed: t("部署失败"), error: t("部署出错"), unavailable: t("不可用"),
      };
      const label = model?.pair ? online ? t("当前运行 · 端点已核验") : labels[status] || labels.unknown
        : model?.live ? online ? t("当前运行 · 端点已核验") : status === "stopped" ? t("当前未运行") : /^(ready|downloaded|provisioned)$/.test(status) ? t("运行状态待核验") : labels[status] || t("运行状态待核验")
        : labels[status] || t("未识别状态 · ") + status;
      return { label, tone: /^(running|serving)$/.test(status) ? "success" : /^(downloading|verifying|syncing|preparing|provisioning|building|starting|loading|stopping|testing|queued)$/.test(status) ? "busy" : /^(failed|error)$/.test(status) ? "error" : ["blocked", "orphaned", "partial", "ranks-running"].includes(status) ? "warning" : "neutral" };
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
    const hasDeploymentLaunchEditor = (model) => model?.launchEditor === true && !model.placeholder;
    const deploymentRunning = (model) => model?.live ? deploymentLive(model) : /^(running|serving|loaded)$/i.test(model?.status || "");

    function deploymentLaunchStartAllowed(model) {
      const working = /^(queued|downloading|verifying|syncing|preparing|provisioning|building|starting|loading|stopping|testing)$/i.test(model.status || "");
      if (working || deploymentOperating(model) || deploymentCleanupRequired(model) || model.profile?.enabled === false) return false;
      if (model.pair) {
        if (model.pair.status === "stopped") return deploymentAllowed(model, "start");
        return model.pair.status === "running" && !model.launchRequiresStop && model.launchEditorEditable === true;
      }
      if (model.launchRequiresStop && deploymentRunning(model)) return false;
      // Recipe jobs have their own lifecycle and can restart an endpoint whose old controller cannot start it.
      return model.launchEditorEditable === true || deploymentAllowed({ ...model, actions: ["start"] }, "start");
    }
    const hasFixedDeploymentLaunch = (model, editor) => (model.launchEditorEditable ?? editor?.config?.editable) === false;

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
      if (sort === "size") return rows.sort((a, b) => (b.totalBytes || 0) - (a.totalBytes || 0));
      const collator = new Intl.Collator(uiLocale(), { numeric: true });
      return rows.sort((a, b) => collator.compare(text(a.name || filename(a.path)), text(b.name || filename(b.path))));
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

    // Editor coverage is a union, never a short list. A model-specific table
    // can be filtered to the CLI version that originally registered it. Keep
    // the backend definitions too, including when the user changes runtime.
    function modelSchema(data, model, type = backendId(model), draft = model) {
      const backend = backendInfo(data,type);
      const catalog = data?.schemas?.[type] ?? backend.parameters ?? (["ninfer","llamacpp"].includes(type) ? data?.schema : null) ?? [];
      const same = type === backendId(model);
      const bound = same && Array.isArray(model?.schema) ? model.schema : [];
      const ssh = sshManagedModel(model);
      const local = !ssh && !endpointModel(draft) && (draft?.nodeId || "local") === "local";
      const unchanged = same && (model?.engineRuntimeId || "")===(draft?.engineRuntimeId || "") && (model?.enginePath || "")===(draft?.enginePath || "");
      const runtimeId=draft?.engineRuntimeId || (unchanged && model?.resolvedRuntime?.id) || (!draft?.enginePath && backend.defaultRuntimeId);
      const runtime=local && runtimeId ? backendRuntimes(data,type).find(row=>row.id===runtimeId) : null;
      const known = runtime?.flags?.length ? new Set(runtime.flags) : unchanged && bound.length ? new Set(bound.map(row=>row.key)) : null;
      const fields = new Map();
      for (const rows of [catalog,backend.parameters,bound]) for (const row of Array.isArray(rows) ? rows : []) {
        if (!row?.key) continue;
        const previous=fields.get(row.key);
        if (!previous || rows===bound && unchanged) fields.set(row.key,previous ? {...previous,...row} : row);
      }
      for (const field of runtime?.parameterExtras || []) if (field?.key && !fields.has(field.key)) {
        // Inferred CLI metadata must not reinterpret a previously saved
        // literal ("0020"), boolean or number on an unrelated edit.
        const existing = same ? model?.options?.[field.key] : undefined;
        const preserve = same && ["number","string","boolean"].includes(typeof existing);
        fields.set(field.key,{...field,extension:true,...(preserve && typeof existing!==field.type && !field.flexible
          ? {type:typeof existing,choices:undefined} : {})});
      }
      if (ggufBackend(type) && local) {
        // These aliases are the same CLI knob. Each spelling remains searchable
        // and editable, but editing either never emits two conflicting flags.
        for (const [primary,alternate] of [["n-gpu-layers","gpu-layers"],["n-predict","predict"],["temp","temperature"]]) {
          if (!fields.has(primary) || !fields.has(alternate)) continue;
          const native=known?.has(alternate) && !known.has(primary) && primary!=="n-gpu-layers" ? alternate : primary;
          const storageKey = owns(model?.options,primary) ? primary : owns(model?.options,alternate) ? alternate : native;
          for (const key of [primary,alternate]) fields.set(key,{...fields.get(key),storageKey,aliases:[primary,alternate],aliasPrimary:primary});
        }
      }
      // Remember the original type of registered, unlisted scalar options.
      // HTML input events supply strings, even for numbers and booleans.
      if (same) for (const [key,value] of Object.entries(model?.options || {})) {
        if (!fields.has(key) && ["boolean","number","string"].includes(typeof value)) {
          fields.set(key,{key,label:key,type:typeof value,group:"其他参数",description:"当前配置中的扩展参数。清空后使用引擎默认值。"});
        }
      }
      // A remote allowlist is the actual editor contract. Do not copy local
      // runtime flags into a registered SSH profile or lose remote-only keys.
      if (ssh && Array.isArray(model.remoteTuningKeys)) return stringIds(model.remoteTuningKeys).map(key=>
        fields.get(key) || {key,label:key,group:"远端参数",type:"string",flexible:true,extension:true});
      if (!known || !local) return [...fields.values()];
      return [...fields.values()].map(field=>known.has(field.key) || field.key==="n-gpu-layers" && known.has("gpu-layers") ? field : {...field,unreported:true});
    }

    function schemaFor(schema, options) {
      const result = [];
      const seen = new Set();
      for (const field of Array.isArray(schema) ? schema : []) {
        if (!field || typeof field.key !== "string" || !field.key || seen.has(field.key)) continue;
        seen.add(field.key);
        const entry = { ...field, type: field.type==="integer" ? "number" : ["boolean", "number", "string"].includes(field.type) ? field.type : "string", group: field.group || "引擎参数" };
        if (entry.extension && owns(options,field.key) && ["boolean","number"].includes(typeof options[field.key])) {
          entry.type=typeof options[field.key];
        }
        if (typeof field.label === "string") entry.label = t(field.label);
        if (!entry.label || entry.label===field.key || entry.label.startsWith("--"+field.key)) entry.label=(owns(parameterTitles,field.key) && parameterTitles[field.key]) || entry.label || field.key;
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

    const MAX_LANES = 64, MAX_LANE_TOKENS = 10485760;
    const positiveInteger = (raw) => {
      const value = Number(raw);
      return /^\d+$/.test(text(raw)) && Number.isSafeInteger(value) && value > 0 ? value : null;
    };

    function laneContextsInput(lanes, { count, maxTokens = MAX_LANE_TOKENS, poolTokens } = {}) {
      if (!Array.isArray(lanes) || lanes.length > MAX_LANES) throw new Error(t("通道数须为 0–{}。", MAX_LANES));
      if (lanes.length && count && lanes.length !== count) throw new Error(t("为配方的 {} 个通道分别设置上下文上限，或恢复默认。", count));
      const values = lanes.map((raw, index) => {
        const value = positiveInteger(raw);
        if (value === null) throw new Error(t("通道 {} 的上下文上限须为正整数。", index + 1));
        if (value > maxTokens) throw new Error(t("通道 {} 的上下文上限不能超过 {} tokens。", index + 1, maxTokens));
        return value;
      });
      if (poolTokens && values.reduce((sum, value) => sum + value, 0) > poolTokens) throw new Error(t("通道上限之和不能超过共享 KV 池的 {} tokens。", poolTokens));
      return values;
    }

    function modelLanePatch(draft) {
      return owns(draft, "laneContexts") ? { laneContexts: laneContextsInput(draft.laneContexts) } : {};
    }

    function laneContextsChanged(entry) {
      return stable(entry?.value.laneContexts || []) !== stable(entry?.base.laneContexts || []);
    }

    function deploymentLanePolicy(values, config, model) {
      const get = (keys, fallback) => {
        for (const key of keys) {
          const field = config.fields.find((field) => field.key === key);
          const chosen = owns(values, key) ? values[key] : undefined;
          const value = chosen === "auto" && launchAutoField(field) ? field.default : chosen ?? field?.default;
          const limit = positiveInteger(value);
          if (limit) return limit;
        }
        return positiveInteger(fallback) || undefined;
      };
      const count = get(["PARALLEL", "parallel", "max-concurrency"], model.parallel);
      const maxTokens = get(["CONTEXT", "context", "contextWindow", "ctx-size", "max-context"], model.contextWindow);
      const poolTokens = get(["POOL_TOKENS", "poolTokens", "pool-tokens"], model.poolTokens);
      return { count, maxTokens: maxTokens ? Math.min(maxTokens, MAX_LANE_TOKENS) : undefined, poolTokens };
    }

    const launchFieldTypes = new Set(["boolean", "integer", "number", "select", "string"]);
    const launchNumberField = (field) => field.type === "integer" || field.type === "number";
    const launchAutoField = (field) => field?.allowAuto === true && launchNumberField(field);
    const argvFlag = /^--?[^\d\s=-][^\s=]*$/;

    function launchArgRows(args) {
      const rows = [];
      let options = true;
      for (let index = 0; index < args.length; index++) {
        const name = args[index], next = args[index + 1], equals = name.indexOf("=");
        if (options && equals > 0 && argvFlag.test(name.slice(0, equals))) {
          rows.push({ name: name.slice(0, equals), value: name.slice(equals + 1), mode: "joined" });
        } else if (options && argvFlag.test(name) && next !== undefined && next !== "--" && !argvFlag.test(next.split("=", 1)[0])) {
          rows.push({ name, value: next, mode: "pair" });
          index++;
        } else {
          rows.push({ name, value: "", mode: "single" });
          if (name === "--") options = false;
        }
      }
      return rows;
    }

    function launchExtraArgs(rows) {
      return rows.flatMap(({ name, value, mode }, index) => {
        if (mode === "" || name.includes("\0") || value.includes("\0") || (mode !== "single" && !name)) {
          throw new Error(t("附加参数第 {} 行需要有效的参数名和传递方式。", index + 1));
        }
        if (mode === "joined") return [name + "=" + value];
        return mode === "pair" ? [name, value] : [name];
      });
    }

    function deploymentLaunchOptions(result, id) {
      const { fields, values, extraArgs, laneContexts, revision, editable } = result;
      const validField = (field) => typeof field?.key === "string" && field.key && typeof field.label === "string" &&
        typeof field.group === "string" && launchFieldTypes.has(field.type) &&
        (field.type !== "select" || Array.isArray(field.choices) && field.choices.every((choice) => typeof choice === "string"));
      if (result.id !== id || typeof revision !== "string" || !revision || typeof editable !== "boolean" ||
          !Array.isArray(fields) || !fields.every(validField) || new Set(fields.map((field) => field.key)).size !== fields.length ||
          !values || typeof values !== "object" || Array.isArray(values) ||
          !Array.isArray(extraArgs) || extraArgs.some((arg) => typeof arg !== "string") ||
          !Array.isArray(laneContexts) || laneContexts.some((limit) => typeof limit !== "number" || positiveInteger(limit) === null)) {
        throw new Error(t("服务未返回有效的部署启动配置。"));
      }
      const defaults = deploymentLaunchDefaults(fields, result.defaults);
      return { config: { ...result, defaults }, draft: { values: { ...values }, args: launchArgRows(extraArgs), laneContexts: [...laneContexts] } };
    }

    // A variant is a copy-on-write fork. Card capacity, manual start and the
    // original draft must never consume the fork, even after changing tabs.
    const launchEditing = editor => editor.variant?.draft ? { ...editor, draft: editor.variant.draft } : editor;
    const variantBinding = model => stable([model.backendId, model.repo, model.revision, model.nodeIds, model.rankCount,
      model.downloadRoot, model.remoteRoot, model.launchEditorEditable]);
    const variantNameValid = name => typeof name === "string" && name.trim() === name && name.length > 0 && name.length <= 80 &&
      !/[\x00-\x1f\x7f]/.test(name) && !deploymentSecret(name);

    // JSON is a small, typed patch, never a serialized launch request. Even
    // editable free-form fields and recipe-provided enum strings are untrusted.
    function tuningScope(model, config) {
      const { backendId, id } = model;
      if (!["tensorfold", "vllm"].includes(backendId) || !config.editable || config.id !== id ||
          !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(id) || !/^(?:[a-f0-9]{64}|[a-z]{0,8}[-_.]?\d{1,16})$/i.test(config.revision)) return null;
      const rules = { CONTEXT: "count", PARALLEL: "count", POOL_TOKENS: "count", MAX_TOKENS: "count" };
      if (backendId === "tensorfold") Object.assign(rules, {
        THINKING: "boolean", VISION: "boolean", KV_SPLIT: "boolean", SESSIONS: "boolean",
        REASONING_EFFORT: ["auto", "default", "none", "minimal", "low", "medium", "high", "xhigh", "max"],
        IMAGES_MODE: ["auto", "native", "none", "disabled"],
      });
      const fields = new Map();
      for (const field of config.fields) {
        if (field.readonly || field.readOnly || !owns(rules, field.key)) continue;
        const rule = rules[field.key];
        if (rule === "count" ? launchNumberField(field) : field.type === (Array.isArray(rule) ? "select" : rule)) fields.set(field.key, field);
      }
      if (!fields.size) return null;
      const envelope = { schema: "localinfer.deployment-tuning/v1", backendId, deploymentId: id, revision: config.revision };
      function valid(key, value) {
        const field = fields.get(key), rule = rules[key];
        if (!field) return false;
        if (value === "auto" && key === "CONTEXT") return launchAutoField(field);
        if (rule === "count") {
          if (!Number.isSafeInteger(value) || value <= 0 || value < field.min || value > field.max ||
              field.step && Math.abs(value / field.step - Math.round(value / field.step)) > 1e-9) return false;
        } else if (Array.isArray(rule) ? !rule.includes(value) : typeof value !== "boolean") return false;
        try { return Object.is(launchFieldValue(field, value), value); } catch { return false; }
      }
      const encode = input => {
        if (!input) return "";
        const values = Object.fromEntries([...fields.keys()].filter(key => valid(key, input.values[key])).map(key => [key, input.values[key]]));
        return Object.keys(values).length ? pretty({ ...envelope, values, laneContexts: input.laneContexts }) : "";
      };
      const decode = (json, draft) => {
        const invalid = t("参数 JSON 无效，或包含不支持、只读或超出范围的字段。");
        let data;
        try { if (json.length <= 16384) data = JSON.parse(json); } catch { /* Do not echo pasted data in errors. */ }
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(invalid);
        if (Object.keys(envelope).some(key => data[key] !== envelope[key])) throw new Error(t("请使用同一后端、部署和启动配置版本导出的参数 JSON。"));
        const { values, laneContexts } = data;
        if (Object.keys(data).some(key => !owns(envelope, key) && key !== "values" && key !== "laneContexts") ||
            !values || typeof values !== "object" || Array.isArray(values) || !Object.keys(values).length ||
            Object.entries(values).some(([key, value]) => !valid(key, value)) ||
            !Array.isArray(laneContexts) || laneContexts.some(value => !Number.isSafeInteger(value) || value <= 0)) throw new Error(invalid);
        const next = { ...draft, values: { ...draft.values, ...values }, laneContexts };
        const review = calculateLaunchReview({ draft: next, config }, model);
        if (!review.input) throw new Error(review.error || invalid);
        const { CONTEXT, POOL_TOKENS, MAX_TOKENS } = review.input.values;
        if (Number.isSafeInteger(CONTEXT) && (POOL_TOKENS < CONTEXT || MAX_TOKENS > CONTEXT)) throw new Error(t("共享 KV 池须覆盖上下文窗口，输出上限不能超过上下文窗口。"));
        return { draft: next, values, laneContexts };
      };
      const fromRecipe = (values, draft) => decode(JSON.stringify({ ...envelope, values, laneContexts: [] }), draft);
      return { fields, encode, decode, fromRecipe };
    }

    function launchFieldValue(field, value) {
      const label = t(field.label || field.key);
      if (value === "auto" && launchAutoField(field)) return value;
      const empty = value == null || value === "" && field.type !== "select";
      if (field.required && empty) throw new Error(t("请填写 {}。", label));
      if (empty) return value;
      if (field.type === "select" && !field.choices.includes(value)) throw new Error(t("{} 请从可用选项中选择。", label));
      if (field.type === "integer" && !Number.isSafeInteger(Number(value))) throw new Error(t("{} 须为整数。", label));
      if (launchNumberField(field)) {
        if ((field.zeroOk === true || field.default === 0) && Number(value) === 0) return 0;
        return optionValue({ ...field, type: "number", label }, value);
      }
      return field.type === "boolean" ? optionValue({ ...field, label }, value) : text(value);
    }

    function deploymentLaunchDefaults(fields, defaults) {
      if (!defaults || typeof defaults !== "object" || Array.isArray(defaults)) return null;
      const entries = [];
      for (const field of fields) {
        if (field.readonly || field.readOnly) continue;
        if (!owns(defaults, field.key)) {
          if (field.required) return null;
          continue;
        }
        const value = defaults[field.key];
        try {
          if (!Object.is(value, launchFieldValue(field, value))) return null;
        } catch {
          return null;
        }
        entries.push([field.key, value]);
      }
      return Object.fromEntries(entries);
    }

    function deploymentLaunchDefaultDraft(draft, { fields, defaults }) {
      const values = { ...draft.values };
      for (const field of fields) {
        const { key } = field;
        if (field.readonly || field.readOnly) continue;
        if (owns(defaults, key)) Object.defineProperty(values, key, { value: defaults[key], enumerable: true, writable: true, configurable: true });
        else delete values[key];
      }
      if (!draft.args.length && !draft.laneContexts.length && stable(values) === stable(draft.values)) return draft;
      return { ...draft, values, args: [], laneContexts: [] };
    }

    function deploymentLaunchPreview(result, id, key, requireFingerprint) {
      const { command, ranks, warnings, fingerprint, revision } = result;
      if (result.id !== id || typeof command !== "string" || !command.trim() || typeof revision !== "string" ||
          requireFingerprint && (typeof fingerprint !== "string" || !fingerprint) ||
          !Array.isArray(ranks) || ranks.some((rank) => typeof rank?.name !== "string" || typeof rank.command !== "string") ||
          !Array.isArray(warnings) || warnings.some((warning) => typeof warning !== "string")) {
        throw new Error(t("服务未返回完整的部署命令预览。"));
      }
      return { command, ranks, warnings, fingerprint, key };
    }

    const launchReviews = new WeakMap();
    function deploymentLaunchReview(editor, model) {
      // Changes to the surrounding card, hardware or task timer do not change
      // the editor's immutable draft. Reuse the result across sibling controls.
      const stamp = [model?.id, model?.contextWindow, model?.parallel, model?.poolTokens, uiLanguage].join("|");
      const cached = launchReviews.get(editor);
      if (cached?.stamp === stamp) return cached.value;
      const value = calculateLaunchReview(editor, model);
      launchReviews.set(editor, { stamp, value });
      return value;
    }
    function calculateLaunchReview(editor, model) {
      const { config, draft } = editor;
      const saved = { values: config.values, extraArgs: config.extraArgs, laneContexts: config.laneContexts, revision: config.revision };
      const savedKey = stable(saved);
      try {
        const values = { ...draft.values };
        for (const field of config.fields) {
          const value = field.readonly || field.readOnly ? (owns(config.values, field.key) ? config.values[field.key] : undefined)
            : launchFieldValue(field, owns(values, field.key) ? values[field.key] : undefined);
          if (value === undefined) delete values[field.key];
          else Object.defineProperty(values, field.key, { value, enumerable: true, writable: true, configurable: true });
        }
        const lanePolicy = deploymentLanePolicy(values, config, model);
        const input = { values, extraArgs: launchExtraArgs(draft.args), laneContexts: laneContextsInput(draft.laneContexts, lanePolicy), revision: config.revision };
        const key = stable(input);
        return { input, key, dirty: key !== savedKey, current: !editor.stale && editor.preview?.key === key };
      } catch (error) {
        return { dirty: stable(draft) !== stable({ values: config.values, args: launchArgRows(config.extraArgs), laneContexts: config.laneContexts }),
          current: false, error: error.message };
      }
    }

    // Binding is a launch constraint, never a translation of the last GPU
    // sample or an alias for CLI options. In particular, index 0 is not an ID.
    const cudaDeviceId = /^GPU-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
    const cudaEngines = new Set(["ninfer", "llamacpp", "avalon", "basalt", "sglang", "vllm", "tensorfold"]);
    const deviceMaskKeys = env => Object.keys(env || {}).filter(key => /^(?:CUDA|GGML_CUDA|NVIDIA|HIP|ROCR|GGML_VK)_VISIBLE_DEVICES$/i.test(key));
    const localDeviceTarget = row => localModelAssets(row) && !row.remoteBinding && !deploymentKey(row) && !row.external;
    const boundDeviceIds = binding => Array.isArray(binding?.uuids) ? binding.uuids.map(text) : [];
    const tpOption = type => type === "sglang" ? "tp-size" : type === "vllm" ? "tensor-parallel-size" : null;
    function devicePolicy(draft, data, model) {
      const type = draft.engineType, options = draft.options || {}, backend = backendInfo(data, type);
      const same = model && backendId(model) === type && text(model.engineRuntimeId) === text(draft.engineRuntimeId) && text(model.enginePath) === text(draft.enginePath);
      const id = draft.engineRuntimeId || (same && model.resolvedRuntime?.id) || (!draft.enginePath && backend.defaultRuntimeId);
      const runtime = (id && backendRuntimes(data, type).find(row => row.id === id)) || (same && model.resolvedRuntime);
      const caps = runtime?.capabilities;
      let reason = "", env, invalid = "";
      if (!localDeviceTarget(draft) || model && !localDeviceTarget(model)) reason = t("只能为本机托管的模型绑定 GPU。请先清除绑定，或恢复本机节点。");
      else if (!cudaEngines.has(type) || data && endpointOnlyBackend(backend) || options.backend === "mlx") reason = t("当前后端不支持本机 CUDA 绑定。");
      else if (type === "basalt" && text(options.gpu).trim()) reason = t("Basalt 的 --gpu 与手动绑定冲突，请只保留一种设备设置。");
      else if (ggufBackend(type) && runtime?.status === "ready" && !caps?.cuda && !caps?.acceleratorEvidence?.cuda) reason = t("所选运行时未报告 CUDA 支持。请改选 CUDA 运行时。");
      else if (draft.launchProfile === "cpu") reason = t("CPU 起步配置不能绑定 GPU。请先把启动配置改为引擎默认。");
      else if (!draft.enableOffload && (/^(none|cpu)$/i.test(text(options.device).trim()) || ggufBackend(type) && [options["n-gpu-layers"], options["gpu-layers"]].some(n => text(n).trim() && Number(n) === 0))) {
        reason = t("当前参数已禁用 GPU。请检查 device 和 GPU 卸载层数，或清除绑定。");
      }
      try {
        env = draft.envText != null ? parseModelEnv(draft.envText) : draft.device?.trim() ? { CUDA_VISIBLE_DEVICES: draft.device.trim() } : draft.env || model?.env;
      } catch (cause) { invalid = cause.message; }
      const masks = deviceMaskKeys(env), inherited = deviceMaskKeys(runtime?.env);
      return { reason, env, invalid, masks, inherited, runtime };
    }
    function deviceAssignmentError(draft, data, model, policy) {
      if (draft?.deviceBinding == null) return "";
      const { reason, invalid, masks, inherited } = policy || devicePolicy(draft, data, model);
      if (reason || invalid) return reason || invalid;
      if (masks.length) return t("手动绑定与 {} 冲突。请移除变量或清除绑定。", masks.join(", "));
      if (inherited.length) return t("运行时已设置 {}。请选择其他运行时或清除绑定。", inherited.join(", "));
      const { type, uuids } = draft.deviceBinding;
      if (type !== "cuda" || !Array.isArray(uuids) || uuids.length > 256 || uuids.some(id => typeof id !== "string" || !cudaDeviceId.test(id)) ||
          new Set(uuids.map(id => id.toLowerCase())).size !== uuids.length) return t("绑定需要不重复的完整 NVIDIA GPU UUID，最多 256 张卡。");
      if (!uuids.length) return t("请勾选至少一张 GPU，或改用自动。");
      const options = draft.options || {}, tp = tpOption(draft.engineType);
      if (tp && options[tp] != null && (!Number.isInteger(Number(options[tp])) || Number(options[tp]) < 1 || Number(options[tp]) > uuids.length)) {
        return t("{} 须为 1 到 {} 之间的整数。", "--" + tp, uuids.length);
      }
      const indices = ggufBackend(draft.engineType) ? ["main-gpu"] : draft.engineType === "ninfer" ? ["device", "devices"] : draft.engineType === "tensorfold" ? ["device"] : [];
      for (const key of indices) {
        if (text(options[key]).split(",").some(n => n.trim() && Number(n) >= uuids.length)) {
          return t("请核对 {}：绑定后逻辑设备编号为 0 到 {}。", "--" + key, uuids.length - 1);
        }
      }
      if (ggufBackend(draft.engineType) && options["tensor-split"]) {
        const parts = text(options["tensor-split"]).split(",");
        if (parts.length > uuids.length + rpcPeers(draft).length || parts.some(n => !n.trim() || !Number.isFinite(Number(n)) || Number(n) < 0) || !parts.some(n => Number(n) > 0)) {
          return t("请核对 --tensor-split：每项为非负数，不能全为零，项数不能超过设备数。");
        }
      }
      return "";
    }

    function makeDraft(model) {
      const effort = model.defaultReasoningEffort ?? model.options?.["default-reasoning-effort"] ?? model.options?.["reasoning-effort"];
      const configuredEffort = effort==="default" ? "" : effort;
      const efforts = model.reasoningEfforts?.length ? model.reasoningEfforts : /qwen3[. _-]?8/i.test(model.id + " " + model.name) ? ["none", "low", "medium", "xhigh"].map((id) => ({ id })) : [{ id: configuredEffort || "none" }];
      return {
        ...(sshManagedModel(model) ? { name: model.name || model.id } : {}),
        artifactPath: text(model.artifactPath), sourcePath: text(model.sourcePath), draftPath: text(model.draftPath), engramPath: text(model.engramPath),
        engineType: backendId(model), enginePath: text(model.enginePath), engineRuntimeId: text(model.engineRuntimeId), enabled: model.enabled !== false,
        modelPath: text(model.modelPath || model.artifactPath || model.sourcePath), connectMode: model.connectMode || "local", baseUrl: text(model.baseUrl),
        nodeId: model.nodeId || "local", remoteModelId: text(model.remoteModelId), rpcNodeIds: copy(model.rpcNodeIds || []),
        ...(localDeviceTarget(model) || model.deviceBinding != null ? { deviceBinding: copy(model.deviceBinding ?? null) } : {}),
        port: text(model.port ?? 8080), options: copy(model.options || {}), envText: pretty(model.env || {}), extraArgsText: pretty(model.extraArgs || []),
        reasoningEffortsText: pretty(efforts), defaultReasoningEffort: text(configuredEffort ?? efforts[0]?.id ?? ""),
        reasoningMode: model.reasoningMode || ((model.nodeId || "local") === "local" ? "engine" : "none"),
        ...(Array.isArray(model.laneContexts) ? { laneContexts: [...model.laneContexts] } : {}),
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
      if (field.flexible && (typeof raw === "boolean" || typeof raw === "number" && Number.isFinite(raw))) return raw;
      let value = raw;
      if (field.type === "number") {
        value = typeof raw === "number" ? raw : Number(raw);
        if (!Number.isFinite(value)) throw new Error(t("{} 必须是有效数字。", field.label || field.key));
        if (field.integer && !Number.isSafeInteger(value)) throw new Error(t("{} 须为整数。",field.label||field.key));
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

    function buildPatch(draft, schema, { includeLaneContexts = true, data, model } = {}) {
      const port = modelServicePort(draft.port);
      const reasoningEfforts = parseReasoning(draft.reasoningEffortsText || "[]");
      const defaultReasoningEffort = draft.defaultReasoningEffort || "";
      if (defaultReasoningEffort && !REASONING_IDS.includes(defaultReasoningEffort)) throw new Error(t("默认推理档位不受引擎支持。"));
      if (reasoningEfforts.length && defaultReasoningEffort && !reasoningEfforts.some((effort) => effort.id === defaultReasoningEffort)) throw new Error(t("默认推理档位须包含在可用档位中。"));
      if (!["engine", "toggle", "template", "none"].includes(draft.reasoningMode || "engine")) throw new Error(t("推理控制模式无效。"));
      const rpcNodeIds = draft.rpcNodeIds || [];
      if (!Array.isArray(rpcNodeIds) || rpcNodeIds.some((id) => typeof id !== "string" || !id) || new Set(rpcNodeIds).size !== rpcNodeIds.length) throw new Error(t("RPC 节点标识须为不重复的字符串数组。"));
      if (rpcNodeIds.length && (draft.engineType !== "llamacpp" || (draft.nodeId || "local") !== "local")) throw new Error(t("RPC 分片需要本机 llama.cpp 协调器。"));
      const deviceError = deviceAssignmentError(draft, data, model);
      if (deviceError) throw new Error(deviceError);
      const options = buildModelOptions(draft.options, schema);
      return {
        artifactPath: draft.artifactPath.trim(), sourcePath: draft.sourcePath.trim(), draftPath: draft.draftPath.trim(), engramPath: (draft.engramPath || "").trim(), port, options,
        engineType: draft.engineType || "ninfer", enginePath: (draft.enginePath || "").trim(), engineRuntimeId: (draft.engineRuntimeId || "").trim(), enabled: draft.enabled !== false,
        ...(!["ninfer", "llamacpp"].includes(draft.engineType) || draft.connectMode === "endpoint" ? { modelPath: (draft.modelPath || "").trim(), connectMode: draft.connectMode || "local", baseUrl: (draft.baseUrl || "").trim() } : {}),
        nodeId: draft.nodeId || "local", remoteModelId: (draft.remoteModelId || "").trim(), rpcNodeIds: copy(draft.rpcNodeIds || []),
        ...(owns(draft, "deviceBinding") ? { deviceBinding: copy(draft.deviceBinding ?? null) } : {}),
        reasoningEfforts, defaultReasoningEffort, reasoningMode: draft.reasoningMode || "engine",
        env: parseModelEnv(draft.envText), extraArgs: parseJSON(draft.extraArgsText, "args"),
        ...(includeLaneContexts ? modelLanePatch(draft) : {}),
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
      for (const key of ["options", "rpcNodeIds", "enabled", "laneContexts", "deviceBinding"]) if (owns(patch, key)) next[key] = copy(patch[key]);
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

    const savedPresets = (rows) => Array.isArray(rows) ? rows.filter((row) => typeof row?.name === "string" && row.name.trim()) : [];
    const samePreset = (row, selected) => Boolean(row && selected && row.name === selected.name && row.updatedAt === selected.updatedAt);
    const presetKey = (id, deployment) => (deployment ? "deployment:" : "model:") + id;
    const manualChoice = Object.freeze({ mode: "manual" }), autoChoice = Object.freeze({ mode: "auto" });
    const choiceName = choice => choice?.mode === "auto" ? t("自动托管") : choice?.mode === "preset" ? choice.name : t("手动 · 当前配置");
    const sameChoice = (a, b) => Boolean(a && b && a.mode === b.mode && (a.mode !== "preset" || samePreset(a, b)));
    const launchRow = (state, id, deployment) => (deployment ? state.deployments : state.data)?.models?.find(row => row.id === id);
    const prefStatus = (state, id, deployment) => state.preferenceStatus?.[presetKey(id, deployment)];
    const launchChoice = (state, id, deployment = false) => {
      const model = launchRow(state, id, deployment), pref = model?.launchPreference;
      const picked = state.presetChoices?.[presetKey(id, deployment)];
      if (picked && picked.identity === pref?.identity) return picked.choice;
      // A deliberate choice in this workspace always wins. Pinned defaults are
      // restored on a fresh workspace, never by an ordinary background poll.
      if (pref === null) return { mode: "unavailable" };
      const reviewed = !deployment && model?.recipeManualDefault === true;
      return pref?.default ?? pref?.last ?? (model?.launchAuto && !reviewed ? autoChoice : manualChoice);
    };
    const presetChoice = (state, id, deployment = false) => {
      const choice = launchChoice(state, id, deployment);
      return choice.mode === "manual" ? undefined : choice;
    };
    const waitingForChoice = (state, id, deployment = false) => Boolean(prefStatus(state, id, deployment)?.pending);
    function reasoningPatch(draft,value) {
      const options = { ...draft.options }, engine=draft.engineType;
      if (ggufBackend(engine) || engine==="ninfer") {
        const key=ggufBackend(engine)?"reasoning-effort":"default-reasoning-effort";
        delete options[key === "reasoning-effort" ? "default-reasoning-effort" : "reasoning-effort"];
        if (value) options[key]=value; else delete options[key];
      }
      const patch={defaultReasoningEffort:value,options};
      if (value && REASONING_IDS.includes(value)) try {
        const efforts=parseReasoning(draft.reasoningEffortsText);
        if (!efforts.some(row=>row.id===value)) patch.reasoningEffortsText=pretty([...efforts,{id:value}]);
      } catch { /* Keep an incomplete custom JSON edit; save reports it. */ }
      return patch;
    }
    function handoffValue(data,model,value,delta) {
      const fields=modelSchema(data,model,value.engineType,value);
      let options=value.options;
      for (const [key,setting] of Object.entries(delta)) {
        const field=fields.find(row=>row.key===key) || {key};
        options=editedOptions(options,field,setting);
      }
      const next={...value,options};
      const key=ggufBackend(value.engineType)?"reasoning-effort":value.engineType==="ninfer"?"default-reasoning-effort":null;
      return model && key && owns(delta,key) ? {...next,...reasoningPatch(next,delta[key]==="default"?"":delta[key])} : next;
    }
    function handoffIssue(state, item) {
      const { draft, kind } = item, data = state.data;
      if (!data?.handoff?.[kind] || item.revision !== data.revision) return t("交接已失效，请重新提交。");
      if (!backendVisible(data,draft.engineType)) return t("请在引擎管理中显示该后端，再重新提交交接。");
      if (endpointOnlyBackend(backendInfo(data,draft.engineType))) return t("该后端不能导入本机配置。");
      if (kind === "deploy") return draft.engineRuntimeId && !backendRuntimes(data,draft.engineType).some(row =>
        row.id === draft.engineRuntimeId && bindingRuntimeReady(row)) ? t("运行时已变化，请重新选择。") : "";
      const model = visibleModels(data).find(row => row.id === draft.id), entry = state.drafts[draft.id];
      const editor = state.launchEditors[draft.id];
      if (!entry || !localDeviceTarget(model) || backendId(model) !== draft.engineType || entry.conflict) return t("交接已失效，请重新提交。");
      if (dirty(entry) || editor?.staged || editor?.input != null) return t("请先保存或撤销修改。");
      if (editor?.pending || waitingForChoice(state,draft.id) || isTransitioning(model) || busyForTarget(state,draft.id)) return t("请等待当前操作完成。");
      return "";
    }
    const awaitingReceipt = state => ["published-api:start", "published-api:rotate-key"].includes(state.busy?.type);
    const recipeBook = data => data?.recipes?.formatVersion === 1 && Array.isArray(data.recipes.builds) &&
      Array.isArray(data.recipes.deployments) ? data.recipes : null;
    const buildDraftStamp = state => state.sourceDraft || state.sourcePlan || state.sourceFetchDraft?.revision || state.sourceFetchDraft?.sha256
      ? stable([state.view.serial, state.sourceDraft, state.sourceFetchDraft, state.sourcePlan?.value.id]) : null;
    const sourceRevisionFits = (revision, commit) => !revision?.trim() ||
      /^[a-f0-9]{7,40}$/i.test(revision.trim()) && commit?.toLowerCase().startsWith(revision.trim().toLowerCase());
    function deploymentTemplate(data, model, config) {
      if (model?.backendId !== "tensorfold" || model.rankCount !== 2 || !config?.editable) return null;
      const locked = (key, value) => config.values[key] === value && config.fields.some(f => f.key === key && (f.readonly || f.readOnly));
      return recipeBook(data)?.deployments.find(row => row.kind === "mia-tensorfold-tp2" && row.targets.includes(model.id) &&
        row.repo === model.repo && row.revision === model.revision && locked("TF_REF", row.engineCommit) && locked("RECIPE_REVISION", row.recipeCommit));
    }
    const detailKeys = ["parameters", "script", "test", "logs", "files"];
    const studioSections = {
      parameters: ["models", "files", "downloads", "archived"],
      deployments: ["plans", "nodes", "topology", "removed"],
      engines: ["runtimes", "recipes", "install", "build", "jobs"],
      hardware: ["resources"],
      settings: ["workspace", "directories", "recommendations", "api"],
    };
    const activeJob = job => job?.status === "queued" || job?.status === "running";
    const operationKey = (id, scope = "model") => scope + ":" + id;
    function busyForTarget(state, id, scope = "model") {
      if (state.busy) return state.busy;
      const pending = state.targetBusy?.[operationKey(id, scope)];
      if (pending) return pending;
      const target = scope === "model" ? state.data?.models?.find(row => row.id === id) : null;
      const job = state.jobs?.find(item => activeJob(item) && (item.scope === scope && item.id === id ||
        target?.deploymentId && item.scope === "deployment" && item.id === target.deploymentId));
      return job ? {id, type: (job.scope === "model" ? "" : job.scope + ":") + job.operation, jobId: job.jobId} : null;
    }
    const canCancelConversion = (state,id) => !state.busy && !state.targetBusy[operationKey(id)] &&
      state.jobs.some(job => job.id === id && job.scope === "model" && job.operation === "convert" && job.stage === "converting" && activeJob(job)) &&
      !state.jobs.some(job => job.id === id && job.scope === "model" && job.operation === "stop" && activeJob(job));
    const operationBusyKey = (type, id, deployment) => id && !id.startsWith("$") &&
      (deployment ? "deployment" : type.startsWith("node:") ? "node" : ["start", "stop", "save", "convert", "preset", "enabled", "delete-preset", "save-connection-preset"].includes(type) ? "model" : null);
    // Always resolve the card's own profile. A pinned copy, a catalog card and
    // the workspace can all be visible while another model's draft is selected.
    function presetAccess(state, model, deployment) {
      const profile = deployment ? model.profile || state.data?.models?.find((m) => m.id === model.profileId || !model.profileId && deploymentKey(m) === model.id) : model;
      const entry = state.drafts?.[profile?.id];
      const editor = deployment ? state.deploymentLaunchEditors?.[model.id] : state.launchEditors?.[model.id];
      const connection = !deployment && model.connectionPresetsSupported === true;
      const known = savedPresets(editor?.config?.presets);
      const presets = savedPresets(model.launchPresets ?? known).map((row) =>
        known.some((item) => item.stale && samePreset(item, row)) ? { ...row, stale: true } : row);
      const supported = deployment ? hasDeploymentLaunchEditor(model) && !hasFixedDeploymentLaunch(model, editor)
        : connection || launchAvailable(state.data, model, entry?.value) || presets.length > 0;
      const running = deployment ? model.pair?.status === "running" || deploymentRunning(model) : isRunning(model);
      const changing = deployment ? deploymentOperating(model) || isTransitioning(model) : isTransitioning(model);
      const active = (running || changing) && (model.activeLaunchMode === "auto" ? t("自动托管") : presets.find((p) => p.name === model.activeLaunchPreset && !p.stale)?.name) || "";
      const choice = presetChoice(state, model.id, deployment);
      const automatic = choice?.mode === "auto";
      const selected = automatic ? (model.launchAuto ? autoChoice : undefined) : choice && presets.find(item => samePreset(item, choice) && !item.stale);
      const prefsBusy = waitingForChoice(state, model.id, deployment);
      const busy = busyForTarget(state, model.id, deployment ? "deployment" : "model");
      const waiting = busy?.id === model.id && busy?.type === (deployment ? "deployment:preset" : "preset");
      const unsaved = dirty(entry) || (deployment ? Boolean(editor?.config && deploymentLaunchReview(editor, model).dirty)
        : Boolean(editor?.staged || editor?.input != null));
      const offline = deployment && (state.deploymentsSupported !== true || Boolean(state.deploymentsError) || model.actionsDisabled);
      let blocked = "";
      if (deployment && editor?.variant) blocked = t("请先保存或取消参数副本，再启动部署。");
      else if (choice?.mode === "unavailable") blocked = t("启动偏好不可用，请明确选择本次启动方式。");
      else if (choice && !selected) blocked = t("预设已变化，请重新选择。");
      else if (!supported && !automatic) blocked = t("此模型尚不支持启动预设。");
      else if (offline) blocked = t("请先刷新部署状态");
      else if (profile?.enabled === false && (deployment || !localActivation(profile))) blocked = t("请打开模型并勾选「纳入计划」。");
      else if (!automatic && presets.length && presets.every((p) => p.stale || !p.updatedAt)) blocked = t("预设已失效，请核对参数并重新保存。");
      else if (changing || editor?.pending) blocked = t("操作进行中，请稍后再切换。");
      else if (profile?.inflight || state.tests?.[profile?.id]?.pending) blocked = t("模型正在处理请求，请稍后切换预设。");
      else if (editor?.stale || entry?.conflict || owns(credentialPatch(entry?.credential), "apiKey")) blocked = t("请先保存或撤销修改。");
      else if (automatic && running && model.activeLaunchMode !== "auto") blocked = t("请先停止当前模型，再按自动方案启动。");
      else if (automatic && !deployment && !connection && !model.remoteManaged && model.available === false) blocked = t("请先准备模型文件。");
      else if (deployment && (!deploymentLaunchStartAllowed({ ...model, profile }) || model.pair && !["stopped", "running"].includes(model.pair.status))) {
        blocked = running && model.launchRequiresStop ? t("请先停止部署，再启动已保存的配置。")
          : messageText(model.actionBlockers?.find((item) => ["start", "*"].includes(item.action))) || t("当前部署尚不可启动。");
      } else if (!deployment && !running && canStop(model)) blocked = t("请先停止当前进程，再切换预设。");
      const alreadyActive = Boolean(running && selected && (automatic ? model.activeLaunchMode === "auto" : model.activeLaunchPreset === selected.name));
      const record = launchPreviewRecord(state, model, deployment, choice);
      const checking = record?.pending;
      const mandatory = deployment && model.launchNamedPreview === true && (automatic || choice?.mode === "preset");
      const outdated = mandatory && (!record?.plan || record.submitted || !record.checkedAt || record.expired ||
        (record.revision != null && record.revision !== state.data?.revision));
      const needsRecheck = Boolean(selected && !alreadyActive && (outdated || record?.plan?.blocked || record?.error));
      const canRecheck = Boolean(selected && !busy && !prefsBusy && !checking && !blocked && !alreadyActive && !(running && automatic));
      const startDisabled = !canRecheck || needsRecheck;
      const startLabel = waiting ? t("提交中…") : needsRecheck ? record ? t("重新预检") : t("预检方案") : !deployment && localActivation(model) ? t("启用并启动") : running && !automatic ? connection ? t("重新连接") : t("重启") : connection ? t("连接服务") : t("启动");
      return { presets, active, choice, selected, automatic, prefsBusy, alreadyActive, startDisabled, startLabel, supported, running, changing, waiting, blocked, unsaved, connection, busy, needsRecheck, canRecheck,
        manageDisabled: Boolean(busy || changing || offline || editor?.pending || prefsBusy) };
    }

    const requiresRegistryRuntime = (backend) => backend.launchKind === "python" || backend.id === "tensorfold";
    const isLocalAbsolutePath = (path) => typeof path === "string" && /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(path);
    const managedDirectoryPath = (data) => typeof data?.managedStorage?.path === "string" ? data.managedStorage.path : null;
    const validLocalPath = (path) => isLocalAbsolutePath(path) && path.length <= 4096 && !/[\x00-\x1f\x7f]/.test(path);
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

    const selectedImportLaunchProfile = (draft, profiles) => profiles.includes(draft.launchProfile) ? draft.launchProfile
      : draft.deviceBinding && profiles.includes("engine-default") ? "engine-default" : profiles[0];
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
        port: "", baseUrl: "", remoteModelId: "", apiKey: "", device: "", deviceBinding: null, options: {},
      };
    }
    const endpointFingerprint = (draft) => stable({ engineType: draft.engineType, baseUrl: draft.baseUrl.trim().replace(/\/+$/, "") });
    // An instance owns a new service identity, not a second copy of the
    // weights. Transfer only IDs and typed overrides, not a model snapshot.
    // Match the server's primaryModelPath. A converted artifact is not
    // necessarily the original import path stored on the registration.
    const instanceWeight = model => text(model.artifactPath || model.modelPath || model.sourcePath).trim();
    const canCopyInstance = (data, model) => localModelAssets(model) && !deploymentKey(model) && !model.remoteBinding &&
      !model.archived && !model.external && !model.remoteModelId && !model.baseUrl && !model.options?.rpc &&
      backendVisible(data,backendId(model)) && Boolean(instanceWeight(model));
    const copySources = (data, rpc) => (data?.models || []).filter(row => canCopyInstance(data,row) && (!rpc || backendId(row)==="llamacpp"));
    const rpcRuntime = row => bindingRuntimeReady(row) && row.capabilities?.rpc === true && row.flags?.includes("rpc");
    const cpuStart = model => model?.options?.device === "none" || (model?.options?.["n-gpu-layers"] ?? model?.options?.["gpu-layers"]) === 0;
    const instanceOptionKeys = {
      llamacpp: ["ctx-size","parallel","n-predict","temp","top-p","top-k","cache-type-k","cache-type-v","flash-attn","batch-size","ubatch-size","threads"],
      ninfer: ["max-context","max-concurrency","default-max-tokens","temperature","top-p","top-k","kv-dtype","prefill-chunk"],
      tensorfold: ["context","parallel","temperature","top-p","top-k"], basalt: ["max-context","max-running"],
      sglang: ["context-length","max-running-requests","mem-fraction-static"], vllm: ["max-model-len","gpu-memory-utilization"],
      radiance: ["max-model-len","max-num-seqs"],
    };
    function instanceFields(data, source, form) {
      const engine=backendId(source), keys=instanceOptionKeys[ggufBackend(engine)?"llamacpp":engine] || [];
      const runtime=backendRuntimes(data,engine).find(r=>r.id===(form.engineRuntimeId || source.engineRuntimeId || source.resolvedRuntime?.id));
      const schema=modelSchema(data,source,engine,{...source,engineRuntimeId:form.engineRuntimeId});
      return schemaFor(schema,{}).filter(f=>keys.includes(f.key) && (!runtime?.flags?.length || runtime.flags.includes(f.key)))
        .sort((a,b)=>keys.indexOf(a.key)-keys.indexOf(b.key));
    }
    function instanceForm(data, source, rpc) {
      const name=source?.name || source?.id, runtimes=backendRuntimes(data,backendId(source));
      const current=source?.engineRuntimeId || source?.resolvedRuntime?.id;
      const runtime = rpc ? runtimes.find(r=>data?.cluster?.rpc?.clientSupported && r.path===data.cluster.rpc.serverPath && rpcRuntime(r)) ||
        runtimes.find(r=>r.id===current && rpcRuntime(r)) || runtimes.find(rpcRuntime) : null;
      return { id:source?.id || "", name:name ? t("{} · {}",name.replace(/[\\/]/g,"-").slice(0,100),rpc ? t("多机副本") : t("独立副本")) : "",
        port:"", enabled:true, engineRuntimeId:runtime?.id || (rpc ? "" : source?.engineRuntimeId || ""),
        rpcNodeIds:rpc ? [...(source?.rpcNodeIds || [])] : [],
        tensorSplit:source && rpc===Boolean(rpcPeers(source).length) ? text(source.options?.["tensor-split"]) : "",
        deviceBinding:source?.deviceBinding ? copy(source.deviceBinding) : null, enableOffload:false, options:{} };
    }
    function instanceRequest(data, form, rpc) {
      const source=copySources(data,rpc).find(row=>row.id===form.id);
      if (!source || source.available === false) throw new Error(t("请选择已登记且权重完整的本机模型。"));
      const name=form.name.trim(), port=text(form.port).trim();
      if (!name || name.length>120 || /[\x00-\x1f\x7f]/.test(name)) throw new Error(t("请填写 1–120 个字符的方案名称。"));
      if (port && (!/^\d+$/.test(port) || Number(port)<1024 || Number(port)>65535)) throw new Error(t("服务端口可留空，或填写 1024–65535 之间的整数。"));
      if (!Number.isSafeInteger(data.revision)) throw new Error(t("模型目录版本未知，请刷新。"));
      const runtime=backendRuntimes(data,backendId(source)).find(row=>row.id===(form.engineRuntimeId || source.engineRuntimeId || source.resolvedRuntime?.id));
      if (form.engineRuntimeId && (!runtime || !bindingRuntimeReady(runtime) || rpc && !rpcRuntime(runtime))) throw new Error(t("运行时已变化，请重新选择。"));
      if (rpc) {
        if (!rpcRuntime(runtime || {}) && !(data.cluster?.rpc?.clientSupported && data.cluster.rpc.serverPath &&
          data.cluster.rpc.serverPath===(source.resolvedEnginePath || source.enginePath || data.settings?.llamaEnginePath))) throw new Error(t("请选择已验证支持 RPC 的 llama.cpp 运行时。"));
        if (!form.rpcNodeIds.length) throw new Error(t("请至少选择一个已配置 RPC 端点的工作节点。"));
        if (form.rpcNodeIds.some(id=>!data.nodes?.some(n=>n.id===id && n.enabled!==false && n.id!=="local" && n.rpcEndpoint && !n.resource?.aliasOf))) {
          throw new Error(t("所选工作节点已变化，请移除失效节点或重新探测。"));
        }
      }
      if (form.deviceBinding && !form.deviceBinding.uuids.length) throw new Error(t("请勾选本机 GPU，或改为由引擎选择。"));
      if ((rpc || form.deviceBinding) && cpuStart(source) && !form.enableOffload) throw new Error(t("原配置仅使用 CPU，请先确认在新方案中开启 GPU 卸载。"));
      if (form.enableOffload && !rpc && !form.deviceBinding) throw new Error(t("开启卸载后，请手动选择本机 GPU。"));
      const issue=deviceAssignmentError(instanceDeviceDraft(source,form),data);
      if (issue) throw new Error(issue);
      const rows=new Map(instanceFields(data,source,form).map(row=>[row.key,row]));
      const options={};
      for (const [key,raw] of Object.entries(form.options)) {
        if (!rows.has(key)) throw new Error(t("所选运行时不支持 {}，请重新选择。",key));
        const value=optionValue(rows.get(key),raw);
        if (value!==undefined) options[key]=value;
      }
      return {id:source.id,expectedRevision:data.revision,name,enabled:form.enabled,...(port?{port:Number(port)}:{}),
        ...(form.engineRuntimeId ? {engineRuntimeId:form.engineRuntimeId} : {}), rpcNodeIds:rpc ? [...form.rpcNodeIds] : [],deviceBinding:form.deviceBinding,
        ...(ggufBackend(backendId(source)) ? {tensorSplit:form.tensorSplit.trim()} : {}),
        ...(form.enableOffload ? {enableOffload:true} : {}), ...(Object.keys(options).length ? {options} : {})};
    }

    function modelImportInput(draft, data) {
      const type = draft.engineType, backend = backendInfo(data, type);
      if (!backendCatalog(data).some((item) => item.id === type)) throw new Error(t("请选择受支持的推理后端。"));
      if (!draft.name.trim()) throw new Error(t("请填写模型名称。"));
      const identity = { ...(draft.id.trim() ? { id: draft.id.trim() } : {}), name: draft.name.trim(), engineType: type,
        ...(draft.laneContexts?.length ? modelLanePatch(draft) : {}) };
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
      const deviceError = deviceAssignmentError({ ...draft, engineRuntimeId: runtimeId, launchProfile }, data);
      if (deviceError) throw new Error(deviceError);
      const options = {};
      for (const field of schemaFor(modelSchema(data,null,type,{...draft,engineRuntimeId:runtimeId}),draft.options)) {
        if (!owns(draft.options, field.key)) continue;
        const value = optionValue(field, draft.options[field.key]);
        if (value !== undefined) options[field.key] = value;
      }
      if (draft.fromHandoff) {
        const effort=ggufBackend(type) ? options["reasoning-effort"] : type==="ninfer" ? options["default-reasoning-effort"] : null;
        if (REASONING_IDS.includes(effort)) {
          identity.defaultReasoningEffort=effort;
          identity.reasoningEfforts=[{id:effort}];
        }
      }
      return { ...identity, modelPath: draft.modelPath.trim(), engineRuntimeId: runtimeId,
        ...(draft.deviceBinding ? { deviceBinding: copy(draft.deviceBinding) } : {}),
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

    const libraryRootLabels = new Map([["localinfer", "LocalInfer"], ...localAppNames, ["huggingface", "Hugging Face"], ["gpt4all", "GPT4All"]]);

    function localAppResults({ apps }) {
      const invalid = () => new Error(t("服务返回了无效的本机应用扫描结果。"));
      if (!Array.isArray(apps)) throw invalid();
      return apps.filter((app) => localAppNames.has(app?.id)).map(({ id, modelRoots, runtimes }) => {
        if (!Array.isArray(modelRoots) || !Array.isArray(runtimes)) throw invalid();
        return {
          id,
          modelRoots: [...new Set(modelRoots.filter(validLocalPath))],
          runtimes: runtimes.filter((runtime) => validLocalPath(runtime?.path) && validLocalPath(runtime.realPath)),
        };
      });
    }

    function registeredLocalAppRuntime(data, candidate) {
      const runtimes = backendRuntimes(data, "llamacpp");
      return runtimes.find((runtime) => candidate.runtimeId && runtime.id === candidate.runtimeId) ??
        runtimes.find((runtime) => runtime.path === candidate.path || runtime.path === candidate.realPath || runtime.file?.realPath === candidate.realPath);
    }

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
      const telemetryListeners = new Set();
      let sample = null, telemetryAbort = null;
      // Node selection for monitoring is session-only and bound to the exact
      // registered SSH identity. A catalog refresh must never add new peers.
      let telemetryPeers = new Map();
      const libraryMemory = { current: {} };
      const viewportMemory = new Map(), parameterMemory = new Map();
      let lastLibrarySection = "models";
      const taskDrafts = { current: new Map() };
      const previewExpirations = new Map();
      const requests = new Set();
      const testRequests = new Map();
      let state = { data: null, loading: true, error: "", actionError: "", notice: "", selectedId: null, selectedBackend: null, drafts: {}, settingsDraft: null, busy: null, logs: {}, logErrors: {}, remoteProcesses: {}, tests: {}, resourceEstimates: {}, resourcePending: {}, resourceErrors: {}, runtimePreview: null, updatedAt: 0,
        view: {tab:"parameters",section:"models",serial:0}, tasksOpen:false, jobLaunchChoices:{}, instanceForm:null,
        targetBusy: {}, jobs: [], jobErrors: {}, dismissedJobs: [], namedPlans: {}, modeReview: null, liveError: "", runtimeUpdatedAt: 0,
        deployments: null, deploymentsLoading: false, deploymentsSupported: null, deploymentsError: "", deploymentsUpdatedAt: 0, deploymentActionErrors: {}, deploymentNotice: "", deploymentResults: {}, deploymentLaunchEditors: {},
        endpointDiscovery: null, assetManager: null, launchEditors: {}, presetChoices: {}, presetReview: null, preferenceStatus: {}, autoPlans: {}, directoryScan: null, engineRemoval: null, remoteInventories: {},
        managedDirectory: { draft: null, error: "" },
        localApps: { apps: null, loading: false, loadError: "", error: "", notice: "" },
        modelDownloads: { url: "", network: "dual", jobs: [], plan: null, pending: null, loading: false, listError: null, actionError: null },
        engineSetup: { catalog: null, jobs: [], plan: null, loading: false, error: "" }, recommendations: { sources: null, checked: null, loading: false, error: "", notice: "" },
        sourceDraft: null, sourceFetchDraft: { revision: "", sha256: "" }, sourceHardware: null, sourceProfiles: [], sourceJobs: [], sourceLoading: false, sourceSupported: null, sourceError: "", sourceActionError: "", sourceRetryPlanId: null, sourceNotice: "", sourceUpdatedAt: 0, sourcePlan: null, sourceSelectedId: null, sourceLogs: {}, sourceLogErrors: {} };
      let disposed = false, started = false, timer = null, inflight = null, statusAbort = null, revision = 0, logModel = null;
      let deploymentsInflight = null, deploymentsAbort = null, deploymentsRevision = 0, deploymentsWatchers = 0;
      let sourceInflight = null, sourceRevision = 0, sourceWatchers = 0, discoveryRevision = 0, discoveryAbort = null;
      let discoveryKey = "", managedDirectoryRevision = 0;
      let assetRequest = null, engineRemovalRequest = null, localAppsRequest = null, curatedRequest = null;
      let settingsWatchers = 0, engineSetupInflight = null, engineSetupRevision = 0, recommendationsInflight = null;
      let modelDownloadWatchers = 0, modelDownloadTimer = null, modelDownloadList = null, modelDownloadPreview = null;
      const sourceLogRevisions = new Map();
      const logRevisions = new Map();
      const resourceRequests = new Map();
      const resourceRevisions = new Map();
      const launchRequests = new Map(), launchTimers = new Map();
      const deploymentLaunchRequests = new Map();
      const preferenceWrites = new Map(), automaticRequests = new Map();
      const namedRequests = new Map(), logWindows = new Map(), deferred = new Map();
      const features = () => state.data?.studioLive?.features;
      let panelWatchers = 0, eventStream = null, eventConnected = false, opsVersion = -1, liveRead, telemetryRead, liveEpoch = 0;
      let lastCatalogAt = 0, lastNodeRefresh = 0, lastDeploymentRefresh = 0, lastTelemetry = 0, lastSourceAt = 0, logTimer, logRequest;
      const visible = () => panelWatchers > 0 && !globalThis.document?.hidden;
      function defer(key, fn, after = 75) {
        if (disposed || deferred.has(key)) return;
        deferred.set(key, later(() => { deferred.delete(key); if (!disposed) void fn(); }, after));
      }
      // A poll started before a preference write must not put its old revision
      // back on the card after the new reference has been acknowledged.
      let preferenceEpoch = 0;
      const preferenceVersions = new Map();
      function mergePreferences(rows, deployment, epoch) {
        return rows.map(row => {
          const recent = preferenceVersions.get(presetKey(row.id, deployment));
          return recent && recent.epoch > epoch && row.launchPreference?.identity === recent.value.identity
            ? { ...row, launchPreference: recent.value } : row;
        });
      }
      const emit = (patch) => {
        if (disposed) return;
        // A view change, disable or A → B → A token change invalidates even a
        // transport that settles after abort. Never mutate a v2 review here.
        if (state.curated && (patch.view || patch.curated === null || patch.data)) {
          const stamp = !patch.view && patch.curated !== null && curatedStamp(patch.data);
          if (stamp !== state.curated.stamp) {
            curatedRequest?.abort();
            patch = {...patch, curated:stamp ? {stamp, stale:true} : null};
          }
        }
        state = { ...state, ...patch };
        for (const listener of listeners) listener();
      };
      const models = () => state.data?.models || [];
      const modelById = (id) => models().find((model) => model.id === id);
      const sameBinding = (a, b) => stable(a?.deviceBinding ?? null) === stable(b?.deviceBinding ?? null);

      // A catalog refresh advances the revision even when it keeps an edited
      // draft. Never pair that newer token with an older device selection.
      function deviceRevision(model, entry) {
        if (!model || !entry) throw new Error(t("模型配置已变化，请刷新后重新确认。"));
        if (!sameBinding(model, entry.base)) throw new Error(t("已保存的 GPU 绑定已变化。请撤销修改或重新生成脚本，核对设备后再试。"));
        if ((localDeviceTarget(model) || owns(entry.base, "deviceBinding")) && Number.isSafeInteger(state.data.revision)) return state.data.revision;
      }

      // The route denotes the object the user opened. A poll changing the
      // default or model order must not replace that object in an editor.
      const keyLocked = () => awaitingReceipt(state) || Boolean(state.keyReview && state.keyReview === publishedApiIdentity(state.data?.publishedApi));
      const canNavigate = () => !disposed && !keyLocked() && !state.assetManager && !state.modeReview;
      function changeView(next, patch = {}) {
        if (!canNavigate()) return false;
        const previous = state.view;
        if (!previous.id && previous.tab === "parameters") lastLibrarySection=previous.section;
        if (previous.id && (previous.id !== next.id || next.tab !== "parameters" || next.section !== "script")) {
          const editor = state.launchEditors[previous.id];
          if (editor?.open) setLaunch(previous.id, {open:false});
        }
        if (state.endpointDiscovery && (next.tab !== "parameters" || next.id || next.section !== "models")) clearEndpointDiscovery();
        abandonRecipeCheck();
        emit({ view:{ ...next,serial:previous.serial+1 }, presetReview:null, tasksOpen:false, recipeTask:null, recipeCheck:null, ...patch });
        return true;
      }
      function navigate(tab, section, focusId) {
        if (!owns(studioSections, tab)) return false;
        const choices = studioSections[tab];
        if (!section) section = tab === "parameters" ? lastLibrarySection : choices[0];
        if (!choices.includes(section) || section === "recipes" && !recipeBook(state.data)) return false;
        const view = state.view;
        const returning = view.tab === "parameters" && view.id && tab === "parameters";
        const next = { tab, section, ...(typeof focusId === "string" && focusId ? {focusId} : {}),
          ...(returning ? {returnId:view.returnId || view.id,origin:view.origin} : {}) };
        if (!changeView(next)) return false;
        if (tab === "deployments" && ["plans","removed","topology"].includes(section)) void refreshDeployments();
        if (tab === "deployments" && section === "nodes" && features()) void syncNodes();
        if (tab === "engines") {
          if (section === "build" || section === "jobs") void refreshSources();
          if (section === "install" || section === "jobs") void refreshEngineSetup();
        }
        if (tab === "settings" && section === "recommendations") void refreshRecommendations();
        if (tab === "settings" && section === "api" && features()) void refreshPublication();
        if (tab === "hardware" && features()) { void refreshTelemetry(); void syncNodes(); }
        return true;
      }
      function prepareBuildRecipe(recipe, approvedStamp = null) {
        const current = recipeBook(state.data)?.builds.find(item => item.backendId === recipe.backendId);
        if (state.view.tab !== "engines" || state.view.section !== "recipes" || state.sourceSupported === false || state.busy || !canNavigate() ||
            !current || stable(current) !== stable(recipe) || buildDraftStamp(state) !== approvedStamp) return false;
        const { backendId, accelerator, jobs, pin } = current;
        const revision = pin?.gitCommit || "";
        // Never pick up a previous fetch job just because its backend happens to
        // match. Only an explicit fetch from the new form may fill a path.
        const sourceDraft = { backendId, accelerator, jobs: String(jobs), revision, sourcePath: "", dependencyDirectory: "", fetchJob: null };
        if (!changeView({ tab: "engines", section: "build", switchSection: true }, {
          sourceDraft, sourceFetchDraft: { revision, sha256: pin?.sha256 || "" }, sourcePlan: null, sourceRetryPlanId: null,
          sourceSelectedId: null, sourceError: "", sourceActionError: "",
          sourceNotice: pin ? t("已填入版本和校验值。可获取源码或填写对应版本的本机源码目录。") : t("已填入构建参数。请指定本机源码和所需依赖目录。"),
        })) return false;
        void refreshSources();
        return true;
      }
      function openInstance(rpc, id) {
        if (!canNavigate() || state.busy || state.instanceForm?.pending || !state.data) return false;
        const source=id ? copySources(state.data,rpc).find(row=>row.id===id) : null;
        if (id && !source) return false;
        const form=state.instanceForm || {rpc,draft:instanceForm(state.data,source,rpc),origin:state.view,error:""};
        const next={tab:form.rpc?"deployments":"parameters",section:form.rpc?"plans":"models",creating:true};
        const resume=state.instanceForm && (form.rpc!==rpc || id && form.draft.id!==id);
        if (!changeView(next,{instanceForm:form,notice:resume ? t("已返回未完成的配置。请先完成或取消。") : ""})) return false;
        if (form.rpc && !state.deployments) void refreshDeployments();
        return true;
      }
      function closeInstance() {
        const form=state.instanceForm;
        if (!form || form.pending || !canNavigate()) return false;
        const {tab,section,focusId}=form.origin;
        return changeView({tab,section,...(focusId ? {focusId} : {}),...(!focusId && tab==="parameters" && form.draft.id ?
          {returnId:form.draft.id,origin:"catalog"} : {})},{instanceForm:null});
      }
      function editInstance(patch) {
        const entry=state.instanceForm;
        if (disposed || !entry || entry.pending) return false;
        const source=owns(patch,"id") && copySources(state.data,entry.rpc).find(row=>row.id===patch.id);
        const draft=owns(patch,"id") ? instanceForm(state.data,source,entry.rpc) : {...entry.draft,...patch};
        emit({instanceForm:{...entry,draft,error:"",preview:null}});
        return true;
      }
      async function submitInstance(entry, save=false) {
        // Only the displayed, versioned proposal can be confirmed. An edit,
        // late click or catalog replacement must never copy a different target.
        if (!entry || disposed || entry!==state.instanceForm || entry.pending || state.busy || !canNavigate() ||
            busyForTarget(state,entry.draft.id) || state.liveError || (save && !entry.preview)) return false;
        let body;
        try {
          body=instanceRequest(state.data,entry.draft,entry.rpc);
          if (save && stable(body)!==entry.preview.key) throw new Error(t("配置或目录已更新，请重新检查方案。"));
        } catch (error) { emit({instanceForm:{...entry,preview:null,error:error.message}}); return false; }
        const view=state.view, requestKey=stable(body);
        const current={...entry,pending:save ? "copy" : "preview-copy",error:"",preview:null};
        emit({instanceForm:current});
        try {
          const result=await request("/models",{action:current.pending,...body,...(save?{port:entry.preview.port}:{})},{timeoutMs:45000});
          if (disposed || state.instanceForm!==current) return false;
          if (result.ok!==true || result.preview!==!save || typeof result.id!=="string" || !result.id || !Number.isInteger(result.port) || result.port<1024 || result.port>65535 ||
              result.name!==body.name || result.enabled!==body.enabled || stable(result.deviceBinding ?? null)!==stable(body.deviceBinding ?? null) ||
              !Array.isArray(result.warnings) || !result.warnings.every(w=>typeof w==="string") ||
              result.engineType!==backendId(modelById(body.id)) || stable(result.rpcNodeIds)!==stable(body.rpcNodeIds) ||
              !Number.isSafeInteger(result.revision) || (save ? result.port!==entry.preview.port || result.id!==entry.preview.id || result.revision<=body.expectedRevision
                : result.revision!==body.expectedRevision || state.data?.revision!==body.expectedRevision)) throw new Error(t("无法确认方案版本或目标，请刷新后检查。"));
          if (!save) {
            emit({instanceForm:{...entry,error:"",preview:{...result,key:requestKey}}});
            return true;
          }
          const notice=t("已创建「{}」，未启动任何进程。",result.name || body.name);
          emit({instanceForm:null,notice});
          await refresh(true);
          if (!disposed && state.view===view && modelById(result.id)) {
            useReviewedSettings(result.id);
            if (entry.rpc) navigate("deployments","plans",result.id);
            else openModel(result.id);
            emit({notice});
          }
          return true;
        } catch (error) {
          if (!disposed && state.instanceForm===current) emit({instanceForm:{...entry,preview:null,error:error.message}});
          if (save && !disposed) void refresh(true);
          return false;
        }
      }
      // Start from the reviewed configuration, not an automatic plan. Never
      // change a stored preference or replace a subsequent deliberate pick.
      function useReviewedSettings(id) {
        const model = modelById(id), key = presetKey(id, false), pref = model?.launchPreference;
        if (!model || pref === null || pref?.last || pref?.default) return;
        if (state.presetChoices[key] && state.presetChoices[key].identity === pref?.identity) return;
        emit({presetChoices:{...state.presetChoices, [key]:{choice:manualChoice,identity:pref?.identity}}});
      }
      async function decideHandoff(item, take, openImport) {
        const view = state.view, instance = state.data?.studioLive?.instance;
        if (!canNavigate() || state.busy || state.instanceForm || view.tab !== "parameters" || view.section !== "models" || view.id ||
            !state.data?.handoff?.items.includes(item) || take && (handoffIssue(state,item) || state.liveError ||
            item.kind === "deploy" && typeof openImport !== "function")) return false;
        const body = { id:item.id, revision:item.revision, action:take ? "take" : "dismiss" };
        const busy = {type:"handoff",id:item.id};
        emit({busy,notice:"",error:"",actionError:""});
        try {
          const result = await request("/handoffs",body);
          if (disposed) return false;
          // A receipt cannot update a changed editor, claim a new instance or
          // replace the draft the user opened while the request was in flight.
          if (!result.ok || result.id !== item.id || result.action !== body.action || result.revision !== item.revision ||
              state.data?.studioLive?.instance !== instance || state.data.revision !== item.revision) throw new Error(t("交接已失效，请重新提交。"));
          const handoff = state.data.handoff;
          emit({busy:null,data:{...state.data,handoff:{...handoff,items:handoff.items.filter(row=>row.id!==item.id)}}});
          if (!take) return true;
          if (!canNavigate() || view !== state.view || state.instanceForm || handoffIssue(state,item)) throw new Error(t("当前页面或配置已变化，未填入草稿。"));
          const {draft} = item;
          if (item.kind === "deploy") {
            const value = makeModelImportDraft(state.data,draft.engineType,{path:draft.modelPath,name:draft.name});
            const target={...value,engineRuntimeId:draft.engineRuntimeId,port:text(draft.port),launchProfile:"engine-default",fromHandoff:true};
            openImport({savedDraft:handoffValue(state.data,null,target,draft.options),fromHandoff:true});
            emit({notice:t("已填入导入表单，请核对路径、运行时和参数后再登记。")});
          } else {
            const {id,options} = draft, entry = state.drafts[id];
            const value=handoffValue(state.data,modelById(id),entry.value,options);
            if (stable(value)===stable(entry.value)) { emit({ notice:t("参数已一致，未改变启动方式。") }); return true; }
            if (!openModel(id)) throw new Error(t("当前页面或配置已变化，未填入草稿。"));
            const key = presetKey(id,false);
            emit({presetChoices:{...state.presetChoices,[key]:{choice:manualChoice,identity:modelById(id).launchPreference?.identity}},
              drafts:{...state.drafts,[id]:{...entry,value}},
              notice:t("已填入手动参数草稿，未保存。可另存预设或撤销修改。")});
          }
          return true;
        } catch (error) {
          if (!disposed) { emit({error:error.message,actionError:error.message}); void refresh(true); }
          return false;
        } finally { if (!disposed && state.busy === busy) emit({busy:null}); }
      }
      function openModel(id, section="parameters", origin="catalog") {
        if (!detailKeys.includes(section)) return false;
        const model = visibleModels(state.data).find(row=>row.id===id);
        if (!model || !state.drafts[id]) return false;
        const old = state.view;
        const view = {tab:"parameters",id,section,origin:old.id ? old.origin : origin,returnId:old.id && old.returnId || id,
          switchSection:old.id===id && old.section!==section};
        if (!changeView(view, {selectedId:id, selectedBackend:backendId(model),notice:""})) return false;
        if (section === "script" && launchAvailable(state.data,model,state.drafts[id].value)) {
          const editor = state.launchEditors[id];
          if (!editor?.open) {
            setLaunch(id,{open:true});
            if (editor?.input == null && !editor?.pending && !displayedScript(model,state.drafts[id],editor)) void launchAction(id,"preview");
          }
        }
        return true;
      }

      async function request(path, body, settings = {}) {
        const key = body?.patch?.apiKey ?? body?.node?.apiKey ?? body?.model?.apiKey ?? body?.apiKey;
        const sensitive = typeof key === "string" && key.length > 0;
        const controller = settings.controller || new Abort();
        requests.add(controller);
        const timeout = settings.long ? null : later(() => controller.abort(), settings.timeoutMs ?? 15000);
        try {
          const response = await fetcher(API + path, {
            method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal,
            headers: body === undefined ? { Accept: "application/json", ...(path === "/status" ? { "X-LocalInfer-View": "compact", "X-LocalInfer-Lazy": "1" } : {}) } : { Accept: "application/json", "Content-Type": "application/json" },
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

      // Decode the opt-in catalog once. All existing controls (including the
      // advanced editor) continue to see the same full RC1 parameter shape.
      function expandCatalog(payload) {
        const tables = payload.sharedCatalog;
        if (!tables) return;
        const invalid = () => { throw new Error(t("状态响应缺少 models 或 schema。")); };
        function lookup(rows, key, isArray = true) {
          const value = Array.isArray(rows) && Number.isSafeInteger(key) && rows[key];
          if (!value || typeof value !== "object" || Array.isArray(value) !== isArray) invalid();
          return value;
        }
        const schema = key => lookup(payload.sharedModelSchemas, key);
        payload.schema = schema(tables.schema);
        payload.schemas = Object.fromEntries(Object.entries(tables.schemas).map(([key, id]) => [key, schema(id)]));
        for (const backend of payload.backends) if (owns(backend, "parametersIndex")) {
          backend.parameters = schema(backend.parametersIndex); delete backend.parametersIndex;
        }
        for (const row of payload.models) for (const field of ["resolvedRuntime", "defaults", "engramChoices"]) {
          const key = field + "Index";
          if (!owns(row, key)) continue;
          row[field] = lookup(tables[field], row[key], field === "engramChoices"); delete row[key];
        }
        if (tables.local === true) {
          if (!payload.resources?.byNode?.local) invalid();
          payload.resources = {...payload.resources.byNode.local, ...payload.resources};
        }
        delete payload.sharedCatalog;
      }
      // One generation per section. Keep the original summary for the cheap
      // counts and shortcuts even after the full DTO is available to editors.
      const detailReads = new Map();
      function reconcileCatalogDetails(data) {
        const details = {};
        for (const field of ["recipeStudio", "library"]) {
          const summary = data[field], prior = state.catalogDetails?.[field];
          if (summary?.lazy === true) {
            const stamp = stable([data.studioLive?.instance, data.revision, summary.token, summary.revision, summary.enabled]);
            if (prior?.stamp === stamp) {
              details[field] = field === "recipeStudio" && prior.summary.warning !== summary.warning
                ? { ...prior, summary, value:studioWarning(prior.value, summary) } : prior;
              if (details[field].value) data[field] = details[field].value;
              continue;
            } else details[field] = { summary, stamp, revision:data.revision };
          }
          if (prior !== details[field]) {
            detailReads.get(field)?.controller.abort();
            detailReads.delete(field);
          }
        }
        return details;
      }

      function loadCatalogDetail(field, entry = state.catalogDetails?.[field]) {
        if (disposed || !entry || entry !== state.catalogDetails?.[field] || !catalogSection(state, field)?.lazy) return Promise.resolve(false);
        const existing = detailReads.get(field);
        if (existing) return existing.operation;
        const { summary } = entry, controller = new Abort();
        const read = { controller };
        detailReads.set(field, read);
        // Checking the actual read also covers A → B → A and transports which
        // resolve after abort. Never replace a newer scan or the other section.
        const current = () => !disposed && detailReads.get(field) === read && catalogSection(state, field)?.lazy;
        const publish = (patch, value) => emit({ catalogDetails:{ ...state.catalogDetails, [field]:{ ...state.catalogDetails[field], ...patch } },
          ...(value ? { data:{ ...state.data, [field]:value } } : {}) });
        read.operation = (async () => {
          try {
            if (entry.stale || entry.revision !== state.data.revision) {
              const ok = await refresh();
              if (!current()) return false; // A new summary has its own loader.
              if (!ok || entry.revision !== state.data.revision) throw new Error(t("目录已变化，请重试。"));
            }
            const recipes = field === "recipeStudio";
            const result = recipes ? await request("/recipe-studio", {action:"detail", token:summary.token}, {controller})
              : await request("/library", undefined, {controller});
            if (!current()) return false;
            if (!summary.token || (recipes ? result.studio?.token : result.token) !== summary.token || state.data.revision !== entry.revision) {
              publish({error:t("目录已变化，请重试。"), stale:true});
              return false;
            }
            let value = recipes ? unpackRecipeStudio(result.studio, summary) : result.library;
            const latest = state.catalogDetails[field].summary;
            if (recipes && summary !== latest) value = studioWarning(value, latest);
            if (!recipes && !Array.isArray(value?.entries)) throw new Error(t("服务返回的数据格式无效。"));
            publish({value, error:"", stale:false}, value);
            return true;
          } catch (error) {
            if (current()) publish({error:error.message || t("服务返回的数据格式无效。"), stale:error.status === 409 || entry.stale});
            return false;
          } finally {
            if (detailReads.get(field) === read) detailReads.delete(field);
          }
        })();
        if (entry.error) publish({error:""});
        return read.operation;
      }

      function adopt(payload, epoch = preferenceEpoch) {
        expandCatalog(payload);
        if (!Array.isArray(payload.models) || !Array.isArray(payload.schema)) throw new Error(t("状态响应缺少 models 或 schema。"));
        const newHost = state.data?.studioLive?.instance !== payload.studioLive?.instance;
        // A slow poll started before a successful configure must not roll back
        // its binding or make a subsequent save use the old revision.
        if (!newHost && Number.isSafeInteger(payload.revision) && payload.revision < state.data?.revision) return false;
        if (Array.isArray(payload.sharedModelSchemas)) {
          for (const row of payload.models) if (Number.isSafeInteger(row?.schemaIndex)) {
            const schema = payload.sharedModelSchemas[row.schemaIndex];
            if (!Array.isArray(schema)) throw new Error(t("状态响应缺少 models 或 schema。"));
            row.schema = schema; delete row.schemaIndex;
          }
          delete payload.sharedModelSchemas;
        }
        lastCatalogAt = now();
        if (newHost) {
          opsVersion = preferenceSeen = nodesSeen = -1; logWindows.clear();
          telemetryPeers.clear(); telemetryAbort?.abort(); sample = null;
          for (const timer of previewExpirations.values()) cancel(timer);
          previewExpirations.clear();
        }
        const validModels = mergePreferences(payload.models.filter((model) => model && typeof model.id === "string"), false, epoch);
        const data = { ...payload, models: validModels.filter((model) => model.archived !== true), archivedModels: [...(Array.isArray(payload.archivedModels) ? payload.archivedModels : []), ...validModels.filter((model) => model.archived === true)], schema: payload.schema };
        if (owns(payload, "publishedApi")) data.publishedApi = publishedApiStatus(payload.publishedApi);
        const drafts = { ...state.drafts };
        for (const model of data.models) {
          const next = makeDraft(model), previous = drafts[model.id];
          if (previous && stable(previous.base) === stable(next) && !previous.conflict) continue;
          const editor = state.launchEditors[model.id];
          const pendingScript = (editor?.input != null || editor?.staged) && !sameBinding(previous?.base, next);
          drafts[model.id] = !previous || !dirty(previous) && !pendingScript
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
        if (checking && recipeStamp(data) !== recipeStamp(state.data)) abandonRecipeCheck();
        liveEpoch++;
        const current = state.view.tab === "parameters" && state.view.id;
        const detail = current && visibleModels(data).find(row=>row.id === current);
        const catalogDetails = reconcileCatalogDetails(data);
        emit({ data, catalogDetails, drafts, settingsDraft, selectedBackend:current ? detail ? backendId(detail) : null : selectedBackend,
          selectedId: current ? detail?.id ?? null : selectedId, loading: false, liveError: "", error: state.actionError || "", updatedAt: now(),
          ...(state.view.section === "recipes" && !recipeBook(data) ? { view: { tab: "engines", section: "runtimes", serial: state.view.serial + 1, switchSection: true } } : {}),
          ...(newHost ? {jobs:[],jobLaunchChoices:{},backgroundTasks:null,autoPlans:{},namedPlans:{},presetReview:null} : {}), ...planReset });
        pruneTelemetryPeers();
        if (started && features()) connectEvents();
        if (features() && visible() && !sample) void refreshTelemetry();
        if (planReset && (state.engineSetup.catalog || engineSetupInflight)) void refreshEngineSetup(true);
      }

      function refresh(force = false) {
        if (disposed) return Promise.resolve(false);
        if (inflight && !force) return inflight;
        if (statusAbort) statusAbort.abort();
        const current = ++revision, epoch = preferenceEpoch;
        const controller = new Abort();
        statusAbort = controller;
        const operation = request("/status", undefined, { controller }).then((payload) => {
          if (current !== revision || disposed) return false;
          return adopt(payload, epoch) !== false;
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
          const completed = new Set(state.modelDownloads.jobs.filter(row => row.status === "completed").map(row => row.id));
          const newWeights = state.data?.recipeStudio && jobs.some(job => job?.status === "completed" && !completed.has(job.id));
          setModelDownloads({ jobs: jobs.filter((job) => typeof job?.id === "string" && job.id), listError: null });
          if (newWeights) void refresh();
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
          if (Number.isSafeInteger(plan.expiresAt) && plan.expiresAt <= now()) {
            setModelDownloads({plan:null, actionError:{action, id, message:t("下载预览已失效，请重新预览链接")}});
            return false;
          }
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
            if (!validDownloadPlan(next)) {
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
          if (!disposed && state.modelDownloads.pending === operation) setModelDownloads({ actionError: { ...modelDownloadError(error), ...operation },
            ...(["MODEL_DOWNLOAD_PLAN_EXPIRED", "MODEL_DOWNLOAD_REUSE_CHANGED"].includes(error.code) ? {plan:null} : {}) });
          return false;
        } finally {
          if (!disposed && state.modelDownloads.pending === operation) {
            if (previewing) modelDownloadPreview = null;
            setModelDownloads({ pending: null });
            if (!previewing) void refreshModelDownloads(false);
          }
        }
      }

      // Recipe Studio: short-lived reviews. A click has authority only over the
      // exact view, catalog and review it was rendered with, never a newer plan.
      const recipeExpiry = Symbol("recipe expiry");
      let checking;
      function abandonRecipeCheck() {
        const active = checking;
        if (!active) return;
        checking = null;
        active.wake?.();
        // If the start response is still in flight, the loop will release the
        // handle as soon as it arrives. Lost connections have a Host lease.
        if (active.id) active.release();
      }
      function recipeCheckCommand(rendered, command) {
        const active = checking;
        if (!active || !rendered || active.id !== rendered.id || rendered !== state.recipeCheck || active.command ||
            !["cancel", ...(rendered.status === "paused" ? ["resume"] : rendered.status === "running" ? ["pause"] : [])].includes(command)) return false;
        active.command = command;
        emit({recipeCheck:{...rendered, command}});
        active.wake?.();
        return true;
      }
      async function checkedPreview(input, token, current, stale, expired) {
        const send = command => request("/recipe-studio", {action:"preview-task", token, taskId:active.id, command});
        let released = false;
        const active = checking = {release() {
          if (released || !active.id) return;
          released = true;
          void send("cancel").catch(() => {});
        }};
        try {
          const start = await request("/recipe-studio", {...input, action:"preview-start", token});
          if (typeof start.task?.id !== "string" || !start.task.id) throw new Error(t("服务返回的数据格式无效。"));
          active.id = start.task.id;
          while (checking === active && current() && !stale()) {
            // Serialize commands behind the current poll. A pause racing a
            // completed hash must never steal a deployment review or start one.
            const command = active.command || "status";
            const result = await send(command);
            if (checking !== active || !current() || stale()) break;
            const task = result.task;
            if (task?.id !== active.id) throw new Error(t("服务返回的数据格式无效。"));
            if (command === "cancel" && task.status === "cancelled") { released = true; return null; }
            if (command === "status" && task.status === "completed") {
              released = true;
              return active.command === "cancel" ? null : result;
            }
            if (command !== "status") active.command = null;
            if (active.command || ["failed", "completed"].includes(task.status) && command !== "status") continue;
            if (!["preparing", "running", "pausing", "resuming", "paused", "finalizing"].includes(task.status) ||
                (task.status !== "preparing" && (!Number.isSafeInteger(task.bytesDone) || !Number.isSafeInteger(task.bytesTotal) ||
                  task.bytesTotal <= 0 || task.bytesDone < 0 || task.bytesDone > task.bytesTotal))) throw new Error(t("服务返回的数据格式无效。"));
            const last = state.recipeCheck;
            if (last?.id !== task.id || last.status !== task.status || last.bytesDone !== task.bytesDone || last.command) emit({recipeCheck:task});
            if (active.command || checking !== active) continue;
            await new Promise(resolve => {
              const timer = later(resolve, task.status === "paused" ? 5000 : ["preparing","pausing","resuming"].includes(task.status) ? 200 : 900);
              active.wake = () => { cancel(timer); resolve(); };
            });
            active.wake = null;
          }
          throw new Error(expired);
        } finally {
          active.release();
          if (checking === active) checking = null;
          if (state.recipeCheck?.id === active.id) emit({recipeCheck:null});
        }
      }
      function resetRecipeTask() {
        abandonRecipeCheck();
        if (previewExpirations.has(recipeExpiry)) cancel(previewExpirations.get(recipeExpiry));
        previewExpirations.delete(recipeExpiry);
        emit({ recipeTask: {}, recipeCheck:null, curated:null });
      }
      function closeCurated(rendered = state) {
        if (disposed || !state.curated || rendered.curated !== state.curated) return false;
        emit({curated:null});
        return true;
      }
      function currentMarket(rendered) {
        const stamp = curatedStamp(state.data);
        return canNavigate() && state.view === rendered.view && state.view.tab === "parameters" && !state.view.id &&
          state.view.section === "models" && !state.busy && !state.recipeTask?.pending && state.recipeTask === rendered.recipeTask &&
          state.curated === rendered.curated && !state.curated?.pending && !catalogSection(state, "recipeStudio")?.lazy &&
          stamp && stamp === curatedStamp(rendered.data);
      }
      async function readCurated(rendered, online = false) {
        if (!currentMarket(rendered)) return false;
        const catalog = state.curated?.catalog;
        if (online && (!catalog || catalog.warning || state.curated.conflict)) return false;
        const action = online ? "curated-refresh" : "curated", token = state.data.recipeStudio.token;
        const stamp = curatedStamp(state.data), active = {stamp, catalog, pending:action, conflict:state.curated?.conflict};
        const controller = curatedRequest = new Abort();
        const current = () => !disposed && state.curated === active && state.view === rendered.view;
        emit({curated:active});
        try {
          const result = await request("/recipe-studio", {action, token}, {controller, timeoutMs:30000});
          if (!current()) return false;
          const next = result.curated;
          if (controller.signal.aborted || !validCurated(next)) throw new Error();
          const changes = online && !next.warning ? curatedChanges(catalog, next) : null;
          emit({curated:{stamp, catalog:next, changes}});
          return true;
        } catch (error) {
          if (!current()) return false;
          if (error.code === "OPERATOR_AUTH" || [401, 403].includes(error.status)) {
            emit({curated:{stamp, operator:true}});
          } else if (["RECIPE_STALE", "RECIPES_UNAVAILABLE"].includes(error.code)) {
            // Remove old links immediately. Don't submit another request with
            // the same obsolete token while the new status is in flight.
            const waiting = {stamp, pending:"curated"};
            emit({curated:waiting});
            await refresh(true);
            if (state.curated === waiting) emit({curated:{stamp, stale:true}});
          } else {
            // A damaged or superseded cache requires a new local read. Keep
            // the last display, but don't match deployments against it.
            const conflict = ["CURATED_STALE", "CURATED_STORAGE"].includes(error.code) || Boolean(catalog && !online);
            emit({curated:{stamp, catalog, error:true, conflict}});
          }
          return false;
        } finally {
          if (curatedRequest === controller) curatedRequest = null;
        }
      }
      function openCuratedTarget(rendered, entry, id) {
        if (!currentMarket(rendered) || !state.curated?.catalog?.entries.includes(entry) ||
            !curatedTemplate(state, entry)?.targets.includes(id) || !entry.targets.includes(id)) return false;
        return navigate("deployments", "plans", id);
      }
      async function recipeAction(rendered, input, selectedPreset) {
        const studio = state.data?.recipeStudio, prior = rendered.recipeTask, { action } = input;
        const reading = ["preview", "download", "export"].includes(action);
        const committing = action === "apply" || action === "download-start";
        const sameView = () => !disposed && state.view === rendered.view;
        if (!sameView() || state.curated || rendered.curated || state.view.tab !== "parameters" || state.view.id || state.view.section !== "models" || !canNavigate() ||
            state.busy || prior !== state.recipeTask || prior?.pending || !studio?.token || studio.lazy || rendered.data?.recipeStudio?.lazy ||
            (!studio.enabled && !["associate", "separate"].includes(action))) return false;
        const token = studio.token, stale = () => recipeStamp(rendered.data) !== recipeStamp(state.data);
        const expired = t("预览已过期或配置已变化。请重新预览。");
        if (stale() || (committing && (!prior?.plan || prior.expired || !currentRecipeReview(state, prior) ||
            prior.plan.expiresAt <= now() || (action === "apply"
              ? prior.action !== "preview" || input.planId !== prior.plan.planId || typeof input.start !== "boolean" || input.start && prior.plan.canStart !== true
              : prior.action !== "download" || input.planId !== prior.plan.id)))) {
          emit({recipeTask:{action,error:expired}}); return false;
        }
        if (["download", "download-start"].includes(action) && !managedDirectoryReady(state)) return false;
        const task = { action, pending:true, ...(committing ? {plan:prior.plan, stamp:prior.stamp, selection:prior.selection} : {}) };
        const current = () => sameView() && state.recipeTask === task;
        emit({recipeTask:task});
        try {
          const result = action === "preview" && features()?.recipeChecks === true
            ? await checkedPreview(input, token, current, stale, expired)
            : await request("/recipe-studio", { ...input, token }, {timeoutMs:60000});
          if (disposed) return false;
          if (reading) {
            if (!current()) return false;
            if (stale()) throw new Error(expired);
            if (!result) { emit({recipeTask:{action,notice:t("已取消预览，未创建实例。")}}); return false; }
            const record = {action, stamp:recipeStamp(state.data)};
            if (action === "export") {
              if (result.catalog?.formatVersion !== 2 || !Array.isArray(result.catalog.recipes)) throw new Error(t("服务返回的数据格式无效。"));
              record.catalog = result.catalog;
            } else {
              const {plan} = result;
              const recipe = studio.recipes.find(row => row.key === input.recipeKey);
              if (action === "download") {
                if (!validDownloadPlan(plan)) throw new Error(t("服务未返回含确切大小的下载预览。"));
                const match = recipe?.match;
                if (!match || plan.repo !== match.repo || plan.revision !== match.revision || !plan.files.some(file => file.path === match.filename)) {
                  throw new Error(t("仓库修订与配方不符"));
                }
                record.recipeKey = recipe.key;
              }
              if (action === "preview" && (typeof plan?.planId !== "string" || !plan.planId || !plan.name || !recipe ||
                  plan.recipeId !== recipe.id || plan.backendId !== recipe.backendId || plan.presetId !== input.presetId ||
                  plan.modelId !== input.modelId || (input.runtimeId && plan.runtimeId !== input.runtimeId) ||
                  !Number.isInteger(plan.port) || !plan.options || typeof plan.options !== "object" || Array.isArray(plan.options))) {
                throw new Error(t("服务返回的数据格式无效。"));
              }
              if (!Number.isSafeInteger(plan.expiresAt) || plan.expiresAt <= now()) throw new Error(expired);
              record.plan = plan;
              if (action === "preview") {
                record.selection = input;
                if (!currentRecipeReview(state, record)) throw new Error(expired);
              }
              if (previewExpirations.has(recipeExpiry)) cancel(previewExpirations.get(recipeExpiry));
              previewExpirations.set(recipeExpiry, later(() => {
                previewExpirations.delete(recipeExpiry);
                if (state.recipeTask === record) emit({recipeTask:{expired:true}});
              }, plan.expiresAt - now()));
            }
            emit({recipeTask:record}); return true;
          }
          if (action === "download-start") {
            const {job} = result;
            if (typeof job?.id !== "string" || !job.id) throw new Error(t("服务未返回有效的下载任务。"));
            // Remember only public IDs for the return trip; never retain a
            // pasted URL, credentials or a permission to deploy after download.
            const history = (state.modelDownloads.recipeHistory || []).filter(item => item.jobId !== job.id);
            setModelDownloads({jobs:[job,...state.modelDownloads.jobs.filter(row => row.id !== job.id)],
              recipeHistory:[{jobId:job.id, recipeKey:prior.recipeKey, presetId:selectedPreset}, ...history.slice(0,31)]});
          } else if (result.ok !== true || action === "apply" && !result.id) throw new Error(t("服务返回的数据格式无效。"));
          if (action === "apply" && result.job) acceptJobs([result.job]);
          const refreshed = await refresh(true);
          if (disposed) return false;
          // A completed write is never retried, even if reloading the catalog failed.
          const notice = action === "apply" ? [t("已创建独立实例，原实例保留。"), result.job ? t("启动请求已提交，请查看任务状态。") : "",
            result.warning && messageText(result.warning)].filter(Boolean).join(" ") : action === "download-start" ? t("下载任务已提交。") :
            ["associate", "separate"].includes(action) ? t("已更新模型分组，文件未移动。") : t("配方来源已更新。");
          if (current()) {
            emit({recipeTask:{action,notice}});
            if (action === "download-start") navigate("parameters", "downloads", result.job.id);
            if (action === "apply" && refreshed) {
              useReviewedSettings(result.id);
              openModel(result.id);
            }
          }
          if (!sameView() || !refreshed) emit({notice});
          return true;
        } catch (error) {
          if (current()) emit({recipeTask:{action,error:error.message}});
          else if (!reading && !disposed) emit({error:error.message, actionError:error.message});
          if (error.status === 409 || !reading) await refresh(true);
          return false;
        }
      }
      // End Recipe Studio controller.

      function adoptDeployments(payload, epoch = preferenceEpoch) {
        if (!payload || !Array.isArray(payload.models)) throw new Error(t("部署响应缺少 models 数组。"));
        lastDeploymentRefresh = now();
        if (payload.refreshing && !payload.lastUpdatedAt && !payload.models.length) {
          emit({deploymentsLoading:true, deploymentsError:""});
          if (deploymentsWatchers) defer("deployment-warmup", () => deploymentsWatchers && refreshDeployments(), 1000);
          return;
        }
        const seen = new Set();
        const models = mergePreferences(payload.models.filter((model) => model && typeof model.id === "string" && model.id && !seen.has(model.id) && seen.add(model.id)), true, epoch);
        const topology = payload.topology || {};
        emit({ deployments: { ...payload, models, topology: { ...topology, nodes: Array.isArray(topology.nodes) ? topology.nodes.filter((node) => node && typeof node === "object") : [], links: Array.isArray(topology.links) ? topology.links.filter((link) => link && typeof link === "object") : [] } },
          deploymentsLoading: Boolean(payload.refreshing), deploymentsError: payload.refreshError?.message || (payload.stale ? t("部署状态需要重新核验。") : ""),
          deploymentsUpdatedAt: Date.parse(payload.lastUpdatedAt) || now() });
      }

      function refreshDeployments(force = false) {
        if (disposed || (!force && state.deploymentsSupported === false)) return Promise.resolve(false);
        if (deploymentsInflight && !force) return deploymentsInflight;
        deploymentsAbort?.abort();
        const current = ++deploymentsRevision, controller = new Abort(), epoch = preferenceEpoch;
        deploymentsAbort = controller;
        if (!state.deployments || force) emit({ deploymentsLoading: true });
        const fast = features()?.deployments;
        const path = fast ? "/deployments/live" + (force ? "?fresh=1" : "") : "/deployments";
        const operation = request(path, undefined, { controller, timeoutMs: fast && force ? 45000 : 15000 }).then((payload) => {
          if (disposed || current !== deploymentsRevision) return false;
          adoptDeployments(payload, epoch);
          if (state.deploymentsSupported !== true) emit({ deploymentsSupported: true });
          return true;
        }).catch((error) => {
          if (disposed || current !== deploymentsRevision) return false;
          const unsupported = error.status === 404 || error.status === 405;
          emit({ deploymentsLoading: false, deploymentsSupported: unsupported ? false : state.deploymentsSupported, deploymentsError: unsupported ? "" : error.message || t("无法读取多机部署状态。") });
          return false;
        }).finally(() => { if (current === deploymentsRevision) deploymentsInflight = null; });
        deploymentsInflight = operation;
        return operation;
      }

      const deploymentModel = (id) => state.deployments?.models.find((model) => model.id === id);
      const deploymentAvailable = (id) => state.deploymentsSupported === true && !state.deploymentsError && (!id || !deploymentModel(id)?.actionsDisabled);

      function setDeploymentLaunch(id, patch, other = {}) {
        const previous = state.deploymentLaunchEditors[id];
        emit({ ...other, deploymentLaunchEditors: { ...state.deploymentLaunchEditors, [id]: { ...previous, ...patch } } });
      }

      function cancelDeploymentLaunch(id) {
        const controller = deploymentLaunchRequests.get(id);
        deploymentLaunchRequests.delete(id);
        controller?.abort();
      }

      async function deploymentLaunchAction(id, operation) {
        const model = deploymentModel(id), editor = state.deploymentLaunchEditors[id];
        if (disposed || busyForTarget(state, id, "deployment") || !deploymentAvailable(id) || !hasDeploymentLaunchEditor(model) || !editor?.open || editor.pending) return false;
        const options = operation === "options";
        const preview = operation === "preview";
        const save = operation === "save";
        const start = operation === "start";
        if (editor.variant && (save || start) || !options && editor.binding && editor.binding !== variantBinding(model)) return false;
        if (start && (presetChoice(state, id, true) || waitingForChoice(state, id, true))) return false;
        if (!options && (!editor.config || editor.stale || (!preview && !editor.config.editable))) return false;
        const review = options ? null : deploymentLaunchReview(launchEditing(editor), model);
        if (review && !review.input) return false;
        if (save && !review.dirty) return false;
        if (start && (review.dirty || !review.current || !deploymentLaunchStartAllowed(model))) return false;

        const controller = new Abort();
        deploymentLaunchRequests.set(id, controller);
        const busy = save || start ? { type: "deployment:launch-" + operation, id } : null;
        if (busy) setTargetBusy("deployment", id, busy);
        setDeploymentLaunch(id, { pending: operation, error: "", notice: "" });
        const current = () => !disposed && deploymentLaunchRequests.get(id) === controller;
        try {
          const input = options ? {} : start ? { fingerprint: editor.preview.fingerprint } : review.input;
          const result = start && features()?.jobs ? await submitOperation("deployment", id, "start", input)
            : await request("/deployments/launch", { action: operation, id, ...input }, { controller, long: start, timeoutMs: preview ? 60000 : undefined });
          if (!current()) return false;
          if (options || save) {
            const next = deploymentLaunchOptions(result, id);
            let nextPreview = save && editor.preview ? { ...editor.preview, key: null } : null;
            if (!result.editable && owns(result, "command")) {
              nextPreview = deploymentLaunchPreview(result, id, deploymentLaunchReview(next, model).key, false);
            }
            setDeploymentLaunch(id, { ...next, stale: false, preview: nextPreview, binding: variantBinding(model),
              variant: editor.variant && next.config.editable ? { draft: next.draft } : null,
              notice: save ? t("启动配置已保存。请核对已保存版本的命令预览。") : "" });
            if (save) await afterDeploymentChange();
          } else if (preview) {
            const commandPreview = deploymentLaunchPreview(result, id, review.key, true);
            if (result.revision !== review.input.revision) {
              setDeploymentLaunch(id, { stale: true });
              return false;
            }
            setDeploymentLaunch(id, { preview: commandPreview });
          } else if (start) {
            if (result.id !== id || result.ok !== true || typeof result.status !== "string" || !result.status) {
              throw new Error(t("服务未确认应用部署启动配置，请刷新部署状态。"));
            }
            setDeploymentLaunch(id, { preview: { ...editor.preview, key: null }, notice: t("已提交启动配置，执行结果以部署状态为准。") });
            await afterDeploymentChange();
          }
          return true;
        } catch (error) {
          if (current()) {
            const stale = error.code === "DEPLOYMENT_LAUNCH_CHANGED" || !options && error.status === 409 && !error.code;
            const expired = error.code === "DEPLOYMENT_PREVIEW_REQUIRED" && editor.preview;
            setDeploymentLaunch(id, { error: error.message, ...(stale ? { stale: true } : {}),
              ...(expired ? { preview: { ...editor.preview, key: null } } : {}) });
          }
          return false;
        } finally {
          if (current()) {
            deploymentLaunchRequests.delete(id);
            setDeploymentLaunch(id, { pending: null });
            if (busy) setTargetBusy("deployment", id, null);
          }
        }
      }

      function setDeploymentLaunchOpen(id, open, { variant, expected } = {}) {
        const editor = state.deploymentLaunchEditors[id], model = deploymentModel(id);
        const switching = open && variant !== undefined && Boolean(editor?.variant) !== variant;
        if (disposed || expected && expected !== editor || Boolean(editor?.open) === open && !switching) return false;
        if (open) {
          if (busyForTarget(state,id,"deployment") || !deploymentAvailable(id) || !hasDeploymentLaunchEditor(model)) return false;
          if (switching && (editor?.pending || variant && (hasFixedDeploymentLaunch(model, editor) || editor?.stale ||
              editor?.config && (!editor.config.editable || editor.binding !== variantBinding(model)) ||
              multiUnavailable(state) || presetAccess(state, model, true).manageDisabled))) return false;
          setDeploymentLaunch(id, { open: true, ...(switching && {
            variant: variant ? { draft: editor?.draft } : null, preview: null, notice: "", error: "",
          }) });
          return editor?.config ? true : deploymentLaunchAction(id, "options");
        }
        if (editor?.pending === "save" || editor?.pending === "start") return false;
        if (editor?.pending?.endsWith("-preset")) return false;
        cancelDeploymentLaunch(id);
        setDeploymentLaunch(id, { open: false, pending: null });
        return true;
      }

      function editDeploymentLaunch(id, update, expected) {
        const editor = state.deploymentLaunchEditors[id], model = deploymentModel(id);
        if (disposed || expected && expected !== editor || busyForTarget(state,id,"deployment") || !deploymentAvailable(id) || !hasDeploymentLaunchEditor(model) || !editor?.open || !editor.config?.editable ||
            editor.pending && editor.pending !== "preview" || editor.variant && (editor.stale || multiUnavailable(state) ||
              hasFixedDeploymentLaunch(model, editor) || deploymentOperating(model) || editor.binding !== variantBinding(model))) return false;
        const current = launchEditing(editor).draft;
        const draft = update(current, editor.config.fields);
        if (draft === current) return false;
        cancelDeploymentLaunch(id);
        setDeploymentLaunch(id, { ...(editor.variant ? { variant: { ...editor.variant, draft } } : { draft }), pending: null, error: "", notice: "" });
        return true;
      }

      function restoreDeploymentLaunchDefaults(id) {
        const editor = state.deploymentLaunchEditors[id];
        if (!editor?.config?.defaults || editor.stale || deploymentOperating(deploymentModel(id))) return;
        editDeploymentLaunch(id, (draft) => deploymentLaunchDefaultDraft(draft, editor.config));
      }

      async function deploymentPreset(id, operation, name, updatedAt, expected) {
        const model = deploymentModel(id), editor = state.deploymentLaunchEditors[id];
        if (disposed || busyForTarget(state,id,"deployment") || !deploymentAvailable(id) || !hasDeploymentLaunchEditor(model) || !editor?.open ||
            !editor.config?.editable || editor.pending || editor.stale || deploymentOperating(model)) return false;
        const save = operation === "save-preset", load = operation === "load-preset";
        if (!save && !load && operation !== "delete-preset") return false;
        const access = presetAccess(state, model, true);
        const existing = access.presets.find((row) => row.name === name);
        if (expected && editor !== expected || editor.variant && (!expected || access.manageDisabled || multiUnavailable(state) ||
            !access.supported || editor.binding !== variantBinding(model) || !variantNameValid(name) ||
            (save ? existing || updatedAt !== undefined || savedPresets(editor.config.presets).some(row => row.name === name)
              : !load || !updatedAt))) return false;
        const review = deploymentLaunchReview(launchEditing(editor), model);
        if (load && existing?.stale) return false;
        if ((!save && !existing) || existing?.updatedAt !== updatedAt) {
          setDeploymentLaunch(id, { error: t("预设已变化，请重新选择。") });
          return false;
        }
        if (save && !review.input) { setDeploymentLaunch(id, { error: review.error }); return false; }
        const requestController = new Abort();
        deploymentLaunchRequests.set(id, requestController);
        const current = () => !disposed && deploymentLaunchRequests.get(id) === requestController;
        setTargetBusy("deployment", id, { id, type: "deployment:" + operation });
        setDeploymentLaunch(id, { pending: operation, error: "", notice: "" });
        try {
          const result = await request("/deployments/launch", { action: operation, id, name, ...(updatedAt ? { updatedAt } : {}),
            ...(save ? review.input : {}) }, { controller: requestController, timeoutMs: 65000 });
          if (!current()) return false;
          if (result.id !== id || !Array.isArray(result.presets) || !load && result.ok !== true) throw new Error(t("未能确认预设操作，请刷新后重试。"));
          const patch = { config: { ...editor.config, presets: result.presets }, preview: null };
          if (load) {
            if (result.revision !== editor.config.revision) throw Object.assign(new Error(t("启动配置已变化，请重新读取。")), { code: "DEPLOYMENT_LAUNCH_CHANGED" });
            if (editor.variant && !result.presets.some(row => samePreset(row, existing) && !row.stale)) throw new Error(t("预设已变化，请重新选择。"));
            const draft = deploymentLaunchOptions({ ...editor.config, ...result }, id).draft;
            if (editor.variant) patch.variant = { draft, source: name };
            else patch.draft = draft;
          } else if (editor.variant && save) {
            if (!result.presets.some(row => row?.name === name && row.updatedAt && !row.stale)) throw new Error(t("未能确认预设操作，请刷新后重试。"));
            patch.variant = null;
          }
          const models = state.deployments.models.map((item) => item.id === id ? { ...item, launchPresets: result.presets } : item);
          setDeploymentLaunch(id, { ...patch, notice: save && editor.variant ? t("已另存「{}」。原草稿已保留，可在卡片预设中选择新方案。", name)
            : save ? t("启动预设已保存 · ") + name : load ? t("预设已载入草稿，尚未启动。") : t("已删除启动预设。") },
            { deployments: { ...state.deployments, models } });
          if (!load) await afterDeploymentChange();
          return true;
        } catch (error) {
          if (current()) {
            setDeploymentLaunch(id, { error: error.message, ...(error.code === "DEPLOYMENT_LAUNCH_CHANGED" ? { stale: true } : {}) });
            if (["LAUNCH_PRESET_STALE", "UNKNOWN_LAUNCH_PRESET"].includes(error.code)) await refreshDeployments(true);
          }
          return false;
        } finally {
          if (current()) { deploymentLaunchRequests.delete(id); setDeploymentLaunch(id, { pending: null }); setTargetBusy("deployment",id,null); }
        }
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
              if (!state.sourceSelectedId && !owns(state.sourceDraft, "fetchJob")) patch.sourceSelectedId = patch.sourceJobs[0]?.id || null;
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
        if (features()?.incrementalLogs && logRequest?.id === id) return;
        const current = (logRevisions.get(id) || 0) + 1;
        logRevisions.set(id, current);
        const delta = features()?.incrementalLogs;
        const previous = delta && logWindows.get(id);
        const controller = new Abort();
        if (delta) logRequest = { id, controller };
        try {
          const query = delta ? "&delta=1&after=" + encodeURIComponent(previous?.cursor || "") + "&remote=" + encodeURIComponent(previous?.remoteCursor || "") : "";
          const payload = await request("/logs?model=" + encodeURIComponent(id) + query, undefined, {controller});
          if (disposed || logRevisions.get(id) !== current) return;
          if (!Array.isArray(payload.logs)) throw new Error(t("日志响应格式无效。"));
          const { status, pid } = payload.remoteProcess ?? {};
          const remoteProcess = ["running", "stopped"].includes(status)
            ? { status, pid: status === "running" && Number.isSafeInteger(pid) && pid > 0 ? pid : null }
            : null;
          const local = previous && !payload.reset ? [...previous.local,...payload.logs.map(text)].slice(-700) : payload.logs.map(text);
          const remote = Array.isArray(payload.remoteLogs) ? payload.remoteLogs : !payload.reset && previous?.remote;
          if (delta) logWindows.set(id, { local, remote, cursor:payload.cursor, remoteCursor:payload.remoteCursor });
          if (delta && previous && !payload.reset && !payload.logs.length && !payload.remoteLogs &&
              stable(state.remoteProcesses[id]) === stable(remoteProcess) && state.logErrors[id] === text(payload.remoteProcessError)) return;
          const lines = [...local];
          if (Array.isArray(remote)) {
            for (const line of remote.slice(-80)) {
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
        } finally { if (logRequest?.controller === controller) logRequest = null; }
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

      async function launchAction(id, operation, { name, expected, forStart = false } = {}) {
        const model = modelById(id), entry = state.drafts[id], editor = state.launchEditors[id];
        if (disposed || !launchAvailable(state.data, model, entry?.value) || busyForTarget(state,id) && !forStart && operation !== "preview") return false;
        if (expected && (!samePreset(expected,model.launchPresets?.find(row=>row.name===name)) || !expected.updatedAt)) {
          setLaunch(id,{error:t("预设已变化，请重新选择。")}); return false;
        }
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
            if (operation !== "preview") deviceRevision(model, entry);
            const schema = modelSchema(state.data,model,entry.value.engineType,entry.value);
            body.patch = sshManagedModel(model) ? buildRemoteModelPatch(entry.value, schema) : buildPatch(entry.value, schema, { includeLaneContexts: false, data: state.data, model });
          }
          if (operation === "parse") body.script = editor.input;
          if (operation === "save-preset") {
            Object.assign(body.patch, modelLanePatch(entry.value));
            body.updatedAt = model.launchPresets?.find((item) => item.name === body.name)?.updatedAt ?? null;
            const script = displayedScript(model, entry, editor);
            if (script) body.script = script;
          }
          if (operation === "delete-preset") {
            if (!expected?.updatedAt) throw new Error(t("预设已变化，请重新选择。"));
            body.updatedAt = expected.updatedAt;
          }
          if (operation === "load-preset" && expected) body.updatedAt = expected.updatedAt;
          const result = await request("/launch", body, { controller, long: sshManagedModel(model) });
          if (disposed || launchRequests.get(id) !== controller) return false;
          if (stable(state.drafts[id]?.value) !== fingerprint) throw new Error(t("可视参数已变化，请重试。"));
          if (operation !== "delete-preset" && (typeof result.script !== "string" || !result.script.trim())) throw new Error(t("服务未返回可用的启动脚本。"));
          if (changesDraft && (!result.patch || typeof result.patch !== "object" || Array.isArray(result.patch))) throw new Error(t("服务未返回解析后的可视参数。"));
          // Older presets predate binding. Unlike parsing argv, restoring one
          // must not carry a different preset's GPU constraint forward.
          const restoreUnbound = operation === "load-preset" && owns(entry.value, "deviceBinding") && !owns(result.patch, "deviceBinding");
          const value = changesDraft ? applyLaunchPatch(entry.value, restoreUnbound ? { ...result.patch, deviceBinding: null } : result.patch) : entry.value;
          const other = changesDraft ? { drafts: { ...state.drafts, [id]: { ...state.drafts[id], value } } } : {};
          if (Array.isArray(result.presets)) other.data = { ...state.data, models: state.data.models.map((row) => row.id === id ? { ...row, launchPresets: result.presets } : row) };
          if (operation === "save-preset") other.notice = t("启动预设已保存 · ") + name.trim();
          setLaunch(id, {
            ...(changesDraft ? { input: null } : {}),
            ...(changesDraft ? { staged: true } : {}),
            ...(operation !== "delete-preset" ? { view: { script: result.script, fingerprint: stable(value) } } : {}),
            notice: { parse: t("已同步可视参数。"), "save-preset": t("已保存启动预设。"), "load-preset": t("已恢复脚本和可视参数。"), "delete-preset": t("已删除启动预设。") }[operation] || "",
          }, other);
          // Preset mutations advance the catalog but return no catalog token.
          if (["save-preset", "delete-preset"].includes(operation) && localDeviceTarget(model) && Number.isSafeInteger(state.data.revision)) await refresh(true);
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
        if (value.laneContexts?.length === 0 && !owns(entry.base, "laneContexts")) delete value.laneContexts;
        const next = { ...entry, value };
        if (entry.credential?.apiKey && connectionOrigin(value.baseUrl) !== connectionOrigin(entry.value.baseUrl)) {
          next.credential = { ...entry.credential, apiKey: "" };
        }
        emit({ drafts: { ...state.drafts, [id]: next } });
        scheduleLaunchPreview(id);
      }

      async function configureModel(id, patch, expectedRevision, activation) {
        const result = await request("/configure", { id, patch, expectedRevision, ...(activation ? { localLaunch: activation.choice } : {}) });
        if (activation) acknowledgeActivation(result, activation);
        if (expectedRevision !== undefined) {
          if (disposed || !Number.isSafeInteger(result.revision) || result.revision <= expectedRevision || state.data.revision > result.revision) {
            throw new Error(t("模型配置已变化，请刷新后重新确认。"));
          }
          // Job-capable hosts defer the next full catalog read. Publish the
          // acknowledged change now, without copying credentials or job state.
          if (state.data.revision === expectedRevision) {
            const { apiKey, ...saved } = patch;
            emit({ data: { ...state.data, revision: result.revision,
              models: models().map(row => row.id === id ? { ...row, ...saved } : row) } });
          }
        }
        return result;
      }

      async function saveDirect(id, activation) {
        const entry = state.drafts[id], editor = state.launchEditors[id];
        if (!entry) throw new Error(t("请先选择模型。"));
        if (launchLocked(editor)) throw new Error(t("请先解析启动脚本，或从可视参数重新生成。"));
        const submitted = copy(entry.value), model = modelById(id);
        const expectedRevision = deviceRevision(model, entry);
        if (endpointKeyNeedsReview(model, entry)) throw new Error(KEY_RECONFIRM.ENDPOINT_KEY_RECONFIRM_REQUIRED);
        const key = endpointModel(submitted) ? credentialPatch(entry.credential) : {};
        const schema = modelSchema(state.data,model,submitted.engineType,submitted);
        const remote = sshManagedModel(model);
        let patch;
        if (remote) {
          patch = { ...buildRemoteModelPatch(submitted, schema), ...modelLanePatch(submitted) };
          if (patch.port === Number(entry.base.port)) delete patch.port;
        } else {
          patch = buildPatch(submitted, schema, { data: state.data, model });
        }
        if (activation) patch.enabled = true;
        // Configure merges fields. A null here is an explicit unbind, not the
        // default for a missing field. Presets and the local draft stay whole.
        const changes = { ...patch, ...key };
        if (sameBinding(entry.base, submitted)) delete changes.deviceBinding;
        const result = await configureModel(id, changes, activation ? activation.revision : expectedRevision, activation);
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
        return result;
      }

      // A single explicit click may switch on exactly the local profile that
      // the user saw. No activation on render, selection, preview or cancel.
      function acknowledgeActivation(result, intent) {
        if (disposed || result?.ok!==true || !Number.isSafeInteger(result.revision)) {
          throw new Error(t("未能确认启用结果，请刷新状态。"));
        }
        // Publish only the inclusion change, never optimistic process state.
        if (state.data?.revision === intent.revision) emit({data:{...state.data,
          models:state.data.models.map(row=>row.id===intent.id ? {...row,enabled:true} : row)}});
        emit({notice:t("已启用此配置，启动结果请查看任务。")});
        if (started) defer("catalog",()=>refresh(),100);
      }
      async function enableForStart(model, intent, extra = {}) {
        const {id} = model;
        const entry = state.drafts[id];
        if (!intent || intent.id !== id || intent.revision !== state.data.revision || !localActivation(modelById(id)) ||
            intent.identity !== modelById(id).launchPreference?.identity || !sameChoice(intent.choice,launchChoice(state,id))) {
          throw new Error(t("模型配置已变化，请刷新后重新确认。"));
        }
        deviceRevision(modelById(id), entry);
        const result = await configureModel(id, {...extra,enabled:true}, intent.revision, intent);
        // Refresh before dispatch, without marking a user's manual edits saved.
        if (state.drafts[id] === entry) {
          const enabled = { ...entry, base:{...entry.base,enabled:true}, value:{...entry.value,enabled:true} };
          emit({drafts:{...state.drafts,[id]:enabled}});
        }
        return result.revision;
      }

      async function startDirect(id, activation) {
        const editor = state.launchEditors[id];
        const model = modelById(id);
        let expectedRevision = deviceRevision(model, state.drafts[id]);
        if (launchAvailable(state.data, model, state.drafts[id]?.value) && (editor?.staged || editor?.input != null)) {
          if (editor.input != null && !await launchAction(id, "parse", { forStart: true })) throw new Error(state.launchEditors[id]?.error || t("启动脚本尚未解析。"));
          let script = displayedScript(model, state.drafts[id], state.launchEditors[id]);
          if (!script && await launchAction(id, "preview", { forStart: true })) script = displayedScript(model, state.drafts[id], state.launchEditors[id]);
          if (!script) throw new Error(state.launchEditors[id]?.error || t("无法生成启动脚本。"));
          if (expectedRevision !== deviceRevision(modelById(id), state.drafts[id])) throw new Error(t("模型配置已变化，请刷新后重新确认。"));
          const draft = state.drafts[id].value;
          const schema = modelSchema(state.data,model,draft.engineType,draft), ssh = sshManagedModel(model);
          const patch = ssh ? buildRemoteModelPatch(draft, schema) : buildPatch(draft, schema, { includeLaneContexts: false, data: state.data, model });
          const lanes = laneContextsChanged(state.drafts[id]);
          if (activation) {
            if (!localActivation(model, draft)) throw new Error(t("请在模型详情中核对部署节点。"));
            expectedRevision = await enableForStart(model,activation,lanes ? modelLanePatch(draft) : {});
            patch.enabled=true;
          } else if (lanes) {
            const saved = await configureModel(id, modelLanePatch(draft), expectedRevision);
            if (expectedRevision !== undefined) expectedRevision = saved.revision;
          }
          if (features()?.jobs) return submitOperation("model", id, "start", { script, patch },expectedRevision);
          await request("/start", { id, script, patch,expectedRevision }, { long: ssh || preparesEngram(draft) });
          return;
        }
        if (dirty(state.drafts[id])) {
          const saved = await saveDirect(id,activation);
          if (activation || expectedRevision !== undefined) expectedRevision = saved.revision;
        } else if (activation) expectedRevision=await enableForStart(model,activation);
        if (features()?.jobs) return submitOperation("model", id, "start",{},expectedRevision);
        await request("/start", { id,expectedRevision }, { long: sshManagedModel(model) || preparesEngram(state.drafts[id]?.value) });
      }

      function setTargetBusy(scope, id, value) {
        if (!features()?.jobs) return emit({ busy: value });
        const targetBusy = { ...state.targetBusy }, key = operationKey(id, scope);
        if (value) targetBusy[key] = value;
        else delete targetBusy[key];
        emit({targetBusy});
      }

      function afterDeploymentChange() {
        if (!features()?.deployments) return refreshDeployments(true);
        defer("deployment-change", () => refreshDeployments(), 60);
      }

      function acceptJobs(incoming, replace = false) {
        if (!Array.isArray(incoming)) return;
        const prior = new Map(state.jobs.map(job => [job.jobId, job]));
        const jobs = replace ? new Map() : new Map(prior);
        const autoPlans = { ...state.autoPlans };
        let updated = false, finished = false;
        for (const job of incoming) {
          if (!job?.jobId || typeof job.id !== "string" || !["model","deployment","node"].includes(job.scope)) continue;
          const old = prior.get(job.jobId);
          if (old && (!activeJob(old) || Date.parse(old.updatedAt) > Date.parse(job.updatedAt))) { jobs.set(job.jobId,old); continue; }
          jobs.set(job.jobId, job);
          if (old && activeJob(old) && !activeJob(job)) finished = true;
          if (job.plan && old && !old.plan && job.plan.mode === "auto" && job.plan.id === job.id) {
            const deployment = job.scope === "deployment", model = launchRow(state, job.id, deployment);
            if (model && presetChoice(state, job.id, deployment)?.mode === "auto") {
              const key = presetKey(job.id, deployment);
              autoPlans[key] = { plan: job.plan, identity: model.launchPreference?.identity, checkedAt: now(), submitted: true };
              updated = true;
            }
          }
        }
        const rows = [...jobs.values()].sort((a,b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
        if (stable(rows) !== stable(state.jobs)) {
          const jobLaunchChoices = Object.fromEntries(Object.entries(state.jobLaunchChoices).filter(([id])=>jobs.has(id)));
          emit({ jobs: rows, jobLaunchChoices, ...(updated ? { autoPlans } : {}) });
        }
        if (finished) {
          defer("catalog", () => refresh(), 120);
          if (deploymentsWatchers) defer("deployment-change", () => refreshDeployments(), 80);
        }
      }

      async function submitOperation(scope, id, operation, params = {}, expectedRevision) {
        const revision = expectedRevision ?? state.data?.revision;
        const requestId = runtime.randomUUID?.() || globalThis.crypto?.randomUUID?.();
        if (!requestId) throw new Error(t("无法创建安全请求标识，请刷新页面后重试。"));
        const previous = ++liveEpoch;
        let job;
        try {
          const response = await request("/operations", { scope, id, operation, requestId, params, expectedRevision }, { timeoutMs: 12000 });
          job = response.job;
        } catch (error) {
          // A missing acknowledgement is NOT permission to run it a second time.
          if (error.status || disposed) throw error;
          const snapshot = await request("/operations").catch(() => null);
          job = snapshot?.jobs?.find(item => item.requestId === requestId);
          if (!job) throw new Error(t("暂未收到任务回执，请先检查任务和模型状态，勿重复提交。"));
        }
        if (disposed || !job?.jobId || job.requestId !== requestId || job.scope !== scope || job.id !== id || job.operation !== operation) {
          throw new Error(t("任务身份不匹配，请刷新状态。"));
        }
        liveEpoch = Math.max(previous,liveEpoch) + 1;
        acceptJobs([job]);
        if (operation.startsWith("start")) {
          const launch = { scope, id, revision, mode:operation === "start-auto" ? "auto" : operation === "start-preset" ? "preset" : "manual" };
          if (launch.mode === "preset") { launch.name = params.name; launch.updatedAt = params.updatedAt; }
          emit({jobLaunchChoices:{...state.jobLaunchChoices,[job.jobId]:launch}});
        }
        if (started) defer("live", refreshLive, 100);
        return {ok:true,id,status:operation === "stop" ? "stopping" : "starting",job};
      }

      async function cancelOperation(jobId) {
        const job = state.jobs.find(row => row.jobId === jobId);
        if (!job?.cancellable || !activeJob(job) || disposed) return false;
        try {
          const result = await request("/operations", {action:"cancel", jobId});
          if (result.job?.jobId !== jobId) throw new Error(t("任务身份不匹配，请刷新状态。"));
          ++liveEpoch; acceptJobs([result.job]); return true;
        } catch (error) {
          emit({jobErrors:{...state.jobErrors,[jobId]:error.message}});
          defer("live", refreshLive); return false;
        }
      }

      function setRemoteInventory(node, patch) {
        const previous = remoteInventoryFor(state, node);
        const inventory = { ...previous, scope: remoteInventoryScope(node), ...patch };
        emit({ remoteInventories: { ...state.remoteInventories, [node.id]: inventory } });
      }

      async function remoteInventoryAction(id, operation, perform) {
        if (busyForTarget(state,id,"node") || disposed) return false;
        const node = state.data?.nodes?.find((item) => item.id === id);
        if (!remoteInventorySupported(node) || node.enabled === false) return false;
        setTargetBusy("node", id, { type: "node:" + operation, id });
        setRemoteInventory(node, { error: "" });
        try {
          await perform(node);
          return true;
        } catch (error) {
          setRemoteInventory(node, { error: error.message || t("远端节点操作失败。") });
          return false;
        } finally {
          setTargetBusy("node", id, null);
        }
      }

      async function action(type, id, perform, notice, scope = "status", presetName) {
        const deployment = scope === "deployment";
        const exitPolicy = type === "deployment:set-exit-policy";
        const target = features()?.jobs && operationBusyKey(type, id, deployment);
        if (disposed || state.busy || target && !exitPolicy && busyForTarget(state,id,target) && !(type === "stop" && canCancelConversion(state,id))) return false;
        if (target === "model" && ["start","preset"].includes(type)) {
          const selected = modelById(id);
          if (selected && !distributedProfile(selected) && backendVisible(state.data,backendId(selected))) emit({selectedId:id,selectedBackend:backendId(selected)});
        }
        const busy = { type, id, ...(presetName ? { presetName } : {}) };
        if (target) setTargetBusy(target,id,busy);
        emit({ ...(!target ? {busy} : {}), ...(deployment ? { deploymentNotice: "", deploymentActionErrors: { ...state.deploymentActionErrors, [id]: "" } } : { notice: "", error: "", actionError: "" }) });
        try {
          const receipt = await perform();
          // An exit policy write invalidates the revision for the next toggle.
          // Keep the switch locked until we have requested a fresh snapshot.
          if (features()?.jobs && target && !exitPolicy) {
            if (deployment) afterDeploymentChange();
            else if (!["start","stop","convert","preset","node:probe"].includes(type)) defer("catalog", () => refresh(true));
          } else if (deployment) {
            const refreshed = await refreshDeployments(true);
            if (exitPolicy && (!refreshed || multiUnavailable(state) || deploymentModel(id)?.stopWithPlugin !== receipt.stopWithPlugin)) {
              notice += t("列表尚未核对最新设置，请刷新。");
              const rows = state.deployments?.models;
              if (rows) emit({ deployments: { ...state.deployments, models: rows.map(row => row.id !== id ? row :
                { ...row, stopWithPlugin: receipt.stopWithPlugin, catalogRevision: "", actionsDisabled: true, exitPolicyEditable: false }) } });
            }
          }
          else { await refresh(true); if (logModel) await refreshLogs(logModel); }
          emit(deployment ? { deploymentNotice: notice } : { notice });
          return true;
        } catch (error) {
          const message = error.message || t("操作失败，请重试。");
          emit(deployment ? { deploymentActionErrors: { ...state.deploymentActionErrors, [id]: message } } : { error: message, actionError: message });
          if (exitPolicy && error.status === 409) await refreshDeployments(true);
          return false;
        } finally { if (target) setTargetBusy(target,id,null); else emit({ busy: null }); }
      }

      function setPreferenceStatus(key, value, extra = {}) {
        emit({ ...extra, preferenceStatus: { ...state.preferenceStatus, [key]: value } });
      }

      function persistChoice(id, deployment, operation, choice) {
        const key = presetKey(id, deployment), scope = deployment ? "deployment" : "model";
        const initial = launchRow(state, id, deployment)?.launchPreference;
        const identity = initial?.identity;
        const previous = preferenceWrites.get(key);
        // Serialize writes per card. Keyboard navigation can change a selection
        // again before the preceding save returns. Never write a script or key.
        const run = async () => {
          if (disposed) return false;
          try {
            const source = launchRow(state, id, deployment), revision = source?.launchPreference?.revision;
            if (!revision || source.launchPreference.identity !== identity) throw new Error(t("暂时无法保存启动偏好。"));
            const body = { scope, id, action: operation, revision, ...(choice ? { choice } : {}) };
            const reply = await request("/launch/preferences", body);
            if (disposed) return false;
            if (!reply.ok || reply.id !== id || reply.scope !== scope || !reply.preference?.revision || reply.preference.identity !== identity ||
                launchRow(state, id, deployment)?.launchPreference?.identity !== identity) throw new Error(t("保存启动偏好失败，请刷新后重试。"));
            const field = deployment ? "deployments" : "data", preference = reply.preference;
            const updated = { ...state[field], models: state[field].models.map(m => m.id === id ? { ...m, launchPreference: preference } : m) };
            preferenceVersions.set(key, { epoch: ++preferenceEpoch, value: preference });
            const patch = { [field]: updated };
            if (preferenceWrites.get(key) === write) {
              if (operation === "clear-default") {
                const choices = { ...state.presetChoices };
                delete choices[key]; patch.presetChoices = choices; patch.presetReview = null;
              }
              setPreferenceStatus(key, {}, patch);
            } else emit(patch);
            return true;
          } catch (error) {
            if (disposed) return false;
            if (error.status === 409 || error.status === 404) await (deployment ? refreshDeployments(true) : refresh(true));
            if (preferenceWrites.get(key) === write) setPreferenceStatus(key, { error: error.message, operation, choice, identity, revision: initial?.revision });
            return false;
          } finally {
            if (preferenceWrites.get(key) === write) preferenceWrites.delete(key);
          }
        };
        const write = (previous || Promise.resolve()).then(run);
        preferenceWrites.set(key, write);
        setPreferenceStatus(key, { pending: operation });
        return write;
      }

      function setLaunchDefault(id, deployment, clear = false) {
        const model = launchRow(state, id, deployment);
        if (disposed || busyForTarget(state,id,deployment?"deployment":"model") || !model?.launchPreference?.revision || waitingForChoice(state, id, deployment)) return false;
        const access = presetAccess(state, model, deployment);
        if (clear) {
          if (!model.launchPreference.default) return false;
          return persistChoice(id, deployment, "clear-default");
        }
        if (access.choice && !access.selected) return false;
        return persistChoice(id, deployment, "set-default", launchChoice(state, id, deployment));
      }

      function retryPreference(id, deployment, failed) {
        const saved = launchRow(state, id, deployment)?.launchPreference;
        if (disposed || state.busy || !failed?.error || failed !== prefStatus(state, id, deployment) || !saved ||
            failed.identity !== saved.identity || failed.revision !== saved.revision ||
            failed.choice && !sameChoice(launchChoice(state, id, deployment), failed.choice)) return false;
        return persistChoice(id, deployment, failed.operation, failed.choice);
      }

      // Selection only remembers a reference. Neither a preference write nor a
      // background status refresh can enter the launch path.
      function selectCardPreset(id, deployment, selected) {
        const model = deployment ? deploymentModel(id) : modelById(id);
        if (disposed || busyForTarget(state,id,deployment?"deployment":"model") || !model || (!deployment && deploymentKey(model))) return false;
        const access = presetAccess(state, model, deployment);
        if (access.changing || prefStatus(state, id, deployment)?.pending && prefStatus(state, id, deployment).pending !== "select") return false;
        const key = presetKey(id, deployment), presetChoices = { ...state.presetChoices };
        let choice;
        if (selected?.mode === "auto" && model.launchAuto) choice = autoChoice;
        else if (selected == null || selected?.mode === "manual") choice = manualChoice;
        else {
          const row = access.presets.find(item => samePreset(item, selected));
          if (!row?.updatedAt || row.stale) return false;
          choice = { mode: "preset", name: row.name, updatedAt: row.updatedAt };
        }
        const keepPreview = sameChoice(choice, launchChoice(state,id,deployment));
        presetChoices[key] = { choice, identity: model.launchPreference?.identity };
        if (keepPreview) {
          emit({presetChoices,presetReview:null});
          return model.launchPreference?.revision ? persistChoice(id,deployment,"select",choice) : true;
        }
        automaticRequests.get(key)?.abort();
        automaticRequests.delete(key);
        namedRequests.get(key)?.abort(); namedRequests.delete(key);
        const namedPlans = { ...state.namedPlans }; delete namedPlans[key];
        const autoPlans = { ...state.autoPlans }; delete autoPlans[key];
        emit({ presetChoices, presetReview: null, autoPlans, namedPlans });
        return model.launchPreference?.revision ? persistChoice(id, deployment, "select", choice) : true;
      }

      function setAutoPlan(key, value) {
        emit({ autoPlans: { ...state.autoPlans, [key]: value } });
      }

      function expirePreflight(field, key, record) {
        if (previewExpirations.has(key)) cancel(previewExpirations.get(key));
        previewExpirations.set(key, later(() => {
          previewExpirations.delete(key);
          if (state[field][key] === record) emit({[field]:{...state[field],[key]:{...record,expired:true}},presetReview:null});
        }, 30000));
      }

      async function previewNamed(id) {
        const model = deploymentModel(id), key = presetKey(id,true);
        if (disposed || !deploymentAvailable(id) || !model?.launchNamedPreview || busyForTarget(state,id,"deployment") || namedRequests.has(key)) return false;
        const {choice,selected} = presetAccess(state,model,true);
        if (choice?.mode !== "preset" || !selected) return false;
        const {name,updatedAt} = selected, controller = new Abort(), identity = model.launchPreference?.identity, revision = state.data?.revision;
        const update = patch => emit({ namedPlans: { ...state.namedPlans, [key]: {name,updatedAt,identity,...patch} } });
        const current = () => !disposed && namedRequests.get(key) === controller && deploymentModel(id) && samePreset(presetChoice(state,id,true),choice) &&
          deploymentModel(id)?.launchPreference?.identity === identity && samePreset(presetAccess(state,deploymentModel(id),true).selected, choice);
        namedRequests.set(key,controller); update({pending:true});
        try {
          const plan = await request("/deployments/launch", {id,action:"preview-preset",name,updatedAt}, {controller,timeoutMs:90000});
          if (!current()) return false;
          if (plan.id!==id || plan.mode!=="preset" || !plan.values || typeof plan.values!=="object") throw new Error(t("未能读取预设方案。"));
          update({plan,checkedAt:now(),revision});
          expirePreflight("namedPlans",key,state.namedPlans[key]); return true;
        } catch (error) { if(current()) update({error:error.message}); return false; }
        finally { if(namedRequests.get(key)===controller) namedRequests.delete(key); }
      }

      async function previewAutomatic(id, deployment) {
        const model = launchRow(state, id, deployment), key = presetKey(id, deployment);
        if (disposed || busyForTarget(state,id,deployment?"deployment":"model") || !model?.launchAuto || !presetAccess(state, model, deployment).automatic || automaticRequests.has(key)) return false;
        const identity = model.launchPreference?.identity, revision = state.data?.revision;
        const controller = new Abort(); automaticRequests.set(key, controller);
        const current = () => !disposed && automaticRequests.get(key) === controller &&
          launchRow(state, id, deployment)?.launchPreference?.identity === identity && launchChoice(state, id, deployment).mode === "auto";
        setAutoPlan(key, { pending: true, identity, revision });
        try {
          const plan = await request(deployment ? "/deployments/launch" : "/launch", { action: "preview-auto", id }, { controller, timeoutMs: 90000 });
          if (!current()) return false;
          if (state.data?.revision!==revision) {
            setAutoPlan(key,{identity,revision,expired:true,error:t("配置已更新，请重新估算。")});
            return false;
          }
          if (plan.id !== id || plan.mode !== "auto" || !plan.values || typeof plan.values !== "object" || Array.isArray(plan.values)) {
            throw new Error(t("未能读取自动方案，请重新估算。"));
          }
          setAutoPlan(key, { plan, identity, checkedAt: now(),revision });
          if (deployment) expirePreflight("autoPlans",key,state.autoPlans[key]);
          return true;
        } catch (error) {
          if (current()) setAutoPlan(key, { error: error.message, identity });
          return false;
        } finally { if (automaticRequests.get(key) === controller) automaticRequests.delete(key); }
      }

      function startCardPreset(id, deployment, origin, approval, activation = approval?.activation) {
        const sourceView=state.view;
        const model = deployment ? deploymentModel(id) : modelById(id);
        if (disposed || state.busy || !model || (!deployment && deploymentKey(model))) return false;
        const access = presetAccess(state, model, deployment), preset = access.selected;
        if (access.startDisabled) return false;
        if (!deployment && (model.enabled === false) !== Boolean(activation)) return false;
        const field = access.automatic ? "autoPlans" : "namedPlans";
        const key = presetKey(id, deployment);
        if (deployment && model.launchNamedPreview === true) {
          const proof = launchPreviewRecord(state,model,true,access.choice);
          if (!proof?.checkedAt || now() - proof.checkedAt >= 30000 || proof.checkedAt > now()) {
            if (proof) emit({[field]:{...state[field],[key]:{...proof,expired:true}},presetReview:null});
            return false;
          }
        }
        if (approval) {
          if (state.presetReview !== approval || approval.key !== key || approval.origin !== origin || !sameChoice(access.choice, approval) ||
              access.running !== approval.running || access.unsaved !== approval.unsaved || access.active !== approval.active) return false;
        } else if (access.running || access.unsaved) {
          emit({ presetReview: { ...access.choice, key, origin, running: access.running, unsaved: access.unsaved, active: access.active, activation } });
          return false;
        }
        // Consume the check even on timeout or rejection. A retry must reprice
        // the target instead of reusing a previous eligibility decision.
        if (deployment && state[field][key]) {
          if (previewExpirations.has(key)) cancel(previewExpirations.get(key));
          previewExpirations.delete(key);
          emit({[field]:{...state[field],[key]:{...state[field][key],expired:true}},presetReview:null});
        } else emit({ presetReview: null });
        const body = access.automatic ? { id, action: "start-auto" } :
          { id, action: "start-preset", name: preset.name, updatedAt: preset.updatedAt, ...(access.running ? { restart: true } : {}) };
        const label = choiceName(access.choice);
        return action(deployment ? "deployment:preset" : "preset", id, async () => {
          const expectedRevision = activation ? await enableForStart(model, activation) : deployment ? undefined : deviceRevision(model, state.drafts[id]);
          // Automatic decisions are run again by the host, not copied from the
          // preview. Named launches carry only the exact reference and version.
          const {action: operation, id: targetId, ...params} = body;
          const result = features()?.jobs ? await submitOperation(deployment ? "deployment" : "model", targetId, operation, params,expectedRevision)
            : await request(deployment ? "/deployments/launch" : "/launch", {...body,expectedRevision}, { long: true });
          if (result.ok !== true || result.id !== id || !["starting", "running", "connected", "loading"].includes(result.status)) {
            throw new Error(t("服务未确认按预设启动，请核对模型状态。"));
          }
          if (access.automatic && result.plan?.id === id && result.plan.mode === "auto") setAutoPlan(key, { plan: result.plan, identity: model.launchPreference?.identity, checkedAt: now(), submitted: true });
          if (deployment) {
            const editor = state.deploymentLaunchEditors[id];
            if (editor?.preview) setDeploymentLaunch(id, { preview: null });
            if (!features()?.jobs) await refresh(true);
          } else if (state.view===sourceView && !features()?.jobs && !distributedProfile(model) && backendVisible(state.data, backendId(model))) {
            emit({ selectedId: id, selectedBackend: backendId(model) });
          }
        }, t("已提交「{}」的预设「{}」。", model.name || id, label), deployment ? "deployment" : "status", label);
      }

      function connectionPreset(id, operation, name, updatedAt) {
        const model = modelById(id);
        const save = operation === "save-connection-preset";
        if (!model?.connectionPresetsSupported || deploymentKey(model) || !name || save && dirty(state.drafts[id])) return false;
        if (!save && (operation !== "delete-preset" || !updatedAt)) return false;
        return action(operation, id, async () => {
          const result = await request("/launch", { action: operation, id, name, updatedAt: updatedAt ?? null });
          if (!Array.isArray(result.presets)) throw new Error(t("未能确认预设操作，请刷新后重试。"));
        }, save ? t("启动预设已保存 · ") + name : t("已删除启动预设。"));
      }

      function scan(input = {}) {
        return action("scan", null, async () => {
          emit({directoryScan:null});
          const result = await request("/scan", input, { long: true });
          const register = result.register ?? input.register ?? true;
          emit({ directoryScan: { ...result, register, requestedRoots: Array.isArray(input.roots) ? [...input.roots] : null }, ...(result.library && register ? { data: { ...state.data, library: result.library } } : {}) });
        }, input.register === false ? t("扫描预览已生成。") : t("模型库扫描完成，全部条目可在文件库查看。"));
      }

      function editSettings(patch) {
        if (state.settingsDraft) emit({ settingsDraft: { ...state.settingsDraft, value: { ...state.settingsDraft.value, ...patch } } });
      }

      async function test(id, prompt, maxTokens) {
        if (testRequests.has(id) || disposed) return false;
        const model = modelById(id);
        if (!model) return false;
        const target = taskTarget(model), previous = state.tests[id]?.target === target ? state.tests[id] : null;
        const error = testInputError(prompt, maxTokens);
        if (error) { emit({ tests: { ...state.tests, [id]: { ...previous, target, error } } }); return false; }
        const input = { id, prompt: prompt.trim(), maxTokens: Number(maxTokens) }, startedAt = now();
        const instance = state.data.studioLive?.instance, preset = !state.liveError && activeTestPreset(model);
        const controller = new Abort();
        testRequests.set(id, controller);
        emit({ tests: { ...state.tests, [id]: { ...previous, target, pending: true, error: "", startedAt } } });
        try {
          const payload = await request("/test", input, { long: true, controller });
          if (controller.signal.aborted) throw new Error(t("已取消等待模型响应。"));
          const result = payload.result || payload;
          const output = { ...input, name: model.name || id, text: text(result.text ?? result.content ?? result.output),
            reasoning: text(result.reasoning ?? result.reasoning_content), metrics: result.metrics || payload.metrics || {} };
          const current = modelById(id);
          const sameRun = preset && typeof model.trialRun === "string" && model.trialRun && model.trialRun === result.trialRun &&
            model.trialRun === current?.trialRun && !state.liveError && samePreset(preset, activeTestPreset(current)) &&
            ["startedAt", "pid", "processBirth", "remotePID"].every(key => model[key] === current[key]);
          const comparison = instance && instance === state.data.studioLive?.instance && current && taskTarget(current) === target
            ? testComparison(previous, output, instance, current, sameRun && !result.error && result.ok !== false && !result.toolCalls?.length && preset) : null;
          emit({ tests: { ...state.tests, [id]: { target, pending: false, error: "", elapsed: now() - startedAt, result: output, comparison } } });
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
          const model = modelById(id);
          const patch = buildPatch(entry.value, modelSchema(state.data,model,entry.value.engineType,entry.value), { includeLaneContexts: false, data: state.data, model });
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
      const setLocalApps = (patch) => emit({ localApps: { ...state.localApps, ...patch } });

      function closeLocalAppsDiscovery() {
        const pending = localAppsRequest;
        localAppsRequest = null;
        pending?.abort();
        const { apps, loading, loadError } = state.localApps;
        if (apps || loading || loadError) setLocalApps({ apps: null, loading: false, loadError: "" });
      }

      async function refreshLocalApps(force = false) {
        const { apps, loading, loadError } = state.localApps;
        if (disposed || state.data?.canDiscoverLocalApps !== true || (force ? state.busy : (apps || loading || loadError))) return false;
        localAppsRequest?.abort();
        const controller = localAppsRequest = new Abort();
        const current = () => !disposed && localAppsRequest === controller && state.data?.canDiscoverLocalApps === true;
        setLocalApps({ apps: null, loading: true, loadError: "", ...(force ? { error: "", notice: "" } : {}) });
        try {
          const response = await request(LOCAL_APPS_PATH, undefined, { controller });
          if (!current()) return false;
          if (controller.signal.aborted) throw new Error(t("请求已取消或超时，请重试。"));
          setLocalApps({ apps: localAppResults(response) });
          return true;
        } catch (error) {
          if (current()) setLocalApps({ loadError: error.message });
          return false;
        } finally {
          if (localAppsRequest === controller) {
            localAppsRequest = null;
            setLocalApps({ loading: false });
          }
        }
      }

      function canUseLocalApp(app) {
        return !disposed && !state.busy && state.data?.canDiscoverLocalApps === true && state.localApps.apps?.includes(app);
      }

      function importLocalAppRuntime(app, candidate) {
        if (!canUseLocalApp(app) || !app.runtimes.includes(candidate) || registeredLocalAppRuntime(state.data, candidate)) return false;
        return settingsAction("local-apps", "import-runtime", setLocalApps, async () => {
          const result = await request(LOCAL_APPS_PATH, { action: "import-runtime", source: app.id, path: candidate.path }, { long: true });
          if (disposed) return;
          const { runtime, importStatus } = result;
          if (result.ok !== true || typeof runtime?.id !== "string" || !runtime.id || !["imported", "existing"].includes(importStatus)) {
            throw new Error(t("服务未确认本机应用运行时的导入结果。"));
          }
          await refresh(true);
          setLocalApps({ notice: importStatus === "existing" ? "此运行时已登记。" : "运行时已导入，可绑定到模型。" });
        });
      }

      function addLocalAppRootAndPreview(app, path) {
        const entry = state.settingsDraft;
        if (!canUseLocalApp(app) || !entry || !app.modelRoots.includes(path)) return false;
        const { rootsText } = entry.value;
        const nextText = rootsText && !rootsText.endsWith("\n") ? `${rootsText}\n${path}` : rootsText + path;
        try {
          if (scanDirectories(rootsText).includes(path)) return false;
          const roots = scanDirectories(nextText);
          editSettings({ rootsText: nextText });
          return scan({ roots, register: false });
        } catch (error) {
          setLocalApps({ error: error.message });
          return false;
        }
      }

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
          if (!validLocalPath(path)) throw new Error(t(managedDirectoryInvalid));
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

      // Separate the catalog, runtime counters, telemetry, log cursor and
      // deployment graph. A stale node or slow SSH log may not hold up a tick.
      let nodeRead, preferenceSeen = -1, nodesSeen = -1, visibilityHandler;
      function syncNodes() {
        if (nodeRead || !visible() || disposed || !features() || !Array.isArray(state.data?.models)) return nodeRead;
        lastNodeRefresh = now();
        const epoch = liveEpoch;
        nodeRead = request("/status/nodes").then(update => {
          if (disposed || liveEpoch !== epoch || !Array.isArray(state.data?.models) || !Array.isArray(update.nodes)) return;
          if (stable(update.nodes) !== stable(state.data?.nodes) || stable(update.cluster) !== stable(state.data?.cluster)) {
            emit({data:{...state.data,nodes:update.nodes,cluster:update.cluster}});
            pruneTelemetryPeers();
          }
        }).catch(() => { /* keep the last verified observation; next visible tick retries */ }).finally(() => { nodeRead = null; });
        return nodeRead;
      }

      function eligiblePeer(id) {
        if (!features()?.peerTelemetry) return;
        const node = state.data?.nodes?.find(node=>node.id===id && node.kind==="ssh" && node.enabled!==false && !node.resource?.aliasOf);
        return node?.resource?.telemetryId || undefined;
      }
      function setTelemetryPeers(ids, displayed = []) {
        if (disposed || !Array.isArray(ids) || ids.length>4 || new Set(ids).size!==ids.length) return false;
        const next = new Map();
        for (const id of ids) {
          const identity=eligiblePeer(id);
          const expected=telemetryPeers.get(id) || displayed.find(row=>row.id===id)?.telemetryId;
          if (!identity || identity!==expected) return false;
          next.set(id,identity);
        }
        if (stable([...next])===stable([...telemetryPeers])) return true;
        telemetryPeers=next;
        telemetryAbort?.abort();telemetryRead=null;
        sample={...sample, peerIds:[...next.keys()], peers:(sample?.peers||[]).filter(row=>next.has(row.nodeId)&&next.get(row.nodeId)===row.telemetryId)};
        for (const notify of telemetryListeners) notify();
        if (visible() && next.size) void refreshTelemetry();
        return true;
      }
      function pruneTelemetryPeers() {
        if (telemetryPeers.size) setTelemetryPeers([...telemetryPeers].filter(([id,key])=>eligiblePeer(id)===key).map(([id])=>id));
      }
      function refreshTelemetry() {
        if (disposed || telemetryRead || !visible() || !features()) return telemetryRead;
        lastTelemetry = now();
        const epoch = liveEpoch, controller=new Abort();
        telemetryAbort=controller;
        const peers=[...telemetryPeers].filter(([id,key])=>eligiblePeer(id)===key);
        const path="/status/telemetry"+(peers.length ? "?"+peers.map(([id,key])=>"peer="+encodeURIComponent(id+":"+key)).join("&") : "");
        telemetryRead = request(path,undefined,{controller,timeoutMs:6000}).then(update => {
          if (disposed || !visible() || telemetryAbort!==controller || epoch !== liveEpoch || !update.occupancy || !state.data) return;
          // Only the physical-resource view subscribes to this clock. Never
          // remount or diff the catalog/parameter editor for an RSS sample.
          const enrolled = row=>telemetryPeers.has(row.nodeId) && telemetryPeers.get(row.nodeId)===row.telemetryId;
          const readings = (update.peers || []).filter(enrolled);
          const aliases = new Map((sample?.aliases || []).filter(row=>eligiblePeer(row.nodeId)===row.telemetryId).map(row=>[row.nodeId,row]));
          for (const row of update.aliases || []) if (enrolled(row)) aliases.set(row.nodeId,row);
          // If a registration was replaced between snapshots, stop requesting
          // the stale target. Never transfer its opt-in to the new identity.
          for (const id of telemetryPeers.keys()) if (!readings.some(row=>row.nodeId===id)) telemetryPeers.delete(id);
          sample = {...update,peerIds:[...telemetryPeers.keys()],peers:readings,aliases:[...aliases.values()]};
          for (const notify of telemetryListeners) notify();
          return true;
        }).catch(() => {
          if (disposed || controller.signal.aborted || telemetryAbort!==controller) return;
          sample = {...sample,stale:true,peerIds:[...telemetryPeers.keys()]};
          for (const notify of telemetryListeners) notify();
          return false;
        }).finally(() => { if(telemetryAbort===controller) {telemetryRead=null;telemetryAbort=null;} });
        return telemetryRead;
      }

      function refreshLive() {
        if (disposed || !features()) return;
        if (liveRead) return liveRead;
        const epoch = liveEpoch, instance = state.data.studioLive.instance;
        const url = "/status/live?instance=" + encodeURIComponent(instance) + "&jobs=" + opsVersion +
          (features().activities && visible() ? "&activities=1" : "");
        liveRead = request(url, undefined, {timeoutMs:6000}).then(update => {
          if (disposed || epoch !== liveEpoch) return;
          if (update.instance !== instance || !Array.isArray(update.models) || !update.versions) {
            defer("catalog", () => refresh(true)); return;
          }
          const full = state.data, versions = update.versions;
          if (Array.isArray(update.activities) && stable(update.activities)!==stable(state.backgroundTasks)) emit({backgroundTasks:update.activities});
          if (update.jobs) { opsVersion = versions.jobs; acceptJobs(update.jobs, true); }
          const shapeChanged = full.revision !== update.revision || full.studioLive.versions.catalog !== versions.catalog;
          if (shapeChanged) defer("catalog", () => refresh());
          const byId = new Map(update.models.map(m => [m.id, m]));
          let dirtyRows = false, transitions = false;
          const rows = full.models.map(row => {
            const patch = byId.get(row.id);
            if (!patch || !Object.keys(patch).some(k => row[k] !== patch[k])) return row;
            if (patch.status && patch.status !== row.status || patch.startedAt !== row.startedAt) transitions = true;
            dirtyRows = true; return {...row,...patch};
          });
          if (transitions && !shapeChanged) defer("catalog", () => refresh(), 175);
          if (visible() && versions.nodes !== nodesSeen) { nodesSeen = versions.nodes; defer("nodes",syncNodes,120); }
          if (preferenceSeen < 0) preferenceSeen = full.studioLive.versions.preferences;
          if (dirtyRows || state.liveError || full.scanning !== update.scanning || full.runningCount !== update.runningCount ||
              stable(update.residentImpact) !== stable(full.residentImpact)) {
            emit({runtimeUpdatedAt:now(), liveError:"", updatedAt:now(),data:{...state.data,models:rows,
              activeModelId:update.activeModelId,activeModelIds:update.activeModelIds,runningCount:update.runningCount,
              residentImpact:update.residentImpact,scanning:update.scanning}});
          }
          // Sidebar launches are available even when the full panel is closed.
          // Apply preferences after merging runtime counters, not before.
          if (versions.preferences !== preferenceSeen && !preferenceWrites.size) return refreshPreferences(versions.preferences);
        }).catch(error => {
          if (!disposed && epoch === liveEpoch) {
            emit({liveError:error.message});
            if (error.status === 404 || error.status === 405) defer("catalog", () => refresh());
          }
        }).finally(() => { liveRead = null; });
        return liveRead;
      }

      let checkingPublication = null;
      function refreshPublication() {
        if (disposed || checkingPublication || awaitingReceipt(state) || !state.data?.publishedApi) return checkingPublication;
        const original = state.data.publishedApi;
        checkingPublication = request("/published-api").then(reply => {
          if (!disposed && original === state.data?.publishedApi && !state.busy && reply.publishedApi) {
            const publishedApi = publishedApiStatus(reply.publishedApi);
            if (stable(publishedApi)!==stable(original)) emit({data:{...state.data,publishedApi}});
          }
        }).catch(()=>{ /* keep the last confirmed binding */ }).finally(()=>{checkingPublication=null;});
        return checkingPublication;
      }

      async function refreshPreferences(version) {
        if (disposed || !state.data || preferenceWrites.size) return;
        const epoch = preferenceEpoch;
        try {
          const value = await request("/launch/preferences");
          if (disposed || preferenceWrites.size || epoch !== preferenceEpoch || state.data.revision !== value.revision) return;
          let changed = false;
          const models = state.data.models.map(row => {
            const pref = value.models?.[row.id];
            if (!pref || row.launchPreference?.revision === pref.revision) return row;
            changed = true; return {...row,launchPreference:pref};
          });
          if (changed) emit({data:{...state.data,models}});
          preferenceSeen = version;
        } catch { /* leave the watermark pending, including on a hidden tick */ }
      }

      function connectEvents() {
        const Source = runtime.EventSource || globalThis.EventSource;
        if (disposed || eventStream || !started || !features()?.events || !Source || !visible()) return;
        try {
          const stream = new Source(API + "/events");
          eventStream = stream;
          stream.onopen = () => { if (eventStream === stream) eventConnected = true; };
          stream.onerror = () => { if (eventStream === stream) eventConnected = false; };
          stream.onmessage = (event) => {
            if (disposed || eventStream !== stream || !visible()) return;
            let topics;
            try { topics = JSON.parse(event.data); } catch { return; }
            if (!Array.isArray(topics)) return;
            const changed = topic => topics.includes(topic) || topics.includes("sync");
            if (changed("catalog") || changed("runtime") || changed("jobs") || changed("preferences")) defer("live", refreshLive, 60);
            if (changed("nodes")) defer("nodes",syncNodes,180);
            if (deploymentsWatchers && (changed("deployments") || changed("jobs"))) defer("deployment-change", () => deploymentsWatchers && refreshDeployments(), 90);
            if (logModel && changed("logs") && !sshManagedModel(modelById(logModel))) defer("logs", () => refreshLogs(), 110);
          };
        } catch { eventConnected = false; }
      }
      function disconnectEvents() {
        const stream = eventStream; eventConnected = false; eventStream = null;
        stream?.close();
      }
      function scheduleTick(ms) {
        if (disposed || !started) return;
        if (timer !== null) cancel(timer);
        timer = later(tick, ms);
      }
      function visibilityChanged() {
        if (visible()) {
          connectEvents();
          if (features()) { void refreshLive(); void refreshTelemetry(); void syncNodes(); }
          if (logModel) void refreshLogs();
        } else {
          disconnectEvents();
          telemetryAbort?.abort();telemetryAbort=null;telemetryRead=null;
        }
        if (features()) scheduleTick(visible() ? 1500 : 15000);
      }
      async function tick() {
        timer = null;
        if (disposed || !started) return;
        if (!features()) {
          if (deploymentsWatchers) void refreshDeployments();
          if (sourceWatchers) { void refreshSources(); if (state.sourceSelectedId) void refreshSourceLogs(); }
          if (settingsWatchers && state.engineSetup.jobs.some((job) => ["queued", "running", "registering"].includes(job.status) || job.registration?.status === "pending")) void refreshEngineSetup();
          await refresh();
          if (logModel) await refreshLogs(logModel);
          if (features()) { connectEvents(); void refreshLive(); }
        } else {
          void refreshLive();
          if (visible()) {
            if (now() - lastCatalogAt > 120000 && !inflight) void refresh();
            if (now() - lastTelemetry >= 1500) void refreshTelemetry();
            if (now() - lastNodeRefresh >= 30000) void syncNodes();
            if (deploymentsWatchers && now() - lastDeploymentRefresh >= (state.deploymentsLoading ? 1200 : 5000)) void refreshDeployments();
            if (sourceWatchers && now() - lastSourceAt >= 5000) { lastSourceAt = now(); void refreshSources(); if (state.sourceSelectedId) void refreshSourceLogs(); }
            if (settingsWatchers && state.engineSetup.jobs.some(job => ["queued","running","registering"].includes(job.status) || job.registration?.status === "pending")) void refreshEngineSetup();
            if (settingsWatchers && state.view.section === "api") defer("publication",refreshPublication);
          }
        }
        scheduleTick(runtime.pollMs || (!features() ? 2500 : !visible() ? 15000 : state.jobs.some(activeJob) ? 1000 : 2000));
      }

      function watchStudio() {
        ++panelWatchers; visibilityChanged();
        let listening = true;
        return () => {
          if (!listening) return;
          listening = false;
          // The controller outlives a mounted Studio. Do not let a paused
          // preview keep renewing its lease without a panel to resume it.
          if (--panelWatchers === 0) {
            if (checking) resetRecipeTask();
            closeCurated();
          }
          visibilityChanged();
        };
      }

      function watchLogs(id) {
        logModel = id;
        const pull = () => {
          if (disposed || logModel !== id) return;
          if (!features() || visible()) void refreshLogs(id);
          if (features()?.incrementalLogs) logTimer = later(pull, sshManagedModel(modelById(id)) ? 3000 : eventConnected ? 4000 : 450);
        };
        pull();
        return () => {
          if (logModel !== id) return;
          logModel = null; cancel(logTimer);
          if (logRequest?.id === id) {
            logRevisions.set(id,(logRevisions.get(id)||0)+1);
            logRequest.controller.abort(); logRequest = null;
          }
        };
      }

      return {
        getSnapshot: () => state,
        navigate, openModel, libraryMemory, viewportMemory, taskDrafts, parameterMemory,
        openInstance, closeInstance, editInstance, submitInstance, decideHandoff,
        rpcTuning(entry,json) { return rpcTuningTransfer(()=>!disposed && canNavigate() ? state : null,entry,json,
          draft=>emit({instanceForm:{...entry,draft,error:"",preview:null}})); },
        setKeyReview(keyReview) { if (state.keyReview !== keyReview) emit({keyReview}); },
        showTasks(tasksOpen = true) { if (!keyLocked()) emit({tasksOpen}); },
        getTelemetry: () => sample, setTelemetryPeers, refreshTelemetry,
        getTelemetryPeers: () => [...telemetryPeers.keys()],
        subscribeTelemetry(listener) { telemetryListeners.add(listener); return () => telemetryListeners.delete(listener); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        setLanguage,
        start() { if (!started && !disposed) {
          started = true; visibilityHandler = visibilityChanged;
          globalThis.document?.addEventListener?.("visibilitychange",visibilityHandler);
          void tick();
        } },
        watchStudio, refreshLive, previewNamed, cancelOperation,
        busyFor: (id, scope = "model") => busyForTarget(state, id, scope),
        dismissJob(id) { if (activityList(state).some(job => job.jobId === id && !activeJob(job))) emit({dismissedJobs:[...state.dismissedJobs.slice(-63),id]}); },
        refresh,
        refreshLogs,
        refreshDeployments,
        refreshSources,
        refreshSourceLogs,
        watchModelDownloads,
        refreshModelDownloads,
        editModelDownload,
        modelDownloadAction,
        loadCatalogDetail,
        recipeAction, resetRecipeTask, recipeCheckCommand,
        readCurated, closeCurated, openCuratedTarget,
        prepareBuildRecipe,
        editSourceDraft(sourceDraft) { emit({ sourceDraft }); },
        editSourceFetchDraft(sourceFetchDraft) { emit({ sourceFetchDraft }); },
        watchSources() { sourceWatchers++; void refreshSources(); let watching = true; return () => { if (watching) { watching = false; sourceWatchers--; } }; },
        selectSourceJob(id) {
          if (state.sourceJobs.some(job=>job.id===id) || (!state.sourceUpdatedAt && state.data?.sourceBuilds?.jobs?.some(job=>job.id===id)) ||
            state.backgroundTasks?.some(job=>job.scope==="build" && job.id===id)) { emit({sourceSelectedId:id}); void refreshSourceLogs(id); }
        },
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
          if (owns(state.sourceDraft,"fetchJob") && state.sourceDraft.backendId === source.backendId &&
            !sourceRevisionFits(state.sourceDraft.revision, source.revision)) throw new Error(t("获取版本与构建版本不同。请修改或清空「构建版本」后再获取源码。"));
          const result = await request("/source-builds", { action: "fetch", source }, { long: true }), job = result.job || result;
          emit({ sourceSelectedId: job.id || null, sourceNotice: t("官方源码获取任务已提交；校验成功后可使用其路径生成构建计划。"),
            ...(state.sourceDraft && owns(state.sourceDraft,"fetchJob") ? {sourceDraft:{...state.sourceDraft,fetchJob:job.id}} : {}) });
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
        async importModel(draft, returnToRpc = false) {
          const sourceView=state.view;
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
          if (ok && sourceView===state.view && endpointModel(draft)) clearEndpointDiscovery();
          if (ok && sourceView===state.view && !sourceView.id && importedId && modelById(importedId)) emit({ selectedId: importedId, selectedBackend: backendId(modelById(importedId)) });
          if (ok && draft.fromHandoff && !endpointModel(draft) && sourceView===state.view && importedId && modelById(importedId)) {
            const pref=modelById(importedId).launchPreference;
            if (pref!==null && !pref?.last && !pref?.default) emit({presetChoices:{...state.presetChoices,
              [presetKey(importedId,false)]:{choice:manualChoice,identity:pref?.identity}}});
          }
          if (returnToRpc && ok && sourceView===state.view && state.instanceForm?.rpc && importedId &&
              copySources(state.data,true).some(row=>row.id===importedId)) {
            // Returning from registration must not replace a previously edited layout.
            if (!state.instanceForm.draft.id) editInstance({id:importedId});
            navigate("deployments","plans");
          }
          return ok;
        },
        watchDeployments() { deploymentsWatchers++; void refreshDeployments(); let watching = true; return () => { if (watching) { watching = false; deploymentsWatchers--; } }; },
        dismissDeployments() { emit({ deploymentNotice: "", deploymentActionErrors: {} }); },
        saveTopology(revision, layout) {
          if (!deploymentAvailable()) return false;
          return action("deployment:topology", "$network", async () => {
            const result = await request("/topology", layout ? { action: "save", revision, layout } : { action: "reset", revision });
            if (result.ok !== true) throw new Error(t("未能保存拓扑。"));
            await refresh(true);
          }, layout ? t("拓扑已保存。") : t("已恢复默认拓扑。"), "deployment");
        },
        setDeploymentLaunchOpen,
        editDeploymentLaunch,
        restoreDeploymentLaunchDefaults,
        reloadDeploymentLaunch: (id) => deploymentLaunchAction(id, "options"),
        previewDeploymentLaunch: (id) => deploymentLaunchAction(id, "preview"),
        saveDeploymentLaunch: (id) => deploymentLaunchAction(id, "save"),
        startDeploymentLaunch: (id) => deploymentLaunchAction(id, "start"),
        deploymentPreset,
        connectionPreset,
        selectCardPreset,
        setLaunchDefault,
        retryPreference,
        previewAutomatic,
        cancelPresetReview: () => emit({ presetReview: null }),
        confirmCardPreset: (id, deployment, approval) => Boolean(approval) && startCardPreset(id, deployment, approval.origin, approval),
        setDeploymentExitPolicy(id, revision, stopWithPlugin) {
          const model = deploymentModel(id);
          if (!canEditDeploymentExit(state, model) || typeof stopWithPlugin !== "boolean") return false;
          return action("deployment:set-exit-policy", id, async () => {
            if (revision !== model.catalogRevision) throw new Error(t("部署配置已更新，请重新确认。"));
            const result = await request("/deployments", { action: "set-exit-policy", id, revision, stopWithPlugin });
            if (result.ok !== true || result.id !== id || result.stopWithPlugin !== stopWithPlugin) {
              throw new Error(t("服务未确认部署操作，请刷新后核对。"));
            }
            return result;
          }, stopWithPlugin ? t("已保存「{}」：随 DSH 或插件停止。", model.name || id)
            : t("已保存「{}」：退出后继续运行。", model.name || id), "deployment");
        },
        changeDeployment(operation, id, revision) {
          if (!["pin", "unpin", "delete", "restore"].includes(operation)) return false;
          const restoring = operation === "restore", deleting = operation === "delete";
          const row = restoring ? state.deployments?.removedModels?.find((item) => item.id === id) : deploymentModel(id);
          if (!row || row.actionsDisabled || !deploymentAvailable() || (deleting && !row.canDelete) || (restoring && row.canRestore === false)) return false;
          const notice = deleting ? t("部署已移入回收站，权重文件已保留。") : restoring ? t("已恢复部署。") : "";
          return action("deployment:" + operation, id, async () => {
            if ((restoring || deleting) && (!revision || revision !== row.catalogRevision)) throw new Error(t("部署配置已更新，请重新确认。"));
            const result = await request("/deployments", { action: operation, id, ...(restoring || deleting ? { revision } : {}) }, { long: true });
            if (result.ok !== true || result.id !== id) throw new Error(t("服务未确认部署操作，请刷新后核对。"));
            if (deleting || restoring) {
              cancelDeploymentLaunch(id);
              const editors = { ...state.deploymentLaunchEditors };
              delete editors[id];
              emit({ deploymentLaunchEditors: editors });
            }
            if (features()?.jobs) defer("catalog", () => refresh()); else await refresh(true);
          }, notice, "deployment");
        },
        deploymentAction(operation, id) {
          const model = deploymentModel(id);
          if (model?.actionsDisabled || busyForTarget(state,id,"deployment")) return false;
          if (operation === "start" && state.deploymentLaunchEditors[id]?.variant) return false;
          if (operation === "start" && waitingForChoice(state, id, true)) return false;
          if (operation === "start" && presetChoice(state, id, true)) return startCardPreset(id, true, "deployment");
          if (operation === "start" && !model?.pair && hasDeploymentLaunchEditor(model) && !hasFixedDeploymentLaunch(model, state.deploymentLaunchEditors[id])) {
            return setDeploymentLaunchOpen(id, true);
          }
          return action("deployment:" + operation, id, async () => {
            const model = state.deployments?.models.find((item) => item.id === id);
            if (!model) throw new Error(t("未找到部署模型，请刷新部署状态。"));
            if (state.deploymentsSupported !== true || state.deploymentsError) throw new Error(t("部署状态尚未确认，请先刷新后重试。"));
            if (!deploymentAllowed(model, operation)) throw new Error(t("此模型当前不支持“") + (deploymentActions[operation] || text(operation)) + t("”操作。"));
            if (features()?.jobs && ["start","stop"].includes(operation)) return submitOperation("deployment",id,operation);
            const result = await request("/deployments", { action: operation, id }, { long: true });
            if (operation === "test" && result.result) emit({ deploymentResults: { ...state.deploymentResults, [id]: result.result } });
          }, t("已提交“") + (deploymentActions[operation] || text(operation)) + t("”请求，执行结果以部署状态为准。"), "deployment");
        },
        select(id) {
          const model = modelById(id);
          if (model && !distributedProfile(model) && backendVisible(state.data, backendId(model))) emit({ selectedId: id, selectedBackend: backendId(model), notice: "" });
        },
        selectCatalogCategory(type, preferredId) {
          if (type !== "library" && !visibleBackends(state.data).some((backend) => backend.id === type)) return;
          const candidates = visibleModels(state.data).filter((model) => backendId(model) === type);
          emit({ selectedBackend: type, selectedId: candidates.find((model) => model.id === preferredId)?.id || candidates[0]?.id || null });
        },
        togglePin(id) {
          const model = modelById(id);
          if (!model || (!distributedProfile(model) && !backendVisible(state.data, backendId(model)))) return false;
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
          const entry = state.drafts[id];
          if (entry?.conflict && !dirty(entry)) this.discard(id);
          cancelLaunchWork(id);
          setLaunch(id, { input: null, staged: false, view: null, pending: null });
          return launchAction(id, "preview");
        },
        async saveLaunchPreset(id, name) {
          if (!name.trim() || name.trim().length > 80) return launchAction(id, "save-preset", { name });
          if (state.launchEditors[id]?.input != null && !await launchAction(id, "parse")) return false;
          return launchAction(id, "save-preset", { name });
        },
        loadLaunchPreset: (id, name, expected) => launchAction(id, "load-preset", { name, expected }),
        deleteLaunchPreset: (id, name, expected) => launchAction(id, "delete-preset", { name, expected }),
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
          const engine = entry.value.engineType;
          if (!sshManagedModel(modelById(id)) && (engine==="ninfer" && key==="default-reasoning-effort" || ggufBackend(engine) && key==="reasoning-effort")) {
            // configure() derives the native flag from the picker setting.
            return this.editReasoningDefault(id,value==="default" ? "" : value);
          }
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
          if (!entry || entry.value.engineType !== "llamacpp" || entry.value.nodeId !== "local" || !rpc?.clientSupported || !rpc?.serverPath) return false;
          if (enabled && !state.data?.nodes?.some((node) => node.id === nodeId && node.enabled !== false && node.rpcEndpoint)) return false;
          const selected = new Set(entry.value.rpcNodeIds || []);
          if (enabled) selected.add(nodeId); else selected.delete(nodeId);
          const enginePath = enabled ? rpc.serverPath : entry.value.enginePath;
          editDraft(id, { rpcNodeIds: [...selected], enginePath, ...(enabled ? { engineRuntimeId: "" } : {}) });
          if (enabled && enginePath !== entry.value.enginePath) emit({ notice: t("已选择经验证的 RPC 引擎，保存后生效。") });
          return true;
        },
        editReasoningDefault(id, value) {
          const entry = state.drafts[id];
          if (entry) editDraft(id,reasoningPatch(entry.value,value));
        },
        setEnabled(id, enabled) { return action("enabled", id, async () => {
          await configureModel(id, { enabled }, deviceRevision(modelById(id), state.drafts[id]));
          const entry = state.drafts[id];
          if (entry) {
            emit({ drafts: { ...state.drafts, [id]: { ...entry, base: { ...entry.base, enabled }, value: { ...entry.value, enabled } } } });
            scheduleLaunchPreview(id);
          }
        }, ""); },
        cancelModeChange() { emit({modeReview:null}); },
        confirmModeChange(review) {
          if (!review || review !== state.modeReview || state.busy) return false;
          emit({modeReview:null});
          if (stable(review.residents) !== stable(state.data.residentImpact)) {
            emit({actionError:t("驻留模型已变化，请重新核对。"),error:t("驻留模型已变化，请重新核对。")}); return false;
          }
          return review.settings ? this.saveSettings(review.residents,review.workspaceOnly) : this.setMultiModel(false,review.residents);
        },
        setMultiModel(multiModel, approved) {
          const residents = state.data?.residentImpact;
          if (!multiModel && residents?.length > 1 && !approved) {
            emit({modeReview:{residents:copy(residents)}}); return false;
          }
          return action("mode", null, async () => {
          await request("/settings", { multiModel, ...(!multiModel && residents ? {expectedResidents:approved || residents} : {}) });
          const entry = state.settingsDraft;
          if (entry) emit({ settingsDraft: { ...entry, base: { ...entry.base, multiModel }, value: { ...entry.value, multiModel } } });
        }, multiModel ? t("已开启多模型共存，模型按需加载。") : t("已切换为单模型模式。")); },
        estimate,
        editRemoteRoots(id, rootsDraft) {
          const node = state.data?.nodes?.find((item) => item.id === id);
          if (busyForTarget(state,id,"node") || !remoteInventorySupported(node) || node.enabled === false) return;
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
          const sourceView=state.view;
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
            if (profile && state.view===sourceView && !sourceView.id && backendVisible(state.data, backendId(profile))) emit({ selectedId: profile.id, selectedBackend: backendId(profile) });
          });
        },
        nodeAction(operation, payload) {
          const body = typeof payload === "string" ? { id: payload } : payload;
          const messages = { upsert: t("节点配置已保存。"), remove: t("节点已移除。"), probe: t("节点探测完成。"), discover: t("模型发现完成。"), import: t("节点模型已导入。"), start: t("已发送远程启动请求。"), stop: t("已发送远程停止请求。"), "rpc-start": t("RPC Worker 已启动。"), "rpc-stop": t("RPC Worker 已停止。") };
          return action("node:" + operation, body?.id || null, async () => {
            if (operation === "probe" && features()?.jobs) return submitOperation("node",body.id,"probe");
            await request("/nodes", { action: operation, ...body }, { long: ["rpc-start", "rpc-stop", "start", "stop", "probe", "discover", "import"].includes(operation) });
            const editedId = operation === "upsert" ? body?.node?.id : operation === "remove" ? body?.id : null;
            if (editedId && owns(state.remoteInventories, editedId)) {
              const remoteInventories = { ...state.remoteInventories };
              delete remoteInventories[editedId];
              emit({ remoteInventories });
            }
          }, operation === "probe" && features()?.jobs ? t("已提交节点探测，请查看任务结果。") : messages[operation] || t("操作完成。"));
        },
        dismiss() { emit({ notice: "", error: "", actionError: "" }); },
        notify(notice) { emit({ notice }); },
        save(id) { return action("save", id, () => saveDirect(id), canStop(modelById(id)) ? t("配置已保存，重新加载模型后生效。") : t("配置已保存。")); },
        startModel(id, origin = "workspace", activation) {
          if (waitingForChoice(state, id)) return false;
          const model = modelById(id);
          if (!model || (model.enabled === false) !== Boolean(activation)) return false;
          if (activation && (activation.revision !== state.data.revision || model.launchPreference?.identity !== activation.identity ||
              !sameChoice(activation.choice,launchChoice(state,id)) || modelLaunchControls(state,model,state.drafts[id]).startDisabled)) return false;
          if (presetChoice(state, id)) return startCardPreset(id, false, origin, undefined, activation);
          return action("start", id, () => startDirect(id,activation), t("已发出加载请求，可在运行日志中查看进度。"));
        },
        stopModel(id) { return action("stop", id, async () => {
          testRequests.get(id)?.abort();
          if (features()?.jobs) return submitOperation("model", id, "stop");
          await request("/stop", { id }, { long: sshManagedModel(modelById(id)) });
        }, t("已发出停止请求。")); },
        convert(id) { return action("convert", id, async () => {
          if (dirty(state.drafts[id])) await saveDirect(id);
          if (features()?.jobs) return submitOperation("model", id, "convert");
          await request("/convert", { id });
        }, t("已开始准备推理产物，可在运行日志中查看进度。")); },
        async discoverLibraryRoots() {
          const result = await request("/library/roots");
          if (!Array.isArray(result.candidates)) throw new Error(t("服务未返回可用的模型目录。"));
          return result.candidates.filter(row => libraryRootLabels.has(row?.source) && isLocalAbsolutePath(row.path));
        },
        scan,
        refreshLocalApps,
        closeLocalAppsDiscovery,
        importLocalAppRuntime,
        addLocalAppRootAndPreview,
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
        watchSettingsWorkspace(load=true) {
          settingsWatchers++;
          if (load) void refreshSettingsWorkspace();
          return () => { settingsWatchers--; };
        },
        engineSetupAction,
        prepareEngineSetup(backendId) {
          if (state.engineSetup.draft?.backendId !== backendId) {
            setSetup({ draft: makeEngineSetupDraft(backendId), plan: null, error: "" });
          }
        },
        editEngineSetup(draft) { setSetup({ draft }); },
        selectSetupJob(id) { if (state.engineSetup.jobs.some(job=>job.id===id) || state.backgroundTasks?.some(job=>job.id===id&&job.scope==="install")) setSetup({selectedJobId:id}); },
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
        editSettings,
        discardSettings() { if (state.data) { const value = makeSettingsDraft(state.data); emit({ settingsDraft: { value, base: copy(value) } }); } },
        saveWorkspaceSettings() { return this.saveSettings(undefined,true); },
        saveSettings(approved,workspaceOnly=false) {
          const residents = state.data?.residentImpact;
          if (!workspaceOnly && state.settingsDraft?.value.multiModel === false && residents?.length > 1 && !approved) {
            emit({modeReview:{residents:copy(residents),settings:true,workspaceOnly}}); return false;
          }
          return action("settings", null, async () => {
            const submitted = copy(state.settingsDraft.value);
            const patch = buildSettingsPatch(workspaceOnly ? {...submitted,rootsText:""} : submitted);
            if (workspaceOnly) {delete patch.modelRoots; delete patch.multiModel;}
            if (patch.multiModel === false && residents) patch.expectedResidents = approved || residents;
            await request("/settings", patch);
            const latest = state.settingsDraft;
            const base = workspaceOnly ? {...submitted,rootsText:latest.base.rootsText} : submitted;
            emit({ settingsDraft: { base: copy(base), value: stable(latest.value) === stable(submitted) ? submitted : latest.value } });
          }, workspaceOnly ? t("已保存运行策略。") : t("工作区设置已保存，可扫描模型以应用新的目录。")); },
        
        watchLogs,
        test,
        clearTestComparison(id, test) {
          if (test?.comparison && !test.pending && test === state.tests[id]) emit({ tests: { ...state.tests, [id]: { ...test, comparison: null } } });
        },
        cancelTest(id) { testRequests.get(id)?.abort(); },
        dispose() {
          disposed = true; started = false; ++revision; ++deploymentsRevision;
          if (timer !== null) cancel(timer);
          if (visibilityHandler) globalThis.document?.removeEventListener?.("visibilitychange",visibilityHandler);
          disconnectEvents();
          if (logTimer != null) cancel(logTimer);
          for (const timeout of deferred.values()) cancel(timeout);
          deferred.clear(); logWindows.clear(); namedRequests.clear();
          for (const timeout of previewExpirations.values()) cancel(timeout);
          previewExpirations.clear(); telemetryPeers.clear(); viewportMemory.clear(); parameterMemory.clear(); taskDrafts.current.clear();
          cancelModelDownloadList();
          for (const timer of launchTimers.values()) cancel(timer);
          launchTimers.clear();
          launchRequests.clear();
          preferenceWrites.clear(); preferenceVersions.clear(); automaticRequests.clear();
          for (const controller of requests) controller.abort();
          abandonRecipeCheck();
          listeners.clear(); telemetryListeners.clear(); sample = null;
        },
      };
    }

    function useStudio(controller) {
      return React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
    }

    function Icon({ name = "chip", size = 18, className = "" }) {
      const paths = {
        more: ["M5 11a1 1 0 1 0 0 2a1 1 0 1 0 0-2M12 11a1 1 0 1 0 0 2a1 1 0 1 0 0-2M19 11a1 1 0 1 0 0 2a1 1 0 1 0 0-2"],
        chip: ["M8 3v3m4-3v3m4-3v3M8 18v3m4-3v3m4-3v3M3 8h3m-3 4h3m-3 4h3m12-8h3m-3 4h3m-3 4h3", "M7 6h10a1 1 0 011 1v10a1 1 0 01-1 1H7a1 1 0 01-1-1V7a1 1 0 011-1z", "M10 10h4v4h-4z"],
        remote: ["M3 5h18v12H3zM12 17v4m-4 0h8", "m10 11 2-2 2 2m-2-2v5"],
        computer: ["M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z", "M12 17v4m-5 0h10M2 14h20"],
        switch: ["M3 10h18a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z", "M2 11l3-5h14l3 5M5 13v2m3-2v2m3-2v2m3-2v2m4-1h1"],
        back: ["M20 12H4m7-7-7 7 7 7"], download: ["M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5"], pause: ["M8 5v14m8-14v14"],
        resume: ["M20 9a8 8 0 1 0 .1 6M20 4v5h-5", "M12 8v8m-3-3 3 3 3-3"],
        pin: ["M8 3h8v7l3 3v2H5v-2l3-3z", "M12 15v7"],
        preset: ["M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4Z", "M9 9h6m-3-3v6"],
        favorite: ["M12 2.5 15 8.7l6.8 1-4.9 4.8 1.1 6.8-6-3.2-6 3.2 1.1-6.8-4.9-4.8 6.8-1Z"],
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
      wallTokensPerSecond: "请求速度 / tok/s", tokensPerSecond: "生成速度 / tok/s", tokens_per_second: "生成速度 / tok/s", decodeTokensPerSecond: "生成速度 / tok/s", decode_tps: "生成速度 / tok/s", decodeTps: "生成速度 / tok/s",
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
      const summary = {
        "主机 / 平台": hardware.host?.model || hardware.system?.productName || hardware.machineModel || hardware.name || hardware.family?.name || t("待探测"),
        "CPU": cpu || t("待探测"), "架构": hardware.cpu?.architecture || hardware.architecture || hardware.arch || t("待探测"),
        "系统": [hardware.os?.platform || hardware.platform, hardware.os?.release].filter(Boolean).join(" ") || t("待探测"),
        "物理内存": bytes(total), "内存类型": ({ unified: t("统一内存"), discrete: t("CPU / GPU 独立"), system: t("主机内存"), mixed: t("共享与独立显存混合") }[hardware.memory?.kind || hardware.memoryKind]
          || (hardware.unifiedMemory === true ? t("统一内存") : hardware.unifiedMemory === false ? t("CPU / GPU 独立") : t("待确认"))),
        "GPU": gpuName || t("未报告 GPU"), "驱动": gpus.map((gpu) => gpu.driverVersion || gpu.driver).filter(Boolean).join(" · ") || hardware.driverVersion || t("待探测"),
      };
      if (gpus.some((gpu) => gpu.vendor === "nvidia" || gpu.computeCapability) || hardware.cuda?.toolkitVersion || hardware.cudaVersion) {
        summary["CUDA 工具链"] = hardware.cuda?.toolkitVersion || hardware.cudaVersion || t("未报告");
        summary["CUDA 驱动 API"] = hardware.cuda?.driverApiVersion || t("未报告");
      }
      const rocm = hardware.rocm?.runtimeVersion || hardware.rocm?.toolkitVersion || hardware.rocm?.version || hardware.rocm?.compilerVersion;
      if (rocm || gpus.some((gpu) => gpu.vendor === "amd")) summary.ROCm = rocm || t("未报告");
      if (hardware.metal?.available || hardware.metal?.supported) summary.Metal = t("可用");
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
      const disabled = Boolean(busyForTarget(state,model.id)) || launchLocked(state.launchEditors[model.id]);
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
      const policy = data?.nativeDiscovery?.subagentSelection;
      const hint = policy?.requiresFreshSession === false ? t("子代理使用当前允许列表。")
        : discovery.currentSessionKnown ? discovery.row.allowedForCurrentSubagents ? t("当前会话子代理策略允许") : t("当前会话子代理策略未允许") : t("当前会话子代理策略未核验；策略变更后需新会话。");
      return h("span", { className: "localinfer-agent-availability" + (discovery.main ? " is-available" : ""), "data-model-discovery": model.id }, discovery.mainLabel, " · ", discovery.subagentLabel, detailed ? h("small", null, hint) : null);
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

    function PresetForm({ model, state, controller, deployment = false, close }) {
      const [name, setName] = React.useState("");
      const [selected, setSelected] = React.useState(null);
      const [confirm, setConfirm] = React.useState(null);
      const [feedback, setFeedback] = React.useState("");
      const access = presetAccess(state, model, deployment), { presets, connection } = access;
      const editor = deployment ? state.deploymentLaunchEditors[model.id] : state.launchEditors[model.id];
      const review = deployment && editor?.config ? deploymentLaunchReview(editor, model) : null;
      const current = presets.find((row) => samePreset(row, selected));
      const trimmed = name.trim(), overwrite = presets.find((row) => row.name === trimmed);
      const disabled = access.manageDisabled || editor?.stale;
      const saveDisabled = Boolean(disabled || !trimmed || (deployment && !review?.input) || (connection && access.unsaved));
      const submit = async () => {
        if (saveDisabled) return false;
        setFeedback(""); setConfirm(null);
        const saved = deployment ? await controller.deploymentPreset(model.id, "save-preset", trimmed, overwrite?.updatedAt)
          : connection ? await controller.connectionPreset(model.id, "save-connection-preset", trimmed, overwrite?.updatedAt)
          : await controller.saveLaunchPreset(model.id, trimmed);
        if (!saved) {
          const live = controller.getSnapshot();
          setFeedback(deployment ? "" : live.launchEditors[model.id]?.error || live.actionError || t("未能确认预设操作，请刷新后重试。"));
          return false;
        }
        setName("");
        if (close) close(trimmed);
        else {
          const fresh = controller.getSnapshot().deploymentLaunchEditors[model.id]?.config?.presets;
          setSelected(fresh?.find((item) => item.name === trimmed) || null);
        }
        return true;
      };
      const act = async (op, approval) => {
        if (!current || disabled) return false;
        if ((op === "delete-preset" || review?.dirty) && !(approval && approval === confirm && op === approval.op && samePreset(current, approval))) {
          setConfirm({ ...current, op }); return false;
        }
        setConfirm(null);
        const ok = deployment ? await controller.deploymentPreset(model.id, op, current.name, current.updatedAt)
          : await controller.connectionPreset(model.id, op, current.name, current.updatedAt);
        if (ok && op === "delete-preset") setSelected(null);
        if (ok && op === "load-preset") setName(current.name);
        return ok;
      };
      const manage = deployment || connection;
      return h("div", { className: "li-preset-form", role: "group", "aria-label": t("管理 {} 的启动预设", model.name || model.id),
        onKeyDown: (e) => { if (e.key === "Escape") { if (confirm) setConfirm(null); else close?.(); } } },
        h("div", { className: "li-preset-edit" },
          h("input", { className: "ninfer-input", "aria-label": t("预设名称"), "data-preset-name": model.id, value: name, maxLength: 80,
            autoComplete: "off", autoFocus: Boolean(close), placeholder: t("预设名称"), disabled: Boolean(disabled),
            onChange: (event) => { setName(event.target.value); setConfirm(null); setFeedback(""); },
            onKeyDown: (event) => { if (event.key === "Enter" && !event.nativeEvent?.isComposing && !overwrite) { event.preventDefault(); void submit(); } } }),
          h(Button, { "data-preset-save": model.id, disabled: saveDisabled, onClick: submit }, overwrite ? t("覆盖同名预设") : t("保存预设")),
          close ? h(Button, { icon: "close", variant: "ghost", disabled: Boolean(disabled), onClick: close, "aria-label": t("关闭预设管理") }) : null),
        h("p", { className: "ninfer-field-hint" }, connection ? access.unsaved ? t("请先保存连接参数，再创建预设。") : t("仅保存已登记的推理设置，不保存地址和密钥。")
          : deployment ? t("保存当前草稿为预设，不修改默认启动配置。载入草稿不会启动模型。")
          : t("保存此模型的当前参数。可在「启动脚本」中恢复或删除预设。")),
        manage && presets.length ? h("div", { className: "li-preset-edit" },
          h("select", { className: "ninfer-input", "aria-label": t("管理已保存的预设"), "data-preset-manage-select": model.id, value: current?.name || "",
            disabled: Boolean(disabled), onChange: (event) => { setSelected(presets.find((p) => p.name === event.target.value) || null); setConfirm(null); } },
            h("option", { value: "" }, t("选择预设")), presets.map((p) => h("option", { key: p.name, value: p.name }, p.name, p.stale ? t("（已失效）") : ""))),
          deployment ? h(Button, { disabled: Boolean(disabled || !current || current.stale), "data-preset-load": model.id, onClick: () => act("load-preset") }, t("载入草稿")) : null,
          h(Button, { disabled: Boolean(disabled || !current), variant: "ghost", icon: "trash", "aria-label": t("删除预设"), title: t("删除预设"),
            "data-preset-delete": model.id, onClick: () => act("delete-preset") })) : null,
        confirm && samePreset(current, confirm) ? h("div", { className: "li-preset-confirm" },
          h("span", null, confirm.op === "delete-preset" ? t("删除预设「{}」？", confirm.name) : t("载入「{}」会替换未保存的启动草稿。", confirm.name)),
          h(Button, { autoFocus: true, disabled: Boolean(disabled), onClick: () => setConfirm(null) }, t("取消")),
          h(Button, { variant: confirm.op === "delete-preset" ? "danger" : "primary", disabled: Boolean(disabled), "data-preset-confirm": model.id,
            onClick: () => act(confirm.op, confirm) }, confirm.op === "delete-preset" ? t("确认删除") : t("确认载入"))) : null,
        feedback ? h("p", { className: "ninfer-field-error", role: "alert" }, feedback) : null);
    }

    const autoFieldLabels = translatedLabels({
      CONTEXT: "上下文窗口", context: "上下文窗口", "ctx-size": "上下文容量", "max-context": "上下文窗口", "max-model-len": "上下文窗口",
      PARALLEL: "并发请求", parallel: "并发请求", "max-concurrency": "并发请求", "max-num-seqs": "并发请求",
      POOL_TOKENS: "上下文池容量", "pool-tokens": "上下文池容量", MAX_TOKENS: "默认输出上限", "default-max-tokens": "默认输出上限",
      "gpu-layers": "GPU 层数", "n-gpu-layers": "GPU 层数", "flash-attn": "Flash Attention", "batch-size": "批大小", "ubatch-size": "微批大小",
      "cache-type-k": "K 缓存", "cache-type-v": "V 缓存", "kv-unified": "共享 KV", "kvmem-budget": "KV 预算", "kv-dtype": "KV 精度",
      "prefill-chunk": "预填充分块", VISION: "视觉", SESSIONS: "会话缓存", THINKING: "思考开关", DRAFTS: "推测解码", REASONING_EFFORT: "默认推理档位",
    });

    function launchPreviewRecord(state, model, deployment, choice) {
      const key = presetKey(model.id, deployment);
      if (choice?.mode === "auto" && model.launchAuto) {
        const record = state.autoPlans?.[key];
        if (record?.identity !== model.launchPreference?.identity) return;
        if (record?.revision!=null && record.revision!==state.data?.revision) return {identity:record.identity,expired:true,error:t("配置已更新，请重新估算。")};
        return record;
      }
      if (deployment && model.launchNamedPreview === true && choice?.mode === "preset") {
        const record = state.namedPlans?.[key];
        if (samePreset(record, choice) && (!record.identity || record.identity === model.launchPreference?.identity)) return record;
      }
    }

    // Use one source at a time. In particular, omitted plan fields must not
    // inherit unrelated values from a draft, a running process or the recipe.
    function LaunchCapacity({ source, label, values }) {
      if (!values) return null;
      const context = values.contextMode === "auto" ? "auto" : values.CONTEXT ?? values.contextWindow ?? values.context ?? values["ctx-size"]
        ?? values["max-context"] ?? values["context-length"] ?? values["max-model-len"];
      const parallel = positiveInteger(values.PARALLEL ?? values.parallel ?? values["max-concurrency"] ?? values["max-num-seqs"] ?? values["max-running-requests"]);
      const pool = positiveInteger(values.POOL_TOKENS ?? values.poolTokens ?? values["pool-tokens"] ?? values["kv-capacity"]);
      const output = positiveInteger(values.MAX_TOKENS ?? values.defaultMaxTokens ?? values["default-max-tokens"]);
      const tokens = (n) => compactNumber(n, "tokens");
      const facts = [
        context === "auto" || positiveInteger(context) ? t("上下文 {}", context === "auto" ? t("自动") : tokens(Number(context))) : null,
        parallel ? t("并发 {}", parallel) : null, pool ? t("KV 池 {}", tokens(pool)) : null, output ? t("输出上限 {}", tokens(output)) : null,
      ].filter(Boolean);
      return facts.length ? h("div", { className: "li-launch-capacity", "data-launch-summary": source },
        h("strong", null, label), facts.map((fact) => h("span", { key: fact }, fact))) : null;
    }

    function AutomaticPlan({ model, controller, deployment, disabled, named, record, preflightAction }) {
      const { id } = model, plan = record?.plan;
      const [expanded, setExpanded] = React.useState(false);
      const preview = () => named ? controller.previewNamed(id) : controller.previewAutomatic(id, deployment);
      const run = () => { setExpanded(!expanded); if (!expanded && !plan && !record?.pending && !disabled) return preview(); };
      const fields = expanded ? Object.entries(plan?.values ?? {}).filter(([key, value]) => (!named || owns(autoFieldLabels, key)) &&
        (typeof value === "boolean" || Number.isFinite(value) || typeof value === "string" && value !== "")) : [];
      const display = (k, v) => typeof v === "boolean" ? v ? t("开启") : t("关闭") : v === "auto" ? t("自动") : typeof v === "number" ? compactNumber(v, k) : v;
      const checking = named ? t("检查中…") : t("正在估算…");
      const action = preflightAction && plan ? t("查看预检结果") : named ? t("预检所选预设") : record?.submitted ? t("查看启动方案") : t("预览自动参数");
      const failure = record?.error || plan?.blocked;
      if (preflightAction && !record) return null;
      return h("div", { className: "li-auto-plan" },
        !named && plan ? h(LaunchCapacity, { source: "auto", label: record.submitted ? t("上次提交") : t("自动估算"), values: plan.values }) : null,
        h("div", { className: "li-auto-head" },
          !preflightAction || plan ? h("button", { type: "button", className: "li-preset-link", "aria-expanded": expanded, [preflightAction ? "data-plan-details" : named ? "data-named-preview" : "data-auto-preview"]: id,
            disabled: !expanded && !plan && disabled, onClick: run, title: named ? t("仅检查所选预设，不启动模型") : t("仅估算参数，不启动模型") },
            h(Icon, { name: "chevron", size: 12, className: expanded ? "is-open" : "" }),
            record?.pending ? checking : action) : null,
          record?.checkedAt ? h("span", {className:"ninfer-muted"}, new Date(record.checkedAt).toLocaleTimeString(uiLocale(),{hour12:false}), record.expired ? t(" · 需重新预检") : "") : null,
          !preflightAction && (expanded || failure) && !record?.pending ? h("button", { type: "button", className: "li-preset-link", onClick: preview, disabled }, named ? t("重新预检") : t("重新估算")) : null),
        record?.pending ? h("progress", { className: "li-preset-progress", "aria-label": checking }) : null,
        failure ? h("div", { role: expanded ? "alert" : undefined, className: "ninfer-field-error li-plan-issue", "data-launch-blocked": Boolean(plan?.blocked) },
          h("strong", null, plan?.blocked ? t("上次预检未通过") : t("预览失败")), failure !== true ? h(ErrorMessage, { value: failure }) : null) : null,
        expanded ? h("section", { className: "li-auto-details", "aria-label": named ? t("预设「{}」的预检结果", named.name) : t("{} 的自动启动方案", model.name || id) },
          plan ? h(React.Fragment, null,
            h("p", { className: "ninfer-field-hint" }, named ? t("预检不启动模型。启动时会重新核对预设版本和资源。") : record.submitted ? t("本次启动提交的参数") : t("这是估算值，按启动时会重新检查可用资源。")),
            fields.length ? h("dl", { className: "li-auto-facts" }, fields.map(([k, value]) => h("div", { key: k },
              h("dt", { title: k }, owns(autoFieldLabels, k) ? autoFieldLabels[k] : k), h("dd", null, display(k, value))))) : null,
            deploymentNotes(plan.reasons).map((reason, i) => h("p", { key: "why" + i, className: "ninfer-field-hint" }, reason)),
            deploymentNotes(plan.warnings).map((warning, i) => h("p", { key: "warn" + i, className: "li-auto-warning" }, warning))) : null) : null);
    }

    function CardPreset({ model, state, controller, deployment = false, origin = deployment ? "deployment" : "workspace", manage, locked = false, preflightAction=false, access = presetAccess(state, model, deployment), compactActions, extra, expanded }) {
      const compact = Boolean(compactActions), details = !compact || expanded;
      const [adding, setAdding] = React.useState(false);
      const selectRef = React.useRef(null), manageRef = React.useRef(null);
      const [savedName, setSavedName] = React.useState("");
      const { presets, active, choice, selected, waiting, running, unsaved, changing, connection, supported, blocked } = access;
      const task = access.busy ?? state.busy;
      const confirm = state.presetReview?.key === presetKey(model.id, deployment) && state.presetReview.origin === origin ? state.presetReview : null;
      const name = model.name || model.id;
      const preference = model.launchPreference, automatic = model.launchAuto === true;
      const enhanced = Boolean(automatic || owns(model, "launchPreference")), pref = prefStatus(state, model.id, deployment);
      const picked = choice || manualChoice, fixed = preference?.default, isDefault = sameChoice(fixed, picked);
      const prompt = running && !access.automatic ? connection ? t("选好后点击重新连接") : t("选好后点击重启") : connection ? t("选好后点击连接") : t("选好后点击启动");
      const placeholder = !supported ? t("无可用预设") : !presets.length ? t("暂无预设") : t("当前配置（不使用预设）");
      const hint = enhanced || presets.length ? t("{} · {}", name, prompt) : t("保存当前参数为预设");
      const disabled = Boolean(locked || task || changing || pref?.pending && pref.pending !== "select" || !enhanced && !choice && (!supported || !presets.length));
      const manageDisabled = Boolean(access.manageDisabled || task || locked);
      const close = (saved) => { setAdding(false); setSavedName(typeof saved === "string" ? saved : ""); manageRef.current?.focus(); };
      const cancel = () => { controller.cancelPresetReview(); selectRef.current?.focus(); };
      const select = (event) => {
        if (disabled) return false;
        const value = event.target.value;
        let preset;
        if (enhanced && value === "auto" && automatic) preset = autoChoice;
        else if (value === (enhanced ? "manual" : "")) preset = manualChoice;
        else {
          preset = presets.find((item) => (enhanced ? "preset:" + item.name : item.name) === value);
          if (!preset?.updatedAt || preset.stale) return false;
        }
        setSavedName("");
        return controller.selectCardPreset(model.id, deployment, preset);
      };
      // Preserve the exact version the user chose. Never silently fall through
      // to a new preset of the same name, or to the non-preset Start action.
      const stale = Boolean(choice && !selected);
      const named = !stale && choice?.mode === "preset" ? selected : null;
      const canPreviewNamed = named && deployment && model.launchNamedPreview === true && typeof controller.previewNamed === "function";
      const record = !stale && launchPreviewRecord(state, model, deployment, choice);
      const editor = deployment ? state.deploymentLaunchEditors?.[model.id] : state.launchEditors?.[model.id];
      const manualValues = deployment ? editor?.draft?.values ?? (active ? undefined : model)
        : editor?.input != null ? undefined : state.drafts?.[model.id]?.value?.options ?? model.options;
      const current = stale ? "\u0001" : enhanced ? picked.mode === "preset" ? "preset:" + picked.name : picked.mode : selected?.name || "";
      const mismatch = confirm && (stale || !sameChoice(picked, confirm) || running !== confirm.running || unsaved !== confirm.unsaved || active !== confirm.active);
      const defaultLabel = isDefault ? t("取消默认，恢复上次选择") : t("将「{}」设为默认启动选项", choiceName(picked));
      const mark = row => sameChoice(row, fixed) ? t(" · 默认") : !compact && sameChoice(row, preference?.last) ? t(" · 上次") : "";
      const manageTitle = deployment || connection ? t("管理 {} 的启动预设", name) : t("保存 {} 的当前参数为预设", name);
      return h("div", { className: "li-card-preset", "data-card-preset": model.id, "data-preset-kind": deployment ? "deployment" : "model",
        onKeyDown: (event) => { if (event.key === "Escape" && confirm) cancel(); } },
        h("div", { className: "li-preset-bar" },
          enhanced || presets.length || !compact || stale ? h("label", { title: hint }, !compact ? h("span", null, t("预设")) : null, h("select", { ref: selectRef, className: "ninfer-input", "aria-label": t("{} 的预设，{}", name, prompt),
            "data-preset-switch": model.id, disabled, title: blocked || hint, value: current, onChange: select },
            automatic ? h("option", { value: "auto" }, t("自动托管"), mark(autoChoice)) : null,
            enhanced ? h("option", { value: "manual" }, t("手动 · 当前配置"), mark(manualChoice))
              : h("option", { value: "" }, choice ? t("当前配置（不使用预设）") : placeholder),
            stale ? h("option", { value: "\u0001", disabled: true }, choice.mode === "unavailable" ? t("选择启动方式") : choiceName(choice) + t("（已失效）")) : null,
            presets.map((item) => h("option", { key: item.name, value: enhanced ? "preset:" + item.name : item.name, disabled: Boolean(item.stale || !item.updatedAt) },
              item.name, item.stale || !item.updatedAt ? t("（已失效）") : mark({ ...item, mode: "preset" }))))) : null,
          compactActions,
          !compact && preference?.revision ? h("button", { type: "button", className: "li-preset-add li-default-choice", "aria-label": defaultLabel,
            "aria-pressed": isDefault, title: defaultLabel, "data-preset-default": model.id, disabled: Boolean(manageDisabled || stale && !isDefault),
            onClick: () => controller.setLaunchDefault(model.id, deployment, isDefault) }, h(Icon, { name: "favorite", size: 16 })) : null,
          !compact && supported ? h("button", { ref: manageRef, type: "button", className: "li-preset-add", "aria-label": manageTitle, title: manageTitle,
            "aria-expanded": deployment ? Boolean(state.deploymentLaunchEditors[model.id]?.open) : adding,
            disabled: manageDisabled, "data-preset-manage": model.id, onClick: () => {
              controller.cancelPresetReview(); setSavedName(""); if (manage) return manage(); setAdding(!adding);
            } }, h(Icon, { name: "preset", size: 16 })) : null),
        compact && expanded ? h("div", {className:"li-catalog-extras"}, extra,
          preference?.revision ? h(Button, {variant:"ghost",icon:"favorite",title:defaultLabel,"aria-label":defaultLabel,
            "aria-pressed":isDefault,"data-preset-default":model.id,disabled:manageDisabled || stale && !isDefault,
            onClick:()=>controller.setLaunchDefault(model.id,deployment,isDefault)}, isDefault ? t("取消默认") : t("设为默认")) : null,
          supported ? h("button", {ref:manageRef,type:"button",className:"ninfer-button ninfer-button--ghost",title:manageTitle,"aria-label":manageTitle,
            "aria-expanded":adding,"data-preset-manage":model.id,disabled:manageDisabled,
            onClick:()=>{controller.cancelPresetReview();setSavedName("");setAdding(!adding);}},h(Icon,{name:"preset",size:15}),connection?t("管理预设"):t("另存预设")) : null) : null,
        pref?.pending ? h("p", { className: "ninfer-field-hint", role: "status" }, t("正在保存启动偏好…")) : null,
        pref?.error ? h("div", { role: "alert", className: "ninfer-field-error" }, h(ErrorMessage, { value: pref.error }), " ",
          preference?.identity === pref.identity && preference?.revision === pref.revision && (!pref.choice || sameChoice(picked, pref.choice))
            ? h("button", { type: "button", className: "li-preset-link", disabled: manageDisabled || stale && pref.operation !== "clear-default",
              onClick: () => controller.retryPreference(model.id, deployment, pref) }, t("重试")) : null) : null,
        details && fixed && !isDefault ? h("div", { className: "li-choice-note" }, h("span", null, t("默认：{}", choiceName(fixed))),
          h("button", { type: "button", className: "li-preset-link", disabled: manageDisabled, onClick: () => controller.setLaunchDefault(model.id, deployment, true) }, t("取消默认"))) : null,
        preference === null && automatic ? h("p", { className: "ninfer-field-hint" }, t("暂时无法保存启动偏好。")) : null,
        details && !choice && !editor?.stale ? h(LaunchCapacity, { source: "manual", label: unsaved ? t("手动草稿") : t("手动参数"), values: manualValues }) : null,
        details && named ? h(LaunchCapacity, { source: "preset", label: t("已存预设"), values: named }) : null,
        !details && record?.pending ? h("progress", {className:"li-preset-progress","aria-label":t("正在估算…")}) : null,
        !details && (record?.plan?.blocked || record?.error) ? h("div", {className:"ninfer-field-error li-plan-issue",role:"status"},
          h(ErrorMessage,{value:record?.error || (record.plan.blocked === true ? t("上次预检未通过") : record.plan.blocked)})) : null,
        details && !stale && (access.automatic || canPreviewNamed) ? h(AutomaticPlan, { key: JSON.stringify([preference?.identity, model.id, named?.name, named?.updatedAt]),
          model, controller, deployment, record, named, preflightAction, disabled: Boolean(manageDisabled || changing) }) : null,
        !choice && unsaved && origin !== "workspace" ? h("span", { className: "li-edited" }, t("修改尚未保存")) : null,
        choice && unsaved && !stale && !blocked ? h("div", { className: "li-choice-note" }, h("span", null, t("当前草稿不参与本次启动。")),
          h("button", { type: "button", className: "li-preset-link", disabled: manageDisabled, onClick: () => controller.selectCardPreset(model.id, deployment, manualChoice) }, t("改用手动参数"))) : null,
        (waiting || changing && active) && !model.launchJob?.progress ? h("progress", { className: "li-preset-progress", "aria-label": t("正在应用预设「{}」", waiting ? task?.presetName || choiceName(picked) : active) }) : null,
        changing && active && !waiting ? h("p", { className: "ninfer-field-hint", role: "status" }, t("正在应用预设「{}」", active)) : null,
        running && (active || selected) && (details || active && !access.alreadyActive) && !changing && (!deployment || deploymentRunning(model)) ? h("p", { className: "ninfer-field-hint", role: "status" }, active ? t("运行中：{}", active) : t("运行中 · 启动方式未报告")) : null,
        savedName && !adding && presets.some(item => item.name === savedName) ? h("p", { role: "status", className: "ninfer-field-hint" }, t("启动预设已保存 · ") + savedName) : null,
        (choice || presets.length) && blocked && !changing && !waiting && !task ? h("p", { className: "ninfer-field-hint" }, blocked) : null,
        details && adding && !deployment ? h(PresetForm, { model, state, controller, close }) : null,
        confirm ? h("div", { className: "li-preset-confirm", role: "group", "aria-label": t("确认切换预设") },
          h("span", null, mismatch ? t("模型或预设已变化，请重新选择。") : [
            access.automatic ? t("按自动方案启动？") : running ? connection ? t("使用「{}」重新连接？不会停止外部服务。", confirm.name) : t("使用「{}」重启此模型？", confirm.name) : t("使用已保存的「{}」启动？", confirm.name),
            confirm.activation ? t("将启用此配置。") : "",
            unsaved ? t("未保存的修改会保留，不参与本次启动。") : ""].filter(Boolean).join(" ")),
          h(Button, { autoFocus: true, onClick: cancel }, t("取消")),
          !mismatch ? h(Button, { variant: "primary", disabled: Boolean(disabled || access.startDisabled || record?.pending), "data-preset-start-confirm": model.id,
            onClick: () => controller.confirmCardPreset(model.id, deployment, confirm) },
          running ? connection ? t("重新连接") : t("确认重启") : connection ? t("连接服务") : confirm.activation ? t("启用并启动") : t("确认启动")) : null) : null);
    }

    function ModelEntry({ model, controller, state, pinned, inPinnedSection, choose, openEngines, openNodes, recipeShortcut }) {
      const [expanded,setExpanded]=React.useState(false), toggle=React.useRef(null);
      const type = backendId(model), name = model.name || model.id;
      const backendName = backendInfo(state.data, type).name || type;
      const nodeId = model.nodeId || "local", remote = sshManagedModel(model) || nodeId !== "local";
      const location = endpointModel(model) && !remote ? t("外部服务") : catalogLocation(state.data, nodeId);
      const summary = endpointModel(model) ? connectionOrigin(model.baseUrl || model.endpoint) : model.architecture || model.format || model.artifact?.format;
      const size = model.totalBytes || model.bytes;
      const origin = inPinnedSection ? "pinned" : "catalog";
      const key = `${origin}-${encodeURIComponent(model.id)}`, summaryId = `localinfer-card-summary-${key}`;
      const { quick, choice, action, label, disabled } = catalogControls(state, model);
      const pinLabel = pinned ? t("取消置顶") : t("置顶");
      const run = (operation) => {
        // A delayed click must not turn a failed preflight into a launch, or
        // apply an option chosen after this particular button was rendered.
        const live = controller.getSnapshot(), current = live.data?.models.find((row) => row.id === model.id);
        if (!current || distributedProfile(current) || !backendVisible(live.data, backendId(current)) ||
          current.launchPreference?.identity !== model.launchPreference?.identity) return false;
        const next = catalogControls(live, current);
        if (operation === "restart") {
          if (!quick.switchPreset || quick.startDisabled || !next.quick.switchPreset || next.quick.startDisabled) return false;
        } else if (disabled || next.disabled || next.action !== operation) return false;
        if (operation === "stop") return controller.stopModel(model.id);
        if (!sameChoice(choice, next.choice)) return false;
        if (operation === "recheck") return controller.previewAutomatic(model.id, false);
        return controller.startModel(model.id, origin, quick.activation);
      };
      const meta = [backendName, remote ? location : endpointModel(model) ? summary || location : null,
        localDeviceTarget(model) ? cardDeviceSummary(model, state.data,choice) : null,
        Number.isFinite(size) && size > 0 ? assetSize(size) : null].filter(Boolean);
      const moreLabel=t("{} 的更多操作",name);
      const commands=h("div", {className:"localinfer-card-actions"},
        recipeShortcut,
        h(Button,{variant:"ghost","data-model-open":"logs","aria-label":t("日志")+" · "+name,onClick:()=>choose(model,"logs",origin)},t("日志")),
        h("button", {type:"button",ref:toggle,className:"ninfer-button ninfer-button--ghost li-card-more",title:moreLabel,
          "data-card-more":model.id,"aria-label":moreLabel,"aria-expanded":expanded,onClick:()=>setExpanded(!expanded)},h(Icon,{name:"more",size:16})),
        quick.running && quick.switchPreset ? h(Button, { variant:"primary",icon:"refresh",disabled:quick.startDisabled,
          "data-model-quick-action":"restart","aria-label":quick.startLabel+" "+name,onClick:()=>run("restart") },quick.startLabel) : null,
        h(Button,{variant:quick.running || !inPinnedSection ? "secondary" : "primary",className:"localinfer-pinned-action",
          "data-model-quick-action":action,disabled,"aria-label":`${label} ${name}`,onClick:()=>run(action)},label));
      const extra=expanded ? h(React.Fragment,null,
        !endpointModel(model) && summary && summary!==backendName ? h("span", {className:"ninfer-muted"},summary) : null,
        h(Button, {variant:"ghost",onClick:()=>choose(model,"parameters",origin)},t("参数")),
        canCopyInstance(state.data,model) ? h(Button,{variant:"ghost",icon:"copy","data-instance-copy":model.id,
          disabled:Boolean(quick.busy),onClick:()=>controller.openInstance(false,model.id)},t("复制为独立实例")) : null,
        type==="llamacpp" && canCopyInstance(state.data,model) ? h(Button,{variant:"ghost",icon:"remote","data-instance-rpc":model.id,
          disabled:Boolean(quick.busy),onClick:()=>controller.openInstance(true,model.id)},t("创建多机部署")) : null,
        localModelAssets(model) || sshManagedModel(model) ? h(Button, {variant:"ghost","aria-haspopup":"dialog",
          "aria-label":t("管理 {} 的{}",name,assetTitle("model")),onClick:()=>controller.openAssets("model",model.id)}, t("模型文件")) : null) : null;
      return h("article", { className: "ninfer-model" + (inPinnedSection ? " localinfer-pinned-card" : ""),
        onKeyDown:event=>{if(event.key==="Escape"&&expanded&&!state.presetReview&&!event.defaultPrevented&&!event.nativeEvent?.isComposing&&event.target?.tagName!=="SELECT"){setExpanded(false);toggle.current?.focus();}},
        "data-model-backend": type, "data-model-id": model.id, "data-model-node": nodeId, "aria-labelledby": `localinfer-card-${key}` },
        h("div", { className: "li-catalog-identity" },
          h("div", null,
            h("button", { id: `localinfer-card-${key}`, type: "button", className: "ninfer-model-select", "aria-label": name, "data-model-open":"parameters",title:t("打开 {} 的参数",name),
              "aria-describedby": `${summaryId} ${summaryId}-status`, onClick: () => choose(model, "parameters", origin) },
              h("strong", { className: "ninfer-model-name" }, name)),
            h("div", {className:"localinfer-model-brief",id:summaryId,title:meta.join(" · ")},
              remote ? h("span", { className: "localinfer-remote-icon", role: "img", "aria-label": t("远端"), title: t("远端 · ") + location }, h(Icon, { name: "remote", size: 13 })) : null,
              h("span",null,meta.join(" · ")))),
          h("span", { id: summaryId + "-status" }, h(Badge, { model })),
          h(Button,{variant:"ghost",icon:"pin",className:"localinfer-pin-button",title:pinLabel,"aria-pressed":pinned,"aria-label":`${pinLabel} ${name}`,
            disabled:Boolean(quick.busy),onClick:()=>controller.togglePin(model.id)})),
        h(CardPreset, { key: model.id, model, state, controller, origin, compactActions:commands, expanded, extra }),
        !quick.running && !quick.readyEngine && !quick.endpointConnection ? h("div", { className: "li-catalog-remedy" },
            h("span", null, t("运行时未就绪")), quick.remote ? openNodes && h(Button, { variant: "ghost", onClick: () => openNodes() }, t("查看节点"))
              : openEngines && h(Button, { variant: "ghost", onClick: () => openEngines("runtimes") }, t("管理运行时"))) : null);
    }

    // The node filter and the cards must agree. Never render URL credentials,
    // paths, query strings or fragments as a machine's identity.
    function catalogLocation(data, id) {
      const node = data?.nodes?.find((item) => item.id === id);
      if (id === "local") return t(node?.name || "本机");
      const name = node?.name || id;
      const address = node?.kind === "ssh" ? node.host : connectionOrigin(node?.baseURL);
      return address && address !== name ? `${name} · ${address}` : name;
    }

    function catalogControls(state, model) {
      const quick = modelLaunchControls(state, model, state.drafts[model.id]);
      const choice = launchChoice(state, model.id);
      const auto = choice.mode === "auto" && launchPreviewRecord(state, model, false, choice);
      const recheck = quick.needsRecheck ?? Boolean(auto?.plan?.blocked || auto?.error);
      const action = quick.running ? "stop" : recheck ? "recheck" : "start";
      const label = quick.running ? quick.stopLabel : recheck ? t("重新预检") : quick.startLabel;
      const disabled = quick.running ? quick.stopDisabled : recheck ? !quick.canRecheck : quick.startDisabled;
      return { quick, choice, action, label, disabled };
    }

    function IssueList({ issues }) {
      return issues?.length ? h("ul", { className: "ninfer-issues" }, issues.map((issue, index) => h("li", { key: index }, h("code", null, issue.path || ""), " ", issue.message || text(issue), issue.code ? h("small", null, " · " + issue.code) : null))) : null;
    }
    // Variable-height cards, expanded details and the responsive two-column
    // grid can't safely infer an index from scrollTop. Window the final order,
    // never the input to search, sorting, counts or pin membership.
    const libraryPageSize = 48, recipePageSize = 24;
    function listWindow(rows, requested, size = libraryPageSize) {
      const pages = Math.max(1, Math.ceil(rows.length / size));
      const current = Math.max(0, Math.min(requested || 0, pages - 1)), start = current * size;
      return { count: rows.length, current, pages, size, start, items: rows.slice(start, start + size) };
    }
    function ListPager({ id, label, page, select, disabled }) {
      const { current, pages, count } = page;
      if (pages < 2) return null;
      const go = next => {
        if (!disabled && next !== current && next >= 0 && next < pages) select(next);
      };
      // Keep focus on the invoking button even when it becomes a boundary.
      const button = (action, title, next) => h(Button, { variant:"ghost", disabled, "data-list-page":action,
        "aria-disabled":Boolean(disabled || next === current || next < 0 || next >= pages), onClick:() => go(next) }, title);
      return h("div", { className:"li-scan-pages", role:"group", "data-list-pager":id, "aria-label":t("{}分页", label), onKeyDown:event => {
        if (disabled || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent?.isComposing) return;
        const next = { Home:0, End:pages - 1, PageUp:current - 1, PageDown:current + 1 }[event.key];
        if (Number.isInteger(next)) { event.preventDefault(); go(next); }
      } }, h("span", { role:"status" }, t("第 {} / {} 页 · 共 {} 项", current + 1, pages, count)),
      pages > 2 ? button("first", t("首页"), 0) : null, button("prev", t("上一页"), current - 1),
      button("next", t("下一页"), current + 1), pages > 2 ? button("last", t("末页"), pages - 1) : null);
    }
    function LibraryRawFiles({ files }) {
      const [current, select] = React.useState(0);
      const page = listWindow(files || [], current, 64);
      return h(React.Fragment, null, h(ListPager, { id:"raw", label:t("原始文件明细"), page, select }),
        h("div", { className:"ninfer-library-raw", key:page.current }, page.items.map((file, index) => h("div", { key:index },
          h("code", null, file.path), h("span", null, bytes(file.bytes)), file.errors ? h(IssueList, { issues:file.errors }) : null))));
    }
    function LibraryView({ library, models, query, sort, choose, bind, kind, setKind, scroll }) {
      const [rawFiles, setRawFiles] = React.useState(false);
      const rows = React.useMemo(() => libraryEntries(library, kind, query, sort), [library?.entries, kind, query, sort, uiLanguage]);
      // The library may arrive only after the picker mounts. Resolve the
      // target against the *filtered, sorted* rows, not a remembered offset.
      const returning = React.useMemo(() => scroll.returnId ? rows.findIndex(entry => entry.kind === "main" &&
        entry.available === true && entry.profileIds?.includes(scroll.returnId)) : -1, [rows, scroll.returnId]);
      const counts = React.useMemo(() => {
        const sizes = new Map();
        for (const entry of library?.entries || []) {
          sizes.set(entry.kind, (sizes.get(entry.kind) || 0) + 1);
          if (incompleteEntry(entry)) sizes.set("incomplete", (sizes.get("incomplete") || 0) + 1);
        }
        return sizes;
      }, [library?.entries]);
      if (!library) return h("div", { className: "ninfer-empty ninfer-empty--small" }, t("尚未扫描文件库。请在目录设置中预览扫描结果。"));
      const entries = library.entries || [], totals = library.totals || {};
      const page = listWindow(rows, returning >= 0 ? Math.floor(returning / libraryPageSize) : scroll.page);
      const kinds = [["all", t("全部"), entries.length], ...Object.entries(libraryKinds).map(([key, label]) => [key, label, counts.get(key) || 0]), ["incomplete", t("不完整 / 错误"), counts.get("incomplete") || 0]];
      const profiles = new Map(models.map((model) => [model.id, model])), linked = new Set();
      return h("div", { className: "ninfer-library" },
        h("div", { className: "ninfer-library-summary" }, h("span", null, entries.length + t(" 条目 · ") + (totals.files ?? library.files?.length ?? 0) + t(" 文件")), h("span", { className: library.complete === false ? "ninfer-field-error" : "ninfer-muted" }, library.complete === false ? t("扫描未完整") : t("目录遍历完成")), h("span", { className: "ninfer-muted" }, t("格式识别不代表实机兼容"))),
        h("label", { className: "ninfer-library-kind" }, t("条目类型"), h("select", { className: "ninfer-input", "aria-label": t("筛选模型库文件类型"), value: kind, onChange: (event) => setKind(event.target.value) }, kinds.map(([key, label, count]) => h("option", { key, value: key }, label + " · " + count)))),
        h("div", { className: "ninfer-library-count", role: "status" }, t("显示 {} / {} 条目", rows.length, entries.length)),
        h(ListPager, { id:"files", label:t("全部文件"), page, select:scroll.turn }),
        h("div", { className: "ninfer-library-list", ...scroll.viewport }, page.items.map((entry) => {
          const profileId = entry.kind === "main" && entry.available === true ? entry.profileIds?.find((id) => profiles.has(id)) : null;
          const target = profileId && !linked.has(profileId) ? `localinfer-card-catalog-${encodeURIComponent(profileId)}` : undefined;
          if (profileId) linked.add(profileId);
          return h("details", { key: entry.id || entry.path, className: "ninfer-library-entry" },
            h("summary", null, h("span", { className: "ninfer-library-name", title: entry.path }, entry.name || filename(entry.path)), h("span", { className: "ninfer-library-tag" }, libraryKinds[entry.kind] || t("未识别")), h("span", { className: entry.available === false ? "ninfer-field-error" : "ninfer-muted" }, entry.available === false ? entry.shards?.complete === false ? t("缺片") : entry.errors?.length ? t("读取错误") : entry.kind === "main" ? t("不可用") : t("未识别") : entry.format?.toUpperCase() || t("未知格式")), h("span", { className: "ninfer-muted" }, bytes(entry.totalBytes ?? entry.bytes)), profileId ? h(Button, { id: target, variant: "ghost", onClick: (event) => { event.preventDefault(); event.stopPropagation(); choose(profiles.get(profileId), "parameters", "catalog"); } }, t("打开配置")) : null),
            h("div", { className: "ninfer-library-details" }, h("code", null, entry.path), h("span", { className: "ninfer-muted" }, [entry.architecture, entry.nativeContext ? compactNumber(entry.nativeContext, "max-context") + t(" 原生上下文") : "", entry.available ? t("容器已识别 · 运行兼容性未验证") : t("容器或分片需处理")].filter(Boolean).join(" · ")),
              entry.shards ? h("span", { className: "ninfer-muted" }, t("分片 {} / {}", entry.shards.present, entry.shards.expected) + (entry.shards.missing?.length ? t(" · 缺少 ") + entry.shards.missing.join(", ") : "")) : null,
              detectedBinding(entry) && bind ? h(Button, { variant: "ghost", "data-bind-model-entry": entry.id || entry.path, onClick: () => bind(entry) }, t("绑定引擎")) : null,
              entry.warnings?.map((warning, index) => h("span", { className: "ninfer-field-hint", key: index }, warning)), h(IssueList, { issues: entry.errors })));
        })),
        h("details", { className: "ninfer-library-diagnostics" }, h("summary", null, t("扫描目录与错误 · ") + (library.roots?.length || 0) + t(" 根目录 · ") + (library.errors?.length || 0) + t(" 错误")),
          library.roots?.map((root, index) => h("div", { className: "ninfer-scan-root", key: index }, h("code", null, root.path), h("span", null, ({ scanned: t("已扫描"), overlap: t("重复目录已合并"), error: t("扫描失败") }[root.status] || root.status) + " · " + (root.files ?? 0) + t(" 文件 · ") + (root.directories ?? 0) + t(" 目录")), h(IssueList, { issues: root.errors }))), h(IssueList, { issues: library.errors })),
        h("details", { className: "ninfer-library-diagnostics", onToggle: (event) => setRawFiles(event.currentTarget.open) }, h("summary", null, t("原始文件明细 · ") + (library.files?.length || 0)), rawFiles ? h(LibraryRawFiles, { files:library.files }) : null));
    }

    function ArchivedProfiles({ data, controller, busy, distributed = false, expanded = false }) {
      const [pending, setPending] = React.useState(null);
      const [selectedVersions, setSelectedVersions] = React.useState(() => new Map());
      const [batchReview, setBatchReview] = React.useState(null);
      const rows = (data?.archivedModels || []).filter((model) => distributedProfile(model) === distributed);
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
      return rows.length ? h("details", { className: "localinfer-archived-models", "data-archived-models": true, open: expanded || undefined },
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
    function PinnedModels({ page, card, expanded, toggle, scroll, disabled }) {
      if (!page.count) return null;
      return h("section", { className: "localinfer-pinned-models", "aria-labelledby": "localinfer-pinned-title" },
        h("h3", { id: "localinfer-pinned-title" },
          h("button", { type: "button", "aria-expanded": expanded, "aria-controls": "localinfer-pinned-grid", onClick: toggle },
            h(Icon, { name: "chevron", size: 13 }), t("置顶模型"), h("span", { className: "ninfer-muted" }, page.count))),
        expanded ? h(ListPager, { id:"pinned", label:t("置顶模型"), page, select:scroll.turn, disabled }) : null,
        h("div", { className: "ninfer-models" + (page.count > 8 ? " is-scrollable" : ""), id: "localinfer-pinned-grid", hidden: !expanded, ...(expanded && scroll.viewport) },
          expanded ? page.items.map((model) => card(model, true)) : null));
    }
    function ManagedDirectory({ state, controller, context, section = false }) {
      const saved = managedDirectoryPath(state.data);
      if (saved === null) return null;
      const { draft, error } = state.managedDirectory;
      const value = draft ?? saved;
      const path = value.trim();
      const changed = path !== saved;
      const validation = changed && !validLocalPath(path) ? t(managedDirectoryInvalid) : "";
      const saving = state.busy?.type === "managed-directory:save";
      const disabled = Boolean(state.busy || state.recipeTask?.pending) || state.modelDownloads.pending?.action === "start";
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
    const modelDownloadNetworks = translatedLabels({ dual: "IPv4 + IPv6", ipv4: "仅 IPv4", ipv6: "仅 IPv6" });
    const modelDownloadStatuses = translatedLabels({ queued: "排队中", downloading: "下载中", verifying: "校验中", paused: "已暂停", error: "下载失败", completed: "已完成" });

    function DownloadReuse({ value, job }) {
      if (!value.filesReusable || !Number.isSafeInteger(value.bytesToDownload)) return null;
      return h("p", {className:"ninfer-field-hint"}, t("预计下载 {}", assetSize(value.bytesToDownload)), " · ",
        job ? t("已复用 {} 个文件（{}）", value.filesReused || 0, assetSize(value.bytesReused || 0))
          : t("可复用 {} 个文件（{}）", value.filesReusable, assetSize(value.bytesReusable)));
    }

    function ModelDownloadPreview({ plan, directory, starting, disabled, onStart }) {
      const [showFiles, setShowFiles] = React.useState(false);
      const exactSize = plan.bytesTotal.toLocaleString(uiLocale()) + " B";
      const size = plan.bytesTotal >= 1024 ** 2 ? `${assetSize(plan.bytesTotal)}（${exactSize}）` : exactSize;
      const summary = [modelDownloadProviders[plan.provider], plan.repo, modelDownloadNetworks[plan.network]].filter(Boolean).join(" · ");
      return h("div", { className: "localinfer-model-download-preview" },
        h("div", { className: "localinfer-model-download-line", role: "status" },
          h("strong", null, t("{} 个文件 · {}", plan.filesTotal.toLocaleString(uiLocale()), size)),
          h("span", { className: "ninfer-muted", title: text(plan.revision) }, summary, plan.revision ? " · " + text(plan.revision).slice(0, 12) : "")),
        h(DownloadReuse, { value:plan }),
        h(ManagedDestination, { directory, path: plan.destination, label: t("下载位置") }),
        h("div", { className: "localinfer-model-download-line" },
          plan.files.length === 1 ? h("code", null, plan.files[0].path) : h("details", {
            onToggle: (event) => setShowFiles(event.currentTarget.open),
          }, h("summary", null, t("查看文件清单")), showFiles ? h("ul", { className: "localinfer-model-download-files" }, plan.files.map((file) =>
            h("li", { key: file.path }, h("code", null, file.path), " · ", assetSize(file.size)))) : null),
          h(Button, { variant: "primary", disabled, onClick: onStart }, starting ? t("正在提交…") : t("开始下载"))));
    }

    function ModelDownloadJob({ job, pending, error, onAction, onImport, importDisabled, recipeLink }) {
      const [selection, setSelection] = React.useState("");
      const completed = job.status === "completed";
      const paths = modelDownloadPaths(job);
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
        h(DownloadReuse, { value:job, job:true }),
        job.error ? h("div", { className: "ninfer-inline-error" }, h(ErrorMessage, { value: job.error })) : null,
        error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: error })) : null,
        completed && job.path ? h("code", { className: "ninfer-field-hint" }, text(job.path)) : null,
        completed && paths.length ? h("div", { className: "localinfer-model-download-line" },
          paths.length > 1 ? h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("选择导入路径")),
            h("select", { className: "ninfer-input", value: selectedPath, onChange: (event) => setSelection(event.target.value) },
              h("option", { value: "" }, t("请选择模型文件或目录")), paths.map((path) => h("option", { value: path, key: path }, path)))) : null,
          h(Button, { disabled: importDisabled || !selectedPath, onClick: () => onImport(selectedPath) }, t("导入模型")),
          selectedPath && recipeLink?.(job, selectedPath)) : null,
        completed && !paths.length ? h("p", { className: "ninfer-field-hint" }, t("此下载没有可导入的模型。")) : null);
    }

    function ModelDownloadPanel({ controller, state, onImport, importDisabled, recipeLink, loadMatches }) {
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
            h("span", { id: MODEL_DOWNLOAD_ID + "-network" }, t("所选网络策略适用于 API 请求、文件下载及所有重定向。")))),
        actionError && !jobs.some((job) => job.id === actionError.id) ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: actionError })) : null,
        plan ? h(ModelDownloadPreview, { key: plan.id, plan, directory: managedDirectoryPath(state.data), starting: pending?.action === "start", disabled: Boolean(pending) || !directoryReady,
          onStart: () => controller.modelDownloadAction("start", plan.id) }) : null,
        listError ? h("div", { className: "localinfer-model-download-line" },
          h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: listError })),
          h(Button, { variant: "ghost", disabled: loading || working, onClick: () => controller.refreshModelDownloads() }, t("重试读取任务"))) : null,
        loading && !jobs.length && !listError ? h("p", { className: "ninfer-field-hint", role: "status" }, t("正在读取下载任务…")) : null,
        loadMatches && jobs.some(job => modelDownloadPaths(job).length) ? h(CatalogDetailNotice, {controller, state, field:"recipeStudio"}) : null,
        jobs.length ? h("ul", { className: "localinfer-model-download-jobs", role: "list", "aria-label": t("模型下载任务") },
          jobs.map((job) => h(ModelDownloadJob, { key: job.id, job, pending, error: actionError?.id === job.id ? actionError : null,
            onAction: controller.modelDownloadAction, onImport, importDisabled, recipeLink }))) : null);
    }

    // Search may contain a pasted URL or key. Such a query works in the
    // current view but, like import credentials, never crosses a route change.
    function rememberedCatalogQuery(value) {
      return typeof value === "string" && value.length <= 512 &&
        !/[:][/]{2}|[?&=@#\r\n]|\b(?:api[-_ ]?key|authorization|bearer|password|secret|token)\b|\b(?:sk-|hf_)[a-z0-9_-]{8,}/i.test(value) ? value : "";
    }

    function useLibraryScroll(memory, field, models, view) {
      const viewport = React.useRef(null);
      const pageField = field + "Page", chosenAt = pageField + "ChosenAt";
      const returnId = memory.current[chosenAt] === view.serial ? null : view.returnId;
      const [{page}, setPage] = React.useState(() => {
        // A rename or a pin change in the editor may have moved the card.
        const index = returnId ? models?.findIndex(model => model.id === returnId) : -1;
        return {page:index >= 0 ? Math.floor(index / libraryPageSize) : memory.current[pageField] || 0};
      });
      const props = React.useMemo(() => ({
        ref(node) {
          viewport.current = node;
          if (node && Number.isFinite(memory.current[field])) node.scrollTop = memory.current[field];
        },
        onScroll(event) { memory.current[field] = event.currentTarget.scrollTop; },
      }), [memory, field]);
      const turn = next => {
        memory.current[pageField] = next;
        // A subpage can unmount this list without changing the Studio view.
        // An explicit turn or filter now takes priority over the old return ID.
        memory.current[chosenAt] = view.serial;
        setPage({page:next});
        memory.current[field] = 0;
        if (viewport.current) viewport.current.scrollTop = 0;
      };
      return { props:{ viewport:props, page, turn, returnId }, reset:() => turn(0) };
    }

    function CatalogToolbar({ view, update, locations, data, files = false, links }) {
      const { query, sort, location, status } = view;
      return h("div", { className: "ninfer-catalog-toolbar" },
        h("label", { className: "ninfer-search" }, h(Icon, { name: "search", size: 15 }),
          h("input", { type: "search", "aria-label": t("搜索模型库"), placeholder: t("搜索名称、架构或路径…"),
            value: query, autoComplete: "off", onChange: (event) => update({ query: event.target.value,
              ...(files ? { catalogScrollPage:0, pinScrollPage:0, pinScroll:0 } : {}) }) })),
        !files && locations.some((id) => id !== "local") ? h("select", {
          className: "ninfer-input localinfer-location-filter", "aria-label": t("按部署节点筛选模型"), "data-model-filter": "node", value: location,
          onChange: (event) => update({ location: event.target.value }),
        }, h("option", { value: "" }, t("所有节点")), locations.map((id) => h("option", { key: id, value: id }, catalogLocation(data, id)))) : null,
        !files ? h("select", { className: "ninfer-input", "aria-label": t("按运行状态筛选模型"), "data-model-filter": "status", value: status,
          onChange: (event) => update({ status: event.target.value }) },
          h("option", { value: "all" }, t("全部状态")), h("option", { value: "running" }, t("运行中")), h("option", { value: "error" }, t("异常"))) : null,
        h("select", { className: "ninfer-input", "aria-label": t("模型库排序"), "data-model-filter": "sort", value: sort,
          onChange: (event) => update({ sort: event.target.value, ...(files ? { catalogScrollPage:0 } : {}) }) },
          h("option", { value: "name" }, t("名称排序")), h("option", { value: "size" }, t("大小排序"))), links);
    }

    // This is a local display preference, independent of the global engine
    // visibility setting. Only backend IDs, never model IDs, queries or paths.
    const catalogTabsKey = "dsh-localinfer:catalog-hidden-tabs:v1";
    function readHiddenTabs() {
      try {
        const saved = JSON.parse(globalThis.localStorage?.getItem(catalogTabsKey) || "[]");
        return stringIds(saved).filter(id => id !== "all" && /^[a-z0-9][a-z0-9_.-]{0,95}$/.test(id));
      } catch { return []; }
    }

    function CatalogPages({ backends, tabs, category, counts, total, count, select, hiddenTabs, setHidden, hiddenEngines, openEngines }) {
      const [editing, setEditing] = React.useState(false), [temporary, setTemporary] = React.useState(false);
      const trigger = React.useRef(null);
      const close = () => { setEditing(false); trigger.current?.focus(); };
      const change = ids => {
        setHidden(ids);
        try {
          const storage = globalThis.localStorage;
          storage?.setItem(catalogTabsKey, JSON.stringify(ids));
          setTemporary(!storage);
        } catch { setTemporary(true); }
      };
      const toggleTab = (id, checked) => {
        const hidden = new Set(hiddenTabs);
        if (checked) hidden.delete(id); else hidden.add(id);
        change([...hidden]);
      };
      const allVisible = tabs.length === backends.length;
      const pages = [["all", t("全部"), total], ...tabs.map(({id, name}) => [id, name || id, counts.get(id) || 0])];
      return h("div", { className: "li-catalog-categories", onKeyDown: event => {
        if (editing && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent?.isComposing) {
          event.preventDefault(); close();
        }
      } },
        h("div", { className: "li-catalog-heading" },
          h("h3", { className: "li-model-divider", id: "localinfer-list-title" }, t("模型列表"), h("span", { className: "ninfer-muted" }, count)),
          h("button", { type: "button", className: "ninfer-button ninfer-button--ghost", ref: trigger,
            "aria-expanded": editing, "aria-controls": editing ? "localinfer-tab-choices" : undefined, "data-catalog-pages": "customize",
            onClick: () => setEditing(!editing) }, h(Icon, { name: "settings", size: 15 }), t("显示后端"))),
        editing ? h("div", { className: "li-catalog-choices", id: "localinfer-tab-choices", role: "group", "aria-label": t("选择显示的后端分页") },
          h("div", { className: "li-catalog-options" }, backends.map(({id, name}) =>
            h("label", { className: "ninfer-checkbox", key: id },
              h("input", { type: "checkbox", "data-catalog-tab-choice": id, checked: !hiddenTabs.includes(id),
                onChange: event => toggleTab(id, event.target.checked) }), name || id))),
          h("div", { className: "li-catalog-options" },
            h("span", { className: "ninfer-field-hint" }, t("只调整分页，隐藏的后端仍可在「全部」中查看。")),
            h(Button, { variant: "ghost", "aria-disabled": allVisible, onClick: () => {
              if (!allVisible) change(hiddenTabs.filter(id => !backends.some(row => row.id === id)));
            } }, t("全部显示")),
            h(Button, { variant: "ghost", onClick: close }, t("完成"))),
          hiddenEngines.length ? h("div", { className: "li-catalog-options" },
            h("span", { className: "ninfer-field-hint" }, t("已在引擎管理中隐藏：{}", hiddenEngines.join("、"))),
            openEngines ? h(Button, { variant: "ghost", onClick: () => openEngines("runtimes") }, t("引擎管理")) : null) : null,
          temporary ? h("span", { className: "ninfer-field-hint", role: "status" }, t("无法保存到本机，本次选择仅在当前工作区生效。")) : null) : null,
        h(StudioTabs, { id: "catalog", label: t("模型后端分类"), className: "ninfer-catalog-tabs", itemAttribute: "data-model-category",
          current: category, select, items: pages.map(([key, name, size]) => [key, h(React.Fragment, null, name, h("span", null, size))]) }));
    }

    function ModelCatalog({ controller, state, models, backends, tabs, view, update, choose, openEngines, openNodes, links, memory, recipeShortcut }) {
      const locations = [...new Set(models.map((model) => model.nodeId || "local"))];
      const { category, query, sort, status, pinsExpanded } = view;
      const location = locations.includes(view.location) ? view.location : "";
      const [matchesCollapsed, setMatchesCollapsed] = React.useState(false);
      const filter = patch => {
        catalog.reset();
        if (!owns(patch, "sort")) { pins.reset(); setMatchesCollapsed(false); }
        update(patch);
      };
      const select = key => {
        if (category !== key) { catalog.reset(); update({ category: key }); }
      };
      const setHidden = hiddenTabs => {
        if (hiddenTabs.includes(category)) { catalog.reset(); update({ hiddenTabs, category: "all" }); }
        else update({ hiddenTabs });
      };
      const scoped = models.filter((model) => {
        if (location && (model.nodeId || "local") !== location) return false;
        if (status === "running" && !isRunning(model)) return false;
        if (status === "error" && (isRunning(model) || isTransitioning(model) ||
          !(tone(model) === "error" || /^(missing|unavailable|offline|blocked)$/.test(model.status) || model.available === false || model.lastError || model.error))) return false;
        return modelMatches(model, query);
      });
      // Shared search, node and status controls apply to both sections. Backend
      // pages and their counts apply only to the unpinned list below the shelf.
      const filtered = Boolean(location || status !== "all" || query.trim());
      const pinnedIds = new Set(stringIds(state.data?.settings?.pinnedModelIds));
      const byId = new Map(scoped.map(model => [model.id, model]));
      const pinned = [...pinnedIds].map(id => byId.get(id)).filter(Boolean);
      const unpinned = scoped.filter(model => !pinnedIds.has(model.id));
      const counts = new Map();
      for (const model of unpinned) counts.set(backendId(model), (counts.get(backendId(model)) || 0) + 1);
      const onPage = model => category === "all" || backendId(model) === category;
      const visible = unpinned.filter(onPage);
      const hiddenEngines = backendCatalog(state.data).filter(row => !backendVisible(state.data, row.id)).map(row => row.name || row.id);
      const collator = new Intl.Collator(uiLocale(), { numeric: true });
      visible.sort((a, b) => (sort === "size" ? (b.totalBytes || b.bytes || 0) - (a.totalBytes || a.bytes || 0) : 0) ||
        collator.compare(a.name || a.id, b.name || b.id) || collator.compare(a.id, b.id));
      const catalog = useLibraryScroll(memory, "catalogScroll", visible, state.view);
      const pins = useLibraryScroll(memory, "pinScroll", pinned, state.view);
      // A refresh can shift a pending, card-local confirmation across a page
      // boundary. Keep its original card mounted, never a substitute by index.
      const reviewing = (rows, origin) => state.presetReview?.origin === origin
        ? rows.findIndex(model => presetKey(model.id, false) === state.presetReview.key) : -1;
      const inList = reviewing(visible, "catalog"), inPins = reviewing(pinned, "pinned");
      const page = listWindow(visible, inList >= 0 ? Math.floor(inList / libraryPageSize) : catalog.props.page);
      const shelf = listWindow(pinned, inPins >= 0 ? Math.floor(inPins / libraryPageSize) : pins.props.page);
      const locked = Boolean(state.assetManager || state.modeReview || inList >= 0 || inPins >= 0);
      const card = (model, inPinnedSection = false) => h(ModelEntry, { key: model.id, model, controller, state, choose,
        pinned: pinnedIds.has(model.id), inPinnedSection, openEngines, openNodes, recipeShortcut:recipeShortcut?.(model) });
      return h(React.Fragment, null,
        h(CatalogToolbar, { view: { ...view, location }, update: filter, locations, data: state.data, links }),
        filtered ? h("div", { className: "li-catalog-result" },
          h("span", { role: "status" }, t("匹配 {} / {} 个模型", scoped.length, models.length)),
          h(Button, { variant: "ghost", onClick: () => filter({ status: "all", location: "", query: "" }) }, t("清除筛选"))) : null,
        h(PinnedModels, { page:shelf, card, expanded: inPins >= 0 || (filtered ? !matchesCollapsed : pinsExpanded), scroll: pins.props, disabled:locked,
          toggle: () => filtered ? setMatchesCollapsed(!matchesCollapsed) : update({ pinsExpanded: !pinsExpanded }) }),
        h(CatalogPages, { backends, tabs, category, counts, total: unpinned.length, count: visible.length, select, hiddenTabs: view.hiddenTabs, setHidden, hiddenEngines, openEngines }),
        h("div", { role: "tabpanel", id: "li-catalog-pane-" + category, "aria-labelledby": "li-catalog-" + category, tabIndex: 0 },
          h(ListPager, { id:"catalog", label:t("模型列表"), page, select:catalog.props.turn, disabled:locked }),
          visible.length ? h("div", { id: "localinfer-catalog-grid", className: "ninfer-models" + (visible.length > 8 ? " is-scrollable" : ""),
            role: "group", "aria-labelledby": "localinfer-list-title", ...catalog.props.viewport }, page.items.map(model => card(model)))
            : h("div", { className: "ninfer-empty ninfer-empty--small", role: "status" }, state.loading ? t("正在读取模型…")
              : filtered && pinned.length && !unpinned.length ? t("匹配的模型都在上方置顶区。")
              : pinned.some(onPage) ? t("此页匹配的模型均已置顶，请在上方查看。")
              : filtered && scoped.length ? t("当前分页没有匹配的未置顶模型。")
              : category !== "all" && !filtered ? t("此后端尚无模型。导入本机模型，或连接已有推理服务。") : t("没有匹配的模型。"))));
    }

    function instanceDeviceDraft(source,form) {
      const options={...source.options,...form.options};
      if (ggufBackend(backendId(source))) options["tensor-split"]=form.tensorSplit;
      return {...form,engineType:backendId(source),nodeId:"local",engineRuntimeId:form.engineRuntimeId || source.engineRuntimeId || source.resolvedRuntime?.id || "",options,env:source.env};
    }
    function InstanceSplit({form,edit}) {
      return h("div",{className:"li-instance-section"},
        h("label",{className:"ninfer-field"},h("span",{className:"ninfer-field-title"},t("张量分片比例（可选）")),
          h("input",{className:"ninfer-input",value:form.tensorSplit,placeholder:t("留空由引擎分配，例如 1,1"),"data-instance-split":true,
            onChange:e=>edit({tensorSplit:e.target.value})})),
        h("div",{className:"li-instance-row"},h("span",{className:"ninfer-field-hint"},t("手动比例按运行时列出的设备顺序填写，不是主机顺序。先核对设备列表。")),
          form.tensorSplit ? h(Button,{variant:"ghost","data-reset-split":true,onClick:()=>edit({tensorSplit:""})},t("清除分片比例")) : null));
    }
    function InstanceWorkers({ state, form, edit, openNodes }) {
      const nodes=(state.data.nodes || []).filter(node=>node.id!=="local" && node.rpcEndpoint);
      const selected=form.rpcNodeIds;
      const choices=[...nodes,...selected.filter(id=>!nodes.some(row=>row.id===id)).map(id=>({id,enabled:false}))];
      const setWorkers=rpcNodeIds=>edit({rpcNodeIds});
      return h("section",{className:"li-instance-section","aria-label":t("工作节点")},
        h("div",{className:"li-instance-row"},h("h4",null,t("工作节点")," · ",selected.length),
          h(Button,{variant:"ghost",onClick:openNodes},t("管理节点与设备"))),
        h("p",{className:"ninfer-field-hint"},t("本机负责读取 GGUF 并协调推理。工作节点使用各自 RPC Worker 的设备，不需要复制完整权重。")),
        choices.length ? h("div",{className:"li-instance-workers"}, choices.map(node=>{
          const index=selected.indexOf(node.id), unavailable=!node.rpcEndpoint || node.enabled===false || node.resource?.aliasOf;
          const worker=node.rpcWorker, status=unavailable ? t("不可用") : worker?.status==="running" ? t("Worker 运行中") :
            worker?.status==="stopped" ? t("Worker 未启动") : t("Worker 待核验");
          return h("label",{key:node.id,className:"li-instance-worker","data-selected":index>=0},
            h("input",{type:"checkbox","data-instance-node":node.id,checked:index>=0,disabled:index<0 && Boolean(unavailable),
              onChange:e=>setWorkers(e.target.checked ? [...selected,node.id] : selected.filter(id=>id!==node.id))}),
            h("span",null,h("strong",null,index>=0 ? (index+1)+" · " : "",node.name || node.id),
              h("small",null,[status,worker?.status==="running" && worker.device,node.rpcEndpoint].filter(Boolean).join(" · "))));
        })) : h("p",{className:"ninfer-field-hint"},t("请在「节点与集群」登记工作节点并配置 RPC 端点。")),
        selected.length ? h(RpcBudget,{data:state.data,nodeId:"local",peers:selected}) : null);
    }

    function InstanceOptions({data,source,form,edit}) {
      const fields=instanceFields(data,source,form);
      const update=(key,value)=>{
        const options={...form.options};
        if (value==="" || value==null) delete options[key]; else options[key]=value;
        edit({options});
      };
      const orphans=Object.keys(form.options).filter(key=>!fields.some(row=>row.key===key));
      if (!fields.length && !orphans.length) return null;
      return h("details",{className:"ninfer-config-group li-instance-options"},
        h("summary",null,h("span",null,t("调整启动参数")),h("span",{className:"ninfer-group-count"},t("已修改 {} 项",Object.keys(form.options).length)),h(Icon,{name:"chevron",size:13,className:"ninfer-disclosure"})),
        h("div",{className:"ninfer-config-group-body"},h("p",{className:"ninfer-field-hint"},t("未修改项沿用来源配置。创建后，可在新实例中编辑完整参数。")),
          orphans.map(key=>h(Button,{key,variant:"ghost",onClick:()=>update(key,"")},t("移除不兼容的 --{}",key))),
          h("div",{className:"ninfer-parameter-grid"},fields.map(field=>h(Parameter,{key:field.key,field:{...field,storageKey:undefined,aliases:undefined,aliasPrimary:undefined,
            default:source.options?.[field.storageKey || field.key] ?? field.default},draft:{engineType:backendId(source),options:form.options},
            modified:owns(form.options,field.key),onOption:update})))));
    }

    // The transfer is data only. Resolve the opaque reference locally: even a
    // registered profile's ID or display name can contain private information.
    const rpcTuningSchema="localinfer.llamacpp-rpc/v1";
    const rpcTuningInvalid=()=>new Error(t("RPC 参数 JSON 无效。请核对字段、数值范围、运行时支持和分片比例。"));
    const rpcTuningChanged=()=>new Error(t("草稿已变化，请重新核对导入参数。"));
    const rpcTuningSources=data=>copySources(data,true).filter(m=>m.available!==false && validLocalPath(instanceWeight(m)) && /\.gguf$/i.test(instanceWeight(m)));
    const rpcTuningBinding=m=>stable([m.id,m.name,m.launchPreference?.identity,instanceWeight(m)]);
    async function rpcTuningTag(model) {
      if (!globalThis.crypto?.subtle) throw new Error(t("请通过本机或 HTTPS 打开工作区，以核对 RPC 预设来源。"));
      const bytes=new TextEncoder().encode(rpcTuningBinding(model));
      const digest=await globalThis.crypto.subtle.digest("SHA-256",bytes);
      return Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,"0")).join("");
    }
    function rpcTuningSplit(raw) {
      if (raw==="") return "";
      if (typeof raw!=="string" || raw.length>1024 || /[^0-9., ]/.test(raw)) throw rpcTuningInvalid();
      const parts=raw.split(",").map(s=>s.trim());
      if (parts.length<2 || parts.length>256 || parts.some(s=>!/^(?:\d+|\d*\.\d+)$/.test(s) || Math.fround(Number(s))<=0) ||
          !Number.isFinite(Math.fround(parts.reduce((sum,s)=>sum+Number(s),0)))) throw rpcTuningInvalid();
      return parts.join(",");
    }
    function rpcTuningOptions(data,model,form,input) {
      const fields=instanceFields(data,model,form), options={}, importing=input!==undefined;
      const values=importing ? input : form.options;
      if (!values || typeof values!=="object" || Array.isArray(values) || Object.keys(values).some(key=>!fields.some(f=>f.key===key))) throw rpcTuningInvalid();
      for (const field of fields) {
        const {key}=field, edited=owns(values,key);
        if (!edited && importing) continue;
        const raw=edited ? values[key] : model.options?.[field.storageKey || key];
        if (!edited && raw==null) continue;
        if (!instanceOptionKeys.llamacpp.includes(key) || field.readonly || field.readOnly ||
            (importing || !edited) && typeof raw!==field.type) throw rpcTuningInvalid();
        let value;
        try { value=optionValue(field,raw); } catch { throw rpcTuningInvalid(); }
        // Do not trust runtime-supplied choice strings, even when they match
        // the current editor schema. Only these public enums can cross hosts.
        const valid=key==="flash-attn" ? ["on","off","auto"].includes(value) : ["cache-type-k","cache-type-v"].includes(key)
          ? ["f32","f16","bf16","q8_0","q4_0","q4_1","iq4_nl","q5_0","q5_1"].includes(value)
          : ["temp","top-p"].includes(key) ? Number.isFinite(value) && value>=0 && value<=(key==="temp"?2:1)
          : Number.isSafeInteger(value) && value>=(key==="n-predict"?-1:key==="top-k"?0:1) && value<=(key==="top-k"?65536:10485760);
        if (!valid || typeof value!==field.type) throw rpcTuningInvalid();
        options[key]=value;
      }
      return options;
    }
    async function rpcTuningTransfer(snapshot,entry,json,replace) {
      const state=snapshot(), data=state?.data, revision=data?.revision, form=entry?.draft;
      const current=live=>!!live && live.view===state.view && live.instanceForm===entry && entry?.rpc && !entry.pending && !live.busy && !live.liveError && live.data?.revision===revision;
      if (!current(state) || !Number.isSafeInteger(revision) || revision<1) throw rpcTuningChanged();
      const sources=rpcTuningSources(data), selected=sources.find(m=>m.id===form.id);
      const mismatch=()=>new Error(t("请使用当前目录版本中已登记、名称与权重未变的本机 GGUF 导出的 RPC 预设。"));
      if (form.id && !selected) throw mismatch();
      if (json===undefined) {
        if (!selected) throw mismatch();
        const options=rpcTuningOptions(data,selected,form), tensorSplit=rpcTuningSplit(form.tensorSplit);
        const source=await rpcTuningTag(selected);
        if (!current(snapshot())) throw rpcTuningChanged();
        return pretty({schema:rpcTuningSchema,revision,source,options,tensorSplit});
      }
      let preset;
      try { if (typeof json==="string" && json.length<=8192) preset=JSON.parse(json); } catch { /* Never echo the input. */ }
      const keys=["schema","revision","source","options","tensorSplit"];
      if (!preset || typeof preset!=="object" || Object.keys(preset).length!==keys.length || !keys.every(k=>owns(preset,k)) ||
          preset.schema!==rpcTuningSchema || typeof preset.source!=="string" || !/^[0-9a-f]{64}$/.test(preset.source) ||
          !preset.options || typeof preset.options!=="object" || Array.isArray(preset.options) ||
          // No allowed string contains a colon. Reject duplicate members even
          // when JSON.parse would discard the first value silently.
          json.split(":").length-1!==keys.length+Object.keys(preset.options).length) throw rpcTuningInvalid();
      if (preset.revision!==revision) throw mismatch();
      const tensorSplit=rpcTuningSplit(preset.tensorSplit);
      let original;
      for (let i=0;i<sources.length && !original;i+=32) {
        const batch=sources.slice(i,i+32), tags=await Promise.all(batch.map(rpcTuningTag));
        if (!current(snapshot())) throw rpcTuningChanged();
        original=batch[tags.indexOf(preset.source)];
      }
      if (!original) throw mismatch();
      const target=selected || original, base=selected ? form : instanceForm(data,target,true);
      const options=rpcTuningOptions(data,target,base,preset.options);
      const draft={...base,options,tensorSplit,port:"",rpcNodeIds:[],deviceBinding:null,enableOffload:false};
      const bindings=[original,target].map(rpcTuningBinding);
      const matches=live=>current(live) && bindings.every(key=>rpcTuningSources(live.data).some(m=>rpcTuningBinding(m)===key));
      if (!matches(snapshot())) throw rpcTuningChanged();
      return {original,target,options,tensorSplit,matches,apply() {
        const live=snapshot();
        if (!matches(live)) throw rpcTuningChanged();
        rpcTuningOptions(live.data,rpcTuningSources(live.data).find(m=>m.id===target.id),base,options);
        // editInstance({id}) intentionally resets the form. Publish a single
        // complete draft instead, with no intermediate inherited device/peer.
        replace(draft);
      }};
    }

    function RpcTuningJSON({state,controller,locked}) {
      const entry=state.instanceForm, disabled=locked || !!state.liveError;
      const [json,setJSON]=React.useState(""), [result,setResult]=React.useState(null), serial=React.useRef(0);
      const reset=()=>{ ++serial.current; setResult(null); };
      const inspect=async exporting=>{
        if (disabled) return;
        const token=++serial.current;
        setResult({pending:true});
        try {
          const value=await controller.rpcTuning(entry,exporting ? undefined : json);
          if (token===serial.current) setResult(exporting ? {entry,revision:state.data.revision,text:value} : {proposal:value,token});
        } catch (error) { if (token===serial.current) setResult({error:error.message}); }
      };
      const proposal=result?.proposal, exported=result?.text;
      const stale=proposal ? !proposal.matches(state) : exported && (result.entry!==entry || result.revision!==state.data.revision);
      const apply=()=>{
        if (disabled || stale || !result.confirmed || result.token!==serial.current) return;
        try {
          proposal.apply(); ++serial.current; setJSON(""); setResult({applied:true});
        } catch (error) { setResult({error:error.message}); }
      };
      return h("details",{className:"li-rpc-transfer"},
        h("summary",null,t("导入 / 导出 RPC 预设 JSON")),
        h("p",{className:"ninfer-field-hint"},t("仅分享当前目录的来源校验值、常用调优参数与分片比例，不含路径、端口、节点、设备或凭据。要换权重，请先在上方选择另一份本机 GGUF。")),
        h("textarea",{className:"ninfer-input ninfer-mono",rows:3,value:json,spellCheck:false,autoComplete:"off",disabled,
          "data-rpc-json":true,"aria-label":t("粘贴 RPC 预设 JSON"),placeholder:t("粘贴 RPC 预设 JSON"),onChange:e=>{reset();setJSON(e.target.value);}}),
        h("div",{className:"li-instance-wrap"},
          h(Button,{"data-rpc-review":true,disabled:disabled || !json.trim() || !!result?.pending,onClick:()=>inspect(false)},t("核对导入参数")),
          h(Button,{"data-rpc-export":true,disabled:disabled || !entry.draft.id || !!result?.pending,onClick:()=>inspect(true)},t("导出参数 JSON")),
          exported && !stale ? h(Button,{icon:"copy",disabled,onClick:()=>copyText(controller,exported)},t("复制参数 JSON")) : null),
        result?.pending ? h("progress",{"aria-label":t("正在检查…")}) : null,
        stale ? h("p",{role:"status",className:"ninfer-field-hint"},t("草稿已变化，请重新核对导入参数。")) :
        exported ? h("textarea",{className:"ninfer-input ninfer-mono",rows:6,readOnly:true,spellCheck:false,value:exported,"aria-label":t("导出的参数 JSON")}) :
        proposal ? h("div",{className:"li-instance-preview","data-rpc-review-target":proposal.target.id},
          h("strong",null,t("目标权重：{}（{}）",proposal.target.name,proposal.target.id)),
          proposal.original!==proposal.target ? h("span",null,t("与原预设来源「{}」不同。请确认目标权重兼容。",proposal.original.name)) : null,
          h("code",null,Object.entries(proposal.options).map(([key,value])=>key+" = "+value).join(" · ") || t("沿用来源参数")),
          h("span",null,t("分片比例：{}",proposal.tensorSplit || t("自动"))),
          h("p",null,t("将替换草稿调优项和分片比例，清空工作节点、端口和卸载确认。请重新选节点并按设备顺序检查比例。不会保存或启动。")),
          h("label",{className:"ninfer-checkbox"},h("input",{type:"checkbox",checked:!!result.confirmed,disabled,
            onChange:e=>setResult({...result,confirmed:e.target.checked})}),t("确认目标权重并重置为本机自动选卡，稍后可手动绑定。")),
          h("div",{className:"li-instance-wrap"},h(Button,{onClick:reset},t("取消")),h(Button,{"data-rpc-apply":true,disabled:disabled || !result.confirmed,onClick:apply},t("替换草稿参数")))) : null,
        result?.error ? h("p",{className:"ninfer-field-error",role:"alert"},result.error) : null,
        result?.applied ? h("p",{className:"ninfer-field-hint",role:"status"},t("已导入草稿。请核对运行时与设备、重新选择工作节点，再检查方案。")) : null);
    }

    function InstanceComposer({state,controller,openNodes,openLibrary,openVariant}) {
      const entry=state.instanceForm, {rpc,draft:form,pending,preview,error}=entry, data=state.data;
      const sources=copySources(data,rpc), source=sources.find(row=>row.id===form.id);
      const type=backendId(source), runtimes=backendRuntimes(data,type).filter(row=>rpc?rpcRuntime(row):bindingRuntimeReady(row));
      const edit=controller.editInstance;
      const locked=Boolean(pending || state.busy || form.id && busyForTarget(state,form.id)), stale=preview && preview.revision!==data.revision;
      const plans=(state.deployments?.models || []).filter(m=>hasDeploymentLaunchEditor(m) && !hasFixedDeploymentLaunch(m,state.deploymentLaunchEditors?.[m.id]));
      const check=()=>controller.submitInstance(entry,false);
      const heading=React.useRef(null);
      React.useEffect(()=>{heading.current?.focus();},[]);
      const input=(key,label,placeholder,props={})=>h("label",{className:"ninfer-field"},h("span",{className:"ninfer-field-title"},label),
        h("input",{className:"ninfer-input",value:form[key],placeholder,"data-instance-field":key,autoComplete:"off",onChange:e=>edit({[key]:e.target.value}),...props}));
      return h("section",{className:"li-instance","data-instance-mode":rpc?"rpc":"local","aria-labelledby":"li-instance-title"},
        h("div",{className:"li-instance-row"},h("h3",{id:"li-instance-title",tabIndex:-1,ref:heading},rpc?t("新建多机部署"):t("复制为独立实例")),
          h(Button,{variant:"ghost",disabled:!!pending,onClick:controller.closeInstance,"data-instance-action":"cancel"},t("取消"))),
        rpc && !source && plans.length>0 && openVariant ? h("section",{className:"li-instance-section"},
          h("h4",null,t("使用已有多机配方")),h("p",{className:"ninfer-field-hint"},t("保留配方绑定的权重、节点与版本，单独保存一组启动参数。")),
          h("div",{className:"li-instance-wrap"},plans.map(plan=>h(Button,{key:plan.id,"data-instance-variant":plan.id,
            disabled:locked || multiUnavailable(state) || plan.actionsDisabled || presetAccess(state,plan,true).manageDisabled || Boolean(busyForTarget(state,plan.id,"deployment")),
            onClick:()=>openVariant(plan.id)},plan.name || plan.id)))) : null,
        h("fieldset",{className:"ninfer-fieldset li-instance-body",disabled:locked},
          h("section",{className:"li-instance-section"},h("div",{className:"li-instance-row"},
            h("h4",null,rpc?t("从本机权重创建 llama.cpp RPC 方案"):t("共享权重，独立运行")),
            rpc && openLibrary ? h(Button,{variant:"ghost",onClick:openLibrary},t("去模型库登记权重")):null),
            h("p",{className:"ninfer-field-hint"},t("只读取已保存的来源配置，不会复制运行状态或覆盖原实例。更换来源会重置本页选项。")),
            h("label",{className:"ninfer-field"},h("span",{className:"ninfer-field-title"},t("模型与权重")),
              h("select",{className:"ninfer-input","data-instance-field":"id",value:form.id,onChange:e=>edit({id:e.target.value})},
                h("option",{value:""},rpc?t("选择已登记的本机 GGUF"):t("选择本机配置")),
                !source && form.id ? h("option",{disabled:true,value:form.id},t("来源不可用")) : null,
                sources.map(m=>h("option",{key:m.id,value:m.id,disabled:m.available===false},[m.name || m.id,backendInfo(data,backendId(m)).name,m.id,m.available===false && t("不可用")].filter(Boolean).join(" · "))))),
            !sources.length ? h("p",{className:"ninfer-field-hint"},t("没有适用的本机配置。请先登记兼容权重。")) : null,
            source ? h("div",{className:"li-instance-weights"},
              [[t("主模型"),instanceWeight(source)],[t("草稿模型"),source.draftPath],[t("Engram 权重"),source.engramPath]].filter(([,path])=>path).map(([label,path])=>
                h("div",{key:label},h("span",null,label),h("code",null,path))),
              dirty(state.drafts?.[source.id]) ? h("span",{className:"ninfer-field-hint"},t("来源有未保存的修改，这些修改不会被复制。")):null) : null),
          rpc ? h(RpcTuningJSON,{state,controller,locked}) : null,
          source ? h(React.Fragment,null,
            h("div",{className:"li-instance-fields"},
              input("name",t("方案名称"),"",{maxLength:120}),input("port",t("服务端口"),t("留空自动分配"),{type:"number",min:1024,max:65535}),
              h("label",{className:"ninfer-field"},h("span",{className:"ninfer-field-title"},t("推理运行时")),
                h("select",{className:"ninfer-input","data-instance-field":"engineRuntimeId",value:form.engineRuntimeId,onChange:e=>edit({engineRuntimeId:e.target.value})},
                  h("option",{value:""},t("沿用来源运行时")),
                  form.engineRuntimeId && !runtimes.some(row=>row.id===form.engineRuntimeId) ? h("option",{disabled:true,value:form.engineRuntimeId},t("运行时不可用")):null,
                  runtimes.map(row=>h("option",{key:row.id,value:row.id},bindingRuntimeLabel(row))))),
              h("label",{className:"ninfer-checkbox"},h("input",{type:"checkbox",checked:form.enabled,"data-instance-field":"enabled",onChange:e=>edit({enabled:e.target.checked})}),t("纳入计划"))),
            cpuStart(source) && ggufBackend(type) ? h("label",{className:"ninfer-checkbox"},h("input",{type:"checkbox",checked:form.enableOffload,
              "data-instance-field":"enableOffload",onChange:e=>edit({enableOffload:e.target.checked})}),t("仅在新方案中将 CPU 起步改为 GPU 卸载")) : null,
            h(DeviceAssignment,{controller,data,draft:instanceDeviceDraft(source,form),compactCopy:true,
              onChange:patch=>edit({deviceBinding:patch.deviceBinding}),disabled:locked}),
            rpc ? h(InstanceWorkers,{state,form,edit,openNodes}) : null,
            ggufBackend(type) && (rpc || form.tensorSplit || form.deviceBinding?.uuids?.length>1) ? h(InstanceSplit,{form,edit}) : null,
            h(InstanceOptions,{key:source.id,data,source,form,edit}),
            h("p",{className:"ninfer-field-hint"},t("检查仅核对配置、文件与端口，不预留资源，也不会启动模型或工作进程。")),
            !data.settings?.multiModel ? h("p",{className:"ninfer-field-hint"},t("多模型共存已关闭。如需同时运行，请先在模型库开启。")) : null) : null),
        pending ? h("progress",{"aria-label":t("正在核对配置…")}) : null,
        error || stale || state.liveError ? h("p",{className:"ninfer-field-error",role:"alert"},error || (stale?t("配置或目录已更新，请重新检查方案。"):t("无法核对最新状态，请刷新。"))) : null,
        preview && !stale ? h("div",{className:"li-instance-preview",role:"status","data-instance-preview":preview.id},
          h("strong",null,t("确认新配置")," · ",preview.name),
          source ? h("code",null,instanceWeight(source)) : null,
          h("span",null,[preview.engineType,preview.engineRuntimeId || t("沿用来源运行时"),t("端口 {}",preview.port),preview.id].join(" · ")),
          preview.rpcNodeIds.length ? h("span",null,t("本机协调器 → {}",preview.rpcNodeIds.map(id=>data.nodes?.find(node=>node.id===id)?.name || id).join(" + "))) : null,
          preview.deviceBinding ? h("code",null,preview.deviceBinding.uuids.join(", ")) : null,
          ggufBackend(type) && preview.gpuLayers!=null ? h("span",null,preview.offloadEnabled ? t("GPU 卸载层数：{}",preview.gpuLayers) : t("未开启 GPU 卸载")) : null,
          preview.tensorSplit ? h("span",null,"--tensor-split "+preview.tensorSplit) : null,
          Object.keys(preview.options || {}).length ? h("code",null,Object.entries(preview.options).map(([k,v])=>"--"+k+" "+v).join(" · ")) : null,
          h("span",null,t("启动时选择「手动 · 当前配置」以使用这里的参数。")),
          preview.warnings?.map((message,i)=>h("span",{key:i,className:"ninfer-field-hint"},t(message)))) : null,
        source ? h("div",{className:"li-instance-wrap li-instance-actions"},
          h(Button,{disabled:locked || !!state.liveError,variant:preview&&!stale?"secondary":"primary",onClick:check,"data-instance-action":"preview"},t("检查方案")),
          h(Button,{disabled:locked || !!state.liveError || !preview || stale,variant:preview&&!stale?"primary":"secondary",onClick:()=>controller.submitInstance(entry,true),"data-instance-action":"save"},t("创建并打开配置"))) : null);
    }

    function HandoffInbox({state,controller,openImport}) {
      const {items,deploy,maintain}=state.data.handoff;
      return h("section",{className:"li-instance li-handoffs",id:"li-handoffs","aria-label":t("AI 交接")},
        items.length ? h("p",{className:"ninfer-field-hint"},t("只填入草稿，不保存、不启动。交接请求 15 分钟内有效，修改模型目录后失效。")) :
          h("div",{className:"li-instance-preview"},h("strong",null,t("暂无待确认的交接")),
            deploy ? h("span",null,h("code",null,"localinfer-deploy")," · ",t("让 AI 将已部署的本机模型交给 LocalInfer。")) : null,
            maintain ? h("span",null,h("code",null,"localinfer-maintain")," · ",t("让 AI 诊断已登记模型并提出调参建议。")) : null,
            h("span",null,t("可在 DSH 插件管理中分别关闭这两个 Skill。"))),
        items.map(item=>{
          const {id,draft}=item, importing=item.kind==="deploy", reason=handoffIssue(state,item);
          const model=importing ? null : state.data.models.find(row=>row.id===draft.id);
          const name=importing ? draft.name || filename(draft.modelPath) : model?.name || draft.id;
          const label=importing ? t("填入导入表单") : t("填入调参草稿");
          return h("article",{key:id,className:"li-instance-preview","data-handoff-draft":id},
            h("div",{className:"li-instance-row"},h("strong",null,importing?t("新模型 · {}",name):t("调参建议 · {}",name)),
              h("span",null,"#"+id.slice(0,8)," · ",t("{} 到期",new Date(item.expiresAt).toLocaleTimeString(uiLocale(),{hour12:false})))),
            h("code",null,[backendInfo(state.data,draft.engineType).name,draft.id,draft.engineRuntimeId,draft.port && t("端口 {}",draft.port)].filter(Boolean).join(" · ")),
            importing ? h("code",null,draft.modelPath) : null,
            Object.entries(draft.options).map(([key,value])=>h("code",{key},key," · ",importing?"":(text(model?.options?.[key]) || t("默认"))+" → ",text(value))),
            reason ? h("span",{role:"status"},reason) : null,
            h("div",{className:"li-instance-wrap li-instance-actions"},
              h(Button,{variant:"ghost",disabled:!!state.busy,"data-handoff-dismiss":id,"aria-label":t("忽略 {} 的交接",name),onClick:()=>controller.decideHandoff(item,false)},t("忽略")),
              h(Button,{variant:"primary",disabled:Boolean(reason || state.busy || state.liveError),"data-handoff-take":id,"aria-label":label+" · "+name,
                onClick:()=>controller.decideHandoff(item,true,openImport)},label)));
        }));
    }

    // Recipe Studio components: only public catalog data and opaque local IDs
    // cross the preview boundary. No browsing action fetches a source or model.
    const recipeStamp = data => stable([data?.studioLive?.instance, data?.revision, data?.recipeStudio?.token,
      data?.recipeStudio?.revision, managedDirectoryPath(data)]);
    const recipeLocal = weight => weight.complete !== false && weight.locations?.some(location => location.nodeId === "local" && location.complete !== false);
    const recipeModelName = model => [model.name || model.id, model.port && ":" + model.port].filter(Boolean).join(" · ");
    const recipeWeightName = weight => [weight.title, weight.quantization, weight.bytes && assetSize(weight.bytes),
      weight.complete === false && t("文件不完整"), weight.locations.find(row => row.nodeId === "local")?.path].filter(Boolean).join(" · ");
    function recipeSourceName(studio, id) {
      if (id === "builtin") return t("内置配方");
      const source = studio.sources.find(row => row.id === id);
      if (!source) return t("来源已移除");
      if (!source.url) return t("离线 · {}", source.label);
      const duplicate = studio.sources.some(row => row.id !== id && row.label === source.label);
      return "GitHub · " + (duplicate ? source.url.replace("https://raw.githubusercontent.com/", "") : source.label);
    }
    const recipeModelVisible = (data, row) => !distributedProfile(row) && backendVisible(data, backendId(row));
    const recipeModel = (data, id) => data.models.find(row => row.id === id && recipeModelVisible(data, row));
    const recipeMatches = (weight, key) => !weight.deploymentIds?.length && weight.recipeKeys?.includes(key);
    const recipeSelections = (rows, selected, name = row => row.title) => rows.map(row => [row.id, name(row), selected === row.id]);

    function RecipeField({ title, field, choices, change, disabled }) {
      const selected = choices.find(row => row[2]) || choices[0];
      return h("label", {className:"ninfer-field"}, h("span", {className:"ninfer-field-title"}, title),
        h("select", {className:"ninfer-input", "data-recipe-field":field, value:selected?.[0] || "", title:selected?.[1],
          disabled:disabled || choices.length < 2, onChange:event => change(event.target.value)},
          choices.map(([id, label]) => h("option", {key:id, value:id}, label))));
    }

    function RecipeOptions({ options }) {
      const values = Object.entries(options || {}).filter(([,value]) => Number.isFinite(value) || typeof value === "boolean");
      if (!values.length) return h("span", {className:"ninfer-field-hint"}, t("沿用原配置或引擎默认值"));
      return h("dl", {className:"li-recipe-options"}, values.map(([key,value]) => h("div", {key},
        h("dt", null, key), h("dd", null, typeof value === "boolean" ? value ? t("是") : t("否") : String(value)))));
    }

    function RecipeFeedback({ task, check, controller }) {
      if (check && task.pending && task.action === "preview") {
        const paused = check.status === "paused", pending = Boolean(check.command);
        const label = check.status === "preparing" ? t("正在检查文件与运行时…") : check.status === "finalizing" ? t("正在复核文件和可用资源…") :
          check.status === "pausing" ? t("正在暂停校验…") : check.status === "resuming" ? t("正在恢复校验…") :
          paused ? t("校验已暂停，30 分钟内可续读。") : t("正在校验权重 · SHA-256");
        const control = (command, title, disabled = false) => h(Button, {variant:"ghost", disabled:pending || disabled, "data-recipe-check":command,
          onClick:() => controller.recipeCheckCommand(check,command)}, title);
        return h("div", {className:"li-recipe-stack"}, h("div", {className:"li-recipe-line"}, h("span", {role:"status"}, label),
          h("progress", {"aria-label":label, ...(check.bytesTotal ? {value:check.bytesDone,max:check.bytesTotal} : {})}),
          check.bytesTotal ? h("span", null, Math.floor(check.bytesDone / check.bytesTotal * 100) + "% · ", assetSize(check.bytesDone), " / ", assetSize(check.bytesTotal)) : null),
          h("div", {className:"li-recipe-line"}, paused ? control("resume",t("继续校验")) : check.status === "resuming" ? control("resume",t("正在恢复校验…"),true) :
            check.status === "pausing" ? control("pause",t("正在暂停校验…"),true) : control("pause",t("暂停校验"),check.status !== "running"),
            control("cancel", t("取消预览")), h("span", {className:"ninfer-field-hint"}, t("离开此页面将取消校验。"))));
      }
      if (task.pending) {
        const label = task.action === "download" ? t("正在读取下载清单…") : task.action === "preview" ? t("正在检查文件与运行时…") :
          ["refresh", "subscribe"].includes(task.action) ? t("正在获取配方目录…") : t("正在提交…");
        return h("div", {role:"status", className:"li-recipe-line"}, h("progress", {"aria-label":label}), label);
      }
      if (task.error || task.expired) return h("div", {role:"alert", className:"ninfer-inline-error"}, task.error || t("预览已过期或配置已变化。请重新预览。"));
      return task.notice ? h("p", {role:"status", className:"li-recipe-notice"}, task.notice) : null;
    }

    function RecipeResources({ resources }) {
      if (!resources) return null;
      const {unified, cards, complete, systemBytes, availableBytes, deviceBytes, deviceAvailableBytes} = resources;
      return h("div", {className:"li-recipe-stack"}, h("div", {className:"li-recipe-line"},
        h("strong", null, unified ? t("统一内存") : t("系统内存")),
        h("span", null, t("预计 {} · 可用 {}", assetSize(systemBytes), assetSize(availableBytes))),
        !unified && (deviceBytes || deviceAvailableBytes || cards) ? h(React.Fragment, null, h("strong", null, t("显存")),
          h("span", null, t("预计 {} · 可用 {}", assetSize(deviceBytes), assetSize(deviceAvailableBytes)))) : null,
        cards ? h("span", null, t("已绑定 {} 张卡", cards)) : null),
        !complete ? h("p", {className:"ninfer-field-hint"}, t("仅为用量下限，未预留内存，启动可能失败。")) : null);
    }

    function RecipeReview({ ui, plan, target }) {
      const {task, disabled, submit, update} = ui;
      const create = start => submit({action:"apply", planId:plan.planId, start});
      const expiry = new Date(plan.expiresAt).toLocaleTimeString(uiLocale(), {hour12:false});
      const review = React.useRef(null);
      // Returning to the same market review restores the directory button.
      // A new plan still takes focus, as it does on the other recipe pages.
      React.useEffect(() => { if (ui.restoredPlan !== plan) review.current?.focus(); }, [plan.planId]);
      return h("section", {className:"li-recipe-review", "aria-label":t("部署预览"), ref:review, tabIndex:-1},
        h("div", {className:"li-recipe-line", role:"status"}, h("strong", null, plan.name),
          h("code", null, ":" + plan.port), h("span", null, plan.runtimeId || plan.backendId),
          h("span", {className:"ninfer-muted"}, t("{} 到期", expiry))),
        target ? h("div", {className:"li-recipe-line"}, h("span", null, t("基于")), h("code", {"data-recipe-origin":target.id}, target.title)) : null,
        h(RecipeOptions, {options:plan.options}),
        h(RecipeResources, {resources:plan.resources}),
        plan.migration ? h("p", null, t("从 {} 升级，保留手动修改的参数：{}", plan.migration.previousVersion,
          plan.migration.keptKeys?.join(", ") || t("无"))) : null,
        plan.migration?.changedKeys?.length ? h("p", null, t("新版更新的参数：{}", plan.migration.changedKeys.join(", "))) : null,
        plan.warnings?.length ? h("ul", {className:"li-recipe-warnings"}, plan.warnings.map((warning, i) => h("li", {key:i}, messageText(warning)))) : null,
        h("p", null, t("新建独立实例，复用权重。原实例不变，创建后可编辑全部参数。")),
        plan.enabled === false ? h("p", {className:"ninfer-field-hint"}, t("新实例未纳入运行计划，可在参数页启用。")) : null,
        h("div", {className:"li-recipe-line"}, h(Button, {variant:"ghost", disabled, onClick:() => update({})}, t("取消")),
          h(Button, {disabled, variant:plan.canStart ? "secondary" : "primary", "data-recipe-action":"apply", onClick:() => create(false)}, t("仅创建并编辑")),
          plan.canStart === true ? h(Button, {disabled, variant:"primary", icon:"play", "data-recipe-action":"start", onClick:() => create(true)}, t("确认创建并启动")) : null),
        h(RecipeFeedback, {task}));
    }

    function RecipeOrigin({ studio, recipe }) {
      const match = recipe.match || {};
      return h("div", {className:"li-recipe-origin"},
        h("span", null, recipeSourceName(studio, recipe.sourceId), " · ", recipe.id, " · v", recipe.version),
        h("span", null, [match.repo, match.filename, match.architecture].filter(Boolean).join(" · ") || t("按格式匹配")),
        match.revision || match.sha256 ? h("details", null, h("summary", null, t("版本与校验值")),
          match.revision ? h("code", null, match.revision) : null, match.sha256 ? h("code", null, "SHA-256 · ", match.sha256) : null) : null);
    }

    const canDownloadRecipe = recipe => Boolean(recipe.match?.repo && recipe.match.revision && recipe.match.filename);
    function RecipeDownload({ ui, recipe, recheck }) {
      const {state, controller, task, submit, update, disabled} = ui;
      const plan = task.action === "download" || task.action === "download-start" ? task.plan : null;
      return h("div", {className:"li-recipe-stack"},
        recheck ? h("div", {className:"li-recipe-line"},
          h(Button, {icon:"back", disabled, variant:"ghost", onClick:() => update({})}, t("返回部署")),
          h("span", {className:"ninfer-field-hint"}, t("若本机文件已丢失或移位，可重新核对下载清单。"))) : h("p", null, t("本机未找到匹配权重。")),
        canDownloadRecipe(recipe) ? h(React.Fragment, null,
          h(ManagedDirectory, {state, controller, context:"recipe-download"}),
          plan ? h(ModelDownloadPreview, {key:plan.id, plan, directory:managedDirectoryPath(state.data),
            disabled:disabled || !managedDirectoryReady(state), starting:task.action === "download-start",
            onStart:() => submit({action:"download-start", planId:plan.id})}) :
            h("div", {className:"li-recipe-line"}, h(Button, {variant:"primary", icon:"download", disabled:disabled || !managedDirectoryReady(state),
              "data-recipe-action":"download", onClick:() => submit({action:"download", recipeKey:recipe.key})}, t("预览 Hugging Face 下载")),
              h("span", {className:"ninfer-field-hint"}, t("预览会联网获取清单，确认后才下载权重。")))) : null,
        h("div", {className:"li-recipe-line"},
          h(Button, {variant:"ghost", onClick:() => controller.navigate("settings", "directories")}, t("设置与扫描")),
          h(Button, {variant:"ghost", onClick:() => controller.navigate("parameters", "downloads")}, t("链接下载"))),
        h(RecipeFeedback, {task}));
    }

    function recipeTargets(data, weight, recipe, installed) {
      if (!weight || !recipeLocal(weight) || weight.deploymentIds?.length || !backendVisible(data, recipe.backendId)) return [];
      const targets = [];
      // Index only multi-instance lookups. Preserve first-match order and
      // rebuild on each check: visibility and runtime readiness are live.
      const many = !installed && weight.modelIds.length > 1;
      const models = new Map(), locations = new Map();
      if (many) {
        const ids = new Set(weight.modelIds);
        for (const row of data.models) {
          if (ids.has(row.id) && !models.has(row.id) && recipeModelVisible(data, row)) models.set(row.id, row);
        }
        for (const location of weight.locations) {
          if (location.nodeId !== "local") continue;
          for (const id of location.modelIds || []) if (!locations.has(id)) locations.set(id, location);
        }
      }
      for (const id of weight.modelIds) {
        if (installed && installed.modelId !== id) continue;
        const row = many ? models.get(id) : recipeModel(data, id);
        if (row && backendId(row) === recipe.backendId && canCopyInstance(data, row) && row.available !== false && engineReady(data, row)) {
          const local = many ? locations.get(id) : weight.locations.find(location => location.nodeId === "local" && location.modelIds?.includes(id));
          targets.push({id:"model:" + id, title:[recipeModelName(row),local?.path].filter(Boolean).join(" · "), input:{modelId:id}});
        }
      }
      if (installed || !weight.compatibleBackends?.includes(recipe.backendId)) return targets;
      const seen = new Set();
      for (const location of weight.locations) {
        if (location.nodeId !== "local" || location.complete === false) continue;
        const { entryId, downloadId } = location;
        if (!entryId && !downloadId) continue;
        const id = entryId ? "entry:" + entryId : "download:" + downloadId;
        if (seen.has(id)) continue;
        seen.add(id);
        targets.push({id, title:[entryId ? t("扫描文件") : t("已下载文件"), location.path || weight.title].join(" · "),
          input:entryId ? {entryId} : {downloadId}});
      }
      return targets;
    }

    const recipeTargetMatches = (target, input) => input && target.modelId === input.modelId &&
      target.entryId === input.entryId && target.downloadId === input.downloadId;
    // Runtime readiness and file availability can change even if the saved
    // config revision does not. Never apply a review to a fallback selection.
    function currentRecipeReview(state, record) {
      const data = state.data, input = record.selection;
      if (catalogSection(state, "recipeStudio")?.lazy || record.stamp !== recipeStamp(data)) return false;
      if (!input) return true;
      const recipe = data.recipeStudio.recipes.find(row => row.key === input.recipeKey);
      const weight = data.recipeStudio.weights.find(row => row.id === input.weightId);
      if (!recipe || !weight || !recipeMatches(weight, recipe.key)) return false;
      if (input.runtimeId && !backendRuntimes(data, recipe.backendId).some(row => row.id === input.runtimeId && bindingRuntimeReady(row))) return false;
      return recipeTargets(data, weight, recipe).some(row => recipeTargetMatches(row.input, input));
    }

    function RecipeSetup({ ui, weight, recipe, installed }) {
      const {state, controller, studio, choice, update, submit, disabled, task} = ui;
      const data = state.data;
      // Upgrades only carry edits between versions of the exact same preset.
      const presets = installed ? recipe.presets.filter(row => row.id === installed.presetId) : recipe.presets;
      const preset = presets.find(row => row.id === choice.presetId) || presets[0];
      if (!preset) return h("p", {role:"alert"}, t("请先检查实例、后端和权重是否匹配。"));
      const targets = recipeTargets(data, weight, recipe, installed);
      const reviewed = task.selection;
      const target = targets.find(row => recipeTargetMatches(row.input, reviewed)) || targets.find(row => row.id === choice.targetId) || targets[0];
      const fromFile = target && !target.input.modelId;
      const runtimes = fromFile ? backendRuntimes(data, recipe.backendId).filter(bindingRuntimeReady) : [];
      const runtime = runtimes.find(row => row.id === (reviewed?.runtimeId || choice.runtimeId)) || runtimes[0];
      const blocked = !backendVisible(data, recipe.backendId) ? t("后端已隐藏") : weight?.complete === false ? t("文件不完整") :
        !target ? t("需要本机同后端实例，或已扫描、已下载的完整权重。") :
        fromFile && !runtime ? t("请先登记就绪的同后端运行时。") : "";
      const preview = () => submit({action:"preview", weightId:weight.id, recipeKey:recipe.key, presetId:preset.id,
        ...target.input, ...(fromFile ? {runtimeId:runtime.id} : {})});
      const modelId = target?.input.modelId;
      const recheck = !installed && weight && canDownloadRecipe(recipe) && !weight.deploymentIds?.length;
      return h("div", {className:"li-recipe-stack"},
        h(RecipeOrigin, {studio, recipe}),
        h("div", {className:"li-recipe-fields"},
          h(RecipeField, {title:t("参数预设"), field:"preset", choices:recipeSelections(presets, preset.id), disabled,
            change:presetId => update({presetId})}),
          targets.length ? h(RecipeField, {title:t("基于"), field:"target", choices:recipeSelections(targets, target.id), disabled,
            change:targetId => update({targetId, runtimeId:""})}) : null,
          runtimes.length ? h(RecipeField, {title:t("运行时"), field:"runtime", choices:recipeSelections(runtimes, runtime.id, row => row.name || row.id),
            disabled, change:runtimeId => update({runtimeId})}) : null),
        h(RecipeOptions, {options:preset.options}),
        weight?.hubCache && recipe.match?.sha256 && !task.plan && choice.recheck !== recipe.key ? h("p", {className:"ninfer-field-hint"},
          t("找到 Hugging Face 缓存候选。预览时将读取本机文件并核对 SHA-256，不会下载。")) : null,
        !weight || recheck && choice.recheck === recipe.key ? h(RecipeDownload, {ui, recipe, recheck}) :
          task.plan ? h(RecipeReview, {ui, plan:task.plan, target}) : h(React.Fragment, null,
            modelId && dirty(state.drafts[modelId]) ? h("p", {className:"ninfer-field-hint"}, t("只使用已保存的配置，未保存的修改会保留。")) : null,
            h("div", {className:"li-recipe-line"}, blocked ? h(React.Fragment, null,
              h("span", null, blocked), h(Button, {onClick:() => controller.navigate("engines", "runtimes")}, t("管理运行时")),
              h(Button, {variant:"ghost", onClick:() => controller.navigate("settings", "directories")}, t("设置与扫描"))) :
              h(React.Fragment, null, h(Button, {variant:"primary", disabled:disabled || Boolean(modelId && busyForTarget(state, modelId)),
                "data-recipe-action":"preview", onClick:preview}, installed ? t("预览升级") : t("预览部署")),
                h("span", {className:"ninfer-field-hint"}, t("匹配不代表实机兼容。预览不会启动服务。"))),
              modelId ? h(Button, {variant:"ghost", "data-recipe-editor":modelId, onClick:() => controller.openModel(modelId)}, t("编辑原实例参数")) : null,
              recheck ? h(Button, {variant:"ghost", disabled, "data-recipe-action":"recheck", onClick:() => update({recheck:recipe.key})}, t("重新核对下载")) : null),
            h(RecipeFeedback, {task, check:state.recipeCheck, controller})));
    }

    function RecipeExport({ ui, model }) {
      const {controller, choice, submit, update, disabled, task} = ui;
      const presets = savedPresets(model.launchPresets).filter(row => row.updatedAt && !row.stale);
      const name = choice.exportName || "";
      const catalog = task.catalog && pretty(task.catalog);
      return h("section", {className:"li-recipe-panel", "aria-label":t("导出配方")},
        h("h4", null, t("导出配方"), " · ", recipeModelName(model)),
        h("p", {className:"ninfer-field-hint"}, t("仅导出公开参数，不含路径、凭据或启动命令。分享前请核对内容。")),
        h("div", {className:"li-recipe-line"},
          h(RecipeField, {field:"exportName", title:t("导出内容"), disabled, change:exportName => update({exportName}),
            choices:[["", t("已保存的参数"), !name], ...presets.map(row => [row.name, row.name, row.name === name])]}),
          h(Button, {variant:"primary", disabled:disabled || Boolean(name && !presets.some(row => row.name === name)), "data-recipe-action":"export",
            onClick:() => submit({action:"export", modelId:model.id, ...(name ? {presetName:name} : {})})}, t("生成 JSON")),
          h(Button, {variant:"ghost", disabled, onClick:() => update({exportId:""})}, t("关闭导出"))),
        catalog ? h(React.Fragment, null, h("textarea", {className:"ninfer-input", rows:8, readOnly:true, value:catalog,
          "aria-label":t("配方目录 JSON"), onFocus:event => event.target.select()}),
          h("div", {className:"li-recipe-line"}, h(Button, {icon:"copy", onClick:() => copyText(controller, catalog)}, t("复制 JSON")))) : null,
        h(RecipeFeedback, {task}));
    }

    function RecipeGroups({ ui, weight, group }) {
      const {studio, choice, update, submit, disabled, state} = ui;
      const others = studio.models.filter(row => row.id !== group.id);
      const target = others.find(row => row.id === choice.associateId);
      return h("details", {className:"li-recipe-group"},
        h("summary", null, t("文件位置与模型分组"), " · ", weight.locations.length),
        h("div", {className:"li-recipe-stack"},
          weight.locations.map((location, index) => h("div", {key:index, className:"li-recipe-line"},
            h("strong", null, catalogLocation(state.data, location.nodeId)),
            location.nodeId === "local" && location.path ? h("code", null, location.path) : null,
            h("span", {className:"ninfer-muted"}, location.complete == null ? t("完整性未知") : location.complete ? t("文件完整") : t("文件不完整")))),
          [weight.repo, weight.revision, weight.sha256].filter(Boolean).map((value, i) => h("code", {key:i}, value)),
          h("p", {className:"ninfer-field-hint"}, t("仅调整模型分组，不移动文件或改变部署。")),
          h("div", {className:"li-recipe-line"}, others.length ? h(React.Fragment, null,
            h(RecipeField, {title:t("归入其他模型"), field:"associate", disabled, change:associateId => update({associateId}),
              choices:[["", t("选择模型"), !target], ...recipeSelections(others, target?.id)]}),
            h(Button, {disabled:disabled || !target, "data-recipe-action":"associate", onClick:() => submit({action:"associate", weightId:weight.id, targetModelId:target.id},
              {groupId:target.id, weightId:weight.id, associateId:""})}, t("关联权重"))) : null,
            group.weightIds.length > 1 ? h(Button, {disabled, "data-recipe-action":"separate", onClick:() => submit({action:"separate", weightId:weight.id},
              {groupId:"", weightId:weight.id, associateId:""})}, t("拆为独立模型")) : null)));
    }

    function RecipeInstances({ ui, weight, rows }) {
      const {studio, controller, state, choice, disabled, update} = ui;
      if (!rows.length && !weight.deploymentIds?.length) return null;
      return h("div", {className:"li-recipe-stack"}, h("h4", null, t("已有实例")),
        rows.map(row => h("div", {key:row.id, className:"li-recipe-line"},
          h("strong", null, recipeModelName(row)), h(Badge, {model:row}),
          h("span", {className:"ninfer-muted"}, backendInfo(state.data, backendId(row)).name, " · ", catalogLocation(state.data, row.nodeId || "local")),
          h(Button, {variant:"ghost", "data-recipe-config":row.id, onClick:() => controller.openModel(row.id)}, t("全部参数")),
          studio.enabled && ["llamacpp", "basalt"].includes(backendId(row)) && canCopyInstance(state.data, row) ?
            h(Button, {disabled, variant:"ghost", "data-recipe-export":row.id, "aria-expanded":choice.exportId === row.id,
              onClick:() => update({exportId:choice.exportId === row.id ? "" : row.id, exportName:""})}, t("导出配方")) : null)),
        weight.deploymentIds?.map(id => h("div", {key:id, className:"li-recipe-line"},
          h(Button, {"data-recipe-deployment":id, onClick:() => controller.navigate("deployments", "plans", id)}, t("查看部署 · {}", id)))));
    }

    function WeightStudio({ ui }) {
      const {studio, choice, state, update, disabled, controller, task, jump} = ui;
      const selected = studio.weights.find(row => row.id === choice.weightId);
      const groups = studio.models.filter(group => group.weightIds.length);
      const group = groups.find(row => row.id === (selected?.modelId || choice.groupId)) || groups[0];
      const weights = studio.weights.filter(row => row.modelId === group?.id);
      const weight = selected || weights[0];
      if (!group || !weight) return h("div", {className:"ninfer-empty ninfer-empty--small"},
        h("strong", null, t("还没有权重")), h("p", null, t("导入模型或扫描已有目录，无需移动权重。")),
        h("div", {className:"li-recipe-line"}, h(Button, {onClick:() => controller.navigate("settings", "directories")}, t("设置与扫描")),
          studio.enabled ? h(Button, {onClick:() => jump("market")}, t("浏览配方市场")) : null));
      const instances = weight.modelIds.map(id => recipeModel(state.data, id)).filter(Boolean);
      const exporting = studio.enabled && instances.find(row => row.id === choice.exportId && canCopyInstance(state.data, row));
      const base = instances.find(row => "model:" + row.id === choice.targetId);
      const matched = studio.enabled && !weight.deploymentIds?.length ? new Set(weight.recipeKeys) : null;
      const recipes = matched ? studio.recipes.filter(row => matched.has(row.key)) : [];
      const recipe = recipes.find(row => row.key === choice.recipeKey) || recipes.find(row => base && row.backendId === backendId(base)) || recipes[0];
      const reset = {recipeKey:"", presetId:"", targetId:"", runtimeId:"", associateId:"", exportId:""};
      return h("div", {className:"li-recipe-stack"},
        h("div", {className:"li-recipe-fields"},
          h(RecipeField, {field:"model", title:t("模型"), disabled, choices:recipeSelections(groups, group.id, row => row.title + " · " + row.weightIds.length),
            change:groupId => update({...reset, groupId, weightId:""})}),
          h(RecipeField, {field:"weight", title:t("权重"), disabled, choices:recipeSelections(weights, weight.id, recipeWeightName),
            change:weightId => update({...reset, weightId})})),
        h("div", {className:"li-recipe-line"}, h("strong", null, weight.format.toUpperCase()),
          h("span", null, [weight.architecture, weight.filename, weight.quantization, weight.bytes && assetSize(weight.bytes)].filter(Boolean).join(" · ")),
          h("span", {className:"ninfer-muted"}, weight.complete == null ? t("完整性未知") : weight.complete ? t("文件完整") : t("文件不完整"))),
        h(RecipeGroups, {key:weight.id, ui, weight, group}),
        exporting ? h(RecipeExport, {ui, model:exporting}) : recipe ? h("div", {className:"li-recipe-panel"},
          h(RecipeField, {field:"recipe", title:t("匹配配方"), disabled, change:recipeKey => update({recipeKey, presetId:"", runtimeId:""}),
            choices:recipes.map(row => [row.key, [row.title, backendInfo(state.data, row.backendId).name, "v" + row.version, recipeSourceName(studio, row.sourceId)].join(" · "), row.key === recipe.key])}),
          h(RecipeSetup, {ui, recipe, weight})) : studio.enabled && !weight.deploymentIds?.length ? h("div", {className:"li-recipe-line"},
            h("p", {className:"ninfer-field-hint"}, t("此权重暂无匹配配方，仍可手动编辑实例。")),
            h(Button, {variant:"ghost", onClick:() => jump("market")}, t("浏览配方市场"))) : null,
        !exporting && !recipe ? h(RecipeFeedback, {task}) : null,
        h(RecipeInstances, {ui, weight, rows:instances}));
    }

    function RecipeSources({ ui }) {
      const {studio, choice, update, submit, disabled, task, state} = ui;
      const label = choice.label?.trim() || "", url = choice.url?.trim() || "";
      const replacing = studio.sources.some(source => source.id !== "builtin" && !source.url && source.label === label);
      const confirm = choice.confirm?.stamp === recipeStamp(state.data) && choice.confirm.action;
      const ask = action => update({confirm:{action, stamp:recipeStamp(state.data)}});
      const validUrl = url.length <= 512 && /^https:\/\/raw\.githubusercontent\.com\/[\w.-]+\/[\w.-]+\/[\w.-]+\/(?:[\w.-]+\/)*[\w.-]+\.json$/.test(url) && !/\/\.{1,2}\//.test(url);
      const upload = () => {
        if (typeof TextEncoder === "function" && new TextEncoder().encode(choice.json).byteLength > 524288) return update({invalid:"size"});
        let catalog;
        try { catalog = JSON.parse(choice.json); } catch { /* Show the same error as an invalid envelope. */ }
        if (catalog?.formatVersion !== 2 || !Array.isArray(catalog.recipes)) return update({invalid:true});
        if (replacing && confirm !== "import") return ask("import");
        return submit({action:"import", label, catalog}, {label:"", json:"", confirm:null});
      };
      return h("section", {className:"li-recipe-stack", "aria-label":t("管理配方来源")},
        h("div", {className:"li-recipe-line"}, h(Button, {icon:"back", variant:"ghost", disabled, onClick:() => update({sources:false, label:"", json:"", url:"", sourceId:""})}, t("返回配方市场")),
          h("p", {className:"ninfer-field-hint"}, t("浏览使用本机缓存。仅在添加或刷新 GitHub 来源时联网。"))),
        h("div", {className:"li-recipe-list"}, studio.sources.map(source => {
          const removing = confirm === "remove:" + source.id;
          return h("div", {key:source.id, className:"li-recipe-line"},
            h("div", {className:"li-recipe-name"}, h("strong", null, recipeSourceName(studio, source.id)),
              source.url ? h("code", null, source.url) : null,
              source.updatedAt ? h("span", {className:"ninfer-muted"}, new Date(source.updatedAt).toLocaleString(uiLocale())) : null),
            source.url ? h(Button, {disabled, icon:"refresh", "data-recipe-refresh":source.id, onClick:() => submit({action:"refresh", sourceId:source.id})}, t("刷新")) : null,
            source.id === "builtin" ? null : removing ? h(React.Fragment, null,
              h("span", null, t("仅移除来源，已安装的实例保留。")),
              h(Button, {variant:"ghost", disabled, onClick:() => update({})}, t("取消")),
              h(Button, {disabled, "data-recipe-action":"remove", onClick:() => submit({action:"remove", sourceId:source.id}, {confirm:null})}, t("确认移除"))) :
              h(Button, {variant:"ghost", disabled, "data-recipe-remove":source.id, onClick:() => ask("remove:" + source.id)}, t("移除")));
        })),
        h(RecipeFeedback, {task}),
        h("div", {className:"li-recipe-panel"}, h("h4", null, t("添加 GitHub 来源")),
          h("label", {className:"ninfer-field"}, h("span", {className:"ninfer-field-title"}, t("公开目录链接（仅限 GitHub Raw HTTPS）")),
            h("input", {className:"ninfer-input", type:"url", "data-recipe-field":"url", autoComplete:"off", spellCheck:false, disabled,
              placeholder:"https://raw.githubusercontent.com/owner/repo/main/index.json", value:choice.url || "", onChange:event => update({url:event.target.value})})),
          url && !validUrl ? h("p", {className:"ninfer-field-error", role:"alert"}, t("请使用完整的 GitHub Raw JSON 链接。")) : null,
          h("div", {className:"li-recipe-line"}, h(Button, {disabled:disabled || !validUrl, "data-recipe-action":"subscribe", onClick:() => validUrl && submit({action:"subscribe", url}, {url:""})}, t("添加并获取目录")),
            h("span", {className:"ninfer-field-hint"}, t("请勿填写令牌、凭据或带参数的链接。")))),
        h("div", {className:"li-recipe-panel"}, h("h4", null, t("离线导入")),
          h("label", {className:"ninfer-field"}, h("span", {className:"ninfer-field-title"}, t("来源名称")),
            h("input", {className:"ninfer-input", "data-recipe-field":"label", maxLength:64, disabled, autoComplete:"off", value:choice.label || "", onChange:event => update({label:event.target.value})})),
          h("label", {className:"ninfer-field"}, h("span", {className:"ninfer-field-title"}, t("配方目录 JSON"), " · v2 · ≤ 512 KiB"),
            h("textarea", {className:"ninfer-input", "data-recipe-field":"json", rows:5, spellCheck:false, autoComplete:"off", maxLength:524288, disabled,
              placeholder:'{"formatVersion": 2, "recipes": […]}', value:choice.json || "", onChange:event => update({json:event.target.value})})),
          choice.invalid ? h("p", {className:"ninfer-field-error", role:"alert"}, choice.invalid === "size" ? t("目录不能超过 512 KiB。") : t("请粘贴有效的 v2 配方目录 JSON。")) : null,
          h("div", {className:"li-recipe-line"},
            replacing && confirm === "import" ? h(React.Fragment, null, h("span", null, t("将替换同名来源「{}」的全部配方。", label)),
              h(Button, {disabled, variant:"ghost", onClick:() => update({})}, t("取消"))) : null,
            h(Button, {disabled:disabled || !label || !choice.json?.trim(), "data-recipe-action":"import", onClick:upload}, confirm === "import" ? t("确认替换") : t("导入目录")))));
    }

    // This is a separate, read-only directory. Nothing from a listing passes
    // through RecipeSetup, the download form, or the launch editor.
    const hasCurated = data => data?.studioLive?.features?.curatedCatalog === true && data.recipeStudio?.enabled && data.recipeStudio.token;
    const curatedStamp = data => hasCurated(data) && stable([recipeStamp(data), recipeBook(data)?.deployments]);
    const curatedSources = translatedLabels({curated:"LocalInfer 收录", indexed:"仅索引", community:"社区维护", author:"上游作者维护"});
    const curatedLevels = translatedLabels({1:"参数预设", 2:"部署方案", 3:"运行时", 4:"多机部署"});
    function validCurated(catalog) {
      // The Host validates the schema. Check the display shape and the only
      // path components that may become links before replacing a good view.
      if (catalog?.formatVersion !== 3 || !["bundled", "cached"].includes(catalog.origin) ||
          ![undefined, "CURATED_CACHE"].includes(catalog.warning) || !Array.isArray(catalog.entries) || catalog.entries.length > 128) return false;
      const ids = new Set(), label = value => typeof value === "string" && value.length > 0;
      return catalog.entries.every(row => {
        if (!row || row.retired || row.evidence !== "metadata" || ids.has(row.id)) return false;
        ids.add(row.id);
        const up = row?.upstream;
        return [row.id, row.title, row.version, row.checkedAt, row.maintainer, row.source, row.runtime?.engine, row.hardware?.platform,
            up?.repo, up?.author, up?.commit, up?.license].every(label) && owns(curatedSources, row.source) &&
          Number.isInteger(row.level) && owns(curatedLevels, row.level) && Number.isInteger(row.hardware.nodes) &&
          (row.hardware.tp === undefined || Number.isInteger(row.hardware.tp)) && (up.tag === undefined || label(up.tag)) &&
          /^[a-z\d][a-z\d-]{0,38}\/\w[\w.-]{0,99}$/i.test(up.repo) && /^[a-f\d]{40}$/.test(up.commit) &&
          up.repo.split("/")[0].toLowerCase() === up.author.toLowerCase() &&
          (row.source !== "author" || Number.isSafeInteger(row.claim) && row.claim > 0 && row.maintainer.toLowerCase() === up.author.toLowerCase()) &&
          (up.licenseFile === undefined ? up.license === "NOASSERTION" : label(up.licenseFile) && /^(?:LICENSE(?:\.md|\.txt)?|COPYING)$/.test(up.licenseFile)) &&
          (up.noticeFile === undefined || label(up.noticeFile) && /^NOTICE(?:\.md|\.txt)?$/.test(up.noticeFile)) &&
          (row.runtime.commit === undefined || label(row.runtime.commit)) && Array.isArray(row.weights) && row.weights.length <= 4 &&
          row.weights.every(file => label(file?.repo) && label(file.format) && (file.revision === undefined || label(file.revision))) &&
          Array.isArray(row.targets) && row.targets.every(label);
      });
    }
    function curatedChanges(previous, next) {
      const versions = new Map(previous.entries.map(row => [row.id, row.version]));
      let added = 0, changed = 0;
      for (const row of next.entries) {
        if (!versions.has(row.id)) added++;
        else if (versions.get(row.id) !== row.version) changed++;
        versions.delete(row.id);
      }
      return [added, changed, versions.size];
    }
    function curatedTemplate({data, curated}, row) {
      if (curated.conflict || curated.catalog.warning || !row.templateId || row.id !== "localinfer/" + row.templateId ||
          row.adapter !== "mia-tensorfold-tp2" || !["curated", "author"].includes(row.source) || row.upstream.license === "NOASSERTION" ||
          row.level !== 4 || row.hardware.nodes !== 2 || row.hardware.tp !== 2 || row.hardware.platform !== "dgx-spark" ||
          row.runtime.engine !== "tensorfold" || row.weights.length !== 1 || row.weights[0].format !== "EXL3") return;
      return recipeBook(data)?.deployments.find(item => item.id === row.templateId && item.kind === row.adapter &&
        item.recipe === row.upstream.repo && item.version === row.upstream.tag && item.recipeCommit === row.upstream.commit &&
        item.engineCommit === row.runtime.commit && item.repo === row.weights[0].repo && item.revision === row.weights[0].revision);
    }
    const marketIssues = "https://github.com/Yuanhang2024/dsh-localinfer-recipes/issues";
    const curatedLink = (href, label, context) => h("a", {href, target:"_blank", rel:"noopener noreferrer",
      "aria-label":[label, context, t("在新标签页中打开")].filter(Boolean).join(" · ")}, label, h("span", {"aria-hidden":true}, " ↗"));
    function CuratedProject({ row, ui, disabled }) {
      const {state, controller} = ui, {upstream:up, hardware, runtime} = row;
      const template = curatedTemplate(state, row);
      const targets = stringIds(template?.targets).filter(id => row.targets.includes(id));
      const repo = "https://github.com/" + up.repo, blob = repo + "/blob/" + up.commit + "/";
      const license = up.license === "NOASSERTION" ? t("许可未确认") : up.license;
      const engine = runtime.engine === "tensorfold" ? "TensorFold" : runtime.engine === "other" ? t("其他") : backendInfo(state.data, runtime.engine).name;
      const platform = hardware.platform === "dgx-spark" ? "DGX Spark" : hardware.platform.toUpperCase();
      const formats = [...new Set(row.weights.map(file => file.format === "other" ? t("其他") : file.format))];
      return h("article", {className:"li-recipe-name", "data-curated-project":row.id, "aria-label":row.title},
        h("div", {className:"li-recipe-line"}, h("h4", null, row.title),
          curatedLink(repo + "/tree/" + up.commit, up.author, up.repo),
          h("span", {className:"ninfer-field-hint"}, curatedSources[row.source], up.tag ? " · " + up.tag : null)),
        h("div", {className:"li-recipe-line ninfer-field-hint"},
          h("span", null, ["L" + row.level + " " + curatedLevels[row.level], hardware.nodes + " × " + platform,
            hardware.tp && "TP" + hardware.tp, engine, ...formats].filter(Boolean).join(" · ")),
          up.licenseFile ? curatedLink(blob + up.licenseFile, license, up.repo) : license,
          up.noticeFile ? curatedLink(blob + up.noticeFile, "NOTICE", up.repo) : null),
        state.curated.conflict || state.curated.catalog.warning ? null : h("div", {className:"li-recipe-line"}, targets.length ? targets.map(id =>
          h(Button, {key:id, disabled, "data-curated-target":id, onClick:() => controller.openCuratedTarget(state, row, id)}, t("查看部署 · {}", id))) :
          h("span", {className:"ninfer-field-hint"}, template ? t("已有内置模板，未找到版本匹配的双机方案。") : t("仅供参考，暂无匹配的内置部署模板。"))),
        h("details", null, h("summary", null, t("版本与来源"), " · ", t("元数据核对：{}", row.checkedAt)),
          h("div", {className:"li-recipe-origin"},
            h("span", null, t("条目维护：{}", row.maintainer), " · ", row.id, " · v", row.version),
            row.source === "author" ? h("span", null, curatedLink(marketIssues + "/" + row.claim, t("认领记录 #{}", row.claim), up.repo),
              " · ", t("仅核对维护者身份，不代表作者认可部署方案。")) : null,
            h("code", null, up.repo, " @ ", up.commit),
            runtime.commit ? h("code", null, engine, " @ ", runtime.commit) : null,
            row.weights.map((file, index) => h("code", {key:index}, file.repo, file.revision ? " @ " + file.revision : "")),
            row.weights.length ? h("span", null, t("权重可能适用不同许可，请另行核对。")) : null,
            template ? h("span", null, targets.length ? t("仅打开已有部署，不会套用参数或启动服务。") :
              t("未找到版本匹配的双机方案。需先配置对应的 Mia 控制器、镜像和权重；模板不含这些文件。")) : null)));
    }
    function CuratedBrowser({ ui }) {
      const {state, controller} = ui, {catalog, pending, changes, error, conflict, stale, operator} = state.curated;
      const [current, select] = React.useState(0);
      const page = listWindow(catalog?.entries || [], current, recipePageSize);
      const disabled = ui.disabled || Boolean(pending), online = Boolean(catalog && !catalog.warning && !conflict && pending !== "curated");
      const loading = pending === "curated-refresh" ? t("正在检查收录更新…") : t("正在读取上游收录…");
      return h("section", {className:"li-curated li-recipe-stack", "aria-label":t("上游收录")},
        h("div", {className:"li-recipe-line"},
          h(Button, {icon:"back", variant:"ghost", autoFocus:true, "data-recipe-action":"curated-back",
            onClick:() => controller.closeCurated(state)}, t("返回配方市场")),
          h("h3", null, t("上游收录")),
          catalog ? h("span", {className:"ninfer-field-hint"}, catalog.origin === "cached" ? t("本地缓存") : t("内置目录"), " · ", page.count) : null,
          h(Button, {icon:"refresh", disabled, "data-recipe-action":online ? "curated-refresh" : "curated-read",
            onClick:() => controller.readCurated(state, online)}, online ? t("联网检查更新") : t("重新读取"))),
        h("p", {className:"ninfer-field-hint"}, t("收录不代表上游投稿或认可。仅核对元数据，未验证实际推理。")),
        h("details", null, h("summary", null, t("作者认领、更正或撤下")),
          h("p", {className:"ninfer-field-hint"}, curatedLink(marketIssues + "/new?template=curation.yml", t("填写 GitHub 表单")), " · ",
            t("如表单不可用，请联系上游作者或前往"), " ", curatedLink(marketIssues, t("市场问题区")))),
        h("div", {role:"status", className:"li-recipe-line ninfer-field-hint"},
          pending ? h(React.Fragment, null, h("progress", {"aria-label":loading}), loading) :
          changes ? changes.some(Boolean) ? t("新增 {} · 更新 {} · 撤下 {}", ...changes) : t("已检查，收录暂无变化。") : null),
        catalog?.warning ? h("p", {role:"alert", className:"ninfer-inline-error"}, t("缓存异常，已暂停更新和部署匹配。仅可查阅上次校验通过的本地目录。")) : null,
        operator ? h("p", {role:"alert", className:"ninfer-inline-error"}, t("请恢复本机操作会话后重新读取。")) : null,
        stale || error ? h("p", {role:"alert", className:"ninfer-inline-error"}, stale ? t("目录已变化，请重试。") :
          conflict ? t("本地目录可能已变化，请重新读取。") : catalog ? t("检查更新失败，仍显示原目录。") : t("无法读取上游收录，请重试。")) : null,
        catalog ? h("div", {className:"li-recipe-stack", "aria-busy":Boolean(pending)},
          h(ListPager, {id:"curated", label:t("上游收录"), page, select, disabled}),
          page.count ? h("div", {className:"li-curated-projects"}, page.items.map(row =>
            h(CuratedProject, {key:row.id, row, ui, disabled}))) :
            h("p", {className:"ninfer-field-hint", role:"status"}, t("暂无收录项目。"))) : null);
    }

    // Index an immutable detail response, not its token (a different host
    // can return the same token). Each shared match set contributes once,
    // weighted by its number of local files. Older hosts send separate arrays.
    // Retain only the selected recipe's rows, in original weight order.
    const marketIndexes = new WeakMap();
    function marketIndex(studio) {
      const cached = marketIndexes.get(studio);
      if (cached) return cached;
      const titles = new Map(studio.models.map(row => [row.id, row.title]));
      const local = [], groups = new Map(), counts = new Map();
      for (const weight of studio.weights) {
        const keys = weight.recipeKeys;
        if (!keys?.length || !recipeLocal(weight) || weight.deploymentIds?.length) continue;
        local.push(weight);
        groups.set(keys, (groups.get(keys) || 0) + 1);
      }
      for (const [keys, size] of groups) {
        for (const key of keys) counts.set(key, (counts.get(key) || 0) + size);
      }
      let lastKey, lastRows;
      const weightsFor = key => {
        if (!counts.has(key)) return [];
        if (counts.get(key) === local.length) return local;
        if (key !== lastKey) {
          const matches = new Set();
          for (const keys of groups.keys()) if (keys.includes(key)) matches.add(keys);
          lastRows = local.filter(row => matches.has(row.recipeKeys));
          lastKey = key;
        }
        return lastRows;
      };
      const index = {counts, titles, weightsFor};
      marketIndexes.set(studio, index);
      return index;
    }

    function RecipeMarket({ ui }) {
      const {studio, choice, state, controller, update, disabled, jump} = ui;
      const focusKey = React.useRef(null);
      const returning = React.useRef(null);
      React.useEffect(() => { returning.current = state.curated ? {plan:ui.task.plan} : null; }, [state.curated, ui.task.plan]);
      if (state.curated) return h(CuratedBrowser, {ui});
      if (choice.sources) return h(RecipeSources, {ui});
      const {counts, titles, weightsFor} = marketIndex(studio);
      const source = studio.sources.find(row => row.id === choice.sourceId);
      const query = choice.query?.trim().toLocaleLowerCase();
      const rows = studio.recipes.filter(row => (!source || row.sourceId === source.id) && (!choice.local || counts.has(row.key)) &&
        (!query || [row.id, row.title, row.backendId, row.format, row.match?.repo, row.match?.filename, row.match?.architecture,
          ...row.presets.map(preset => preset.title)].some(value => value?.toLocaleLowerCase().includes(query))))
        .sort((a,b) => Number(counts.has(b.key)) - Number(counts.has(a.key)));
      const selected = Math.max(0, rows.findIndex(row => row.key === choice.recipeKey));
      const recipe = rows[selected], page = listWindow(rows, Math.floor(selected / recipePageSize), recipePageSize);
      const weights = weightsFor(recipe?.key);
      const weightIndex = Math.max(0, weights.findIndex(row => row.id === choice.weightId));
      const weight = weights[weightIndex], files = listWindow(weights, Math.floor(weightIndex / libraryPageSize));
      const reset = {recipeKey:"", weightId:"", targetId:"", runtimeId:"", presetId:""};
      const select = row => !disabled && recipe !== row && update({...reset, recipeKey:row.key});
      const selectWeight = weightId => update({weightId, targetId:"", runtimeId:""});
      function move(event, index) {
        if (disabled || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent?.isComposing) return;
        const previous = (index + rows.length - 1) % rows.length, next = (index + 1) % rows.length;
        const to = {ArrowUp:previous, ArrowLeft:previous, ArrowDown:next, ArrowRight:next, Home:0, End:rows.length-1,
          PageUp:Math.max(0, index - page.size), PageDown:Math.min(rows.length - 1, index + page.size)}[event.key];
        if (!Number.isInteger(to)) return;
        event.preventDefault();
        // The destination may not exist until React commits the next page.
        if (index !== to) { focusKey.current = rows[to].key; select(rows[to]); }
      }
      return h("div", {className:"li-recipe-stack"},
        h("div", {className:"li-recipe-line"}, h("label", {className:"ninfer-search"}, h(Icon, {name:"search", size:15}),
          h("input", {type:"search", "aria-label":t("搜索配方"), placeholder:t("搜索配方、仓库或预设…"), autoComplete:"off", disabled,
            "data-recipe-field":"query", value:choice.query || "", onChange:event => update({...reset, query:event.target.value})})),
          studio.sources.length > 1 ? h("select", {className:"ninfer-input", "aria-label":t("按来源筛选"), "data-recipe-field":"source", disabled,
            value:source?.id || "", onChange:event => update({...reset, sourceId:event.target.value})},
            h("option", {value:""}, t("全部来源")), studio.sources.map(row => h("option", {key:row.id, value:row.id}, recipeSourceName(studio, row.id)))) : null,
          h("label", {className:"ninfer-checkbox"}, h("input", {type:"checkbox", checked:Boolean(choice.local), disabled,
            "data-recipe-field":"local", onChange:event => update({...reset, local:event.target.checked})}), t("仅本机匹配")),
          hasCurated(state.data) ? h(Button, {disabled, autoFocus:Boolean(returning.current), icon:"preset", "data-recipe-action":"curated",
            onClick:() => controller.readCurated(state)}, t("上游收录")) : null,
          h(Button, {icon:"settings", disabled, "data-recipe-action":"sources", onClick:() => update({sources:true})}, t("管理来源"))),
        h(ListPager, {id:"recipes", label:t("配方列表"), page, disabled, select:next => select(rows[next * page.size])}),
        recipe ? h("div", {className:"li-recipe-layout"},
          h("div", {className:"li-recipe-rail", key:page.current, role:"group", "aria-label":t("配方列表")}, page.items.map((row, index) =>
            h("button", {type:"button", key:row.key, "data-recipe-key":row.key, "aria-pressed":recipe.key === row.key, disabled,
              "aria-controls":"li-recipe-selection", tabIndex:recipe === row ? 0 : -1, onKeyDown:event => move(event, page.start + index),
              ref:recipe === row ? node => { if (node && focusKey.current === row.key) { focusKey.current = null; node.focus(); } } : null,
              onClick:() => select(row)},
              h("strong", null, row.title),
              h("span", null, backendInfo(state.data, row.backendId).name, " · ", row.format.toUpperCase(), " · v", row.version),
              h("span", null, recipeSourceName(studio, row.sourceId), " · ", counts.has(row.key) ? t("本机匹配 {}", counts.get(row.key)) : t("未匹配"))))),
          h("div", {className:"li-recipe-panel", id:"li-recipe-selection"}, h("h3", null, recipe.title),
            h(ListPager, {id:"weights", label:t("本机模型与权重"), page:files, disabled, select:next => selectWeight(weights[next * files.size].id)}),
            weight ? h("div", {className:"li-recipe-line"},
              h(RecipeField, {field:"weight", title:t("本机模型与权重"), disabled, change:selectWeight,
                choices:recipeSelections(files.items, weight.id, row => (titles.get(row.modelId) || row.title) + " · " + recipeWeightName(row))}),
              h(Button, {variant:"ghost", disabled, "data-recipe-weight":weight.id, onClick:() => jump("weights", {weightId:weight.id, recipeKey:recipe.key,
                presetId:choice.presetId, targetId:choice.targetId, runtimeId:choice.runtimeId})}, t("查看权重"))) : null,
            h(RecipeSetup, {ui:returning.current ? {...ui, restoredPlan:returning.current.plan} : ui, recipe, weight}))) : h("div", {className:"ninfer-empty ninfer-empty--small", role:"status"},
            h("strong", null, studio.recipes.length ? t("暂无匹配的配方。") : t("暂无配方，可从来源管理中添加。")),
            studio.recipes.length ? h(Button, {onClick:() => update({...reset, sourceId:"", query:"", local:false})}, t("清除筛选")) : null));
    }

    function RecipeInstalled({ ui }) {
      const {studio, choice, state, controller, update, disabled, jump} = ui;
      const rows = [...studio.installed].sort((a,b) => Number(Boolean(b.updateKey)) - Number(Boolean(a.updateKey)));
      const installed = rows.find(row => row.modelId === choice.instance) || rows[0];
      if (!installed) return h("div", {className:"ninfer-empty ninfer-empty--small"}, h("strong", null, t("还没有通过配方创建的实例。")),
        h(Button, {onClick:() => jump("market")}, t("浏览配方市场")));
      const model = recipeModel(state.data, installed.modelId), previous = recipeModel(state.data, installed.previousModelId);
      const weight = studio.weights.find(row => row.id === installed.weightId);
      const upgrade = studio.recipes.find(row => row.key === installed.updateKey && row.sourceId === installed.sourceId && row.id === installed.recipeId);
      return h("div", {className:"li-recipe-stack"},
        h(RecipeField, {field:"installed", title:t("已安装实例"), disabled, change:instance => update({instance, presetId:""}),
          choices:rows.map(row => {
            const item = recipeModel(state.data, row.modelId);
            return [row.modelId, [item ? recipeModelName(item) : row.modelId, row.recipeTitle, "v" + row.version, row.updateKey && t("可更新")].filter(Boolean).join(" · "), row === installed];
          })}),
        h("div", {className:"li-recipe-panel"},
          h("div", {className:"li-recipe-line"}, h("h3", null, installed.recipeTitle), h("span", null, "v", installed.version, " · ", installed.presetTitle),
            model ? h(Badge, {model}) : h("span", null, t("该配置已移除或已隐藏。"))),
          h("span", {className:"ninfer-field-hint"}, recipeSourceName(studio, installed.sourceId), " · ", installed.recipeId, weight ? " · " + recipeWeightName(weight) : null),
          h("div", {className:"li-recipe-line"}, model ? h(Button, {"data-recipe-config":model.id, onClick:() => controller.openModel(model.id)}, t("打开实例")) : null,
            weight ? h(Button, {variant:"ghost", disabled, onClick:() => jump("weights", {weightId:weight.id, targetId:"model:" + installed.modelId})}, t("查看权重")) : null,
            previous ? h(Button, {variant:"ghost", icon:"back", "data-recipe-previous":previous.id, onClick:() => controller.openModel(previous.id)}, t("切回旧实例 · {}", recipeModelName(previous))) : null),
          previous ? h("p", {className:"ninfer-field-hint"}, t("切回仅打开旧实例，不会停止或启动任何服务。")) : null),
        upgrade && weight && model && recipeMatches(weight, upgrade.key) ? h("div", {className:"li-recipe-panel"},
          h("h4", null, t("可更新"), " · v", installed.version, " → v", upgrade.version),
          h(RecipeSetup, {ui, recipe:upgrade, weight, installed})) : h("p", {className:"ninfer-field-hint"},
            installed.updateKey ? t("请先检查实例、后端和权重是否匹配。") : t("缓存中暂无可用更新。可在配方市场手动刷新来源。")));
    }

    function CatalogDetailNotice({ state, controller, field }) {
      const entry = state.catalogDetails[field], files = field === "library";
      React.useEffect(() => {
        if (!entry.error) void controller.loadCatalogDetail(field, entry);
      }, [controller, field, entry]);
      return entry.error ? h("div", {className:"ninfer-inline-error li-recipe-line", role:"alert"},
        h("span", null, files ? t("无法读取文件库。") : t("无法读取权重与配方。"), " ", messageText(entry.error)),
        h(Button, {icon:"refresh", "data-catalog-retry":field, onClick:() => controller.loadCatalogDetail(field, entry)}, t("重试"))) :
        h("p", {className:"ninfer-field-hint", role:"status"}, files ? t("正在读取文件库…") : t("正在读取权重与配方…"));
    }

    function RecipeBrowser({ state, controller, studio, route, jump }) {
      // Keep pasted JSON, search text and source URLs out of the controller,
      // browser storage and the ordinary catalog's remembered filters.
      const [choice, setChoice] = React.useState(route);
      const panel = React.useRef(null);
      React.useEffect(() => {
        if (route.focus) { panel.current?.focus(); panel.current?.scrollIntoView({block:"nearest"}); }
      }, [route]);
      const record = state.recipeTask || {};
      const task = record.stamp && !record.pending && !currentRecipeReview(state, record) ? {expired:true} : record;
      const disabled = Boolean(task.pending || state.busy);
      const update = patch => {
        if (disabled) return;
        controller.resetRecipeTask();
        setChoice(current => ({...current, invalid:false, confirm:null, recheck:"", ...patch}));
      };
      const submit = async (input, patch) => {
        if (disabled) return false;
        const ok = await controller.recipeAction(state, input, choice.presetId);
        if (ok && patch) setChoice(current => ({...current, ...patch}));
        return ok;
      };
      const ui = {state, controller, studio, choice, update, submit, disabled, task, jump};
      return h("div", {ref:panel, tabIndex:-1, className:"li-recipe", "aria-busy":Boolean(task.pending && !state.recipeCheck || studio.lazy && !state.catalogDetails.recipeStudio.error)},
        studio.warning ? h("p", {className:"ninfer-inline-error", role:"alert"}, messageText(studio.warning)) : null,
        studio.lazy ? h(CatalogDetailNotice, {controller, state, field:"recipeStudio"}) :
        route.page === "market" ? h(RecipeMarket, {ui}) : route.page === "installed" ? h(RecipeInstalled, {ui}) : h(WeightStudio, {ui}));
    }

    function recipePages(studio, models) {
      const counts = studio.counts;
      const pages = [["mine", t("我的模型") + " · " + models.length], ["weights", t("权重管理") + " · " + (counts?.weights ?? studio.weights.length)]];
      if (studio.enabled) {
        const count = counts?.updates ?? studio.installed.filter(row => row.updateKey).length;
        pages.push(["market", t("配方市场") + " · " + (counts?.recipes ?? studio.recipes.length)],
          ["installed", count ? t("已安装 · {} 可更新", count) : t("已安装") + " · " + (counts?.installed ?? studio.installed.length)]);
      }
      return pages;
    }

    function recipeShortcuts(studio) {
      const byModel = new Map();
      if (studio.lazy) {
        for (const [id, weightId, matched] of studio.shortcuts) if (!byModel.has(id)) byModel.set(id, {id:weightId, matched});
      } else for (const weight of studio.weights) for (const id of weight.modelIds) if (!byModel.has(id)) {
        byModel.set(id, {id:weight.id, matched:weight.recipeKeys?.length && !weight.deploymentIds?.length});
      }
      return (model, jump) => {
        const weight = byModel.get(model.id);
        if (!weight) return null;
        const label = studio.enabled && weight.matched ? t("配方") : t("权重");
        return h(Button, {variant:"ghost", "data-recipe-open":model.id, "aria-label":label + " · " + (model.name || model.id),
          onClick:() => jump("weights", {weightId:weight.id, targetId:"model:" + model.id, focus:true})}, label);
      };
    }

    function recipeDownloadLinks(state, open) {
      const studio = catalogSection(state, "recipeStudio");
      if (!studio?.enabled || studio.lazy) return;
      const byPath = new Map();
      for (const weight of studio.weights) {
        if (!weight.recipeKeys?.length || !recipeLocal(weight) || weight.deploymentIds?.length) continue;
        for (const location of weight.locations) {
          if (location.nodeId === "local" && location.complete !== false && location.path) byPath.set(location.path, {weight, location});
        }
      }
      return (job, path) => {
        const match = byPath.get(path);
        if (!match) return null;
        const {weight, location} = match;
        if (location.downloadId && location.downloadId !== job.id) return null;
        const last = state.modelDownloads.recipeHistory?.find(item => item.jobId === job.id);
        const returning = last && recipeMatches(weight, last.recipeKey);
        const recipeKey = returning ? last.recipeKey : studio.recipes.find(recipe => recipe.match?.repo === job.repo &&
          recipe.match?.revision === job.revision && recipeMatches(weight, recipe.key))?.key;
        const targetId = location.entryId ? "entry:" + location.entryId : location.downloadId ? "download:" + location.downloadId : "";
        return h(Button, {"data-recipe-download":job.id, disabled:Boolean(state.busy), onClick:() => open({weightId:weight.id,
          recipeKey, targetId, presetId:returning ? last.presetId : undefined, focus:true})}, t("查看匹配配方"));
      };
    }
    // End Recipe Studio components.

    function ModelPicker({ controller, state, importRequest, requestImport, openSettings, openImportEngineSetup, importDraft,
      openModel, openNodes, openEngines, openDeployments, viewMemory, section, openSection }) {
      const localMemory = React.useRef({}), memory = viewMemory || localMemory;
      const [localSection, setLocalSection] = React.useState(() => memory.current.downloadOpen ? "downloads" : state.selectedBackend === "library" ? "files" : "models");
      const current = section || localSection;
      const downloadOpen = current === "downloads";
      const [route, setRoute] = React.useState({page:"mine", visit:0});
      const recipes = catalogSection(state, "recipeStudio");
      const studio = current === "models" && !importRequest && recipes;
      const summary = catalogSection(state, "recipeStudio", true);
      const shortcut = React.useMemo(() => summary && recipeShortcuts(summary), [summary]);
      const page = studio && route.serial === state.view.serial && (studio.enabled || route.page === "weights") ? route.page : "mine";
      const jump = (next, fields = {}) => {
        if (state.recipeTask?.pending || state.presetReview) return false;
        if (page === next) return true;
        controller.resetRecipeTask();
        setRoute({page:next, serial:state.view.serial, visit:route.visit + 1, ...fields});
        return true;
      };
      const [handoffOpen,setHandoffOpen]=React.useState(null);
      const inbox=page === "mine" && current==="models" && !importRequest && !state.instanceForm && state.data?.handoff;
      const available=inbox?.deploy || inbox?.maintain, count=inbox?.items?.length || 0;
      const inboxKey=count ? inbox.items[count-1].id : "empty";
      const expanded=handoffOpen?.key===inboxKey ? handoffOpen.expand : count>0;
      const [view, setView] = React.useState(() => {
        const saved = memory.current;
        return { query: rememberedCatalogQuery(saved.query), sort: saved.sort === "size" ? "size" : "name", location: saved.location || "",
          status: ["running", "error"].includes(saved.status) ? saved.status : "all", category: saved.category || "all",
          hiddenTabs: saved.hiddenTabs ?? readHiddenTabs(),
          pinsExpanded: saved.pinsExpanded !== false, fileKind: owns(libraryKinds, saved.fileKind) || saved.fileKind === "incomplete" ? saved.fileKind : "all" };
      });
      const fileScroll = useLibraryScroll(memory, "fileScroll", null, state.view);
      React.useEffect(() => { memory.current.downloadOpen = downloadOpen; }, [memory, downloadOpen]);
      const navigate = (next) => {
        memory.current.downloadOpen = next === "downloads";
        if (openSection) openSection(next); else setLocalSection(next);
      };
      // Only view controls write to this ref. Do not persist whole props,
      // drafts, endpoint discovery results, download URLs or action approvals.
      const update = (patch) => {
        if (owns(patch, "query") || owns(patch, "sort")) { fileScroll.reset(); memory.current.catalogScroll = 0; }
        Object.assign(memory.current, owns(patch, "query") ? { ...patch, query: rememberedCatalogQuery(patch.query) } : patch);
        setView((previous) => ({ ...previous, ...patch }));
      };
      const choose = (model, page, origin) => openModel ? openModel(model.id, page, origin) : controller.select(model.id);
      const directEndpoint = current === "models" && importRequest?.mode === "endpoint";
      const importing = current === "models" && Boolean(importRequest) && !directEndpoint;
      const models = visibleModels(state.data), backends = visibleBackends(state.data);
      const tabs = backends.filter(({ id }) => !view.hiddenTabs.includes(id));
      const active = tabs.some(({ id }) => id === view.category) ? view.category : "all";
      const savedDraft = importRequest?.savedDraft;
      const suggested = savedDraft?.engineType || importRequest?.recommendedBackend || importRequest?.engineType;
      const compatible = importRequest?.compatibleBackends || [];
      const importBackends = backends.filter((backend) => backend.id !== GENERIC_ENDPOINT_BACKEND);
      const firstModel = state.data && !state.data.models.some((model) => !distributedProfile(model));
      const firstBackend = firstModel && importBackends.find((backend) => backend.id === "llamacpp" && !endpointOnlyBackend(backend));
      const importBackend = importBackends.find((backend) => backend.id === suggested && !endpointOnlyBackend(backend))?.id
        || importBackends.find((backend) => compatible.includes(backend.id) && !endpointOnlyBackend(backend))?.id
        || importBackends.find((backend) => backend.id === active)?.id || firstBackend?.id
        || importBackends.find((backend) => backend.id === "ninfer")?.id || importBackends.find((backend) => !endpointOnlyBackend(backend))?.id || importBackends[0]?.id;
      const endpointBackends = backends.filter((backend) => backend.endpointSupported !== false);
      const endpointBackend = endpointBackends.find((backend) => backend.id === GENERIC_ENDPOINT_BACKEND)?.id
        || endpointBackends.find((backend) => backend.id === "ninfer")?.id || endpointBackends[0]?.id;
      const openImport = (request) => {
        if (page !== "mine" && !jump("mine")) return;
        if (current !== "models") navigate("models");
        controller.clearEndpointDiscovery();
        requestImport(request);
      };
      const pendingRecipe = Boolean(state.recipeTask?.pending);
      const add = h("div", { className: "localinfer-model-add-actions", role: "group", "aria-label": t("添加模型") },
        available ? h(Button,{variant:"ghost","data-handoff-open":true,"aria-expanded":expanded,"aria-controls":expanded?"li-handoffs":undefined,
          onClick:()=>setHandoffOpen({key:inboxKey,expand:!expanded})},t("AI 交接"),count ? " · "+count : null) : null,
        h(Button, { variant: firstModel ? "primary" : "secondary", disabled: pendingRecipe || !state.data || !importBackend || Boolean(state.busy) || directEndpoint,
          "data-library-add": "import", "aria-expanded": importing, onClick: () => openImport(importing ? null : {}) }, importing ? t("收起导入") : t("导入模型")),
        h(Button, { disabled: pendingRecipe || !state.data || !endpointBackend || Boolean(state.busy) || importing,
          "data-connect-existing-service": true, "aria-expanded": directEndpoint, "aria-controls": directEndpoint && endpointBackend ? ENDPOINT_FORM_ID : undefined,
          onClick: () => openImport(directEndpoint ? null : { mode: "endpoint" }) }, t("连接已有服务")),
        h(Button, { variant: "ghost", disabled: pendingRecipe || !state.data || importing || directEndpoint, "data-library-open": "downloads",
          "aria-expanded": downloadOpen, "aria-controls": downloadOpen ? MODEL_DOWNLOAD_ID : undefined,
          onClick: () => navigate(downloadOpen ? "models" : "downloads") }, t("链接下载")));
      const downloadBackend = importBackends.find((backend) => backend.id === importBackend && !endpointOnlyBackend(backend))
        || importBackends.find((backend) => !endpointOnlyBackend(backend));
      const files = catalogSection(state, "library", current !== "files");
      // A lazy token + revision also covers distributed profile membership.
      // Reuse filtered entries across live updates; full RC1 payloads still
      // use the original model arrays as their invalidation signal.
      const fileStamp = files && state.catalogDetails?.library?.value === files && state.catalogDetails.library.stamp;
      const library = React.useMemo(() => files?.lazy ? files : singleNodeLibrary(state.data),
        [files, fileStamp || state.data?.models, fileStamp || state.data?.archivedModels]);
      const archived = state.data?.archivedModels?.filter((model) => !distributedProfile(model)).length || 0;
      const links = h("div", { className: "li-catalog-links" },
        h(Button, { variant: "ghost", "data-library-open": "files", "aria-pressed": current === "files",
          onClick: () => navigate(current === "files" ? "models" : "files") }, t("全部文件"), h("span", null, library?.entries?.length ?? library?.count ?? 0)),
        archived || current === "archived" ? h(Button, { variant: "ghost", "data-library-open": "archived", "aria-pressed": current === "archived",
          onClick: () => navigate(current === "archived" ? "models" : "archived") }, t("已归档"), h("span", null, archived)) : null);
      const directories = openSettings && h(Button, { variant: "ghost", onClick: () => openSettings("directories") }, t("设置与扫描"));
      const formBackend = directEndpoint ? endpointBackend : importBackend;
      const empty = page === "mine" && state.data && current === "models" && !importRequest && !models.length;
      const collection = page === "mine" && current === "models" && !importRequest && models.length > 0;
      if (current==="models" && state.instanceForm && !state.instanceForm.rpc && !importRequest) {
        return h(InstanceComposer,{state,controller});
      }
      let contents;
      if (!state.data) contents = h("div", { className: "ninfer-empty ninfer-empty--small", role: "status" }, state.loading ? t("正在读取模型…") : t("状态未知"));
      else if (downloadOpen) contents = h(ModelDownloadPanel, {
        controller, state, importDisabled: Boolean(state.busy) || !downloadBackend,
        loadMatches: !importRequest && recipes?.lazy && summary.enabled && summary.counts.recipes > 0 && summary.counts.weights > 0,
        recipeLink:importRequest ? undefined : recipeDownloadLinks(state, fields => {
          if (!controller.navigate("parameters", "models")) return;
          setRoute({page:"weights", serial:controller.getSnapshot().view.serial, visit:route.visit + 1, ...fields});
        }),
        onImport: (path) => {
          if (path && downloadBackend && !state.busy) openImport({ path, recommendedBackend: downloadBackend.id, fromDownload: true });
        },
      });
      else if (current === "files") contents = h(React.Fragment, null,
        h("div", { className: "li-catalog-secondary" }, links, directories),
        h(CatalogToolbar, { view, update, files: true }),
        library?.lazy ? h(CatalogDetailNotice, {controller, state, field:"library"}) :
        h(LibraryView, { library, models, query: view.query, sort: view.sort, choose, bind: openImport, kind: view.fileKind,
          setKind: (fileKind) => { fileScroll.reset(); update({ fileKind }); }, scroll: fileScroll.props }));
      else if (current === "archived") contents = h(React.Fragment, null, links,
        archived ? h(ArchivedProfiles, { data: state.data, controller, busy: state.busy, expanded: true })
          : h("div", { className: "ninfer-empty ninfer-empty--small", role: "status" }, t("暂无已归档的模型配置。")));
      else if (importRequest) contents = formBackend ? h(ModelImport, {
        key: directEndpoint ? `endpoint:${formBackend}` : `${importRequest.path || formBackend}:${importRequest.setupVisits || 0}`,
        controller, state, initialBackend: formBackend, directEndpoint, savedDraft, importDraft, returnToRpc:importRequest.returnToRpc && state.instanceForm?.rpc,
        initialEntry: importRequest.path ? importRequest : null, close: () => requestImport(null), openEngineSetup: openImportEngineSetup,
      }) : h("div", { className: "ninfer-empty ninfer-empty--small" }, t("没有可用的后端。请先在引擎管理中显示后端。"),
        h(Button, { onClick: () => openImport(null) }, t("取消")));
      else if (page !== "mine") contents = h(RecipeBrowser, {key:route.visit, state, controller, studio, route, jump});
      else if (empty) contents = h("div", { className: "ninfer-empty ninfer-empty--small", "data-localinfer-empty": "workspace" },
        h("strong", null, firstModel ? t("添加第一个模型") : t("暂无可选的单机模型。")),
        h("p", null, firstModel ? t("导入本机权重，或连接已有服务。需要批量添加时，可先预览扫描目录。") : t("请在引擎管理中检查后端是否已隐藏。")),
        add, h("div", { className: "localinfer-empty-actions" }, directories,
          openEngines ? h(Button, { variant: "ghost", onClick: () => openEngines(firstModel ? "install" : "runtimes") }, firstModel ? t("安装或编译引擎") : t("引擎管理")) : null,
          openNodes ? h(Button, { variant: "ghost", onClick: () => openNodes() }, t("查看节点")) : null,
          openDeployments && state.data.models.some(distributedProfile) ? h(Button, { variant: "ghost", onClick: () => openDeployments() }, t("多机部署")) : null), links);
      else contents = h(ModelCatalog, { controller, state, models, backends, tabs, view: { ...view, category: active }, update, choose,
        openEngines, openNodes, links, memory, recipeShortcut:studio ? model => shortcut(model, jump) : null });
      if (studio) contents = h(React.Fragment, null,
        h(StudioTabs, {id:"recipe", className:"li-section-tabs li-recipe-tabs", label:t("模型库视图"), current:page,
          disabled:Boolean(state.recipeTask?.pending || state.presetReview), select:jump, items:recipePages(summary, models)}),
        h("div", {id:"li-recipe-pane-" + page, role:"tabpanel", "aria-labelledby":"li-recipe-" + page, tabIndex:0}, contents));
      return h("section", { className: "ninfer-model-section", "data-library-section": current, "aria-labelledby": "ninfer-models-title" },
        h("div", { className: "ninfer-section-head ninfer-model-heading" },
          h("h2", { id: "ninfer-models-title", tabIndex: -1 }, t("模型库")),
          current !== "models" ? h(Button, { variant: "ghost", icon: "back", "data-library-open": "models", onClick: () => navigate("models") }, t("返回模型库")) : null,
          collection ? h("span", { className: "ninfer-muted" }, models.length + t(" 配置 · ") + models.filter(isRunning).length + t(" 运行中")) : null,
          collection ? h("label", { className: "ninfer-mode-switch" },
            h("input", { type: "checkbox", role: "switch", checked: state.data.settings?.multiModel !== false, disabled: Boolean(state.busy || state.modeReview ||
              state.data.settings?.multiModel!==false && !Array.isArray(state.data.residentImpact) && state.data.models.filter(canStop).length>1),
              onChange: (event) => controller.setMultiModel(event.target.checked) }), t("多模型共存")) : null,
          empty ? null : add),
        current === "models" && state.data?.recipeStudioError ? h("div", {className:"ninfer-inline-error li-recipe-line", role:"alert"},
          h("span", null, t("权重和配方暂不可用，仍可使用模型库。"), " ", messageText(state.data.recipeStudioError)),
          h(Button, {icon:"refresh", disabled:pendingRecipe || Boolean(state.busy), "data-recipe-retry":true,
            onClick:() => controller.refresh(true)}, t("刷新状态"))) : null,
        available && expanded && !empty ? h(HandoffInbox,{state,controller,openImport}) : null, contents,
        available && expanded && empty ? h(HandoffInbox,{state,controller,openImport}) : null);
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

    function editedOptions(previous,field,value) {
      const options={...previous},key=field.storageKey || field.key;
      for (const name of field.aliases || [key]) delete options[name];
      if (value!=="" && value!=null) Object.defineProperty(options,key,{value,writable:true,enumerable:true,configurable:true});
      return options;
    }

    function deviceInventory(data, sample) {
      const hardware = { ...(data?.hardware || data?.hardwareProfile), ...sample?.hardware };
      const rows = hardware.gpus ?? data?.hardwareProfile?.gpus;
      const gpus = Array.isArray(rows) ? rows.filter(gpu => gpu && typeof gpu === "object") : [];
      const unified = hardware.memoryKind === "unified" || hardware.memory?.kind === "unified" || hardware.unifiedMemory === true;
      const byId = new Map();
      for (const gpu of gpus) {
        if (typeof gpu.uuid !== "string" || !cudaDeviceId.test(gpu.uuid) || gpu.vendor && text(gpu.vendor).toLowerCase() !== "nvidia") continue;
        const id = gpu.uuid.toLowerCase();
        byId.set(id, byId.has(id) ? null : gpu); // Ambiguous identities are not selectable.
      }
      return { gpus, byId, unified, hardware };
    }
    const deviceName = gpu => [Number.isInteger(gpu.index) ? "#" + gpu.index : "", gpu.name || "GPU"].filter(Boolean).join(" ");
    function cardDeviceSummary(model,data,choice) {
      if (isRunning(model) && model.loadedModel && owns(model.loadedModel,"deviceBinding")) {
        const selected=configuredDeviceSummary(model.loadedModel,data);
        if (selected) return t("加载时 · {}",selected);
      }
      if (choice?.mode==="preset") return t("GPU 由所选预设决定");
      return configuredDeviceSummary(model,data);
    }
    function configuredDeviceSummary(model, data) {
      const ids = boundDeviceIds(model.deviceBinding);
      if (!ids.length && deviceMaskKeys(model.env).length) return t("GPU 配置：环境变量");
      const { byId } = deviceInventory(data);
      if (!ids.length) return byId.size ? t("GPU 配置：自动") : null;
      return t("GPU 配置：{}", ids.map(id => {
        const gpu = byId.get(id.toLowerCase());
        return gpu ? deviceName(gpu) : t("未检测到 {}", id.slice(0, 12));
      }).join(" → "));
    }
    function gpuMemoryLabel(gpu, unified, stale) {
      if (gpu.sharesSystemMemory || gpu.integrated || unified) return t("与系统共用内存");
      if (stale || gpu.measurementStale) return t("显存采样已过期");
      const total = gpu.memoryTotalBytes ?? gpu.systemTotalBytes ?? gpu.memory?.physicalTotalBytes;
      const used = gpu.memoryUsedBytes ?? gpu.systemUsedBytes, free = gpu.memoryAvailableBytes ?? gpu.memoryFreeBytes ?? gpu.systemAvailableBytes ?? gpu.memory?.availableBytes;
      const remaining = value => Number.isFinite(total) && Number.isFinite(value) && total >= value ? total - value : null;
      return t("已用 {} · 可用 {}", bytes(used ?? remaining(free)), bytes(free ?? remaining(used)));
    }

    // Both editors change the same option keys as the searchable full form.
    // Don't guess the ratio order when RPC or --device changes enumeration.
    function DeviceSplit({ draft, schema, ids, byId, onChange }) {
      if (!ids.length || !schema?.length) return null;
      const options = draft.options || {}, type = draft.engineType;
      const key = ggufBackend(type) ? "tensor-split" : tpOption(type);
      const field = key && schema.find(row => row.key === key && !row.unreported && row.group !== "其他参数");
      if (!field) return null;
      const set = value => onChange({ options: editedOptions(options, field, value) });
      const raw = text(options[key]);
      if (key !== "tensor-split") {
        const sizes = ids.map((_, i) => i + 1).filter(n => n >= (field.min ?? 1) && n <= (field.max ?? ids.length));
        return h("label", { className: "li-gpu-line" }, t("张量并行度"), h("code", null, "--" + key),
          h("select", { className: "ninfer-input", value: raw, "data-gpu-tp": key, onChange: event => set(event.target.value) },
            h("option", { value: "" }, t("引擎默认")), raw && !sizes.includes(Number(raw)) ? h("option", { value: raw, disabled: true }, raw) : null,
            sizes.map(n => h("option", { key: n, value: String(n) }, n))));
      }
      if (rpcPeers(draft).length || options.device || options["split-mode"] === "none") {
        return h("span", { className: "ninfer-field-hint" }, t("已指定 RPC、设备列表或单卡模式。请在完整参数中核对 --tensor-split 和设备顺序。"));
      }
      if (ids.length < 2 && !raw) return null;
      const ratios = raw ? raw.split(",") : [];
      return h("div", { className: "li-gpu-split" },
        h("div", { className: "li-gpu-line" }, t("分配比例"), h("code", null, "--tensor-split"),
          h(Button, { variant: "ghost", "data-gpu-split": "equal", onClick: () => set(ids.map(() => 1).join(",")) }, t("等比分配")),
          raw ? h(Button, { variant: "ghost", "data-gpu-split": "clear", onClick: () => set("") }, t("清除比例")) : t("引擎默认")),
        raw && ratios.length !== ids.length ? h("span", { className: "ninfer-field-hint" }, t("当前比例 {} 与勾选数量不一致。原值已保留，请核对或重新等分。", raw)) : null,
        ratios.length === ids.length ? h("div", { className: "li-gpu-grid" }, ids.map((id, index) => {
          const gpu = byId.get(id.toLowerCase());
          return h("label", { key: index, className: "li-gpu-line" }, "CUDA" + index, gpu ? deviceName(gpu) : id.slice(0, 12),
            h("input", { type: "text", inputMode: "decimal", className: "ninfer-input", "data-gpu-ratio": index, value: ratios[index],
              onChange: event => set(ratios.map((n, i) => i === index ? event.target.value.replace(/,/g, ".") : n).join(",")) }));
        })) : null);
    }

    const noDeviceSubscription = () => () => {}, noDeviceSample = () => null;
    function DeviceAssignment({ data, controller, draft, model, onChange, schema, disabled, importing, compactCopy }) {
      // Only this control subscribes to samples; a tick never rebuilds the form
      // or changes the user's selection, including temporarily missing devices.
      const sample = React.useSyncExternalStore(controller?.subscribeTelemetry || noDeviceSubscription,
        controller?.getTelemetry || noDeviceSample, controller?.getTelemetry || noDeviceSample);
      const { hardware, gpus, byId, unified } = deviceInventory(data, sample);
      const policy = devicePolicy(draft, data, model), manual = draft.deviceBinding != null;
      const ids = boundDeviceIds(draft.deviceBinding), order = ids.map(id => id.toLowerCase());
      const setIds = uuids => onChange({ deviceBinding: uuids === null ? null : { type: "cuda", uuids } });
      const missing = ids.filter(id => !byId.get(id.toLowerCase()));
      const unsupported = policy.reason || (![...byId.values()].some(Boolean) ? t("未检测到有唯一完整 UUID 的 NVIDIA GPU，无法手动绑定。") : "");
      const error = deviceAssignmentError(draft, data, model, policy);
      const masks = [...new Set([...policy.masks, ...policy.inherited])];
      const removeMask = key => {
        if (importing) return onChange({ device: "" });
        const env = { ...policy.env };
        delete env[key];
        onChange({ envText: pretty(env) });
      };
      const observed = !compactCopy && isRunning(model) && !sample?.stale && (sample?.occupancy ?? data?.occupancy)?.models?.find(row =>
        row.id === model.id && !row.external && (!model.pid || !row.pid || row.pid === model.pid))?.gpuAllocations;
      const reserved = useResourceMemo(() => new Set(!compactCopy && gpus.length > 1 && !unified ? (data?.models || [])
        .filter(row => localDeviceTarget(row) && canStop(row))
        .flatMap(row => boundDeviceIds(row.loadedModel?.deviceBinding ?? row.deviceBinding)).map(id => id.toLowerCase()) : []),
        [data?.models, compactCopy, gpus.length, unified]);
      function suggestDevices() {
        const live = sample?.hardware, runtime = policy.runtime, options = draft.options || {};
        const age = Date.now() - Date.parse(live?.gpuSampledAt);
        if (compactCopy || disabled || ids.length || unsupported || masks.length || policy.invalid || !runtime || !bindingRuntimeReady(runtime) ||
            !Array.isArray(live?.gpus) || gpus.length < 2 || unified || live.memoryKind !== "discrete" ||
            !Array.isArray(sample.occupancy?.models) || sample.occupancy.unified || sample.occupancy.stale ||
            sample.stale || hardware.identityCached || hardware.measurementStale || !(age >= 0 && age <= 10000)) return;
        // Don't reinterpret explicit placement overrides or raw CLI layouts.
        if (options.backend && !["cuda", "auto"].includes(options.backend) || [policy.env, runtime.env].some(env => Object.entries(env || {}).some(([key, value]) =>
          /^(VLLM_TARGET_DEVICE|SGLANG_DEVICE|TENSORFOLD_BACKEND)$/i.test(key) && value !== "cuda"))) return;
        const layout = /^(?:.*-)?(?:devices?|device-ids?|gpu|gpu-ids?|gpu-id-step|override-tensor|parallel-size|[tpd]p(?:-size)?|tensor-split|device-draft|override-tensor-draft)$/;
        if (Object.keys(options).some(key => layout.test(key.replaceAll("_", "-")) && key !== tpOption(draft.engineType) &&
            !(ggufBackend(draft.engineType) && ["main-gpu", "tensor-split"].includes(key)))) return;
        let args;
        try { args = parseJSON(draft.extraArgsText ?? "[]", "args"); } catch { return; }
        if ([...args, ...(runtime.extraArgs || [])].some(arg => /^-(?:ngl|devd?|ts|mg|[tpd]p|otd?|-(?:backend|rpc|(?:n[-_])?gpu[-_]layers))(?:=|$)/.test(arg) ||
            arg.startsWith("--") && layout.test(arg.slice(2).split("=")[0].replaceAll("_", "-")))) return;
        const cards = [...uniqueDeviceRows(gpus, gpu => resourceUuid(gpu.uuid)).values()].filter(gpu => gpu?.vendor === "nvidia" &&
          gpu.uuid.startsWith("GPU-") && byId.get(gpu.uuid.toLowerCase()) === gpu && !gpu.integrated && !gpu.sharesSystemMemory &&
          !gpu.measurementStale && !gpu.identityCached && gpu.available !== false && Number.isFinite(gpu.utilization) && gpu.utilization >= 0 &&
          Number.isSafeInteger(gpu.memoryAvailableBytes) && Number.isSafeInteger(gpu.memoryTotalBytes) &&
          gpu.memoryAvailableBytes > 0 && gpu.memoryAvailableBytes <= gpu.memoryTotalBytes);
        if (cards.length < 2) return;
        const busy = new Set(reserved);
        for (const row of sample.occupancy.models) for (const allocation of row.gpuAllocations || []) busy.add(text(allocation.uuid).toLowerCase());
        const ranked = cards.filter(gpu => !busy.has(gpu.uuid.toLowerCase()) && gpu.utilization <= 10 && gpu.memoryAvailableBytes >= gpu.memoryTotalBytes * 0.1)
          .sort((a, b) => b.memoryAvailableBytes - a.memoryAvailableBytes || a.utilization - b.utilization || a.uuid.localeCompare(b.uuid));
        // Respect TP, main GPU and split checks without mixing known CUDA architectures or pooling VRAM.
        const groups = new Map();
        for (const gpu of ranked) {
          const group = groups.get(gpu.computeCapability) || [];
          group.push(gpu);
          groups.set(gpu.computeCapability, group);
          const deviceBinding = { type: "cuda", uuids: group.map(card => card.uuid) };
          if (!deviceAssignmentError({ ...draft, deviceBinding }, data, model, policy)) return group;
        }
      }
      const suggestion = suggestDevices(), suggestedIds = suggestion?.map(gpu => gpu.uuid);
      return h("fieldset", { className: "ninfer-fieldset li-gpu-binding", disabled, "data-device-assignment": true, "aria-label": t("本机 GPU") },
        h("div", { className: "li-gpu-line" }, h("strong", null, t("本机 GPU")),
          h("select", { className: "ninfer-input", "aria-label": t("本机 GPU 绑定方式"), "data-gpu-mode": true, value: manual ? "manual" : "auto",
            onChange: event => { if (event.target.value === "auto") setIds(null); else if (!unsupported && !manual) setIds([]); } },
            h("option", { value: "auto" }, t("自动 · 不额外限制")), h("option", { value: "manual", disabled: Boolean(unsupported) }, t("手动绑定"))),
          manual ? h(Button, { variant: "ghost", "data-gpu-clear": true, onClick: () => setIds(null) }, t("清除绑定")) : null,
          model && stable(model.deviceBinding ?? null) !== stable(draft.deviceBinding ?? null) ? h(Button, { variant: "ghost", "data-gpu-restore": true,
            onClick: () => onChange({ deviceBinding: copy(model.deviceBinding ?? null) }) }, t("恢复已保存的绑定")) : null,
          !manual && !unsupported && !masks.length ? h("span", { className: "ninfer-field-hint" }, t("沿用引擎参数和环境变量")) : null),
        suggestion ? h("div", { className: "li-gpu-line", key: suggestedIds.join(",") },
          h("span", { className: "ninfer-field-hint", title: suggestedIds.join(" → ") },
            t("低负载选卡建议（利用率 ≤10%）：{}。未核验模型能否装入显存。", suggestion.map(gpu => deviceName(gpu) + " · " + t("可用 {}", bytes(gpu.memoryAvailableBytes))).join(" → "))),
          h(Button, { "data-gpu-suggest": true, onClick: () => {
            const latest = controller.getSnapshot();
            if (controller.getTelemetry() !== sample || latest.data !== data || model && latest.drafts[model.id]?.value !== draft) return;
            if (suggestDevices()?.map(gpu => gpu.uuid).join() === suggestedIds.join()) setIds(suggestedIds);
          } }, t("仅将选卡建议应用到草稿"))) : null,
        unsupported && error !== unsupported ? h("span", { className: "ninfer-field-hint" }, unsupported) : null,
        masks.length ? h("div", { className: "li-gpu-line" }, t("已有可见性变量：{}", masks.join(", ")),
          !compactCopy && (importing || draft.envText != null) ? policy.masks.map(key => h(Button, { key, variant: "ghost", "data-gpu-unset": key,
            onClick: () => removeMask(key) }, t("移除 {}", key))) : null) : null,
        rpcPeers(draft).length ? h("span", { className: "ninfer-field-hint" }, t("仅限制本机协调器，不修改 RPC 工作节点。")) : null,
        manual ? h(React.Fragment, null,
          h("span", { className: "ninfer-field-hint" }, t("按勾选顺序编号为 CUDA0、CUDA1…，不改变已有参数。可见设备不等于实际使用的设备。")),
          draft.engineType === "tensorfold" && !policy.reason ? h("span", { className: "ninfer-field-hint" }, t("手动绑定时 TensorFold 使用 CUDA 启动。")) : null,
          h("div", { className: "li-gpu-grid" }, gpus.map((gpu, index) => {
            const usable = byId.get(text(gpu.uuid).toLowerCase()) === gpu;
            const position = usable ? order.indexOf(gpu.uuid.toLowerCase()) : -1, selected = position >= 0;
            return h("div", { className: "li-gpu-choice", key: usable ? gpu.uuid : "other-" + index, "data-checked": selected },
              h("label", { title: [gpu.uuid, gpu.pciBusId].filter(Boolean).join(" · ") },
                h("input", { type: "checkbox", checked: selected, disabled: !usable || !selected && (Boolean(policy.reason) || ids.length >= 256),
                  "data-gpu-uuid": usable ? gpu.uuid : undefined, onChange: event => {
                    if (event.target.checked && !selected && usable) setIds([...ids, gpu.uuid]);
                    else if (!event.target.checked && selected) setIds(ids.filter((_, i) => i !== position));
                  } }),
                h("span", null, h("strong", null, deviceName(gpu)), selected ? h("b", null, "CUDA" + position) : null,
                  h("small", null, usable ? gpuMemoryLabel(gpu, unified, sample?.stale) : t("不支持 CUDA 或缺少唯一 UUID")),
                  usable ? h("small", { className: "ninfer-mono" }, gpu.uuid) : null)),
              position > 0 ? h(Button, { variant: "ghost", "data-gpu-earlier": gpu.uuid, "aria-label": t("将 {} 前移一位", deviceName(gpu)), onClick: () => {
                const next = [...ids];
                [next[position - 1], next[position]] = [next[position], next[position - 1]];
                setIds(next);
              } }, t("前移")) : null);
          })),
          unified ? h("span", { className: "ninfer-field-hint" }, t("统一内存 · {}，不另计显存。", gpuMemoryLabel(hardware, false, sample?.stale))) : null,
          missing.map((id, i) => h("div", { className: "li-gpu-line ninfer-field-error", key: i }, t("未检测到 {}，不会自动替换。", id),
            h(Button, { variant: "ghost", "data-gpu-missing": id, onClick: () => setIds(ids.filter(item => item !== id)) }, t("移除设备")))),
          !compactCopy && !missing.length ? h(DeviceSplit, { draft, schema, ids, byId, onChange }) : null) : null,
        error ? h("span", { className: "ninfer-field-error", role: "status", "data-gpu-error": true }, error) : null,
        !compactCopy && isRunning(model) ? h("span", { className: "ninfer-field-hint", "data-gpu-observed": true }, Array.isArray(observed) && observed.length
          ? t("进程实测：{}", observed.map(row => {
            const gpu = byId.get(text(row.uuid).toLowerCase());
            return [gpu ? deviceName(gpu) : row.uuid, bytes(row.bytes)].join(" · ");
          }).join(" / ")) : t("进程实测：暂无逐卡数据")) : null,
        importing && !compactCopy ? h("details", { className: "li-structured-raw" }, h("summary", null, t("高级 · CUDA_VISIBLE_DEVICES")),
          h(PathField, { label: t("CUDA 设备（可选）"), name: "importDevice", hint: t("例如 0 或 0,1；写入 CUDA_VISIBLE_DEVICES。留空继承运行时。"), value: draft.device, onChange: device => onChange({ device }) })) : null);
    }

    function ImportParameter({field,draft,edit,modified,inheritProfile}) {
      const onOption=(key,value)=>{
        edit({options:editedOptions(draft.options,field,value)});
      };
      return h(Parameter,{field,draft,edit,onOption,modified,importing:true,inheritProfile});
    }
    function ModelImport({ controller, state, initialBackend, initialEntry, directEndpoint, savedDraft, close, openEngineSetup, importDraft, returnToRpc }) {
      const [draft, setDraft] = React.useState(() => importDraft?.current || savedDraft || makeModelImportDraft(state.data, initialBackend, initialEntry, directEndpoint ? "endpoint" : undefined));
      // Keep only the form draft, never a credential or a service discovery approval.
      React.useEffect(() => { if (importDraft) importDraft.current = resumableImport(draft); }, [draft, importDraft]);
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
      const bindingDraft = { ...draft, engineRuntimeId: runtimeId, launchProfile };
      const invalidRuntime = local && Boolean(runtimeId) && !runtimes.some((runtime) => runtime.id === runtimeId && bindingRuntimeReady(runtime));
      const registryRequired = requiresRegistryRuntime(backend);
      const runtimeRequired = registryRequired || (backend.runtimeSelectionRequired && !draft.enginePath?.trim());
      const configuredRuntime = !registryRequired && (draft.enginePath?.trim() ||
        (backend.hasConfiguredRuntime ?? engineReady(state.data, { engineType: backend.id })));
      const needsEngine = local && !endpointOnlyBackend(backend) && !configuredRuntime && !runtimes.some(bindingRuntimeReady);
      const prepareEngine = () => {
        controller.clearEndpointDiscovery();
        openEngineSetup(resumableImport(draft));
      };
      const selectEngine = (type, engineRuntimeId = "", modelPath = draft.modelPath) => edit({
        engineType: type, engineRuntimeId, modelPath, enginePath: "", remoteModelId: "",
        ...(type !== draft.engineType ? { options: {}, launchProfile: undefined } : {}),
        connectMode: endpointOnlyBackend(backendInfo(state.data, type)) ? "endpoint" : draft.connectMode,
      });
      const schema = useParameterMemo(()=>local ? schemaFor(modelSchema(state.data,null,draft.engineType,{...draft,engineRuntimeId:runtimeId}),draft.options) : [],
        [local,draft.engineType,runtimeId,draft.options,state.data?.schemas,state.data?.runtimes,state.data?.backends,uiLanguage,englishMessages]);
      const discovered = controller.endpointDiscoveryFor(draft);
      const dismiss = () => { controller.clearEndpointDiscovery(); edit({ apiKey: "" }); close(); if (returnToRpc) controller.navigate("deployments","plans"); };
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
          if (await controller.importModel(submitted,returnToRpc)) { edit({ apiKey: "" }); close(); }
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
              ["ninfer","llamacpp","avalon","tensorfold"].includes(draft.engineType) ? h(PathField,{label:t("草稿模型路径"),name:"importDraftPath",value:draft.draftPath || "",onChange:draftPath=>edit({draftPath})}) : null,
              (ggufBackend(draft.engineType)||draft.engineType==="basalt") ? h(PathField,{label:t("Engram 路径"),name:"importEngramPath",value:draft.engramPath || "",onChange:engramPath=>edit({engramPath})}) : null),
            needsEngine && !incompatible && state.data && openEngineSetup && backendVisible(state.data, backend.id) ? h("div", { className: "localinfer-discovery-row" },
              h("span", { className: "ninfer-field-hint" }, backend.name + t(" 暂无就绪运行时。安装时会保留已填写的模型配置。")),
              h(Button, { disabled: Boolean(state.busy), icon: "settings", "data-import-engine-setup": true, onClick: prepareEngine }, t("安装或编译引擎"))) : null,
            h(BindingReview, { controller, data: state.data, target, inspection, id: "localinfer-binding-import", engineType: draft.engineType,
              disabled: Boolean(state.busy), onSuggest: (type, id, path) => {
                const ready = backendRuntimes(state.data, type).some((runtime) => runtime.id === id && bindingRuntimeReady(runtime));
                selectEngine(type, ready ? id : "", path);
              }, onApply: (patch) => edit({ ...patch, launchProfile: "engine-default" }) }),
            h(DeviceAssignment, { data: state.data, controller, draft: bindingDraft, onChange: edit, importing: true, schema }),
            schema.length ? h("section", {className:"localinfer-import-options","aria-label":t("启动参数")},
              h("h4",null,t("启动参数")), h(ParameterGroups,{key:draft.engineType,importing:true,fields:schema,values:draft.options,saved:{},
                renderField:(field,modified)=>h(ImportParameter,{key:field.key,field,draft,modified,edit,inheritProfile:launchProfile==="cpu"})})) : null)
            : h("div", { className: "localinfer-endpoint-form" },
              h("div", { className: "ninfer-paths" }, h(PathField, { label: t("服务地址"), name: "importBaseUrl", autoFocus: directEndpoint, hint: t("例如 http://[::1]:8000/v1。"), value: draft.baseUrl, onChange: (baseUrl) => setDraft((previous) => ({ ...previous, baseUrl, remoteModelId: "",
                   apiKey: connectionOrigin(previous.baseUrl) === connectionOrigin(baseUrl) ? previous.apiKey : "" })) }), h("label", { className: "ninfer-field", htmlFor: "localinfer-import-api-key" }, h("span", { className: "ninfer-field-title" }, t("服务 API 密钥（可选）")), h("input", { id: "localinfer-import-api-key", className: "ninfer-input", type: "password", autoComplete: "new-password", value: draft.apiKey, onChange: (event) => edit({ apiKey: event.target.value, remoteModelId: "" }) }))),
              h("div", { className: "localinfer-discovery-row" }, h(Button, { disabled: !draft.baseUrl.trim() || Boolean(discovered?.pending), onClick: discover }, discovered?.pending ? t("正在发现…") : t("发现服务模型")), h("span", { className: "ninfer-muted" }, discovered?.result ? discovered.result.models.length + t(" 个模型 · 服务已响应") : t("读取服务的 /v1/models"))),
              discovered?.error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: discovered.error })) : null,
              discovered?.result ? h("label", { className: "ninfer-field", htmlFor: "localinfer-import-remote-model" }, h("span", { className: "ninfer-field-title" }, t("服务返回的模型 ID")), h("select", { id: "localinfer-import-remote-model", className: "ninfer-input", value: draft.remoteModelId, onChange: (event) => edit({ remoteModelId: event.target.value }) }, h("option", { value: "" }, t("请选择服务模型")), discovered.result.models.map((model) => h("option", { key: model.id, value: model.id }, model.name && model.name !== model.id ? model.name + " · " + model.id : model.id)))) : null,
              directEndpoint && draft.remoteModelId ? h(PathField, { label: t("模型显示名称（可选）"), name: "importName", hint: t("留空使用服务返回的模型名称。"), value: draft.name, onChange: (name) => edit({ name }) }) : null,
              h("p", { className: "ninfer-field-hint" }, t("登记时会再次验证所选模型。"))),
          h(ParameterDisclosure,{label:t("每通道上下文上限"),count:draft.laneContexts?.length},
            h(LaneContextsEditor, { lanes: draft.laneContexts, onChange: (laneContexts) => edit({ laneContexts }) })),
          error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: error })) : null,
          h("div", { className: "ninfer-global-settings-actions" }, h(Button, { variant: "ghost", onClick: dismiss }, t("取消")), h(Button, { type: "submit", variant: "primary", disabled: !state.data || Boolean(local && (inspection.pending || incompatible || invalidRuntime || runtimeRequired && !runtimeId || deviceAssignmentError(bindingDraft, state.data))) || (!local && (!discovered?.result || !draft.remoteModelId)), "data-model-import-submit": true }, state.busy?.type === "model:import" ? t("导入中…") : local ? t("登记模型配置") : t("验证并导入服务模型")))));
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
      if (Array.isArray(hardware.gpus)) for (const [index, gpu] of hardware.gpus.entries()) {
        if (gpu.sharesSystemMemory === true || unified && gpu.sharesSystemMemory !== false) continue;
        pools.push({ id: "gpu-" + index, name: gpu.name || "GPU " + index, kind: "gpu", totalBytes: gpu.memoryTotalBytes, usedBytes: gpu.memoryUsedBytes, availableBytes: gpu.memoryFreeBytes ?? gpu.memoryAvailableBytes ?? (Number.isFinite(gpu.memoryTotalBytes) && Number.isFinite(gpu.memoryUsedBytes) ? Math.max(0, gpu.memoryTotalBytes - gpu.memoryUsedBytes) : null), source: t("GPU 硬件快照") });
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
    // The header and hardware page share display preferences, not SSH consent.
    // A physicalNodeId can contain a host or URL. Persist registration IDs and
    // validated device identifiers only, never model records or probe objects.
    const useResourceMemo = React.useMemo || (compute => compute());
    const resourcePreferenceKey = "dsh-localinfer:resource-overview:v1";
    const resourcePreferenceListeners = new Set();
    const resourceHostId = id => typeof id === "string" && /^[a-z0-9][a-z0-9_.-]{0,95}$/.test(id);
    const resourceUuid = id => typeof id === "string" && id.length <= 68 && /^GPU-[a-f0-9]+(?:-[a-f0-9]+)*$/i.test(id)
      ? "GPU-" + id.slice(4).toLowerCase() : null;
    const resourcePci = id => typeof id === "string" && /^(?:[a-f0-9]{4}|[a-f0-9]{8}):[a-f0-9]{2}:[01][a-f0-9]\.[0-7]$/i.test(id)
      ? id.toLowerCase().replace(/^0000(?=[a-f0-9]{4}:)/, "") : null;
    let resourcePreferences;
    function resourceDisplaySettings(value) {
      const ids = value?.hostIds;
      const pins = Array.isArray(value?.gpuPins) ? value.gpuPins.slice(-64).filter(entry => Array.isArray(entry) && resourceHostId(entry[0]) &&
        Array.isArray(entry[1]) && entry[1].length <= 64 && entry[1].every(id => resourceUuid(id) || resourcePci(id)))
        .map(([host, keys]) => [host, stringIds(keys.map(id => resourceUuid(id) || resourcePci(id)))]) : [];
      return {
        mode: ["full", "compact", "collapsed"].includes(value?.mode) ? value.mode : "full",
        hostIds: Array.isArray(ids) && ids.length <= 2 && ids.every(resourceHostId) ? stringIds(ids) : null,
        ...(["host", "gpu"].includes(value?.groupBy) ? { groupBy: value.groupBy } : {}),
        ...(pins.length ? { gpuPins: pins } : {}),
      };
    }
    function readResourcePreferences() {
      if (!resourcePreferences) {
        let saved;
        try { saved = JSON.parse(globalThis.localStorage?.getItem(resourcePreferenceKey) || "null"); } catch { /* private browsing */ }
        resourcePreferences = resourceDisplaySettings(saved);
      }
      return resourcePreferences;
    }
    function subscribeResourcePreferences(listener) {
      resourcePreferenceListeners.add(listener);
      return () => resourcePreferenceListeners.delete(listener);
    }
    function setResourcePreferences(change) {
      resourcePreferences = resourceDisplaySettings({ ...readResourcePreferences(), ...change });
      try { globalThis.localStorage?.setItem(resourcePreferenceKey, JSON.stringify(resourcePreferences)); } catch { /* still works in memory */ }
      for (const listener of resourcePreferenceListeners) listener();
    }

    function resourceHosts(data, physicalIds, deployments, aliases) {
      const nodes = data?.nodes || [];
      const local = nodes.find(node => node.id === "local") || { id: "local", kind: "local" };
      const registered = new Map(nodes.map(node => [node.id, node]));
      const groups = new Map(), byId = new Map(), byRPC = new Map();
      // Prefer the local registration, then SSH, over an endpoint's hardware
      // report. An API registration alone is not evidence of another machine.
      const candidates = [local, ...nodes.filter(node => node.kind === "ssh"),
        ...nodes.filter(node => node.kind === "endpoint" && node.hardware?.physicalNodeId)];
      for (const node of candidates) {
        const primary = registered.get(aliases.get(node.id) || node.resource?.aliasOf) || node;
        const key = physicalIds.get(primary.id) || primary.hardware?.physicalNodeId || primary.resource?.physicalNodeId || primary.id;
        let host = groups.get(key);
        if (!host) {
          host = { node: primary, local: primary === local, members: [], running: new Map(), configured: new Map() };
          groups.set(key, host);
        }
        host.members.push(node);
        byId.set(node.id, host);
        if (node.rpcEndpoint) {
          const rpc = node.rpcEndpoint;
          byRPC.set(rpc, byRPC.has(rpc) && byRPC.get(rpc) !== host ? null : host);
        }
      }
      const placement = new Map((deployments || []).map(row => [row.id, row.nodeIds]));
      for (const model of data?.models || []) {
        // A saved binding belongs to the configured launch host, not every RPC
        // worker, and does not imply the loaded process occupies those cards.
        const planHost = byId.get(model.nodeId || "local");
        if (planHost && !model.external && !endpointModel(model) && !deploymentKey(model) && model.deviceBinding?.type === "cuda") {
          for (const uuid of stringIds(stringIds(model.deviceBinding.uuids).map(resourceUuid))) {
            if (!planHost.configured.has(uuid)) planHost.configured.set(uuid, []);
            planHost.configured.get(uuid).push(model);
          }
        }
        if (!isRunning(model)) continue;
        const actual = model.loadedModel || model, deployment = deploymentKey(actual) || deploymentKey(model);
        let ids = stringIds(actual.nodeIds ?? model.nodeIds);
        if (!ids.length && deployment) ids = stringIds(placement.get(deployment));
        if (!ids.length) {
          // Plain connections default to nodeId=local even for distant APIs.
          if (deployment) for (const host of groups.values()) host.unmapped = true;
          if (deployment || model.external || endpointModel(actual) || endpointModel(model)) continue;
          ids = [actual.nodeId || model.nodeId || "local", ...rpcPeers(actual)];
        }
        for (const id of ids) (byId.get(id) || byRPC.get(id))?.running.set(deployment ? "deployment:" + deployment : "model:" + model.id, model);
      }
      return [...groups.values()];
    }
    function useResourceHosts(controller, state) {
      const sample = React.useSyncExternalStore(controller.subscribeTelemetry, controller.getTelemetry, controller.getTelemetry);
      const prefs = React.useSyncExternalStore(subscribeResourcePreferences, readResourcePreferences, readResourcePreferences);
      const data = state.data, peerIds = sample?.peerIds || [];
      const peerKeys = useResourceMemo(() => new Map((data?.nodes || []).map(node => [node.id, node.resource?.telemetryId])), [data?.nodes]);
      const peers = new Map((sample?.peers || []).filter(peer => peerIds.includes(peer.nodeId) && peer.telemetryId === peerKeys.get(peer.nodeId))
        .map(peer => [peer.nodeId, peer]));
      const identities = new Map([["local", sample?.hardware?.physicalNodeId || data?.hardware?.physicalNodeId],
        ...[...peers.values()].map(peer => [peer.nodeId, peer.physicalNodeId])]);
      const aliases = new Map((sample?.aliases || []).filter(row=>peerKeys.get(row.nodeId)===row.telemetryId).map(row=>[row.nodeId,row.aliasOf]));
      const placements = state.view?.tab==="deployments" && !state.deploymentsError && !state.deployments?.stale && state.deployments?.models?.length
        ? state.deployments.models : data?.deploymentPlacements ?? (state.deploymentsError || state.deployments?.stale ? null : state.deployments?.models);
      // This key covers at most four opted-in peers. Never rescan the model
      // library on every telemetry tick or subscribe the Studio itself to it.
      const hosts = useResourceMemo(() => resourceHosts(data, identities, placements, aliases),
        [data?.nodes, data?.models, placements, JSON.stringify([...identities]), JSON.stringify([...aliases])]);
      const visible = prefs.hostIds === null ? hosts.filter(host => host.local || host.node.enabled !== false).slice(0, 2)
        : hosts.filter(host => host.local || host.members.some(node => prefs.hostIds.includes(node.id)));
      return { sample, peers, peerIds, prefs, hosts, visible };
    }
    function observedMemory(pool) {
      const total = deploymentNumber(pool.totalBytes) || null;
      const available = deploymentNumber(pool.availableBytes), used = deploymentNumber(pool.usedBytes);
      if (total && (available > total || used > total)) return { total, available: null, used: null, percent: null };
      const occupied = total && available !== null ? total - available : used;
      return { total, used: occupied, available: available ?? (total && used !== null ? total - used : null),
        percent: total && occupied !== null ? 100 * occupied / total : null };
    }
    const resourceBytes = value => value == null ? "—" : bytes(value);
    const resourcePercent = value => Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value) + "%" : "—";
    function sampledInstances(host, occupancy) {
      const matches = new Map();
      if (!Array.isArray(occupancy?.models)) return matches;
      for (const row of occupancy.models) {
        if (typeof row?.id !== "string" || row.external || row.processOwned === false) continue;
        const model = host.running.get("model:" + row.id);
        if (!model || model.external || endpointModel(model) || model.pid && row.pid !== model.pid) continue;
        // Duplicate instance IDs cannot safely identify a process.
        matches.set(model.id, matches.has(model.id) ? null : row);
      }
      return matches;
    }
    function uniqueDeviceRows(rows, identity) {
      const result = new Map();
      for (const row of rows) {
        const id = identity(row);
        if (id) result.set(id, result.has(id) ? null : row);
      }
      return result;
    }
    function gpuReadings(host, gpus, occupancy, unified, measured, selection) {
      const pools = unified ? [] : (occupancy?.pools || []).filter(pool => pool.kind === "gpu" && pool.sharesSystemMemory !== true);
      // Older snapshots can contain just the GPU pools. Do not pair two lists
      // by position, vendor or model name, even if their lengths agree.
      const rows = gpus.length ? gpus : pools;
      const byUuid = uniqueDeviceRows(rows, row => resourceUuid(row.uuid));
      const byPci = uniqueDeviceRows(rows, row => resourcePci(row.pciBusId));
      const memoryPools = uniqueDeviceRows(pools, row => resourceUuid(row.uuid));
      const devices = rows.map((gpu, position) => {
        const uuid = resourceUuid(gpu.uuid), pci = resourcePci(gpu.pciBusId);
        const key = byUuid.get(uuid) ? uuid : byPci.get(pci) ? pci : null;
        const index = Number.isSafeInteger(gpu.index) && gpu.index >= 0 ? gpu.index : null;
        const label = index === null ? t("GPU · 第 {} 项", position + 1) : "GPU " + index;
        const shared = unified || gpu.sharesSystemMemory === true || gpu.integrated === true;
        const pool = rows === pools ? gpu : memoryPools.get(key);
        const stale = gpu.measurementStale === true, live = stale ? null : gpu;
        const usedBytes = stale ? null : gpu.memoryUsedBytes ?? pool?.usedBytes;
        const memory = shared ? null : observedMemory({ totalBytes: gpu.memoryTotalBytes ?? pool?.totalBytes,
          usedBytes, availableBytes: stale ? null : gpu.memoryAvailableBytes ?? gpu.memoryFreeBytes ?? pool?.availableBytes });
        // Driver-reserved memory can make total - free differ from reported use.
        if (memory && deploymentNumber(usedBytes) !== null && (!memory.total || usedBytes <= memory.total)) memory.used = usedBytes;
        const utilization = resourcePercent(live?.utilization);
        const temperature = deploymentNumber(live?.temperature) !== null && live.temperature <= 200 ? Math.round(live.temperature) + "°C" : "—";
        const power = deploymentNumber(live?.powerWatts) !== null ? Number(live.powerWatts.toFixed(1)) + " W" : "—";
        return { key, label, position, name: typeof gpu === "string" ? gpu : gpu.name || gpu.model, uuid, pci, stale, memory, utilization, temperature, power,
          pinned: !selection || selection.includes(key), allocations: [], plans: host.configured.get(key) || [] };
      });
      const identified = new Map(devices.filter(device => device.key).map(device => [device.key, device]));
      for (const [id, row] of measured) {
        if (!Array.isArray(row?.gpuAllocations)) continue;
        for (const [uuid, allocation] of uniqueDeviceRows(row.gpuAllocations, item => resourceUuid(item?.uuid))) {
          const device = identified.get(uuid);
          if (!device || device.stale || !allocation) continue;
          device.allocations.push({ model: host.running.get("model:" + id), pid: row.pid, bytes: deploymentNumber(allocation.bytes) });
        }
      }
      return devices;
    }
    function hostReading(host, context, state) {
      const { node, local } = host, { sample, peers, peerIds } = context;
      const peerId = !local && host.members.find(member => peerIds.includes(member.id))?.id;
      const peer = peers.get(peerId), live = local ? sample?.hardware : peer?.hardware;
      const cached = local ? state.data?.hardware || node.hardware || state.data?.hardwareProfile : node.hardware;
      const hardware = live || cached || {};
      const occupancy = local ? sample?.occupancy || (!live && state.data?.occupancy) : peer?.occupancy;
      const pool = occupancy?.pools?.find(row => row.kind === "unified" || row.kind === "system");
      const memory = observedMemory(pool || {
        totalBytes: hardware.memoryTotalBytes ?? hardware.systemTotalBytes ?? hardware.memory?.physicalTotalBytes ?? cached?.memoryTotalBytes,
        availableBytes: hardware.memoryAvailableBytes ?? hardware.systemAvailableBytes ?? hardware.memory?.availableBytes,
        usedBytes: hardware.memoryUsedBytes ?? hardware.systemUsedBytes ?? hardware.memory?.usedBytes,
      });
      const kind = hardware.memoryKind || hardware.memory?.kind || cached?.memoryKind;
      const unified = pool?.kind === "unified" || kind === "unified" || hardware.unifiedMemory === true;
      const memoryLabel = unified ? t("统一内存") : t("系统内存");
      const at = hardware.sampledAt || hardware.observedAt || occupancy?.sampledAt;
      const time = Date.parse(at), age = Date.now() - time;
      const stale = sample?.stale || peer?.stale || age > (local ? 10000 : 45000) || age < -60000;
      const disabled = node.enabled === false || node.health?.status === "disabled";
      const offline = peer?.offline || !live && node.health?.status === "offline";
      const pending = !stale && (peer?.sampling && !peer?.hardware || peerId && !peer || local && !state.data && state.loading);
      const status = disabled ? t("已停用") : pending ? t("采样中…") : offline ? t("离线") : peer?.error ? t("采样失败")
        : !live && !cached && !pool ? t("未核验") : stale ? t("旧快照") : !live || !Number.isFinite(time) ? t("快照") : "";
      const clock = Number.isFinite(time) ? new Date(time).toTimeString().slice(0, 8) : "";
      const freshness = [status, clock].filter(Boolean).join(" · ");
      const gpus = Array.isArray(hardware.gpus) ? hardware.gpus.filter(Boolean) : [];
      const first = gpus.length === 1 && !gpus[0].measurementStale ? gpus[0] : null;
      const gpu = resourcePercent(owns(hardware, "gpuUtilization") ? hardware.gpuUtilization : first?.utilization);
      const cpu = resourcePercent(hardware.cpuUtilization);
      const temp = owns(hardware, "temperature") ? hardware.temperature : first?.temperature;
      const temperature = deploymentNumber(temp) !== null ? Math.round(temp) + "°C" : "—";
      const running = Array.isArray(state.data?.models) && !state.liveError && !host.unmapped ? host.running.size : "—";
      const name = local ? t(node.name || "本机") : node.name || node.id;
      const selection = context.prefs.gpuPins?.find(([id]) => id === node.id)?.[1];
      const measured = state.liveError ? new Map() : sampledInstances(host, occupancy);
      const devices = gpuReadings(host, gpus, occupancy, unified, measured, selection);
      return { name, memory, memoryLabel, unified, pool, hardware, devices, selection, measured, gpu, cpu, temperature, running,
        at, status, freshness, warning: Boolean(offline || stale || peer?.error), percent: resourcePercent(memory.percent) };
    }
    const resourceInstance = model => model.name && model.name !== model.id ? model.name + " · " + model.id : model.id;
    function ResourceGpu({ device, reading, compact, hostId }) {
      const { label, memory, utilization, temperature, power, allocations } = device;
      const capacity = memory ? resourceBytes(memory.used) + " / " + resourceBytes(memory.total) : t("共享内存");
      const load = allocations.map(row => resourceInstance(row.model) + " · " + bytes(row.bytes)).join(" / ");
      const status = device.stale ? t("旧快照") : reading.status;
      const summary = [reading.name, label, device.name, status, t("GPU 利用率") + " " + utilization,
        memory ? t("显存（已用 / 总量）") + " " + capacity : capacity, t("温度") + " " + temperature,
        t("功耗") + " " + power, load ? t("实测分配") + " · " + load : t("无逐卡归属数据")].filter(Boolean).join(" · ");
      return h("div", { className: "li-resource-gpu", role: "group", "aria-label": summary, title: summary,
        "data-resource-gpu": device.key || label, "data-gpu-host": hostId },
        h("div", { className: "li-gpu-line" }, h("strong", null, label),
          h("span", { className: "li-gpu-ellipsis" }, [reading.name, !compact && device.name].filter(Boolean).join(" · ")),
          status ? h("span", { className: "li-resource-freshness", "data-warning": device.stale || reading.warning }, status) : null,
          h("strong", { className: "li-gpu-load" }, utilization)),
        !compact && utilization !== "—" ? h("div", { className: "li-gpu-track", "aria-hidden": true },
          h("span", { style: { width: utilization } })) : null,
        h("div", { className: "li-gpu-line" }, h("strong", { className: "li-gpu-ellipsis" }, capacity),
          !compact && temperature !== "—" ? h("span", null, temperature) : null,
          !compact && power !== "—" ? h("span", null, power) : null),
        compact ? null : h("div", { className: "li-gpu-ellipsis" }, load ? t("实测分配") + " · " + load : t("无逐卡归属数据")));
    }
    function GlobalResourceHost({ host, reading, compact }) {
      const { name, memory, memoryLabel, pool, gpu, cpu, temperature, running, percent, freshness, warning } = reading;
      const used = resourceBytes(memory.used), available = resourceBytes(memory.available), total = resourceBytes(memory.total);
      const label = t("{} · {} · 已用 {} · 可用 {} · 总量 {}", memoryLabel, percent, used, available, total);
      const metric = (key, value, props) => h("span", props, h("span", { className: "li-resource-label" }, key), " ", h("strong", null, value));
      const summary = [name, label, "GPU " + gpu, "CPU " + cpu, t("温度") + " " + temperature, t("运行中") + " " + running, freshness].join(" · ");
      return h("div", { className: "li-resource-host", "data-resource-host": host.node.id, "data-physical-pool": pool?.id || "system",
        role: "group", "aria-label": compact ? summary : name, title: summary },
        compact ? null : h(MemoryRing, { kind: "observed", label, value: percent,
          segments: memory.percent === null ? [] : [{ color: "weights", width: memory.percent }] }),
        h("div", { className: "li-resource-readout" },
          h("div", { className: "li-resource-identity" }, h("strong", { title: name }, name),
            !compact ? h("span", { className: "li-resource-capacity" }, memoryLabel, " · ", total) : null,
            h("span", { className: "li-resource-freshness", "data-warning": warning }, compact ? reading.status : freshness)),
          h("div", { className: "li-resource-memory" }, compact ? metric(t("内存"), percent) : metric(t("已用"), used),
            metric(t("可用"), available, { className: "li-resource-free" })),
          h("div", { className: "li-resource-load" }, metric("GPU", gpu), metric("CPU", cpu, { className: "li-resource-cpu" }),
            metric(t("温度"), temperature, { className: "li-resource-temp" }),
            metric(t("运行中"), running, { "data-resource-running": running }))));
    }
    function GlobalResources({ controller, state, compact, openHardware, disabled }) {
      const context = useResourceHosts(controller, state);
      const { prefs, visible, hosts } = context;
      const [expandedHere, setExpandedHere] = React.useState(false);
      React.useEffect(() => { if (!compact) setExpandedHere(false); }, [compact]);
      React.useEffect(() => () => {
        if (controller.getTelemetry()?.peerIds?.length) controller.setTelemetryPeers?.([]);
      }, [controller]);
      const automatic = compact && prefs.mode === "full" && !expandedHere;
      const mode = automatic ? "compact" : prefs.mode;
      const changeMode = event => {
        const mode = event.target.value;
        setExpandedHere(Boolean(compact && mode === "full"));
        setResourcePreferences({ mode });
      };
      const count = t("{} 台主机", hosts.length);
      const details = t("硬件详情与常显设置");
      const locked = Boolean(disabled || !openHardware);
      const rows = mode === "collapsed" ? [] : visible.map(host => ({ host, reading: hostReading(host, context, state) }));
      const hasGpus = rows.some(({ reading }) => reading.devices.length);
      const byGpu = prefs.groupBy ? prefs.groupBy === "gpu" : rows.some(({ reading }) =>
        reading.devices.length > 1 || reading.devices.some(device => device.memory));
      const cards = rows.flatMap(({ host, reading }) => [
        h(GlobalResourceHost, { key: host.node.id, host, reading, compact: mode === "compact" }),
        ...(byGpu ? reading.devices.filter(device => device.pinned).map(device => h(ResourceGpu, {
          key: host.node.id + ":" + (device.key || device.position), device, reading, hostId: host.node.id, compact: mode === "compact" })) : []),
      ]);
      return h("section", { className: "li-global-resources", "aria-label": t("资源概览"), "data-mode": mode, "data-gpu-view": cards.length > rows.length },
        mode === "collapsed" ? h("span", { className: "li-resource-collapsed" }, t("资源概览"), " · ", count)
          : h("div", { className: "li-resource-hosts", tabIndex: cards.length > 1 ? 0 : undefined, role: "group",
            "aria-label": cards.length > rows.length ? t("常显主机与 GPU") : t("常显主机") }, cards),
        h("div", { className: "li-resource-tools" },
          h("span", { className: "li-resource-count" }, count),
          hasGpus ? h("select", { className: "ninfer-input", "data-resource-group": true, "aria-label": t("资源栏分组"),
            value: byGpu ? "gpu" : "host", onChange: event => setResourcePreferences({ groupBy: event.target.value }) },
            h("option", { value: "gpu" }, t("按 GPU"), byGpu && mode === "full" ? " · " + (cards.length - rows.length) : null),
            h("option", { value: "host" }, t("按主机"))) : null,
          h("select", { className: "ninfer-input", "data-resource-mode": true, "aria-label": t("资源栏显示模式"),
            value: automatic ? "auto" : mode, onChange: changeMode },
            automatic ? h("option", { value: "auto", disabled: true }, t("自动紧凑")) : null,
            h("option", { value: "full" }, t("展开")), h("option", { value: "compact" }, t("紧凑")), h("option", { value: "collapsed" }, t("收起"))),
          h(Button, { variant: "ghost", icon: "chip", "data-open-hardware": true, "aria-label": details, disabled: locked,
            title: locked ? t("暂时无法切换页面。") : details, onClick: () => !locked && openHardware() },
            h("span", null, t("硬件详情"), hosts.length > visible.length ? " +" + (hosts.length - visible.length) : null))));
    }

    function ResourceAttribution({ host, reading }) {
      const [open, setOpen] = React.useState(false);
      return h("details", { className: "localinfer-loaded-resources", "data-process-attribution": host.node.id,
        onToggle: event => setOpen(event.currentTarget.open) },
        h("summary", null, t("进程观测与模型归属"), " · ", reading.running),
        open ? h(React.Fragment, null,
          host.running.size ? h("div", { className: "localinfer-table-scroll", tabIndex: 0 }, h("table", null,
            h("thead", null, h("tr", null, [t("模型 / 后端"), t("进程 RSS"), t("GPU 分配"), t("采样来源")].map(title => h("th", { key: title, scope: "col" }, title)))),
            h("tbody", null, [...host.running.values()].map(model => {
              const match = reading.measured.get(model.id);
              return h("tr", { key: model.id }, h("td", null, resourceInstance(model),
                h("small", null, model.backendName || backendId(model), match?.pid ? " · PID " + match.pid : "")),
              h("td", null, bytes(match?.rssBytes)), h("td", null, bytes(match?.gpuAllocationBytes)),
              h("td", null, match?.source === "process-rss-and-driver-view" ? t("进程与驱动") : match?.source || t("未提供进程采样")));
            })))) : h("p", { className: "ninfer-muted" }, t("当前没有已加载模型的进程观测。")),
          h("p", { className: "ninfer-field-hint" }, t("RSS 和 GPU 分配是观测视图，可能重叠；每个模型的物理用量无法据此直接归属。未知值保持未知。"))) : null);
    }
    function HardwareDevices({ host, reading }) {
      const { devices, selection, name } = reading;
      if (!devices.length && !host.configured.size && !selection) return null;
      const hostId = host.node.id;
      const stable = devices.map(device => device.key).filter(Boolean);
      const setPins = keys => {
        const pins = new Map(readResourcePreferences().gpuPins);
        if (keys) pins.set(hostId, keys); else pins.delete(hostId);
        setResourcePreferences({ gpuPins: [...pins] });
      };
      const toggle = (device, enabled) => {
        if (!device.key || !resourceHostId(hostId)) return;
        const keys = new Set(selection || stable);
        if (enabled) keys.add(device.key); else keys.delete(device.key);
        setPins([...keys]);
      };
      const unresolved = [...host.configured].filter(([uuid]) => !devices.some(device => device.key === uuid));
      return h("section", { className: "li-hardware-devices", "data-hardware-devices": hostId, "aria-label": t("GPU 设备与分配") },
        h("div", { className: "li-hardware-heading" }, h("strong", null, t("GPU 设备与分配")),
          devices.length ? h("span", null, t("常显 {} / {}", devices.filter(device => device.pinned).length, devices.length)) : null,
          selection ? h("div", { className: "li-hardware-controls" }, h(Button, { variant: "ghost", "data-gpu-reset": hostId,
            onClick: () => setPins(null), "aria-label": t("恢复常显 {} 的全部 GPU", name) }, t("显示全部 GPU"))) : null),
        devices.length ? h("p", { className: "ninfer-field-hint" }, t("常显仅影响资源栏的「按 GPU」视图，需要先常显该主机。已保存的绑定不代表实际占用。")) : null,
        h("div", { className: "li-device-grid" }, devices.map((device, index) => {
          const { key, label, memory, allocations, plans, pci, uuid, stale } = device;
          const identity = [label, device.name].filter(Boolean).join(" · ");
          const canPin = Boolean(key && resourceHostId(hostId));
          return h("div", { className: "li-device-card", key: key || index, "data-hardware-gpu": key || label, ...(memory ? { "data-vram-pool": index } : {}) },
            h("div", { className: "li-hardware-heading" }, h("strong", null, identity),
              stale ? h("span", { className: "li-resource-freshness", "data-warning": true }, t("旧快照")) : null,
              h("div", { className: "li-hardware-controls" }, h("label", { title: canPin ? null : t("缺少唯一的 UUID 或 PCI 地址，无法单独常显。") },
                h("input", { type: "checkbox", "data-gpu-pin": key || label, "aria-label": t("在资源栏常显 {}", name + " · " + identity),
                  checked: device.pinned, disabled: !canPin, onChange: event => toggle(device, event.target.checked) }), t("常显")))),
            uuid || pci ? h("div", { className: "li-device-id" }, [uuid, pci && "PCI " + pci].filter(Boolean).join(" · ")) : null,
            h("div", { className: "li-device-sensors" }, h("span", null, t("GPU 利用率"), " ", h("strong", null, device.utilization)),
              h("span", null, t("温度"), " ", h("strong", null, device.temperature)),
              h("span", null, t("功耗"), " ", h("strong", null, device.power))),
            memory ? h("div", { className: "li-hardware-vram" },
              t("显存 · 已用 {} · 可用 {} · 总量 {}", resourceBytes(memory.used), resourceBytes(memory.available), resourceBytes(memory.total)))
              : h("div", null, t("共享内存")),
            h("div", { className: "li-device-assignments", "data-gpu-allocations": true }, h("span", null, t("实测分配")),
              h("div", null, allocations.length ? allocations.map(row => h("div", { key: row.model.id }, resourceInstance(row.model),
                row.pid ? " · PID " + row.pid : null, " · ", h("strong", null, bytes(row.bytes)))) : t("无逐卡归属数据"))),
            h("div", { className: "li-device-assignments", "data-gpu-plans": true }, h("span", null, t("配置绑定")),
              h("div", null, plans.length ? plans.map(model => h("div", { key: model.id }, resourceInstance(model))) : t("未指定"))));
        })),
        unresolved.length ? h("div", { className: "li-device-unverified", "data-unverified-plans": hostId },
          h("strong", null, t("未核验的 GPU 绑定")), unresolved.map(([uuid, models]) => h("div", { key: uuid }, uuid, " · ", models.map(resourceInstance).join(" / ")))) : null);
    }
    function HardwareHost({ host, context, controller, state, showError }) {
      const { node, local } = host, { peerIds, visible } = context;
      const reading = hostReading(host, context, state);
      const { name, memory, memoryLabel, hardware, unified, gpu, cpu, temperature, running } = reading;
      const report = local ? state.sourceHardware || state.data?.hardwareProfile || state.data?.hardware || node.hardware : node.hardware || (reading.at ? hardware : null);
      const profile = useResourceMemo(() => report ? h(Hardware, { report: local || report.name ? report : { ...report, name } }) : null,
        [report, local, name, uiLanguage]);
      const pinned = visible.includes(host);
      const pin = event => {
        const hostIds = visible.filter(item => !item.local && item !== host).map(item => item.node.id);
        if (event.target.checked && hostIds.length < 2) hostIds.push(node.id);
        setResourcePreferences({ hostIds });
      };
      const active = host.members.filter(member => peerIds.includes(member.id));
      const eligible = !local && node.kind === "ssh" && node.enabled !== false && !node.resource?.aliasOf && /^[a-f0-9]{24}$/i.test(node.resource?.telemetryId || "");
      const samplers = active.length ? active : eligible ? [node] : [];
      const samplePeer = (id, checked) => {
        const next = checked ? [...peerIds, id] : peerIds.filter(peer => peer !== id);
        const displayed = host.members.map(member=>({id:member.id,telemetryId:member.resource?.telemetryId}));
        showError(controller.setTelemetryPeers(next, displayed) ? "" : t("节点已变化，请核对后重试。"));
      };
      const metrics = [[memoryLabel, resourceBytes(memory.total)], [t("已用"), resourceBytes(memory.used)], [t("可用"), resourceBytes(memory.available)],
        [t("GPU 利用率"), gpu], [t("CPU 利用率"), cpu], [t("GPU 温度"), temperature], [t("运行中"), running]];
      return h("article", { className: "li-hardware-host", "data-hardware-host": node.id },
        h("div", { className: "li-hardware-heading" }, h("h3", null, name),
          h("span", { className: "li-resource-freshness", "data-warning": reading.warning },
            [reading.status, reading.at && deploymentDate(reading.at)].filter(Boolean).join(" · ")),
          h("div", { className: "li-hardware-controls" },
            !local ? h("label", null, h("input", { type: "checkbox", "data-resource-pin": node.id, "aria-label": t("在资源栏常显 {}", name),
              checked: pinned, disabled: !pinned && visible.length >= 3, onChange: pin }), t("常显")) : null,
            state.data?.studioLive?.features?.peerTelemetry && controller.setTelemetryPeers ? samplers.map(member => {
              const enabled = peerIds.includes(member.id);
              return h("label", { key: member.id }, h("input", { type: "checkbox", role: "switch", "aria-checked": enabled, checked: enabled,
                "data-telemetry-peer": member.id, "aria-label": t("通过 SSH 自动采样 {}", member.name || member.id), disabled: !enabled && peerIds.length >= 4,
                onChange: event => samplePeer(member.id, event.target.checked) }), t("SSH 自动采样"));
            }) : null)),
        h("dl", { className: "li-hardware-metrics" }, metrics.map(([label, value]) => h("div", { key: label }, h("dt", null, label), h("dd", null, value)))),
        h(HardwareDevices, { host, reading }),
        unified ? h("p", { className: "ninfer-field-hint" }, t("系统和 GPU 共用此物理容量。进程 RSS 与 GPU 分配可能重叠。")) : null,
        hardware.gpuSampledAt ? h("p", { className: "ninfer-field-hint" }, t("GPU 采样于 {}", deploymentDate(hardware.gpuSampledAt))) : null,
        profile || (!local ? h("p", { className: "ninfer-field-hint" }, t("尚无硬件快照，可在「管理节点」中探测。")) : null),
        h(ResourceAttribution, { host, reading }));
    }
    function HardwareResources({ controller, state, openNodes, disabled }) {
      const context = useResourceHosts(controller, state);
      const locked = Boolean(disabled || !openNodes);
      const [error, showError] = React.useState(""), [refreshing, setRefreshing] = React.useState(false);
      // Keep unobserved remote hardware and its disclosures out of local ticks.
      const idleHosts = useResourceMemo(() => context.hosts.map(host => host.local || host.members.some(node => context.peerIds.includes(node.id))
        ? null : h(HardwareHost, { key: host.node.id, host, context, controller, state, showError })),
        [context.hosts, context.prefs, context.peerIds.join(","), controller, state, uiLanguage]);
      const refresh = async () => {
        setRefreshing(true); showError("");
        try { if (await controller.refreshTelemetry() === false) showError(t("采样失败")); }
        catch { showError(t("采样失败")); }
        finally { setRefreshing(false); }
      };
      return h("section", { className: "li-hardware-resources", "data-hardware-resources": true, "aria-label": t("硬件资源") },
        h("div", { className: "li-hardware-heading" }, h("h2", null, t("硬件资源")), t("{} 台主机", context.hosts.length),
          h("div", { className: "li-hardware-controls" },
            controller.refreshTelemetry && state.data?.studioLive ? h(Button, { variant: "ghost", icon: "refresh", disabled: refreshing, onClick: refresh }, refreshing ? t("刷新中…") : t("刷新采样")) : null,
            h(Button, { icon: "settings", "data-open-nodes": true, disabled: locked, title: locked ? t("暂时无法切换页面。") : undefined,
              onClick: () => !locked && openNodes() }, t("管理节点")))),
        h("p", { className: "ninfer-field-hint" }, t("只统计能对应到主机的运行中模型。共享同一主机的节点只计一次，未映射的 API 连接不计入。")),
        context.hosts.length > 1 ? h("p", { className: "ninfer-field-hint" }, t("资源栏始终显示本机，还可常显两台主机。常显不会发起远程连接。")) : null,
        state.data?.studioLive?.features?.peerTelemetry && context.hosts.length > 1 ? h("p", { className: "ninfer-field-hint" },
          t("开启自动采样后，LocalInfer 可见时会定期通过 SSH 读取硬件指标，最多 4 台。关闭面板后需重新开启。")) : null,
        error ? h("p", { className: "ninfer-inline-error", role: "alert" }, error) : null,
        context.hosts.map((host, index) => idleHosts[index] || h(HardwareHost, { key: host.node.id, host, context, controller, state, showError })));
    }
    function ResourceOverview({ state, controller, children }) {
      const current = React.useSyncExternalStore(controller.subscribeTelemetry, controller.getTelemetry, controller.getTelemetry);
      const data = current && state.data ? {...state.data,occupancy:current.occupancy,hardware:{...state.data.hardware,...current.hardware}} : state.data;
      const resource = nodeResources(data?.resources), planned = resource?.planned, pools = physicalPools(data, state.sourceHardware);
      const sampledAt = data?.occupancy?.sampledAt, time = sampledAt ? new Date(sampledAt) : null;
      const models = visibleModels(data), selected = models.find((model) => model.id === state.selectedId);
      const measured = data?.occupancy?.models || [];
      const loaded = models.filter((model) => (model.nodeId || "local") === "local" && (isRunning(model) || canStop(model))).map((model) => ({ ...model, ...(measured.find((row) => row.id === model.id) || {}) }));
      const unified = pools.length === 1 && pools[0].kind === "unified";
      const draft = selected && state.drafts?.[selected.id];
      const configuration = draft?.value ?? selected;
      const choice = selected && presetChoice(state, selected.id);
      const record = choice && launchPreviewRecord(state, selected, false, choice);
      const scriptPending = selected && state.launchEditors?.[selected.id]?.input != null;
      const edited = !choice && !scriptPending && dirty(draft);
      const preview = selected && state.resourceEstimates?.[selected.id];
      const previewCurrent = edited && preview?.fingerprint === stable(configuration);
      const estimates = edited ? nodeResources(previewCurrent ? preview.value : null) : resource;
      const estimate = estimates?.models?.find((row) => row.id === selected?.id);
      const totals = estimate?.totals ?? estimate;
      const hasEstimate = Number.isFinite(totals?.physicalBytes) && (totals.complete !== false || totals.physicalBytes > 0);
      const rpc = rpcPeers(configuration).length > 0;
      const external = endpointModel(configuration) || (configuration?.nodeId || "local") !== "local";
      const waiting = edited && !previewCurrent;
      let summary = t("请选择模型");
      // /resources is based on the manual form. It cannot supply a byte
      // estimate for a named preset, an automatic plan or unparsed script.
      if (choice?.mode === "auto") summary = !selected.launchAuto ? t("预设已变化，请重新选择。") : record?.pending ? t("正在估算…") : record?.error ? t("预览失败") : record?.plan?.blocked ? t("上次预检未通过")
        : record?.plan ? t("详见自动方案") : t("可在模型卡片预览");
      else if (choice) summary = choice.mode === "unavailable" ? t("选择启动方式") : t("未提供预设用量估算");
      else if (scriptPending) summary = t("启动脚本待解析");
      else if (rpc) summary = t("RPC 分片 · 按节点估算");
      else if (external) summary = t("资源由执行节点计量");
      else if (waiting) summary = t("草稿待估算");
      else if (selected) summary = memoryEstimate(totals);
      const notes = [
        unified ? t("系统和 GPU 共用此物理容量。进程 RSS 与 GPU 分配可能重叠。") : t("CPU 内存与各 GPU 显存分别计量。"),
        t("手动预算包含缓存容量，不是运行实测，也不代表自动方案或预设用量。≥ 表示仅计入可估算的部分。"),
        ...(!choice && totals?.complete === false && configuration?.engramPath && ggufBackend(backendId(configuration)) ? [t("外置 Engram 的驻留用量随运行时的加载方式变化，仍待测量。")] : []),
        ...(planned?.count > 0 ? [t("假设同时加载全部 ") + planned.count + t(" 份本机已启用配置，估算合计 ") + memoryEstimate(planned.totals ?? planned) + t("。")] : []),
        ...(data?.occupancy?.notes || []).map(note => t(text(note))),
      ];
      return h("section", { className: "localinfer-resources", "aria-label": t("实测物理资源与计划预算") },
        h("div", { className: "ninfer-section-head" }, h("h2", null, t("资源占用")), h("span", { className: "ninfer-muted" }, time && Number.isFinite(time.getTime()) ? t("本机采样 ") + time.toLocaleTimeString(uiLocale(), { hour12: false }) : t("本机硬件快照"))),
        h("div", { className: "localinfer-resource-observed" }, pools.map((pool) => h(PhysicalPool, { key: pool.id, pool }))),
        selected ? h("div", { className: "localinfer-resource-planned", "data-budget-source": choice?.mode || (scriptPending ? "script" : edited ? "draft" : "manual") },
          h("div", { className: "localinfer-budget-summary" },
            h("h3", null, choice ? choice.mode === "auto" ? t("自动托管") : choice.mode === "preset" ? t("启动预设") : t("资源预算")
              : scriptPending ? t("启动脚本") : edited ? t("草稿资源预算") : t("手动配置预算")),
            h("strong", { className: "localinfer-budget-total" }, summary)),
          !choice && !scriptPending && !unified && hasEstimate && !rpc && !external && !waiting ? h("div", { className: "localinfer-budget-split" },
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
    const budgetValue = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
    const budgetSize = (value) => budgetValue(value) == null ? "—" : value > 0 && value < 1024 ** 3 ? assetSize(value) : bytes(value);
    const budgetFields = [
      ["weights", "模型权重", "weightsBytes"], ["cache", "KV 缓存", "deviceKVBytes", "hostKVBytes"],
      ["buffers", "运行缓冲", "workspaceBytes", "gdnStateBytes", "cudaGraphBytes", "otherBytes"],
    ];
    // Keep unknown components unknown. In particular, an absent KV or workspace
    // estimate is not a zero-cost allocation, even if the other components fit.
    function budgetBreakdown(breakdown) {
      return Object.fromEntries(budgetFields.map(([name, , ...keys]) => {
        const values = keys.map(key => budgetValue(breakdown?.[key]));
        return [name, values.includes(null) ? null : values.reduce((sum, value) => sum + value, 0)];
      }));
    }
    function budgetPool(kind, requiredBytes, availableBytes, parts, partial = false) {
      const amount = budgetValue(requiredBytes), capacity = budgetValue(availableBytes);
      const known = !partial && amount !== null && capacity > 0;
      const label = ({ unified: t("统一物理内存估算"), device: t("GPU 显存估算"), host: t("主机内存估算") })[kind] || t("模型资源预算");
      const values = budgetFields.map(([key]) => budgetValue(parts?.[key]));
      const segmented = known && !values.includes(null) && values.reduce((sum, value) => sum + value, 0) === amount;
      const segments = !known ? [] : segmented ? budgetFields.map(([color], index) => ({ color, width: values[index] / Math.max(amount, capacity) * 100 }))
        : [{ color: "estimate", width: amount / capacity * 100 }];
      return { kind, label, amount, capacity, partial, segments, remaining: known ? capacity - amount : null };
    }
    function manualBudget(resource, row) {
      const hardware = resource.hardware, totals = row.totals || row;
      const parts = budgetBreakdown(row.breakdown), partial = totals.complete === false;
      const capacity = hardware?.physicalCapacityBytes, pools = [];
      const selected = row.deviceBudget, cards = selected?.devices || [];
      const unified = selected ? cards.length > 0 && cards.every(card => card.sharesSystemMemory === true) : hardware?.unifiedMemory === true;
      if (selected?.distribution === "unavailable") return { parts, pools };
      if (unified) pools.push(budgetPool("unified", totals.physicalBytes, capacity, parts, partial));
      else if (hardware?.cpuOnly || totals.deviceBytes != null || totals.hostBytes != null) {
        const poolParts = (field) => budgetBreakdown(Object.fromEntries((row.components || []).map(part => [part.key, part[field]])));
        // A multi-device total is not a single usable GPU. Never pool it with RAM.
        const device = hardware?.device;
        const deviceCapacity = device?.count > 1 ? null : device?.totalBytes ?? hardware?.cuda?.totalBytes;
        if (selected?.distribution === "single") pools.push(budgetPool("device", totals.deviceBytes, cards[0]?.totalBytes, poolParts("deviceBytes"), partial));
        else if (!selected && !hardware?.cpuOnly) pools.push(budgetPool("device", totals.deviceBytes, deviceCapacity, poolParts("deviceBytes"), partial));
        const separate = !selected || cards.every(card => card.sharesSystemMemory === false);
        pools.push(budgetPool("host", totals.hostBytes, separate ? capacity : null, poolParts("hostBytes"), partial));
      } else pools.push(budgetPool("model", totals.physicalBytes, null, parts, partial));
      return { parts, pools };
    }
    function automaticBudget(budget) {
      // The planner may disclose a single unified/CPU pool, or separate host
      // and device constraints. Its limits already exclude its safety reserve.
      const parts = { weights: budget.weightsBytes, cache: budget.cacheBytes, buffers: budget.scratchBytes };
      const rows = Array.isArray(budget.pools) ? budget.pools.filter(pool => ["host", "device", "unified"].includes(pool?.kind)) : [];
      const pools = rows.length ? rows.map(pool => {
        const result = budgetPool(pool.kind, pool.requiredBytes, pool.availableBytes, rows.length === 1 ? parts : null);
        if (pool.kind === "device" && budgetValue(pool.ordinal) !== null) result.label = budgetDeviceLabel(pool);
        return result;
      })
        : [budgetPool("model", budget.requiredBytes, budget.availableBytes, parts)];
      return { parts, pools };
    }
    function BudgetPool({ pool, automatic }) {
      const { kind, label, amount, capacity, remaining, partial, segments } = pool;
      const percent = remaining == null ? null : amount / capacity * 100;
      const value = percent == null ? "—" : percent > 999 ? ">999%" : Math.round(percent) + "%";
      const total = partial && !amount ? t("用量待估算") : (partial ? "≥ " : "") + budgetSize(amount);
      const limit = capacity > 0 ? " / " + budgetSize(capacity) : "";
      return h("div", { className: "localinfer-budget-pool", "data-budget-pool": kind },
        percent == null ? null : h(MemoryRing, { kind: "estimate", label: `${label} · ${total}${limit} · ${value}`, value, segments }),
        h("div", { className: "localinfer-pool-detail" }, h("strong", null, label),
          h("p", null, h("strong", { className: "localinfer-budget-total" }, total),
            limit && !automatic && kind === "unified" ? limit + t(" 统一内存") : limit)));
    }
    function BudgetItems({ budget }) {
      const { parts, pools = [] } = budget || {};
      const segmented = pools.some(pool => pool.segments.length > 1);
      return h("dl", { className: "li-model-budget-items" },
        budgetFields.map(([key, label]) => h("div", { key, "data-budget-item": key },
          h("dt", null, segmented ? h("i", { "aria-hidden": true, className: "li-budget-color-" + key }) : null, t(label)),
          h("dd", null, budgetSize(parts?.[key])))),
        h("div", { "data-budget-item": "remaining" }, h("dt", null, t("预算余量")),
          h("dd", null, pools.length ? pools.map(({ kind, label, remaining }, i) => h("span", { key: i, className: remaining < 0 ? "ninfer-field-error" : undefined },
            pools.length > 2 ? label + " · " : pools.length > 1 || kind === "host" ? (kind === "device" ? t("显存 · ") : t("主机 · ")) : null,
            remaining < 0 ? t("缺口 {}", budgetSize(-remaining)) : budgetSize(remaining))) : "—")));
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
    function budgetDeviceLabel(card) {
      return budgetValue(card.index) === null ? t("CUDA {}", card.ordinal) : t("CUDA {} · GPU {}", card.ordinal, card.index);
    }
    function DeviceBudgetDetails({ selection }) {
      const { devices, distribution } = selection;
      const notes = {
        unavailable: t("设备绑定不可用，请重新探测并检查设备及卸载设置。"),
        unknown: t("逐卡分配未知。选择多卡不代表均分，显存不能合并计算。"),
        "tensor-split": t("仅按 tensor-split 比例估算权重。实际分层、KV 和缓冲分配待运行时确认。"),
        rpc: t("仅列出协调器绑定的本机设备。各节点分片用量未知。"),
      };
      const issues = { missing: t("未找到此 GPU"), ambiguous: t("GPU 标识重复"), stale: t("设备采样已过期"), unsupported: t("设备不支持 CUDA 绑定") };
      return h("section", { className: "li-device-budget", "data-device-distribution": distribution, "aria-label": t("已选 GPU 预算") },
        notes[distribution] ? h("p", { className: distribution === "unavailable" ? "ninfer-field-error" : "ninfer-field-hint" }, notes[distribution]) : null,
        h("dl", { className: "li-model-budget-items" }, devices.map(card => {
          const issue = issues[card.status], weights = budgetValue(card.weightsBytes);
          return h("div", { key: card.ordinal, "data-budget-gpu": card.ordinal },
            h("dt", { title: card.uuid }, budgetDeviceLabel(card), " · …", card.uuid.slice(-8)),
            h("dd", null, issue ? h("span", { className: "ninfer-field-error" }, issue)
              : card.sharesSystemMemory ? t("共享主机内存 · 不另计显存")
              : t("可用 {} / 总量 {}", budgetSize(card.availableBytes), budgetSize(card.totalBytes)),
              weights === null ? null : h("span", { className: card.totalBytes != null && weights > card.totalBytes ? "ninfer-field-error" : undefined },
                t("权重约 {}", budgetSize(weights)), card.ratio == null ? null : " · " + (card.ratio * 100).toFixed(1) + "%")));
        })));
    }
    function RpcBudget({ data, nodeId, peers }) {
      const ids = new Set([nodeId, ...peers.map(peer => data?.nodes?.find(node => node.rpcEndpoint === peer)?.id || peer)]);
      return h("section", { "aria-label": t("RPC 节点独立容量") },
        h("p", { className: "ninfer-muted" }, t("分片用量待测"), " · ", t("按物理节点分别计量 · 不合并为单卡容量")),
        h("dl", { className: "li-model-budget-items" }, [...ids].map(id => {
          const node = data?.nodes?.find(item => item.id === id), hardware = node?.hardware || (id === "local" ? data?.hardware : null);
          const total = hardware?.memory?.physicalTotalBytes ?? hardware?.memoryTotalBytes;
          return h("div", { key: id, "data-budget-node": id }, h("dt", null, node?.name || id),
            h("dd", null, node?.resource?.aliasOf ? t("与 {} 共用容量", node.resource.aliasOf) : budgetSize(total)));
        })));
    }
    function BudgetBasis({ row, configuration }) {
      const warnings = [...new Set((row.warnings || []).map(text))];
      return h(React.Fragment, null,
        warnings.length ? h("div", { className: "ninfer-resource-warnings" }, warnings.map(warning => h("span", { key: warning, title: warning }, resourceWarning(warning)))) : null,
        h("details", { className: "ninfer-estimate-notes" }, h("summary", null, t("估算依据")),
          h("ul", null,
            row.totals?.complete === false && configuration.engramPath && ggufBackend(backendId(configuration))
              ? h("li", null, t("外置 Engram 的驻留用量随运行时的加载方式变化，仍待测量。")) : null,
            resourceParts.map(([key, label]) => {
              const part = row.components?.find(item => item.key === key);
              return h("li", { key }, [t(label), budgetSize(row.breakdown?.[key]), part?.fidelity && t(part.fidelity), part?.source && t(part.source)].filter(Boolean).join(" · "));
            }))));
    }
    function ResourcePlan({ controller, state, model, entry, access, section, openSection }) {
      const { id } = model, { choice, selected, automatic } = access;
      const editor = state.launchEditors?.[id], unparsed = editor?.input != null;
      const source = choice?.mode || (unparsed || editor?.staged ? "script" : dirty(entry) ? "draft" : "manual");
      const configuration = choice ? model : entry.value, nodeId = configuration.nodeId || "local";
      const endpoint = endpointModel(configuration), ssh = sshManagedModel(model);
      const peers = !endpoint && (!choice || automatic) ? rpcPeers(configuration) : [];
      const record = automatic && selected && launchPreviewRecord(state, model, false, choice);
      const plan = record?.plan?.id === id && record.plan.mode === "auto" ? record.plan : null;
      // /resources only describes the manual form. A changed form must have a
      // matching response, not the selected model's old saved-plan numbers.
      const manual = !choice && !unparsed && !endpoint && (!peers.length || configuration.deviceBinding != null) && !(ssh && nodeId === "local");
      const edited = manual && source !== "manual", estimate = state.resourceEstimates?.[id];
      const fingerprint = manual && (edited || estimate) ? stable(entry.value) : null;
      const matching = manual && !ssh && estimate?.fingerprint === fingerprint;
      const saved = manual && !edited && nodeResources(state.data?.resources, nodeId);
      const current = matching && nodeResources(estimate.value, nodeId);
      const resource = saved && saved.models?.some(item => item.id === id) ? saved : current || null;
      const rpcResource = !edited ? state.data?.resources : matching && estimate.value;
      const row = manual && peers.length ? rpcResource?.rpcPlans?.find(item => item.id === id)?.aggregateDemandEstimate
        : resource?.models?.find(item => item.id === id);
      const canCalculate = manual && !ssh && (edited || !row);
      const pending = automatic ? record?.pending : canCalculate && state.resourcePending?.[id];
      const error = canCalculate && !pending && state.resourceErrors?.[id];
      React.useEffect(() => {
        if (!canCalculate || !edited || matching) return;
        const timer = globalThis.setTimeout(() => controller.estimate(id), 350);
        return () => globalThis.clearTimeout(timer);
      }, [controller, id, fingerprint, canCalculate, edited, matching]);

      const label = automatic ? record?.submitted ? t("上次提交") : plan?.budget ? t("自动估算") : t("自动托管")
        : choice ? selected ? t("预设 · {}", selected.name) : t("选择启动方式")
        : source === "script" ? t("启动脚本") : source === "draft" ? t("草稿估算") : t("手动配置预算");
      let budget, reason;
      if (choice && !selected) reason = choice.mode === "unavailable" ? t("启动偏好不可用，请明确选择本次启动方式。") : t("预设已变化，请重新选择。");
      else if (pending) reason = t("正在估算…");
      else if (record?.error || error) reason = t("预览失败");
      else if (plan?.blocked) reason = h("span", { className: "ninfer-field-error" }, t("上次预检未通过"), plan.blocked === true ? null : " · " + messageText(plan.blocked));
      else if (endpoint) reason = t("已有服务由外部管理，不估算本机用量。");
      else if (choice?.mode === "preset") reason = t("未提供预设用量估算");
      else if (!choice && unparsed) reason = t("启动脚本待解析");
      else if (peers.length) reason = h(RpcBudget, { data: state.data, nodeId, peers });
      else if (automatic) {
        if (plan?.budget && !record.submitted) budget = automaticBudget(plan.budget);
        else reason = plan ? t("此方案未提供分项预算。") : t("预览自动参数后显示预算，启动时会重新核算。");
      } else if (row) budget = manualBudget(resource, row);
      else if (ssh) reason = t("远端未提供此配置的分项预算。");
      else if (nodeId !== "local") reason = t("此节点资源待探测，按节点独立计量。");
      else reason = edited ? t("草稿待估算") : t("等待资源估算。");

      const restore = choice?.mode === "preset" && selected && launchAvailable(state.data, model, entry.value);
      const scriptLink = (restore || !choice && unparsed) && section !== "script" && openSection;
      const preview = automatic && selected && !endpoint && !peers.length && !record?.error && !plan?.blocked;
      return h("section", { className: "localinfer-resources", "data-budget-source": source, "aria-label": t("模型资源预算") },
        h("div", { className: "ninfer-resource-plan", "aria-busy": Boolean(pending) },
          h("div", { className: "ninfer-section-head" }, h("h2", null, t("模型资源预算")),
            h("span", { className: "li-budget-source" }, label,
              budget && (nodeId !== "local" || model.loadedModel?.nodeId && model.loadedModel.nodeId !== nodeId) ? " · " + locationLabel(state.data, nodeId) : null),
            preview || canCalculate ? h(Button, { variant: "ghost", icon: "refresh", "data-budget-estimate": source,
              disabled: Boolean(pending || access.busy || preview && access.manageDisabled),
              onClick: () => preview ? controller.previewAutomatic(id, false) : controller.estimate(id) },
              pending ? t("计算中…") : budget ? t("重新估算") : t("计算")) : null),
          reason ? h("div", { className: "li-budget-message", role: "status" }, reason) : null,
          pending ? h("progress", { className: "li-preset-progress", "aria-label": t("正在估算…") }) : null,
          budget ? h("div", { className: "ninfer-separate-pools" }, budget.pools.map((pool, i) => h(BudgetPool, { key: i, pool, automatic }))) : null,
          manual && row?.deviceBudget && !pending && !error ? h(DeviceBudgetDetails, { selection: row.deviceBudget }) : null,
          automatic && budget?.pools.length > 2 ? h("p", { className: "ninfer-field-hint" }, t("每张卡独立校验全部负载，不代表实际分片用量。")) : null,
          h(BudgetItems, { budget }),
          budget?.pools.length ? h("p", { className: "ninfer-field-hint" }, automatic ? t("按预检可用预算估算，已扣除安全余量。启动时重新核算。")
            : row.totals?.complete === false ? t("≥ 表示已知下限。部分用量未知，无法计算余量。")
            : t("余量按总容量减去此模型的估算用量计算，未扣除系统和其他进程。")) : null,
          restore ? h("p", { className: "ninfer-field-hint" }, t("在启动脚本中恢复预设，再选择「手动 · 当前配置」查看草稿估算。")) : null,
          scriptLink ? h(Button, { variant: "ghost", icon: "terminal", onClick: () => openSection("script") }, t("打开启动脚本")) : null,
          row && budget ? h(BudgetBasis, { row, configuration }) : null,
          error ? h("div", { className: "ninfer-field-error", role: "status" }, h(ErrorMessage, { value: error })) : null));
    }

    function LaunchEditor({ controller, state, model, entry, inline = false }) {
      const { id } = model, editor = state.launchEditors[id], open = inline || editor?.open === true;
      const choice = presetChoice(state, id), separate = Boolean(choice);
      const [presetName, setPresetName] = React.useState(""), [selection, setSelectedPreset] = React.useState(undefined);
      const selectedPreset = inline && selection === undefined && choice?.mode === "preset" ? { id, ...choice } : selection;
      const [review,setReview] = React.useState(null);
      // Only the mounted script tab needs a generated preview. Closing the tab
      // leaves any script draft intact and stops form edits scheduling previews.
      React.useEffect(() => {
        if (!inline) return;
        controller.setLaunchOpen(id, true);
        return () => controller.setLaunchOpen(id, false);
      }, [controller, id, inline]);
      const pending = editor?.pending, busy = Boolean(busyForTarget(state,id) || pending), input = editor?.input;
      const generated = displayedScript(model, entry, editor), script = input ?? generated;
      const loadedScript = canStop(model) && model.loadedModel?.launchScript;
      const presets = Array.isArray(model.launchPresets) ? model.launchPresets.filter((preset) => typeof preset?.name === "string") : [];
      const selected = presets.find(preset => selectedPreset?.id === id && samePreset(preset,selectedPreset));
      const selectSaved = value => {
        const saved = controller.getSnapshot().data?.models?.find(m => m.id === id)?.launchPresets?.find(item => item.name === value);
        setSelectedPreset(saved ? {id,name:saved.name,updatedAt:saved.updatedAt} : null); setReview(null);
      };
      const applyReview = async () => {
        if (!selected || !samePreset(review,selected) || review.id !== id) return false;
        const ok = review.remove ? await controller.deleteLaunchPreset(id, review.name, review) : await controller.loadLaunchPreset(id, review.name, review);
        if (ok) { if (review.remove) setSelectedPreset(null); setReview(null); }
        return ok;
      };
      const name = presetName.trim(), overwrite = presets.some((preset) => preset.name === name);
      return h(inline ? "section" : "details", { className: "localinfer-launch", ...(inline ? { "data-inline": true, "aria-label": t("启动脚本") }
        : { open, onToggle: (event) => controller.setLaunchOpen(id, event.currentTarget.open) }) },
        inline ? null : h("summary", null, h("span", { className: "localinfer-launch-title" },
          h(Icon, { name: "terminal", size: 14 }), h("span", null, t("启动脚本")),
          separate ? h("small", null, t("手动参数")) : input != null || editor?.staged ? h("small", null, input != null ? t("未解析") : t("按脚本加载")) : null,
          h(Icon, { name: "chevron", className: "ninfer-disclosure", size: 12 })),
          !open && script ? h("code", { className: "localinfer-launch-preview", "aria-hidden": true }, script.trim().split("\n", 1)[0]) : null),
        open ? h("div", { className: "localinfer-launch-body" },
          h("label", { className: "ninfer-field-title", htmlFor: "localinfer-launch-argv" }, separate ? t("手动配置命令（argv）") : t("最终启动命令（argv）")),
          h("textarea", {
            id: "localinfer-launch-argv", className: "ninfer-input ninfer-mono localinfer-launch-script",
            value: script, rows: 4, spellCheck: false, autoComplete: "off", wrap: "soft",
            disabled: Boolean(busyForTarget(state,id) || pending?.endsWith("-preset") || !generated && input == null),
            "aria-invalid": Boolean(editor?.error && input != null), "aria-describedby": "localinfer-launch-hint",
            onChange: (event) => controller.editLaunchScript(id, event.target.value),
          }),
          h("p", { id: "localinfer-launch-hint", className: "ninfer-field-hint" }, separate ? t("恢复预设只会更新手动草稿。要使用此命令，请先选择「手动 · 当前配置」。") : input != null ? t("解析后同步可视参数。加载或保存预设时也会先校验。") : editor?.staged ? t("按脚本加载会使用当前命令。可通过「保存配置」持久化可视参数。") : sshManagedModel(model) ? t("命令由远端 Agent 校验。启动时通过节点的 SSH 连接下发，认证占位符由 LocalInfer 替换。") : t("命令随可视参数更新，可直接编辑。")),
          entry.value.deviceBinding ? h("p", { className: "ninfer-field-hint" }, configuredDeviceSummary(entry.value, state.data), " · ", t("绑定通过进程环境生效，不在 argv 中。")) : null,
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
            h(Button, { disabled: busy || !name || !script, onClick: async () => { if (await controller.saveLaunchPreset(id, name)) selectSaved(name); } }, overwrite ? t("覆盖同名预设") : t("保存预设")),
            h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("已保存的启动预设")), h("select", { id: "localinfer-preset-select", className: "ninfer-input", value: selected?.name || "", disabled: busy || !presets.length, onChange: (event) => selectSaved(event.target.value) },
              h("option", { value: "" }, presets.length ? t("选择预设") : t("暂无预设")), presets.map((preset) => h("option", { value: preset.name, key: preset.name }, preset.name)))),
            h(Button, { disabled: busy || !selected, onClick: () => dirty(entry) || editor?.input != null || editor?.staged
              ? setReview({...selectedPreset,remove:false}) : controller.loadLaunchPreset(id,selected.name,selectedPreset) }, t("恢复预设")),
            h(Button, { icon: "trash", variant: "ghost", disabled: busy || !selected?.updatedAt, onClick: () => setReview({...selectedPreset,remove:true}) }, t("删除预设"))),
          selectedPreset && !selected ? h("span",{className:"ninfer-field-error",role:"alert"}, t("预设已变化，请重新选择。")) : null,
          review && selected && samePreset(review,selected) ? h("div",{className:"localinfer-archived-confirm",role:"group",onKeyDown:event=>{if(event.key==="Escape")setReview(null);}},
            h("span",null,model.name || id," · ",review.remove ? t("删除预设「{}」？",review.name) : t("载入「{}」会替换未保存的启动草稿。",review.name)),
            h(Button,{autoFocus:true,onClick:()=>setReview(null)},t("取消")),
            h(Button,{disabled:busy,variant:review.remove?"danger":"primary",onClick:applyReview},review.remove?t("确认删除"):t("确认载入"))) : null) : null);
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

    function modelLaunchControls(state, model, entry, access) {
      const draft = entry?.value, busy = busyForTarget(state,model.id), working = busy?.id === model.id;
      const changed = dirty(entry), running = canStop(model), readyEngine = engineReady(state.data, model, draft);
      const keyReview = endpointKeyNeedsReview(model, entry);
      const ssh = sshManagedModel(model);
      const remote = ssh || (draft?.nodeId || "local") !== "local", endpointConnection = endpointModel(draft || model);
      const canEditLaunch = launchAvailable(state.data, model, draft), editor = canEditLaunch ? state.launchEditors[model.id] : null;
      const scriptStaged = editor?.staged || editor?.input != null;
      const preset = presetChoice(state,model.id) && (access || presetAccess(state,model,false));
      const activation = localActivation(model,preset ? model : draft) ? {id:model.id,revision:state.data?.revision,
        identity:model.launchPreference?.identity,choice:launchChoice(state,model.id)} : undefined;
      const unavailable = model.enabled === false && !activation;
      const restartingSSH = ssh && model.status === "error" && Boolean(model.remotePID);
      const sshInUse = ssh && model.inflight > 0;
      const sshStartLabel = changed ? t("保存并启动远端模型") : restartingSSH ? t("重新启动远端模型") : t("启动远端模型");
      const startLabel = working && busy.type === "start" ? preparesEngram(draft) ? t("正在准备 Engram…") : t("正在提交…") : isTransitioning(model) ? statusLabel(model) + "…" : endpointConnection ? changed ? t("保存并连接") : t("连接 / 验证") : ssh ? sshStartLabel : scriptStaged ? t("按脚本加载") : changed ? t("保存并加载") : t("加载模型");
      const stopLabel = working && busy.type === "stop" ? endpointConnection ? t("正在断开…") : t("正在停止…") : endpointConnection ? t("断开") : ssh ? t("停止远端模型") : t("停止");
      const startDisabled = unavailable || !draft || keyReview || waitingForChoice(state, model.id) || Boolean(busy || editor?.pending && editor.pending !== "preview") ||
        (running && !restartingSSH) || sshInUse || !readyEngine || (!remote && !endpointConnection && !model.available && !changed);
      const stopDisabled = Boolean(busy) && !canCancelConversion(state,model.id) || !running || sshInUse || model.status === "stopping";
      if (preset) {
        return { changed, busy, working, running, readyEngine, remote, ssh, endpointConnection, canEditLaunch, editor, activation,
          startLabel: preset.startLabel, stopLabel, startDisabled: preset.startDisabled || unavailable || Boolean(activation && !engineReady(state.data,model,model)), stopDisabled, keyReview,
          needsRecheck: preset.needsRecheck, canRecheck: preset.canRecheck,
          switchPreset: preset.running && !preset.automatic && !preset.alreadyActive };
      }
      const manualLabel = !activation || working ? startLabel : scriptStaged ? t("启用并按脚本加载") : changed ? t("保存、启用并启动") : t("启用并启动");
      return { changed, busy, working, running, readyEngine, remote, ssh, endpointConnection, canEditLaunch, editor, activation, startLabel:manualLabel, stopLabel, startDisabled, stopDisabled, keyReview };
    }

    function modelDestination(data, row) {
      const host = endpointModel(row) ? connectionOrigin(row.baseUrl || row.endpoint) || t("外部服务") : locationLabel(data, row.nodeId || "local");
      return [host, row.remoteModelId, ...stringIds(row.rpcNodeIds).map(id => locationLabel(data, id))].filter(Boolean).join(" · ");
    }

    function appliedDifference(model, access, changed) {
      if (!access.running) return "";
      if (access.choice) return access.selected && !access.alreadyActive ? t("下次启动：{}。当前运行配置未变。", choiceName(access.choice)) : "";
      if (changed) return "";
      const actual = model.loadedModel;
      const fields = ["engineType", "engineRuntimeId", "enginePath", "artifactPath", "modelPath", "draftPath", "engramPath", "nodeId", "port", "remoteModelId", "baseUrl", "deviceBinding"];
      // Compare only reported fields. A missing loaded snapshot is not evidence
      // that the saved profile has (or has not) been applied.
      if (access.active || actual && (fields.some(key => owns(actual, key) && text(actual[key]) !== text(model[key])) ||
        actual.options && model.options && stable(actual.options) !== stable(model.options))) {
        return endpointModel(model) ? t("手动配置与当前连接不同，重新连接后生效。") : t("手动配置与当前进程不同，重新加载后生效。");
      }
      return "";
    }

    function Deployment({ controller, state, model, entry, access, section, openSection, openEngines, openNodes }) {
      const controls = modelLaunchControls(state, model, entry, access);
      const { changed, busy, working, running, readyEngine, remote, ssh, endpointConnection, canEditLaunch, editor, startLabel, stopLabel, startDisabled, stopDisabled, keyReview } = controls;
      const { id } = model, name = model.name || id, { choice } = access;
      const locked = Boolean(busy || controller.busyFor?.(id));
      const pendingTarget = changed && !choice && modelDestination(state.data, entry.value) !== modelDestination(state.data, model);
      const actual = access.running && model.loadedModel, identity = actual ? { ...model, ...actual } : model;
      const engine = backendInfo(state.data, actual?.engineType || backendId(model)).name;
      const destination = modelDestination(state.data, identity);
      const difference = appliedDifference(model, access, changed);
      const available = choice ? engineReady(state.data, model, model) : readyEngine;
      const target = choice ? model : entry.value, local = localModelAssets(target) && !ssh;
      const failure = model.lastError || (ssh && !available && model.error);
      const needsFile = !running && !model.available && local;
      const setup = model.enabled === false && !controls.activation && !ssh && !choice ? t("请先勾选「纳入计划」。")
        : !available ? ssh ? t("检查 SSH 节点和登记的模型路径。") : endpointConnection ? t("请检查已有服务地址。")
        : local ? t("此后端运行时未就绪 · 请导入运行时或查看源码构建") : t("请检查部署节点。")
        : needsFile ? t("模型文件待准备 · 在模型与服务中配置路径") : "";
      const contextualAction = !openSection ? null : failure || isTransitioning(model) ? ["logs", t("查看日志")]
        : keyReview || needsFile || !available && endpointConnection ? ["parameters", t("模型与服务")]
        : access.running ? ["test", t("试运行")] : null;
      return h("section", { className: "ninfer-deployment", "aria-label": t("部署控制"), "data-remote-managed": ssh || undefined },
        h("div", { className: "ninfer-deployment-main" },
          h("div", { className: "ninfer-deployment-info" },
            h("div", { className: "li-model-identity" }, h("h2", null, name), h("span", { role: "status" }, h(Badge, { model }))),
            h("div", { className: "ninfer-runtime-line" }, h("span", null, destination), h("span", null, engine),
              local && openEngines ? h("button", { type: "button", className: "li-preset-link", onClick: () => openEngines(available ? "runtimes" : "install") }, available ? t("引擎管理") : t("安装引擎")) : null,
              openNodes && !endpointConnection && (ssh || !local || rpcPeers(target).length) ? h("button", { type: "button", className: "li-preset-link", onClick: () => openNodes() }, t("管理节点")) : null),
            actual && !model.external && !endpointConnection ? h(LaunchCapacity, { source: "applied", label: t("当前进程"), values: actual.options }) : null)),
        h(CardPreset, { key: id, model, state, controller, access, locked }),
        difference ? h("p", { className: "li-model-difference", role: "status" }, difference) : null,
        h("div", { className: "ninfer-deployment-actions" },
          !remote && !endpointConnection && entry.value.engineType === "ninfer" && !model.available && !running ? h(Button, { icon: "settings", onClick: () => controller.convert(id), disabled: locked || launchLocked(editor) || !entry.value.sourcePath.trim() }, working && busy.type === "convert" ? t("提交中…") : changed ? t("保存并准备产物") : t("准备推理产物")) : null,
          controls.needsRecheck ? h(Button, { icon: "refresh", variant: "primary", "data-task-action": "recheck", disabled: locked || !controls.canRecheck,
            "aria-label": t("重新预检") + " " + name, onClick: () => controller.previewAutomatic(id, false) }, t("重新预检"))
          : h(Button, { icon: "play", variant: "primary", "data-model-start": id, "data-task-action": "start", disabled: locked || startDisabled,
            "aria-label": `${startLabel} ${name}`, "aria-describedby": pendingTarget ? "ninfer-task-target-note" : undefined, onClick: () => controller.startModel(id,"workspace",controls.activation) }, startLabel),
          h(Button, { icon: "stop", "data-model-stop": id, "data-task-action": "stop", disabled: stopDisabled || locked && !busy,
            "aria-label": `${stopLabel} ${name}`, onClick: () => controller.stopModel(id) }, stopLabel),
          contextualAction && contextualAction[0] !== section ? h(Button, { variant: "ghost", onClick: () => openSection(contextualAction[0]) }, contextualAction[1]) : null,
          !ssh ? h("label", { className: "ninfer-checkbox localinfer-plan-setting" }, h("input", { type: "checkbox", checked: model.enabled !== false, disabled: locked || launchLocked(editor), onChange: (event) => controller.setEnabled(id, event.target.checked) }), t("纳入计划")) : null),
        h(NativeAvailability, { model, data: state.data, detailed: true }),
        setup ? h("div", { className: "ninfer-runtime-note" }, setup) : null,
        changed ? h("div", { className: "ninfer-dirty-bar", role: "status" }, h("span", null, h("span", { className: "ninfer-unsaved-dot", "aria-hidden": true }), keyReview ? KEY_RECONFIRM.ENDPOINT_KEY_RECONFIRM_REQUIRED : entry.conflict ? t("服务端配置已有变化，当前修改已保留。保存会覆盖同名配置。") : choice ? t("手动修改尚未保存。") : running ? t("有未保存修改，保存后需停止并重新加载。") : t("有未保存修改，切换模型时会保留。")),
          h("div", null, h(Button, { variant: "ghost", disabled: locked || editor?.pending?.endsWith("-preset"), onClick: () => controller.discard(id) }, t("撤销修改")), h(Button, { disabled: locked || keyReview || launchLocked(editor), onClick: () => controller.save(id) }, working && busy.type === "save" ? t("保存中…") : t("保存配置")))) : null,
        failure ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: failure })) : null,
        h("details", { className: "ninfer-runtime-details" }, h("summary", null, t("运行设置与来源"), h(Icon, { name: "chevron", size: 12, className: "ninfer-disclosure" })),
          choice ? h("p", { className: "ninfer-field-hint" }, t("此处编辑手动配置，不会切换启动方式。")) : null,
          h(RuntimeBinding, { model, state, entry }),
          !ssh && canEditLaunch ? h(EngramSelection, { controller, model, draft: entry.value, disabled: Boolean(busy) || launchLocked(editor) }) : null,
          supportsSpeculation({ ...model, ...entry.value }) ? h(SpeculationControl, { controller, state, model, entry }) : null,
          endpointConnection ? null : h(FactGrid, { value: { sourcePath: model.sourcePath, artifactPath: model.artifactPath || model.modelPath, draftPath: model.draftPath,
            endpoint: model.endpoint || model.runtime?.endpoint, pid: model.pid || model.remotePID || model.runtime?.pid, startedAt: model.startedAt } })));
    }

    function ModelWorkspace({ controller, state, model, entry, section, openSection, openEngines, openNodes }) {
      const access = presetAccess(state, model, false);
      return h("div", { className: "localinfer-model-workspace" },
        h(Deployment, { key: model.id, controller, state, model, entry, access, section, openSection, openEngines, openNodes }),
        h(ResourcePlan, { key: model.id + ":budget", controller, state, model, entry, access, section, openSection }));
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
      if (/mib/i.test(key) && value >= 1024 && value % 1024 === 0) return (value / 1024) + " GiB";
      if (/ms$/.test(key) && value >= 1000 && value % 1000 === 0) return (value / 1000) + "s";
      if (/seconds$/.test(key) && value >= 60 && value % 60 === 0) return (value / 60) + "m";
      if (/context|tokens|capacity|kvmem-budget|kvmem-gen-reserve|ctx[-_]?(size|len)|(?:model|seq)[-_]?len|predict|thinking[-_]budget|reasoning[-_]budget|(?:^|[-_])ctx$/i.test(key)) {
        if (value >= 1048576 && value % 1048576 === 0) return value / 1048576 + "M";
        if (value >= 1024 && value % 1024 === 0) return value / 1024 + "K";
      }
      return text(value);
    }

    // Suggested slider scales only. In particular, a field without a declared
    // max/step must still accept larger or more precise numbers by hand.
    const numericScales = [
      // key, lower/upper bounds, increment, shortcuts
      [/(?:^|-)(?:temperature|temp)$/, 0, 2, 0.01, [0, 0.3, 0.6, 0.8, 1]],
      [/(?:^|-)top-?p$/, 0, 1, 0.01, [0.5, 0.8, 0.9, 0.95, 1]],
      [/(?:^|-)min-?p$/, 0, 1, 0.01, [0, 0.01, 0.05, 0.1, 0.2]],
      [/(?:^|-)top-?k$/, 0, 100, 1, [0, 10, 20, 40, 80]],
      [/^(?:frequency|presence)-penalty$/, -2, 2, 0.01, [-1, 0, 0.5, 1]],
      [/^repeat-penalty$/, 0, 2, 0.01, [1, 1.05, 1.1, 1.2]],
      [/^(?:gpu-memory-utilization|mem-fraction-static)$/, 0, 1, 0.01, [0.5, 0.7, 0.8, 0.9, 0.95]],
      [/(?:^|-)(?:typical|typical-p|p-split|p-min|probability|threshold|ratio|mirostat-lr|adaptive-decay)$/, 0, 1, 0.01, [0, 0.25, 0.5, 0.75, 1]],
      [/^(?:dynatemp-.+|dry-base|dry-multiplier|rope-scale|rope-freq-scale|yarn-.+-factor|top-n-?sigma)$/, 0, 4, 0.01, [0, 0.5, 1, 2]],
      [/^(?:max-concurrency|max-running(?:-requests)?|max-num-seqs|parallel|tp|tp-size|tensor-parallel-size)$/, 1, 16, 1, [1, 2, 4, 8]],
      [/^(?:(?:n-)?u?batch(?:-size)?|prefill-chunk|spec-draft-n-ubatch|max-num-batched-tokens)$/, 1, 8192, 1, [128, 256, 512, 1024, 2048]],
      [/^(?:n-)?predict$/, -2, 32768, 1, [-2, -1, 512, 2048, 8192, 32768]],
      [/^(?:default-)?(?:max-(?:output-|new-|completion-)?tokens|output-tokens|thinking-budget|reasoning-budget)$/, 0, 131072, 1, [128, 512, 2048, 8192, 32768, 131072]],
      [/(?:^|-)threads(?:-|$)/, 1, 64, 1, [1, 2, 4, 8, 16]],
      [/^(?:(?:n-)?gpu-layers(?:-draft)?|spec-draft-ngl)$/, -1, 128, 1, [-1, 0, 16, 32, 64, 999]],
      [/^(?:spec|(?:ngram-)?draft-tokens|num-speculative-tokens|spec-draft-n-(?:min|max))$/, 0, 64, 1, [0, 1, 2, 4, 8]],
      [/-mib$/, 0, 32768, 1, [4096, 8192, 16384, 32768]],
    ];

    function numericSpec(field, raw) {
      const key = (field.key || "").replace(/([a-z])([A-Z])/g, "$1-$2").replaceAll("_", "-").toLowerCase();
      const actual = Number(raw === "" || raw == null || raw === "auto" ? field.default ?? NaN : raw);
      const current = Number.isFinite(actual) ? actual : undefined;
      const scale = numericScales.find(([pattern]) => pattern.test(key));
      const [, low = 0, high = /tokens|context|capacity/.test(key) ? 32768 : 100, increment, choices] = scale || [];
      let presets = choices;
      if (/^(?:port|sshPort)$/.test(field.key)) presets = [];
      else if (field.key === "startupTimeoutMs") presets = [60000, 300000, 600000];
      else if (field.key === "idleUnloadSeconds") presets = [0, 300, 900, 3600];
      else if (field.key === "maxLoadedModels") presets = [0, 1, 2, 4, 8];
      else if (field.key === "maxTokens") presets = [128, 512, 2048, 8192];
      else if (/^(?:(?:max-)?(?:ctx|context)(?:-size|-window|-len|-length)?|n-ctx|max-(?:model|seq)-len|kvmem-budget|kvmem-gen-reserve|kv-capacity|pool-tokens|fit-ctx|yarn-orig-ctx|rope-scaling-original-context)$/.test(key)) {
        presets = field.max < 131072 ? [2048, 4096, 8192, 16384, 32768, 65536]
          : field.max < 4194304 ? [8192, 32768, 131072, 262144, 1048576, 2097152] : [131072, 262144, 1048576, 4194304];
      } else if (!presets && field.max === 1 && (field.min ?? 0) >= 0) presets = [0, 0.25, 0.5, 0.75, 1];
      else if (!presets && field.max != null && field.max <= 16 && (field.min ?? 0) >= 0) presets = [0, 1, 2, 4, 8];

      const min = field.min ?? Math.min(low, current ?? low, Number.isFinite(field.default) ? field.default : low);
      const suggested = scale ? Math.max(high, current ?? 0) : Math.max(high, (current ?? 0) * 2, ...(presets || []));
      const max = field.max ?? (suggested > min ? suggested : min + 1);
      const fractional = max <= 1 || [current, field.min, field.max, field.default].some(n => Number.isFinite(n) && !Number.isInteger(n));
      const step = field.step > 0 ? field.step : field.type === "integer" ? 1 : increment ?? (fractional ? 0.01 : 1);
      const value = Math.max(min, Math.min(max, current ?? min));
      const zeroOk = field.zeroOk === true || field.default === 0;
      const allowed = (n) => {
        if (n === 0 && zeroOk) return true;
        if (!Number.isFinite(n) || n < min || field.max != null && n > field.max || field.type === "integer" && !Number.isInteger(n)) return false;
        return !(field.step > 0) || Math.abs(n / field.step - Math.round(n / field.step)) < 1e-9;
      };
      const shortcuts = new Set((presets ?? [min, max]).filter(allowed));
      if (zeroOk) shortcuts.add(0);
      if (allowed(field.default)) shortcuts.add(field.default);
      if (presets?.length && shortcuts.size < 2) [min, max].filter(allowed).forEach(n => shortcuts.add(n));
      return { min, max, step, value, presets: [...shortcuts].sort((a, b) => a - b) };
    }

    function NumberControl({ field, value, onChange, id, hintId, inheritLabel, disabled = false, deployment = false }) {
      const spec = numericSpec(field, value);
      const readOnly = field.readonly === true || field.readOnly === true, locked = disabled || readOnly;
      const allowAuto = deployment && launchAutoField(field), label = field.label || field.key;
      const placeholder = allowAuto ? t("自动（由引擎决定）") : inheritLabel || (field.default == null ? t("默认") : text(field.default));
      const emptyLabel = deployment ? placeholder : inheritLabel || t("引擎默认值");
      // A pointer drag can emit hundreds of inputs. Keep the thumb, exact value
      // and shortcuts in sync locally; publish just the final value to the draft.
      // Keyboard changes and assistive technology still commit immediately.
      const pointer = React.useRef(null), [preview, setPreview] = React.useState(null);
      const shown = preview ?? (allowAuto && value === "auto" ? "" : text(value));
      const zeroSentinel = deployment && (field.zeroOk || field.default === 0) && field.min > 0 && shown !== "" && Number(shown) === 0;
      const defaultHint = !deployment && !inheritLabel && field.type === "number" && Number.isFinite(field.default) && shown !== "" && Number(shown) !== field.default;
      const begin = (event) => {
        if (locked || event.isPrimary === false || event.button > 0) return;
        pointer.current = { id: event.pointerId, base: text(value) };
        event.currentTarget?.setPointerCapture?.(event.pointerId);
      };
      const slide = (event) => {
        if (locked) return;
        const next = event.target.value;
        if (!pointer.current) return onChange(next);
        pointer.current.next = next;
        setPreview(next);
      };
      const finish = (event, cancel = false) => {
        const drag = pointer.current;
        if (!drag || event.pointerId != null && event.pointerId !== drag.id) return;
        pointer.current = null;
        setPreview(null);
        if (!cancel && !locked && drag.base === text(value) && drag.next != null && drag.next !== drag.base) onChange(drag.next);
      };
      const shortcut = (key, caption, selected, next, title) => h("button", { key, type: "button", title, disabled: locked,
        className: selected ? "is-selected" : "", "aria-pressed": selected, onClick: () => { if (!locked) onChange(next); } }, caption);
      return h("div", { className: "ninfer-number-control" }, h("div", { className: "ninfer-number-row" },
        h("input", { type: "range", className: "ninfer-slider", disabled: locked || spec.min === spec.max, min: spec.min, max: spec.max, step: spec.step, value: preview ?? spec.value,
          onPointerDown: begin, onChange: slide, onPointerUp: finish, onBlur: finish, onLostPointerCapture: finish, onPointerCancel: (event) => finish(event, true),
          "aria-label": t("调整 ") + label, "aria-describedby": hintId, "aria-valuetext": shown || emptyLabel }),
        h("input", { type: "number", id, className: "ninfer-input ninfer-number-input", disabled, readOnly, required: field.required === true && !allowAuto,
          ...(deployment ? { spellCheck: false, autoComplete: "off" } : {}),
          value: shown, min: zeroSentinel ? 0 : field.min, max: field.max, step: field.step ?? (field.type === "integer" ? 1 : "any"),
          onChange: (event) => { if (!locked) onChange(event.target.value); }, placeholder, "aria-describedby": hintId, "aria-label": label })),
        spec.presets.length || allowAuto ? h("div", { className: "ninfer-presets", role: "group", "aria-label": label + t("快捷设置") },
          allowAuto ? shortcut("auto", t("自动"), value === "auto" && preview == null, "", placeholder) : null,
          spec.presets.map(preset => shortcut(preset, compactNumber(preset, field.key), shown !== "" && Number(shown) === preset, String(preset), text(preset))),
          defaultHint ? h("span", { className: "ninfer-field-hint" }, t("默认：{}", compactNumber(field.default, field.key))) : null) : null);
    }

    function Parameter({ controller, modelId, field, draft, modified, edit, onOption, importing=false, inheritProfile=false }) {
      const {key}=field;
      const id=(importing ? "localinfer-import-option-" : "ninfer-option-")+encodeURIComponent(key);
      const bound=boundKeys.has(key) && !endpointModel(draft);
      const prop=key==="port" ? "port" : key==="model" ? "modelPath" : "draftPath";
      const managed=managedKeys.has(key) || field.readonly===true || field.readOnly===true || boundKeys.has(key) && !bound;
      const storage=field.storageKey || key;
      const present=!managed && owns(draft.options,storage);
      const value=bound ? text(draft[prop] || (prop==="modelPath" ? draft.artifactPath : "")) : present ? draft.options[storage] : "";
      const title=field.label || key, hintId=id+"-hint";
      const change=next=>{
        if (managed) return;
        if (bound) {
          const patch={[prop]:next};
          if (prop==="modelPath" && !importing) Object.assign(patch,{artifactPath:next,...(draft.engineType!=="ninfer" ? {sourcePath:next} : {})});
          if (prop==="port" && owns(draft.options,"port")) {patch.options={...draft.options};delete patch.options.port;}
          return edit ? edit(patch) : controller.edit(modelId,patch);
        }
        if (onOption) return onOption(key,next);
        if (field.aliases) return controller.edit(modelId,{options:editedOptions(draft.options,field,next)});
        return controller.editOption(modelId,key,next);
      };
      const inherit = inheritProfile ? t("沿用启动配置") : t("使用默认值（") + defaultText(field) + t("）");
      const onChange=event=>change(event.target.value);
      const multiline=/^(?:chat-template|chat-template-kwargs|grammar|json-schema|mcp-servers-json|webui-config|ui-config|graft|default-graft|thinking-budget-message|reasoning-budget-message)$/.test(key);
      const secret=/(?:^|[-_])(?:api[-_]?key|secret|password|auth[-_]?token|access[-_]?token|hf[-_]?token)$/.test(key);
      let input, note=field.unreported ? t("当前运行时未报告此选项，设置后可能不支持启动。") : "";
      if (managed) {
        note=secret || key==="api-key-file" ? t("认证由 LocalInfer 管理，不能通过启动参数设置。")
          : field.readonly || field.readOnly ? t("此项由运行时管理。")
          : t("此项不是可传入的启动参数，请使用模型与服务、文件或下载入口。");
        input=h("input",{id,className:"ninfer-input",type:"text",value:t("由系统管理"),readOnly:true,"aria-describedby":hintId});
      } else if (bound && key==="port") {
        input=h(NumberControl,{id,field:{...field,type:"number",min:1024,max:65535,step:1},value,hintId,onChange:change});
      } else if (field.flexible) {
        const bare=value===true;
        input=h("div",{className:"li-flex-option"},
          h("label",{className:"ninfer-checkbox"},h("input",{type:"checkbox",checked:bare,onChange:event=>change(event.target.checked ? true : "")}),t("仅传开关")),
          h("input",{type:"text",id,disabled:bare,value:bare?"":text(value),className:"ninfer-input",placeholder:t("参数值"),onChange,spellCheck:false,autoComplete:"off","aria-describedby":hintId}));
      } else if (draft.engineType==="tensorfold" && key==="compact-at") {
        input=h(NumberControl,{id,field:{...field,type:"number",min:0.01,max:1,step:0.01,allowAuto:true},value,
          deployment:true,hintId,onChange:next=>change(next==="" ? "auto" : next)});
      } else if (!bound && (field.choices?.length || field.type === "boolean" || key==="host")) {
        const choices=field.choices?.length ? field.choices : key==="host" ? ["127.0.0.1","::1","0.0.0.0","::"] : [{ value: true, label: t("启用") }, { value: false, label: t("关闭") }];
        const entries=new Map(choices.map(choice=>{
          const item=choice && typeof choice==="object" ? choice : {value:choice};
          return [text(item.value),item.label || text(item.value)];
        }));
        if (value!=="" && !entries.has(text(value))) entries.set(text(value),text(value)+t(" · 当前值"));
        input=h("select",{id,className:"ninfer-input",value:text(value),onChange,"aria-describedby":hintId},
          h("option",{value:""},inherit),[...entries].filter(([key])=>key!=="").map(([key,label])=>h("option",{key,value:key},label)));
      } else if (!bound && field.type==="number") {
        input=h(NumberControl,{field:inheritProfile?{...field,default:undefined}:field,value,id,hintId,onChange:change,inheritLabel:inheritProfile?inherit:undefined});
      } else {
        input=h(multiline?"textarea":"input",{id,className:"ninfer-input"+(multiline?" ninfer-mono":""),
          ...(multiline?{rows:4}:{type:secret?"password":"text"}),value:text(value),onChange,spellCheck:false,autoComplete:"off",
          placeholder:bound?t("绝对路径"):inheritProfile?inherit:t("默认：")+defaultText(field),"aria-describedby":hintId});
      }
      if (field.aliases && field.aliasPrimary!==key) note=t("与 --{} 共用一个值。",field.aliasPrimary);
      const help=[note,field.description || field.hint].filter(Boolean).join(" · ");
      return h("div",{className:"ninfer-parameter","data-option-key":key,"data-modified":Boolean(modified),"data-managed":managed||undefined},
        h("div",{className:"ninfer-parameter-title"},h("label",{htmlFor:id,title:help || key},title),
          present && !bound ? h("button",{type:"button",className:"ninfer-field-reset",onClick:()=>change(""),title:t("恢复此参数的默认值"),"aria-label":t("恢复 ")+title+t(" 的默认值")},t("重置")) : null),
        h("code",{className:"ninfer-parameter-key",title:help || key},"--"+key),input,
        note ? h("span",{className:"ninfer-field-hint",id:hintId},note) : help ? h("details",{className:"li-option-help"},
          h("summary",{"aria-label":t("查看 {} 的说明",title)},t("说明")),h("span",{id:hintId},help))
          : h("span",{className:"ninfer-sr-only",id:hintId},t("留空使用引擎默认值。")));
    }

    function JSONField({ label, value, kind, onChange, hint, idPrefix = "ninfer-json", id = idPrefix + "-" + kind, hintId = id + "-hint", error }) {
      if (error == null) {
        try { parseJSON(value, kind); } catch (cause) { error = cause.message; }
      }
      return h("div", { className: "ninfer-field" }, h("label", { className: "ninfer-field-title", htmlFor: id }, label),
        h("textarea", { id, className: "ninfer-input ninfer-json ninfer-mono", value, onChange: (event) => onChange(event.target.value), rows: 5, spellCheck: false, autoComplete: "off", "aria-invalid": Boolean(error), "aria-describedby": hintId }),
        h("span", { id: hintId, className: error ? "ninfer-field-error" : "ninfer-field-hint" }, error || hint));
    }

    // The draft text is the only source of truth, even while renaming a variable.
    // For a syntax-checked, flat JSON object, read the string tokens in source
    // order: Object.entries(JSON.parse(...)) would silently lose duplicate names.
    function modelEnvRows(value) {
      const tokens = value.match(/"(?:[^"\\]|\\.)*"|[^\s]/g), rows = [];
      for (let i = 1; i < tokens.length - 1; i += 4) {
        if (!tokens[i + 2]?.startsWith('"')) return null;
        rows.push([JSON.parse(tokens[i]), JSON.parse(tokens[i + 2])]);
      }
      return rows;
    }

    function parseModelEnv(value) {
      const env = parseJSON(value, "env");
      if (modelEnvRows(value)?.length !== Object.keys(env).length) throw new Error(t("环境变量名不能重复。"));
      if (Object.values(env).some((item) => item.includes("\0"))) throw new Error(t("环境变量值不能含有空字符。"));
      return env;
    }

    function modelEnvText(rows) {
      return rows.length ? "{\n" + rows.map(([name, value]) => `  ${JSON.stringify(name)}: ${JSON.stringify(value)}`).join(",\n") + "\n}" : "{}";
    }

    const modelSecretName = /(?:^|[-_])(?:key|api[-_]?key|token|secret|pass(?:word|wd|phrase)?|pwd|auth(?:orization)?|credentials?|cookie|bearer)(?:$|[-_])/i;
    const modelSecretArg = (arg, previous) => /^-+[^=]+$/.test(previous || "") && modelSecretName.test(previous) ||
      (/^[^=:\s]+[=:]/.test(arg) && modelSecretName.test(arg.split(/[=:]/, 1)[0])) || /^(?:bearer\s|sk-|hf_)/i.test(arg);

    function ModelListField({ label, value, kind, onChange, hint, disabled = false }) {
      const env = kind === "env", effort = kind === "efforts", prefix = "li-model-" + kind;
      const title = env ? t("环境变量") : effort ? t("可用档位") : t("附加参数");
      const focus = React.useRef(null);
      let rows = null, error = "";
      try {
        if (env) parseModelEnv(value);
        else if (effort) parseReasoning(value);
        else parseJSON(value, kind);
      } catch (cause) { error = cause.message; }
      // Invalid names, collisions and NULs can be fixed in place. Never rebuild
      // malformed JSON or coerce another type to a string on an unrelated edit.
      try {
        const parsed = JSON.parse(value);
        if (env && parsed && typeof parsed === "object" && !Array.isArray(parsed)) rows = modelEnvRows(value);
        if (effort && !error) rows = parsed;
        if (kind === "args" && Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) rows = parsed;
      } catch { /* Keep the raw draft and its validation message. */ }
      const effortId = (row) => typeof row === "string" ? row : row.id;
      const nextId = effort && rows && REASONING_IDS.find((id) => !rows.some((row) => effortId(row) === id));
      const update = (next, index) => {
        if (disabled || !rows) return;
        focus.current = index;
        onChange(env ? modelEnvText(next) : pretty(next));
      };
      const focusRow = (index) => (node) => {
        if (node && focus.current === index) { focus.current = null; node.focus(); }
      };
      const add = () => update([...rows, env ? ["", ""] : effort ? { id: nextId } : ""], rows.length);
      const move = (index, to) => {
        const next = rows.slice();
        next.splice(to, 0, ...next.splice(index, 1));
        update(next, to);
      };
      const renderRow = (row, index) => {
        const number = index + 1, id = prefix + "-" + index;
        const name = env ? row[0] : effort ? effortId(row) : "";
        const item = env ? row[1] : effort ? row.name ?? "" : row;
        const invalidName = env && (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || rows.some(([key], i) => i !== index && key === name));
        const secret = env ? !name || modelSecretName.test(name) : !effort && modelSecretArg(item, rows[index - 1]);
        const change = (replacement) => update(rows.map((entry, i) => i === index ? replacement : entry));
        const effortEntry = effort && typeof row === "string" ? { id: row } : row;
        const control = (action, description, onClick, blocked, icon) => h(Button, { id: id + "-" + action, variant: "ghost", disabled: blocked,
          title: description, "aria-label": description, onClick }, h(Icon, { name: icon, size: 14 }));
        return h("div", { key: index, className: "li-structured-row" },
          h("span", { className: "li-structured-index", "aria-hidden": true }, number),
          h("div", { className: "li-structured-inputs" },
            env ? h("input", { id: id + "-name", ref: focusRow(index), className: "ninfer-input ninfer-mono", value: name, spellCheck: false, autoComplete: "off",
              placeholder: t("变量名"), "aria-label": t("环境变量 {} 的名称", number), "aria-invalid": invalidName, "aria-describedby": prefix + "-hint",
              onChange: (event) => change([event.target.value, item]) }) : null,
            effort ? h("select", { id: id + "-id", ref: focusRow(index), className: "ninfer-input", value: name, "aria-label": t("推理档位 {}", number),
              onChange: (event) => change({ ...effortEntry, id: event.target.value }) }, REASONING_IDS.map((option) => h("option", { key: option, value: option,
                disabled: option !== name && rows.some((entry) => effortId(entry) === option) }, option))) : null,
            h(!secret && /[\r\n]/.test(item) ? "textarea" : "input", { id: id + "-value", ref: !effort && !env ? focusRow(index) : undefined,
              className: "ninfer-input ninfer-mono", type: secret ? "password" : "text", autoComplete: secret ? "new-password" : "off", spellCheck: false, value: item,
              placeholder: env ? t("变量值") : effort ? t("自定义名称（可选）") : t("空字符串"), "aria-describedby": prefix + "-hint", "aria-invalid": !effort && item.includes("\0"),
              "aria-label": env ? t("环境变量 {} 的值", number) : effort ? t("{} 的显示名称", name) : t("附加参数 {}", number),
              onChange: (event) => {
                const value = event.target.value;
                if (!effort) return change(env ? [name, value] : value);
                const next = { ...effortEntry, name: value };
                if (!value) delete next.name;
                change(next);
              } })),
          h("div", { className: "li-structured-actions" },
            !env ? control("up", t("上移{}第 {} 行", title, number), () => move(index, index - 1), index === 0, "chevron") : null,
            !env ? control("down", t("下移{}第 {} 行", title, number), () => move(index, index + 1), number === rows.length, "chevron") : null,
            control("remove", t("移除{}第 {} 行", title, number), () => update(rows.filter((_, i) => i !== index), Math.min(index, rows.length - 2)), effort && rows.length === 1, "trash")));
      };
      if (disabled && kind==="args" && (!rows || rows.length)) return h("div",{className:"li-structured-list"},
        h("span",{className:"ninfer-field-title"},title),
        h("p",{className:"ninfer-field-error",role:"status"},t("此后端不接受附加参数。切回原后端可继续编辑，或清除这些参数。")),
        h(Button,{variant:"ghost",onClick:()=>onChange("[]")},t("清除不兼容参数")));
      return h("fieldset", { className: "ninfer-fieldset li-structured-list", disabled, "aria-label": title },
        h("div", { className: "li-structured-head" }, h("span", { className: "ninfer-field-title" }, title),
          rows ? h("button", { type: "button", id: prefix + "-add", className: "ninfer-button ninfer-button--ghost", ref: focusRow(-1), disabled: disabled || (effort && !nextId), onClick: add },
            env ? t("添加变量") : effort ? t("添加档位") : t("添加参数")) : null),
        h("span", { id: prefix + "-hint", role: error ? "alert" : undefined, className: error ? "ninfer-field-error" : "ninfer-field-hint" },
          error || (disabled ? t("此后端不支持附加参数。") : env ? t("变量名以字母或下划线开头，只能包含字母、数字和下划线。") :
            effort ? t("至少保留一个档位。留空显示档位 ID。") : t("每行一个参数，按顺序传递。空行表示空字符串，无需 shell 引号。"))),
        rows?.map(renderRow),
        h("details", { className: "li-structured-raw" }, h("summary", null, effort ? t("编辑 JSON") : t("编辑 JSON（显示明文）")),
          h(JSONField, { label, kind, value, hint, onChange, error, ...(effort ? { id: "ninfer-reasoning-efforts", hintId: "ninfer-reasoning-hint" } : {}) })));
    }

    function ReasoningEditor({ controller, model, draft }) {
      let efforts = [], error = "";
      try { efforts = parseReasoning(draft.reasoningEffortsText); } catch (cause) { error = cause.message; }
      const current = draft.defaultReasoningEffort, missing = Boolean(current && !efforts.some((item) => item.id === current));
      return h("details", { className: "ninfer-config-group" },
        h("summary", null, h("span", null, t("推理档位")), h("span", { className: error || missing ? "ninfer-field-error" : "ninfer-group-count" }, error || missing ? t("请检查档位") : efforts.length + t(" 档")), h(Icon, { name: "chevron", size: 13, className: "ninfer-disclosure" })),
        h("div", { className: "li-structured-reasoning ninfer-config-group-body" },
          h(ModelListField, { kind: "efforts", label: t("可用档位 · JSON 数组"), value: draft.reasoningEffortsText,
            hint: t('使用 {"id":"medium","name":"均衡"} 自定义名称。'), onChange: (reasoningEffortsText) => controller.edit(model.id, { reasoningEffortsText }) }),
          h("div", { className: "ninfer-field" }, h("label", { className: "ninfer-field-title", htmlFor: "ninfer-reasoning-mode" }, t("控制方式")), h("select", { id: "ninfer-reasoning-mode", className: "ninfer-input", value: draft.reasoningMode || "engine", onChange: (event) => controller.edit(model.id, { reasoningMode: event.target.value }) }, [["engine", t("引擎原生档位")], ["toggle", t("思考开关")], ["template", t("模板提示词 · 社区")], ["none", t("不发送思考参数")]].map(([id, label]) => h("option", { key: id, value: id }, label))),
            h("label", { className: "ninfer-field-title", htmlFor: "ninfer-reasoning-default" }, t("默认推理档位")), h("select", { id: "ninfer-reasoning-default", className: "ninfer-input", value: current, disabled: Boolean(error), "aria-invalid": missing, "aria-describedby": missing && !error ? "li-model-default-error" : undefined, onChange: (event) => controller.editReasoningDefault(model.id, event.target.value) }, h("option", { value: "" }, t("由引擎决定")),
              missing ? h("option", { value: current, disabled: true }, current) : null, efforts.map((effort) => h("option", { key: effort.id, value: effort.id }, effort.name ? effort.name + " · " + effort.id : effort.id))),
            missing && !error ? h("span", { id: "li-model-default-error", className: "ninfer-field-error", role: "alert" }, t("默认推理档位须包含在可用档位中。")) : null,
            /qwen3[. _-]?8/i.test(model.id + " " + model.name) ? h(Button, { variant: "ghost", disabled: Boolean(error), onClick: () => { controller.edit(model.id, { reasoningEffortsText: pretty(["none", "low", "medium", "xhigh"].map((id) => ({ id }))) }); controller.editReasoningDefault(model.id, "medium"); } }, t("使用 Qwen3.8 默认四档")) : null,
            model.reasoningSupport ? h("span", { className: "ninfer-field-hint" }, text(model.reasoningSupport)) : null)));
    }

    function RPCTargets({ controller, state, model, draft }) {
      if (draft.engineType !== "llamacpp" || endpointModel(draft)) return null;
      const rpc = state.data?.cluster?.rpc, ready = Boolean(rpc?.clientSupported && rpc?.serverPath);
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
             hint: t("只监听远端环回地址。保存后在下次加载时生效。"), onChange: (port) => onChange({ port }) }),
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

    function LaneContextsEditor({ lanes = [], onChange, count, maxTokens, poolTokens, disabled }) {
      const title = t("每通道上下文上限"), ceiling = maxTokens || MAX_LANE_TOKENS;
      const resize = (size) => {
        const fairShare = poolTokens && size ? Math.floor(poolTokens / size) : maxTokens;
        const initialLimit = fairShare > 0 ? Math.min(ceiling, fairShare) : "";
        onChange(Array.from({ length: size }, (_, index) => lanes[index] ?? initialLimit));
      };
      return h("fieldset", { className: "ninfer-fieldset localinfer-lane-contexts", disabled, "aria-label": title },
        h("div", { className: "localinfer-lane-head" },
          h("div", null, h("h4", null, title), h("p", { className: "ninfer-field-hint" }, t("LocalInfer 网关按通道的 token 上限准入请求。恢复默认会清除这些自定义上限。"))),
          lanes.length ? h(Button, { variant: "ghost", onClick: () => onChange([]) }, t("使用默认")) : null),
        count ? h("div", { className: "localinfer-lane-head" },
          h("span", { className: "ninfer-muted" }, t("配方并行数 · {}", count), maxTokens ? " · " + t("上下文上限 {} tokens", maxTokens) : "",
            poolTokens ? " · " + t("共享 KV 池 {} tokens", poolTokens) : ""),
          lanes.length !== count ? h(Button, { disabled: count > MAX_LANES, onClick: () => resize(count) },
            lanes.length ? t("调整为 {} 个通道", count) : t("自定义通道上限")) : null)
          : h("label", { className: "ninfer-field localinfer-lane-count" }, h("span", { className: "ninfer-field-title" }, t("网关通道数")),
            h("select", { className: "ninfer-input", value: lanes.length, "data-lane-count": true, onChange: (event) => resize(Number(event.target.value)) },
              h("option", { value: 0 }, t("默认")), Array.from({ length: MAX_LANES }, (_, index) => h("option", { key: index + 1, value: index + 1 }, index + 1)))),
        lanes.length ? h("div", { className: "localinfer-lane-grid" }, lanes.map((value, index) => {
          const numeric = positiveInteger(value), label = t("通道 {} · tokens", index + 1);
          return h("label", { key: index, className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, label),
            h("input", { className: "ninfer-input", type: "number", min: 1, max: ceiling, step: 1, value,
              "data-lane-context": index, "aria-invalid": numeric === null || numeric > ceiling,
              onChange: (event) => {
                const raw = event.target.value;
                onChange(lanes.map((limit, lane) => lane === index ? positiveInteger(raw) ?? raw : limit));
              } }));
        })) : null);
    }

    const useParameterMemo = React.useMemo || ((compute) => compute());
    const optionText = (value) => text(value).toLowerCase().replaceAll("_", "-");

    // A common group is an ordering decision, not an allowlist. Each slot
    // promotes at most one spelling; all the other flags remain accessible.
    const parameterTitles=translatedLabels({
      "n-predict":"单次输出上限",predict:"单次输出上限",temperature:"温度",temp:"温度","top-p":"Top P","top-k":"Top K","min-p":"Min P",
      "max-new":"单次输出上限","repeat-penalty":"重复惩罚","frequency-penalty":"频率惩罚","presence-penalty":"存在惩罚",
      "thinking-reserve":"思考预留 token 数","compact-keep":"压缩后保留的 token 数","compact-at":"压缩阈值（auto 或 0–1）",
      "drafter-bits":"草稿量化位数",profile:"运行配置",device:"设备",segments:"分段数","idle-unload":"空闲卸载时间",
      "keep-warm":"保持预热","max-inflight":"最大在途请求数","max-inflight-per-key":"每个密钥的在途请求数",
      "requests-per-second":"每秒请求数","request-burst":"突发请求数","max-connections":"最大连接数",
      "max-connections-per-address":"单地址连接上限","prompt-seed":"提示词种子","loop-guard":"循环检测",
      "loop-guard-stop":"检测到循环时停止","log-json":"JSON 日志","model-id":"公开模型 ID",
    });
    const commonArguments = [
      ["ctx-size","max-context","context","max-model-len","context-length","context-size"],
      ["parallel","max-concurrency","max-running","max-running-requests","max-num-seqs"],
      ["pool-tokens","kv-capacity"],
      ["max-tokens","default-max-tokens","n-predict","predict","max-new"],
      ["temp","temperature"], ["top-p"], ["top-k"], ["min-p"],
      ["n-gpu-layers","gpu-layers","gpu-memory-utilization","mem-fraction-static","tensor-parallel-size","tp-size","tp"],
      ["spec-type","spec","thinking","reasoning-effort","kv-cache-dtype"],
    ];
    const parameterAliases = {
      "ctx-size":"上下文 窗口 context context length", "max-context":"上下文 context length", context:"上下文 ctx-size",
      "default-max-tokens":"生成上限 输出上限 max tokens", "n-predict":"生成上限 输出上限 max tokens", "max-tokens":"生成上限 输出上限",
      parallel:"并发 槽位 slots concurrency", "max-concurrency":"并发 槽位 parallel", "pool-tokens":"共享池 KV pool",
      temp:"温度 temperature", temperature:"温度 temp", "top-p":"核采样 top p", "top-k":"采样 top k", "min-p":"采样 min p",
      "n-gpu-layers":"GPU 卸载 offload ngl", "gpu-layers":"GPU 卸载 offload ngl", "flash-attn":"闪速注意力 flash attention",
      "spec-type":"推测解码 MTP DFlash speculative decoding", spec:"推测解码 MTP DFlash speculative decoding",
      "cache-type-k":"K 缓存 精度 kv cache", "cache-type-v":"V 缓存 精度 kv cache", "kv-dtype":"KV 缓存 量化精度",
    };
    const boundKeys = new Set(["model","spec-draft-model","model-draft","port"]);
    const managedKeys = new Set(["model-url","docker-repo","hf-repo","hf-file","hf-token","spec-draft-hf","hf-repo-draft",
      "mmproj-url","api-key","api-key-file","models-dir","models-preset","models-autoload","no-models-autoload","list-devices"]);
    function visualGroup(field, deployment) {
      if (deployment) return field.group || "其他参数";
      const key=field.key;
      if (managedKeys.has(key) || boundKeys.has(key)) return "托管参数";
      if (field.unreported) return "当前运行时未报告";
      if (field.group && !["引擎参数","运行时扩展"].includes(field.group)) return field.group;
      if (/^(?:temp(?:erature)?|top-|min-p|seed|dynatemp|greedy|repeat-|frequency-|presence-|sampl|penalty-|dry-)/.test(key)) return "采样";
      if (/^(?:kv|context|cache-|prompt-cache|prefill|vram|pool-|compact-|gpu-headroom|host-pool)/.test(key)) return "上下文与 KV";
      if (/^(?:no-)?(?:think|reason|chat-template|jinja)/.test(key)) return "思考与模板";
      if (/^(?:no-)?(?:draft|spec|mtp|ngram|num-specul)/.test(key)) return "推测解码";
      if (/^(?:vision|image-|audio|video-|mmproj|media)/.test(key)) return "视觉与媒体";
      if (/^(?:device|gpu|tp|threads|cpu|dtype|backend|quantization|tensor-|expert-|ple-)/.test(key)) return "计算与设备";
      return field.group || "其他参数";
    }
    function parameterGroups(fields, deployment=false) {
      const keyed = new Map(fields.map(field=>[optionText(field.key),field]));
      const priority = new Map();
      for (const aliases of commonArguments) {
        const candidate=aliases.map(key=>keyed.get(key)).find(field=>field && !field.readonly && !field.unreported && !field.readOnly);
        if (candidate && priority.size<8) priority.set(candidate.key,priority.size);
      }
      const groups = new Map();
      if (priority.size) groups.set("常用参数",[]);
      for (const field of fields) {
        const ordinary=visualGroup(field,deployment);
        const name=priority.has(field.key) ? "常用参数" : ordinary==="常用参数" ? "其他参数" : ordinary;
        if (!groups.has(name)) groups.set(name,[]);
        const key=optionText(field.key);
        const searchText = [field.key,field.label,t(field.label || ""),field.hint,field.description,field.group,t(field.group || ""),
          t(name),t(ordinary),owns(parameterAliases,key) ? parameterAliases[key] : "",key.replaceAll("-"," "),field.extension ? t("运行时扩展") : ""].map(optionText).join("\n");
        groups.get(name).push({field,searchText});
      }
      groups.get("常用参数")?.sort((a,b)=>priority.get(a.field.key)-priority.get(b.field.key));
      return groups;
    }

    function parameterChanged(field, values, saved) {
      if (field.aliases && field.key!==field.aliasPrimary) return false;
      const key=field.storageKey || field.key;
      const current=values?.[key], previous=saved?.[key];
      if (current===previous) return false;
      if (current==null || current==="" || previous==null || previous==="") return true;
      if (["integer","number"].includes(field.type)) return Number(current)!==Number(previous);
      if (field.type==="boolean") return text(current)!==text(previous);
      return true;
    }

    // The editor owns the entire draft, independently of which controls are
    // mounted. Filtering and disclosure never change validation or submission.
    function ParameterGroups({ fields, values, saved, deployment = false, importing = false, memory, scope, renderField }) {
      const [filter, setFilter] = React.useState({ query: "", group: "", changed: false });
      const [expanded, setExpanded] = React.useState(()=>memory?.get(scope) || {});
      const [overrides, setOverrides] = React.useState({});
      // Keep only disclosure state for this object during the workspace
      // session. No query, parameter values, credentials or launch approvals.
      React.useEffect(()=>{
        if (!memory || !scope) return;
        if (Object.keys(expanded).length) memory.set(scope,expanded); else memory.delete(scope);
        if (memory.size>64) memory.delete(memory.keys().next().value);
      },[memory,scope,expanded]);
      const search = React.useRef(null);
      const update = (patch) => { setFilter((previous) => ({ ...previous, ...patch })); setOverrides({}); };
      const clear = () => { update({ query: "", group: "", changed: false }); search.current?.focus(); };
      const groups = useParameterMemo(() => parameterGroups(fields,deployment), [fields, deployment, uiLanguage, englishMessages]);
      const group = groups.has(filter.group) ? filter.group : "";
      const needle = optionText(filter.query.trim().replace(/^--/, ""));
      const terms=needle.split(/\s+/).filter(Boolean);
      const filtered = Boolean(group || needle || filter.changed);
      const matches = [];
      const changedKeys=new Set();
      let count = 0, edits = 0;
      for (const [name, items] of groups) {
        const visible = [];
        let changed = 0;
        for (const { field, searchText } of items) {
          const modified = parameterChanged(field,values,saved);
          if (modified) {edits++;changedKeys.add(field.key);}
          if (group && name !== group || filter.changed && !modified || !terms.every(term=>searchText.includes(term))) continue;
          visible.push(field);
          if (modified) changed++;
        }
        if (!visible.length) continue;
        count += visible.length;
        matches.push({ name, visible, changed });
      }
      const lazy = fields.length > 50;
      const opened = filtered ? overrides : expanded, setOpened = filtered ? setOverrides : setExpanded;
      const display = mode => {
        if (mode==="common") {
          setExpanded({});setOverrides({});setFilter({query:"",group:"",changed:false});
        } else setOpened(Object.fromEntries(matches.map(({name})=>[name,mode==="all"])));
      };
      const sections = matches.map(({ name, visible, changed }) => {
        const initial = filtered || name === "常用参数";
        const open = owns(opened, name) ? opened[name] : initial;
        return h("details", { key: name, className: "ninfer-config-group ninfer-parameter-group", "data-parameter-group":name,
          "data-common":name==="常用参数", "aria-label": t(name), open,
          onToggle: (event) => {
            const next = event.currentTarget.open;
            if (next !== open) setOpened((previous) => ({ ...previous, [name]: next }));
          } },
          h("summary", null, h("span", null, t(name)), changed ? h("span", { className: "li-edited" }, t("已修改 {} 项", changed)) : null,
            h("span", { className: "ninfer-group-count" }, visible.length + t(" 项")), h(Icon, { name: "chevron", size: 13, className: "ninfer-disclosure" })),
          open || !lazy ? h("div", { className: "ninfer-parameter-grid ninfer-config-group-body" }, visible.map(field=>renderField(field,changedKeys.has(field.key)))) : null);
      });
      return h(React.Fragment, null,
        h("div", { className: "ninfer-filterbar" }, h("label", { className: "ninfer-search" }, h(Icon, { name: "search", size: 16 }),
          h("input", { ref: search, type: "search", "aria-label": deployment ? t("搜索启动参数") : importing ? t("搜索导入参数") : t("搜索引擎参数"), placeholder: t("搜索参数名称、说明或 CLI 键…"),
            value: filter.query, onChange: (event) => update({ query: event.target.value }), onKeyDown: (event) => {
              if (event.key==="Enter" && !event.nativeEvent?.isComposing) event.preventDefault();
              if (event.key === "Escape" && !event.nativeEvent?.isComposing && (filter.query || filtered)) { event.preventDefault(); clear(); }
            } })),
          h("select", { className: "ninfer-input ninfer-group-select", "aria-label": t("筛选参数分组"), value: group, onChange: (event) => update({ group: event.target.value }) },
            h("option", { value: "" }, t("所有分组")), [...groups].map(([name, items]) => h("option", { key: name, value: name }, `${t(name)} (${items.length})`)))),
        h("div", { className: "ninfer-filter-count li-field-filter" },
          h("span", { role: "status" }, filtered ? t("匹配 {} / {} 项参数", count, fields.length) : t("共 {} 项参数",fields.length)),
          fields.length ? h("div",{className:"li-parameter-disclosures",role:"group","aria-label":t("参数分组显示")},
            [["common",t("仅展开常用")],["all",t("全部展开")],["none",t("全部收起")]].map(([key,label])=>
              h("button",{type:"button",className:"li-preset-link",key,"data-parameter-display":key,disabled:key!=="common" && !count,
                onClick:()=>display(key)},label))) : null,
          edits || filter.changed ? h("button", { type: "button", className: "li-preset-link", "aria-pressed": filter.changed,
            onClick: () => update({ changed: !filter.changed }) }, t("仅看修改（{}）", edits)) : null,
          filtered || filter.query ? h("button", { type: "button", className: "li-preset-link", onClick: clear }, t("清除筛选")) : null),
        !count ? h("div", { className: "ninfer-empty ninfer-empty--small" }, fields.length ? t("没有匹配的参数，试试其他关键词。") : t("服务端尚未提供引擎参数 schema。"))
          : deployment ? h("div", { className: "localinfer-deploy-launch-fields" }, sections) : sections);
    }

    function ParameterDisclosure({label,count,children,modified}) {
      return h("details",{className:"ninfer-config-group li-parameter-disclosure"},
        h("summary",null,h("span",null,label),modified?h("span",{className:"li-edited"},t("修改尚未保存")):null,
          count ? h("span",{className:"ninfer-group-count"},count+t(" 项")) : null,
          h(Icon,{name:"chevron",size:13,className:"ninfer-disclosure"})),
        h("div",{className:"ninfer-config-group-body"},children));
    }

    function Parameters({ controller, state, model, entry }) {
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
      const rawSchema = useParameterMemo(()=>modelSchema(state.data,model,draft.engineType,draft),
        [model.schema,model.engineType,model.options,model.remoteTuningKeys,model.engineRuntimeId,model.enginePath,model.resolvedRuntime?.id,ssh,
          draft.engineType,draft.nodeId,draft.connectMode,draft.engineRuntimeId,draft.enginePath,state.data?.schema,state.data?.schemas,state.data?.backends,state.data?.runtimes]);
      const schema = useParameterMemo(() => {
        const remoteKeys = ssh && Array.isArray(model.remoteTuningKeys) ? new Set(model.remoteTuningKeys) : null;
        // A reset persisted extension must remain searchable until saved.
        const options = draft.engineType===entry.base?.engineType ? {...entry.base.options,...draft.options} : draft.options;
        return schemaFor(rawSchema,options).filter(field=>!remoteKeys || remoteKeys.has(field.key));
      }, [rawSchema, draft.options, draft.engineType,entry.base,ssh,model.remoteTuningKeys,uiLanguage,englishMessages]);
      const changed = dirty(entry), busy = busyForTarget(state, model.id);
      const scriptLocked = launchLocked(state.launchEditors[model.id]);
      const disabled = Boolean(busy) || scriptLocked;
      const choice=presetChoice(state,model.id);
      const projected = value=>({...value?.options,...(!ssh && !endpointModel(draft) ? {
        port:value?.port,model:value?.modelPath || value?.artifactPath,"spec-draft-model":value?.draftPath,"model-draft":value?.draftPath} : {})});
      return h("div", { className: "ninfer-parameters" },
        scriptLocked ? h("div",{className:"li-parameter-origin",role:"status"},
          t("启动脚本还有未解析的修改。请先同步参数或撤销脚本修改。"),
          h(Button,{variant:"ghost",onClick:()=>controller.openModel(model.id,"script")},t("启动脚本"))) : null,
        h("fieldset", { disabled, className: "ninfer-fieldset" },
          h("section", { className: "ninfer-section li-options", "aria-labelledby": "ninfer-options-title" },
            h("div", { className: "ninfer-section-head" },h("h3",{id:"ninfer-options-title"},t("引擎参数")),
              h("span",{className:"ninfer-muted"},currentBackend.name || draft.engineType),
              !ssh ? h(Button,{variant:"ghost",onClick:()=>controller.resetOptions(model.id)},t("恢复应用默认")) : null),
            choice && !deploymentKey(model) ? h("div",{className:"li-parameter-origin"},
              h("span",null,t("正在编辑手动参数。当前启动方式：{}。",choiceName(choice))),
              h(Button,{variant:"ghost",disabled:waitingForChoice(state,model.id),onClick:()=>controller.selectCardPreset(model.id,false,manualChoice)},t("改用手动参数"))) : null,
            !ssh && (local && localDeviceTarget(model) || draft.deviceBinding) ? h(DeviceAssignment, { data: state.data, controller, draft, model, schema, disabled,
              onChange: patch => controller.edit(model.id, patch) }) : null,
            h(ParameterGroups,{key:model.id+":"+draft.engineType,scope:"model:"+model.id+":"+draft.engineType,memory:controller.parameterMemory,fields:schema,values:projected(draft),saved:projected(entry.base),
              renderField:(field,modified)=>h(Parameter,{key:field.key,controller,modelId:model.id,field,draft,modified})})),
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
              !endpointModel(draft) && ["avalon","tensorfold"].includes(draft.engineType) ? h(PathField,{label:t("草稿模型路径"),name:"draftPath",hint:t("推测解码使用的草稿模型，可留空"),value:draft.draftPath,onChange:draftPath=>controller.edit(model.id,{draftPath})}) : null,
              local && (ggufBackend(draft.engineType) || draft.engineType==="basalt") ? h(PathField,{label:t("Engram 路径"),name:"parameterEngramPath",value:draft.engramPath,onChange:engramPath=>controller.edit(model.id,{engramPath})}) : null,
              !endpointModel(draft) ? h(PathField, { label: t("服务端口"), name: "port", type: "number", hint: t("保存并重新加载后生效"), value: draft.port, onChange: port=>{const options={...draft.options};delete options.port;controller.edit(model.id,{port,options});} }) : null,
              h(RPCTargets, { controller, state, model, draft }),
               local ? h(BindingReview, { controller, data: state.data, target, inspection, id: "localinfer-binding-model", engineType: draft.engineType,
                 disabled, onSuggest: chooseEngine, onApply: model.deploymentId ? null : applyHistory }) : null)),
          h(ParameterDisclosure,{label:t("每通道上下文上限"),count:draft.laneContexts?.length,modified:laneContextsChanged(entry)},
            h(LaneContextsEditor, { lanes: draft.laneContexts, onChange: (laneContexts) => controller.edit(model.id, { laneContexts }) })),
          !ssh ? h(ReasoningEditor, { controller, model, draft }) : null,
          !ssh ? h("details", { className: "ninfer-advanced" }, h("summary", null, h("span", null, t("高级扩展"), h("span", { className: "ninfer-muted" }, t("环境变量与附加命令行参数"))), h(Icon, { name: "chevron", size: 14, className: "ninfer-disclosure" })),
            h("div", { className: "ninfer-advanced-body" },
              h(ModelListField, { label: t("环境变量 · JSON 对象"), kind: "env", value: draft.envText, onChange: (value) => controller.edit(model.id, { envText: value }), hint: t('值须为字符串，例如 {"CUDA_VISIBLE_DEVICES": "0"}。') }),
              h(ModelListField, { label: t("附加参数 · JSON 数组"), kind: "args", disabled: currentBackend.localOnly && !endpointModel(draft), value: draft.extraArgsText, onChange: (value) => controller.edit(model.id, { extraArgsText: value }), hint: t('每个参数单独一项，例如 ["--新参数", "值"]。无需 shell 引号。') }))) : null,
          h("div", { className: "ninfer-save-footer", "data-dirty": changed }, h("span", { role: "status", className: state.actionError || keyReview ? "ninfer-field-error" : changed ? "li-edited" : "ninfer-muted" },
            state.actionError || (keyReview ? KEY_RECONFIRM.ENDPOINT_KEY_RECONFIRM_REQUIRED : changed ? t("修改尚未保存") : t("配置已同步"))),
            h(Button, { variant: "ghost", disabled: !changed, onClick: () => controller.discard(model.id) }, t("撤销修改")),
            h(Button, { variant: "primary", disabled: !changed || keyReview || Boolean(deviceAssignmentError(draft, state.data, model)), onClick: () => controller.save(model.id) }, busy?.type === "save" && busy.id === model.id ? t("保存中…") : t("保存配置")))));
    }

    // A picker selection describes the *next* launch. Only credit the preset the
    // host reports running, with a uniquely identifiable, still saved version.
    function testPresets(model) {
      const rows = savedPresets(model.launchPresets);
      return rows.filter(row => !row.stale && variantNameValid(row.name) && typeof row.updatedAt === "string" &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(row.updatedAt) && Number.isFinite(Date.parse(row.updatedAt)) &&
        !rows.some(other => other !== row && (other.name === row.name || other.updatedAt === row.updatedAt)));
    }

    function activeTestPreset(model, saved) {
      const loaded = model?.loadedModel;
      if (!isRunning(model) || !model.startedAt || !model.launchPreference?.identity || !model.activeLaunchPreset || model.activeLaunchMode ||
          model.external || deploymentKey(model) || endpointModel(model) || !instanceWeight(model) || !loaded || endpointModel(loaded) ||
          taskTarget({ ...loaded, launchPreference: model.launchPreference }) !== taskTarget(model)) return null;
      // A live status delta can precede the catalog snapshot for a new process.
      if (loaded.processIdentity && (loaded.processIdentity.pid !== model.pid || loaded.processIdentity.birth !== model.processBirth)) return null;
      return (saved || testPresets(model)).find(row => row.name === model.activeLaunchPreset);
    }

    function testComparison(previous, output, instance, model, preset) {
      // Reuse the existing last result for exact input equality. Keep no prompt,
      // response, paths, preset labels, scripts or open-ended metrics in history.
      const prior = previous?.comparison?.instance === instance && previous.result.prompt === output.prompt &&
        previous.result.maxTokens === output.maxTokens ? previous.comparison : null;
      const { elapsedMs, firstTokenMs, promptTokens, completionTokens, finishReason, route, provider, model: id } = output.metrics;
      const native = route === "dsh-native-provider";
      if (!preset || !output.text.trim() || (native ? provider !== "localinfer" || id !== model.id : route != null || provider != null || id != null) ||
          !["stop", "length", "max-tokens"].includes(finishReason) || !Number.isSafeInteger(promptTokens) || promptTokens < 1 ||
          !Number.isSafeInteger(completionTokens) || completionTokens < 1 || completionTokens > output.maxTokens ||
          !Number.isFinite(elapsedMs) || elapsedMs <= 0 || elapsedMs > Number.MAX_SAFE_INTEGER || completionTokens * 1000 / elapsedMs > Number.MAX_SAFE_INTEGER) {
        return { ...(prior || { instance, rows: [] }), skipped: true };
      }
      const saved = testPresets(model);
      const matches = prior && prior.native === native && prior.promptTokens === promptTokens &&
        prior.completionTokens === completionTokens && prior.finishReason === finishReason;
      const rows = matches ? prior.rows.filter(row => saved.some(p => p.updatedAt === row.version)) : [];
      const version = preset.updatedAt, index = rows.findIndex(row => row.version === version);
      const first = Number.isFinite(firstTokenMs) && firstTokenMs >= 0 && firstTokenMs <= elapsedMs ? firstTokenMs : null;
      const samples = [...(rows[index]?.samples || []).slice(-4), { elapsedMs, first }];
      rows[index < 0 ? rows.length : index] = { version, samples };
      return { instance, native, promptTokens, completionTokens, finishReason, rows };
    }

    function testMedian(values) {
      values.sort((a, b) => a - b);
      const middle = Math.floor(values.length / 2);
      return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
    }

    function testAdvice(rows) {
      if (rows.length > 2 && rows.some(row => row.count < 3)) {
        return t("以下预设的样本不足 3 次：{}。请补测，或清空后只比较两个预设。", rows.filter(row => row.count < 3).map(row => row.name).join(", "));
      }
      if (rows.length < 2 || rows.some(row => row.count < 3)) return t("用两个已保存的预设分别启动此模型，保持提示词和生成上限不变，每个预设手动测试至少 3 次。");
      const [fast, next, ...others] = [...rows].sort((a, b) => a.ms - b.ms);
      if (fast.ms > next.ms * 0.9 || rows.some(row => row.max - row.min > row.ms * 0.2) || [next, ...others].some(row => fast.max >= row.min)) {
        return t("耗时差距小或波动较大，暂不建议切换。可在相同负载下交替复测。");
      }
      return t("若优先考虑总耗时，可复测「{}」：本组耗时中位数比「{}」低约 {}%。", fast.name, next.name, Math.round(100 * (1 - fast.ms / next.ms)));
    }

    function TestComparison({ controller, state, model, test, previous }) {
      const instance = state.data?.studioLive?.instance;
      if (!instance || !model.launchPreference?.identity || endpointModel(model) || deploymentKey(model) || !instanceWeight(model)) return null;
      const group = test?.comparison?.instance === instance ? test.comparison : null;
      const saved = group?.rows.length ? testPresets(model) : [], title = t("预设实测对照 · 仅本次会话");
      const rows = (group?.rows || []).flatMap(({ version, samples }) => {
        const preset = saved.find(row => row.updatedAt === version);
        if (!preset) return [];
        const times = samples.map(s => s.elapsedMs);
        return [{ version, name: preset.name, count: times.length, min: Math.min(...times), max: Math.max(...times), ms: testMedian(times),
          rate: testMedian(times.map(ms => group.completionTokens * 1000 / ms)),
          first: samples.every(s => s.first != null) ? testMedian(samples.map(s => s.first)) : null }];
      });
      const fmt = rows.length ? new Intl.NumberFormat(uiLocale(), { maximumFractionDigits: 2 }) : null;
      return h("section", { className: "li-test-compare", "aria-label": title },
        h("div", { className: "ninfer-section-head" }, h("h4", null, title),
          rows.length ? h(Button, { variant: "ghost", onClick: () => controller.clearTestComparison(model.id, test) }, t("清空对照")) : null),
        group?.skipped ? h("p", { className: "ninfer-field-hint" }, t("上次结果未计入。只计入可确认运行预设、输出和计时的成功测试。")) : null,
        rows.length ? h(React.Fragment, null,
          h("p", { className: "ninfer-field-hint" }, t("上次提交的提示词 · 上限 {} · 输入 {} / 输出 {} Token · 每个预设最近 5 次的中位数", test.result.maxTokens, group.promptTokens, group.completionTokens)),
          h("div", { className: "localinfer-table-scroll", tabIndex: 0, role: "region", "aria-label": title },
            h("table", { "aria-label": title }, h("thead", null, h("tr", null,
              [t("预设"), t("样本数"), t("耗时 / ms"), t("耗时范围 / ms"), t("首 Token / ms"), t("请求速度 / tok/s")].map(label => h("th", { key: label, scope: "col" }, label)))),
              h("tbody", null, rows.map(row => h("tr", { key: row.version }, h("th", { scope: "row" }, row.name), h("td", null, row.count),
                h("td", null, fmt.format(row.ms)), h("td", null, fmt.format(row.min) + "–" + fmt.format(row.max)),
                h("td", null, row.first == null ? "—" : fmt.format(row.first)), h("td", null, fmt.format(row.rate))))))),
          h("p", { className: "ninfer-field-hint" }, t("请求速度为输出 Token 数除以请求耗时，不是纯解码速度。缓存和负载会影响结果，不代表回复质量。"))) : null,
        h("p", { role: "status" }, rows.length && (previous || group.skipped || state.liveError || !activeTestPreset(model, saved))
          ? t("仅显示以往测试。请确认运行预设和输入后再复测。") : testAdvice(rows)),
        h("p", { className: "ninfer-field-hint" }, t("仅保留最近一组；提示词、上限、请求路径、输入输出 Token 数或结束原因改变时重新统计。")));
    }

    function TestPanel({ controller, state, model, target, drafts }) {
      const [{ prompt = t("请用一句话介绍你自己。"), maxTokens = "128" }, edit] = useTaskDraft(drafts, "test:" + target);
      const request = state.tests[model.id], pending = Boolean(request?.pending);
      const test = request?.target === target ? request : null, result = !pending && test?.result;
      const invalid = testInputError(prompt, maxTokens);
      const unavailable = model.enabled === false && !localActivation(model) ? t("请打开模型并勾选「纳入计划」。")
        : !isRunning(model) ? endpointModel(model) ? t("请先连接服务，再发送测试请求。") : t("请先加载模型，再发送测试请求。")
        : state.busy || controller.busyFor?.(model.id) ? t("操作进行中，请稍后再试。") : "";
      const previous = result && (test.error || result.prompt !== prompt.trim() || result.maxTokens !== Number(maxTokens));
      return h("section", { className: "ninfer-test", "aria-label": t("模型试运行") },
        h("label", { className: "ninfer-field", htmlFor: "ninfer-prompt" }, h("span", { className: "ninfer-field-title" }, t("提示词")),
          h("textarea", { id: "ninfer-prompt", className: "ninfer-input ninfer-prompt", value: prompt, onChange: (event) => edit({ prompt: event.target.value }),
            rows: 4, disabled: pending, maxLength: 1000000, placeholder: t("输入一条提示词…"), "aria-describedby": "ninfer-test-hint" })),
        h("div", { className: "ninfer-test-toolbar" }, h("div", { className: "ninfer-token-limit" }, h("label", { htmlFor: "ninfer-test-max-tokens" }, t("生成上限")),
          h(NumberControl, { field: { key: "maxTokens", label: t("最大生成 Token 数"), min: 1, max: 32768, step: 1, default: 128 },
            id: "ninfer-test-max-tokens", value: maxTokens, onChange: (value) => edit({ maxTokens: value }), disabled: pending, hintId: "ninfer-test-hint" })),
          pending ? h(Button, { onClick: () => controller.cancelTest(model.id), variant: "ghost" }, t("取消等待")) : null,
          h(Button, { icon: "play", variant: "primary", disabled: Boolean(unavailable || pending || invalid), "aria-describedby": "ninfer-test-hint",
            onClick: () => controller.test(model.id, prompt, maxTokens) }, pending ? t("生成中…") : t("发送测试"))),
        h("p", { id: "ninfer-test-hint", className: invalid ? "ninfer-field-error" : "ninfer-muted", role: "status" }, invalid || unavailable || t("验证所选服务的输出与生成速度。")),
        test?.error && !invalid ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: test.error })) : null,
        pending ? h("div", { className: "ninfer-wait", role: "status" }, h("progress", { "aria-label": t("生成中…") }), t("正在等待模型响应…")) : null,
        !pending ? h(TestComparison, { controller, state, model, test, previous }) : null,
        result ? h("div", { className: "ninfer-result", "data-test-result": result.id },
          h("div", { className: "ninfer-section-head", role: "status" }, h("h3", null, previous ? t("上次成功的结果") : t("模型输出"), " · ", result.name),
            h("span", { className: "ninfer-muted" }, (test.elapsed / 1000).toFixed(2) + t(" 秒"))),
          previous ? h("details", { className: "ninfer-reasoning" }, h("summary", null, t("已发送的提示词 · 生成上限 {}", result.maxTokens)), h("pre", null, result.prompt)) : null,
          result.reasoning ? h("details", { className: "ninfer-reasoning" }, h("summary", null, t("推理过程")), h("pre", null, result.reasoning)) : null,
          h("div", { className: "ninfer-output", "aria-label": t("模型回复") }, result.text || t("模型返回了空内容。")), h(FactGrid, { value: result.metrics, className: "ninfer-metrics" }))
          : !pending && !test?.error ? h("div", { className: "ninfer-empty ninfer-empty--small" }, h(Icon, { name: "terminal", size: 24 }), t("模型回复与性能指标将显示在这里。")) : null,
        !pending && !result && model.metrics && Object.keys(model.metrics).length ? h("div", { className: "ninfer-last-metrics" }, h("h4", null, t("最近运行指标")), h(FactGrid, { value: model.metrics })) : null);
    }

    function testInputError(prompt, maxTokens) {
      if (typeof prompt !== "string" || !prompt.trim()) return t("请输入测试提示词。");
      if (prompt.length > 1000000) return t("提示词不能超过 100 万个字符。");
      const tokens = typeof maxTokens === "string" ? Number(maxTokens) : maxTokens;
      return Number.isInteger(tokens) && tokens >= 1 && tokens <= 32768 ? "" : t("生成上限须为 1–32768 之间的整数。");
    }

    function taskTarget(model) {
      return JSON.stringify([model.id, model.launchPreference?.identity, backendId(model), model.nodeId || "local", model.remoteModelId,
        endpointModel(model) ? model.baseUrl || model.endpoint : model.artifactPath || model.modelPath || model.sourcePath]);
    }

    // Inactive panes unmount. Only retain the user's inputs, scoped to this Studio and binding.
    function useTaskDraft(drafts, key) {
      const [draft, setDraft] = React.useState(() => drafts.current.get(key) || {});
      const edit = (patch) => {
        const next = { ...drafts.current.get(key), ...patch };
        drafts.current.set(key, next);
        setDraft(next);
      };
      return [draft, edit];
    }

    async function copyText(controller, value) {
      try { await globalThis.navigator.clipboard.writeText(value); controller.notify(t("已复制到剪贴板。")); }
      catch { controller.notify(t("复制未完成，可直接选择文本复制。")); }
    }

    function Logs({ controller, state, model, target, drafts }) {
      const [{ filter = "", follow = true, wrap = false }, edit] = useTaskDraft(drafts, "logs:" + target);
      const viewport = React.useRef(null), following = React.useRef(follow), restored = React.useRef(false);
      const logs = state.logs[model.id];
      const remoteProcess = state.remoteProcesses?.[model.id];
      const error = state.logErrors[model.id], query = filter.trim().toLocaleLowerCase();
      const { count, output } = React.useMemo(() => {
        const lines = logs || [];
        const matches = query ? lines.filter((line) => line.toLocaleLowerCase().includes(query)) : lines;
        return { count: matches.length, output: matches.join("\n") };
      }, [logs, query]);
      const setFollow = (next) => {
        if (!next && viewport.current) drafts.current.set("scroll:" + target, viewport.current.scrollTop);
        following.current = next;
        edit({ follow: next });
      };
      const onScroll = ({ currentTarget: node }) => {
        if (following.current && node.scrollHeight - node.clientHeight - node.scrollTop > 8) setFollow(false);
        if (!following.current) drafts.current.set("scroll:" + target, node.scrollTop);
      };
      React.useEffect(() => controller.watchLogs(model.id), [controller, model.id]);
      React.useEffect(() => {
        const node = viewport.current;
        if (!node || !logs) return;
        if (following.current) node.scrollTop = node.scrollHeight;
        else if (!restored.current) node.scrollTop = drafts.current.get("scroll:" + target) || 0;
        restored.current = true;
      }, [output, follow, wrap, Boolean(logs)]);
      return h("section", { className: "ninfer-logs", "aria-label": t("模型运行日志") },
        h("div", { className: "ninfer-log-toolbar" }, h("label", { className: "ninfer-search" }, h(Icon, { name: "search", size: 15 }), h("input", { type: "search", "aria-label": t("筛选日志"), placeholder: t("筛选日志…"), value: filter, onChange: (event) => edit({ filter: event.target.value }) })),
          h("label", { className: "ninfer-checkbox" }, h("input", { type: "checkbox", checked: wrap, onChange: (event) => edit({ wrap: event.target.checked }) }), t("自动换行")),
          h("label", { className: "ninfer-checkbox" }, h("input", { type: "checkbox", checked: follow, onChange: (event) => setFollow(event.target.checked) }), t("跟随最新")),
          query ? h(Button, { icon: "copy", variant: "ghost", "data-log-copy": "filtered", disabled: !count, onClick: () => copyText(controller, output) }, t("复制筛选结果")) : null,
          h(Button, { icon: "copy", variant: "ghost", "data-log-copy": "all", disabled: !logs?.length, onClick: () => copyText(controller, logs.join("\n")) }, t("复制全部")),
          h(Button, { icon: "refresh", variant: "ghost", onClick: () => controller.refreshLogs(model.id) }, t("刷新"))),
        remoteProcess ? h("p", { className: "ninfer-muted", role: "status", "data-remote-process-status": remoteProcess.status },
          t("SSH 进程 · "), statusLabel(remoteProcess), remoteProcess.pid ? ` · PID ${remoteProcess.pid}` : null) : null,
        error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: error })) : null,
        h("pre", { ref: viewport, onScroll, className: "ninfer-log-output" + (wrap ? " is-wrapped" : ""), tabIndex: 0, "aria-label": t("日志内容") },
          count ? output : logs ? query ? t("没有匹配的日志。") : t("暂无日志。加载模型后会在此显示启动进度。") : error ? t("未能读取日志，请刷新。") : t("正在读取日志…")),
        h("div", { className: "ninfer-log-count" }, !follow ? h(Button, { variant: "ghost", onClick: () => setFollow(true) }, t("回到最新并跟随")) : null,
          sshManagedModel(model) ? t("本机管理记录与远端引擎输出。") : null, t("{} / {} 行", count, logs?.length || 0)));
    }

    function resumableImport(draft) {
      const privateOption = /api[-_]?key|password|secret|(?:^|[-_]|access|auth|hf)token$|authorization|bearer/i;
      const options = Object.fromEntries(Object.entries(draft.options || {}).filter(([key]) => !privateOption.test(key)));
      let baseUrl = "";
      if (draft.baseUrl) try {
        const url = new URL(draft.baseUrl);
        if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) baseUrl = draft.baseUrl;
      } catch { /* Do not carry partial credentials across panes. */ }
      return { ...draft, options, apiKey: "", remoteModelId: "", baseUrl };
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
        hardware.gpus?.filter((gpu) => gpu.sharesSystemMemory === false || !unified && !gpu.sharesSystemMemory).map((gpu, index) => h("div", { className: "ninfer-node-gpu", key: index }, gpu.name || "GPU " + index, " · ", bytes(gpu.memoryTotalBytes))),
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
      const operation = busyForTarget(state,node.id,"node");
      const scanning = operation?.type === "node:scan-remote";
      const registering = operation?.type === "node:register-remote";
      const busy = Boolean(operation);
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
            backendVisible(state.data, backendId(registeredModel)) ? h(Button, { variant: "ghost", onClick: () => controller.openModel(registeredModel.id) }, t("查看模型"))
              : h(Button, {variant:"ghost",onClick:()=>controller.navigate("engines","runtimes")},t("在引擎管理中显示此后端"))) : null)
          : h("p", { className: "ninfer-field-hint" }, t("更新远端代理并重新探测，可启用远端目录扫描。")));
    }

    function NodeCard({ node, controller, state, busy, edit }) {
      const [selectedModel, setSelectedModel] = React.useState("");
      const [rpcDevice, setRPCDevice] = React.useState("");
      const worker = node.rpcWorker, running = worker?.status === "running";
      const cards = node.kind === "ssh" && node.capabilities?.rpcCudaUuid === true
        ? [...deviceInventory({ hardware: { gpus: node.rpcCudaDevices } }).byId.values()].filter(card => card?.vendor === "nvidia") : [];
      const device = rpcDevice.trim(), uuid = /^(GPU|MIG)-/i.test(device);
      const missing = uuid && !cards.some(card => card.uuid === device);
      const deviceLabel = !worker?.device ? t("设备未确认") : t("启动配置：{}", worker.device) + (cudaDeviceId.test(worker.device) ? " → CUDA0" : "");
      const startRPC = () => {
        if (!busy && !running && !missing) return controller.nodeAction("rpc-start", { id: node.id, ...(device ? { device } : {}) });
      };
      const remoteModel = node.models?.find((model) => model.id === selectedModel) || node.models?.[0];
      const healthLabels = { healthy: t("在线"), degraded: t("部分可用"), offline: t("离线"), unknown: t("未探测"), disabled: t("已停用") };
      const local = node.kind === "local";
      return h("article", { className: "ninfer-node-card" },
        h("div", { className: "ninfer-node-card-head" }, h("strong", null, node.name || node.id), h("span", { className: "ninfer-node-health ninfer-node-health--" + (node.health?.status || "unknown"), title: messageText(node.health?.error) }, h("span", { className: "ninfer-dot", "aria-hidden": true }), healthLabels[node.health?.status] || t("未探测"))),
        h("div", { className: "ninfer-node-kind" }, local ? t("本机") : node.kind === "ssh" ? t("SSH · 受管节点") : t("API · 已有服务"), node.health?.latencyMs != null ? " · " + node.health.latencyMs + " ms" : "", node.models?.length ? " · " + node.models.length + t(" 模型") : ""),
        node.kind === "ssh" && node.host ? h("code", { className: "ninfer-node-endpoint", title: node.host }, node.host) : null,
        node.baseURL ? h("code", { className: "ninfer-node-endpoint", title: node.baseURL }, node.baseURL) : null,
        hardwareLabel(node) ? h("span", { className: "ninfer-muted" }, hardwareLabel(node)) : null,
        h(NodeMemory, { hardware: node.hardware, aliasOf: node.resource?.aliasOf }),
        node.health?.error ? h("div", { className: "ninfer-node-error", title: messageText(node.health.error) }, h(ErrorMessage, { value: node.health.error })) : null,
        !local ? h("div", { className: "ninfer-node-actions" }, h(Button, { variant: "ghost", disabled: busy, onClick: () => edit(node) }, t("编辑")), h(Button, { variant: "ghost", disabled: busy || node.enabled === false, onClick: () => controller.nodeAction("probe", node.id) }, t("探测")), h(Button, { disabled: busy || node.enabled === false, onClick: () => controller.nodeAction("import", node.id) }, t("发现并导入"))) : null,
        node.kind === "ssh" ? h(RemoteInventory, { key: remoteInventoryScope(node), node, controller, state }) : null,
        node.rpcEndpoint ? h("div", { className: "ninfer-node-rpc" }, h("span", { className: "ninfer-muted", title: node.rpcEndpoint }, "RPC Worker · " + ({ running: t("运行中"), stopped: t("已停止"), error: t("错误"), unknown: t("未探测") }[worker?.status] || t("未探测")),
          running ? h("span", { className: "li-rpc-summary" }, " · ", deviceLabel) : null),
          node.capabilities?.rpcManagedLifecycle ? h("div", null,
            !running && cards.length ? h("select", { className: "ninfer-input li-rpc-card", disabled: busy, "aria-label": t("RPC 远端 GPU 绑定"),
              value: uuid ? device : "", onChange: event => setRPCDevice(event.target.value) },
              h("option", { value: "" }, t("自动选择或输入设备名")),
              missing ? h("option", { value: device, disabled: true }, t("未检测到 {}", device)) : null,
              cards.map(card => h("option", { key: card.uuid, value: card.uuid }, deviceName(card) + " · " + card.uuid))) : null,
            !running && (!uuid || missing) ? h("input", { className: "ninfer-input li-rpc-device", "aria-label": t("RPC 工作设备"), placeholder: t("自动选择"), disabled: busy,
              value: rpcDevice, maxLength: 64, title: t("可输入 RPC Worker 报告的单个设备标识。"), onChange: (event) => setRPCDevice(event.target.value) }) : null,
            !running && missing ? h("span", { className: "ninfer-field-error" }, t("请重新探测并选择可用的 GPU，或清除 UUID。")) : null,
            h(Button, { disabled: busy || running || missing, onClick: startRPC }, t("启动 RPC")),
            h(Button, { disabled: busy || !running, onClick: () => controller.nodeAction("rpc-stop", node.id) }, t("停止 RPC"))) : null) : null,
        node.capabilities?.managedLifecycle ? h("div", { className: "ninfer-node-lifecycle" }, h("select", { className: "ninfer-input", "aria-label": (node.name || node.id) + t(" 远程受管模型"), value: remoteModel?.id || "", onChange: (event) => setSelectedModel(event.target.value) }, h("option", { value: "" }, t("选择远程模型")), node.models?.map((model) => h("option", { key: model.id, value: model.id }, model.name || model.id))), h(Button, { disabled: busy || !remoteModel, onClick: () => controller.nodeAction("start", { id: node.id, modelId: remoteModel.id }) }, t("启动")), h(Button, { disabled: busy || !remoteModel, onClick: () => controller.nodeAction("stop", { id: node.id, modelId: remoteModel.id }) }, t("停止"))) : null);
    }

    function makeNodeDraft(node = {}) {
      const draft = { id: node.id || "", name: node.name || "", kind: node.kind === "ssh" ? "ssh" : "endpoint", addressFamily: nodeFamily(node), enabled: node.enabled !== false, apiKey: "", clearApiKey: false };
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
      return stable([kind, origin, host, zone, Number(node.port ?? 22), text(node.user).trim(), identityFileScope(node.identityFile), nodeFamily(node)]);
    }

    function nodePatch(draft) {
      const node = { ...(draft.id ? { id: draft.id } : {}), name: draft.name.trim(), kind: draft.kind, enabled: draft.enabled, baseURL: draft.baseURL.trim(), hardwareURL: draft.hardwareURL.trim(), rpcEndpoint: draft.rpcEndpoint.trim() };
      Object.assign(node, credentialPatch(draft));
      if (draft.kind === "ssh") Object.assign(node, { host: draft.host.trim(), user: draft.user.trim(), addressFamily: nodeFamily(draft), port: Number(draft.port), identityFile: draft.identityFile.trim(), agentPath: draft.agentPath.trim(), nodePath: draft.nodePath.trim(), remoteRoot: draft.remoteRoot.trim(), enginePath: draft.enginePath.trim(), rpcServerPath: draft.rpcServerPath.trim() });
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
        h("div", { className: "ninfer-paths" }, field("name", t("节点名称"), t("例如 工作站 02")), h("label", { className: "ninfer-field", htmlFor: "ninfer-node-kind" }, h("span", { className: "ninfer-field-title" }, t("连接方式")), h("select", { id: "ninfer-node-kind", className: "ninfer-input", value: draft.kind, onChange: (event) => update("kind", event.target.value) }, h("option", { value: "endpoint" }, t("API · 已有推理服务")), h("option", { value: "ssh" }, t("SSH · 已配置代理")))),
          field("baseURL", t("服务 URL"), "http://node-02:8080/v1"),
           h(CredentialField, { id: "ninfer-node-apiKey", stored: stored.hasApiKey, credential: draft, onChange: editCredential, warning: keyReview ? KEY_RECONFIRM.NODE_KEY_RECONFIRM_REQUIRED : "" }),
          h("label", { className: "ninfer-checkbox" }, h("input", { type: "checkbox", checked: draft.enabled, onChange: (event) => update("enabled", event.target.checked) }), t("启用节点"))),
        draft.kind === "ssh" ? h("div", { className: "ninfer-paths ninfer-ssh-fields" }, field("host", t("SSH 主机")), field("user", t("SSH 用户")), field("port", t("SSH 端口")),
          h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("SSH 地址族")),
            h("select", { id: "ninfer-node-address-family", className: "ninfer-input", value: draft.addressFamily, onChange: (event) => update("addressFamily", event.target.value) },
              h("option", { value: "auto" }, t("自动选择")), h("option", { value: "ipv4" }, "IPv4"), h("option", { value: "ipv6" }, "IPv6"))),
          field("identityFile", t("本机私钥文件"), t("留空使用已有 SSH 配置")), field("agentPath", t("远端已有代理路径")), field("nodePath", t("远端 Node.js 路径（可选）"), t("绝对路径，留空使用远端默认 Node.js")), field("remoteRoot", t("远端受管目录")), field("enginePath", t("远端推理引擎路径")), field("rpcServerPath", t("远端 RPC Worker 路径"))) : null,
        stored.id && stored.kind === "ssh" && draft.kind === "ssh" && draft.addressFamily !== nodeFamily(stored)
          ? h("p", { className: "ninfer-field-hint", role: "status" }, t("切换 SSH 地址族后，需要重新填写远端目录并扫描登记模型。")) : null,
        h("details", { className: "ninfer-node-advanced" }, h("summary", null, t("高级连接")), h("div", { className: "ninfer-paths" }, field("hardwareURL", t("硬件信息 URL"), t("可选")), field("rpcEndpoint", t("RPC 端点"), t("预留配置，按后端能力启用")))),
        h("div", { className: "ninfer-global-settings-actions" }, node?.id ? h(Button, { icon: "trash", variant: "ghost", onClick: async () => { if (await controller.nodeAction("remove", node.id)) close(); } }, t("移除节点")) : null, h(Button, { variant: "ghost", onClick: close }, t("取消")), h(Button, { variant: "primary", disabled: Boolean(keyReview), onClick: async () => {
           if (!keyReview && await controller.nodeAction("upsert", { node: nodePatch(draft) })) {
             editCredential({ apiKey: "", clearApiKey: false });
             close();
           }
         } }, t("保存节点"))));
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
      const parallel = runtime.status === "ready" && ["tensor-split","devices","tp-size","tensor-parallel-size","tp"].filter(key=>runtime.flags?.includes(key));
      return h("div", { className: "ninfer-runtime-facts" }, h("span", { className: runtime.status === "ready" ? "ninfer-runtime-ready" : "ninfer-field-error" }, runtimeLabels[runtime.status] || t("尚未探测")), runtime.version ? h("span", null, text(runtime.version)) : null,
        parallel?.length ? h("span",{className:"li-runtime-placement", "data-parallel-runtime":runtime.id},t("多卡参数 · {}",parallel.map(key=>"--"+key).join(" / "))) : null,
        capabilities.speculativeModes?.length ? h("span", null, t("推测参数 · ") + capabilities.speculativeModes.join(", ")) : null,
        capabilities.cacheTypes?.length ? h("span", null, t("KV 参数 · ") + capabilities.cacheTypes.join(", ")) : null,
        capabilities.rpc === true ? h("span", null, t("RPC 参数已声明 · 未实测")) : null,
        Object.keys(capabilities.acceleratorEvidence || {}).length ? Object.entries(capabilities.acceleratorEvidence).map(([key, source]) =>
          h("span", { key }, t(source === "library" ? "发现 {} 后端库 · 未实测" : "{} CLI 线索 · 未实测", { cuda: "CUDA", rocm: "ROCm", metal: "Metal", vulkan: "Vulkan", sycl: "SYCL" }[key] || key)))
          : capabilities.cuda === true ? h("span", null, capabilities.cudaEvidence === "library" ? t("发现 CUDA 后端库 · 未实测") : t("CUDA CLI 线索 · 未实测")) : capabilities.cudaEvidence === "not-reported" ? h("span", null, t("CUDA 未报告")) : null,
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
              const source = localAppNames.get(candidate.source) ?? { path: "PATH", homebrew: "Homebrew", winget: "WinGet" }[candidate.source];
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
      return h("details", { className: "ninfer-runtimes", open:includeHidden || undefined }, h("summary", null, h(Icon, { name: "terminal", size: 15 }), h("span", null, t("后端运行时")), h("span", { className: "ninfer-muted" }, all.length + t(" 已注册 · ") + all.filter((runtime) => runtime.status === "ready").length + t(" 探测通过")), h(Icon, { name: "chevron", size: 13, className: "ninfer-disclosure" })),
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

    const cableStyles = {
      dac: { label: "DAC 铜缆", dash: "", color: "brand-primary" },
      fiber: { label: "光纤", dash: "11 3 2 3", color: "state-success-primary" },
      ethernet: { label: "以太网", dash: "5 3", color: "label-primary" },
      infiniband: { label: "InfiniBand", dash: "15 3", color: "brand-primary" },
      thunderbolt: { label: "Thunderbolt", dash: "9 3 2 3 2 3", color: "label-primary" },
      usb: { label: "USB", dash: "4 2 1 2", color: "state-success-primary" },
      wifi: { label: "Wi-Fi", dash: "1 4", color: "brand-primary" },
      management: { label: "管理连接", dash: "6 5", color: "label-secondary" },
      rpc: { label: "逻辑连接", dash: "8 3 1 3", color: "brand-primary" },
      other: { label: "介质待确认", dash: "1 5", color: "label-secondary" },
    };
    function cableKind(link) {
      const type = text(link.medium || link.cableType || link.type || link.transport).toLowerCase();
      if (owns(cableStyles, type)) return type;
      if (/management|ssh|管理/.test(type)) return "management";
      if (/wi-?fi|wireless|无线/.test(type)) return "wifi";
      if (/infiniband|^ib\b/.test(type)) return "infiniband";
      if (/thunderbolt|雷电/.test(type)) return "thunderbolt";
      if (/usb/.test(type)) return "usb";
      if (/dac|copper|铜缆/.test(type)) return "dac";
      if (/aoc|fiber|fibre|optic|光纤/.test(type)) return "fiber";
      if (/ethernet|rj-?45|以太网|roce/.test(type)) return "ethernet";
      return "other";
    }

    function hardwareLabel(node) {
      const hw = node.hardware || node;
      const gpuNames = stringIds(topologyRows(hw.gpus).map((gpu) => gpu.name));
      return [node.machineModel || hw.machineModel || hw.system?.productName, gpuNames.join(" / ") || hw.cpu?.model,
        [hw.platform || hw.os?.platform, hw.architecture || hw.cpu?.architecture].filter(Boolean).join(" · ")].filter(Boolean).join(" · ");
    }

    function Cable({ link, d, legend = false }) {
      const kind = cableKind(link), style = cableStyles[kind];
      const description = [link.name, t(style.label), link.transport, link.speedGbps ? `${link.speedGbps} Gb/s` : ""].filter(Boolean).join(" · ");
      const path = h("path", { d: legend ? "M1 5H29" : d, fill: "none", stroke: `var(--dsw-alias-${style.color})`,
        strokeWidth: kind === "management" ? 1.65 : 2.4, strokeLinecap: "round", strokeDasharray: style.dash || undefined,
        vectorEffect: "non-scaling-stroke", "data-link-kind": kind }, h("title", null, description));
      return legend ? h("svg", { width: 30, height: 10, viewBox: "0 0 30 10", "aria-hidden": true }, path) : path;
    }

    function DeploymentDiagram({ graph, model }) {
      const { nodes, links, switches } = graph;
      const paired = nodes.length === 2 && !switches.length;
      const direct = paired && links.some((link) => link.direct && cableKind(link) !== "management");
      const width = Math.max(400, nodes.length * 160, switches.length * 160);
      const height = paired ? 134 : switches.length ? 284 : 224;
      const points = new Map();
      const place = (items, y, isSwitch) => items.forEach((item, index) => points.set(item.id, {
        item, isSwitch, y, x: paired ? (index ? width - 72 : 72) : width * (index + 0.5) / items.length,
      }));
      place(nodes, paired ? height / 2 : height - 60, false);
      place(switches, 68, true);
      const bundles = new Map(), legend = new Map();
      for (const link of links) {
        const key = stable([link.from, link.to].sort());
        if (!bundles.has(key)) bundles.set(key, []);
        bundles.get(key).push(link);
        const kind = cableKind(link), speed = Number.isFinite(link.speedGbps) && link.speedGbps > 0 ? link.speedGbps : undefined;
        const signature = stable([kind, link.transport, speed]);
        if (!legend.has(signature)) legend.set(signature, { link, kind, speed, names: new Set() });
        legend.get(signature).names.add(link.id || link.name || link);
      }
      const wires = [];
      for (const bundle of bundles.values()) {
        const a = points.get(bundle[0].from), b = points.get(bundle[0].to);
        if (!a || !b) continue;
        bundle.forEach((link, i) => {
          const delta = (i - (bundle.length - 1) / 2) * Math.min(13, 48 / bundle.length);
          let d;
          if (paired) d = `M${a.x} ${a.y + delta}H${b.x}`;
          else if (a.y === b.y) {
            const lift = a.isSwitch ? 52 : Math.min(height - 60, 85 + 44 * Math.abs(a.x - b.x) / width);
            d = `M${a.x + delta} ${a.y} Q${(a.x + b.x) / 2} ${a.y - 2 * lift + delta} ${b.x + delta} ${b.y}`;
          } else {
            const mid = (a.y + b.y) / 2;
            d = `M${a.x + delta} ${a.y} C${a.x + delta} ${mid} ${b.x + delta} ${mid} ${b.x + delta} ${b.y}`;
          }
          wires.push(h(Cable, { link, d, key: wires.length }));
        });
      }
      const nodeState = translatedLabels({ running: "运行中", stopped: "已停止", unknown: "状态未知" });
      const label = t("{} 的部署拓扑", model.name || model.id);
      return h("figure", { className: "li-network", "data-topology-for": model.id, "aria-label": label },
        h("figcaption", null, h("strong", null, t("部署拓扑")), h("span", null, direct ? t("双机直连")
          : switches.length ? t("{} 个节点 · {} 台交换机", nodes.length, switches.length) : t("{} 个节点", nodes.length))),
        points.size ? h("div", { className: "li-network-scroll", tabIndex: 0, "aria-label": label },
          h("div", { className: "li-network-map", style: { minWidth: paired ? 300 : width, height } },
            h("svg", { className: "li-network-paths", viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: "none", "aria-hidden": true }, wires),
            [...points].map(([key, { item, isSwitch, x, y }]) => {
              const name = item.label || item.name || item.hostname || key;
              const subtitle = isSwitch ? t("交换机") : (item.ranks || []).map((rank) => `Rank ${rank.rank} · ${nodeState[rank.status] || nodeState.unknown}`).join(" / ");
              const machine = hardwareLabel(item);
              return h("div", { className: "li-network-device", key, style: { left: `${100 * x / width}%`, top: y },
                "data-topology-device": isSwitch ? "switch" : "computer", "data-topology-id": key },
                h(Icon, { name: isSwitch ? "switch" : "computer", size: 24 }), h("strong", { title: name }, name),
                machine ? h("small", { title: machine }, machine) : null, subtitle ? h("small", { title: subtitle }, subtitle) : null);
            }))) : null,
        legend.size ? h("ul", { className: "li-network-legend", "aria-label": t("连线图例") },
          [...legend].map(([key, { link, kind, speed, names }]) => h("li", { key }, h(Cable, { link, legend: true }),
            [t(cableStyles[kind].label), link.transport, speed ? `${names.size > 1 ? names.size + " × " : ""}${speed} Gb/s` : ""].filter(Boolean).join(" · "))))
          : h("p", { className: "ninfer-muted" }, t("此部署尚未记录节点间连线。")),
        links.length ? h("ul", { className: "li-network-text" }, links.map((link, index) => {
          const labelFor = (id) => points.get(id)?.item.label || points.get(id)?.item.name || id;
          return h("li", { key: index }, [t("{} 与 {}", labelFor(link.from), labelFor(link.to)), link.name, t(cableStyles[cableKind(link)].label), link.transport].filter(Boolean).join(" · "));
        })) : null);
    }

    const multiUnavailable = (state) => Boolean(state.deploymentsSupported !== true || state.deploymentsError ||
      state.deployments?.stale || state.deployments?.refreshError);
    function networkGraph(layout, registered) {
      const sketch = { id: "$topology", name: t("网络配置"), nodeIds: layout.devices.filter(device => device.kind === "computer").map(device => device.id) };
      return deploymentGraph(sketch, {
        nodes: layout.devices.map((device) => ({ ...device, displayName: device.name })),
        links: layout.links.map((link) => ({ ...link, modelIds: [], direct: !["management", "rpc", "other"].includes(link.medium) })),
      }, registered);
    }

    function NetworkEditor({ state, controller, network, onClose }) {
      const [initial, setInitial] = React.useState(() => copy(network));
      const [layout, setLayout] = React.useState(() => copy(network.layout));
      const [resetting, setResetting] = React.useState(false);
      const locked = new Set(initial.lockedIds), stale = network.revision !== initial.revision;
      const saving = state.busy?.type === "deployment:topology";
      const busy = Boolean(state.busy || multiUnavailable(state)), altered = stable(initial.layout) !== stable(layout);
      const hosts = layout.devices.filter((device) => device.kind === "computer");
      const endpoints = (state.data?.models || []).filter((model) => initial.endpointIds?.includes(model.id));
      const issue = state.deploymentActionErrors.$network;
      const deviceName = (device) => device.name.trim() || device.id;
      const edit = (key, id, update) => setLayout((before) => ({ ...before,
        [key]: before[key].map((row) => row.id === id ? { ...row, ...update } : row) }));
      const add = (kind) => {
        const key = kind === "link" ? "links" : "devices";
        let n = layout[key].length + 1;
        while (layout[key].some((row) => row.id === `${kind}-${n}`)) n++;
        const id = `${kind}-${n}`;
        const item = kind === "link" ? { id, from: layout.devices[0].id, to: layout.devices[1].id, name: "", medium: "ethernet", transport: "" }
          : { id, kind, name: t(kind === "switch" ? "交换机 {}" : "计算节点 {}", n), machineModel: "" };
        setLayout({ ...layout, [key]: [...layout[key], item] });
      };
      const remove = (key, id) => setLayout({ ...layout, [key]: layout[key].filter((item) => item.id !== id) });
      const bind = (modelId, nodeId, checked) => {
        const selected = new Set(layout.placements.find((item) => item.modelId === modelId)?.nodeIds);
        if (checked) selected.add(nodeId); else selected.delete(nodeId);
        const placements = layout.placements.filter((item) => item.modelId !== modelId);
        if (selected.size) placements.push({ modelId, nodeIds: [...selected] });
        setLayout({ ...layout, placements });
      };
      const invalid = layout.devices.some((item) => !item.name.trim()) || layout.placements.some((item) => item.nodeIds.length < 2) ||
        layout.links.some((item) => item.from === item.to || !item.from || !item.to || item.speedGbps != null && !(item.speedGbps > 0));
      const submit = async (reset) => {
        if (busy || stale || !reset && (!altered || invalid || resetting)) return false;
        if (await controller.saveTopology(initial.revision, reset ? null : layout)) onClose();
      };
      const linkNode = (item, key, label) => h("select", { className: "ninfer-input", "aria-label": label,
        value: item[key], onChange: (event) => edit("links", item.id, { [key]: event.target.value }) },
        layout.devices.map((device) => h("option", { key: device.id, value: device.id }, deviceName(device))));
      return h("section", { className: "li-network-editor", "aria-label": t("编辑网络拓扑") },
        h("div", { className: "localinfer-lane-head" }, h("h3", null, t("编辑网络拓扑")),
          h(Button, { icon: "close", variant: "ghost", disabled: saving, "aria-label": t("关闭拓扑编辑"), onClick: onClose })),
        h("p", { className: "ninfer-field-hint" }, t("在这里记录设备和布线。请在「节点与集群」配置 SSH 和 API 连接；配方或 RPC 配置决定实际执行节点。")),
        h(DeploymentDiagram, { model: { id: "$topology", name: t("网络配置") }, graph: networkGraph(layout, state.data?.nodes) }),
        h("fieldset", { className: "ninfer-fieldset li-topology-form", disabled: busy },
          h("div", { className: "localinfer-lane-head" }, h("h4", null, t("设备")), h("div", { className: "localinfer-launch-actions" },
            h(Button, { icon: "computer", "data-network-add": "computer", onClick: () => add("computer") }, t("添加计算节点")),
            h(Button, { icon: "switch", "data-network-add": "switch", onClick: () => add("switch") }, t("添加交换机")))),
          layout.devices.map((device) => {
            const used = layout.links.some((item) => item.from === device.id || item.to === device.id) || layout.placements.some((item) => item.nodeIds.includes(device.id));
            const actual = state.data?.nodes?.find((node) => node.id === device.id);
            const caption = locked.has(device.id) ? t("已绑定节点") : used ? t("请先解除设备的连线和分组。") : t("移除设备");
            return h("div", { className: "li-device-row", key: device.id, "data-network-device": device.id },
              h(Icon, { name: device.kind }),
              h("input", { className: "ninfer-input", "aria-label": t("设备名称"), maxLength: 120, value: device.name, title: device.id,
                onChange: (event) => edit("devices", device.id, { name: event.target.value }) }),
              h("input", { className: "ninfer-input", "aria-label": t("设备型号"), maxLength: 120, value: device.machineModel,
                placeholder: hardwareLabel(actual || {}) || t("设备型号（可选）"), onChange: (event) => edit("devices", device.id, { machineModel: event.target.value }) }),
              h(Button, { variant: "ghost", icon: "trash", disabled: locked.has(device.id) || used, title: caption, "aria-label": `${caption} ${deviceName(device)}`,
                onClick: () => remove("devices", device.id) }));
          }),
          h("div", { className: "localinfer-lane-head" }, h("h4", null, t("连接")), h(Button, { disabled: layout.devices.length < 2,
            "data-network-add": "link", onClick: () => add("link") }, t("添加连线"))),
          h("p", { className: "ninfer-field-hint" }, t("直连时选两台机器，经过交换机时分段连线。多根线缆可逐条添加。")),
          layout.links.map((link) => h("div", { className: "li-link-row", key: link.id, "data-network-link": link.id },
            linkNode(link, "from", t("起点")), linkNode(link, "to", t("终点")),
            h("select", { className: "ninfer-input", value: link.medium, "aria-label": t("连接介质"), onChange: (event) => edit("links", link.id, { medium: event.target.value }) },
              Object.entries(cableStyles).map(([value, style]) => h("option", { key: value, value }, t(style.label)))),
            h("input", { className: "ninfer-input", "aria-label": t("传输协议"), placeholder: t("协议（可选）"), value: link.transport, maxLength: 120,
              onChange: (event) => edit("links", link.id, { transport: event.target.value }) }),
            h("input", { className: "ninfer-input", "aria-label": t("速率（Gb/s）"), type: "number", step: "any", min: 0, placeholder: "Gb/s", value: link.speedGbps ?? "",
              onChange: (event) => edit("links", link.id, { speedGbps: event.target.value === "" ? undefined : Number(event.target.value) }) }),
            h("input", { className: "ninfer-input", "aria-label": t("链路名称"), placeholder: t("链路名称"), maxLength: 120, value: link.name,
              onChange: (event) => edit("links", link.id, { name: event.target.value }) }),
            h(Button, { icon: "trash", variant: "ghost", "aria-label": t("移除连线 {}", link.name || link.id), onClick: () => remove("links", link.id) }))),
          endpoints.length ? h("div", { className: "li-network-assignments" }, h("h4", null, t("外部推理服务的运行节点")),
            h("p", { className: "ninfer-field-hint" }, t("勾选至少两台机器，将服务设为多机模型。全部取消后回到单机库。此设置不会更改服务地址或远端进程。")),
            endpoints.map((profile) => h("div", { key: profile.id, className: "li-placement", "data-network-model": profile.id },
              h("strong", null, profile.name || profile.id), hosts.map((host) => h("label", { className: "ninfer-checkbox", key: host.id },
                h("input", { type: "checkbox", checked: Boolean(layout.placements.find((row) => row.modelId === profile.id)?.nodeIds.includes(host.id)),
                onChange: (event) => bind(profile.id, host.id, event.target.checked) }), deviceName(host))))))
            : h("p", { className: "ninfer-field-hint" }, t("先在模型库连接已有服务，或在节点中发现并导入模型，即可在这里指定它的运行节点。")),
          issue ? h("div", { role: "alert", className: "ninfer-inline-error" }, messageText(issue)) : null,
          invalid ? h("p", { className: "ninfer-field-error", role: "status" }, t("请核对设备名称、连线两端、速率和分组节点数。")) : null,
          stale ? h("p", { className: "ninfer-field-error" }, t("拓扑或节点登记已变化，请重新读取后再编辑。")) : null,
          resetting ? h("p", { role: "status" }, t("将清除自定义设备、连线和外部服务分组，恢复登记与部署清单提供的拓扑。")) : null,
          h("div", { className: "localinfer-launch-actions" },
            initial.customized && !stale ? h(Button, { variant: resetting ? "danger" : "ghost", onClick: () => resetting ? submit(true) : setResetting(true) }, resetting ? t("确认恢复默认拓扑") : t("恢复默认拓扑")) : null,
            resetting ? h(Button, { onClick: () => setResetting(false) }, t("取消")) : h(Button, { variant: "ghost", onClick: () => { setInitial(copy(network)); setLayout(copy(network.layout)); } }, t("放弃草稿并重新读取")),
            h(Button, { variant: "primary", "data-network-save": true, onClick: () => submit(false), disabled: busy || !altered || stale || invalid || resetting }, saving ? t("保存中…") : t("保存拓扑")))));
    }

    function DeploymentTopology({ topology = {} }) {
      const nodes = topology.nodes || [], links = [...(topology.links || []), ...(topology.managementLinks || [])];
      const linkLabels = { up: t("链路在线"), healthy: t("链路在线"), ready: t("链路可用"), verified: t("链路已验证"), historical: t("历史测量 · 当前未重测"), down: t("链路离线"), offline: t("链路离线"), degraded: t("链路降级"), unknown: t("待探测"), blocked: t("链路受阻") };
      const rate = (value) => deploymentNumber(value) === null ? t("未测量") : value.toLocaleString(uiLocale(), { maximumFractionDigits: 2 }) + " Gb/s";
      return h("details", { className: "ninfer-deploy-topology", "data-deployment-topology": true, open: true },
        h("summary", null, t("节点与链路"), nodes.length ? h("span", { className: "ninfer-muted" }, " · " + nodes.length + t(" 个节点")) : null),
        nodes.length ? h("div", { className: "ninfer-deploy-nodes" }, nodes.map((node, index) => {
          const hardware = { ...node.hardware, ...node }, status = node.status || node.health?.status || "unknown";
          return h("article", { className: "ninfer-deploy-node", key: node.id || index },
            h("div", { className: "ninfer-node-card-head" }, h("strong", null, node.name || node.id || t("未命名节点")), h("span", { className: "ninfer-muted" }, ({ healthy: t("在线"), online: t("在线"), ready: t("可连接"), offline: t("离线"), unknown: t("状态待探测") }[status] || text(status)))),
              h("code", { className: "ninfer-deploy-host" }, hardware.hostname || t("主机名待探测")),
              hardwareLabel(node) ? h("span", { className: "ninfer-muted" }, hardwareLabel(node)) : null, h(NodeMemory, { hardware }),
              h("span", { className: "ninfer-field-hint" }, t("采样时间 · {}", deploymentDate(hardware.observedAt))),
            h("dl", { className: "ninfer-deploy-node-facts" }, h("div", null, h("dt", null, t("可用内存")), h("dd", null, bytes(hardware.memoryAvailableBytes))), h("div", null, h("dt", null, t("可用存储")), h("dd", null, bytes(node.storageAvailableBytes ?? node.diskAvailableBytes)))),
            node.error || node.health?.error ? h("p", { className: "ninfer-inline-error" }, deploymentError(node.error || node.health.error)) : null);
        })) : h("p", { className: "ninfer-muted" }, t("节点容量与连接状态待后端探测。")),
        h("div", { className: "ninfer-deploy-links", "aria-label": t("节点互联链路") }, links.length ? links.map((link, index) => h("article", { className: "ninfer-deploy-link", key: link.id || index },
          h("div", null, h("strong", null, link.name || link.id || t("互联链路")), h("span", { className: "ninfer-muted" }, [link.medium ? t(cableStyles[cableKind(link)].label) : "", link.transport || t("传输待确认"), linkLabels[link.status] || link.status || t("待探测")].filter(Boolean).join(" · "))),
          h("dl", null, h("div", null, h("dt", null, t("声明速率")), h("dd", null, deploymentNumber(link.speedGbps) === null ? t("未知") : rate(link.speedGbps))), h("div", null, h("dt", null, link.historicalMeasurement ? t("历史测量") : t("实测速率")), h("dd", null, rate(link.historicalMeasurement?.measuredGbps ?? link.measuredGbps)))),
          link.historicalMeasurement ? h("p", { className: "ninfer-field-hint" }, t("历史记录 · ") + deploymentDate(link.historicalMeasurement.observedAt), link.historicalMeasurement.source ? h("code", { className: "localinfer-source-citation" }, link.historicalMeasurement.source) : null) : null,
          link.error ? h("p", { className: "ninfer-field-error" }, deploymentError(link.error)) : null)) : h("p", { className: "ninfer-muted" }, t("链路状态与实测速率待探测。"))),
        [...deploymentNotes(topology.notes), ...deploymentNotes(topology.accounting)].map((note, index) => h("p", { className: "ninfer-deploy-note", key: index }, note)));
    }

    function DeploymentHistory({ model, result }) {
      const rows = [...(Array.isArray(model.history) ? model.history : []), ...(model.acceptance ? [{ kind: "acceptance", ...model.acceptance }] : [])];
      return rows.length || result ? h("details", { className: "ninfer-deploy-result", "data-deployment-history": true, open: true }, h("summary", null, t("历史验收与证据 · ") + rows.length),
        h("p", { className: "ninfer-field-hint" }, t("历史记录对应当时的模型、引擎与配置；不表示当前端点在线。")), rows.map((row, index) => h("div", { className: "localinfer-history-row", key: row.id || index }, h("strong", null, row.name || row.kind || t("历史记录")), h("span", null, ({ passed: t("历史验收通过"), failed: t("历史验收失败"), not_run: t("未执行") }[row.status || row.acceptance?.status] || text(row.status) || t("状态未记录")) + " · " + deploymentDate(row.checkedAt || row.acceptance?.checkedAt || row.observedAt || row.updatedAt)), row.source ? h("code", null, row.source) : null, row.summary || row.text ? h("p", null, text(row.summary || row.text)) : null, row.engine || row.repo ? h("p", { className: "ninfer-field-hint" }, [row.engine, row.repo, row.revision].filter(Boolean).join(" · ")) : null, row.weightsDeletedAt ? h("p", { className: "ninfer-field-hint" }, t("历史权重删除记录 · ") + deploymentDate(row.weightsDeletedAt), row.deletionReceipt ? h("code", null, row.deletionReceipt) : null) : null, row.metrics ? h(FactGrid, { value: row.metrics }) : null, row.error ? h(ErrorMessage, { value: row.error }) : null)), result ? h("div", { className: "localinfer-history-row" }, h("strong", null, t("本次操作返回 · 状态以重新探测为准")), h(FactGrid, { value: result.metrics }), result.text ? h("pre", null, text(result.text)) : null) : null) : null;
    }
    function deploymentTokenCount(value) {
      if (!Number.isSafeInteger(value) || value <= 0) return "";
      const exact = value.toLocaleString(uiLocale()) + " tokens";
      const compact = value >= 1048576 && value % 524288 === 0 ? value / 1048576 + "M" : compactNumber(value, "contextWindow");
      return compact === String(value) ? exact : `${compact} (${exact})`;
    }

    const deploymentModalityLabels = translatedLabels({ text: "文本", image: "图像", audio: "音频", video: "视频" });

    function DeploymentRecipeDefaults({ defaults, model, manual }) {
      if (!defaults || typeof defaults !== "object" || Array.isArray(defaults)) defaults = {};
      const modalities = stringIds(defaults.inputModalities).filter((id) => owns(deploymentModalityLabels, id));
      const contextLimit = deploymentTokenCount(defaults.contextWindow);
      const context = defaults.contextMode === "auto"
        ? contextLimit ? t("自动（最高 {}）", contextLimit) : t("自动（由引擎决定）")
        : contextLimit;
      const facts = [
        [t("上下文窗口"), context],
        [t("并发请求"), Number.isSafeInteger(defaults.parallel) && defaults.parallel > 0 ? defaults.parallel : ""],
        [t("上下文池容量"), deploymentTokenCount(defaults.poolTokens)],
        [t("默认输出上限"), deploymentTokenCount(defaults.defaultMaxTokens)],
        [t("思考开关"), defaults.thinkingEnabled === true ? t("开启") : defaults.thinkingEnabled === false ? t("关闭") : ""],
        [t("默认推理档位"), typeof defaults.defaultReasoningEffort === "string" ? defaults.defaultReasoningEffort : ""],
        [t("输入类型"), modalities.map((id) => deploymentModalityLabels[id]).join(" / ")],
      ].filter(([, value]) => value !== "");
      const live = deploymentLive(model) ? model.live : null;
      const connected = deploymentTokenCount(live?.contextWindow);
      const connectedOutput = deploymentTokenCount(live?.defaultMaxTokens);
      const configured = manual && facts.length && !model.activeLaunchPreset && model.activeLaunchMode !== "auto" && deploymentTokenCount(model.contextWindow);
      if (!facts.length && !connected && !connectedOutput) return null;
      return h("div", { className: "li-recipe-reference", "data-deployment-recipe-defaults": true },
        facts.length ? h("details", null, h("summary", null, t("配方默认值")),
          h("span", null, facts.map(([label, value]) => label + " " + value).join(" · ")),
          !connected && configured ? h("span", null, t("当前配置的上下文上限 · {}", configured)) : null) : null,
        connected ? h("span", null, t("当前连接的上下文上限 · {}", connected)) : null,
        connectedOutput ? h("span", null, t("当前连接的默认输出上限 · {}", connectedOutput)) : null);
    }

    function DeploymentLaunchField({ field, id, value, recipeDefault, editable, onChange }) {
      const label = t(field.label || field.key), readOnly = field.readonly === true || field.readOnly === true;
      const locked = !editable || readOnly, numeric = launchNumberField(field);
      const allowAuto = launchAutoField(field), resetValue = allowAuto ? "auto" : undefined;
      let recipeHint = "";
      const comparable = numeric && value != null && value !== "" && typeof recipeDefault === "number" ? Number(value) : value;
      if (recipeDefault !== undefined && recipeDefault !== comparable) {
        let formatted = defaultText({ default: recipeDefault });
        if (allowAuto && recipeDefault === "auto") formatted = t("自动（由引擎决定）");
        else if (typeof recipeDefault === "number") formatted = compactNumber(recipeDefault, field.key);
        recipeHint = t("配方默认值 · {}", formatted);
      }
      const defaultHint = numeric && recipeDefault === undefined && Number.isFinite(field.default) && text(value) !== text(field.default)
        ? t("默认：{}", compactNumber(field.default, field.key)) : "";
      const hint = [field.hint ? t(field.hint) : "", recipeHint || defaultHint].filter(Boolean).join(" · ");
      const props = { id, className: "ninfer-input", required: field.required === true && !allowAuto, "aria-describedby": hint ? id + "-hint" : undefined };
      let control;
      if (field.type === "boolean") {
        control = h("select", { ...props, disabled: locked, value: text(value), onChange: (event) => {
          const selected = event.target.value;
          onChange(selected === "" ? undefined : selected === "true");
        } }, h("option", { value: "", disabled: field.required }, t("默认")),
        h("option", { value: "true" }, t("启用")), h("option", { value: "false" }, t("关闭")));
      } else if (field.type === "select") {
        const selected = field.choices.indexOf(value);
        control = h("select", { ...props, disabled: locked, value: selected < 0 ? "" : String(selected),
          onChange: (event) => onChange(event.target.value === "" ? undefined : field.choices[Number(event.target.value)]) },
        h("option", { value: "", disabled: field.required }, t("默认")), field.choices.map((choice, index) => h("option", { key: index, value: String(index) }, choice)));
      } else if (numeric) {
        control = h(NumberControl, { field: { ...field, label }, deployment: true, id, value, disabled: !editable,
          hintId: props["aria-describedby"], onChange: (next) => onChange(next === "" ? resetValue : next) });
      } else {
        control = h("input", { ...props, type: "text", readOnly, disabled: !editable,
          className: "ninfer-input ninfer-mono", value: text(value), spellCheck: false, autoComplete: "off",
          onChange: (event) => onChange(event.target.value) });
      }
      return h("div", { className: "ninfer-parameter", "data-deployment-launch-field": field.key },
        h("div", { className: "ninfer-parameter-title" }, h("label", { htmlFor: id }, label),
          readOnly ? h("span", { className: "ninfer-muted" }, t("只读")) : null,
          !locked && (!field.required || allowAuto) && value != null && value !== resetValue ? h(Button, { variant: "ghost", className: "localinfer-launch-reset",
            "aria-label": t("恢复 {} 的默认值", label), onClick: () => onChange(resetValue) }, t("重置")) : null),
        h("code", { className: "ninfer-parameter-key" }, field.key), control,
        hint ? h("span", { className: "ninfer-field-hint", id: id + "-hint" }, hint) : null);
    }

    function DeploymentLaunchArgs({ args, onChange, disabled }) {
      const edit = (index, patch) => onChange(args.map((row, rowIndex) => rowIndex === index ? { ...row, ...patch } : row));
      return h("fieldset", { className: "ninfer-fieldset localinfer-launch-args", disabled, "aria-label": t("附加命令行参数") },
        h("div", { className: "localinfer-lane-head" }, h("div", null, h("h4", null, t("附加命令行参数")),
          h("p", { className: "ninfer-field-hint" }, t("按输入顺序传递原样参数。空格与引号都是参数内容。"))),
          h(Button, { onClick: () => onChange([...args, { name: "", value: "", mode: "pair" }]) }, t("添加参数"))),
        args.map((row, index) => h("div", { className: "localinfer-launch-arg-row", key: index, "data-deployment-launch-arg": index },
          h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("参数名")),
            h("input", { className: "ninfer-input ninfer-mono", value: row.name, placeholder: "--option", spellCheck: false, autoComplete: "off",
              onChange: (event) => edit(index, { name: event.target.value }) })),
          h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("参数值")),
            h("input", { className: "ninfer-input ninfer-mono", value: row.mode === "single" ? "" : row.value, disabled: row.mode === "single", spellCheck: false, autoComplete: "off",
              onChange: (event) => edit(index, { value: event.target.value }) })),
          h("label", { className: "ninfer-field" }, h("span", { className: "ninfer-field-title" }, t("传递方式")),
            h("select", { className: "ninfer-input", value: row.mode, onChange: (event) => edit(index, { mode: event.target.value }) },
              h("option", { value: "single" }, t("单个参数")), h("option", { value: "pair" }, t("独立值")), h("option", { value: "joined" }, t("用 = 连接值")))),
          h(Button, { variant: "ghost", icon: "trash", "aria-label": t("移除第 {} 个附加参数", index + 1),
            onClick: () => onChange(args.filter((_, rowIndex) => rowIndex !== index)) }))));
    }

    // A fixed legacy controller may include credentials in its human-readable
    // dry run. Do not show or copy that command, even from a collapsed pane.
    const deploymentSecret = value => /\bbearer\s+\S|:\/\/[^\s/]+:[^\s/]+@|(?:^|[\s"'_=;?&-])(?:api[-_]?key|pass(?:word|phrase)|secret|authorization|(?:hf|access|auth)[-_]?token|--token)["']?\s*(?:[:=]|\s)\s*\S/i.test(value);
    function DeploymentLaunchPreview({ preview, current, controller }) {
      const hidden = t("预览含凭据，已隐藏且不能复制。");
      const command = (label, value) => deploymentSecret(value) || deploymentSecret(label)
        ? h("p", { className: "ninfer-field-hint" }, hidden) : h("div", { className: "localinfer-deploy-command" },
        h("div", { className: "localinfer-lane-head" }, h("strong", null, label), h(Button, { icon: "copy", variant: "ghost", disabled: !current,
          "aria-label": t("复制 {}", label), onClick: () => copyText(controller, value) }, t("复制"))),
        h("pre", { tabIndex: 0, "aria-label": label }, h("code", null, value)));
      return h("div", { className: "localinfer-deploy-preview", "data-preview-current": current },
        command(t("完整启动命令"), preview.command),
        preview.warnings.length ? h("ul", { className: "ninfer-deploy-notes", "aria-label": t("命令预览提醒") },
          preview.warnings.map((warning, index) => h("li", { key: index }, deploymentSecret(warning) ? hidden : t(warning)))) : null,
        preview.ranks.length ? h("div", { className: "localinfer-deploy-preview", "aria-label": t("Rank 命令") }, preview.ranks.map((rank, index) =>
          h("details", { className: "localinfer-launch-loaded", key: index }, h("summary", null, deploymentSecret(rank.name) ? `Rank ${index}` : rank.name), command(t("{} 启动命令", rank.name), rank.command)))) : null);
    }

    function DeploymentTuningJSON({ controller, model, editor, review, disabled }) {
      const [json, setJSON] = React.useState("");
      const [showExport, setShowExport] = React.useState(false);
      const [proposal, setProposal] = React.useState(null);
      const [feedback, setFeedback] = React.useState(null);
      const { id } = model, scope = tuningScope(model, editor.config);
      if (!scope) return h("p", { className: "ninfer-field-hint" }, t("该配方没有可安全迁移的参数。"));
      const exported = disabled ? "" : scope.encode(review.input);
      const inspect = () => {
        if (disabled || !json.trim()) return false;
        setFeedback(null); setProposal(null);
        try { setProposal({ editor, ...scope.decode(json, editor.variant.draft) }); }
        catch (error) { setFeedback({ error: error.message }); return false; }
        return true;
      };
      const apply = () => {
        if (disabled || proposal?.editor !== editor || !controller.editDeploymentLaunch(id, () => proposal.draft, editor)) return false;
        setProposal(null); setJSON(""); setShowExport(false);
        setFeedback({ message: t("已导入副本，尚未保存或启动。") });
        return true;
      };
      return h("details", { className: "li-variant-transfer" },
        h("summary", null, t("导入 / 导出参数 JSON")),
        h("p", { className: "ninfer-field-hint" }, t("仅适用于同一后端、部署和启动配置版本。只迁移以下参数和通道上限，不含路径、节点、凭据、环境变量或附加参数。")),
        h("code", null, [...scope.fields.keys()].join(" · ")),
        h("div", { className: "li-preset-edit" },
          h(Button, { "data-variant-export": id, disabled: disabled || !exported, onClick: () => setShowExport(true) }, t("导出参数 JSON")),
          showExport && exported ? h(Button, { "data-variant-copy": id, icon: "copy", disabled, onClick: () => !disabled && copyText(controller, exported) }, t("复制参数 JSON")) : null),
        showExport && exported ? h("textarea", { className: "ninfer-input ninfer-mono", "aria-label": t("导出的参数 JSON"),
          "data-variant-export-json": id, value: exported, readOnly: true, rows: 6, spellCheck: false }) : null,
        h("textarea", { className: "ninfer-input ninfer-mono", "aria-label": t("粘贴参数 JSON"), placeholder: t("粘贴参数 JSON"),
          "data-variant-json": id, value: json, rows: 3, disabled, spellCheck: false, autoComplete: "off",
          onChange: e => { setJSON(e.target.value); setProposal(null); setFeedback(null); } }),
        h(Button, { "data-variant-import": id, disabled: disabled || !json.trim(), onClick: inspect }, t("核对导入参数")),
        proposal?.editor === editor ? h("div", { className: "li-variant-review" },
          h("p", null, t("将替换副本中的以下参数和通道上限，其余设置保留。")),
          h("code", null, Object.entries(proposal.values).map(([key, value]) => `${key} = ${value}`).join(" · ")),
          h("p", null, t("每通道上下文上限"), " · ", proposal.laneContexts.length ? proposal.laneContexts.join(" / ") : t("默认")),
          h("div", { className: "li-preset-edit" }, h(Button, { onClick: () => setProposal(null) }, t("取消")),
            h(Button, { "data-variant-apply": id, disabled, onClick: apply }, t("确认导入副本"))))
          : proposal ? h("p", { className: "ninfer-field-hint", role: "status" }, t("草稿已变化，请重新核对导入参数。")) : null,
        feedback ? h("p", { role: feedback.error ? "alert" : "status", className: feedback.error ? "ninfer-field-error" : "ninfer-field-hint" }, feedback.error || feedback.message) : null);
    }

    function BundledTuning({ controller, model, state, editor, disabled }) {
      const [applied, setApplied] = React.useState(null);
      const item = deploymentTemplate(state.data, model, editor.config);
      if (!item) return recipeBook(state.data)?.deployments.some(row => row.targets.includes(model.id)) ?
        h("p", { className: "ninfer-field-hint", role: "status" }, t("无法核对内置配方与当前部署的版本或节点。请刷新部署并重新读取启动配置。")) : null;
      const { id } = model, draft = editor.variant.draft;
      let patch;
      try { patch = tuningScope(model, editor.config)?.fromRecipe(item.values, draft); }
      catch { /* Do not partially apply a patch to a different field schema. */ }
      const apply = () => {
        const live = controller.getSnapshot();
        const current = live.deployments?.models?.find(row => row.id === id);
        if (disabled || !patch || !current || live.deploymentLaunchEditors[id] !== editor ||
          stable(deploymentTemplate(live.data, current, editor.config)) !== stable(item) ||
          presetAccess(live, current, true).manageDisabled || !controller.editDeploymentLaunch(id, () => patch.draft, editor)) return false;
        setApplied(patch.draft);
        return true;
      };
      return h("details", { className: "li-variant-transfer", "data-recipe-tuning": id },
        h("summary", null, t("内置配方 · Mia {} · {} 上下文", item.version, compactNumber(item.values.CONTEXT, "tokens"))),
        patch ? h(React.Fragment, null,
          h("p", { className: "ninfer-field-hint" }, t("只替换副本中的下列参数，清空逐路上下文上限。其他参数和附加参数保留。")),
          h("code", null, Object.entries(item.values).map(([key,value]) => `${key}: ${draft.values[key] ?? "—"} → ${value}`).join(" · ")),
          applied === draft ? h("p", { role: "status", className: "ninfer-field-hint" }, t("已填入副本。请核对后以新名称保存。")) :
          h(Button, { disabled, "data-recipe-tune": id, onClick: apply }, t("确认填入副本"))) :
        h("p", { className: "ninfer-field-error", role: "status" }, t("当前参数或字段范围不兼容，未填入配方。")));
    }

    function DeploymentVariant({ controller, model, state, editor, review, disabled }) {
      const { id } = model, { variant, config } = editor;
      const access = presetAccess(state, model, true);
      const [name, setName] = React.useState("");
      const [source, setSource] = React.useState(() => access.choice?.mode === "preset" ? access.selected : null);
      const [confirm, setConfirm] = React.useState(null);
      const selected = access.presets.find(row => samePreset(row, source));
      const locked = disabled || access.manageDisabled || !access.supported;
      const trimmed = name.trim();
      const issue = !trimmed ? "" : !variantNameValid(trimmed) ? t("请使用不含凭据的可显示名称（最多 80 个字符）。")
        : [...access.presets, ...savedPresets(config.presets)].some(row => row.name === trimmed) ? t("已存在同名预设，请为副本取新名称。") : "";
      const saveDisabled = Boolean(locked || !trimmed || issue || !review.input);
      const loadDisabled = Boolean(locked || !selected?.updatedAt || selected.stale);
      const load = approved => {
        if (loadDisabled || approved && (confirm?.editor !== editor || !samePreset(selected, confirm))) return false;
        if (!approved && (review.dirty || variant.draft !== editor.draft)) { setConfirm({ ...selected, editor }); return false; }
        setConfirm(null);
        return controller.deploymentPreset(id, "load-preset", selected.name, selected.updatedAt, editor);
      };
      return h("section", { className: "li-variant-editor", "data-variant-editor": id, "aria-label": t("另存参数方案") },
        h("div", { className: "li-multi-row" }, h("h4", null, t("另存参数方案")),
          h(Button, { variant: "ghost", disabled: Boolean(editor.pending), "data-variant-cancel": id,
            onClick: () => controller.setDeploymentLaunchOpen(id, true, { variant: false, expected: editor }) }, t("放弃副本，返回原草稿"))),
        h("p", { className: "ninfer-field-hint" }, t("在下方调整副本参数，再以新名称保存为此部署的预设。共用原权重和节点，不改原配置，不启动服务。")),
        h(DeploymentCapacityLine, { source: "variant", label: variant.source ? t("副本来源 · {}", variant.source) : t("副本来源 · 手动草稿"), values: review.input?.values ?? variant.draft.values }),
        h(BundledTuning, { controller, model, state, editor, disabled: locked }),
        access.presets.length ? h("div", { className: "li-preset-edit" },
          h("select", { className: "ninfer-input", "aria-label": t("选择副本来源预设"), "data-variant-source": id, value: selected?.name || "", disabled: locked,
            onChange: e => { setSource(access.presets.find(row => row.name === e.target.value)); setConfirm(null); } },
            h("option", { value: "" }, t("选择预设")), access.presets.map(row => h("option", { key: row.name, value: row.name, disabled: Boolean(row.stale || !row.updatedAt) }, row.name, row.stale ? t("（已失效）") : ""))),
          h(Button, { "data-variant-load": id, disabled: loadDisabled, onClick: () => load(false) }, t("载入后另存"))) : null,
        confirm?.editor === editor && samePreset(selected, confirm) ? h("div", { className: "li-preset-confirm" },
          h("span", null, t("载入「{}」会替换当前副本的修改，原草稿不变。", selected.name)),
          h(Button, { onClick: () => setConfirm(null) }, t("取消")),
          h(Button, { "data-variant-confirm-load": id, disabled: loadDisabled, onClick: () => load(true) }, t("确认载入"))) : null,
        h("div", { className: "li-preset-edit" },
          h("input", { className: "ninfer-input", "aria-label": t("新方案名称"), placeholder: t("新方案名称"), "data-variant-name": id,
            value: name, autoComplete: "off", maxLength: 80, disabled: locked, onChange: e => setName(e.target.value) }),
          h(Button, { "data-variant-save": id, variant: "primary", disabled: saveDisabled,
            onClick: () => !saveDisabled && controller.deploymentPreset(id, "save-preset", trimmed, undefined, editor) }, t("保存为新预设"))),
        issue ? h("p", { className: "ninfer-field-error", role: "status" }, issue) : null,
        h(DeploymentTuningJSON, { controller, model, editor, review, disabled: locked }));
    }

    function DeploymentLaunchEditor({ controller, state, editor, model, target, unavailable, profileDirty }) {
      const { id } = model, { config, draft, pending, preview, error, notice, variant } = launchEditing(editor);
      const stale = editor.stale || Boolean(config && editor.binding && editor.binding !== variantBinding(model));
      const choice = presetChoice(state, id, true);
      const review = config ? deploymentLaunchReview(launchEditing(editor), model) : {};
      const job = model.launchJob, applying = job?.status === "starting";
      const working = unavailable || Boolean(pending) || deploymentOperating(model);
      const editable = config?.editable === true && !hasFixedDeploymentLaunch(model, editor) && !stale && !unavailable && !deploymentOperating(model) && (!pending || pending === "preview");
      const canUseDefaults = config?.editable && config.defaults;
      const onEdit = (patch) => controller.editDeploymentLaunch(id, (value) => ({ ...value, ...patch }), variant ? editor : undefined);
      const onField = (field, next) => controller.editDeploymentLaunch(id, (value) => {
        if (field.readonly || field.readOnly) return value;
        const values = { ...value.values, [field.key]: next };
        if (next === undefined) delete values[field.key];
        return { ...value, values };
      }, variant ? editor : undefined);
      const status = stale ? t("已保存的配置版本发生变化。草稿已保留，请重新读取配置。")
        : config?.editable === false ? t("此部署启动配置为只读。")
        : variant ? t("正在编辑参数副本")
        : review.dirty ? t("修改尚未保存") : config ? t("配置已同步") : "";
      const pendingLabel = { options: t("读取中…"), preview: t("正在生成命令…"), save: t("保存中…"), start: t("提交中…"),
        "save-preset": t("正在保存预设…"), "load-preset": t("正在恢复预设…"), "delete-preset": t("正在删除预设…") }[pending];
      return h("section", { className: "localinfer-deploy-launch", id: target, "aria-label": t("{} 启动配置", model.name || id) },
        h("div", { className: "localinfer-lane-head" }, h("span", { className: stale ? "ninfer-field-error" : review.dirty ? "li-edited" : "ninfer-muted", role: "status" }, pendingLabel || (applying ? t("正在应用启动配置…") : status)),
          h("div", { className: "localinfer-launch-actions" },
            canUseDefaults ? h(Button, { variant: "ghost", "data-deployment-launch-action": "defaults",
              disabled: !editable || stale || applying || deploymentLaunchDefaultDraft(draft, config) === draft,
              title: t("恢复草稿的可编辑参数，并清空附加参数与自定义通道上限。"), onClick: () => controller.restoreDeploymentLaunchDefaults(id) }, t("使用配方默认值")) : null,
            h(Button, { icon: "refresh", variant: "ghost", disabled: working, "data-deployment-launch-action": "options", onClick: () => controller.reloadDeploymentLaunch(id) },
              variant && config ? t("放弃原草稿和副本并重新读取") : review.dirty ? t("放弃草稿并重新读取") : t("重新读取配置")))),
        pendingLabel ? h("progress", { className: "li-preset-progress", "aria-label": pendingLabel }) : null,
        error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: error })) : null,
        notice ? h("p", { className: "ninfer-field-hint", role: "status" }, notice) : null,
        config?.editable && choice && !variant ? h("p", { className: "ninfer-field-hint" }, choice.mode === "preset"
          ? t("这里编辑手动草稿。要调整预设「{}」，请先在下方选择并载入草稿，再另存或确认覆盖。", choice.name)
          : t("手动草稿不参与自动托管。要应用草稿，请先选择手动模式。")) : null,
        config?.editable && variant ? h(DeploymentVariant, { key: id + config.revision, controller, model, state, editor, review, disabled: working || stale })
          : config?.editable && !hasFixedDeploymentLaunch(model, editor) ? h(React.Fragment, null,
            h("div", { className: "li-preset-edit" }, h(Button, { icon: "copy", "data-variant-open": id, disabled: working || stale || presetAccess(state, model, true).manageDisabled,
              onClick: () => controller.setDeploymentLaunchOpen(id, true, { variant: true, expected: editor }) }, t("另存参数方案")),
              h("span", { className: "ninfer-field-hint" }, t("复制当前草稿，或导入参数 JSON。"))),
            h("details", { className: "li-variant-manage" }, h("summary", null, t("管理启动预设")),
              h("fieldset", { className: "ninfer-fieldset", disabled: unavailable || stale }, h(PresetForm, { key: id, deployment: true, model, state, controller })))) : null,
        h(DeploymentRecipeDefaults, { defaults: config?.modelDefaults ?? model.recipeDefaults, model, manual: !choice }),
        config ? h(React.Fragment, null,
          config.fields.length ? h(ParameterGroups, { key: id, deployment: true, scope:"deployment:"+id,memory:controller.parameterMemory, fields: config.editable ? config.fields : config.fields.filter(field =>
            !deploymentSecret(field.key + "=value") && !deploymentSecret(draft.values[field.key])), saved: config.values, values: review.input?.values ?? draft.values,
            renderField: (field) => h(DeploymentLaunchField, {
              key: field.key, field, id: target + "-field-" + encodeURIComponent(field.key), editable,
              value: owns(draft.values, field.key) ? draft.values[field.key] : undefined,
              recipeDefault: owns(config.defaults, field.key) ? config.defaults[field.key] : undefined, onChange: (next) => onField(field, next),
            }) }) : null,
          config.editable || draft.laneContexts.length ? h(ParameterDisclosure,{label:t("每通道上下文上限"),count:draft.laneContexts.length,
            modified:stable(config.laneContexts)!==stable(draft.laneContexts)},h(LaneContextsEditor, { lanes: draft.laneContexts,
            ...deploymentLanePolicy(draft.values, config, model), disabled: !editable, onChange: (laneContexts) => onEdit({ laneContexts }) })) : null,
          config.editable || draft.args.length ? h(ParameterDisclosure,{label:t("附加命令行参数"),count:draft.args.length,
            modified:stable(launchArgRows(config.extraArgs))!==stable(draft.args)},h(DeploymentLaunchArgs, { args: draft.args, disabled: !editable, onChange: (args) => onEdit({ args }) })) : null,
          review.error ? h("p", { className: "ninfer-field-error", role: "status" }, review.error) : null,
          h("div", { className: "localinfer-launch-actions", "data-dirty": Boolean(review.dirty) },
            h(Button, { disabled: working || stale || !review.input, "data-deployment-launch-action": "preview", onClick: () => controller.previewDeploymentLaunch(id) }, t("预览命令")),
            !variant ? h(Button, { disabled: working || stale || !editable || !review.dirty || !review.input, "data-deployment-launch-action": "save", onClick: () => controller.saveDeploymentLaunch(id) }, t("保存启动配置")) : null,
            !variant ? h(Button, { variant: "primary", disabled: Boolean(choice) || waitingForChoice(state, id, true) || working || !editable || review.dirty || !review.current || profileDirty || !deploymentLaunchStartAllowed(model),
              "data-deployment-launch-action": "start", onClick: () => controller.startDeploymentLaunch(id) }, deploymentRunning(model) ? t("应用并重启") : t("应用并启动")) : null),
          h("p", { className: "ninfer-field-hint", role: "status" }, variant ? t("副本仅用于另存，请在上方填写新方案名称。")
            : choice ? t("如需应用编辑器参数，请在卡片上选择「手动 · 当前配置」。")
            : preview && !review.current ? t("此预览已过期，请重新预览。")
            : review.dirty ? t("保存启动配置后，需预览已保存版本才能应用。")
            : !review.current ? t("应用前请预览已保存的启动配置。") : ""),
          preview ? h(DeploymentLaunchPreview, { preview, current: review.current, controller }) : null) : null);
    }

    function DeploymentPairStatus({ pair, job }) {
      const progress = job?.progress;
      const failed = job?.status === "error" && job.error;
      if (!pair && !progress && !failed) return null;
      const labels = translatedLabels({ running: "运行中", stopped: "已停止", unknown: "状态未知" });
      const ranks = topologyRows(pair?.ranks).sort((a, b) => a.rank - b.rank);
      const active = job?.status === "starting" || job?.status === "stopping";
      const label = t(text(progress?.label || progress?.stage)) || (job?.status === "stopping" ? t("停止中") : t("启动中"));
      const percent = Number.isFinite(progress?.percent) && progress.percent >= 0 && progress.percent <= 100 ? progress.percent : undefined;
      return h(React.Fragment, null,
        progress ? h("div", { className: "li-job-stage", role: "status", "data-launch-stage": progress.stage },
          h("span", { title: progress.updatedAt ? deploymentDate(progress.updatedAt) : undefined }, active ? label : t("上次任务 · {}", label)),
          percent != null ? h("span", null, `${Math.round(percent)}%`) : null,
          active ? h("progress", { className: "li-preset-progress", max: 100, value: percent, "aria-label": label }) : null) : null,
        pair ? h("div", { className: "localinfer-deploy-evidence", "data-deployment-ranks": true, role: "status" },
          !ranks.length ? h("span", null, t("Rank 状态待确认")) : null,
          ...ranks.map((rank) => h("span", { key: rank.rank, "data-deployment-rank": rank.rank },
            [`Rank ${rank.rank}`, rank.host, labels[rank.status] || labels.unknown].filter(Boolean).join(" · "))),
          pair.sidecar ? h("span", null, [t("视觉服务"), pair.sidecar.host, labels[pair.sidecar.status] || labels.unknown].filter(Boolean).join(" · ")) : null) : null,
        failed ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: failed })) : null);
    }

    function DeploymentDetailTabs({ current, select, launch, profile, records, locked = false }) {
      const tabs = [["overview", t("方案概览")], ...(launch ? [["launch", t("启动配置")]] : []),
        ...(records ? [["records", t("诊断与验收")]] : []), ...(profile ? [["profile", t("模型工作区")]] : [])];
      if (tabs.length < 2) return null;
      return h("div", { className: "li-multi-detail-tabs", role: "group", "aria-label": t("部署详情") }, tabs.map(([key, label]) =>
        h(Button, { key, variant: current === key ? "secondary" : "ghost", "aria-pressed": current === key,
          "data-multi-detail": key, disabled: locked && key === "launch" && current !== key, onClick: () => select(key) }, label)));
    }

    // Keep the recipe's measurements, the selected version and the submitted
    // job separate. A healthy endpoint is not evidence for a proposed budget.
    function deploymentCheck(state, model, access) {
      if (!access.selected) return;
      const record = launchPreviewRecord(state, model, true, access.choice);
      if (!record || record.identity !== model.launchPreference?.identity ||
        record.plan?.id != null && record.plan.id !== model.id || record.plan?.mode && record.plan.mode !== access.choice.mode) return;
      return record;
    }

    function DeploymentCapacityLine({ source, label, values, version }) {
      const context = values?.contextMode === "auto" ? "auto" : values?.CONTEXT ?? values?.contextWindow ?? values?.context;
      const vision = values?.VISION ?? values?.vision;
      const tokens = value => {
        const count = positiveInteger(value);
        if (!count) return t("未报告");
        const short = count >= 1048576 && count % 524288 === 0 ? count / 1048576 + "M" : compactNumber(count, "tokens");
        return h("span", { title: deploymentTokenCount(count) }, short);
      };
      const items = [[t("上下文窗口"), context === "auto" ? t("自动") : tokens(context)], [t("KV 共享池"), tokens(values?.POOL_TOKENS ?? values?.poolTokens)],
        [t("并发请求"), positiveInteger(values?.PARALLEL ?? values?.parallel) || t("未报告")], [t("输出上限"), tokens(values?.MAX_TOKENS ?? values?.defaultMaxTokens)],
        [t("视觉"), typeof vision === "boolean" ? vision ? t("开启") : t("关闭") : t("未报告")]];
      return h("div", { className: "li-multi-capacity", "data-multi-capacity": source },
        h("div", null, h("strong", null, label), version ? h("small", null, version) : null),
        h("dl", null, items.map(([key, value]) => h("div", { key }, h("dt", null, key), h("dd", null, value)))));
    }

    function RankBudget({ memory, blocked }) {
      const rows = topologyRows(memory?.ranks);
      if (memory?.kind !== "unified" || !["mia", "controller"].includes(memory.source) || !rows.length ||
        rows.some((row, i) => row.rank !== i || !Number.isFinite(Date.parse(row.observedAt)) ||
          !(deploymentNumber(row.requiredGiB) > 0) || deploymentNumber(row.availableGiB) == null || deploymentNumber(row.shortfallGiB) == null))
        return h("p", { className: "ninfer-field-hint" }, t("未提供本方案的逐 Rank 内存预算。不会用主机总量代替。"));
      const gib = n => (n > 0 && n < .01 ? "< 0.01" : n.toFixed(2)) + " GiB";
      return h("div", { className: "li-multi-ranks", "data-budget-origin": memory.source }, rows.map(row => {
        const shortage = row.shortfallGiB > 0;
        const extras = [[t("权重"), row.weightsGiB], [t("KV 共享池"), row.kvGiB], [t("预填充工作区"), row.prefillGiB],
          [t("运行预留"), row.reserveGiB], [t("视觉服务"), row.visionGiB]].filter(([, n]) => deploymentNumber(n) > 0);
        return h("section", { key: row.rank, "data-budget-rank": row.rank, "data-shortfall": shortage },
          h("div", { className: "li-multi-row" }, h("strong", null, `Rank ${row.rank}`),
            h("strong", { className: shortage ? "ninfer-field-error" : "ninfer-muted" }, shortage ? t("缺口 {}", gib(row.shortfallGiB))
              : t("余量 {}", gib(Math.max(0, row.availableGiB - row.requiredGiB))))),
          h("div", { className: "li-multi-meter", "aria-hidden": true }, h("span", { style: { width: Math.min(100, 100 * row.availableGiB / row.requiredGiB) + "%" } })),
          h("div", { className: "li-multi-row" }, h("span", null, t("可用 {}", gib(row.availableGiB))), h("span", null, t("至少需要 {}", gib(row.requiredGiB)))),
          h("time", { className: "ninfer-field-hint", dateTime: row.observedAt }, t("采样时间 · {}", deploymentDate(row.observedAt))),
          extras.length ? h("details", null, h("summary", null, t("预算分项")),
            h("dl", null, extras.map(([label, n]) => h("div", { className: "li-multi-row", key: label }, h("dt", null, label), h("dd", null, gib(n))))),
            h("p", { className: "ninfer-field-hint" }, t("仅列部分分项。启动门槛还受基线和安全下限约束。"))) : null);
      }), h("p", { className: "ninfer-field-hint" }, memory.source === "controller" ? t("控制器逐节点要求 · 统一内存") : t("配方冷启动预算 · 统一内存"),
        " · ", blocked ? t("本次预检未通过，所列预算不代表可以启动。") : t("可用量来自预检采样，启动前会再次核验。")));
    }

    function DeploymentBudget({ model, controller, access, record, editor, disabled, needsRecheck }) {
      const { choice, selected } = access, automatic = choice?.mode === "auto", named = choice?.mode === "preset";
      const plan = record?.plan, checked = plan && !record.submitted, job = model.launchJob;
      const previewable = automatic && model.launchAuto || named && model.launchNamedPreview;
      const title = choice && !selected ? t("预设已变化，请重新选择。") : named ? t("预设 · {}", selected.name)
        : automatic ? t("自动托管") : editor?.config && deploymentLaunchReview(editor, model).dirty ? t("手动草稿") : t("手动参数");
      const values = choice ? plan?.values ?? (named ? selected : undefined) : !editor?.stale ? editor?.draft?.values ??
        (!model.activeLaunchMode && !model.activeLaunchPreset ? model : undefined) : undefined;
      const failure = Boolean(record?.error || plan?.blocked);
      const stateLabel = record?.pending ? t("正在预检…") : failure ? t("上次预检未通过") : record?.submitted ? t("上次提交")
        : checked ? needsRecheck ? t("预检已过期") : t("预检通过") : previewable ? t("尚未预检") : "";
      const reference = named && selected?.updatedAt ? t("预设版本 · {}", selected.updatedAt) : "";
      return h("section", { className: "li-multi-budget", "data-rank-budget": model.id, "aria-label": t("启动容量与逐 Rank 预算") },
        h("div", { className: "li-multi-row" }, h("h4", null, t("启动容量与逐 Rank 预算")),
          stateLabel ? h("span", { className: failure || needsRecheck && checked ? "ninfer-field-error" : "ninfer-muted", role: "status" }, stateLabel,
            record?.checkedAt ? " · " + deploymentDate(record.checkedAt) : null) : null,
          previewable && selected && record && !needsRecheck && !record.pending ? h(Button, { variant: "ghost", icon: "refresh",
            "data-refresh-preflight": model.id, disabled: Boolean(disabled || access.manageDisabled),
            onClick: () => automatic ? controller.previewAutomatic(model.id, true) : controller.previewNamed(model.id) }, t("重新预检")) : null),
        h(DeploymentCapacityLine, { source: choice?.mode || "manual", label: title, values, version: reference }),
        record?.pending || previewable && selected && !record ? h("p", { className: "ninfer-field-hint" }, record?.pending
          ? t("正在读取节点状态，不会启动模型。") : t("请先预检所选方案。预检不启动模型，也不修改已保存的参数。"))
          : h(RankBudget, { memory: checked && plan.memory, blocked: failure }),
        job?.operation === "start" && job.id === model.id && job.capacity ? h(DeploymentCapacityLine, { source: "submitted", label: t("上次配方提交"),
          version: deploymentDate(job.startedAt), values: job.capacity }) : null,
        deploymentLive(model) ? h(DeploymentCapacityLine, { source: "live", label: t("当前连接"), version: deploymentDate(model.live.checkedAt), values: model.live }) : null);
    }

    function DeploymentReceipts({ state, id, scope = "deployment", history = false }) {
      const rows = (state.jobs || []).filter(job => job.scope === scope && job.id === id && job.jobId && (history || activeJob(job)));
      if (!rows.length) return null;
      return h("div", { className: "li-multi-receipts", "aria-label": t("任务回执") }, rows.map(job => {
        const mode = { start: "manual", "start-preset": "preset", "start-auto": "auto" }[job.operation];
        const saved = state.jobLaunchChoices?.[job.jobId];
        // Names and versions belong to a verified request receipt, never to
        // the currently selected preset or another operation on this target.
        const choice = saved?.scope === scope && saved.id === id && mode && saved.mode === mode ? saved : null;
        const version = mode === "preset" ? choice?.updatedAt : choice?.revision;
        const label = choice && (mode !== "preset" || choice.name) ? choiceName(choice) : operationLabels[job.operation] || t("操作");
        const active = activeJob(job), percent = job.progress?.percent;
        return h("div", { className: "li-multi-receipt", "data-deployment-job": job.jobId, key: job.jobId },
          h("div", { className: "li-multi-row" }, h("strong", null, label), h("span", { role: active ? "status" : undefined }, messageText(job.label || job.status)),
            h("span", { className: "ninfer-muted" }, deploymentDate(job.startedAt))),
          active ? h("progress", { className: "li-preset-progress", max: 100, value: Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent : undefined, "aria-label": label }) : null,
          h("div", { className: "li-multi-row" }, h("code", null, t("任务 {}", job.jobId)), version ? h("span", null, t("版本 {}", version)) : null),
          history && mode === "auto" && job.plan?.id === id && job.plan.mode === "auto" ? h(DeploymentCapacityLine, { source: "receipt", label: t("任务提交参数"), values: job.plan.values }) : null,
          job.error?.message ? h("p", { className: "ninfer-field-error" }, messageText(job.error.message)) : null);
      }));
    }

    function DeploymentProfile({ model, controller, state, disabled, drafts, showParameters = false }) {
      const [pane, setPane] = React.useState(showParameters ? "parameters" : "");
      const entry = state.drafts?.[model.id];
      if (!entry) return null;
      const target = taskTarget(model);
      return h("div", { className: "li-deploy-profile" },
        h("div", { className: "ninfer-deploy-actions", role: "group", "aria-label": t("模型工作区") },
          h("label", { className: "ninfer-checkbox" }, h("input", { type: "checkbox", checked: model.enabled !== false,
            disabled: Boolean(disabled || busyForTarget(state, model.id)), onChange: (event) => controller.setEnabled(model.id, event.target.checked) }), t("纳入计划")),
          [["parameters", t("模型参数")], ["test", t("试运行")], ["logs", t("模型运行日志")]].map(([key, title]) =>
            h(Button, { key, "aria-pressed": pane === key, variant: pane === key ? "secondary" : "ghost", onClick: () => setPane(pane === key ? "" : key) }, title))),
        pane === "logs" ? h(React.Fragment, null, h("p", { className: "ninfer-field-hint" }, t("这里只显示绑定模型的日志，不包含各 Rank 的完整进程日志。")),
          h(Logs, { key: target, controller, state, model, target, drafts }))
          : pane ? h("fieldset", { className: "ninfer-fieldset", disabled }, pane === "parameters" ? h(Parameters, { model, state, controller, entry })
            : h(TestPanel, { key: target, controller, state, model, target, drafts })) : null);
    }

    function DeploymentWeights({ model, editor, stale }) {
      const clean = value => typeof value === "string" && !/[\x00-\x1f\x7f]|:\/\/[^/\s]+@|[?&](?:token|key)=/i.test(value) && !deploymentSecret(value) ? value.trim() : "";
      const bound = key => !stale && !editor?.stale && editor?.binding === variantBinding(model) &&
        editor.config?.fields.some(field => field.key === key && (field.readonly || field.readOnly)) ? clean(editor.config.values[key]) : "";
      const unknown = t("未报告"), serving = model.servingArtifacts;
      const raw = model.rawSourceArtifacts || (!serving ? model.artifacts : null);
      const repo = clean(model.repo) || bound("CHECKPOINT_REPO") || clean(model.repoUrl);
      const local = clean(model.downloadRoot) || bound("MODEL_DIR"), worker = clean(model.remoteRoot) || bound("WORKER_MODEL_DIR");
      const reported = topologyRows(model.pair?.ranks ?? model.ranks);
      // Do not infer rank numbers or host roles from array order, placement,
      // the network diagram, a benchmark, or a dry-run command.
      const counts = new Map();
      for (const { rank } of reported) counts.set(rank, (counts.get(rank) || 0) + 1);
      const ranks = reported.filter(row => Number.isSafeInteger(row.rank) && row.rank >= 0 &&
        (!model.rankCount || row.rank < model.rankCount) && counts.get(row.rank) === 1).sort((a,b) => a.rank - b.rank);
      const targets = [model.nodeIds, model.rankPhysicalHosts, model.placement].map(list => stringIds(list).map(clean).filter(Boolean)).find(list => list.length);
      const rankStatus = row => stale ? t("状态未知") : row.status === "running" ? t("运行中") : row.status === "stopped" ? t("已停止") : t("状态未知");
      const fact = (label, value, hint) => h("div", { key: label }, h("dt", null, label), h("dd", null,
        h("code", null, value || unknown), hint ? h("span", { className: "ninfer-field-hint" }, hint) : null));
      const evidence = raw?.localPresent === false ? t("原始下载目录当前不可访问")
        : raw?.complete === true && raw.localPresent === true ? t("本机文件大小已核对") : raw?.complete === false ? t("当前本机文件不完整") : t("待确认");
      const current = !stale && deploymentLive(model) ? model.live : null;
      return h("details", { className: "li-deploy-weights", "data-deployment-weights": model.id },
        h("summary", null, h("strong", null, t("权重与节点")), h("span", { title: repo }, repo || clean(model.format) || unknown)),
        h("dl", null,
          fact(t("当前模型仓库"), repo), fact(t("格式 / 量化"), [clean(model.format), clean(model.quantization)].filter(Boolean).join(" · ")),
          fact(t("模型 Revision"), clean(model.revision) || bound("CHECKPOINT_REVISION")),
          serving ? fact(t("本机服务输入"), clean(serving.root), serving.complete === true ? t("本机服务输入元数据已核对") : t("当前服务输入待核验")) : null,
          fact(t("本机原始权重"), local, [evidence, raw?.verifiedAt ? t("历史 SHA-256 核验 · ") + deploymentDate(raw.verifiedAt) : ""].filter(Boolean).join(" · ")),
          fact(t("工作节点权重目录"), worker, serving?.remoteVerification === "required-at-start" ? t("远端依赖仍需在启动时复核。") : t("计划路径，不代表远端已校验。")),
          fact(t("计划目标节点"), targets?.join(" · ") || clean(model.placement)),
          fact(t("控制器报告的 Rank"), ranks.length ? ranks.map(row => ["Rank " + row.rank, ...new Set([clean(row.nodeId), clean(row.host), clean(row.role)].filter(Boolean)), rankStatus(row)].join(" · ")).join("\n") : "",
            model.rankCount && ranks.length < model.rankCount ? t("共需 {} 个 Rank，映射未完整报告。", model.rankCount) : ""),
          model.pair?.sidecar ? fact(t("视觉服务"), [clean(model.pair.sidecar.host), rankStatus(model.pair.sidecar)].filter(Boolean).join(" · ")) : null,
          model.recipeDefaults?.poolTokens ? fact(t("配方默认 · KV 共享池"), deploymentTokenCount(model.recipeDefaults.poolTokens)) : null,
          current ? fact(t("当前连接 · KV 共享池"), deploymentTokenCount(current.poolTokens)) : null),
        h("p", { className: "ninfer-field-hint" }, t("权重和节点角色由外部计划绑定。这里不能换权重、重排 Rank 或指定 GPU。"),
          model.recipeDefaults?.poolTokens || current?.poolTokens ? t("共享池是总容量，不是逐 Rank 用量。") : ""));
    }

    function canEditDeploymentExit(state, model) {
      if (typeof model?.stopWithPlugin !== "boolean" || typeof model.catalogRevision !== "string" || !model.catalogRevision ||
          model.placeholder || multiUnavailable(state) || deploymentOperating(model) || state.deploymentLaunchEditors?.[model.id]?.pending) return false;
      const bridge = model.exitPolicyEditable === true && model.exitManaged === true && model.controllerJob?.operation === "start";
      const busy = busyForTarget(state, model.id, "deployment");
      return (!model.actionsDisabled || bridge) && (!busy || bridge && busy.jobId && busy.type === "deployment:start") &&
        !model.actionBlockers?.some(item => item.action === "set-exit-policy" || item.action === "*" && !(bridge && item.code === "DEPLOYMENT_REFRESH_REQUIRED"));
    }

    function DeploymentExitPolicy({ model, state, controller, deleting, saving, selected }) {
      const disabled = deleting || !canEditDeploymentExit(state, model);
      const hint = "localinfer-deployment-exit-" + encodeURIComponent(model.id);
      const label = t("随 DSH 或插件停止");
      const scope = saving ? t("保存中…") : multiUnavailable(state) || !model.catalogRevision ? t("请先刷新部署状态")
        : model.exitManaged === true ? t("仅限本插件启动且身份匹配的实例") : t("从下次启动起");
      const details = t("切换即保存，不会立即停止部署。") + (model.stopWithPlugin ? t("异常退出时只能尝试回收。") : "");
      return h("div", { className: "li-deploy-exit", title: details },
        h("div", { className: "li-multi-row" },
          h("label", { className: "ninfer-checkbox" },
            h("input", { type: "checkbox", role: "switch", "data-deployment-exit-policy": model.id,
              "aria-label": `${label} · ${model.name || model.id}`, "aria-describedby": `${hint}-scope ${hint}-note`,
              checked: model.stopWithPlugin, "aria-checked": model.stopWithPlugin, disabled,
              onChange: event => !disabled && controller.setDeploymentExitPolicy(model.id, model.catalogRevision, event.target.checked) }), label),
          h("span", { id: hint + "-scope", role: "status" }, scope)),
        h("p", { id: hint + "-note" }, model.exitManaged !== true ? t("不接管已有进程。") : null,
          model.stopWithPlugin ? t("关掉此项后，部署会继续占用 GPU，直到手动停止。") : t("退出后仍会运行并占用 GPU，需手动停止。"),
          selected ? details : null));
    }

    function DeploymentModelCard({ model, state, controller, openModel, selected, drafts }) {
      const [removing, setRemoving] = React.useState(null);
      const [detail, setDetail] = React.useState("overview");
      const status = deploymentStatus(model), runtime = model.runtime, artifacts = model.artifacts, benchmark = model.benchmark, authority = model.authority, live = model.live;
      const value = (item) => item == null || item === "" || (Array.isArray(item) && !item.length) ? t("待确认") : Array.isArray(item) ? item.map(text).join(" · ") : text(item);
      const field = (label, item, code = false) => h("div", { key: label }, h("dt", null, label), h("dd", null, code ? h("code", null, value(item)) : item && typeof item === "object" && item.type ? item : value(item)));
      const repoURL = /^https?:\/\//i.test(model.repoUrl || "") ? model.repoUrl : /^[\w.-]+\/[\w.-]+$/.test(model.repo || "") ? "https://huggingface.co/" + model.repo : /^https?:\/\//i.test(model.repo || "") ? model.repo : "";
      const stageLabels = { unknown: t("阶段待确认"), blocked: t("等待解除阻塞"), planned: t("等待部署计划"), metadata: t("读取仓库元数据"), downloading: t("下载权重"), paused: t("下载已暂停"), verifying: t("校验文件"), verified: t("文件校验完成"), verify_local: t("校验本机完整权重"), sync_ipv6: t("通过 IPv6 同步权重"), verify_remote: t("校验远端完整权重"), provisioned: t("权重已同步"), awaiting_weights: t("等待完整权重"), waiting_memory: t("等待可用内存"), memory_blocked: t("可用内存不足"), binding_pending: t("等待生产绑定"), production_binding_pending: t("等待生产绑定"), plan_binding_mismatch: t("当前计划与控制器不匹配"), local_artifacts_missing: t("当前本机权重缺失"), interrupted: t("旧任务已中断"), cleanup_required: t("需先停止并清理遗留资源"), preparation_required: t("生产接入待准备"), verify_before_start: t("核验启动前置条件"), launch: t("启动引擎"), loading: t("加载模型与编译内核"), acceptance: t("执行实机验收"), serving: t("推理服务运行中"), stopped: t("当前未运行"), downloaded: t("权重已下载"), ready: t("等待启动"), starting: t("启动引擎"), testing: t("执行验收"), running: t("运行中") };
      const access = presetAccess(state, model, true), task = access.busy ?? state.busy;
      const busy = task?.id === model.id && task?.type?.startsWith("deployment:"), unavailable = Boolean(task || model.actionsDisabled || multiUnavailable(state));
      const blockers = Array.isArray(model.actionBlockers) ? model.actionBlockers : [];
      const cleanup = deploymentCleanupRequired(model), hasEditor = hasDeploymentLaunchEditor(model);
      const editor = hasEditor ? state.deploymentLaunchEditors?.[model.id] : null;
      const editorTarget = "localinfer-deployment-launch-" + encodeURIComponent(model.id);
      const name = model.name || model.id, pinned = Boolean(model.pinned);
      const pinLabel = pinned ? t("取消置顶") : t("置顶");
      const twoNodes = (model.graph?.nodes?.length || model.rankCount || model.pair?.ranks?.length) === 2;
      const preset = access.choice && access;
      const checked = deploymentCheck(state, model, access);
      const blocked = Boolean(checked?.error || checked?.plan?.blocked);
      const needsRecheck = Boolean(preset?.selected && (preset.needsRecheck || blocked));
      const paired = [["start", twoNodes ? t("启动双机") : t("启动部署")], ["stop", twoNodes ? t("停止双机") : t("停止部署")]];
      const pairActions = model.pair ? cleanup ? paired.slice(1) : paired : cleanup ? []
        : preset ? [["start", t("启动部署")]] : [];
      const deleting = Boolean(removing && model.catalogRevision === removing), canManage = Boolean(model.catalogRevision);
      const lockCatalog = Boolean(unavailable || deploymentOperating(model) || editor?.pending);
      const profile = model.profile && state.drafts?.[model.profile.id] ? model.profile : null;
      const page = editor?.open ? "launch" : detail === "profile" && !profile ? "overview" : detail;
      const selectDetail = key => {
        if (key === "launch") {
          if (unavailable || deleting || !hasEditor) return false;
          if (!selected) openModel(model.id);
          return controller.setDeploymentLaunchOpen(model.id, true);
        }
        if (editor?.open && !controller.setDeploymentLaunchOpen(model.id, false)) return false;
        setDetail(key);
      };
      const toggleEditor = () => selectDetail(selected && editor?.open ? "overview" : "launch");
      const profileDirty = dirty(state.drafts?.[model.profile?.id || model.profileId]);
      const unsaved = access.unsaved || profileDirty || Boolean(editor?.variant);
      const startIssue = editor?.variant ? t("请先保存或取消参数副本，再启动部署。") : preset ? "" : model.profile?.enabled === false ? t("请打开模型并勾选「纳入计划」。") : unsaved ? t("请先保存或撤销修改。") : "";
      const pin = canManage ? h(Button, {
        icon: "pin", variant: "ghost", className: "localinfer-pin-button", "data-deployment-pin": true,
        "aria-pressed": pinned, title: pinLabel, "aria-label": `${pinLabel} ${name}`, disabled: lockCatalog,
        onClick: () => controller.changeDeployment(pinned ? "unpin" : "pin", model.id),
      }) : null;
      const remove = canManage ? h(Button, { icon: "trash", variant: "ghost", className: "li-deployment-trash",
        "aria-expanded": deleting, "aria-label": t("删除部署 {}", name), "data-deployment-delete": true,
        title: unsaved ? t("请先保存或撤销修改。") : model.deleteBlocker ? messageText(model.deleteBlocker) : t("删除部署 {}", name),
        disabled: lockCatalog || !model.canDelete || unsaved, onClick: () => setRemoving(deleting ? null : model.catalogRevision) }) : null;
      const operations = Object.entries(deploymentActions).filter(([operation]) =>
        (!model.pair || !["start", "stop"].includes(operation)) &&
        (operation !== "start" || !preset && (!hasEditor || hasFixedDeploymentLaunch(model, editor))) &&
        (!cleanup || operation === "stop") && (!authority || model.actions?.includes(operation) || blockers.some((blocker) => blocker.action === operation)));
      const available = operations.filter(([operation]) => deploymentAllowed(model, operation));
      const unavailableOperations = operations.filter(([operation]) => !deploymentAllowed(model, operation));
      const actionButton = ([operation, label]) => {
        if (operation === "start" && preset) {
          if (needsRecheck) {
            const caption = checked?.pending ? t("正在预检…") : checked ? t("重新预检") : t("预检方案");
            const disabled = Boolean(unavailable || deleting || checked?.pending || preset.canRecheck === false || preset.manageDisabled || preset.changing);
            return h(Button, { key: operation, "data-deployment-recheck": model.id,
              ...(preset.needsRecheck && { [preset.automatic ? "data-auto-preview" : "data-named-preview"]: model.id }),
              className: "li-preset-launch", icon: checked ? "refresh" : "check", variant: "primary", disabled,
              "aria-label": `${caption} ${name} · ${choiceName(preset.choice)}`, title: t("仅预检，不启动模型。"),
              onClick: () => !disabled && (preset.automatic ? controller.previewAutomatic(model.id, true) : controller.previewNamed(model.id)) }, caption);
          }
          const caption = preset.waiting ? t("提交中…") : preset.running && !preset.alreadyActive ? preset.startLabel : label;
          const disabled = Boolean(unavailable || deleting || preset.startDisabled || checked?.pending);
          return h(Button, { key: operation, "data-deployment-action": "start", className: "li-preset-launch", icon: preset.running ? "refresh" : "play",
            variant: "primary", disabled, "aria-label": `${caption} ${name} · ${choiceName(preset.choice)}`,
            title: preset.blocked || `${caption} · ${choiceName(preset.choice)}`, onClick: () => !disabled && controller.deploymentAction("start", model.id) }, caption);
        }
        const allowed = deploymentAllowed(model, operation) && !(operation === "start" && startIssue);
        const blocker = blockers.find((item) => item.action === operation);
        const submitting = busy && task.type === "deployment:" + operation;
        const running = deploymentOperating(model) && model.launchJob.operation === operation;
        const icon = { start: "play", stop: "stop", download: "download", pause: "pause", resume: "resume", test: "check" }[operation];
        const caption = submitting ? t("提交中…") : running ? operation === "start" ? t("启动中") : t("停止中")
          : cleanup && operation === "stop" && !model.pair ? t("停止并清理") : label;
        const disabled = unavailable || deleting || deploymentOperating(model) || !allowed || operation === "start" && waitingForChoice(state, model.id, true);
        return h(Button, {
          key: operation, "data-deployment-action": operation, icon, "aria-label": `${caption} ${name}`,
          variant: operation === "start" && allowed ? "primary" : "secondary",
          disabled, className: selected && allowed ? "li-preset-launch" : "",
          title: operation === "start" && startIssue ? startIssue : blocker?.message ? t(blocker.message) : !allowed ? t("当前路线未开放此操作") : state.deploymentsError ? t("请先刷新部署状态")
          : model.pair && operation === "start" ? t("使用已保存的启动配置启动所有 Rank") : label,
          onClick: () => !disabled && controller.deploymentAction(operation, model.id),
        }, selected && allowed ? caption : null);
      };
      const route = [model.engine || model.backendId, model.quantization || model.format].filter(Boolean).join(" · ");
      const queueActive = state.jobs?.some(job => job.scope === "deployment" && job.id === model.id && job.jobId && activeJob(job));
      const stage = stageLabels[model.stage] || text(model.stage) || t("阶段待确认");
      const working = cleanup || /^(queued|downloading|paused|verifying|syncing|preparing|provisioning|building|starting|loading|stopping|testing)$/i.test(model.status || "");
      const downloading = /^(downloading|verifying|paused)$/i.test(model.status || "");
      const artifactStatus = model.servingArtifacts
        ? (artifacts?.complete === true ? t("当前服务输入完整") : artifacts?.complete === false ? t("当前服务输入不完整") : t("当前服务输入待核验"))
        : (artifacts?.localPresent === true && artifacts.complete === true ? t("当前本机文件完整") : artifacts?.localPresent === false ? t("当前本机文件缺失") : artifacts?.complete === false ? t("当前本机文件不完整") : "");
      const hasAction = available.length > 0 || pairActions.some(([action]) => deploymentAllowed(model, action));
      const issue = messageText(model.error || (!hasAction && blockers.find((blocker) => blocker.action === "start")) || "");
      return h("article", { className: "ninfer-deploy-model" + (selected && editor?.open ? " is-editing-launch" : ""), "data-deployment-id": model.id, "data-multi-selected": Boolean(selected),
        "data-deployment-status": model.pair ? model.status : cleanup ? "orphaned" : live?.status || model.status || "unknown", "data-deployment-authority": authority?.kind || "unverified" },
        h("div", { className: "ninfer-deploy-model-head" }, h("h3", null, selected ? name : h("button", { type: "button", className: "li-deployment-name",
          "data-open-deployment": model.id, "aria-label": t("打开部署 {}", name), onClick: () => openModel(model.id) }, name, h(Icon, { name: "chevron", size: 14 }))),
          h("span", { className: "ninfer-badge ninfer-badge--" + status.tone }, h("span", { className: "ninfer-dot", "aria-hidden": true }), status.label)),
        route ? h("p", { className: "ninfer-deploy-route" }, route) : null,
        hasEditor || model.managedRanks || model.backendId === "tensorfold" ? h(DeploymentWeights, { model, editor, stale: multiUnavailable(state) }) : null,
        !cleanup ? h(CardPreset, { key: model.id, deployment: true, model, state, controller,
          access: needsRecheck ? { ...access, startDisabled: true } : access, locked: deleting || unavailable,
          preflightAction: Boolean(preset?.needsRecheck), manage: toggleEditor }) : null,
        typeof model.stopWithPlugin === "boolean" ? h(DeploymentExitPolicy, { model, state, controller, deleting, selected,
          saving: busy && task.type === "deployment:set-exit-policy" }) : null,
        model.actionsDisabled && !deploymentOperating(model) ? h("p", { className: "ninfer-field-error", role: "status" }, t("部署状态需要重新核验。")) : null,
        startIssue ? h("p", { className: "ninfer-field-hint", role: "status" }, startIssue) : null,
        (working || artifactStatus) && !(deploymentOperating(model) && model.launchJob?.progress) ? h("p", { className: "ninfer-deploy-stage" }, working ? stage : artifactStatus) : null,
        downloading ? h(DownloadProgress, { models: [model], label: (model.name || model.id) + t(" 权重准备进度") }) : null,
        issue ? h("p", { className: "ninfer-deploy-issue", title: issue }, issue) : null,
        state.deploymentActionErrors[model.id] ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: state.deploymentActionErrors[model.id] })) : null,
        available.length || pairActions.length || hasEditor || canManage ? h("div", { className: "ninfer-deploy-actions", role: "group", "aria-label": name + t(" 部署操作") },
          pin, pairActions.map(actionButton), available.map(actionButton), hasEditor ? h(Button, { icon: "settings", "data-deployment-launch-toggle": true, "aria-expanded": Boolean(selected && editor?.open),
            "aria-label": blocked && !editor?.open ? t("调整参数 · {}", name) : t("{} 启动配置", name), title: editor?.open ? t("收起启动配置") : t("启动配置"),
            className: "li-preset-launch", "aria-controls": selected && editor?.open ? editorTarget : undefined,
            disabled: deleting || (editor?.open ? editor.pending === "save" || editor.pending === "start" || editor.pending?.endsWith("-preset") : unavailable),
            onClick: toggleEditor }, selected && editor?.open ? t("收起启动配置") : editor?.variant ? t("继续编辑副本") : blocked ? t("调整参数") : t("启动配置")) : null, remove) : null,
        deleting ? h("div", { className: "li-delete-deployment", role: "group", "aria-label": t("删除部署 {}", name),
          onKeyDown: (event) => { if (event.key === "Escape") setRemoving(null); } },
          h("strong", null, t("删除部署「{}」？", name)), h("p", null, t("部署登记和启动配置将移入回收站。各节点的权重和运行时会保留。")),
          h("div", { className: "localinfer-launch-actions" },
            h(Button, { autoFocus: true, disabled: Boolean(task), onClick: () => setRemoving(null) }, t("取消")),
            h(Button, { variant: "danger", disabled: lockCatalog || !model.canDelete || unsaved, "data-confirm-deployment-delete": true,
              onClick: async () => { if (await controller.changeDeployment("delete", model.id, removing)) { setRemoving(null); if (selected) openModel(null); } } }, t("确认删除")))) : null,
        selected && model.deleteBlocker ? h("p", { className: "ninfer-field-hint" }, t("删除受限 · {}", messageText(model.deleteBlocker))) : null,
        h(DeploymentPairStatus, { pair: model.pair, job: !queueActive && (!model.launchJob?.id || model.launchJob.id === model.id) ? model.launchJob : null }),
        selected ? h(DeploymentDetailTabs, { current: page, select: selectDetail, launch: hasEditor, profile, records: true, locked: unavailable || deleting }) : null,
        h(DeploymentReceipts, { state, id: model.id, history: selected && page === "records" }),
        selected && page === "overview" ? h("div", { className: "li-multi-overview" },
          h(DeploymentBudget, { model, controller, access, record: checked, editor, disabled: unavailable || deleting, needsRecheck }),
          h(DeploymentDiagram, { graph: model.graph, model })) : null,
        selected && page === "launch" ? h(DeploymentLaunchEditor, { controller, state, editor, model, target: editorTarget, unavailable: unavailable || deleting, profileDirty })
          : !selected || page === "overview" ? h(DeploymentRecipeDefaults, { defaults: model.recipeDefaults, model, manual: !preset }) : null,
        selected && page === "profile" && profile ? h(DeploymentProfile, { controller, state, model: profile, drafts, disabled: unavailable || deleting }) : null,
        selected && page === "records" ? h("section", { className: "ninfer-deploy-details", "data-deployment-details": true, "aria-label": t("诊断与验收") },
          h(DeploymentHistory, { model, result: state.deploymentResults?.[model.id] }),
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
        authority ? h("details", { className: "localinfer-deploy-authority" }, h("summary", null, t("当前路线依据 · ") + deploymentDate(authority.updatedAt)), h("code", null, authority.source || t("来源未报告")), authority.controllerSource ? h("code", null, authority.controllerSource) : null, authority.checkpointSource ? h("code", null, authority.checkpointSource) : null, runtime?.source ? h("code", null, runtime.source) : null, runtime?.imageId ? h("code", null, "Image ID · " + runtime.imageId) : null, artifacts?.verificationSource ? h("code", null, artifacts.verificationSource) : null) : null)) : null);
    }

    function DeploymentGroup({ group, controller, state, openModel }) {
      const names = group.nodes.map((node) => node.label);
      return h("section", { className: "li-machine-group", "data-deployment-group": group.key },
        h("div", { className: "li-group-header" }, h("h3", null, names.length ? names.map((name, index) => h("span", { key: group.nodes[index].id },
          h(Icon, { name: "computer", size: 16 }), name)) : t("运行节点待确认")),
          h("span", { className: "ninfer-muted" }, t("{} 个模型", group.models.length))),
        h("div", { className: "ninfer-deploy-models" }, group.models.map((model) =>
          h(model.profileOnly ? DistributedProfileCard : DeploymentModelCard, { key: model.id, model, state, controller, openModel }))));
    }

    function DistributedProfileCard({ model, state, controller, openModel, selected, drafts }) {
      const profile = model.profile, name = model.name || model.id;
      const entry = state.drafts?.[profile.id], quick = modelLaunchControls(state, profile, entry);
      const network = state.deployments?.network;
      const externalService = network?.endpointIds?.includes(profile.id);
      const [review, setReview] = React.useState(null);
      const [detail, setDetail] = React.useState("overview");
      const editor = entry && launchAvailable(state.data, profile, entry.value);
      const page = detail === "launch" && !editor || detail === "profile" && !entry ? "overview" : detail;
      const managedRpc = !externalService && rpcPeers(profile).length>0 && canCopyInstance(state.data,profile);
      const access = presetAccess(state, profile, false), chosen = access.choice;
      const record = launchPreviewRecord(state, profile, false, chosen);
      const recheck = chosen?.mode === "auto" && access.selected && Boolean(access.needsRecheck || record?.error || record?.plan?.blocked);
      const reviewing = Boolean(review && review === network?.revision);
      const stale = Boolean(state.deploymentsError || state.deployments?.stale || state.deployments?.refreshError || state.liveError);
      const locked = Boolean(stale || reviewing || quick.busy);
      const caption = externalService ? quick.running ? t("断开服务") : t("连接服务") : quick.running ? quick.stopLabel : quick.startLabel;
      const pin = model.pinned ? t("取消置顶") : t("置顶");
      const canUngroup = Boolean(network?.layout?.placements?.some((item) => item.modelId === profile.id)) && !quick.busy && !multiUnavailable(state);
      const start = () => !locked && !quick.startDisabled && !recheck && controller.startModel(profile.id, "distributed");
      return h("article", { className: "ninfer-deploy-model", "data-deployment-id": model.id, "data-multi-selected": Boolean(selected) },
        h("div", { className: "ninfer-deploy-model-head" }, h("h3", null, selected ? name : h("button", { type: "button", className: "li-deployment-name",
          "data-open-deployment": model.id, onClick: () => openModel(model.id) }, name, h(Icon, { name: "chevron", size: 14 }))), h(Badge, { model: profile })),
        h("span", { className: "ninfer-deploy-route" }, model.engine, rpcPeers(profile).length ? " · RPC" : null),
        h(CardPreset, { key: profile.id, model: profile, state, controller, origin: "distributed", locked,
          access: recheck ? { ...access, startDisabled: true } : access, preflightAction: Boolean(recheck) }),
        h("div", { className: "ninfer-deploy-actions", role: "group", "aria-label": name + t(" 部署操作") },
          h(Button, { icon: "pin", variant: "ghost", "aria-pressed": model.pinned, className: "localinfer-pin-button", title: pin,
            "aria-label": `${pin} ${name}`, disabled: locked, onClick: () => controller.togglePin(profile.id) }),
          managedRpc ? h(Button,{icon:"copy",variant:"ghost",className:"li-preset-launch","data-instance-rpc":profile.id,disabled:!!quick.busy,
            onClick:()=>controller.openInstance(true,profile.id)},t("复制方案")) : null,
          recheck ? h(Button, { icon: "refresh", variant: "primary", className: "li-preset-launch", "data-deployment-recheck": model.id,
            "data-auto-preview": profile.id, disabled: Boolean(locked || record?.pending || access.canRecheck === false),
            onClick: () => controller.previewAutomatic(profile.id, false) }, t("重新预检")) : null,
          quick.switchPreset && !recheck ? h(Button, { icon: "refresh", variant: "primary", className: "li-preset-launch", disabled: quick.startDisabled || locked,
            "aria-label": `${quick.startLabel} ${name}`, onClick: start }, quick.startLabel) : null,
          quick.running || !recheck ? h(Button, { icon: quick.running ? "stop" : "play", variant: quick.running ? "secondary" : "primary", disabled: quick.running ? quick.stopDisabled : quick.startDisabled || locked,
            className: selected || chosen && !quick.running ? "li-preset-launch" : "", title: caption, "aria-label": `${caption} ${name}`,
            onClick: () => quick.running ? controller.stopModel(profile.id) : start() }, selected || chosen && !quick.running ? caption : null) : null,
          localModelAssets(profile) ? h(Button, { variant: "ghost", icon: "trash", title: t("管理模型文件"), "aria-label": t("管理 {} 的{}", name, assetTitle("model")),
            "aria-haspopup": "dialog", disabled: locked, onClick: () => controller.openAssets("model", profile.id) })
            : externalService ? h(Button, { variant: "ghost", icon: "trash", className: "li-deployment-trash", title: t("移除多机分组"), "aria-label": t("移除 {} 的多机分组", name),
              disabled: !canUngroup, onClick: () => setReview(network.revision) }) : null),
        reviewing ? h("div", { className: "li-delete-deployment", role: "group",
          onKeyDown: (event) => { if (event.key === "Escape") setReview(null); } },
          h("p", null, t("移除多机分组后，服务将回到单机模型库。服务连接和远端进程将保留。")),
          h("div", { className: "localinfer-launch-actions" }, h(Button, { autoFocus: true, onClick: () => setReview(null) }, t("取消")),
            h(Button, { variant: "danger", disabled: !canUngroup, onClick: async () => {
              if (canUngroup && await controller.saveTopology(review, { ...network.layout, placements: network.layout.placements.filter((row) => row.modelId !== profile.id) }) && selected) openModel(null);
            } }, t("移除多机分组")))) : null,
        review && state.deploymentActionErrors.$network ? h("p", { className: "ninfer-inline-error", role: "alert" }, state.deploymentActionErrors.$network) : null,
        selected ? h(DeploymentDetailTabs, { current: page, select: setDetail, launch: editor, profile: entry, locked,
          records: state.jobs?.some(job => job.scope === "model" && job.id === profile.id) }) : null,
        h(DeploymentReceipts, { state, id: profile.id, scope: "model", history: selected && page === "records" }),
        selected && page === "overview" ? h(React.Fragment, null,
          managedRpc ? h("div",{className:"li-instance-weights"},
            h("strong",null,t("协调器权重")),h("code",null,instanceWeight(profile)),
            h("div",{className:"li-instance-wrap"},h(Button,{variant:"secondary",disabled:locked,onClick:()=>setDetail("profile")},t("编辑权重与参数")),
              h(Button,{variant:"ghost",disabled:!!quick.busy,onClick:()=>controller.openInstance(false,profile.id)},t("复制为单机配置")))):null,
          h("p", { className: "ninfer-field-hint" }, externalService ? t("这里管理已有服务的连接，不会启动或停止远端进程。")
            : t("RPC 工作进程在「节点与集群」中管理。实际分配由运行时决定。")),
          h(DeploymentDiagram, { graph: model.graph, model })) : null,
        selected && page === "launch" ? h("fieldset", { className: "ninfer-fieldset", disabled: locked }, h(LaunchEditor, { state, controller, model: profile, entry })) : null,
        selected && page === "profile" ? h(DeploymentProfile, { model: profile, state, controller, drafts, disabled: locked, showParameters:managedRpc }) : null);
    }

    // Validation failures (e.g. a credential change that needs confirmation)
    // also set state.error. They must leave the form available for correction.
    const staleCluster = state => Boolean(state.liveError || state.error && state.error !== state.actionError || state.data?.stale || state.data?.cluster?.stale ||
      state.deployments?.stale || state.deploymentsError || state.deployments?.refreshError);
    const nodeBinding = node => node && stable([makeNodeDraft(node), Boolean(node.hasApiKey)]);
    const staleProbe = node => node?.enabled !== false && node?.kind !== "local" && Boolean(node?.stale || node?.health?.stale ||
      node?.health?.checkedAt && !(Math.abs(Date.now() - Date.parse(node.health.checkedAt)) <= 60000));

    function MultiNodes({ state, controller, focusId, openEngines }) {
      const [editing, setEditing] = React.useState(null);
      const nodes = state.data?.nodes ?? (state.data ? [{ id: "local", name: t("本机"), kind: "local", hardware: state.data.hardware }] : []);
      const rpc = state.data?.cluster?.rpc, stale = staleCluster(state);
      const spotlight = React.useRef(null), editor = React.useRef(null);
      const focused = focusId && nodes.find(node => node.id === focusId);
      const current = editing?.id && nodes.find(node => node.id === editing.id);
      const changed = editing?.id && nodeBinding(editing) !== nodeBinding(current);
      const lockEditor = stale || changed || Boolean(editing?.id && (current?.actionsDisabled || busyForTarget(state, editing.id, "node")));
      const close = () => setEditing(null);
      React.useEffect(() => { if (focused) spotlight.current?.focus(); }, [focused?.id]);
      React.useEffect(() => { if (editing) editor.current?.focus(); }, [editing]);
      // A late click must not reuse an editor or worker control against a
      // different endpoint that happens to have the same registration ID.
      const guarded = (node, locked) => ({ ...controller, nodeAction(operation, payload) {
        const latest = controller.getSnapshot?.() || state;
        const saved = node.id && latest.data?.nodes?.find(item => item.id === node.id);
        if (locked || staleCluster(latest) || node.id && (nodeBinding(node) !== nodeBinding(saved) || saved?.actionsDisabled ||
          !["probe","upsert","remove"].includes(operation) && staleProbe(saved) || busyForTarget(latest, node.id, "node"))) return false;
        return controller.nodeAction(operation, payload);
      } });
      const online = nodes.filter(node => node.health?.status === "healthy").length;
      return h("section", { className: "li-multi-nodes", "aria-label": t("节点与集群") },
        h("div", { className: "li-multi-row" }, h("span", { className: "ninfer-cluster-capability" }, online + " / " + nodes.length + t(" 在线 · 逐节点计量"),
          h("span", null, t("独立服务路由")), h("span", null, t("Ninfer 单节点")),
          h("span", null, rpc?.clientSupported && rpc?.serverPath ? t("llama RPC 可配置") : t("llama RPC 当前不可用"))),
          openEngines ? h(Button, { variant: "ghost", onClick: () => openEngines("runtimes") }, t("后端运行时")) : null,
          h(Button, { disabled: Boolean(state.busy || !state.data || stale || editing), onClick: () => setEditing({}) }, t("添加节点"))),
        stale ? h("p", { className: "ninfer-field-error", role: "status" }, t("节点状态需要刷新，暂不能修改连接或控制工作进程。")) : null,
        focusId && !focused && !state.loading ? h("p", { className: "ninfer-field-hint", role: "status" }, t("此任务关联的节点不在当前登记中。")) : null,
        editing ? h("div", { ref: editor, tabIndex: -1 },
          changed ? h("p", { className: "ninfer-field-error", role: "status" }, t("节点登记已变化，请关闭后重新编辑。")) : null,
          h("fieldset", { className: "ninfer-fieldset", disabled: Boolean(lockEditor) },
            h(NodeEditor, { key: editing.id || "new", node: editing, controller: guarded(editing, lockEditor), state, close })),
          lockEditor ? h(Button, { variant: "ghost", onClick: close }, t("关闭节点编辑")) : null) : null,
        h("div", { className: "ninfer-node-grid" }, nodes.map(node => {
          const task = busyForTarget(state, node.id, "node"), probing = task?.id === node.id && task.type === "node:probe";
          const checked = node.health?.checkedAt, observed = node.hardware?.observedAt;
          const old = staleProbe(node);
          const locked = Boolean(stale || old || task || node.actionsDisabled);
          const active = focused?.id === node.id;
          const card = node.enabled === false ? { ...node, capabilities: { ...node.capabilities, managedLifecycle: false, rpcManagedLifecycle: false } } : node;
          return h("div", { key: node.id, className: "li-multi-node", "data-multi-node": node.id, "data-node-stale": Boolean(old || stale),
            ref: active ? spotlight : undefined, tabIndex: -1, "aria-current": active || undefined },
            h("fieldset", { className: "ninfer-fieldset", disabled: locked }, h(NodeCard, { node: card, controller: guarded(node, locked), state, busy: locked, edit: () => setEditing(node) })),
            h("div", { className: "li-multi-node-observation", role: "status" },
              probing ? h(React.Fragment, null, h("progress", { "aria-label": t("正在探测节点") }), t("正在探测节点")) : null,
              old ? h("span", { className: "ninfer-field-error" }, t("上次探测已过期")) : null,
              checked ? h("span", null, t("上次探测 · {}", deploymentDate(checked))) : null,
              observed ? h("span", null, t("采样时间 · {}", deploymentDate(observed))) : null,
              node.health?.latencyMs >= 3000 ? h("span", null, t("节点响应较慢")) : null,
              !stale && old && !task && !node.actionsDisabled ? h(React.Fragment,null,
                h(Button,{variant:"ghost",disabled:!!editing,onClick:()=>setEditing(node)},t("编辑本地登记")),
                h(Button, { variant: "ghost", icon: "refresh", onClick: () => guarded(node, false).nodeAction("probe", node.id) }, t("重新探测"))) : null),
            active ? h(DeploymentReceipts, { state, scope: "node", id: node.id, history: true }) : null);
        })));
    }

    function MultiTopology({ data, state, controller, edit }) {
      if (!data) return null;
      const layout = data.network?.layout;
      const network = { id: "$topology", name: t("网络配置"), nodeIds: topologyRows(data.topology?.nodes).filter(node => !switchNode(node)).map(topologyKey) };
      const graph = layout ? networkGraph(layout, state.data?.nodes) : deploymentGraph(network, data.topology, state.data?.nodes);
      return h(React.Fragment, null,
        h("div", { className: "li-multi-row" }, h("p", { className: "ninfer-field-hint" }, t("连线图来自登记或部署清单，不表示链路已通过实测。")),
          data.network ? h(Button, { icon: "settings", "data-edit-topology": true, disabled: Boolean(state.busy || multiUnavailable(state)), onClick: edit }, t("编辑网络拓扑")) : null),
        graph.nodes.length ? h(DeploymentDiagram, { graph, model: network }) : null,
        h("div", { className: "ninfer-deploy-secondary" }, h(DeploymentTopology, { topology: data.topology })));
    }

    function MultiRemoved({ state, controller }) {
      const items = state.deployments?.removedModels || [];
      const archived = state.data?.archivedModels?.some(distributedProfile);
      return h(React.Fragment, null,
        items.length ? h("section", { className: "li-deploy-removed" }, h("h3", null, t("部署回收站 · {}", items.length)),
          h("p", { className: "ninfer-field-hint" }, t("恢复登记和启动配置，不会启动模型。")),
          items.map(item => {
            const disabled = Boolean(busyForTarget(state, item.id, "deployment") || multiUnavailable(state) || item.actionsDisabled || item.canRestore === false || !item.catalogRevision);
            const error = item.restoreBlocker || state.deploymentActionErrors[item.id];
            return h("div", { key: item.id }, h("strong", null, item.name || item.id),
              h(Button, { icon: "refresh", variant: "ghost", disabled, "data-deployment-restore": item.id,
                onClick: () => !disabled && controller.changeDeployment("restore", item.id, item.catalogRevision) }, t("恢复部署")),
              error ? h("p", { role: "alert" }, messageText(error)) : null);
          })) : !archived && !state.deploymentsLoading ? h("p", { className: "ninfer-muted" }, t("暂无已移除的部署或已归档的多机配置。")) : null,
        h(ArchivedProfiles, { data: state.data, controller, busy: state.busy || staleCluster(state), distributed: true }));
    }

    function DeploymentPlanSources({ state, data }) {
      const strictIPv6 = !multiUnavailable(state) && data?.policy?.family === "IPv6" && data.policy.fallback === false;
      const smallFileException = data?.policy?.smallFileIPv4Exception;
      const plan = data?.effectivePlan;
      return h("div", { className: "ninfer-deploy-secondary" },
        h("details", { className: "ninfer-deploy-overall", "data-deployment-plan": true },
            h("summary", null, t("计划来源与下载记录")),
            h("div", { className: "ninfer-deploy-detail-body" },
              plan ? h("div", { className: "localinfer-effective-plan" },
                h("strong", null, t("当前有效计划 · ") + (plan.id || t("部署计划"))),
                h("code", null, plan.source || t("来源未报告")),
                h("span", null, t("计划更新 · ") + deploymentDate(plan.updatedAt)),
                h("span", null, t("本次读取 · ") + deploymentDate(plan.observedAt || data.updatedAt))) : null,
              h("span", { className: "ninfer-ipv6-badge" + (strictIPv6 ? " is-confirmed" : ""), "data-confirmed": strictIPv6 },
                strictIPv6 ? smallFileException ? t("权重 IPv6 · 小文件依授权") : t("仅 IPv6 · 禁止回退")
                  : data.policy?.family === "IPv6" ? t("IPv6 策略待确认")
                  : data.policy?.family ? t("权重传输 · {}", data.policy.family) : t("传输策略待确认")),
              data.models.length ? h(DownloadProgress, { models: data.models, label: data.schemaVersion >= 2 ? t("原始权重下载记录") : t("整体下载进度") }) : null,
              deploymentNotes(data.notes).map((note, index) => h("p", { className: "ninfer-deploy-note", key: index }, note)))));
    }

    function DeploymentsView({ state, controller, section = "plans", openSection, focusId, openEngines, registerWeights }) {
      const [local, setLocal] = React.useState(null);
      const [editingNetwork, setEditingNetwork] = React.useState(false);
      const heading = React.useRef(null), returnTarget = React.useRef(null), localDrafts = React.useRef(new Map());
      const items = [["plans", t("部署方案")], ["nodes", t("节点与集群")], ["topology", t("网络拓扑")], ["removed", t("回收站")]];
      if (!openSection && local) ({ section, focusId } = local);
      if (!items.some(([key]) => key === section)) section = "plans";
      const plans = section === "plans", opened = plans && focusId;
      const composing=plans && !opened && state.instanceForm?.rpc;
      const data = state.deployments, groups = plans ? deploymentGroups(state) : [], cards = groups.flatMap(group => group.models);
      const selection = opened && cards.find(card => card.id === opened);
      const navigate = (key, id) => {
        if (opened && id !== opened && state.deploymentLaunchEditors?.[opened]?.open) controller.setDeploymentLaunchOpen(opened, false);
        if (openSection) return id ? openSection(key, id) : openSection(key);
        setLocal({ section: key, focusId: id });
      };
      const openModel = id => {
        if (!id && opened) returnTarget.current = opened;
        return navigate("plans", id);
      };
      const openVariant = id => {
        const live=controller.getSnapshot(), plan=live.deployments?.models?.find(row=>row.id===id);
        if (!plan || multiUnavailable(live) || plan.actionsDisabled || busyForTarget(live,id,"deployment") ||
            !hasDeploymentLaunchEditor(plan) || hasFixedDeploymentLaunch(plan,live.deploymentLaunchEditors?.[id])) return false;
        if (live.instanceForm && !controller.closeInstance()) return false;
        if (openModel(id)===false) return false;
        return controller.setDeploymentLaunchOpen(id,true,{variant:true});
      };
      React.useEffect(() => {
        if (selection) heading.current?.focus();
        else if (returnTarget.current && plans && !opened) {
          const choices = heading.current?.parentElement?.querySelectorAll("[data-open-deployment]") || [];
          [...choices].find(item => item.dataset.openDeployment === returnTarget.current)?.focus();
          returnTarget.current = null;
        }
      }, [opened, selection?.id, plans]);
      const running = cards.filter(model => model.live ? deploymentLive(model) : !deploymentCleanupRequired(model) && /^(running|serving)$/i.test(model.status || "")).length;
      // A failed refresh may leave the previous payload's refreshing flag set.
      // The controller's current request state must still allow a manual retry.
      const pending = Boolean(state.deploymentsLoading ?? data?.refreshing);
      const issue = state.deploymentsError || data?.refreshError?.message || (data?.stale ? t("部署状态需要重新核验。") : "");
      const updated = data?.lastUpdatedAt || data?.observedAt || data?.updatedAt || data?.effectivePlan?.observedAt;
      const refreshLabel = state.deploymentsSupported === false ? t("重新探测部署 API") : issue ? t("重试部署状态") : t("刷新状态");
      const refresh = () => {
        if (section === "nodes") void controller.refresh(true);
        return controller.refreshDeployments(true);
      };
      return h("section", { className: "ninfer-deployments", "aria-label": t("多机部署") },
        h(StudioTabs, { id: "multi", items, current: section, select: key => navigate(key), label: t("多机部署") }),
        h("div", { className: "li-multi-pane", id: "li-multi-pane-" + section, role: "tabpanel", "aria-labelledby": "li-multi-" + section },
          h("div", { className: "ninfer-deployments-heading", ref: heading, tabIndex: -1 },
            opened ? h(Button, { icon: "back", variant: "ghost", onClick: () => openModel(null), "data-deployment-back": true }, t("全部部署")) : null,
            plans && !opened && !composing ? h(Button,{variant:"primary","data-new-deployment":true,
              disabled:!state.data || Boolean(state.busy),onClick:()=>controller.openInstance(true)},t("新建部署")) : null,
            plans && !opened && !composing && openEngines && recipeBook(state.data)?.deployments.length ?
              h(Button, { variant: "ghost", onClick: () => openEngines("recipes") }, t("内置配方")) : null,
            plans && data ? h("span", { className: "ninfer-muted" }, running + " / " + cards.length + t(" 运行中")) : null,
            h("div", { className: "ninfer-deploy-updated", role: "status" },
              pending ? h(React.Fragment, null, h("progress", { "aria-label": t("正在刷新部署状态…") }), data ? t("正在刷新部署状态…") : t("正在读取多机部署状态…")) : null,
              updated ? h("span", null, (issue ? t("上次部署快照 · ") : t("当前部署快照 · ")) + deploymentDate(updated)) : !pending ? t("部署状态尚未确认") : null),
            h(Button, { icon: "refresh", variant: "ghost", disabled: pending, onClick: refresh }, refreshLabel)),
          state.deploymentsSupported === false ? h("div", { className: "ninfer-deploy-api-notice", role: "status" }, t("当前服务尚未提供多机部署 API，部署状态未确认。")) : null,
          issue ? h("div", { className: "ninfer-notice ninfer-notice--error", role: "alert" }, h(ErrorMessage, { value: issue + (data ? t(" · 以下为上次读取的状态，操作暂不可用。") : "") })) : null,
          state.deploymentNotice ? h("div", { className: "ninfer-notice", role: "status" }, h("span", null, state.deploymentNotice), h(Button, { variant: "ghost", icon: "close", onClick: () => controller.dismissDeployments(), "aria-label": t("关闭部署操作提示") })) : null,
          section === "nodes" ? h(MultiNodes, { controller, state, focusId, openEngines }) : null,
          section === "topology" && !editingNetwork ? h(MultiTopology, { data, state, controller, edit: () => setEditingNetwork(true) }) : null,
          editingNetwork && data?.network ? h("div", { hidden: section !== "topology" }, h(NetworkEditor, { state, controller, network: data.network, onClose: () => setEditingNetwork(false) })) : null,
          section === "removed" ? h(MultiRemoved, { controller, state }) : null,
          !plans ? null : composing ? h(InstanceComposer,{state,controller,openVariant,
            openLibrary:registerWeights || (()=>controller.navigate("parameters","models")),openNodes:()=>navigate("nodes")})
            : selection ? h(selection.profileOnly ? DistributedProfileCard : DeploymentModelCard, { key: selection.id, model: selection, state, controller,
            selected: true, openModel, drafts: controller.taskDrafts || localDrafts })
            : opened ? !pending ? visibleModels(state.data).some(row=>row.id===opened)
              ? h(Button,{onClick:()=>controller.openModel(opened)},t("此模型已转为单机配置，打开模型详情"))
              : h("p", { role: "status", className: "ninfer-muted" }, t("此任务关联的部署不在当前方案中。")) : null
            : cards.length ? groups.map(group => h(DeploymentGroup, { key: group.key, group, state, controller, openModel }))
            : pending ? null : data?.configured === false ? h("div", { className: "ninfer-empty ninfer-empty--small", "data-localinfer-empty": "deployments" },
              h("strong", null, data.network ? t("尚无多机模型") : t("多机部署尚未配置")),
              h("p", null, data.network ? t("可为外部服务指定参与节点，或在 llama.cpp 参数中选择 RPC 节点。") : t("启用外部部署控制器后，可在这里查看部署目标、拓扑和运行状态。")),
              h(Button, { onClick: () => navigate("nodes") }, t("节点与集群")), data.network ? h(Button, { onClick: () => navigate("topology") }, t("网络拓扑")) : null)
            : h("div", { className: "ninfer-empty ninfer-empty--small" }, t("当前尚无已读取的部署目标。")),
          plans && !opened && !composing && data && data.configured !== false ? h(DeploymentPlanSources, { state, data }) : null));
    }

    const compatibilityLabels = translatedLabels({ "needs-build": "可评估构建 · 运行未验证", "missing-dependencies": "缺少构建依赖", unsupported: "当前硬件不支持", unknown: "兼容性未知" });
    const sourceJobLabels = translatedLabels({ queued: "排队中", running: "执行中", succeeded: "已完成", failed: "失败", cancelled: "已取消", interrupted: "已中断" });
    function sourceBuildInput(draft) {
      if (!BACKENDS.some((item) => item.id === draft.backendId)) throw new Error(t("请选择源码项目。"));
      if (!draft.sourcePath.trim() || !/^(?:\/|[A-Za-z]:[\\/])/.test(draft.sourcePath.trim())) throw new Error(t("请填写本机源码目录的绝对路径。"));
      const jobs = Number(draft.jobs);
      if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) throw new Error(t("并行构建数须为 1–8 的整数，实际可用上限以硬件计划为准。"));
      if (!["auto", "cpu", "cuda", "rocm", "metal"].includes(draft.accelerator)) throw new Error(t("请选择有效的构建目标。"));
      return { backendId: draft.backendId, sourcePath: draft.sourcePath.trim(), ...(draft.revision.trim() ? { revision: draft.revision.trim() } : {}), jobs, accelerator: draft.accelerator, ...(draft.dependencyDirectory.trim() ? { dependencyDirectory: draft.dependencyDirectory.trim() } : {}) };
    }
    function SourceBuildPlan({ plan, current, state, controller, fingerprint }) {
      const expired = plan.expiresAt && new Date(plan.expiresAt).getTime() <= Date.now();
      const retrying = state.sourceRetryPlanId === plan.id;
      const messages = (items) => (Array.isArray(items) ? items : items ? [items] : []).map((item) => typeof item === "string" ? item : item.message || item.reason || text(item));
      return h("section", { className: "localinfer-build-plan", "aria-label": t("待执行源码构建计划") },
        h("div", { className: "ninfer-section-head" }, h("h3", null, t("检查构建计划")), h("span", { className: current && !expired && plan.canStart ? "ninfer-runtime-ready" : "ninfer-field-error" }, !current ? t("输入已变化 · 请重新生成") : expired ? t("计划已过期") : plan.canStart ? t("前置检查通过 · 尚未开始") : t("前置检查未通过"))),
        h("dl", { className: "ninfer-facts" }, [[t("源码"), plan.sourcePath], [t("版本"), plan.revision || t("工作区当前版本")], [t("构建目标"), [plan.accelerator, plan.architecture || plan.gpuTarget].filter(Boolean).join(" · ")], [t("隔离前缀"), plan.isolationPrefix], [t("构建目录"), plan.buildDirectory], [t("并行数"), plan.jobs], [t("有效期"), plan.expiresAt]].map(([label, value]) => h("div", { key: label }, h("dt", null, label), h("dd", null, text(value) || t("未报告"))))),
        plan.dependencies?.length ? h("div", { className: "localinfer-build-dependencies" }, h("h4", null, t("依赖检查")), plan.dependencies.map((dependency, index) => h("div", { key: dependency.id || index, className: dependency.available === false ? "ninfer-field-error" : "ninfer-muted" }, h("strong", null, dependency.id || dependency.name || t("依赖")), dependency.available === true ? t(" · 已检测") : dependency.available === false ? t(" · 缺失") : t(" · 未确认"), dependency.reason ? " · " + text(dependency.reason) : ""))) : null,
        h("ol", { className: "localinfer-build-steps" }, (plan.steps || []).map((step, index) => h("li", { key: step.id || index }, h("strong", null, step.id || t("步骤 ") + (index + 1)), h("code", null, [step.command, ...(step.args || []).map((arg) => /\s/.test(text(arg)) ? JSON.stringify(arg) : text(arg))].join(" ")), h("span", { className: "ninfer-field-hint" }, t("工作目录 · ") + (step.cwd || t("未报告"))), Object.keys(step.env || {}).length ? h("details", null, h("summary", null, t("此步骤环境")), h("code", null, Object.entries(step.env).map(([key, value]) => key + "=" + text(value)).join("\n"))) : null))),
        plan.budget ? h("details", { className: "ninfer-estimate-notes" }, h("summary", null, t("构建资源约束")), h(FactGrid, { value: plan.budget })) : null,
        messages(plan.blockers).map((message, index) => h("p", { className: "ninfer-inline-error", key: "blocker-" + index }, message)), messages(plan.warnings).map((message, index) => h("p", { className: "ninfer-field-hint", key: "warning-" + index }, message)),
        h("div", { className: "ninfer-global-settings-actions" }, h("span", { className: "ninfer-field-hint" }, t("开始后在隔离目录执行以上步骤。")), h(Button, { variant: "primary", disabled: Boolean(state.busy) || !managedDirectoryReady(state) || !current || expired || plan.canStart !== true || state.sourceSupported === false || Boolean(state.sourceError && !retrying),
           onClick: () => controller.startSourceBuild(fingerprint, plan.id), "data-source-start": true },
           state.busy?.type === "source:start" ? t("提交中…") : retrying ? t("重试提交") : t("开始此构建"))));
    }
    function sourceBuildContext(state) {
      const suggested = state.engineSetup.draft?.backendId || state.selectedBackend;
      const initialBackend = BACKENDS.some((item) => item.id === suggested) ? suggested : "ninfer";
      const draft = state.sourceDraft || { backendId: initialBackend, sourcePath: "", revision: "", jobs: "1", accelerator: "auto", dependencyDirectory: "" };
      const jobs = state.sourceUpdatedAt || state.sourceJobs.length ? state.sourceJobs : state.data?.sourceBuilds?.jobs || [];
      return { draft, jobs, job: state.sourceSelectedId ? jobs.find((item) => item.id === state.sourceSelectedId) : jobs[0] };
    }

    function SourceBuildFeedback({ state }) {
      return h(React.Fragment, null,
        state.sourceError ? h("div", { className: "ninfer-notice ninfer-notice--error", role: "alert" }, h(ErrorMessage, { value: state.sourceError })) : null,
        state.sourceNotice ? h("div", { className: "ninfer-notice", role: "status" }, h("span", null, state.sourceNotice)) : null);
    }

    function engineTaskLabel(job) {
      if (job.registration?.status === "error") return t("登记失败");
      if (job.status === "registering" || job.status === "succeeded" && job.registration?.status === "pending") return t("正在登记");
      return sourceJobLabels[job.status] || text(job.status);
    }

    function EngineJobList({ controller, state, jobs, selected, focusId, setup = false }) {
      const target = React.useRef(null);
      const targeting = Boolean(focusId && jobs.some((item) => item.id === focusId));
      React.useEffect(() => {
        if (!targeting || !target.current) return;
        target.current.focus({ preventScroll: true });
        target.current.scrollIntoView({ block: "nearest", inline: "nearest" });
      }, [targeting, focusId, state.view?.serial]);
      return h("div", { className: "localinfer-build-job-list" }, jobs.map((item) => h("button", {
        type: "button", key: item.id, ref: item.id === focusId ? target : undefined,
        [setup ? "data-setup-job" : "data-source-job"]: item.id,
        className: selected === item.id ? "is-selected" : "", "aria-pressed": selected === item.id,
        onClick: () => setup ? controller.selectSetupJob(item.id) : controller.selectSourceJob(item.id),
      }, h("span", null, backendInfo(state.data, item.backendId).name, " · ",
        setup ? item.method === "compile" ? t("编译") : t("安装") : item.type === "fetch" ? t("获取源码") : t("构建")),
      h("small", null, engineTaskLabel(item)), h("code", null, item.id))));
    }

    function EngineTaskStatus({ state, job, openJobs }) {
      const status = engineTaskLabel(job);
      const registered = job.registeredRuntimeId || job.registration?.runtimeId;
      const pending = job.registration?.status === "pending";
      return h("div", { className: "li-engine-task-status", role: "status" },
        h("strong", null, backendInfo(state.data, job.backendId).name, " · ", status),
        job.step || job.stage ? h("span", { className: "ninfer-field-hint" }, text(job.step || job.stage)) : null,
        activeJob(job) || job.status === "registering" || pending ? h("progress", { "aria-label": status }) : null,
        job.registration?.status === "removed" ? h("span", { className: "ninfer-field-hint" }, t("登记已移除"))
          : registered || job.registration?.status === "ready" ? h("span", { className: "ninfer-runtime-ready" }, t("运行时已登记"), registered ? " · " + registered : "")
          : pending ? h("span", { className: "ninfer-field-hint" }, t("登记待完成")) : null,
        openJobs ? h(Button, { variant: "ghost", onClick: () => openJobs(job.id), "data-engine-open-job": job.id }, t("查看任务与产物")) : null,
        job.error || job.registration?.status === "error" ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: job.error || job.registration.message || status })) : null,
        job.historyError ? h("p", { className: "ninfer-field-error" }, text(job.historyError)) : null);
    }

    function SourceBuilds({ state, controller, openHardware, openJobs }) {
      const profiles = state.sourceProfiles.length ? state.sourceProfiles : state.data?.sourceBuilds?.profiles || [];
      const { draft, job } = sourceBuildContext(state), fetchDraft = state.sourceFetchDraft;
      const [error, setError] = React.useState("");
      const edit = (patch) => controller.editSourceDraft({ ...draft, ...patch });
      const setFetchDraft = (value) => controller.editSourceFetchDraft(typeof value === "function" ? value(fetchDraft) : value);
      const profile = profiles.find((item) => item.backendId === draft.backendId), backend = backendInfo(state.data, draft.backendId);
      const hardware = state.sourceHardware || state.data?.hardwareProfile, compatibility = hardware?.compatibility?.[draft.backendId];
      let input = null;
      try { input = sourceBuildInput(draft); } catch {}
      const fingerprint = input ? stable(input) : "", plan = state.sourcePlan, current = Boolean(plan && fingerprint === plan.fingerprint);
      const directoryReady = managedDirectoryReady(state);
      React.useEffect(() => {
        if (job?.status !== "succeeded" || job.type !== "fetch" || !job.sourcePath || job.backendId !== draft.backendId || draft.sourcePath) return;
        if (owns(draft, "fetchJob")) {
          if (!draft.fetchJob || draft.fetchJob !== job.id || !sourceRevisionFits(draft.revision, job.sourceManifest?.gitCommit)) return;
        } else if (draft.revision && draft.revision !== job.sourceManifest?.gitCommit) return;
        controller.editSourceDraft({ ...draft, sourcePath: job.sourcePath, revision: job.sourceManifest?.gitCommit || draft.revision });
      }, [job?.id, job?.status, job?.sourcePath, draft.backendId, draft.fetchJob]);
      const generate = async (event) => { event.preventDefault(); if (!directoryReady) return; try { const payload = sourceBuildInput(draft); setError(""); await controller.planSourceBuild(payload); } catch (cause) { setError(cause.message); } };
      const startFetch = async () => { setError(""); await controller.fetchSource({ backendId: draft.backendId, revision: fetchDraft.revision.trim(), sha256: fetchDraft.sha256.trim() }); };
      const accelerators = [...new Set((profile?.accelerators?.length ? profile.accelerators : ["cpu"]).map((item) => typeof item === "string" ? item : item.id).filter((item) => ["cpu", "cuda", "rocm", "metal"].includes(item)))];
      const repo = profile?.officialRepository || backend.officialSource || "";
      return h("section", { className: "localinfer-source-builds", "aria-label": t("官方源码构建") },
        h("div", { className: "ninfer-section-head" }, h("div", null, h("h2", null, t("官方源码构建")), h("p", { className: "ninfer-muted" }, t("选择单个后端，检查硬件与依赖，再执行可复核的隔离构建。"))),
          openHardware ? h(Button, { variant: "ghost", icon: "chip", "data-engine-hardware": true, onClick: () => openHardware() }, t("查看本机硬件")) : null),
        h(SourceBuildFeedback, { state }),
        state.sourceLoading && !profiles.length ? h("p", { className: "ninfer-muted", role: "status" }, t("读取中…")) : null,
        openJobs && job && job.id === state.sourceSelectedId ? h(EngineTaskStatus, { state, job, openJobs }) : null,
        h(ManagedDirectory, { state, controller, context: "source-builds" }),
        h("form", { onSubmit: generate, "aria-label": t("生成源码构建计划") }, h("fieldset", { className: "ninfer-fieldset", disabled: Boolean(state.busy) },
          h("div", { className: "ninfer-paths" }, h("label", { className: "ninfer-field", htmlFor: "localinfer-build-backend" }, h("span", { className: "ninfer-field-title" }, t("官方后端项目")),
            h("select", { id: "localinfer-build-backend", className: "ninfer-input", value: draft.backendId, onChange: (event) => {
              edit({ backendId: event.target.value, sourcePath: "", revision: "", accelerator: "auto" }); setFetchDraft({ revision: "", sha256: "" });
            } }, BACKENDS.map((base) => backendInfo(state.data, base.id)).map((item) => h("option", { key: item.id, value: item.id }, item.name)))),
            h("label", { className: "ninfer-field", htmlFor: "localinfer-build-accelerator" }, h("span", { className: "ninfer-field-title" }, t("构建目标")),
              h("select", { id: "localinfer-build-accelerator", className: "ninfer-input", value: draft.accelerator, onChange: (event) => edit({ accelerator: event.target.value }) },
                h("option", { value: "auto" }, t("自动选择")), accelerators.map((value) => h("option", { key: value, value }, ({ cpu: "CPU", cuda: "NVIDIA CUDA", rocm: "AMD ROCm", metal: "Apple Metal" }[value])))))),
          h("div", { className: "localinfer-source-project" }, h("div", null, h("strong", null, backend.name), h("span", { className: "localinfer-compatibility", "data-compatibility": compatibility?.status || "unknown" }, compatibilityLabels[compatibility?.status] || t("兼容性未知"))), /^https:\/\//i.test(repo) ? h("a", { href: repo, target: "_blank", rel: "noopener noreferrer" }, repo) : h("span", { className: "ninfer-muted" }, repo || t("官方源码来源待核验")), h("span", { className: "ninfer-field-hint" }, [profile?.buildSystem, profile?.sourceStatus ? t("来源文档：") + profile.sourceStatus : ""].filter(Boolean).join(" · ")), (compatibility?.reasons || []).map((reason, index) => h("p", { className: "ninfer-field-hint", key: "reason-" + index }, typeof reason === "string" ? reason : reason.message || text(reason))), (Array.isArray(profile?.notes) ? profile.notes : profile?.notes ? [profile.notes] : []).map((note, index) => h("p", { className: "ninfer-field-hint", key: index }, text(note)))),
          h("details", { className: "localinfer-source-fetch" }, h("summary", null, t("获取官方源码 · 固定版本与 SHA-256")), h("p", { className: "ninfer-field-hint" }, t("从以上官方仓库获取经哈希核验的源码归档，完成后回填源码路径。")), h("div", { className: "ninfer-paths" }, h(PathField, { label: t("完整 Git commit（40 位）"), name: "fetchRevision", value: fetchDraft.revision, onChange: (revision) => setFetchDraft((previous) => ({ ...previous, revision })) }), h(PathField, { label: t("预期归档 SHA-256（64 位）"), name: "fetchSha256", value: fetchDraft.sha256, onChange: (sha256) => setFetchDraft((previous) => ({ ...previous, sha256 })) })), h("div", { className: "ninfer-global-settings-actions" }, h(Button, { disabled: !profile || state.sourceSupported === false || !directoryReady, onClick: startFetch, "data-source-fetch": true }, state.busy?.type === "source:fetch" ? t("提交中…") : t("获取并校验源码")))),
          h("div", { className: "ninfer-paths" }, h(PathField, { label: t("本机源码目录"), name: "buildSource", hint: t("选择以上官方项目的本机 checkout 或已校验源码目录。"), value: draft.sourcePath, onChange: (sourcePath) => edit({ sourcePath }) }), h(PathField, { label: t("构建版本（可选）"), name: "buildRevision", hint: t("留空核验当前目录版本。"), value: draft.revision, onChange: (revision) => edit({ revision }) }), h("label", { className: "ninfer-field", htmlFor: "localinfer-build-jobs" }, h("span", { className: "ninfer-field-title" }, t("并行构建数")), h("input", { id: "localinfer-build-jobs", type: "number", className: "ninfer-input", min: 1, max: 8, value: draft.jobs, onChange: (event) => edit({ jobs: event.target.value }) })), h(PathField, { label: t("本机依赖目录（可选）"), name: "buildDependencies", hint: profile?.buildSystem === "python" ? t("此 Python 后端所需的本机 wheelhouse 目录。") : t("本机依赖安装前缀，将用于 CMake 与动态库查找。"), value: draft.dependencyDirectory, onChange: (dependencyDirectory) => edit({ dependencyDirectory }) })),
          error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: error })) : null,
          h("div", { className: "ninfer-global-settings-actions" }, h("span", { className: "ninfer-field-hint" }, t("生成计划会检查路径、工具链与依赖。")), h(Button, { type: "submit", disabled: !profile || state.sourceSupported === false || !directoryReady, "data-source-plan": true }, state.busy?.type === "source:plan" ? t("检查中…") : t("生成构建计划"))))),
        plan ? h(SourceBuildPlan, { plan: plan.value, current, state, controller, fingerprint }) : null);
    }

    function SourceJobs({ controller, state, openBuild, focusId }) {
      const { draft, jobs, job } = sourceBuildContext(state), log = state.sourceLogs[job?.id];
      const useSource = () => {
        controller.editSourceDraft({ ...draft, backendId: job.backendId || draft.backendId, sourcePath: job.sourcePath, revision: job.sourceManifest?.gitCommit || "" });
        openBuild();
      };
      return h("section", { className: "localinfer-settings-section localinfer-build-jobs", "aria-label": t("源码获取与构建任务") },
        h("div", { className: "ninfer-section-head" }, h("h3", null, t("源码获取与构建任务")), h("span", { className: "ninfer-muted" }, jobs.length + t(" 个任务")),
          h(Button, { variant: "ghost", onClick: openBuild }, t("源码构建"))),
        h(SourceBuildFeedback, { state }),
        !job && state.sourceSelectedId ? h("p",{className:"ninfer-muted",role:"status"},state.sourceLoading?t("读取中…"):t("原任务已不在当前清单，请重新选择。")) : null,
        jobs.length ? h(EngineJobList, { state, controller, jobs, selected: job?.id, focusId })
          : h("p", { className: "ninfer-muted" }, state.sourceLoading ? t("读取中…") : t("暂无任务。计划生成后需点击「开始此构建」才会执行。")),
        job ? h("div", { className: "localinfer-build-job-detail" },
            h(EngineTaskStatus, { state, job }),
            h("div", { className: "localinfer-settings-actions" }, h(Button, { variant: "ghost", onClick: () => controller.refreshSourceLogs(job.id) }, t("刷新日志")), h(Button, { disabled: Boolean(state.busy) || !activeJob(job), onClick: () => controller.cancelSourceBuild(job.id), "data-source-cancel": true }, t("取消此任务"))),
            job.sourcePath ? h("div", { className: "localinfer-source-result" }, h("code", null, job.sourcePath), h(Button, { disabled: Boolean(state.busy) || job.status !== "succeeded", onClick: useSource, "data-source-use-path": true }, t("使用此源码路径"))) : null,
            job.runtimeImport ? h("div", { className: "localinfer-source-result" }, h("code", null, job.runtimeImport.path || job.runtimeImport.pythonPath || t("运行时产物")), h(Button, { disabled: Boolean(state.busy) || job.status !== "succeeded", onClick: () => controller.registerSourceRuntime(job.id), "data-source-register": true }, t("登记构建运行时"))) : null,
            job.artifactSha256 || job.sourceManifest?.sha256 ? h("p", { className: "ninfer-field-hint ninfer-mono" }, "SHA-256 · " + (job.artifactSha256 || job.sourceManifest.sha256)) : null,
            state.sourceLogErrors[job.id] ? h("div", { className: "ninfer-inline-error" }, h(ErrorMessage, { value: state.sourceLogErrors[job.id] })) : null,
            h("pre", { className: "ninfer-log-output is-wrapped localinfer-build-log", tabIndex: 0, "aria-label": t("源码任务日志") }, log?.entries?.length ? log.entries.map((entry) => [entry.time, entry.step, entry.stream].filter(Boolean).join(" · ") + "\n" + text(entry.text)).join("\n") : t("日志尚未返回，任务运行期间自动刷新。")), log?.truncated ? h("span", { className: "ninfer-field-hint" }, t("仅显示最近 1000 行，服务端日志可能已截断。")) : null) : null);
    }

    function LocalAppsSettings({ controller, state }) {
      React.useEffect(() => controller.closeLocalAppsDiscovery, [controller]);
      const { apps, loading, loadError, error, notice } = state.localApps;
      const savedRoots = state.data.settings?.modelRoots || [];
      const busy = Boolean(state.busy);
      let draftRoots = null;
      try { if (state.settingsDraft) draftRoots = scanDirectories(state.settingsDraft.value.rootsText); } catch { /* DirectorySettings displays validation. */ }

      return h("details", { id: "localinfer-local-apps", className: "localinfer-launch", onToggle: (event) => event.currentTarget.open
        ? controller.refreshLocalApps() : controller.closeLocalAppsDiscovery() },
        h("summary", null, h("span", { className: "localinfer-launch-title" }, h(Icon, { name: "search", size: 15 }), t("本机应用发现"),
          h("span", { className: "ninfer-muted" }, [...localAppNames.values()].join(" · ")), h(Icon, { name: "chevron", className: "ninfer-disclosure", size: 13 }))),
        h("div", { className: "localinfer-launch-body" },
          h("div", { className: "localinfer-launch-actions" }, h(Button, { icon: "refresh", disabled: loading || busy, "data-local-app-action": "rescan", onClick: () => controller.refreshLocalApps(true) }, t("重新扫描"))),
          loading ? h("p", { className: "ninfer-field-hint", role: "status" }, t("正在查找…")) : null,
          state.busy?.type === "local-apps:import-runtime" ? h("p", { className: "ninfer-field-hint", role: "status" }, t("正在导入运行时…")) : null,
          loadError || error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: loadError || error })) : null,
          notice ? h("p", { className: "ninfer-runtime-ready", role: "status" }, t(notice)) : null,
          apps ? [...localAppNames].map(([id, name]) => {
            const app = apps.find((item) => item.id === id);
            return h("article", { key: id, "data-local-app": id }, h("h4", null, name),
              app?.modelRoots.length || app?.runtimes.length ? h("ul", { className: "localinfer-scan-detections", "aria-label": name },
                app.modelRoots.map((path) => h("li", { key: path, "data-local-app-root": path }, h("strong", null, t("模型目录")),
                  draftRoots?.includes(path) ? h("span", { className: "ninfer-field-hint" }, savedRoots.includes(path) ? t("已保存目录") : t("已添加到目录草稿")) :
                    h(Button, { variant: "ghost", title: path, disabled: busy || !draftRoots || draftRoots.length >= 128, onClick: () => controller.addLocalAppRootAndPreview(app, path) }, t("添加目录并预览")),
                  h("code", null, path))),
                app.runtimes.map((candidate) => {
                  const runtime = registeredLocalAppRuntime(state.data, candidate);
                  return h("li", { key: candidate.path, "data-local-app-runtime": candidate.path }, h("strong", null, t("运行时")),
                    runtime ? h("span", { className: "ninfer-runtime-ready", title: runtime.name || runtime.id }, t("已登记")) :
                      h(Button, { variant: "ghost", title: candidate.path, disabled: busy, onClick: () => controller.importLocalAppRuntime(app, candidate) }, t("导入运行时")),
                    h("code", null, candidate.path), candidate.realPath !== candidate.path ? h("code", null, t("实际路径 {}", candidate.realPath)) : null);
                })) : h("p", { className: "ninfer-field-hint" }, t("未找到模型目录或可用运行时。")));
          }) : null,
          apps?.some((app) => app.modelRoots.length) ? h("p", { className: "ninfer-field-hint" }, t("预览使用模型扫描目录的草稿。点击「保存目录」保留目录，点击「扫描并登记」登记模型。")) : null));
    }

    function ScanPreviewRows({ result, state, stale, bind }) {
      // A preview is not the saved file library. Page through the server's
      // response in place, including sidecars and the underlying file list.
      const [page, setPage] = React.useState(0), [raw, setRaw] = React.useState(false);
      const files = result.library?.files || [];
      const entries = result.library?.entries?.length ? result.library.entries : result.found || [];
      const rows = raw ? files : entries;
      const size = 24, pages = Math.max(1, Math.ceil(rows.length / size));
      const current = Math.min(page, pages - 1), start = current * size;
      const recognition = { existing: t("已有配置"), archived: t("有归档记录"), registerable: t("可登记"), unavailable: t("暂不可登记") };
      return h(React.Fragment, null,
        h("div", { className: "li-scan-pages" },
          h("span", { role: "status" }, t("第 {} / {} 页 · 共 {} 项", current + 1, pages, rows.length)),
          files.length ? h("label", { className: "ninfer-checkbox" }, h("input", { type: "checkbox", checked: raw, "data-directory-raw": true,
            onChange: (event) => { setRaw(event.target.checked); setPage(0); } }), t("原始文件明细 · ") + files.length) : null,
          pages > 1 ? h(React.Fragment, null,
            h(Button, { "data-directory-page": "prev", "aria-controls": "localinfer-scan-detections", disabled: current === 0, onClick: () => setPage(current - 1) }, t("上一页")),
            h(Button, { "data-directory-page": "next", "aria-controls": "localinfer-scan-detections", disabled: current + 1 >= pages, onClick: () => setPage(current + 1) }, t("下一页"))) : null),
        rows.length ? h("ul", { id: "localinfer-scan-detections", key: `${raw}:${current}`, className: "localinfer-scan-detections", "aria-label": raw ? t("原始文件明细") : t("扫描条目") },
          rows.slice(start, start + size).map((entry, index) => {
            const backend = entry.recommendedBackend || entry.engineType;
            const label = raw ? bytes(entry.bytes) : entry.kind !== "main" ? libraryKinds[entry.kind] || t("未识别") :
              [backend ? backendInfo(state.data, backend).name : t("未识别后端"), recognition[entry.registrationStatus] || (entry.available === true ? t("已识别") : t("不可用"))].join(" · ");
            return h("li", { key: entry.id || entry.path || index }, h("strong", null, entry.name || filename(entry.path)), h("small", null, label), h("code", null, entry.path),
              h(IssueList, { issues: entry.errors }),
              !raw && bind && detectedBinding(entry) ? h(Button, { variant: "ghost", "data-bind-model-entry": entry.id || entry.path, disabled: stale || Boolean(state.busy), onClick: () => bind(entry) }, t("绑定引擎")) : null);
          })) : null);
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
      const changed = entry && entry.base.rootsText !== value;
      const canScan = canSave && roots.length > 0;
      const result = state.directoryScan, counts = result?.counts;
      const rootsKey = stable(roots);
      const stale = Boolean(result && (validation || stable(result.requestedRoots) !== rootsKey));
      const canRegister = canScan && result?.register === false && !stale;
      const currentDraft = () => {
        const latest = controller.getSnapshot();
        if (latest.busy || latest.directoryScan !== result || !latest.settingsDraft) return false;
        try { return stable(scanDirectories(latest.settingsDraft.value.rootsText)) === rootsKey; } catch { return false; }
      };
      const scan = (register) => (register ? canRegister : canScan) && currentDraft() && controller.scan({ roots, register });
      const bind = openBinding && ((entry) => !stale && currentDraft() && openBinding(entry));
      const countsLabels = { detected: t("检测到"), registerable: t("可登记"), registered: t("已登记"), existing: t("已有配置"), archived: t("有归档记录"), unavailable: t("不可用") };
      return h("section", { className: "localinfer-settings-section", id: "localinfer-directory-settings", "aria-labelledby": "localinfer-directory-title" },
        h("h3", { id: "localinfer-directory-title" }, t("模型扫描目录")),
        h("label", { className: "ninfer-field localinfer-settings-field" }, h("span", { className: "ninfer-field-title" }, t("本机目录 · 每行一个")),
          h("textarea", { id: "ninfer-model-roots", className: "ninfer-input ninfer-mono", rows: 4, spellCheck: false, value, disabled: !entry || Boolean(state.busy), "aria-invalid": Boolean(validation), onChange: (event) => controller.editSettings({ rootsText: event.target.value }) })),
        validation ? h("p", { className: "ninfer-field-error", role: "alert" }, validation)
          : !roots.length ? h("p", { className: "ninfer-field-hint" }, t("添加目录后可预览扫描。留空保存可清除扫描目录。"))
          : h("p", { className: "ninfer-field-hint" }, t("预览不保存目录、不登记模型。扫描并登记会重新读取这些目录，更新文件库并登记所有可登记的新模型，不会启动模型。")),
        h("div", { className: "localinfer-settings-actions" },
          canDiscover ? h(Button, { disabled: Boolean(state.busy || rootSearch?.pending), "data-directory-action": "discover", onClick: discover }, rootSearch?.pending ? t("正在查找…") : t("查找已有模型目录")) : null,
          changed ? h(Button, { variant: "ghost", disabled: Boolean(state.busy), "data-directory-action": "discard", onClick: () => controller.editSettings({ rootsText: entry.base.rootsText }) }, t("撤销修改")) : null,
          h(Button, { disabled: !canSave || !changed, "data-directory-action": "save", onClick: () => controller.saveScanDirectories() }, t("保存目录")),
          h(Button, { variant: canRegister ? "secondary" : "primary", disabled: !canScan, "data-directory-action": "preview", onClick: () => scan(false) }, t("预览扫描")),
          h(Button, { variant: canRegister ? "primary" : "secondary", disabled: !canRegister, "data-directory-action": "scan", onClick: () => scan(true) }, t("扫描并登记"))),
        state.busy?.type === "scan" ? h("div", { className: "ninfer-wait", role: "status" }, h("progress", { "aria-label": t("扫描中…") }), t("扫描中…")) : null,
        canDiscover && rootSearch?.error ? h("p", { className: "ninfer-field-error", role: "alert" }, rootSearch.error) : null,
         canDiscover && rootSearch?.candidates ? (rootSearch.candidates.length ? h("ul", { className: "localinfer-scan-detections", "aria-label": t("找到的模型目录") },
           rootSearch.candidates.map(candidate => h("li", { key: candidate.path },
             h("strong", null, libraryRootLabels.get(candidate.source)), h("code", null, candidate.path),
             h(Button, { variant: "ghost", disabled: !canSave || roots.length >= 128 || roots.includes(candidate.path),
               "data-model-root-path": candidate.path, onClick: () => add(candidate.path),
             }, roots.includes(candidate.path) ? t("已添加") : t("添加到扫描目录"))))) : h("p", { className: "ninfer-field-hint", role: "status" }, t("未找到可访问的模型缓存目录。"))) : null,
         result ? h("div", { className: "localinfer-scan-result", "data-directory-stale": stale },
          h("div", { className: "ninfer-section-head" }, h("strong", { role: "status" }, result.register ? t("登记扫描结果") : t("扫描预览")),
            result.register && result.library && openLibrary && !stale ? h(Button, { variant: "ghost", disabled: Boolean(state.busy), onClick: () => openLibrary() }, t("打开文件库")) : null),
          stale ? h("p", { className: "ninfer-field-error", role: "status" }, t("目录已变化，以下是上次扫描结果。请重新预览后再登记或绑定。")) : null,
          result.library?.complete === false ? h("p", { className: "ninfer-field-error", role: "status" }, t("扫描未完整")) : null,
          counts ? h("dl", { className: "localinfer-setting-counts" }, Object.entries(countsLabels).flatMap(([key, label]) => Number.isFinite(counts[key]) ? [h("div", { key }, h("dt", null, label), h("dd", null, counts[key]))] : [])) : null,
          h(ScanPreviewRows, { key: result.library?.scannedAt || stable([result.requestedRoots, result.register]), result, state, stale, bind }),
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
          receipt.hiddenBackend ? h("p", { className: "ninfer-field-hint" }, t("此后端已隐藏，可在上方重新打开「显示」。")) : null,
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

    function EngineManagement({ state, controller, openSettings }) {
      return h("section", { className: "localinfer-settings-section", id: "localinfer-engine-management", "aria-labelledby": "localinfer-engine-title" },
        h("div", { className: "ninfer-section-head" }, h("h3", { id: "localinfer-engine-title" }, t("引擎管理")),
          openSettings && state.data?.canDiscoverLocalApps ? h(Button, { variant: "ghost", icon: "search", onClick: () => openSettings("directories") }, t("本机应用发现")) : null,
          openSettings ? h(Button, { variant: "ghost", icon: "settings", onClick: () => openSettings("workspace") }, t("默认引擎与资源限制")) : null),
        h(Runtimes, { controller, state, includeHidden: true }),
        h("h4", null, t("后端显示与移除")),
        h("div", { className: "localinfer-engine-list" }, backendCatalog(state.data).map((backend) => {
          const visible = backendVisible(state.data, backend.id), runtimes = backendRuntimes(state.data, backend.id);
          return h("article", { key: backend.id, className: "localinfer-engine-row", "data-settings-backend": backend.id },
            h("div", null, h("strong", null, backend.name), h("span", { className: "ninfer-field-hint" }, (backend.endpointOnly ? t("端点连接") : runtimes.length + t(" 个已登记运行时")) + (visible ? "" : t(" · 已隐藏")))),
            h("label", { className: "ninfer-mode-switch" }, h("input", { type: "checkbox", role: "switch", "aria-label": t("显示 ") + backend.name, checked: visible, disabled: !state.data || Boolean(state.busy), onChange: (event) => controller.setBackendVisible(backend.id, event.target.checked) }), t("显示")),
            h(Button, { icon: "trash", variant: "ghost", "aria-label": t("移除 ") + backend.name + t(" 运行时"), disabled: !state.data || Boolean(state.busy) || backend.endpointOnly === true, onClick: () => controller.openEngineRemoval(backend.id) }, t("移除…")));
        })),
        h(EngineRemoval, { state, controller }));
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

    function EngineSetup({ state, controller, openSourceBuilds, openJobs }) {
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
      const job = setup.jobs.find((item) => item.id === setup.selectedJobId);
      return h("section", { className: "localinfer-settings-section", id: "localinfer-engine-setup", "aria-labelledby": "localinfer-setup-title" },
        h("div", { className: "ninfer-section-head" }, h("h3", { id: "localinfer-setup-title", tabIndex: -1 }, t("安装或编译引擎")), h(Button, { variant: "ghost", onClick: openSourceBuilds }, t("源码构建进阶"))),
        setup.loadError || setup.error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: setup.error || setup.loadError })) : null,
        job ? h(EngineTaskStatus, { state, job, openJobs }) : null,
        setup.loading && !setup.catalog ? h("p", { className: "ninfer-muted", role: "status" }, t("正在读取本机候选引擎…")) : null,
        !setup.loading && setup.catalog && !rows.length ? h("p", { className: "ninfer-muted" }, t("当前没有可安装的引擎，可在「已登记运行时」导入本机运行时。")) : null,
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
          h("div", { className: "localinfer-settings-actions" }, h(Button, { id: "localinfer-setup-start", variant: "primary", disabled: !canStart, onClick: () => { if (canStart) return controller.engineSetupAction("start", fingerprint, plan.id); } }, compiling ? t("编译并登记") : t("安装并登记")))) : null);
    }

    function EngineSetupJobs({ state, controller, openInstall, focusId }) {
      const setup = state.engineSetup, busy = Boolean(state.busy);
      const job = setup.selectedJobId ? setup.jobs.find((item) => item.id === setup.selectedJobId) : setup.jobs[0];
      const registerable = job?.status === "succeeded" && job.runtimeImport && !job.registeredRuntimeId && !job.registration?.runtimeId && !["pending", "ready"].includes(job.registration?.status);
      const output = job?.runtimeImport?.path || job?.runtimeImport?.pythonPath || job?.packageRoot;
      return h("section", { className: "localinfer-settings-section localinfer-setup-jobs", "aria-label": t("安装和编译任务") },
        h("div", { className: "ninfer-section-head" }, h("h3", null, t("安装和编译任务")), h("span", { className: "ninfer-muted" }, setup.jobs.length + t(" 个任务")),
          h(Button, { variant: "ghost", onClick: openInstall }, t("安装或编译引擎"))),
        setup.loadError || setup.error ? h("div", { className: "ninfer-inline-error", role: "alert" }, h(ErrorMessage, { value: setup.error || setup.loadError })) : null,
        !job && setup.selectedJobId ? h("p",{className:"ninfer-muted",role:"status"},setup.loading?t("读取中…"):t("原任务已不在当前清单，请重新选择。")) : null,
        setup.jobs.length ? h(EngineJobList, { state, controller, jobs: setup.jobs, selected: job?.id, setup: true, focusId })
          : h("p", { className: "ninfer-muted" }, setup.loading ? t("读取中…") : t("暂无安装或编译任务。")),
        job ? h("div", { className: "localinfer-build-job-detail" },
          h(EngineTaskStatus, { state, job }),
          output ? h("div", { className: "localinfer-source-result" }, h("span", { className: "ninfer-field-hint" }, job.runtimeImport ? t("运行时产物") : t("目标目录")), h("code", null, output)) : null,
          activeJob(job) || registerable ? h("div", { className: "localinfer-settings-actions" },
            activeJob(job) ? h(Button, { disabled: busy, "data-setup-cancel": true, onClick: () => controller.engineSetupAction("cancel", job.id) }, t("取消任务")) : null,
            registerable ? h(Button, { disabled: busy, "data-setup-register": true, onClick: () => controller.engineSetupAction("register-runtime", job.id) }, t("登记运行时")) : null) : null,
          job.entries?.length ? h("pre", { className: "ninfer-log-output is-wrapped localinfer-build-log", "aria-label": t("引擎任务日志"), tabIndex: 0 }, job.entries.map((entry) => text(entry.text)).join("\n")) : null) : null);
    }

    function RecipeLibrary({ controller, state, book }) {
      const [confirm, setConfirm] = React.useState(null);
      const stamp = buildDraftStamp(state);
      const disabled = Boolean(state.busy);
      const openTarget = (item, id) => {
        const live = controller.getSnapshot();
        const row = recipeBook(live.data)?.deployments.find(row => row.id === item.id);
        if (live.view.section !== "recipes" || live.busy || !row?.targets.includes(id) || stable(row) !== stable(item)) return false;
        return controller.navigate("deployments", "plans", id);
      };
      return h("section", { className: "localinfer-settings-section li-recipes", "aria-label": t("内置配方") },
        h("h3", null, t("内置配方")),
        h("p", { className: "ninfer-field-hint" }, t("配方随插件提供，无需 AI。浏览和填入草稿不会下载、编译或启动服务。")),
        h("h4", null, t("多机参数模板")),
        book.deployments.map(item => h("article", { key: item.id, className: "li-recipe-row", "data-recipe-deployment": item.id },
          h("strong", null, item.title, " · Mia ", item.version),
          h(DeploymentCapacityLine, { source: "recipe", label: "TensorFold TP2", values: item.values }),
          h("details", null, h("summary", null, t("版本与参数")),
            h("code", null, item.recipe, " @ ", item.recipeCommit), h("code", null, "TensorFold @ ", item.engineCommit),
            h("code", null, item.repo, " @ ", item.revision), h("code", null, Object.entries(item.values).map(([key,value]) => `${key}=${value}`).join(" · "))),
          item.targets.length ? h(React.Fragment, null,
            h("p", { className: "ninfer-field-hint" }, t("在匹配方案的「启动配置 → 另存参数方案」中展开内置配方，核对后填入副本。资源和运行条件仍需预检。")),
            h("div", { className: "li-preset-edit" }, item.targets.map(id => h(Button, { key: id, disabled, "data-recipe-target": id,
              onClick: () => openTarget(item,id) }, t("查看部署 · {}", id))))) :
            h("p", { className: "ninfer-field-hint" }, t("未找到版本匹配的双机方案。需先配置对应的 Mia 控制器、镜像和权重；模板不含这些文件。")))),
        h("h4", null, t("源码构建模板")),
        h("p", { className: "ninfer-field-hint" }, t("填入后可继续编辑。生成构建计划时会检查本机硬件、依赖和资源。")),
        book.builds.map(item => {
          const { backendId, builder, accelerator, jobs, pin } = item;
          const name = backendInfo(state.data, backendId).name;
          const pending = confirm && confirm.stamp === stamp && confirm.item === stable(item);
          const warning = "li-recipe-warning-" + backendId;
          const cancel = () => { setConfirm(null); confirm?.trigger?.focus(); };
          const target = accelerator === "auto" ? t("自动选择") : accelerator.toUpperCase();
          return h("article", { key: backendId, className: "li-recipe-row", "data-recipe-build": backendId },
            h("div", { className: "li-multi-row" },
              h("div", null, h("strong", null, name, pin ? " · " + pin.version : ""),
                h("p", { className: "ninfer-field-hint" }, [builder === "python" ? "Python" : "CMake", target, t("并行数 {}", jobs),
                  pin ? t("已固定版本和 SHA-256") : builder === "python" ? t("本机源码和依赖包目录") : t("本机源码目录"),
                  backendVisible(state.data,backendId) ? "" : t("后端已隐藏")].filter(Boolean).join(" · "))),
              h(Button, { "data-recipe-fill": backendId, disabled: disabled || state.sourceSupported === false,
                "aria-label": t("填入构建草稿 · {}", name), "aria-expanded": stamp ? Boolean(pending) : undefined,
                onClick: event => stamp ? setConfirm({ stamp, item: stable(item), trigger: event?.currentTarget }) : controller.prepareBuildRecipe(item) }, t("填入构建草稿"))),
            h("details", null, h("summary", null, t("源码来源")), h("code", null, item.repository),
              pin ? h(React.Fragment, null, h("code", null, "Git · ", pin.gitCommit), h("code", null, "SHA-256 · ", pin.sha256)) : null),
            pending ? h("div", { className: "li-preset-confirm", role: "group", "aria-labelledby": warning,
              onKeyDown: event => { if (event.key === "Escape") { event.preventDefault(); cancel(); } } },
              h("span", { id: warning }, t("将用 {} 替换当前源码构建草稿，清空目录和待执行计划。已提交的任务不受影响。", name)),
              h(Button, { autoFocus: true, "aria-describedby": warning, onClick: cancel }, t("取消")),
              h(Button, { "data-recipe-replace": backendId, "aria-describedby": warning, disabled: disabled || state.sourceSupported === false,
                onClick: () => controller.prepareBuildRecipe(item, confirm.stamp) }, t("确认替换草稿"))) : null);
        }),
        state.sourceSupported === false ? h("p", { role: "alert", className: "ninfer-field-error" }, t("当前服务尚未提供源码构建 API。")) : null);
    }

    function EnginesView({ controller, state, section = "runtimes", openSection, resumeModelImport, openSettings, openHardware, focusId }) {
      const book = recipeBook(state.data);
      const items = [["runtimes", t("已登记运行时")], ...(book ? [["recipes", t("内置配方")]] : []), ["install", t("官方安装/编译")], ["build", t("源码构建")], ["jobs", t("任务与产物")]];
      const current = items.some(([id]) => id === section) ? section : "runtimes";
      const openJobs = (id) => openSection("jobs", id), openBuild = () => openSection("build");
      return h("div", { className: "li-engine-workspace" },
        h(StudioTabs, { id: "engine", items, current, select: openSection, label: t("引擎管理") }),
        resumeModelImport ? h("div", { className: "localinfer-discovery-row" },
          h(Button, { icon: "back", "data-resume-model-import": true, onClick: () => resumeModelImport() }, t("继续导入模型")),
          h("span", { className: "ninfer-field-hint" }, t("模型导入草稿已保留。"))) : null,
        h("div", { className: "localinfer-settings", id: "li-engine-pane-" + current, role: "tabpanel", "aria-labelledby": "li-engine-" + current, tabIndex: 0 },
          current === "recipes" ? h(RecipeLibrary, { controller, state, book })
            : current === "install" ? h(EngineSetup, { controller, state, openSourceBuilds: openBuild, openJobs })
            : current === "build" ? h(SourceBuilds, { controller, state, openHardware, openJobs })
            : current === "jobs" ? h(React.Fragment, null,
              h(EngineSetupJobs, { controller, state, openInstall: () => openSection("install"), focusId }),
              h(SourceJobs, { controller, state, openBuild, focusId }))
            : h(EngineManagement, { controller, state, openSettings })));
    }

    function RecommendationsSettings({ state, controller, active = true }) {
      const { recommendations } = state;
      const [sourceId, setSourceId] = React.useState(""), [modelId, setModelId] = React.useState("");
      const [draft, setDraft] = React.useState(null);
      if (!active) return null;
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

    function PublishedApiSettings({ controller, state, active = true, onKeyReview }) {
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
      const receiptPanel = React.useRef(null), mounted = React.useRef(true);
      React.useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
      }, []);
      React.useEffect(() => {
        if (active && receiptForSession) receiptPanel.current?.focus();
      }, [active, receiptForSession]);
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
      if (!active) return null;

      // Only the publication identity leaves this component. Never copy the
      // one-time credential into the controller, navigation state or notices.
      const reviewReceipt = (next) => {
        if (!mounted.current) return;
        const current = publishedApiIdentity(controller.getSnapshot().data?.publishedApi);
        const valid = next && next.identity === current ? next : null;
        setReceipt(valid);
        onKeyReview?.(valid?.identity || null);
      };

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
          else reviewReceipt(operation === "stop" || operation === "drain-stop" ? null : result);
        } catch (cause) {
          if (operation !== "start" && isPublishedApiSessionConflict(cause)) {
            reviewReceipt(null);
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
           receiptForSession ? h("div", { className: "localinfer-published-receipt", ref: receiptPanel, tabIndex: -1, role: "group", "aria-label": t("API 密钥") },
            h("strong", null, t("API 密钥")),
            h("code", { "data-published-api-key": true }, receiptForSession.apiKey),
            h("p", { className: "ninfer-field-hint" }, t("请先保存密钥。确认后将隐藏密钥，无法再次查看。")),
            h("div", { className: "localinfer-settings-actions" },
              h(Button, { variant: "ghost", icon: "copy", disabled: rotating, "data-published-api-copy-key": true, onClick: () => copyText(controller, receiptForSession.apiKey) }, t("复制密钥")),
              h(Button, { icon: "check", disabled: rotating, "data-published-api-ack": true, onClick: () => {
                if (publishedApiIdentity(controller.getSnapshot().data?.publishedApi) === receiptForSession.identity) reviewReceipt(null);
              } }, t("已保存密钥")))) : null,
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

    function WorkspaceSettings({ controller, state, openEngines }) {
      const entry = state.settingsDraft;
      if (!entry) return null;
      const { value, base } = entry;
      const changed = Object.keys(value).some((key) => key !== "rootsText" && key !== "multiModel" && value[key] !== base[key]);
      const busy = Boolean(state.busy || state.modeReview), multiModel = state.data?.settings?.multiModel !== false;
      const residents = state.data?.residentImpact;
      const unknownOrder = multiModel && !Array.isArray(residents) && state.data?.models?.filter(canStop).length > 1;
      return h("section", { className: "localinfer-settings-section", id: "localinfer-workspace-settings", "aria-labelledby": "localinfer-workspace-title" },
        h("div", { className: "ninfer-section-head" }, h("h3", { id: "localinfer-workspace-title" }, t("默认引擎与资源限制")),
          openEngines ? h(Button, { variant: "ghost", icon: "terminal", disabled: Boolean(state.modeReview), onClick: () => openEngines("runtimes") }, t("引擎管理")) : null),
        h("div", { className: "li-residency-policy" },
          h("label", { className: "ninfer-mode-switch" }, h("input", { type: "checkbox", id: "localinfer-multi-model", role: "switch", checked: multiModel,
            "aria-checked": multiModel, "aria-describedby": "localinfer-mode-impact", disabled: busy || !state.data || unknownOrder,
            onChange: (event) => !busy && !unknownOrder && controller.setMultiModel(event.target.checked) }), t("多模型共存")),
          h("p", { id: "localinfer-mode-impact", className: "ninfer-field-hint" }, unknownOrder ? t("未获取驻留顺序，无法确认将停止的模型。")
            : multiModel && residents?.length > 1 ? t("当前驻留 {} 个模型。关闭时需确认保留最近使用的模型，停止或断开其余模型。", residents.length)
            : t("切换立即生效，不会保存下方修改。单模型模式只保留一个驻留模型。"))),
        h("fieldset", { className: "ninfer-fieldset ninfer-global-settings-body", disabled: busy },
            h("div", { className: "ninfer-paths" },
              h(PathField, { label: t("Ninfer 引擎路径"), name: "enginePath", hint: t("选填本机已编译的可执行文件。"), value: value.enginePath, onChange: (enginePath) => controller.editSettings({ enginePath }) }),
              h(PathField, { label: t("llama.cpp 默认引擎路径"), name: "llamaEnginePath", hint: t("普通推理运行时，与 RPC 引擎分别配置"), value: value.llamaEnginePath, onChange: (llamaEnginePath) => controller.editSettings({ llamaEnginePath }) }),
              h(PathField, { label: t("llama RPC 引擎路径"), name: "rpcEnginePath", hint: t("独立运行时，按实际能力启用"), value: value.rpcEnginePath, onChange: (rpcEnginePath) => controller.editSettings({ rpcEnginePath }) }),
              [{ key: "startupTimeoutMs", label: t("启动超时 · 毫秒"), min: 1000, max: 3600000, step: 1000 }, { key: "idleUnloadSeconds", label: t("空闲卸载 · 秒（0 为关闭）"), min: 0, step: 1 }, { key: "maxLoadedModels", label: t("驻留模型上限（0 为不限）"), min: 0, max: 32, step: 1 }].map((field) => h("div", { className: "ninfer-field", key: field.key }, h("label", { className: "ninfer-field-title", htmlFor: "ninfer-setting-" + field.key }, field.label), h(NumberControl, { field, value: value[field.key], id: "ninfer-setting-" + field.key, onChange: (next) => controller.editSettings({ [field.key]: next }) })))),
            h("div", { className: "localinfer-settings-actions" },
              changed ? h("span", { className: "ninfer-field-hint", role: "status" }, t("有未保存设置")) : null,
              h(Button, { variant: "ghost", disabled: !changed || busy, onClick: () => controller.editSettings({ ...base, rootsText: value.rootsText, multiModel: value.multiModel }) }, t("撤销修改")),
              h(Button, { variant: "primary", disabled: !changed || busy, onClick: () => controller.saveWorkspaceSettings() }, state.busy?.type === "settings" ? t("保存中…") : t("保存设置")))));
    }

    function SettingsView({ controller, state, section = "workspace", openSection, openLibrary, openBinding, openEngines, keyReview, onKeyReview }) {
      const items = [["workspace", t("全局策略")], ["directories", t("目录与本机发现")], ["recommendations", t("GitHub 推荐配置")], ["api", t("对外 API")]];
      const published = state.data?.publishedApi, identity = publishedApiIdentity(published);
      React.useEffect(() => {
        if (keyReview && keyReview !== identity && controller.getSnapshot().keyReview === keyReview) onKeyReview?.(null);
      }, [controller, identity, keyReview, onKeyReview]);
      const receiving = ["published-api:start", "published-api:rotate-key"].includes(state.busy?.type);
      const locked = receiving || Boolean(keyReview && keyReview === identity);
      const current = locked ? "api" : items.some(([id]) => id === section) ? section : "workspace";
      const select = (id) => !locked && openSection(id);
      return h("div", { className: "li-settings-workspace" },
        h(StudioTabs, { id: "settings", items, current, select, disabled: locked || Boolean(state.modeReview), label: t("工作区设置") }),
        h("div", { className: "localinfer-settings", id: "li-settings-pane-" + current, role: "tabpanel", "aria-labelledby": "li-settings-" + current, tabIndex: 0 },
          current === "workspace" ? h(WorkspaceSettings, { controller, state, openEngines }) : null,
          current === "directories" ? h(React.Fragment, null,
            h(ManagedDirectory, { state, controller, context: "workspace-settings", section: true }),
            state.data?.canDiscoverLocalApps === true ? h(LocalAppsSettings, { controller, state }) : null,
            h(DirectorySettings, { controller, state, openLibrary, openBinding })) : null,
          // Keep form state across sub-sections without rendering hidden inputs,
          // credentials or duplicate controls. Leaving Settings unmounts both.
          h(RecommendationsSettings, { controller, state, active: current === "recommendations" }),
          published ? h(PublishedApiSettings, { controller, state, active: current === "api", onKeyReview })
            : current === "api" ? h("p", { className: "ninfer-muted", role: "status" }, state.loading ? t("读取中…") : t("当前服务未提供对外推理 API。")) : null));
    }

    const operationLabels = translatedLabels({ start: "启动", "start-preset": "预设启动", "start-auto": "自动启动", stop: "停止", probe: "探测节点", convert: "准备推理产物", download:"模型下载", build:"源码构建", install:"安装引擎" });
    function TaskElapsed({ job }) {
      const [current, setCurrent] = React.useState(() => Date.now());
      const active = activeJob(job);
      React.useEffect(() => {
        if (!active) return;
        const id = globalThis.setInterval(() => setCurrent(Date.now()), 1000);
        return () => globalThis.clearInterval(id);
      }, [active, job.jobId]);
      const end = Date.parse(job.completedAt) || current;
      const seconds = Math.max(0, Math.floor((end - Date.parse(job.startedAt)) / 1000));
      if (!Number.isFinite(seconds)) return null;
      const ago = Math.floor((end - Date.parse(job.lastActivityAt || job.updatedAt)) / 1000);
      return h("span", {className:"ninfer-muted li-task-elapsed"}, t("用时 {}", Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2,"0")),
        active && ago >= 30 ? " · " + t("{} 秒前有活动",ago) : null);
    }
    // One navigation surface: all pages and object editors share the same
    // controller, the same resource strip, and one scrolling root.
    function StudioTabs({ id, label, items, current, select, disabled = false, primary = false,
      className = primary ? "ninfer-tabs" : "li-section-tabs", itemAttribute = "data-" + id + "-section" }) {
      const buttonId = key => primary ? "ninfer-tab-" + key : `li-${id}-${key}`;
      const panelId = key => primary ? "ninfer-pane-" + key : `li-${id}-pane-${key}`;
      function move(event, index) {
        if (disabled || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent?.isComposing) return;
        const next = {ArrowLeft:(index+items.length-1)%items.length, ArrowRight:(index+1)%items.length, Home:0, End:items.length-1}[event.key];
        if (!Number.isInteger(next)) return;
        event.preventDefault();
        const target = event.currentTarget.parentElement?.children[next];
        if (select(items[next][0]) !== false) target?.focus();
      }
      return h("div", {className, role:"tablist", "aria-label":label},
        items.map(([key,title], index) => h("button", {key, id:buttonId(key), type:"button", role:"tab", tabIndex:current === key ? 0 : -1,
          "aria-selected":current === key, "aria-controls":current === key ? panelId(key) : undefined,
          [itemAttribute]:key, className:current === key ? "is-active" : "", disabled:disabled && key !== current,
          onClick:() => disabled ? false : select(key), onKeyDown:event=>move(event,index)},title)));
    }

    function ModelFiles({ model, controller, state, openSection }) {
      const remote = sshManagedModel(model);
      const rows = [
        [t("主模型"),model.artifactPath || model.modelPath], [t("源模型"),model.sourcePath],
        [t("草稿模型"),model.draftPath], [t("Engram 权重"),model.engramPath],
      ].filter((item,i,all) => item[1] && all.findIndex(row=>row[1]===item[1]) === i);
      return h("section",{className:"li-model-files", "aria-label":t("模型文件")},
        h("div",{className:"ninfer-section-head"}, h("h3",null,remote ? t("远端登记路径") : t("模型文件")),
          h(Button,{variant:"ghost",onClick:()=>openSection("parameters")},t("模型与服务"))),
        rows.length ? h("dl",null,rows.map(([name,path])=>h("div",{key:name},h("dt",null,name),h("dd",null,h("code",null,path),
          h(Button,{variant:"ghost",onClick:()=>copyText(controller,path),"aria-label":t("复制 {}",name)},t("复制")))))) : null,
        remote ? h("p",{className:"ninfer-field-hint"},t("远端文件只读。路径与运行时由该节点的登记记录决定。")) :
          h("p",{className:"ninfer-field-hint"},t("管理中可核对分片、文件大小和关联配置。归档配置不会备份权重。")),
        h(Button,{disabled:Boolean(busyForTarget(state,model.id)),onClick:()=>controller.openAssets("model",model.id),"aria-haspopup":"dialog"},remote?t("查看远端清单"):t("管理模型文件")));
    }

    function ModelDetail({ controller, state, openEngines, openNodes }) {
      const view = state.view;
      const models = visibleModels(state.data);
      const model = models.find(item=>item.id===view.id), entry=state.drafts[view.id];
      const back = () => controller.navigate("parameters");
      const previous = h(Button, {icon:"back",variant:"ghost","data-back-library":true,onClick:back},t("返回模型库"));
      const moved = !model && state.data?.models.find(row=>row.id===view.id && distributedProfile(row));
      if (moved) return h("section",{className:"ninfer-empty ninfer-empty--small"},previous,
        h("p",{role:"status"},t("此模型现在由多机部署管理。")),
        h(Button,{onClick:()=>controller.navigate("deployments","plans",deploymentKey(moved)||moved.id)},t("前往多机部署")));
      if (!model || !entry) return h("section",{className:"ninfer-empty ninfer-empty--small"},previous,
        h("p",{role:"status"},t("该配置已移除或已隐藏。")),h("code",null,view.id));
      const openSection = key => controller.openModel(model.id,key,view.origin);
      const target = taskTarget(model), section = view.section;
      const allowFiles = localModelAssets(model) || sshManagedModel(model);
      const allowScript = launchAvailable(state.data,model,entry.value);
      const tabs = [["parameters",t("参数配置")], ...(allowScript ? [["script",t("启动脚本")]] : []),
        ["test",t("试运行")],["logs",t("运行日志")],...(allowFiles ? [["files",t("模型文件")]] : [])];
      const current = tabs.some(([key])=>key===section) ? section : "parameters";
      const names = new Set(), duplicates = new Set();
      for (const row of models) { const name = row.name || row.id; if (names.has(name)) duplicates.add(name); names.add(name); }
      const label = row => {
        const name=row.name || row.id;
        return `${duplicates.has(name) ? `${name} (${row.id})` : name} · ${modelDestination(state.data,row)} · ${backendId(row)} · ${statusLabel(row)}`;
      };
      const pendingHost = dirty(entry) && !presetChoice(state,model.id) && modelDestination(state.data,entry.value);
      const task = current === "test" || current === "logs";
      return h("section", {className:"li-model-detail", "data-model-detail":model.id,"aria-label":t("模型详情")},
        h("div", {className:"li-detail-header"}, previous,
          h("label", {className:"li-detail-chooser",htmlFor:"ninfer-task-model"},h("span",null,t("模型 / 节点")),
            h("select", {className:"ninfer-input",id:"ninfer-task-model",value:model.id,title:label(model),
              onChange:e=>controller.openModel(e.target.value,current,view.origin)},models.map(row=>h("option",{key:row.id,value:row.id},label(row))))),
          h(Button,{variant:"ghost",onClick:()=>controller.togglePin(model.id),disabled:!!busyForTarget(state,model.id),icon:"pin",
            "aria-pressed":stringIds(state.data.settings?.pinnedModelIds).includes(model.id)}, stringIds(state.data.settings?.pinnedModelIds).includes(model.id) ? t("取消置顶") : t("置顶"))),
        pendingHost && pendingHost!==modelDestination(state.data,model) ? h("p",{className:"li-task-hint",id:"ninfer-task-target-note",role:"status"},t("手动启动将使用：{}",pendingHost)) : null,
        h(ModelWorkspace,{key:model.id,controller,state,model,entry,section:current,openSection,openEngines,openNodes}),
        h(StudioTabs,{id:"detail",items:tabs,current,select:openSection,label:t("模型操作")}),
        h("div",{className:"li-detail-pane",role:"tabpanel",tabIndex:0,id:"li-detail-pane-"+current,"aria-labelledby":"li-detail-"+current},
          task ? h(current === "test" ? TestPanel : Logs,{controller,state,model,target,drafts:controller.taskDrafts,key:target}) :
          current === "script" ? h(LaunchEditor,{controller,state,model,entry,key:model.id,inline:true}) :
          current === "files" ? h(ModelFiles,{controller,state,model,openSection}) : h(Parameters,{key:model.id,controller,state,model,entry})));
    }

    // Job types remain in their authoritative subsystems. Notifications only
    // offer a safe link to that subsystem, never a second execution path.
    function activityList(state) {
      const operations = state.jobs.filter(job=>!state.dismissedJobs.includes(job.jobId));
      const extra = [], live = state.backgroundTasks;
      for (const [scope,fallback] of [["download",state.modelDownloads.jobs],["build",state.sourceUpdatedAt ? state.sourceJobs : state.data?.sourceBuilds?.jobs], ["install",state.engineSetup.jobs]]) {
        const rows = live?.filter(job=>job.scope===scope) ?? fallback;
        for (const job of rows || []) {
          const key=scope+":"+job.id;
          if (state.dismissedJobs.includes(key)) continue;
          const value=job.status==="succeeded" && job.registration?.status === "pending" ? "registering" : job.registration?.status === "error" ? "failed" : job.status;
          const pending=["queued","downloading","verifying","running","starting","registering","cancelling"].includes(value);
          const failed=["error","failed","interrupted"].includes(value);
          if (!pending && !failed && value!=="paused") continue;
          const percent=scope==="download" && job.bytesTotal>0 && Number.isFinite(job.bytesDone) ? Math.min(100,Math.round(job.bytesDone*100/job.bytesTotal)) : undefined;
          const label=scope==="download" ? modelDownloadStatuses[value] : value==="registering" ? t("正在登记") : sourceJobLabels[value];
          extra.push({jobId:key,scope,id:job.id,operation:scope,displayName:job.backendId || job.repo || job.id,
            status:pending?"running":failed?"failed":"paused", label:label || t("状态未知"), startedAt:job.startedAt || job.createdAt,
            updatedAt:job.updatedAt, progress:{percent},auxiliary:true});
        }
      }
      return [...operations,...extra];
    }

    function openActivity(controller, state, job) {
      if (job.scope === "deployment") return controller.navigate("deployments","plans",job.id);
      if (job.scope === "node") return controller.navigate("deployments","nodes",job.id);
      if (job.scope === "download") return controller.navigate("parameters","downloads",job.id);
      if (job.scope === "build") {
        if (!controller.navigate("engines","jobs",job.id)) return false;
        controller.selectSourceJob(job.id);return true;
      }
      if (job.scope === "install") {
        if (!controller.navigate("engines","jobs",job.id)) return false;
        controller.selectSetupJob(job.id);return true;
      }
      const row=state.data?.models.find(item=>item.id===job.id);
      if (row && distributedProfile(row)) return controller.navigate("deployments","plans",deploymentKey(row) || row.id);
      if (!row || !controller.openModel(row.id,"logs")) { controller.notify(t("原任务目标不可用，请核对模型库。"));return false; }
      return true;
    }

    function OperationCenter({ controller, state, jobs, disabled }) {
      const review = state.modeReview;
      const active = jobs.filter(activeJob), failures = jobs.filter(job => job.status === "failed");
      const remaining = jobs.filter(job => !activeJob(job) && job.status !== "failed");
      const modelName = id => state.data?.models?.find(row => row.id === id)?.name || id;
      const confirm = React.useRef(null);
      React.useEffect(() => { if (review) confirm.current?.focus(); }, [review]);
      const row = job => {
        const active = activeJob(job), error = job.error?.message || state.jobErrors?.[job.jobId];
        const target = job.displayName || (job.scope === "node" ? state.data?.nodes?.find(n => n.id === job.id)?.name : job.scope === "deployment" ?
          state.deployments?.models?.find(item => item.id === job.id)?.name : modelName(job.id));
        const choice=state.jobLaunchChoices[job.jobId];
        return h("div", {key:job.jobId, className:"li-operation", "data-operation-state":job.status},
          h("strong", null, target || job.id), h("span", {className:"ninfer-muted"}, operationLabels[job.operation] || job.operation),
          choice?.name ? h("span",{className:"ninfer-muted"},choice.name) : null,
          h("span", {role:active ? "status" : undefined}, messageText(job.label)),
          active ? h("progress", {max:100, value:job.progress?.percent, "aria-label":messageText(job.label)}) : null,
          Number.isFinite(job.progress?.percent) ? h("span",null,job.progress.percent+"%") : null,
          h(TaskElapsed, {job}), h(Button,{variant:"ghost",disabled,"data-task-link":job.jobId,onClick:()=>openActivity(controller,state,job)},job.scope==="model" ? t("查看记录") : t("查看详情")),
          job.cancellable && active ? h(Button, {variant:"ghost",onClick:()=>controller.cancelOperation(job.jobId)}, t("取消任务")) : null,
          active && job.operation === "convert" && canCancelConversion(state, job.id) ? h(Button,{variant:"ghost",onClick:()=>controller.stopModel(job.id)},t("停止转换")) : null,
          !active && job.status!=="paused" ? h(Button, {variant:"ghost",icon:"close","aria-label":t("收起任务 {}",target || job.id), onClick:()=>controller.dismissJob(job.jobId)}) : null,
          error ? h("div", {className:"ninfer-field-error li-operation-error",role:"alert"}, h(ErrorMessage,{value:error})) : null);
      };
      if (!review && !state.tasksOpen && !state.liveError) return null;
      return h("section", {className:"li-operations", "aria-label":t("模型任务")},
        review ? h("div", {role:"group", className:"li-mode-review", "aria-label":t("切换到单模型模式？"),onKeyDown:event=>{if(event.key==="Escape")controller.cancelModeChange();}},
          h("strong",null,t("切换到单模型模式？")),
          h("span",null,t("保留最近使用的模型：{}",modelName(review.residents[0].id))),
          h("span",null,t("停止或断开：{}",review.residents.slice(1).map(item=>modelName(item.id)).join("、"))),
          h("div",null,h("button",{type:"button",ref:confirm,className:"ninfer-button",onClick:()=>controller.cancelModeChange()},t("取消")),
            h(Button,{disabled:Boolean(state.busy),onClick:()=>controller.confirmModeChange(review)},t("确认停止并切换")))) : null,
        state.liveError ? h("div", {role:"alert",className:"ninfer-notice ninfer-notice--error"}, h("span",null,t("实时状态暂未更新，显示上次结果。")),
          h(Button,{variant:"ghost",onClick:()=>controller.refreshLive()},t("刷新状态"))) : null,
        state.tasksOpen ? h("div",{id:"li-activity-list",className:"li-activity-list",'aria-label':t("任务与最近记录")},
          !jobs.length ? h("p",{className:"ninfer-muted",role:"status"},t("没有可显示的任务。")) : null,
          active.map(row), failures.map(row), remaining.length ? h("details",{className:"li-recent-operations"},
            h("summary",null,t("最近任务 · {}",remaining.length), " · ", messageText(remaining[0].label)), remaining.map(row)) : null) : null);
    }

    function StudioHeader({controller,state,scroller,locked,jobs,openHardware}) {
      const [compact,setCompact] = React.useState(false);
      const [refreshing,setRefreshing] = React.useState(false);
      const shell = React.useRef(null);
      const {tab,section}=state.view;
      const active=jobs.filter(activeJob), failed=jobs.filter(job=>job.status==="failed");
      const summary = [active.length ? t("{} 进行中",active.length) : "",failed.length ? t("{} 需处理",failed.length):""].filter(Boolean).join(" · ");
      const tabs = [["parameters",t("模型库")],["deployments",t("多机部署")],["engines",t("引擎管理")],["hardware",t("硬件与资源")],["settings",t("设置")]];
      React.useEffect(()=>{
        const node=scroller.current, header=shell.current;
        if (!node || !header) return;
        let folded=false;
        const update=()=>{
          const next = folded ? node.scrollTop>4 : node.scrollTop>112;
          if (next!==folded) {folded=next; setCompact(next);}
        };
        const measure=()=>{
          node.style.setProperty("--li-head-height", Math.ceil(header.getBoundingClientRect().height)+"px");
        };
        const observer=typeof globalThis.ResizeObserver==="function" ? new globalThis.ResizeObserver(measure) : null;
        observer?.observe(header);measure();update();node.addEventListener("scroll",update,{passive:true});
        return ()=>{node.removeEventListener("scroll",update);observer?.disconnect();};
      },[scroller]);
      const refresh=async()=>{
        if (refreshing) return;
        setRefreshing(true);
        try {
          const actions=[controller.refresh(true)];
          if (tab==="deployments" && section!=="nodes") actions.push(controller.refreshDeployments(true));
          if (tab==="engines" && ["build","jobs"].includes(section)) actions.push(controller.refreshSources(true));
          if (tab==="engines" && ["install","jobs"].includes(section)) actions.push(controller.refreshEngineSetup(true));
          if (tab==="settings" && section==="recommendations") actions.push(controller.refreshRecommendations());
          if (tab==="parameters" && section==="downloads") actions.push(controller.refreshModelDownloads());
          await Promise.allSettled(actions);
          if (controller.getSnapshot().data?.studioLive?.features) void controller.refreshTelemetry();
        } finally {setRefreshing(false);}
      };
      return h("header",{className:"li-global-header",ref:shell,"data-compact":compact,"data-global-header":true},
        h("div",{className:"ninfer-page-header"},h("h1",null,t("本地推理 · LocalInfer")),
          h("div",{className:"ninfer-header-actions"},
            h("button",{type:"button",className:"ninfer-button ninfer-button--ghost li-tasks-link","aria-expanded":state.tasksOpen,
              "aria-controls":state.tasksOpen?"li-activity-list":undefined,"data-toggle-tasks":true,disabled:locked,
              onClick:()=>{controller.showTasks(!state.tasksOpen);if(!state.tasksOpen && scroller.current) scroller.current.scrollTop=0;}},
              active.length || failed.length ? h("span",{className:"ninfer-dot","data-error":!!failed.length,"aria-hidden":true}) : null,
              t("任务"),summary ? h("span",{role:"status"},summary) : null,
              h(Icon,{name:"chevron",size:12,className:state.tasksOpen?"is-open":""})),
            h(Button,{variant:"ghost",icon:"refresh","data-header-refresh":true,disabled:refreshing || awaitingReceipt(state),"aria-busy":refreshing,
              onClick:refresh},refreshing ? t("刷新中…") : t("刷新")))),
        h(GlobalResources,{controller,state,compact,openHardware,disabled:locked}),
        h(StudioTabs,{id:"primary",primary:true,items:tabs,current:tab,select:key=>controller.navigate(key),label:t("部署工作区"),disabled:locked}));
    }

    const viewKey = view => JSON.stringify([view.tab,view.section,view.id||view.focusId||null,!!view.creating]);
    function Studio({ controller }) {
      const state=useStudio(controller), view=state.view, {tab,section,focusId}=view;
      const [importRequest,setImportRequest]=React.useState(null);
      const importDraft=React.useRef(null), scroller=React.useRef(null), panel=React.useRef(null), nextFocus=React.useRef(null);
      const busyReceipt=awaitingReceipt(state), receipt=state.keyReview && state.keyReview===publishedApiIdentity(state.data?.publishedApi);
      const locked=Boolean(busyReceipt || receipt || state.modeReview);
      const jobs=activityList(state);
      const location=viewKey(view);
      const openLibrary = key => controller.navigate("parameters",key || "models");
      const openEngines = (key,focus) => controller.navigate("engines",key || "runtimes",focus);
      const openSettings = key => controller.navigate("settings",key || "workspace");
      const openHardware=()=>controller.navigate("hardware");
      const openNodes = id => controller.navigate("deployments","nodes",typeof id === "string" ? id : undefined);
      const requestImport = request => {
        if (request?.fromHandoff) nextFocus.current="#localinfer-import-title";
        importDraft.current=null; setImportRequest(request);
        if (request && (request.fromHandoff || tab!=="parameters" || section!=="models" || view.id)) openLibrary("models");
      };
      const openImportEngineSetup=draft=>{
        if (locked) return;
        setImportRequest(request=>({...request,savedDraft:draft,setupVisits:(request?.setupVisits||0)+1}));
        controller.prepareEngineSetup(draft.engineType);nextFocus.current="#localinfer-setup-title";
        openEngines("install");
      };
      const resumeModelImport = () => {
        nextFocus.current="#localinfer-import-title";
        if (openLibrary("models")) return controller.refresh(true);
      };
      React.useEffect(()=>controller.watchStudio(),[controller]);
      React.useEffect(()=>()=>controller.setKeyReview(null),[controller]);
      React.useEffect(()=>{
        if (tab==="deployments" && section!=="nodes") return controller.watchDeployments();
        if (tab==="engines" && ["build","jobs"].includes(section)) return controller.watchSources();
      },[controller,tab,section]);
      React.useEffect(()=>{
        if (tab==="settings" || tab==="engines") return controller.watchSettingsWorkspace(false);
      },[controller,tab]);
      // Persist only geometry. Never inspect or write a host sidebar/document.
      const beforePaint=React.useLayoutEffect || React.useEffect;
      const pendingFileFocus=React.useRef(null);
      const waitingForFiles=section==="files" && !view.id && catalogSection(state,"library")?.lazy === true;
      beforePaint(()=>{
        const root=scroller.current, body=panel.current;
        if (!root || !body) return;
        pendingFileFocus.current=null;
        const memory=controller.viewportMemory;
        const to = nextFocus.current;nextFocus.current=null;
        const previous=memory.get(location);
        let target = to ? body.querySelector(to) : null;
        if (!target && view.returnId && !view.id) {
          const key=encodeURIComponent(view.returnId), arms=[view.origin||"catalog",view.origin==="pinned"?"catalog":"pinned"];
          const entries=[...body.querySelectorAll('[id^="localinfer-card-"]')];
          target = arms.map(origin=>entries.find(el=>el.id===`localinfer-card-${origin}-${key}`)).find(Boolean)
            || body.querySelector(section==="files" ? '[data-library-open="files"]' : '#ninfer-models-title');
          if (waitingForFiles && target) pendingFileFocus.current={target,serial:view.serial,key};
        }
        if (view.switchSection) {
          const tabs=body.querySelector('.li-section-tabs');
          tabs?.scrollIntoView({block:"start",inline:"nearest"});
          tabs?.querySelector('[aria-selected="true"]')?.focus({preventScroll:true});
        } else root.scrollTop=to ? 0 : previous || 0;
        if (target) {target.focus({preventScroll:true});target.scrollIntoView({block:"nearest",inline:"nearest"});}
        else if (view.id && !body.contains(root.ownerDocument?.activeElement)) body.focus({preventScroll:true});
        const remember = () => memory.set(location,root.scrollTop);
        root.addEventListener("scroll",remember,{passive:true});
        return ()=>{root.removeEventListener("scroll",remember);};
      },[controller,location,view.serial]);
      beforePaint(()=>{
        const pending=pendingFileFocus.current, body=panel.current;
        if (!pending || waitingForFiles) return;
        pendingFileFocus.current=null;
        if (pending.serial!==view.serial || !body || body.ownerDocument?.activeElement!==pending.target) return;
        const target=[...body.querySelectorAll('[id^="localinfer-card-catalog-"]')].find(el=>el.id===`localinfer-card-catalog-${pending.key}`);
        if (target) {target.focus({preventScroll:true});target.scrollIntoView({block:"nearest",inline:"nearest"});}
      },[waitingForFiles,view.serial]);
      React.useEffect(()=>{
        if (state.tasksOpen && scroller.current) scroller.current.scrollTop=0;
      },[state.tasksOpen]);
      React.useEffect(()=>{
        if (!focusId || section!=="downloads" || !panel.current) return;
        const target=[...panel.current.querySelectorAll("[data-model-download-job]")].find(el=>el.dataset.modelDownloadJob===focusId);
        if (target) target.scrollIntoView({block:"nearest"});
      },[focusId,section,state.modelDownloads.jobs.length]);
      const shared={controller,state,openSettings,openEngines,openHardware,openNodes,section,focusId,disabled:locked};
      const content = !state.data && state.loading ? h("p",{className:"ninfer-muted li-loading",role:"status"},t("正在读取模型…")) :
        tab==="deployments" ? h(DeploymentsView,{...shared,openSection:(key,id)=>controller.navigate("deployments",key,id),
          registerWeights:()=>importRequest ? openLibrary("models") : requestImport({recommendedBackend:"llamacpp",returnToRpc:true})}) :
        tab==="engines" ? h(EnginesView,{...shared,openSection:openEngines,resumeModelImport:importRequest?.savedDraft ? resumeModelImport : undefined}) :
        tab==="hardware" ? h(HardwareResources,shared) :
        tab==="settings" ? h(SettingsView,{...shared,openSection:openSettings,onKeyReview:controller.setKeyReview,keyReview:state.keyReview,
          openLibrary:()=>openLibrary("files"),openBinding:requestImport}) :
        view.id ? h(ModelDetail,shared) : h(ModelPicker,{...shared,openModel:controller.openModel,openSection:openLibrary,
          viewMemory:controller.libraryMemory,importRequest,requestImport,importDraft,openImportEngineSetup,openDeployments:()=>controller.navigate("deployments")});
      return h("main",{ref:scroller,className:"ninfer-studio",lang:uiLocale(),"aria-label":t("LocalInfer 本地推理")},
        h("div",{className:"ninfer-page"},h(StudioHeader,{controller,state,scroller,locked,openHardware,jobs}),
          state.error ? h("div", { className:"ninfer-notice ninfer-notice--error",role:"alert"},h(ErrorMessage,{value:state.error}),
            h(Button,{variant:"ghost",onClick:()=>controller.refresh(true)},t("刷新状态")),h(Button,{variant:"ghost",icon:"close",onClick:()=>controller.dismiss(),"aria-label":t("关闭错误提示")})) : null,
          state.notice ? h("div",{className:"ninfer-notice",role:"status"},h("span",null,messageText(state.notice)),h(Button,{variant:"ghost",icon:"close",onClick:()=>controller.dismiss(),"aria-label":t("关闭提示")})) : null,
          busyReceipt ? h("div",{className:"ninfer-notice",role:"status"},h("progress",{"aria-label":t("正在接收密钥…")}),h("span",null,t("请留在设置页，直到收到并保存一次性密钥。"))) : null,
          h(OperationCenter,{state,controller,jobs,disabled:locked}),
          h("section",{className:"ninfer-workspace"},h("div",{className:"ninfer-tab-body",role:"tabpanel",id:"ninfer-pane-"+tab,"aria-labelledby":"ninfer-tab-"+tab,
            ref:panel,tabIndex:0},content)),
          state.assetManager ? h(AssetManager,{controller,manager:state.assetManager,busy:state.busy,data:state.data}) : null,
          h("footer", { className:"ninfer-page-footer" },h("span",null,state.updatedAt?t("状态更新于 {}",new Date(state.updatedAt).toLocaleTimeString(uiLocale(),{hour12:false})):state.loading?t("连接中…"):t("状态未知")))));
    }

    function QuickAction({ controller, open, wide = true }) {
      const state = useStudio(controller);
      const model = visibleModels(state.data).find((item) => item.id === (state.view?.id || state.selectedId));
      const recent = model && state.jobs.find(job => job.scope === "model" && job.id === model.id && !state.dismissedJobs.includes(job.jobId));
      const task = activeJob(recent) || recent?.status === "failed" ? recent : null;
      const controls = model && modelLaunchControls(state, model, state.drafts[model.id]);
      const loaded = controls?.running, name = model?.name || model?.id;
      const preset = model && !loaded && presetChoice(state, model.id);
      const scripted = controls?.editor?.staged || controls?.editor?.input != null;
      const disabled = Boolean(state.busy || !model || controller.busyFor?.(model.id) ||
        (loaded ? controls.stopDisabled || !isRunning(model) : controls.startDisabled));
      const caption = !model ? t("打开本地推理面板") : loaded ? !isRunning(model) ? statusLabel(model) : controls.endpointConnection ? t("断开服务") : t("停止模型")
        : preset || controls.activation ? controls.startLabel : scripted ? t("按脚本加载")
        : controls.changed || controls.ssh ? controls.startLabel : controls.endpointConnection ? t("连接服务") : t("一键加载");
      const label = !model ? caption : preset ? `${caption} ${name} · ${choiceName(preset)}`
        : !wide && caption === t("一键加载") ? t("加载 ") + name : `${caption} ${name}`;
      const quick = () => {
        if (!model) return open();
        if (disabled) return false;
        if (isRunning(model)) return controller.stopModel(model.id);
        if (preset && (controls.changed || scripted)) {
          controller.openModel(model.id, scripted ? "script" : "parameters");
          open();
        }
        return controller.startModel(model.id,"workspace",controls.activation);
      };
      return h("div", { className: "ninfer-quick" + (!wide ? " is-collapsed" : "") },
        wide && model ? h("div", { className: "ninfer-quick-caption" }, h("button", { type: "button", onClick: open, title: t("打开本地推理面板"), "aria-label": `${t("打开本地推理面板")} · ${name} · ${statusLabel(model)}` }, h(Icon, { size: 13 }), h("span", null, name)), h("span", { className: "ninfer-dot ninfer-quick-status ninfer-quick-status--" + tone(model), title: statusLabel(model) })) : null,
        task ? h("button", {type:"button", className:"ninfer-quick-button", title:messageText(task.error?.message || task.label), onClick:()=>{controller.showTasks();open();},
          "aria-label":t("查看模型任务：{}",name) + " · " + messageText(task.label)},h(Icon,{name:task.status === "failed"?"settings":"refresh",size:15}),wide?h("span",null,messageText(task.label)):null) :
        !model || !wide && (preset || scripted || controls.changed || controls.endpointConnection || controls.activation) || controls?.needsRecheck ? h("button", { type: "button", className: "ninfer-quick-button", onClick: ()=>{if(model)controller.openModel(model.id);open();}, title: t("打开本地推理面板"), "aria-label": t("打开本地推理面板") }, h(Icon, { name: "settings", size: 15 }), wide ? h("span", null, t("打开本地推理面板")) : null) :
        h("button", { type: "button", className: "ninfer-quick-button", onClick: quick, disabled, title: label, "aria-label": label }, h(Icon, { name: loaded ? "stop" : "play", size: 15 }), wide ? h("span", null, caption) : null),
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

    return { apply, inject, StudioTabs, ModelPicker, ModelWorkspace, LaunchEditor, launchAvailable, ModelDetail, activityList, PANEL_ID, LEGACY_PANEL_ID, API, BACKENDS, backendId, backendCatalog, backendRuntimes, modelSchema, engineReady, makeModelImportDraft, modelImportInput, endpointFingerprint, modelDiscoveryState, physicalPools, ResourceOverview, sourceBuildInput, SourceBuilds, ModelImport, RuntimeEditor, createController, ErrorMessage, messageText, deploymentCards, deploymentStatus, deploymentProgress, DeploymentsView, speculationMode, speculationState, speculationOptions, modelMatches, libraryEntries, runtimeChoice, runtimeBindingState, makeRuntimeDraft, runtimeInput, schemaFor, makeDraft, makeSettingsDraft, buildPatch, buildSettingsPatch, parseReasoning, numericSpec, memorySegments, nodeResources, makeNodeDraft, nodePatch, dirty, statusLabel, Studio, QuickAction, GlobalResources, HardwareResources, SettingsView, EnginesView };
  },
});
