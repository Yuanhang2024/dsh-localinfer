import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const GiB = 1024 ** 3
const profiles = [
  { backendId: 'ninfer', name: 'Ninfer', officialRepository: 'https://github.com/Neroued/ninfer', repositories: ['https://github.com/Neroued/ninfer', 'https://github.com/iamwavecut/ninfer-all'], provenance: 'Neroued upstream. iamwavecut/ninfer-all is a custom fork. Local patches require separate verification.', sourceStatus: 'verified', buildSystem: 'cmake', accelerators: ['cuda'], target: 'ninfer-serve', outputs: ['bin/ninfer-serve', 'apps/ninfer-serve', 'ninfer-serve'], minDiskBytes: 8 * GiB, memoryPerJobBytes: 2 * GiB, documentation: ['https://github.com/Neroued/ninfer', 'https://github.com/iamwavecut/ninfer-all'], notes: ['Check the supported SM targets and CUDA version in the selected checkout.'] },
  { backendId: 'llamacpp', name: 'llama.cpp', officialRepository: 'https://github.com/ggml-org/llama.cpp', repositories: ['https://github.com/ggml-org/llama.cpp'], provenance: 'ggml-org upstream', sourceStatus: 'verified', buildSystem: 'cmake', accelerators: ['cpu', 'cuda', 'rocm', 'metal'], target: 'llama-server', outputs: ['bin/llama-server', 'tools/server/llama-server', 'examples/server/llama-server'], minDiskBytes: 2 * GiB, memoryPerJobBytes: GiB, documentation: ['https://github.com/ggml-org/llama.cpp/blob/master/docs/build.md'], notes: ['Only the server target is built. Model conversion and model downloads are separate operations.'] },
  { backendId: 'basalt', name: 'Basalt', officialRepository: 'https://github.com/jesdga95/basalt', repositories: ['https://github.com/jesdga95/basalt'], provenance: 'jesdga95 upstream', sourceStatus: 'verified', buildSystem: 'cmake', accelerators: ['cuda'], target: 'basalt', outputs: ['bin/basalt'], copySource: true, minDiskBytes: 8 * GiB, memoryPerJobBytes: 2 * GiB, documentation: ['https://github.com/jesdga95/basalt/blob/v0.7.1/docs/building.md'], notes: ['Basalt builds into bin/ inside its source tree. The managed build uses an isolated copy and Engine Setup supplies the pinned serving environment.'] },
  { backendId: 'radiance', name: 'Radiance', officialRepository: 'https://codeberg.org/StillDeadcode/radiance', repositories: ['https://codeberg.org/StillDeadcode/radiance'], provenance: 'StillDeadcode upstream on Codeberg; distinct from the deprecated vllm-radiance project.', sourceStatus: 'verified', buildSystem: 'cmake', accelerators: ['cpu', 'rocm'], target: 'radiance', buildAllTargets: true, outputs: ['bin/radiance', 'radiance'], runtimeDirectory: 'radiance_home', minDiskBytes: 4 * GiB, memoryPerJobBytes: 2 * GiB, documentation: ['https://codeberg.org/StillDeadcode/radiance', 'https://codeberg.org/StillDeadcode/radiance/raw/tag/v1.3.0/README.md'], notes: ['AMD/HIP inference engine; Linux, C++20, CMake 3.21+, Ninja and ROCm 10.1 or 7.2 are documented.', 'Builds the engine plus its kernel plugins. RADIANCE_HOME is bound to this isolated build; no NVIDIA kernel support is claimed.'] },
  { backendId: 'avalon', name: 'Avalon', officialRepository: 'https://github.com/freriadoc/Avalon', repositories: ['https://github.com/freriadoc/Avalon'], provenance: 'freriadoc upstream, specialized llama.cpp fork for Qwen3.8-Flash-Next.', sourceStatus: 'verified-repository', buildSystem: 'cmake', accelerators: ['cpu', 'cuda', 'rocm', 'metal'], target: 'llama-server', outputs: ['bin/llama-server', 'tools/server/llama-server', 'examples/server/llama-server'], minDiskBytes: 3 * GiB, memoryPerJobBytes: GiB, documentation: ['https://github.com/freriadoc/Avalon/blob/main/README.md'], notes: ['Inherited build flags must exist in the selected checkout. CUDA/Metal compilation does not establish that the specialized model path has been qualified on this hardware.'] },
  { backendId: 'sglang', name: 'SGLang', officialRepository: 'https://github.com/sgl-project/sglang', repositories: ['https://github.com/sgl-project/sglang'], provenance: 'sgl-project upstream', sourceStatus: 'verified', buildSystem: 'python', accelerators: ['cuda', 'rocm'], sourceSubdirectory: 'python', distribution: 'sglang', module: 'sglang.launch_server', minDiskBytes: 12 * GiB, memoryPerJobBytes: 2 * GiB, documentation: ['https://docs.sglang.ai/get_started/install.html'], notes: ['Creates a private venv. All Python/build dependencies must already exist as compatible local wheels.', 'No global pip, dependency download, model download, CUDA runtime initialization or GPU test is performed.'] },
  { backendId: 'vllm', name: 'vLLM', officialRepository: 'https://github.com/vllm-project/vllm', repositories: ['https://github.com/vllm-project/vllm'], provenance: 'vllm-project upstream', sourceStatus: 'verified', buildSystem: 'python', accelerators: ['cuda', 'rocm', 'cpu'], sourceSubdirectory: '', distribution: 'vllm', module: 'vllm.entrypoints.openai.api_server', minDiskBytes: 16 * GiB, memoryPerJobBytes: 3 * GiB, documentation: ['https://docs.vllm.ai/en/latest/getting_started/installation/gpu/'], notes: ['Full local source build in a private venv; matching torch/toolchain/kernel dependencies must be supplied as local wheels and vendored source.', 'Builds that try to fetch missing kernel repositories fail with an explicit offline error.'] },
]

export function listBuildProfiles() { return structuredClone(profiles) }
export function getBuildProfile(id) { return structuredClone(profiles.find(profile => profile.backendId === id) ?? null) }

// Engine setup and the optional recipe drafts must agree on the exact archive.
const sourcePins = {
  llamacpp: {
    repository: 'https://github.com/ggml-org/llama.cpp', gitCommit: '1579b02545274244eb159d204218d8dfab37baf0',
    sha256: '4dbb399c78926173db017bf6305c2293193d6701def327ecb886790ec8016862', version: 'v1.1.1',
  },
  basalt: {
    repository: 'https://github.com/jesdga95/basalt', gitCommit: '7f065b409ba365db6a44ad12d9b7e2fac203439d',
    sha256: '8ee595a207388eef956f885eb24632a03baab44b50b25508401dc3c85ae60ae5', version: 'v0.7.1',
  },
}
export function getSourcePin(id) { return Object.hasOwn(sourcePins, id) ? { ...sourcePins[id] } : null }

export function cudaBuildDevice(profile, hardware) {
  return hardware.gpus?.find(gpu => gpu.vendor === 'nvidia' && /^\d+\.\d+$/.test(gpu.computeCapability) &&
    (profile.backendId !== 'basalt' || ['12.0', '12.1'].includes(gpu.computeCapability)))
}

export function rocmBuildTarget(hardware) {
  return hardware.rocm?.gpuTargets?.find(target => /^gfx[0-9a-f]+$/.test(target) && target !== 'gfx000') ?? null
}

/** Select a source recipe. A GPU-only profile still reports its missing prerequisites. */
export function selectBuildAccelerator(profile, hardware) {
  const { accelerators } = profile
  const os = hardware.os?.platform ?? hardware.platform ?? process.platform
  if (os === 'darwin' && accelerators.includes('metal') && hardware.metal?.available === true) return 'metal'
  if (os === 'linux') {
    if (accelerators.includes('cuda') && cudaBuildDevice(profile, hardware) && hardware.cuda?.toolkitVersion) return 'cuda'
    if (accelerators.includes('rocm') && rocmBuildTarget(hardware) && hardware.rocm?.compilerVersion) return 'rocm'
  }
  if (accelerators.includes('cpu')) return 'cpu'
  if (accelerators.includes('rocm') && (rocmBuildTarget(hardware) || hardware.gpus?.some(gpu => gpu.vendor === 'amd'))) return 'rocm'
  return accelerators[0]
}

async function exists(path) { try { await access(path); return true } catch { return false } }
async function text(path) { try { const value = await readFile(path, 'utf8'); return value.length < 2 * 1024 * 1024 ? value : '' } catch { return '' } }

/** Derive switches only from features present in this local source checkout. */
export async function inspectBuildSource(profile, sourcePath, { accelerator, architecture, gpuTarget, dependencyDirectory } = {}) {
  const blockers = [], warnings = [], flags = [], requiredFiles = [], dependencies = []
  const rootCmake = await text(join(sourcePath, 'CMakeLists.txt'))
  const ggmlCmake = await text(join(sourcePath, 'ggml', 'CMakeLists.txt'))
  const llamaCmake = await text(join(sourcePath, 'cmake', 'common.cmake'))
  const ggmlSourceCmake = await text(join(sourcePath, 'ggml', 'src', 'CMakeLists.txt'))
  const sourceText = rootCmake + '\n' + ggmlCmake + '\n' + llamaCmake + '\n' + ggmlSourceCmake
  if (profile.buildSystem === 'cmake') {
    requiredFiles.push('CMakeLists.txt')
    if (!rootCmake) blockers.push('Selected source does not contain a readable CMakeLists.txt.')
    const floor = rootCmake.match(/cmake_minimum_required\s*\(\s*VERSION\s+([\d.]+)/i)?.[1] ?? null
    if (profile.backendId === 'ninfer') {
      if (!/ninfer/i.test(rootCmake)) blockers.push('Selected CMake source does not identify Ninfer.')
      if (architecture === '121a' && !/121a/.test(rootCmake)) blockers.push('This source does not declare GB10 121a support. Select a compatible port or import a verified runtime.')
      if (architecture) flags.push(`-DCMAKE_CUDA_ARCHITECTURES=${architecture}`)
      if (/NINFER_BUILD_APPS/.test(sourceText)) flags.push('-DNINFER_BUILD_APPS=ON')
      if (/NINFER_BUILD_BENCHMARKS/.test(sourceText)) flags.push('-DNINFER_BUILD_BENCHMARKS=OFF')
      if (/NINFER_SM120_NATIVE/.test(sourceText) && architecture === '121a') flags.push('-DNINFER_SM120_NATIVE=OFF')
      if (/NINFER_NVCC_SPLIT_COMPILE/.test(sourceText)) flags.push('-DNINFER_NVCC_SPLIT_COMPILE=1')
      const depSource = await text(join(sourcePath, 'cmake', 'Dependencies.cmake'))
      if (/libavformat/.test(depSource)) dependencies.push({ id: 'ffmpeg-dev', kind: 'pkg-config', packages: ['libavformat>=60', 'libavcodec>=60', 'libavutil>=58', 'libswscale>=7'], reason: 'Selected Ninfer source requires FFmpeg development headers/libraries.' })
      if (/libcurl/.test(depSource)) dependencies.push({ id: 'libcurl-dev', kind: 'pkg-config', packages: ['libcurl>=7.85'], reason: 'Selected Ninfer source requires libcurl development headers/libraries.' })
      for (const file of ['third_party/llama-jinja/CMakeLists.txt', 'third_party/xgrammar/CMakeLists.txt']) if (depSource.includes(file.split('/').slice(0, 2).join('/'))) requiredFiles.push(file)
      if (/NINFER_KVMEM_SOURCE_DIR/.test(rootCmake)) {
        const header = join('include', 'kvmem', 'memory_contract.hpp')
        const supplied = dependencyDirectory && await exists(join(dependencyDirectory, header))
        const core = supplied ? dependencyDirectory : join(sourcePath, '..', '..', 'kvmem')
        if (supplied) flags.push(`-DNINFER_KVMEM_SOURCE_DIR=${core}`)
        dependencies.push({ id: 'kvmem-source', kind: 'file', path: join(core, header), reason: 'This Ninfer checkout requires portable KVMem source. Select the KVMem source root as the local dependency directory or use the checkout’s sibling layout.' })
      }
    } else if (profile.backendId === 'basalt') {
      if (!/project\s*\(\s*basalt\b/i.test(rootCmake)) blockers.push('Selected CMake source does not identify Basalt.')
      if (!['120', '121'].includes(architecture)) blockers.push('Basalt builds for NVIDIA Blackwell compute capability 12.0 or 12.1.')
      else flags.push(`-DCMAKE_CUDA_ARCHITECTURES=${architecture}`)
      flags.push('-DBASALT_MODELS=all', '-DPEER_ADA=OFF', '-DBASALT_BUILD_BENCH=OFF')
      requiredFiles.push('serve/server.py', 'requirements.txt', 'cmake/target_arch.cmake')
    } else if (profile.backendId === 'llamacpp' || profile.backendId === 'avalon') {
      if (!/llama/i.test(rootCmake) && !await exists(join(sourcePath, 'src', 'llama.cpp'))) blockers.push('Selected source does not identify a llama.cpp-family project.')
      if (/LLAMA_BUILD_SERVER/.test(sourceText)) flags.push('-DLLAMA_BUILD_SERVER=ON')
      if (/LLAMA_BUILD_TESTS/.test(sourceText)) flags.push('-DLLAMA_BUILD_TESTS=OFF')
      if (/LLAMA_CURL/.test(sourceText)) flags.push('-DLLAMA_CURL=OFF')
      if (/LLAMA_BUILD_APP/.test(sourceText)) flags.push('-DLLAMA_BUILD_APP=OFF')
      const switches = { cuda: 'GGML_CUDA', rocm: 'GGML_HIP', metal: 'GGML_METAL' }
      for (const [key, flag] of Object.entries(switches)) {
        if (sourceText.includes(flag)) flags.push(`-D${flag}=${accelerator === key ? 'ON' : 'OFF'}`)
        else if (accelerator === key) blockers.push(`Selected checkout does not declare ${flag}; its ${key} build recipe is unverified.`)
      }
      if (accelerator === 'cuda' && architecture) flags.push(`-DCMAKE_CUDA_ARCHITECTURES=${architecture}`)
      if (accelerator === 'rocm' && gpuTarget) flags.push(`-DAMDGPU_TARGETS=${gpuTarget}`)
    } else if (profile.backendId === 'radiance') {
      if (!/radiance|\brad\b/i.test(rootCmake)) blockers.push('Selected source does not identify Radiance.')
      if (process.platform !== 'linux') blockers.push('Official Radiance source build requires Linux.')
      if (accelerator === 'cpu' && process.arch !== 'x64') blockers.push('Radiance bundled host SIMD kernels are documented for x86 AVX2/AVX512; this CPU architecture has not been qualified.')
      if (/RAD_WITH_HIP/.test(sourceText)) flags.push(`-DRAD_WITH_HIP=${accelerator === 'rocm' ? 'ON' : 'OFF'}`)
      else blockers.push('Selected Radiance source does not declare the documented RAD_WITH_HIP build switch.')
      if (/RAD_BUILD_TESTS/.test(sourceText)) flags.push('-DRAD_BUILD_TESTS=OFF')
      if (accelerator === 'rocm' && !gpuTarget) blockers.push('No AMD GPU ISA was detected. Select a host with a reported amdgpu-arch target; no kernel architecture is guessed.')
      if (gpuTarget && /RAD_GPU_TARGETS/.test(sourceText)) flags.push(`-DRAD_GPU_TARGETS=${gpuTarget}`)
      warnings.push('Radiance source layout/CLI vary by release. A build artifact is not an inference or OpenAI protocol qualification.')
    }
    for (const file of requiredFiles) if (!await exists(join(sourcePath, file))) blockers.push(`Missing required local source file: ${file}; populate the pinned dependency locally, without implicit submodule downloads.`)
    return { blockers, warnings, flags, requiredFiles, dependencies, cmakeMinimumVersion: floor, sourceSubdirectory: '' }
  }
  const packageRoot = join(sourcePath, profile.sourceSubdirectory)
  const pyproject = await text(join(packageRoot, 'pyproject.toml')), setup = await text(join(packageRoot, 'setup.py'))
  if (!pyproject && !setup) blockers.push(`Selected source is missing ${profile.sourceSubdirectory ? profile.sourceSubdirectory + '/' : ''}pyproject.toml or setup.py.`)
  const moduleFile = profile.module.replaceAll('.', '/') + '.py'
  if (!await exists(join(packageRoot, moduleFile))) blockers.push(`Missing official entrypoint source: ${moduleFile}`)
  if (profile.backendId === 'vllm' && accelerator === 'cpu') warnings.push('vLLM CPU source builds require an officially supported CPU ISA/toolchain; hardware enumeration alone does not prove support.')
  const buildRequires = pyproject.match(/\[build-system\][\s\S]*?requires\s*=\s*\[([\s\S]*?)\]/)?.[1]
  const buildRequirements = buildRequires !== undefined ? [...buildRequires.matchAll(/["']([^"']+)["']/g)].map(match => match[1]).filter(value => value.length < 300).slice(0, 40) : ['setuptools', 'wheel']
  const requirementFiles = []
  for (const candidate of ['requirements/build.txt', 'requirements/common.txt']) if (await exists(join(packageRoot, candidate))) requirementFiles.push(candidate)
  return { blockers, warnings, flags, requiredFiles: [moduleFile], dependencies, sourceSubdirectory: profile.sourceSubdirectory, buildRequirements, requirementFiles, pyproject: Boolean(pyproject) }
}
