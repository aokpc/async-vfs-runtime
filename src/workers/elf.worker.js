// Linux ELF (blink / @specy/x86) Worker。
// モジュール取得先は options.elfModuleUrl（既定 CDN）。
import { runElf } from '../runtimes/elf.js'
import { onInit } from './guest.js'

onInit(async (guest) => {
  const url = guest.options.elfModuleUrl ??
    'https://cdn.jsdelivr.net/npm/@specy/x86/dist/index.mjs'
  const { code } = await runElf({
    loadModule: () => import(url),
    elfBytes: guest.elfBytes,
    args: guest.argv,
    env: guest.env,
    fsSync: guest.fsSync,
    cwd: guest.cwd,
    stdin: guest.stdin,
    stdout: guest.stdout,
    stderr: guest.stderr,
    spawnClient: guest.spawnClient
  })
  return code
})
