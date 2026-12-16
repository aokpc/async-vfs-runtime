// exec / posix_spawn 委譲のテスト。
// 実 WASI（ホスト clang + src/guest/spawn.c スタブ）と実 ELF
// （gcc -static + forks/blink dist）から、ProcessManager 経由で
// 子プロセス（Node / WASI / ELF）を起動し、pipe・終了コード・
// stdin・kill・ENOENT を実測する。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync
} from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { ProcessManager } from '../src/process/manager.js'
import { detectExecutable } from '../src/process/spawn.js'
import { AsyncVFS } from '../src/vfs/core.js'
import { MemoryBackend } from '../src/vfs/backend-memory.js'
import { VfsDaemon } from '../src/vfs/daemon.js'
import { AsyncFsClient } from '../src/vfs/clients.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const sysroot = join(root, 'forks/clang/probe/sysroot')
const blinkDist = join(root, 'forks/blink/blink-js/dist/index.mjs')
const scratch = join(root, '.scratch/spawn')
mkdirSync(join(scratch, 'tmp'), { recursive: true })

const CHILD_JS = `
const fs = require('fs')
let data = ''
try { data = fs.readFileSync(0, 'utf8') } catch {}
console.log('child:' + process.argv.slice(2).join(',') + ':' + data.trim() +
  ':' + (process.env.MARKER ?? '-'))
process.exit(7)
`
const SLEEPER_JS = `
console.log('sleeper ready')
setInterval(() => {}, 1000)
`

const WASI_PARENT = String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <fcntl.h>
#include "spawn.h"
#include "sys/wait.h"

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "exec") == 0) {
    execl("/home/user/child.js", "child.js", "execed", (char *)NULL);
    printf("exec failed errno=%d\n", errno);
    return 99;
  }
  printf("parent pid=%d available=%d\n", getpid(), avfs_spawn_available());
  fflush(stdout);

  /* posix_spawn + stdin/stdout pipe */
  int inpipe[2], outpipe[2];
  if (pipe(inpipe) < 0 || pipe(outpipe) < 0) { printf("pipe fail\n"); return 1; }
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, inpipe[0], 0);
  posix_spawn_file_actions_addclose(&actions, inpipe[1]);
  posix_spawn_file_actions_adddup2(&actions, outpipe[1], 1);
  posix_spawn_file_actions_addclose(&actions, outpipe[0]);
  char *child_argv[] = {"child.js", "hello", NULL};
  pid_t pid = -1;
  int e = posix_spawn(&pid, "/home/user/child.js", &actions, NULL,
                      child_argv, NULL);
  posix_spawn_file_actions_destroy(&actions);
  if (e != 0) { printf("spawn fail e=%d\n", e); return 1; }
  printf("spawned pid=%d\n", pid);
  close(inpipe[0]);
  close(outpipe[1]);
  write(inpipe[1], "ping\n", 5);
  close(inpipe[1]);
  char buf[256];
  ssize_t n;
  while ((n = read(outpipe[0], buf, sizeof(buf) - 1)) > 0) {
    buf[n] = 0;
    printf("pipe-out:%s", buf);
    fflush(stdout);
  }
  close(outpipe[0]);
  int status = 0;
  pid_t waited = waitpid(pid, &status, 0);
  printf("waited=%d exit=%d\n", waited, WEXITSTATUS(status));

  /* popen: WASI 子 */
  FILE *f = popen("/home/user/child.wasm arg1", "r");
  if (!f) { printf("popen fail errno=%d\n", errno); return 1; }
  char line[256];
  if (fgets(line, sizeof(line), f)) printf("popen-out:%s", line);
  int pstatus = pclose(f);
  printf("pclose exit=%d\n", WEXITSTATUS(pstatus));

  /* system: Node 子 */
  int sstatus = system("/home/user/child.js sysarg");
  printf("system exit=%d\n", WEXITSTATUS(sstatus));

  /* PATH 検索 + env + file stdio */
  posix_spawn_file_actions_t factions;
  posix_spawn_file_actions_init(&factions);
  posix_spawn_file_actions_addopen(&factions, 0, "/home/user/in.txt",
                                   O_RDONLY, 0);
  posix_spawn_file_actions_addopen(&factions, 1, "/home/user/out.txt",
                                   O_CREAT | O_WRONLY | O_TRUNC, 0644);
  char *file_argv[] = {"child.js", "filearg", NULL};
  char *file_env[] = {"PATH=/home/user", "MARKER=xyz", NULL};
  pid_t file_pid = -1;
  e = posix_spawnp(&file_pid, "child.js", &factions, NULL,
                   file_argv, file_env);
  posix_spawn_file_actions_destroy(&factions);
  if (e != 0) { printf("file spawn fail e=%d\n", e); return 1; }
  waited = waitpid(file_pid, &status, 0);
  printf("file waited=%d exit=%d\n", waited, WEXITSTATUS(status));

  /* 存在しないコマンド */
  char *nope_argv[] = {"nope", NULL};
  pid_t nope_pid = -1;
  int ne = posix_spawn(&nope_pid, "/home/user/nope", NULL, NULL,
                       nope_argv, NULL);
  printf("enoent=%d expected=%d\n", ne, ENOENT);

  /* kill + wait */
  char *sleeper_argv[] = {"sleeper.js", NULL};
  pid_t sleeper = -1;
  e = posix_spawn(&sleeper, "/home/user/sleeper.js", NULL, NULL,
                  sleeper_argv, NULL);
  if (e != 0) { printf("sleeper spawn fail e=%d\n", e); return 1; }
  int wstatus = 0;
  pid_t early = waitpid(sleeper, &wstatus, WNOHANG);
  printf("wnohang=%d\n", early);
  kill(sleeper, 9);
  waited = waitpid(sleeper, &wstatus, 0);
  printf("killed waited=%d signaled=%d signal=%d\n", waited,
         WIFSIGNALED(wstatus), WTERMSIG(wstatus));

  /* ECHILD */
  errno = 0;
  pid_t none = waitpid(-1, &status, 0);
  printf("echild=%d expected=%d\n", none < 0 ? errno : 0, ECHILD);
  printf("done\n");
  return 0;
}
`

const WASI_CHILD = String.raw`
#include <stdio.h>
int main(int argc, char **argv) {
  printf("wasm-child %s\n", argc > 1 ? argv[1] : "-");
  fflush(stdout);
  return 3;
}
`

const ELF_PARENT = String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <spawn.h>
#include <sys/wait.h>

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "exec") == 0) {
    execl("/home/user/child.elf", "child.elf", "execed", (char *)NULL);
    printf("exec failed errno=%d\n", errno);
    return 99;
  }
  printf("elf parent pid=%d\n", getpid());
  fflush(stdout);
  int outpipe[2];
  if (pipe(outpipe) < 0) { printf("pipe fail errno=%d\n", errno); return 1; }
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, outpipe[1], 1);
  posix_spawn_file_actions_addclose(&actions, outpipe[0]);
  char *child_argv[] = {"child.elf", "hello", NULL};
  pid_t pid = -1;
  int e = posix_spawn(&pid, "/home/user/child.elf", &actions, NULL,
                      child_argv, NULL);
  posix_spawn_file_actions_destroy(&actions);
  if (e != 0) { printf("spawn fail e=%d\n", e); return 1; }
  printf("spawned pid=%d\n", pid);
  fflush(stdout);
  close(outpipe[1]);
  char buf[256];
  ssize_t n;
  while ((n = read(outpipe[0], buf, sizeof(buf) - 1)) > 0) {
    buf[n] = 0;
    printf("pipe-out:%s", buf);
    fflush(stdout);
  }
  close(outpipe[0]);
  int status = 0;
  pid_t waited = waitpid(pid, &status, 0);
  printf("waited=%d exit=%d\n", waited, WEXITSTATUS(status));

  char *nope_argv[] = {"nope", NULL};
  pid_t nope_pid = -1;
  int ne = posix_spawn(&nope_pid, "/home/user/nope", NULL, NULL,
                       nope_argv, NULL);
  printf("enoent=%d expected=%d\n", ne, ENOENT);
  printf("done\n");
  return 0;
}
`

const ELF_CHILD = String.raw`
#include <stdio.h>
int main(int argc, char **argv) {
  printf("elf-child %s\n", argc > 1 ? argv[1] : "-");
  fflush(stdout);
  return 5;
}
`

function compileWasi(source, { withSpawnStub = false } = {}) {
  const dir = mkdtempSync(join(scratch, 'tmp/wasi-'))
  const src = join(dir, 'main.c')
  const out = join(dir, 'main.wasm')
  writeFileSync(src, source)
  execFileSync('clang', [
    '--target=wasm32-unknown-wasip1',
    `--sysroot=${sysroot}`,
    '-resource-dir', sysroot,
    `-I${join(sysroot, 'include/wasm32-wasip1')}`,
    `-I${join(sysroot, 'include')}`,
    `-I${join(root, 'src/guest')}`,
    `-L${join(sysroot, 'lib/wasm32-wasip1')}`,
    '-o', out, src,
    ...(withSpawnStub ? [join(root, 'src/guest/spawn.c')] : [])
  ], { stdio: 'pipe', env: { ...process.env, TMPDIR: join(scratch, 'tmp') } })
  return readFileSync(out)
}

function compileElf(source) {
  const dir = mkdtempSync(join(scratch, 'tmp/elf-'))
  const src = join(dir, 'main.c')
  const out = join(dir, 'main.elf')
  writeFileSync(src, source)
  execFileSync('gcc', ['-static', '-O1', '-o', out, src],
    { stdio: 'pipe', env: { ...process.env, TMPDIR: join(scratch, 'tmp') } })
  return readFileSync(out)
}

async function makeManager() {
  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const rootSession = vfs.createSession()
  for (const dir of ['/home', '/home/user', '/tmp', '/mnt']) {
    await vfs.mkdir(rootSession, dir)
  }
  const daemon = new VfsDaemon(vfs)
  const detach = new Map()
  const daemonPort = {
    postMessage(msg) {
      if (msg.type === 'attach') {
        const detachers = []
        if (msg.sab != null) detachers.push(daemon.attachSyncChannel(msg.sab))
        if (msg.port != null) detachers.push(daemon.attachPort(msg.port))
        if (msg.sab != null) detach.set(msg.sab, detachers)
      } else if (msg.type === 'detach') {
        for (const fn of detach.get(msg.sab) ?? []) fn()
        detach.delete(msg.sab)
      }
    }
  }
  const channel = new MessageChannel()
  daemonPort.postMessage({ type: 'attach', port: channel.port2 })
  const fs = new AsyncFsClient(channel.port1, '/')
  channel.port1.unref?.()
  channel.port2.unref?.()
  const manager = new ProcessManager({
    daemonPort,
    fsAsync: fs,
    workerUrls: {
      node: 'node.worker.js', wasi: 'wasi.worker.js', elf: 'elf.worker.js'
    },
    warmPool: {},
    workerFactory: (url) => {
      const worker = new Worker(`
        import { parentPort } from 'node:worker_threads'
        globalThis.self = {
          addEventListener: (type, fn) =>
            parentPort.on('message', (data) => fn({ data })),
          postMessage: (msg) => parentPort.postMessage(msg)
        }
        await import('file://${join(root, 'src/workers', url)}')
      `, { eval: true, type: 'module' })
      return {
        addEventListener: (type, fn) => {
          if (type === 'message') worker.on('message', (data) => fn({ data }))
          else if (type === 'error') worker.on('error', fn)
        },
        removeEventListener: () => {},
        postMessage: (msg, transfer) => worker.postMessage(msg, transfer),
        terminate: () => worker.terminate()
      }
    }
  })
  return { manager, fs }
}

test('detectExecutable: ELF/wasm/js/py/shebang/不明', () => {
  assert.equal(detectExecutable(
    new Uint8Array([0x7f, 0x45, 0x4c, 0x46]), '/bin/x').runtime, 'elf')
  assert.equal(detectExecutable(
    new Uint8Array([0x00, 0x61, 0x73, 0x6d]), '/bin/x').runtime, 'wasi')
  assert.equal(detectExecutable(
    new TextEncoder().encode('console.log(1)'), '/x.js').runtime, 'node')
  assert.equal(detectExecutable(
    new TextEncoder().encode('print(1)'), '/x.py').runtime, 'python')
  assert.equal(detectExecutable(
    new TextEncoder().encode('#!/usr/bin/env node\n'), '/x').runtime, 'node')
  assert.equal(detectExecutable(
    new TextEncoder().encode('#!/bin/sh\n'), '/x'), null)
  assert.equal(detectExecutable(
    new TextEncoder().encode('hello'), '/x'), null)
})

test('C/WASI: posix_spawn/popen/system/kill/ENOENT を委譲実行',
  { skip: !existsSync(sysroot) && 'sysroot が無い', timeout: 120000 },
  async () => {
    const { manager, fs } = await makeManager()
    await fs.writeFile('/home/user/child.js', new TextEncoder().encode(CHILD_JS))
    await fs.writeFile('/home/user/sleeper.js',
      new TextEncoder().encode(SLEEPER_JS))
    await fs.writeFile('/home/user/child.wasm', compileWasi(WASI_CHILD))
    await fs.writeFile('/home/user/in.txt',
      new TextEncoder().encode('filedata\n'))
    const parentWasm = compileWasi(WASI_PARENT, { withSpawnStub: true })
    let out = ''
    const proc = await manager.spawn({
      runtime: 'wasi',
      cwd: '/home/user',
      argv: ['parent'],
      wasmBytes: parentWasm,
      onStdout: (d) => { out += d },
      onStderr: (d) => { out += `[stderr]${d}` }
    })
    const result = await proc.exit
    assert.equal(result.code, 0, out)
    assert.match(out, /parent pid=\d+ available=1/)
    assert.match(out, /spawned pid=\d+/)
    assert.match(out, /pipe-out:child:hello:ping/)
    assert.match(out, /waited=\d+ exit=7/)
    assert.match(out, /popen-out:wasm-child arg1/)
    assert.match(out, /pclose exit=3/)
    assert.match(out, /child:sysarg:/)
    assert.match(out, /system exit=7/)
    assert.match(out, /enoent=44 expected=44/)
    assert.match(out, /wnohang=0/)
    assert.match(out, /killed waited=\d+ signaled=1 signal=9/)
    assert.match(out, /echild=12 expected=12/)
    assert.match(out, /file waited=\d+ exit=7/)
    assert.match(out, /done/)
    const outFile = new TextDecoder().decode(
      await fs.readFile('/home/user/out.txt'))
    assert.equal(outFile.trim(), 'child:filearg:filedata:xyz')
  })

test('C/WASI: execve 近似（子終了コードで自終了）',
  { skip: !existsSync(sysroot) && 'sysroot が無い', timeout: 120000 },
  async () => {
    const { manager, fs } = await makeManager()
    await fs.writeFile('/home/user/child.js', new TextEncoder().encode(CHILD_JS))
    const parentWasm = compileWasi(WASI_PARENT, { withSpawnStub: true })
    let out = ''
    const proc = await manager.spawn({
      runtime: 'wasi',
      cwd: '/home/user',
      argv: ['parent', 'exec'],
      wasmBytes: parentWasm,
      onStdout: (d) => { out += d },
      onStderr: (d) => { out += `[stderr]${d}` }
    })
    const result = await proc.exit
    assert.equal(result.code, 7, out)
    assert.match(out, /child:execed:/)
    assert.doesNotMatch(out, /exec failed/)
  })

const blinkHasSpawn = existsSync(blinkDist) &&
  readFileSync(blinkDist, 'utf8').includes('setSpawnHandler')

test('ELF/blink: posix_spawn + pipe + waitpid / ENOENT を委譲実行',
  { skip: !blinkHasSpawn && 'blink dist に setSpawnHandler が無い',
    timeout: 180000 },
  async () => {
    const { manager, fs } = await makeManager()
    await fs.writeFile('/home/user/child.elf', compileElf(ELF_CHILD))
    const parentElf = compileElf(ELF_PARENT)
    let out = ''
    const proc = await manager.spawn({
      runtime: 'elf',
      cwd: '/home/user',
      argv: ['parent'],
      elfBytes: parentElf,
      options: { elfModuleUrl: `file://${blinkDist}` },
      onStdout: (d) => { out += d },
      onStderr: (d) => { out += `[stderr]${d}` }
    })
    const result = await proc.exit
    assert.equal(result.code, 0, out)
    assert.match(out, /elf parent pid=\d+/)
    assert.match(out, /pipe-out:elf-child hello/)
    assert.match(out, /waited=\d+ exit=5/)
    assert.match(out, /enoent=2 expected=2/)
    assert.match(out, /done/)
  })

test('ELF/blink: execve 近似（子終了コードで自終了）',
  { skip: !blinkHasSpawn && 'blink dist に setSpawnHandler が無い',
    timeout: 180000 },
  async () => {
    const { manager, fs } = await makeManager()
    await fs.writeFile('/home/user/child.elf', compileElf(ELF_CHILD))
    const parentElf = compileElf(ELF_PARENT)
    let out = ''
    const proc = await manager.spawn({
      runtime: 'elf',
      cwd: '/home/user',
      argv: ['parent', 'exec'],
      elfBytes: parentElf,
      options: { elfModuleUrl: `file://${blinkDist}` },
      onStdout: (d) => { out += d },
      onStderr: (d) => { out += `[stderr]${d}` }
    })
    const result = await proc.exit
    assert.equal(result.code, 5, out)
    assert.match(out, /elf-child execed/)
    assert.doesNotMatch(out, /exec failed/)
  })
