#!/usr/bin/env node
// One command for the whole local game: databases, game server, chat relay and web app.
// Creates today's board when the database has none. Ctrl+C stops everything it started
// except the databases, which keep running (`docker compose stop` stops them).
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const gameDir = join(root, 'services/game')
const chatDir = join(root, 'services/chat')
const windows = process.platform === 'win32'
// pnpm is a .cmd shim on Windows, which only a shell can run; binaries run without one so
// paths with spaces stay intact.
const shell = (command) => windows && command === 'pnpm'
const exe = (name) => (windows ? `${name}.exe` : name)
const GAME = 'http://127.0.0.1:8080'
const CHAT = 'http://127.0.0.1:8081'
const WEB = 'http://127.0.0.1:5173'
const env = {
  ...process.env,
  DATABASE_URL:
    process.env.DATABASE_URL ?? 'postgres://worldjigsaw:worldjigsaw@127.0.0.1:5432/worldjigsaw',
}
const children = new Set()
let stopping = false

function step(message) {
  console.log(`\n==> ${message}`)
}

function fail(message) {
  console.error(`\nError: ${message}`)
  stop(1)
}

function need(command, hint) {
  const found = spawnSync(command, ['--version'], { stdio: 'ignore', shell: shell(command) })
  if (found.status !== 0) fail(`${command} was not found. ${hint}`)
}

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', shell: shell(command) })
  if (result.status !== 0) fail(`${command} ${args.join(' ')} failed`)
}

/** Starts a long-running process whose output lines are prefixed with its name. */
function launch(name, command, args, cwd = root) {
  const child = spawn(command, args, { cwd, env, shell: shell(command) })
  children.add(child)
  const recent = []
  for (const stream of [child.stdout, child.stderr]) {
    // Decoding as a stream keeps a multi-byte character split across chunks intact.
    stream.setEncoding('utf8')
    let pending = ''
    const record = (line) => {
      console.log(`[${name}] ${line}`)
      recent.push(line)
      if (recent.length > 50) recent.shift()
    }
    stream.on('data', (chunk) => {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop()
      for (const line of lines) record(line)
    })
    stream.on('end', () => {
      if (pending) record(pending)
      pending = ''
    })
  }
  child.exited = once(child, 'exit')
  child.on('exit', () => children.delete(child))
  child.on('close', (code) => {
    if (stopping || child.expectedExit) return
    fail(`${name} stopped unexpectedly (exit ${code})${explain(name, recent.join('\n'))}`)
  })
  return child
}

/** Advice for failures with a known cause. */
function explain(name, output) {
  if (name === 'game' && /while executing migration[\s\S]*already exists/.test(output)) {
    return (
      '\n\nThe game database was created by an older version of the game server and cannot be upgraded.' +
      '\nTo start over with empty local databases (this deletes local saved games), run:' +
      '\n  docker compose down -v\nthen run `pnpm start` again.'
    )
  }
  if (name === 'game' && /another game writer holds this database/.test(output)) {
    return '\n\nAnother game server is already using this database. Stop it first.'
  }
  return ''
}

async function halt(child) {
  child.expectedExit = true
  child.kill()
  await child.exited
}

async function waitFor(url, name, seconds = 120) {
  for (let i = 0; i < seconds * 2; i += 1) {
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {
      // Not listening yet.
    }
    await sleep(500)
  }
  fail(`${name} did not become ready at ${url}`)
}

async function hasBoard() {
  const response = await fetch(`${GAME}/api/v1/game/current`)
  if (response.ok) return true
  const body = await response.json().catch(() => ({}))
  if (body?.error?.code === 'PUZZLE_UNAVAILABLE') return false
  fail(`the game server answered ${response.status} for today's board`)
}

function createBoard(day) {
  const result = spawnSync(
    'pnpm',
    [
      '--silent',
      '--filter',
      '@world-jigsaw/generator',
      'generate',
      '--seed',
      `local-${day}`,
      '--columns',
      '10',
      '--rows',
      '6',
      '--width',
      '1200000',
      '--height',
      '800000',
      '--image',
      'fixture://original-landscape',
    ],
    { cwd: root, env, shell: shell('pnpm'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  if (result.status !== 0) fail(`board generation failed\n${result.stderr}`)
  const file = join(mkdtempSync(join(tmpdir(), 'world-jigsaw-')), `${day}.json`)
  writeFileSync(file, result.stdout)
  return file
}

function stop(code = 0) {
  stopping = true
  for (const child of children) child.kill()
  process.exit(code)
}

process.on('SIGINT', () => stop(0))
process.on('SIGTERM', () => stop(0))

const wanted = readFileSync(join(root, '.nvmrc'), 'utf8').trim()
if (process.versions.node.split('.')[0] !== wanted.split('.')[0]) {
  fail(
    `Node ${wanted} is required (this is ${process.version}). Run \`nvm use\` or install it from https://nodejs.org.`,
  )
}
need('docker', 'Install Docker Desktop (or Docker Engine) and start it.')
need('cargo', 'Install Rust from https://rustup.rs.')
need('pnpm', 'Run `corepack enable` with the Node version in .nvmrc.')

step('Installing web dependencies')
run('pnpm', ['install', '--frozen-lockfile'])

step('Starting the databases')
run('docker', ['compose', 'up', '-d', '--wait', 'postgres', 'chat-postgres'])

step('Building the game server and chat relay (the first build takes a few minutes)')
run('cargo', ['build', '--release', '--bin', 'wj-game'], gameDir)
run('cargo', ['build', '--release', '--bin', 'wj-chat'], chatDir)

const gameBin = join(gameDir, 'target/release', exe('wj-game'))
const chatBin = join(chatDir, 'target/release', exe('wj-chat'))

step('Starting the game server')
let game = launch('game', gameBin, [], gameDir)
await waitFor(`${GAME}/actuator/health`, 'The game server')
if (!(await hasBoard())) {
  const day = new Date().toISOString().slice(0, 10)
  step(`Creating today's board (${day})`)
  const file = createBoard(day)
  await halt(game)
  game = launch(
    'game',
    gameBin,
    [`--game-import-day=${day}`, `--game-import-file=${file}`],
    gameDir,
  )
  await waitFor(`${GAME}/actuator/health`, 'The game server')
  if (!(await hasBoard())) fail("today's board was not imported")
}

step('Starting chat')
launch('chat', chatBin, [], chatDir)
await waitFor(`${CHAT}/actuator/health`, 'Chat')

step('Starting the web app')
launch('web', 'pnpm', ['dev'])
await waitFor(WEB, 'The web app')

console.log(`\nWorld Jigsaw is running: open ${WEB}\nPress Ctrl+C to stop.\n`)
