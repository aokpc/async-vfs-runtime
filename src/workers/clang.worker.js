// clang Worker。options.mode: 'tree'（YoWASP commands、移行期）|
// 'wasi'（直接実行）| 'compile'（ドライバ引数互換コンパイル）
import { compile, runClangTree, runClangWasi } from '../runtimes/clang.js'
import { onInit } from './guest.js'

onInit(async (guest) => {
  if (guest.options.mode === 'compile') {
    const { code } = await compile({
      wasmBytes: guest.wasmBytes,
      args: guest.argv,
      fsSync: guest.fsSync,
      cwd: guest.cwd,
      stdout: guest.stdout,
      stderr: guest.stderr
    })
    return code
  }
  if (guest.options.mode === 'wasi') {
    const { code } = await runClangWasi({
      wasmBytes: guest.wasmBytes,
      args: guest.argv,
      env: guest.env,
      fsSync: guest.fsSync,
      cwd: guest.cwd,
      stdin: guest.stdin,
      stdout: guest.stdout,
      stderr: guest.stderr
    })
    return code
  }
  const url = guest.options.yowaspUrl ??
    'https://cdn.jsdelivr.net/npm/@yowasp/clang/gen/bundle.js'
  const mod = await import(url)
  const { code } = await runClangTree({
    commands: mod.commands ?? mod.default?.commands,
    args: guest.argv,
    fsSync: guest.fsSync,
    cwd: guest.cwd,
    stdout: guest.stdout,
    stderr: guest.stderr
  })
  return code
})
