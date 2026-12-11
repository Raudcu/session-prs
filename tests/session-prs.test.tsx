import type { On, SessionMessage } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { ElementQuery, FoundElement } from 'claude-code/testing'

const BAND = {
  plugin: 'session-prs',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 12,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 11 },
    view: {},
  },
} as const

const SURFACES = ['terminal', 'desktop', 'mobile'] as const
const URL_36 = 'https://github.com/acme/deploy-scripts/pull/36'
const CREATE = 'gh pr create --repo acme/deploy-scripts --title "FIX" --body "x"'

type Gh = { state?: string; ci?: string; review?: string; draft?: boolean }
type Surface = (typeof SURFACES)[number]
type Drawn = { findAll: (query: ElementQuery) => Promise<FoundElement[]> }

// El color claro de cada ícono, nombrado como el tono de la palabra en la terminal.
const TONE: Record<string, string> = {
  '#1a7f37': 'success',
  '#59636e': 'dim',
  '#8250df': 'merged',
  '#d1242f': 'error',
}

/** El estado de cada fila, en orden: la palabra en la terminal, el ícono en las demás. */
async function states(ui: Drawn, surface: Surface): Promise<string[]> {
  if (surface === 'terminal') {
    const words = await ui.findAll({
      type: 'Text',
      text: /^(abierto|borrador|mergeado|cerrado|…) *$/,
    })

    return words.map(word => {
      const tone = word.props.dimColor === true ? 'dim' : String(word.props.color)

      return `${word.text.trim()}:${tone}`
    })
  }
  const icons = await ui.findAll({ type: 'Svg' })

  return icons.map(icon => {
    const light = /stroke="(#[0-9a-f]{6})"/.exec(String(icon.props.source))?.[1] ?? ''

    return `${String(icon.props.alt)}:${TONE[light] ?? light}`
  })
}

/** Los PRs de la banda, en orden: links de Markdown en desktop, Link en las demás. */
async function shown(ui: Drawn, surface: Surface): Promise<string[]> {
  if (surface === 'desktop') {
    const links = await ui.findAll({ type: 'Markdown' })

    return links
      .map(link => /^\*\*\[(.*)\]\(https:\/\/github\.com\/.*\)\*\*$/.exec(String(link.props.text))?.[1])
      .filter(label => label !== undefined)
      .map(label => label.replace(/\\(.)/g, '$1'))
  }

  return (await ui.findAll({ type: 'Link' })).map(link => String(link.props.label))
}

const ran = (stdout: string, exitCode = 0, stderr = '') => ({
  value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false },
})

/** Lo que respondería `gh api graphql` para las URLs que trae la consulta. */
function graphql(argv: readonly string[], gh: Record<string, Gh>): string {
  const data: Record<string, unknown> = {}
  for (const arg of argv) {
    const [, index = '', url = ''] = /^u(\d+)=(.*)$/.exec(arg) ?? []
    const pr = gh[url]
    if (index === '') {
      continue
    }
    data[`p${index}`] =
      pr === undefined
        ? null
        : {
            number: Number(url.split('/').pop()),
            title: 'FIX: el botón de guardar no respondía al segundo clic',
            state: pr.state ?? 'OPEN',
            isDraft: pr.draft ?? false,
            reviewDecision: pr.review ?? null,
            commits: {
              nodes: [
                { commit: { statusCheckRollup: pr.ci === undefined ? null : { state: pr.ci } } },
              ],
            },
          }
  }

  return JSON.stringify({ data })
}

/**
 * El motor debajo del mod: GitHub, la conversación y las tools, en memoria.
 * `transcript`: lo que queda en la conversación; `transcriptPath`: su archivo
 * entero, vacío si la sesión no guarda uno.
 */
function engine(
  on: On,
  gh: Record<string, Gh>,
  transcript: SessionMessage[] = [],
  transcriptPath = '',
) {
  const clock = mock.clock(on, { now: Date.parse('2026-11-18T15:00:00Z') })
  const runs: string[][] = []
  const outputs: Record<string, string> = { [CREATE]: `${URL_36}\n` }
  const toasts: string[] = []

  on('process.run', (_, e) => {
    runs.push([...e.argv])

    return ran(graphql(e.argv, gh))
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.messages', () => ({ value: transcript }))
  on('session.info', () => ({ value: { transcriptPath } }) as never)
  on('tool.call', (_, e) => {
    const text = e.tool === 'Bash' ? (outputs[e.command] ?? '') : ''

    return { result: { stdout: text, stderr: '', interrupted: false }, text } as never
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })
  // El mod no llama herramientas: en modo auto la app desktop se las rechaza.
  const mcpCalls: string[] = []
  on('mcp.call', (_, e) => {
    mcpCalls.push(`${e.server}/${e.tool}`)

    return { value: { content: [], isError: false } }
  })

  return { clock, runs, outputs, toasts, mcpCalls }
}

/** Un transcript con un `gh pr create` por URL, en ese orden. */
function created(urls: readonly string[]): SessionMessage[] {
  return [
    {
      role: 'assistant',
      text: '',
      toolUses: urls.map((url, i) => ({
        tool_use_id: `t${i}`,
        tool: 'Bash',
        input: { command: CREATE },
        text: `${url}\n`,
      })),
    },
  ]
}

const start = { cwd: '/', surface: 'desktop', isInteractive: true } as const

const OPENED = { plugin: 'session-prs', key: 'opened' } as const
const CHUNK = 2 * 1024 * 1024 // lo que el mod lee del transcript por vez; un test lo comprueba

/** Una fila del transcript (JSONL) como las que escribe una sesión. */
function row(type: 'assistant' | 'user', content: unknown): string {
  return JSON.stringify({ parentUuid: null, isSidechain: false, type, message: { role: type, content } })
}
const call = (id: string, name: string, input: Record<string, unknown>) =>
  row('assistant', [{ type: 'tool_use', id, name, input }])
const answer = (id: string, content: unknown) =>
  row('user', [{ type: 'tool_result', tool_use_id: id, content }])
/** La misma fila, con la hora en que se escribió. */
const at = (line: string, timestamp: string) => JSON.stringify({ ...JSON.parse(line), timestamp })
/** La fila con que la app asocia un PR a la sesión; la repite en cada turno. */
function linked(url: string, timestamp: string): string {
  const [, owner = '', repo = '', digits = ''] = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url) ?? []

  return JSON.stringify({
    type: 'pr-link',
    sessionId: 's1',
    prNumber: Number(digits),
    prUrl: url,
    prRepository: `${owner}/${repo}`,
    timestamp,
  })
}
const lines = (rows: readonly string[]) => rows.map(line => `${line}\n`).join('')
// Lo que agrega gh después de la URL al crear un PR: con `| tail -1` queda solo esto.
const GH_TIP = '  - Event subscriptions are in preview and may not be enabled for your account.\n'

/** Archivos en memoria, leídos por bytes como $.fs.read: un carácter cortado en el borde sale U+FFFD. */
function files(on: On, contents: Record<string, string>) {
  const bytes = new Map(Object.entries(contents).map(([path, text]) => [path, new TextEncoder().encode(text)]))
  const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/'))
  const reads: { path: string; offset: number; length: number; text: string }[] = []
  let failure: string | null = null

  on('fs.exists', (_, e) => ({ value: bytes.has(e.path) || [...bytes.keys()].some(path => folderOf(path) === e.path) }))
  on('fs.list', (_, e) => ({
    value: [...bytes.entries()]
      .filter(([path]) => folderOf(path) === e.path)
      .map(([path, data]) => ({ name: path.slice(path.lastIndexOf('/') + 1), kind: 'file', size: data.length })),
  }) as never)
  on('fs.stat', (_, e) => ({ value: { kind: 'file', size: bytes.get(e.path)?.length ?? 0, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', (_, e) => {
    if (failure !== null) {
      return { deny: failure }
    }
    const data = bytes.get(e.path) ?? new Uint8Array()
    const offset = e.offset ?? 0
    const length = e.length ?? data.length
    const text = new TextDecoder().decode(data.subarray(offset, offset + length))
    reads.push({ path: e.path, offset, length, text })

    return { value: text }
  })

  return {
    reads,
    fail: (reason: string | null) => {
      failure = reason
    },
    put: (path: string, text: string) => {
      bytes.set(path, new TextEncoder().encode(text))
    },
  }
}

/** Las escrituras de lo que se guarda con la conversación, en orden. */
function keptWrites(on: On) {
  const writes: { lasts: unknown; value: string }[] = []
  on('state.set', async (_, e, next) => {
    if (e.plugin === OPENED.plugin && e.key === OPENED.key) {
      writes.push({ lasts: e.lasts, value: JSON.stringify(e.value) })
    }

    return next(e)
  })

  return writes
}

test('un PR que abre la sesión aparece arriba del input, en verde', async ($, on) => {
  const { clock, runs } = engine(on, { [URL_36]: { ci: 'FAILURE' } })
  await $.session.start(start)
  await clock.settle()
  expect(runs.length).toBe(0)

  await $.tool.call({ tool: 'Bash', command: CREATE })
  await clock.advance(1)
  expect(runs.length).toBe(1)
  expect(runs[0]?.slice(0, 3)).toEqual(['gh', 'api', 'graphql'])
  expect(runs[0]).toContain(`u0=${URL_36}`)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ text: /de esta sesión/ })).toBeUndefined()
    const boxes = await ui.findAll({ type: 'Box' })
    const first = JSON.stringify(boxes.find(box => box.props.justifyContent === 'space-between'))
    expect(first).toContain('deploy-scripts#36')
    expect(first).toContain('"↻"')
    expect((await ui.find({ key: 'refresh' }))?.props.label).toBe('↻')
    expect(await states(ui, surface)).toEqual(['abierto:success'])
    expect(await shown(ui, surface)).toEqual(['deploy-scripts#36'])
    const title = await ui.find({ type: 'Text', text: /el botón de guardar/ })
    expect(title?.props.weight).toBeUndefined() // la negrita va en el link
    expect((await ui.find({ type: 'Text', text: /CI fallando/ }))?.props.color).toBe('error')
    await ui.unmount()
  }
})

test('donde hay Svg el estado es el ícono de GitHub, con color claro y oscuro', async ($, on) => {
  const { clock } = engine(on, { [URL_36]: {} })
  await $.session.start(start)
  await clock.settle()
  await $.tool.call({ tool: 'Bash', command: CREATE })
  await clock.advance(1)

  for (const surface of ['desktop', 'mobile', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const icons = await ui.findAll({ type: 'Svg' })
    expect(icons).toHaveLength(1)
    expect(icons[0]?.props.alt).toBe('abierto')
    expect(icons[0]?.props.width).toBe(14)
    const source = String(icons[0]?.props.source)
    expect(source).toContain('stroke="#1a7f37"')
    expect(source).toContain('@media (prefers-color-scheme: dark){svg{stroke:#3fb950}}')
    expect(await ui.find({ type: 'Text', text: /abierto/ })).toBeUndefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.findAll({ type: 'Svg' })).toHaveLength(0)
  await ui.unmount()
})

test('en desktop el PR es un link como los del chat, que abre la app; en la terminal, un Link', async ($, on) => {
  const { clock, mcpCalls } = engine(on, { [URL_36]: {} })
  await $.session.start(start)
  await clock.settle()
  await $.tool.call({ tool: 'Bash', command: CREATE })
  await clock.advance(1)

  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await desktop.find({ type: 'Link' })).toBeUndefined()
  const links = await desktop.findAll({ type: 'Markdown' })
  expect(links.map(link => link.props.text)).toEqual([`**[deploy-scripts#36](${URL_36})**`])
  // Sin manejador propio: el clic y la ficha al pasar el mouse son de la app.
  expect(links[0]?.key).toBeUndefined()
  expect(links[0]?.props.pressableLinks).toBeUndefined()
  await desktop.unmount()

  const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await terminal.find({ type: 'Markdown' })).toBeUndefined()
  expect((await terminal.find({ type: 'Link' }))?.props.href).toBe(URL_36)
  const label = await terminal.find({ type: 'Text', text: /^deploy-scripts#36$/ })
  expect(label?.props.weight).toBe('bold')
  await terminal.unmount()

  expect(mcpCalls).toEqual([])
})

test('un título de repo con caracteres de Markdown sale tal cual en el link', async ($, on) => {
  const url = 'https://github.com/acme/my_repo_v2/pull/7'
  const { clock } = engine(on, { [url]: {} }, created([url]))
  await $.session.start(start)
  await clock.settle()

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const [link] = await ui.findAll({ type: 'Markdown' })
  expect(link?.props.text).toBe(`**[my\\_repo\\_v2#7](${url})**`)
  expect(await shown(ui, 'desktop')).toEqual(['my_repo_v2#7'])
  await ui.unmount()
})

test('un PR que solo aparece en la salida de otro comando no cuenta', async ($, on) => {
  const { clock, runs, outputs } = engine(on, { [URL_36]: {} })
  outputs['gh pr view 36'] = `title: FIX\nurl: ${URL_36}\n`
  await $.session.start(start)
  await clock.settle()

  await $.tool.call({ tool: 'Bash', command: 'gh pr view 36' })
  await clock.advance(5_000)
  expect(runs.length).toBe(0)

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await shown(ui, 'desktop')).toEqual([])
  await ui.unmount()
})

test('cuenta los PRs de un script que llama a gh como lista de argumentos', async ($, on) => {
  const url = (repo: string, n: number) => `https://github.com/acme/${repo}/pull/${n}`
  // Como lo hizo una sesión real: un heredoc de Python con subprocess.
  const python = [
    `python3 -I - <<'EOF'`,
    'import subprocess',
    `subprocess.run(['gh','pr','create','-R','acme/web-app','--base','prod'])`,
    'EOF',
  ].join('\n')
  const node = `node -e "require('child_process').spawnSync('gh', ['pr', 'create', '--fill'])"`
  const gh = { [url('web-app', 3)]: {}, [url('local-agent', 10)]: {} }
  const transcript: SessionMessage[] = [
    {
      role: 'assistant',
      text: '',
      toolUses: [
        {
          tool_use_id: 't1',
          tool: 'Bash',
          input: { command: python },
          text: `web-app -> ${url('web-app', 3)}\n`,
        },
      ],
    },
  ]
  const { clock, outputs } = engine(on, gh, transcript)
  outputs[node] = `${url('local-agent', 10)}\n`

  // El de Python sale del transcript al arrancar; el de Node, de la llamada en vivo.
  await $.session.start(start)
  await clock.settle()
  await $.tool.call({ tool: 'Bash', command: node })
  await clock.advance(1)

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await shown(ui, 'desktop')).toEqual(['web-app#3', 'local-agent#10'])
  await ui.unmount()
})

test('cuenta el PR que crea gh api con POST a /pulls, y no los POST a /pulls/N/...', async ($, on) => {
  const url = (n: number) => `https://github.com/acme/web-app/pull/${n}`
  const { clock, outputs } = engine(on, { [url(5)]: {}, [url(9)]: {} })
  const create = 'gh api repos/acme/web-app/pulls -f title=FIX -f head=fix -f base=dev'
  // El cuerpo del PR nuevo nombra otro PR: solo cuenta el del html_url.
  outputs[create] = JSON.stringify({ html_url: url(5), body: `Va después de ${url(4)}` })
  const review = 'gh api -X POST repos/acme/web-app/pulls/9/requested_reviewers -f reviewers[]=ana'
  outputs[review] = JSON.stringify({ html_url: url(9) })
  const list = 'gh api repos/acme/web-app/pulls -X GET -f state=open'
  outputs[list] = JSON.stringify([{ html_url: url(9) }])
  await $.session.start(start)
  await clock.settle()

  for (const command of [create, review, list]) {
    await $.tool.call({ tool: 'Bash', command })
  }
  await clock.advance(1)

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await shown(ui, 'desktop')).toEqual(['web-app#5'])
  await ui.unmount()
})

test('un PR mergeado sigue en la banda, en violeta, y lo avisa', async ($, on) => {
  const gh: Record<string, Gh> = { [URL_36]: { ci: 'SUCCESS', review: 'APPROVED' } }
  const { clock, runs, toasts } = engine(on, gh)
  await $.session.start(start)
  await clock.settle()
  await $.tool.call({ tool: 'Bash', command: CREATE })
  await clock.advance(1)

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /aprobado/ })).toBeDefined()

  gh[URL_36] = { state: 'MERGED' }
  await clock.advance(2 * 60_000)
  expect(runs.length).toBe(2)
  expect(await shown(ui, 'desktop')).toEqual(['deploy-scripts#36'])
  expect(await states(ui, 'desktop')).toEqual(['mergeado:merged'])
  expect(await ui.find({ type: 'Text', text: /aprobado/ })).toBeUndefined()
  expect(toasts).toEqual(['deploy-scripts#36 se mergeó'])
  await ui.unmount()

  // Un mergeado ya no cambia: el refresco de fondo no lo vuelve a consultar.
  await clock.advance(2 * 60_000)
  expect(runs.length).toBe(2)
})

test('un PR cerrado queda en rojo y se sigue mirando por si se reabre', async ($, on) => {
  const gh: Record<string, Gh> = { [URL_36]: {} }
  const { clock, runs, toasts } = engine(on, gh)
  await $.session.start(start)
  await clock.settle()
  await $.tool.call({ tool: 'Bash', command: CREATE })
  await clock.advance(1)

  gh[URL_36] = { state: 'CLOSED' }
  await clock.advance(2 * 60_000)
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await states(ui, surface)).toEqual(['cerrado:error'])
    expect(await shown(ui, surface)).toEqual(['deploy-scripts#36'])
    await ui.unmount()
  }
  expect(toasts).toEqual(['deploy-scripts#36 se cerró'])

  gh[URL_36] = {}
  await clock.advance(2 * 60_000)
  expect(runs.length).toBe(3)
  expect(toasts).toEqual(['deploy-scripts#36 se cerró', 'deploy-scripts#36 se reabrió'])
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await states(ui, 'desktop')).toEqual(['abierto:success'])
  await ui.unmount()
})

test('ordena abiertos, mergeados y cerrados, cada uno con su color', async ($, on) => {
  const url = (repo: string, n: number) => `https://github.com/acme/${repo}/pull/${n}`
  const merged = url('repo-b', 2)
  const closed = url('repo-c', 3)
  const open = url('repo-a', 1)
  const draft = url('repo-d', 4)
  const gh: Record<string, Gh> = {
    [merged]: { state: 'MERGED' },
    [closed]: { state: 'CLOSED' },
    [open]: { ci: 'PENDING' },
    [draft]: { draft: true },
  }
  const { clock, runs } = engine(on, gh, created([merged, closed, open, draft]))
  await $.session.start(start)
  await clock.settle()
  expect(runs.length).toBe(1)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ key: 'toggle' })).toBeUndefined()
    expect(await shown(ui, surface)).toEqual([
      'repo-a#1',
      'repo-d#4',
      'repo-b#2',
      'repo-c#3',
    ])
    expect(await states(ui, surface)).toEqual([
      'abierto:success',
      'borrador:dim',
      'mergeado:merged',
      'cerrado:error',
    ])
    expect((await ui.find({ type: 'Text', text: /CI corriendo/ }))?.props.color).toBe('warning')
    await ui.unmount()
  }
})

test('al reanudar la sesión toma los PRs del transcript', async ($, on) => {
  const transcript: SessionMessage[] = [
    {
      role: 'assistant',
      text: '',
      toolUses: [
        { tool_use_id: 't1', tool: 'Bash', input: { command: CREATE }, text: `${URL_36}\n` },
        { tool_use_id: 't2', tool: 'Bash', input: { command: 'gh pr list' }, text: 'https://github.com/acme/otro/pull/9' },
      ],
    },
  ]
  const { clock, runs } = engine(on, { [URL_36]: {} }, transcript)
  await $.session.start(start)
  await clock.settle()
  expect(runs.length).toBe(1)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await shown(ui, surface)).toEqual(['deploy-scripts#36'])
    await ui.unmount()
  }
})

test('guarda con la conversación cada PR que abre la sesión, y los refrescos no lo tocan', async ($, on) => {
  const writes = keptWrites(on)
  const { clock } = engine(on, { [URL_36]: {} })
  await $.session.start(start)
  await clock.settle()
  await $.tool.call({ tool: 'Bash', command: CREATE })
  await clock.advance(1)
  await clock.advance(2 * 60_000)
  await clock.advance(2 * 60_000)

  // Al arrancar: nada que buscar en el transcript; después, el PR.
  expect(writes).toHaveLength(2)
  for (const write of writes) {
    expect(write.lasts).toBe('transcript')
  }
  expect(writes[1]?.value).toContain(URL_36)
  expect(writes[1]?.value).toContain('"isScanned":true')
})

test('después de una compactación vuelven los PRs guardados con la conversación', async ($, on) => {
  // La conversación compactada ya no tiene el `gh pr create`; lo guardado lo
  // devuelve el motor antes de que arranque la sesión.
  const other = 'https://github.com/acme/otro/pull/5'
  const { clock, runs } = engine(on, { [URL_36]: {}, [other]: {} }, [], '/proj/s1.jsonl')
  // Ya se buscó en todo el transcript: lo que tenga no se vuelve a leer.
  const { reads } = files(on, {
    '/proj/s1.jsonl': `${call('t1', 'Bash', { command: 'gh pr create --repo acme/otro' })}\n${answer('t1', `${other}\n`)}\n`,
  })
  const saved = {
    shape: 'session-prs-opened-1',
    value: {
      prs: [
        { owner: 'acme', repo: 'deploy-scripts', number: 36, url: URL_36 },
        // El transcript se puede editar: lo que no es la URL de un PR se descarta.
        { owner: 'acme', repo: 'x', number: 1, url: 'javascript:alert(1)' },
        'basura',
      ],
      isScanned: true,
      scanVersion: 2,
    },
  }
  on('state.get', (_, e, next) =>
    e.plugin === OPENED.plugin && e.key === OPENED.key
      ? ({ value: { value: saved, version: 1 } } as never)
      : next(e),
  )
  await $.session.start(start)
  await clock.settle()

  expect(reads).toEqual([])
  expect(runs).toHaveLength(1)
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await shown(ui, surface)).toEqual(['deploy-scripts#36'])
    await ui.unmount()
  }
})

test('la primera vez busca los PRs en todo el transcript, también lo que sacó una compactación', async ($, on) => {
  const url = (repo: string, n: number) => `https://github.com/acme/${repo}/pull/${n}`
  const size = (text: string) => new TextEncoder().encode(text).length
  const head = [
    // api-request-blob repite lo que se mandó al modelo: no es la conversación.
    JSON.stringify({
      type: 'api-request-blob',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'blob', name: 'Bash', input: { command: 'gh pr create --repo acme/blob' } }],
      },
    }),
    answer('blob', `${url('blob', 99)}\n`),
    call('t1', 'Bash', { command: 'gh pr create --repo acme/web-app --title "FIX"' }),
  ]
  // El resultado de t1 queda partido entre dos lecturas, por la mitad de la ñ.
  const result = answer('t1', `Creado en la rama ñandú: ${url('web-app', 3)}\n`)
  const tail = [
    call('t2', 'mcp__ccd_pr__bind_pr', { url: url('web-app', 4) }),
    answer('t2', [{ type: 'text', text: 'Vinculado.' }]),
    call('t3', 'Bash', { command: 'gh pr view 7 --repo acme/web-app' }),
    answer('t3', `${url('web-app', 7)}\n`),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary' }),
  ]
  const before = head.map(line => `${line}\n`).join('')
  const filler = (n: number) => row('user', 'x'.repeat(n))
  const cut = size(result.slice(0, result.indexOf('ñ'))) + 1
  const pad = CHUNK - size(before) - size(filler(0)) - 1 - cut
  const main = `${before}${filler(pad)}\n${result}\n${tail.join('\n')}\n`
  const agent = `${call('a1', 'Bash', { command: 'gh pr create --repo acme/agent-repo --fill' })}\n${answer('a1', `${url('agent-repo', 2)}\n`)}\n`
  const gh = { [url('web-app', 3)]: {}, [url('web-app', 4)]: {}, [url('agent-repo', 2)]: {}, [URL_36]: {} }

  const writes = keptWrites(on)
  // Después de la compactación, en la conversación queda solo el último PR.
  const { clock } = engine(on, gh, created([URL_36]), '/proj/s1.jsonl')
  const { reads } = files(on, {
    '/proj/s1.jsonl': main,
    '/proj/s1/subagents/agent-a1.jsonl': agent,
    '/proj/s1/subagents/notas.txt': `gh pr create\n${url('notas', 1)}\n`,
  })
  await $.session.start(start)
  await clock.settle()

  const ofMain = reads.filter(read => read.path === '/proj/s1.jsonl')
  expect(ofMain.map(read => [read.offset, read.length])).toEqual([
    [0, CHUNK],
    [CHUNK, size(main) - CHUNK],
  ])
  expect(ofMain[0]?.text.endsWith('�')).toBe(true)
  expect(reads.map(read => read.path)).not.toContain('/proj/s1/subagents/notas.txt')

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await shown(ui, surface)).toEqual(['web-app#3', 'web-app#4', 'agent-repo#2', 'deploy-scripts#36'])
    await ui.unmount()
  }

  const last = writes.at(-1)
  expect(last?.lasts).toBe('transcript')
  expect(last?.value).toContain('"isScanned":true')
  for (const found of [url('web-app', 3), url('web-app', 4), url('agent-repo', 2), URL_36]) {
    expect(last?.value).toContain(found)
  }

  // Una recarga del mod no lo vuelve a leer.
  await $.session.start(start)
  await clock.settle()
  expect(reads.filter(read => read.path === '/proj/s1.jsonl')).toHaveLength(2)
})

test('si no puede leer el transcript, lo vuelve a buscar al arrancar otra vez', async ($, on) => {
  const url = 'https://github.com/acme/web-app/pull/3'
  const transcript = `${call('t1', 'Bash', { command: 'gh pr create --repo acme/web-app' })}\n${answer('t1', `${url}\n`)}\n`
  const { clock } = engine(on, { [url]: {}, [URL_36]: {} }, created([URL_36]), '/proj/s1.jsonl')
  const disk = files(on, { '/proj/s1.jsonl': transcript })
  disk.fail('EACCES: permission denied')
  await $.session.start(start)
  await clock.settle()

  // Lo que queda en la conversación aparece igual.
  const first = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await shown(first, 'desktop')).toEqual(['deploy-scripts#36'])
  await first.unmount()

  disk.fail(null)
  await $.session.start(start)
  await clock.settle()
  const second = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await shown(second, 'desktop')).toEqual(['deploy-scripts#36', 'web-app#3'])
  await second.unmount()
})

test('si la salida no trae la URL del PR, toma el que la app asocia a la sesión enseguida', async ($, on) => {
  const url = (repo: string, n: number) => `https://github.com/acme/${repo}/pull/${n}`
  const main = lines([
    linked(url('otro', 2), '2026-11-18T14:59:00Z'),
    at(call('t1', 'Bash', { command: 'gh pr create --repo acme/web-app --fill 2>&1 | tail -1' }), '2026-11-18T15:00:00Z'),
    at(answer('t1', GH_TIP), '2026-11-18T15:00:03Z'),
    // Uno que la app ya tenía asociado vuelve en cada turno: no es el nuevo.
    linked(url('otro', 2), '2026-11-18T15:00:04Z'),
    // De otro repo que el del comando, aunque llegue en el lapso.
    linked(url('docs', 5), '2026-11-18T15:00:05Z'),
    linked(url('web-app', 3), '2026-11-18T15:00:08Z'),
    linked(url('web-app', 3), '2026-11-18T15:00:20Z'),
    // Sin repo en el comando, el primero nuevo del lapso.
    at(call('t2', 'Bash', { command: 'gh pr create --fill | tail -1' }), '2026-11-18T15:10:00Z'),
    at(answer('t2', GH_TIP), '2026-11-18T15:10:02Z'),
    linked(url('api', 7), '2026-11-18T15:10:06Z'),
    // Fuera del lapso de cualquier llamada que abre un PR.
    linked(url('web-app', 9), '2026-11-18T15:30:00Z'),
  ])
  const writes = keptWrites(on)
  const { clock } = engine(on, { [url('web-app', 3)]: {}, [url('api', 7)]: {} }, [], '/proj/s1.jsonl')
  files(on, { '/proj/s1.jsonl': main })
  await $.session.start(start)
  await clock.settle()

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await shown(ui, 'desktop')).toEqual(['web-app#3', 'api#7'])
  await ui.unmount()
  const last = writes.at(-1)
  expect(last?.value).toContain('"scanVersion":2')
  expect(last?.value).not.toContain(url('docs', 5))
  expect(last?.value).not.toContain(url('web-app', 9))
})

test('lo que guardó otra versión de la lectura se vuelve a leer una vez, sin perder lo que tenía', async ($, on) => {
  const url = 'https://github.com/acme/web-app/pull/3'
  const main = lines([
    at(call('t1', 'Bash', { command: 'gh pr create --repo acme/web-app --fill | tail -1' }), '2026-11-18T15:00:00Z'),
    at(answer('t1', GH_TIP), '2026-11-18T15:00:03Z'),
    linked(url, '2026-11-18T15:00:08Z'),
  ])
  const writes = keptWrites(on)
  const { clock } = engine(on, { [url]: {}, [URL_36]: {} }, [], '/proj/s1.jsonl')
  const { reads } = files(on, { '/proj/s1.jsonl': main })
  // La lectura anterior no encontró este PR y quedó guardada como hecha.
  const saved = {
    shape: 'session-prs-opened-1',
    value: { prs: [{ owner: 'acme', repo: 'deploy-scripts', number: 36, url: URL_36 }], isScanned: true },
  }
  let isFirst = true
  on('state.get', (_, e, next) => {
    if (isFirst && e.plugin === OPENED.plugin && e.key === OPENED.key) {
      isFirst = false

      return { value: { value: saved, version: 1 } } as never
    }

    return next(e)
  })
  await $.session.start(start)
  await clock.settle()

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await shown(ui, 'desktop')).toEqual(['deploy-scripts#36', 'web-app#3'])
  await ui.unmount()
  const last = writes.at(-1)
  expect(last?.lasts).toBe('transcript')
  expect(last?.value).toContain('"isScanned":true')
  expect(last?.value).toContain('"scanVersion":2')
  expect(last?.value).toContain(URL_36)
  expect(last?.value).toContain(url)

  // Con la versión actual guardada, una recarga no lo vuelve a leer.
  await $.session.start(start)
  await clock.settle()
  expect(reads).toHaveLength(1)
})

test('en vivo, si la salida no trae la URL, después busca el PR que la app asoció a la sesión', async ($, on) => {
  const url = 'https://github.com/acme/web-app/pull/3'
  const command = 'gh pr create --repo acme/web-app --fill 2>&1 | tail -1'
  const { clock, outputs, runs } = engine(on, { [url]: {} }, [], '/proj/s1.jsonl')
  outputs[command] = GH_TIP
  const disk = files(on, { '/proj/s1.jsonl': '' })
  await $.session.start(start)
  await clock.settle()

  // Un comando que no abre PRs no hace volver a leer el transcript.
  await $.tool.call({ tool: 'Bash', command: 'gh pr view 3 --repo acme/web-app' })
  await clock.advance(2 * 60_000)
  expect(disk.reads).toHaveLength(0)

  await $.tool.call({ tool: 'Bash', command })
  // En el transcript quedan la llamada, su resultado y, unos segundos después, el PR asociado.
  disk.put(
    '/proj/s1.jsonl',
    lines([
      at(call('t1', 'Bash', { command }), '2026-11-18T15:02:00Z'),
      at(answer('t1', GH_TIP), '2026-11-18T15:02:03Z'),
      linked(url, '2026-11-18T15:02:08Z'),
    ]),
  )
  await clock.advance(20_000)

  expect(disk.reads).toHaveLength(1)
  expect(runs.at(-1)).toContain(`u0=${url}`)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await shown(ui, 'desktop')).toEqual(['web-app#3'])
  await ui.unmount()
})

test('con /clear la conversación nueva arranca sin los PRs de la anterior', async ($, on) => {
  const writes = keptWrites(on)
  const { clock } = engine(on, { [URL_36]: {} })
  on('session.end', (_, e) => ({ sessionId: e.sessionId }) as never)
  await $.session.start(start)
  await clock.settle()
  await $.tool.call({ tool: 'Bash', command: CREATE })
  await clock.advance(1)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: false } as never)

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await shown(ui, 'desktop')).toEqual([])
  await ui.unmount()
  // No marca ningún transcript como leído: el de la anterior se vuelve a leer al reanudarla.
  const last = writes.at(-1)
  expect(last?.lasts).toBe('transcript')
  expect(last?.value).not.toContain(URL_36)
  expect(last?.value).toContain('"isScanned":false')
})

test('si gh falla, la banda lo avisa y el PR sigue a la vista', async ($, on) => {
  const clock = mock.clock(on, { now: 0 })
  on('process.run', () =>
    ran('', 1, 'HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login'),
  )
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.messages', () => ({ value: [] }))
  on('tool.call', () => ({ result: {}, text: `${URL_36}\n` }) as never)
  await $.session.start(start)
  await clock.settle()
  await $.tool.call({ tool: 'Bash', command: CREATE })
  await clock.advance(1)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const warning = await ui.find({ type: 'Text', text: /HTTP 401/ })
    expect(warning?.text).toContain('Bad credentials')
    expect(warning?.text).not.toContain('gh auth login')
    expect(await shown(ui, surface)).toEqual(['deploy-scripts#36'])
    expect(await ui.find({ type: 'Text', text: /consultando GitHub/ })).toBeDefined()
    expect(await states(ui, surface)).toEqual([
      surface === 'terminal' ? '…:dim' : 'consultando GitHub:dim',
    ])
    expect(await ui.find({ key: 'refresh' })).toBeDefined()
    await ui.unmount()
  }
})

test('cede la banda a una encuesta', async ($, on) => {
  const { clock } = engine(on, { [URL_36]: {} })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine</Text>
  })
  await $.session.start(start)
  await clock.settle()
  await $.tool.call({ tool: 'Bash', command: CREATE })
  await clock.advance(1)

  const ui = await $.ui.mount({
    ...BAND,
    surface: 'desktop',
    props: { ...BAND.props, hasSurvey: true },
  })
  expect((await ui.find({ type: 'Text', text: /engine/ }))?.text).toBe('engine')
  expect(await shown(ui, 'desktop')).toEqual([])
  await ui.unmount()
})

test('con más de cinco PRs muestra cinco y "ver todos" despliega el resto', async ($, on) => {
  const urls = [1, 2, 3, 4, 5, 6].map(n => `https://github.com/acme/repo-${n}/pull/${n}`)
  const gh = Object.fromEntries(urls.map(url => [url, {}]))
  const { clock, runs } = engine(on, gh, created(urls))
  await $.session.start(start)
  await clock.settle()
  expect(runs.length).toBe(1)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ key: 'toggle' }))?.props.label).toBe('ver todos (6)')
    expect((await shown(ui, surface)).length).toBe(5)

    await ui.press({ key: 'toggle' })
    expect((await shown(ui, surface)).length).toBe(6)
    expect((await ui.find({ key: 'toggle' }))?.props.label).toBe('ver menos')

    await ui.press({ key: 'toggle' })
    expect((await shown(ui, surface)).length).toBe(5)
    await ui.unmount()
  }
})

test('lo que guardó una versión anterior no rompe la banda', async ($, on) => {
  on('state.get', () => ({
    value: { value: { prs: [{ url: URL_36 }] }, version: 1 },
  }))

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await shown(ui, 'desktop')).toEqual([])
  await ui.unmount()
})
