# 贡献指南

**只想投稿配方？** 请到[独立配方市场](https://github.com/Yuanhang2024/dsh-localinfer-recipes)，按[中英文投稿指南](https://github.com/Yuanhang2024/dsh-localinfer-recipes/blob/main/CONTRIBUTING.md)提交一个配方 JSON，不必修改插件代码，也不要提交本地生成的索引。下文面向插件开发者。

在插件目录中使用 Linux、Node.js 24 和 npm。核心测试使用临时目录、CPU 测试程序和 IPv6 环回地址。构建测试还需要 Python 3（含 `venv` 和 `ensurepip`）、CMake、Ninja、C/C++ 编译器、tar、libseccomp 和 OpenSSH。

```sh
npm test
npm run test:perf
npm run check:package
```

性能门槛使用本地合成资产和真实配置、配方索引，分别测空缓存、复用摘要、压缩详情及兼容快照的构建和 UTF-8 JSON 序列化。不会运行模型，不覆盖完整 HTTP、前端绘制或推理耗时。`node scripts/perf.mjs --check --baseline /absolute/path/to/trusted-RC1-source` 可在相同样本上加入 RC1 对照。该命令会导入基线源码，仅使用已核对的本机 0.9.0-rc.1。检查详情无损还原、摘要字节数与延迟上限；不要用单次冷缓存或模拟权重结果宣称真实生成提速。

核心测试直接运行源码，所需 JavaScript 模块均在仓库内。可以通过 Node 测试参数缩小范围，例如 `npm test -- --test-name-pattern=inventory`。`npm run test:portable` 使用 Node.js 和环回连接验证空工作区、IPv4 单栈情况下的启动及兼容端点流式生成。测试也使用合成权重和 Node.js 测试引擎，验证本机子进程启动、流式响应、认证和停止后的端口释放。对外 HTTPS 验收使用 Node.js 生成的短期环回证书，测试客户端在单次连接中信任该证书，并核对发布密钥、模型查询和监听器关闭。

在源码目录运行 `npm run --silent pack:release -- <已有输出目录>` 可离线生成 `.tgz`，并在标准输出返回包含文件名、字节数与 SHA‑256 的 JSON。打包时会统一归档中文本文件的权限。CI 使用同一版本的 Node.js 和 npm 从两份源码分别打包，核对它们的 SHA‑256。Linux、macOS 和 Windows 作业用 `npm run test:portable-package -- <包路径> <SHA-256>` 校验并离线安装选定的一份归档，再用已安装的插件文件运行上述连接和进程测试。

使用 `npm run test:host` 验证 DSH 原生模型供应商、四组件开关组合、子代理权限和试运行。验收命令会查找 Linux 的 `/opt`、macOS 的 `Applications`，以及 Windows 的用户程序目录和 `Program Files` 中的 DSH 桌面版。自定义安装可用 `DSH_TEST_ELECTRON` 指定桌面可执行文件的绝对路径，脚本会从同一安装定位运行时。单独准备的运行时可用 `DSH_TEST_RUNTIME_ROOT` 指定。验收会在需要时使用宿主的 Node 模式。

`npm run test:install` 还在独立的临时 profile 用桌面宿主的插件管理器和热重载服务验证整包、四个组件的关闭和恢复，检查客户端、路由、Skill、工具和中英文详情。它不点击浏览器。主程序语言文件应位于包根 `locale/`，供详情读取器和模块导出共用；其他组件使用各自的子路径。`docs/screenshots/` 仅用于源码中的 README；只能加入逐张脱敏、核对过的实拍。`pack:release` 将安装包内的截图表格替换为 GitHub 链接，保留本地详情图。

部署配方用 `lib/builtin-recipes.json` 和 `lib/recipe-schema.js` 维护。社区投稿在独立目录仓库中按 `recipes/<owner>/<slug>.json` 提交单条数据，不要提交生成索引或代码。协议修改后请在目录仓库运行 `node scripts/check-plugin.mjs /path/to/dsh-localinfer`，确保校验器一致。不要给新来源增加执行权限；预览、一次性确认、版本锁定和实际启动检查分别由插件承担。

上游项目 v3 独立于可部署的 v2。联合打包时核对市场 `index-v3.json` 对应的 `lib/curated-builtin.json` 和两份 `lib/curated-schema.js` 逐字节一致，后续市场可单独更新。不要从观测报告创建作者标识或可执行参数。适配器只允许跳转已有部署详情，不能把服务器给出的别名解释为模块、命令或控制器。

构建和双机调参模板维护在 `recipes/catalog.json`，只允许 `lib/recipes.js` 接受的声明字段。源码构建引用核心已有的后端与校验值；双机模板应固定公开版本和修订并只提供允许的参数值。不得加入本机路径、节点地址、凭据、环境变量或命令。新增模板时请同步更新来源、翻译、正反例及安装烟测。

发布源码使用 `npm run export:source -- <新目录>`，不要压缩开发目录。安装包与源码只收录明确列出的 JSON 资源；新增公开资源时同时检查 `package.json` 的 `files` 和 `scripts/release.mjs`。个人预设、运行记录和节点配置不属于模板。测试只用合成数据，实拍需遮盖用户名、设备、模型清单、配置值和资源读数，去除图片元数据。

使用 `npm run test:install` 验证发行包。命令通过本地 DSH 桌面 CLI 离线安装到临时 profile，默认使用环回地址上的 OpenAI 兼容服务夹具。测试检查服务发现、模型登记、流式生成和连接关闭，也验证关闭连接后上游仍可用。默认的服务夹具验收还会通过 DSH 管理接口启动 HTTPS，切换已发布的模型，用原地址和密钥调用第二个模型，再确认监听端口关闭。该路径只需要 DSH 和 Node.js。可用 `npm run test:install -- <包的绝对路径> <SHA-256>` 验证已有归档，测试回执会记录归档 SHA‑256。使用 `DSH_TEST_ELECTRON` 和 `DSH_TEST_RUNTIME_ROOT` 可指定桌面安装位置。

要验证已有的 llama.cpp 和 GGUF，可使用下面的绝对路径。测试使用导入界面的「CPU 起步」配置，并检查生成的启动参数。运行时支持设置上下文时，会采用模型原生上限与 4096 token 中较小的值。需要动态库目录时，设置 `LOCALINFER_SMOKE_LD_LIBRARY_PATH`。

```sh
LOCALINFER_SMOKE_ENGINE=/absolute/path/to/llama-server \
LOCALINFER_SMOKE_MODEL=/absolute/path/to/model.gguf \
npm run test:install
```

要验证从官方归档安装引擎的流程，可将引擎归档放在一个目录中并设置 `LOCALINFER_SMOKE_ARCHIVE_DIR`。验收会在临时 DSH profile 通过管理接口校验归档、安装并登记运行时，再导入 GGUF 发起 CPU 流式推理。回执同时记录插件包与引擎归档的 SHA‑256。将示例中的路径换成实际路径，将 `PLUGIN_SHA256` 换成插件打包命令输出的哈希。

```sh
LOCALINFER_SMOKE_ARCHIVE_DIR=/absolute/path/to/engine-archives \
LOCALINFER_SMOKE_MODEL=/absolute/path/to/model.gguf \
npm run test:install -- /absolute/path/to/dsh-localinfer-0.9.0-rc.3.tgz PLUGIN_SHA256
```

原生 GGUF 验收还会发布当前模型，使用独立的 HTTPS 密钥请求流式补全，并核对发布停止后引擎仍在运行。发布默认使用环回地址和系统分配的端口。要验证本机网卡绑定，可在隔离网络中将 `LOCALINFER_SMOKE_PUBLISH_HOST` 设为已分配给测试网卡的 IPv6 或 IPv4 地址。测试会为该地址生成短期证书，客户端仅在本次连接中信任它。

外部部署控制器的回归通过 `npm run test:deployment` 运行。将 `LOCALINFER_DEPLOYMENT_ROOT` 指向包含 `mia_serving_control.py` 的控制器目录。

提交变更前，验证一份清洁的源码副本。以下命令会创建新的导出目录。

```sh
export_parent=$(mktemp -d)
npm run export:source -- "$export_parent/localinfer"
cd "$export_parent/localinfer"
npm test
npm run test:perf
npm run check:package
```

每次推送或发起 PR，GitHub Actions 都会在 Linux 的干净源码导出中运行核心测试、发行包检查和配方性能检查。若 `Check recipe performance budgets` 失败，请用 `npm run test:perf` 复现，查看对应场景的摘要和详情字节数、冷读及热读耗时。超出预算会阻止本次 CI 继续打包。源码导出收录运行库、贡献文档、已审核的 README 截图、测试夹具与 CI 配置，不包含原始截图、浏览器配置或机器验收产物。

维护参数表时，可用所选运行时的 `--help` 核对参数名和能力，再用 LocalInfer 自己的简短说明描述配置用途。高级选项可以只保留参数名和分组。 [参数来源](PROVENANCE.md)
