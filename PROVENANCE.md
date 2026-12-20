# 源码来源

LocalInfer 的安装包包含 DSH 插件代码、Web 客户端和命令行参数表。DSH 提供宿主依赖。引擎通过相应的上游项目、发行包或用户指定的本机构建取得。模型文件由用户按各自的模型许可准备。

## 内置配方

`lib/builtin-recipes.json` 为 LocalInfer 的 v2 部署目录。通用 GGUF、Basalt 模板为本项目编写的示例参数，不是性能承诺。Qwen 示例的文件名、仓库修订和 SHA-256 来自 [Qwen2.5 0.5B Instruct GGUF 的公开清单](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/tree/9217f5db79a29953eb74d5343926648285ec7e67)，仅核验公开元数据。模型下载及使用遵循上游模型许可。市场目录不包含模型、运行时或启动脚本。独立投稿目录与插件共用本项目的 `lib/recipe-schema.js`，不依赖第三方市场服务。

`recipes/catalog.json` 是 LocalInfer 自有的声明式模板。源码构建引用 `lib/build-profiles.js` 中已有的项目及源码修订。Mia 双机调参模板匹配 [DeepSeek V4.1 Flash 1214 v1.5.1](https://github.com/MiaAI-Lab/DeepSeek-V4.1-Flash-1214-2x-DGX-Sparks/tree/0e04751f7cb69b62b1b5397820b3b281bea642be) 和 [EXL3 权重修订](https://huggingface.co/Mia-AiLab/DeepSeek-V4.1-Flash-1214-EXL3-v3-2.9bpw/tree/d6b31baf100cc5952ca854a1111f7bbf0bf7545f)。本包只记录公开修订信息和调参值，不分发第三方补丁、启动器、编译器、镜像或权重。

## v3 上游索引 / Upstream directory

`lib/curated-builtin.json` 是收录时的公开事实快照，`lib/curated-schema.js` 与市场校验器一致。项目原作者为 [MiaAI-Lab](https://github.com/MiaAI-Lab) 与 [JRB AI](https://github.com/jrb-ai)。LocalInfer 整理仓库名称、版本、提交号、硬件、许可和引用，不转载上游代码、说明正文、补丁、图标、镜像或权重。界面从固定仓库及提交号生成 LICENSE 和可选 NOTICE 链接。上游项目、衍生引擎、权重和依赖的许可分别适用；本项目的 MIT 不替代其条款。收录不代表原作者投稿、认领、推荐或实测。

LocalInfer compiled the public metadata and links, not the upstream projects. Follow the pinned license and notice links, and check each engine, model and dependency separately. No upstream code, assets, containers or weights are redistributed here. Listings do not imply endorsement or tested performance.

## 随包参数表

随包参数表记录历史 CLI 的参数名及 LocalInfer 用于界面和输入验证的类型、分组、枚举和数值范围。常用参数的中文说明由 LocalInfer 维护。高级项可按参数名或分组查找，具体用法以所选运行时的 `--help` 为准。

| 参数表 | 参数名来源 | 条目数 | 历史帮助捕获 SHA-256 |
| --- | --- | ---: | --- |
| [Ninfer](lib/schema.json) | Linux ARM64 `ninfer-serve`，构建标识 `snapshot-c0b6e32-gb10-cuda13.0` | 161 | `fb61a105a173d1c906b3efe23c3268e87f1339fbe5b30ea098ab8641a3fb0615` |
| [llama.cpp](lib/llama-schema.json) | LM Studio ARM64 CUDA 13 后端 2.64.0，`llama-server` 自报 `0.7.0-dev`、提交 `36e36e6` | 335 | `75c21546e3d0eed1329ea7b51d5ce9ce4a2e27bfc738577bd84cec8db8a4ce33` |

历史帮助捕获用于追溯参数名，原帮助文本已从随包参数表移除。

## 上游出处与授权

- Ninfer 来自 Neroued 项目。参数表采用包含 KVMem 集成的移植构建，Ninfer 源码快照包含 Apache License 2.0。该构建的记录引用了 `ninfer-all` 的基础提交 `8319e8f512477d0cfdef89e16c17c1ba9f9bc7b3`。 [Ninfer 上游](https://github.com/Neroued/ninfer) · [ninfer-all 基础提交](https://github.com/iamwavecut/ninfer-all/tree/8319e8f512477d0cfdef89e16c17c1ba9f9bc7b3)
- llama.cpp 基础上游采用 MIT 许可，版权归 ggml 作者。LM Studio 的发行记录将后端 2.64.0 对应到 llama.cpp `b11840`。该发行构建相对上游的改动所适用的条款仍待核实。 [llama.cpp b11840](https://github.com/ggml-org/llama.cpp/tree/b11840) · [LM Studio](https://lmstudio.ai/)

LocalInfer 插件自身的源码采用 MIT 许可证。引擎、模型和上游材料各自适用其发行条款。[MIT 许可证](LICENSE)
