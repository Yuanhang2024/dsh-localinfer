import { backendFor, managedArgument } from './backends.js'

// Display metadata only. Never copy help prose, examples, defaults, paths or
// arbitrary choices into the catalog. Never use an inferred type for validation.
const cache = new WeakMap()
const excluded = new Set((
  'constructor prototype help usage version completion-bash cache-list list-devices list-flags open serve name ' +
  'default-reasoning-effort no-update-check trust-remote-code allow-switch metrics-open dashboard ui-agent no-offline ' +
  'graph-only gpu-only-full gpu-plan gpu-stages force-zero-doorbell ple-delay-us exp debug totals-reset ' +
  'tokens max-new stop-eos eos-ids vision-external shared-expert-arena draft-log expert-profile expert-profile-save ' +
  'ngram-hot-profile loop-adapter control-vector control-vector-scaled control-vector-layer-range lora lora-scaled ' +
  'request-log-jsonl request-log-max-mib request-log-keep'
).split(' '))

function tuningKey(key) {
  if (typeof key !== 'string' || key.length > 96 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(key)) return false
  if (managedArgument('--' + key) || excluded.has(key)) return false
  if (/^(?:sk-|hf-|bind|listen|server-|list-|print-|show-|dump-|trace-|ppl-|bench|completion-|allow-)/.test(key)) return false
  if (/(?:^|-)(?:auth\w*|unauthenticated|password|passwd|secret|credentials?|keys?|bearer|cookie|headers?|admin|api|apikey|cert|tls|ssl|cors|proxy|ports?|socket|address|urls?|uri|origin|https?|rpc|mcp|tools?|web|remote|online|download|upload|repo)(?:-|$)/.test(key)) return false
  if (/(?:^|-)(?:config|script|exec|execute|command|plugins?|module|shell|eval|binary|path|files?|directory|reset|delete|output)(?:-|$)/.test(key)) return false
  if (key.endsWith('-host') || key.endsWith('-dir') && key !== 'cvec-dir' || key.endsWith('-out') && key !== 'cost-out') return false
  return !/(?:^|-)token(?:-|$)/.test(key) || key === 'turn-token' || key === 'tail-role-token'
}

const flexible = { type: 'string', flexible: true }
const toggle = { type: 'boolean' }
const decimal = { type: 'number', step: 0.01 }
const integer = { type: 'number', step: 1 }
const sampling = /^(?:temperature|top-[ap]|min-p|tfs|typical|(?:frequency|presence|repetition)-penalty|xtc-.+|dynatemp-.+|smoothing-.+)$/

function hint(key, tail) {
  // A bare declaration or a description separated by a column gap. Optional
  // arguments (e.g. --relaxed-drafting [P]) must still allow both forms.
  if (!tail || /^,\s*--no-/.test(tail)) return toggle
  const meta = tail.match(/^(?:\s+|=)(\S+)/)?.[1]
  if (!meta || meta.startsWith('[')) return flexible
  if (/^(?:FILE|DIR|PATH|URL|TOKEN|KEY|SECRET)(?:$|:)/i.test(meta.replace(/^<|>$/g, ''))) return null
  if (/^(?:on\|off|\{on,off\})$/.test(meta)) return { type: 'string', choices: ['on', 'off'] }
  if (/^(?:F|FLOAT|DOUBLE|USD|SECONDS|<float>|<double>)$/.test(meta) || meta === 'N' && sampling.test(key)) return decimal
  if (/^(?:INT|INTEGER|COUNT|MIB|<int>|<integer>|<count>)$/.test(meta)) return integer
  if (meta === 'N') return { type: 'number' }
  if (/^(?: {2,}|\t)\S/.test(tail)) return toggle
  if (/^(?:[A-Z][A-Z0-9_]*|<\w+>|\{[^}]+\}|[a-z]+(?:\|[a-z]+)+)$/.test(meta)) return { type: 'string' }
  return flexible
}

function helpHints(text, keys) {
  const hints = new Map()
  // Inspect only declaration heads. Prose mentioning another flag never
  // supplies its type. Basalt's server declarations precede its engine's.
  for (const line of text.split('\n')) {
    const declaration = line.trim().match(/^(?:-[a-zA-Z0-9]+,?\s+)?--([a-z][a-z0-9-]*)(?=[\s,=]|$)(.*)$/)
    if (!declaration) continue
    const [, key, tail] = declaration
    if (keys.has(key) && !hints.has(key)) hints.set(key, hint(key, tail))
  }
  for (const [, key, tail] of text.matchAll(/\[--([a-z][a-z0-9-]*)([ =][^\[\]\r\n]{1,96})?\]/g)) {
    if (keys.has(key) && !hints.has(key)) hints.set(key, hint(key, tail))
  }
  return hints
}

// Validated records are replaced on every store update. File validation can
// independently revoke a record, so check the current status before the cache.
export function runtimeParameterExtras(record, status = record.status) {
  if (status !== 'ready' || record.cliValidated !== true || !record.flags?.length) return []
  if (cache.has(record)) return cache.get(record)
  const backend = backendFor(record.backendId)
  if (backend.endpointOnly || backend.localOnly) return [] // TensorFold has a strict serve allowlist.
  const keys = new Set(record.flags.filter(tuningKey))
  for (const { key } of backend.parameters) keys.delete(key)
  const hints = keys.size ? helpHints(record.helpText ?? '', keys) : new Map()
  const rows = []
  for (const key of keys) {
    const type = hints.get(key)
    if (type === null) continue
    const paired = key.startsWith('no-') && hints.get(key.slice(3)) === toggle
    rows.push({ key, label: '--' + key, group: '运行时扩展', ...(type ?? (paired ? toggle : flexible)) })
  }
  cache.set(record, rows)
  return rows
}
