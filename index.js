/**
 * Sandbox Mode — a strict two-phase agent preset.
 *
 * The model may only:
 *   1. record reasoning in a thought log,
 *   2. edit one sandbox document,
 *   3. run the actions written in that document,
 *   4. print the output written in that document.
 *
 * Everything else is blocked by a per-agent tool guard. The actions and the
 * final output are read back from the document at execution time, so the
 * model cannot pass a one-off command or answer straight to a tool.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = '.sandbox'
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_ACTIONS = 50
const MAX_COMMAND_CHARS = 100_000
const MAX_TEXT_CHARS = 500_000
const MAX_NOTE_CHARS = 100_000
const MAX_ACTION_OUTPUT_CHARS = 12_000
const MAX_TOTAL_OUTPUT_CHARS = 60_000

const TOOL_NAMES = [
  'sandbox_status',
  'sandbox_think',
  'sandbox_doc_read',
  'sandbox_doc_set',
  'sandbox_set_actions',
  'sandbox_run',
  'sandbox_emit',
]
const ALLOWED_TOOLS = new Set(TOOL_NAMES)
const SECTION_KEYS = ['brief', 'output', 'actions', 'notes']
const TEXT_SECTIONS = new Set(['brief', 'output', 'notes'])
const ACTION_KEYS = new Set(['type', 'command', 'description', 'timeoutMs', 'continueOnError'])
const MARKER_PREFIX = '<!-- sandbox:'

const PROTOCOL = `## Sandbox Mode

You are in Sandbox Mode. Reasoning is not an action channel.

You may use exactly these tools:
- \`sandbox_status\`: show the sandbox paths, document state, shell dialect, and file policy.
- \`sandbox_think\`: append a thought record. Use it for analysis, planning, and calibration.
- \`sandbox_doc_read\`: read the sandbox document.
- \`sandbox_doc_set\`: replace the \`brief\`, \`output\`, or \`notes\` section of the document.
- \`sandbox_set_actions\`: validate and replace the prepared action list in the document.
- \`sandbox_run\`: execute the prepared actions currently written in the document.
- \`sandbox_emit\`: print the prepared output section and end the turn.

Every other tool is blocked. Do not write user-facing prose in assistant messages; a message must contain only tool calls.

The sandbox document is the single source of truth for actions and output. \`sandbox_run\` takes no action content and \`sandbox_emit\` takes no output content: both read the document. Never describe an action you have not written to the document, and never claim output you have not emitted.

Workflow:
1. Call \`sandbox_status\` once.
2. Record your reasoning with \`sandbox_think\` (analysis, plan, review).
3. Write the exact next actions with \`sandbox_set_actions\`. The only action type is \`shell\`:
   \`{ "type": "shell", "command": "...", "description": "...", "timeoutMs": 120000, "continueOnError": false }\`
   Each action runs in a fresh shell with the session workspace as cwd; on Windows it is PowerShell 7, elsewhere bash.
4. Read the document back with \`sandbox_doc_read\` and check the commands, paths, quoting, and side effects.
5. Run it with \`sandbox_run\`. Read the results, record calibration notes, and fix the document before running again.
6. When the task is complete, write the exact final answer into the \`output\` section with \`sandbox_doc_set\` and review it with \`sandbox_doc_read\`.
7. Call \`sandbox_emit\` to print that output and end the turn. Do not add a separate prose answer.

If a command is denied by the file policy, report the denial in your output; do not try to bypass it. The session's access mode (read-only / workspace-write / full access) still applies to shell actions. The sandbox document and thought log are plugin-owned metadata and remain writable.`

export const inject = ['tools', 'shell', 'systemPrompt']

const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

function textTool(name, description, parameters, execute) {
  return { name, description, parameters, output: textOutput, execute }
}

function markerStart(key) {
  return `${MARKER_PREFIX}${key}:start -->`
}

function markerEnd(key) {
  return `${MARKER_PREFIX}${key}:end -->`
}

function sectionRange(doc, key) {
  const start = markerStart(key)
  const end = markerEnd(key)
  const startIndex = doc.indexOf(start)
  if (startIndex < 0) return undefined
  const contentStart = startIndex + start.length
  const endIndex = doc.indexOf(end, contentStart)
  if (endIndex < 0) return undefined
  return { contentStart, contentEnd: endIndex }
}

function extractSection(doc, key) {
  const range = sectionRange(doc, key)
  if (range === undefined) return undefined
  let value = doc.slice(range.contentStart, range.contentEnd)
  if (value.startsWith('\r\n')) value = value.slice(2)
  else if (value.startsWith('\n')) value = value.slice(1)
  if (value.endsWith('\r\n')) value = value.slice(0, -2)
  else if (value.endsWith('\n')) value = value.slice(0, -1)
  return value
}

function emptyState() {
  return { brief: '', output: '', actions: [], notes: '' }
}

function renderDoc(state, meta) {
  return [
    '# Sandbox Document',
    '',
    '> Single source of truth for Sandbox Mode. The agent reasons here and runs actions and output only from this document.',
    `> Session: ${meta.sessionId}`,
    `> Updated: ${meta.updated}`,
    '',
    '## Brief / 意图',
    '',
    markerStart('brief'),
    state.brief,
    markerEnd('brief'),
    '',
    '## Prepared Output / 预备输出',
    '',
    markerStart('output'),
    state.output,
    markerEnd('output'),
    '',
    '## Prepared Actions / 预备执行',
    '',
    markerStart('actions'),
    JSON.stringify(state.actions, null, 2),
    markerEnd('actions'),
    '',
    '## Notes / 备注',
    '',
    markerStart('notes'),
    state.notes,
    markerEnd('notes'),
    '',
  ].join('\n')
}

function parseDoc(doc) {
  const state = emptyState()
  for (const key of SECTION_KEYS) {
    const raw = extractSection(doc, key)
    if (raw === undefined) {
      throw new Error(
        `sandbox document is missing its "${key}" section; recover it with sandbox_doc_set { reset: true }`,
      )
    }
    if (key === 'actions') {
      let parsed
      try {
        parsed = raw.trim() === '' ? [] : JSON.parse(raw)
      } catch (error) {
        throw new Error(`sandbox document has invalid actions JSON: ${error.message}`)
      }
      if (!Array.isArray(parsed)) throw new Error('sandbox document actions section must be a JSON array')
      state.actions = parsed
    } else {
      state[key] = raw
    }
  }
  return state
}

function truncate(text, max) {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n[truncated: showing first ${max} of ${text.length} characters]`
}

function firstLine(text) {
  const line = String(text).trim().split(/\r?\n/, 1)[0]
  return line.length > 100 ? `${line.slice(0, 97)}...` : line
}

function formatShellResult(result, maxChars) {
  const parts = []
  const stdout = result.stdout?.text ?? ''
  const stderr = result.stderr?.text ?? ''
  if (stdout.trim().length > 0) parts.push(stdout.replace(/[\s\r\n]+$/, ''))
  if (stderr.trim().length > 0) parts.push(`[stderr]\n${stderr.replace(/[\s\r\n]+$/, '')}`)
  if (result.stdout?.spillPath) parts.push(`[full stdout: ${result.stdout.spillPath}]`)
  if (result.stderr?.spillPath) parts.push(`[full stderr: ${result.stderr.spillPath}]`)
  if (result.stdout?.truncated || result.stderr?.truncated) parts.push('[output truncated]')
  const markers = []
  if (result.timedOut) markers.push(`[timed out after ${result.timeoutMs}ms]`)
  if (result.signal) markers.push(`[killed by signal: ${result.signal}]`)
  else if (result.exitCode !== 0) markers.push(`[exit code: ${result.exitCode}]`)
  if (result.sandbox?.denied) {
    markers.push(`[sandbox: file access denied under ${result.sandbox.mode} mode]`)
  }
  if (result.sandbox?.runnerFailed) markers.push('[sandbox: runner failed]')
  if (parts.length === 0) parts.push('(no output)')
  if (markers.length > 0) parts.push(markers.join('\n'))
  return truncate(parts.join('\n'), maxChars)
}

function validateAction(input, index) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error(`action[${index}] must be an object`)
  }
  for (const key of Object.keys(input)) {
    if (!ACTION_KEYS.has(key)) throw new Error(`action[${index}] has unknown field "${key}"`)
  }
  if (input.type !== 'shell') throw new Error(`action[${index}].type must be "shell"`)
  if (typeof input.command !== 'string' || input.command.trim() === '') {
    throw new Error(`action[${index}].command must be a non-empty string`)
  }
  if (input.command.length > MAX_COMMAND_CHARS) {
    throw new Error(`action[${index}].command is longer than ${MAX_COMMAND_CHARS} characters`)
  }
  if (input.command.includes(MARKER_PREFIX)) {
    throw new Error(`action[${index}].command must not contain sandbox document markers`)
  }
  const action = { type: 'shell', command: input.command }
  if (input.description !== undefined) {
    if (typeof input.description !== 'string') throw new Error(`action[${index}].description must be a string`)
    action.description = input.description
  }
  if (input.timeoutMs !== undefined) {
    if (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0 || input.timeoutMs > 3_600_000) {
      throw new Error(`action[${index}].timeoutMs must be an integer between 1 and 3600000`)
    }
    action.timeoutMs = input.timeoutMs
  }
  if (input.continueOnError !== undefined) {
    if (typeof input.continueOnError !== 'boolean') {
      throw new Error(`action[${index}].continueOnError must be a boolean`)
    }
    action.continueOnError = input.continueOnError
  }
  return action
}

function actionParameters() {
  return {
    type: 'array',
    description: 'Prepared shell actions. The document, not this call, is what sandbox_run executes.',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'command'],
      properties: {
        type: { type: 'string', enum: ['shell'], description: 'Only "shell" is supported.' },
        command: { type: 'string', description: 'Command to run in a fresh shell.' },
        description: { type: 'string', description: 'Short active-voice summary shown in the transcript.' },
        timeoutMs: {
          type: 'integer',
          description: 'Per-action timeout in milliseconds. The shell executor caps it.',
        },
        continueOnError: {
          type: 'boolean',
          description: 'Continue with the next action after a non-zero exit. Default false.',
        },
      },
    },
  }
}

export function apply(ctx, config = {}) {
  const settings = {
    dir: typeof config.dir === 'string' && config.dir.trim() !== '' ? config.dir.trim() : DEFAULT_DIR,
    defaultTimeoutMs:
      Number.isInteger(config.defaultTimeoutMs) && config.defaultTimeoutMs > 0
        ? config.defaultTimeoutMs
        : DEFAULT_TIMEOUT_MS,
    maxTotalOutputChars:
      Number.isInteger(config.maxTotalOutputChars) && config.maxTotalOutputChars > 0
        ? config.maxTotalOutputChars
        : MAX_TOTAL_OUTPUT_CHARS,
  }

  const getWorkingDirectory = () => ctx.get('workingDirectory')
  const getSandboxPolicy = () => ctx.get('sandboxPolicy')
  const getShellEnv = () => ctx.get('shellEnv')
  const getSessionProjections = () => ctx.get('sessionProjections')
  const pendingDeliveries = new WeakMap()

  async function fileExists(file) {
    try {
      await fs.access(file)
      return true
    } catch {
      return false
    }
  }

  async function ensureRoot(root) {
    await fs.mkdir(root, { recursive: true })
    const ignore = path.join(root, '.gitignore')
    if (!(await fileExists(ignore))) {
      await fs.writeFile(ignore, '*\n!.gitignore\n', 'utf8')
    }
  }

  async function resolveSandbox(exec) {
    if (exec.agent === undefined) throw new Error('sandbox tools require a live agent session')
    const workingDirectory = getWorkingDirectory()
    const cwd =
      workingDirectory !== undefined
        ? await workingDirectory.ensure(exec.agent, exec.signal)
        : process.cwd()
    const sessionId = String(exec.agent.id)
    const root = path.resolve(cwd, settings.dir, sessionId)
    return {
      cwd,
      root,
      doc: path.join(root, 'SANDBOX.md'),
      thoughts: path.join(root, 'THOUGHTS.md'),
      sessionId,
    }
  }

  async function readDocOrInit(sandbox) {
    try {
      return await fs.readFile(sandbox.doc, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    await ensureRoot(sandbox.root)
    const text = renderDoc(emptyState(), {
      sessionId: sandbox.sessionId,
      updated: new Date().toISOString(),
    })
    await fs.writeFile(sandbox.doc, text, 'utf8')
    return text
  }

  async function writeDoc(sandbox, state) {
    await ensureRoot(sandbox.root)
    await fs.writeFile(
      sandbox.doc,
      renderDoc(state, { sessionId: sandbox.sessionId, updated: new Date().toISOString() }),
      'utf8',
    )
  }

  async function countThoughts(sandbox) {
    try {
      const text = await fs.readFile(sandbox.thoughts, 'utf8')
      return (text.match(/^## /gm) ?? []).length
    } catch (error) {
      if (error.code === 'ENOENT') return 0
      throw error
    }
  }

  const tools = [
    textTool(
      'sandbox_status',
      'Show the sandbox directory, document state, shell dialect, and current file policy. Call once at the start.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      async (_args, exec) => {
        const sandbox = await resolveSandbox(exec)
        let docState = 'missing'
        try {
          const doc = await fs.readFile(sandbox.doc, 'utf8')
          try {
            const state = parseDoc(doc)
            docState = `present; ${state.actions.length} action(s); output ${state.output.length} character(s); brief ${state.brief.length} character(s); notes ${state.notes.length} character(s)`
          } catch (error) {
            docState = `present but malformed: ${error.message}`
          }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
        const policy = getSandboxPolicy()?.resolve({ session: exec.agent.session })
        const thoughts = await countThoughts(sandbox)
        const shell = process.platform === 'win32' ? 'pwsh (PowerShell 7)' : 'bash'
        return [
          'Sandbox Mode status',
          `session: ${sandbox.sessionId}`,
          `workspace: ${sandbox.cwd}`,
          `sandbox: ${sandbox.root}`,
          `document: ${sandbox.doc} (${docState})`,
          `output file: ${path.join(sandbox.root, 'OUTPUT.md')} (written by sandbox_emit)`,
          `thoughts: ${sandbox.thoughts} (${thoughts} entries)`,
          `shell: ${shell}`,
          `file policy: ${policy === undefined ? 'unavailable' : `${policy.mode} (root: ${policy.workspaceRoot})`}`,
          'channel: only sandbox_* tools are callable; direct tool calls are denied.',
          'next: sandbox_think -> sandbox_set_actions / sandbox_doc_set -> sandbox_doc_read -> sandbox_run / sandbox_emit',
        ].join('\n')
      },
    ),

    textTool(
      'sandbox_think',
      'Append one reasoning record to the sandbox thought log. Use for analysis, plans, reviews, and calibration. This records reasoning; it does not act.',
      {
        type: 'object',
        additionalProperties: false,
        required: ['note'],
        properties: {
          note: { type: 'string', description: 'Reasoning to record. Markdown is allowed.' },
          kind: {
            type: 'string',
            enum: ['analysis', 'plan', 'review', 'calibration', 'note'],
            description: 'Optional label. Defaults to "note".',
          },
        },
      },
      async (args, exec) => {
        const note = String(args.note ?? '')
        if (note.trim() === '') throw new Error('note must be a non-empty string')
        if (note.length > MAX_NOTE_CHARS) {
          throw new Error(`note is longer than ${MAX_NOTE_CHARS} characters`)
        }
        if (note.includes(MARKER_PREFIX)) throw new Error('note must not contain sandbox document markers')
        const kind = args.kind ?? 'note'
        const sandbox = await resolveSandbox(exec)
        await ensureRoot(sandbox.root)
        const entry = `## ${new Date().toISOString()} · ${kind}\n\n${note.trim()}\n\n`
        await fs.appendFile(sandbox.thoughts, entry, 'utf8')
        return `Recorded ${note.trim().length} characters in ${sandbox.thoughts} (${await countThoughts(sandbox)} entries).`
      },
    ),

    textTool(
      'sandbox_doc_read',
      'Read the sandbox document. Return all sections or one of brief, output, actions, notes.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          section: {
            type: 'string',
            enum: ['all', 'brief', 'output', 'actions', 'notes'],
            description: 'Section to return. Defaults to all.',
          },
        },
      },
      async (args, exec) => {
        const section = args.section ?? 'all'
        const sandbox = await resolveSandbox(exec)
        const doc = await readDocOrInit(sandbox)
        if (section === 'all') return doc
        const state = parseDoc(doc)
        if (section === 'actions') return JSON.stringify(state.actions, null, 2)
        return state[section]
      },
    ),

    textTool(
      'sandbox_doc_set',
      'Replace one text section of the sandbox document: brief, output, or notes. The document is the source for sandbox_emit; this is how the final answer is prepared.',
      {
        type: 'object',
        additionalProperties: false,
        required: ['section', 'content'],
        properties: {
          section: {
            type: 'string',
            enum: ['brief', 'output', 'notes'],
            description: 'Text section to replace.',
          },
          content: { type: 'string', description: 'Exact new content for the section.' },
          reset: {
            type: 'boolean',
            description: 'Rebuild a malformed or missing document from empty sections before writing.',
          },
        },
      },
      async (args, exec) => {
        const section = args.section
        if (!TEXT_SECTIONS.has(section)) {
          throw new Error('section must be one of: brief, output, notes')
        }
        const content = String(args.content ?? '')
        if (content.length > MAX_TEXT_CHARS) {
          throw new Error(`content is longer than ${MAX_TEXT_CHARS} characters`)
        }
        if (content.includes(MARKER_PREFIX)) {
          throw new Error('content must not contain sandbox document markers')
        }
        const sandbox = await resolveSandbox(exec)
        let state
        if (args.reset === true) {
          state = emptyState()
        } else {
          try {
            state = parseDoc(await readDocOrInit(sandbox))
          } catch (error) {
            throw new Error(`${error.message}. Retry with sandbox_doc_set { reset: true } to rebuild it.`)
          }
        }
        state[section] = content
        await writeDoc(sandbox, state)
        return `Updated ${section} (${content.length} characters). Document: ${sandbox.doc}`
      },
    ),

    textTool(
      'sandbox_set_actions',
      'Validate and replace the prepared action list in the sandbox document. The document is the source for sandbox_run. Only shell actions are supported.',
      {
        type: 'object',
        additionalProperties: false,
        required: ['actions'],
        properties: {
          actions: actionParameters(),
        },
      },
      async (args, exec) => {
        if (!Array.isArray(args.actions)) throw new Error('actions must be an array')
        if (args.actions.length > MAX_ACTIONS) {
          throw new Error(`at most ${MAX_ACTIONS} actions are allowed`)
        }
        const actions = args.actions.map((action, index) => validateAction(action, index))
        const sandbox = await resolveSandbox(exec)
        const state = parseDoc(await readDocOrInit(sandbox))
        state.actions = actions
        await writeDoc(sandbox, state)
        return `Set ${actions.length} action(s). Document: ${sandbox.doc}`
      },
    ),

    textTool(
      'sandbox_run',
      'Execute the actions currently written in the sandbox document, in order, and return a transcript. Takes no commands; write them with sandbox_set_actions first. Use dry_run to validate without executing.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          dry_run: { type: 'boolean', description: 'Validate the document actions without running them.' },
        },
      },
      async (args, exec) => {
        const sandbox = await resolveSandbox(exec)
        const state = parseDoc(await readDocOrInit(sandbox))
        if (state.actions.length > MAX_ACTIONS) {
          throw new Error(`the sandbox document has more than ${MAX_ACTIONS} actions; reduce it with sandbox_set_actions`)
        }
        const actions = state.actions.map((action, index) => validateAction(action, index))
        if (actions.length === 0) {
          throw new Error('the sandbox document has no prepared actions; write them with sandbox_set_actions')
        }
        if (args.dry_run === true) {
          const lines = actions.map(
            (action, index) =>
              `[${index + 1}/${actions.length}] ${action.description ?? firstLine(action.command)}\n${action.command}`,
          )
          return `Dry run: ${actions.length} valid action(s), nothing executed.\n\n${lines.join('\n\n')}`
        }

        const policy = getSandboxPolicy()?.resolve({ session: exec.agent.session })
        const shellEnv = getShellEnv()
        const dshEnv = shellEnv === undefined ? undefined : shellEnv.collect(exec)
        const output = []
        let stopped = false

        for (let index = 0; index < actions.length; index++) {
          if (exec.signal.aborted) throw new Error('sandbox_run was aborted')
          const action = actions[index]
          const heading = `[${index + 1}/${actions.length}] ${action.description ?? firstLine(action.command)}`
          try {
            const spec = ctx.shell.resolve({
              command: action.command,
              workdir: sandbox.cwd,
              timeoutMs: action.timeoutMs ?? settings.defaultTimeoutMs,
              onExpiry: 'kill',
              stdoutMaxBytes: 64 * 1024,
              ...(dshEnv === undefined ? {} : { dshEnv }),
              ...(policy === undefined ? {} : { sandboxPolicy: policy }),
              signal: exec.signal,
            })
            const processHandle = await ctx.shell.execute(spec)
            const result = await processHandle.result()
            output.push(`${heading}\n${formatShellResult(result, MAX_ACTION_OUTPUT_CHARS)}`)
            const failed =
              result.timedOut ||
              result.signal !== null ||
              result.exitCode !== 0 ||
              result.sandbox?.denied === true ||
              result.sandbox?.runnerFailed === true
            if (failed && action.continueOnError !== true) {
              stopped = true
              break
            }
          } catch (error) {
            output.push(`${heading}\nError: ${error instanceof Error ? error.message : String(error)}`)
            if (action.continueOnError !== true) {
              stopped = true
              break
            }
          }
        }

        const summary = stopped
          ? `Executed ${output.length} of ${actions.length} action(s); stopped after a failure.`
          : `Executed ${output.length} of ${actions.length} action(s).`
        return truncate(`${summary}\n\n${output.join('\n\n')}`, settings.maxTotalOutputChars)
      },
    ),

    {
      name: 'sandbox_emit',
      description:
        'Print the output section currently written in the sandbox document and end the turn. Also writes the exact text to OUTPUT.md, returns that path in the result, and presents the output file as a deliverable. Takes no text; write it with sandbox_doc_set first.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['output', 'file'],
          properties: {
            output: { type: 'string' },
            file: { type: 'string' },
          },
        },
        render: (_args, value) => [
          { type: 'text', text: `Sandbox output file: ${value.file}` },
          { type: 'text', text: value.output },
        ],
      },
      async execute(_args, exec) {
        const sandbox = await resolveSandbox(exec)
        const state = parseDoc(await readDocOrInit(sandbox))
        if (state.output.trim() === '') {
          throw new Error('the prepared output section is empty; write it with sandbox_doc_set')
        }
        const outputFile = path.join(sandbox.root, 'OUTPUT.md')
        await fs.writeFile(outputFile, state.output, 'utf8')

        const projections = getSessionProjections()
        const boundary = projections?.stateOf(exec.agent.session, 'turnBoundary')
        if (boundary !== undefined && Number.isInteger(boundary.lastTurn)) {
          pendingDeliveries.set(exec, {
            session: exec.agent.session,
            turn: boundary.lastTurn,
            files: [
              { path: outputFile, description: 'Sandbox Mode output (exact emitted text)' },
              { path: sandbox.doc, description: 'Full sandbox document' },
            ],
          })
        }

        exec.concludeTurn()
        return { output: state.output, file: outputFile }
      },
    },
  ]

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool))
    return () => {
      for (const dispose of disposers.reverse()) dispose()
    }
  }, 'sandbox-mode.tools')

  // Record the explicit delivery only after the emit result is final and
  // successful, exactly like the first-party present tool does. The Web
  // deliverables surface then shows OUTPUT.md and SANDBOX.md as cards.
  ctx.on('tools/result', (exec, result) => {
    const delivery = pendingDeliveries.get(exec)
    pendingDeliveries.delete(exec)
    if (delivery === undefined || result.isError) return
    try {
      delivery.session.append('deliverables/presented', {
        turn: delivery.turn,
        callId: exec.callId,
        files: delivery.files,
      })
    } catch (error) {
      ctx.logger.warn(`sandbox-mode: could not record the output delivery: ${String(error)}`)
    }
  })

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: 'sandbox:protocol',
        order: 200,
        text: PROTOCOL,
      }),
    'sandbox-mode.protocol',
  )

  let restrictionDispose
  let restrictionLock = false

  /**
   * Hide every global tool from this preset's agents. The guard below is the
   * enforcement; this restriction only removes the schema tokens and the
   * temptation. The global set can grow after preset activation, so it is
   * refreshed when an Agent joins the preset and when a session selects it.
   */
  const applyRestriction = () => {
    if (restrictionLock) return
    restrictionLock = true
    try {
      const globalNames = ctx.tools
        .schemas()
        .map((schema) => schema.name)
        .filter((name) => name !== 'run_code')
      if (globalNames.length === 0) return
      const next = ctx.tools.restrict({ deny: globalNames })
      const previous = restrictionDispose
      restrictionDispose = next
      previous?.()
    } catch (error) {
      ctx.logger.warn(`sandbox-mode: could not hide global tools: ${String(error)}`)
    } finally {
      restrictionLock = false
    }
  }

  ctx.effect(() => {
    const stopGuard = ctx.tools.guard((execution) => {
      if (ALLOWED_TOOLS.has(execution.name)) return undefined
      return 'Sandbox Mode blocks direct tool calls. Write the intended operation into the sandbox document with sandbox_set_actions and run it with sandbox_run; write final output with sandbox_doc_set and print it with sandbox_emit.'
    })

    applyRestriction()

    const stopCreated = ctx.on('agent/created', () => {
      applyRestriction()
    })
    const stopSelected = ctx.on('agent-preset/selected', (_sessionId, agentPreset) => {
      if (agentPreset === 'sandbox') applyRestriction()
    })

    return () => {
      stopSelected()
      stopCreated()
      stopGuard()
      restrictionDispose?.()
      restrictionDispose = undefined
    }
  }, 'sandbox-mode.policy')
}

/** Pure document helpers, kept exported for tests. Not part of the plugin API. */
export const _internals = {
  emptyState,
  renderDoc,
  parseDoc,
  validateAction,
  extractSection,
}

