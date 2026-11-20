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

/** El motor debajo del mod: GitHub, el transcript y las tools, en memoria. */
function engine(on: On, gh: Record<string, Gh>, transcript: SessionMessage[] = []) {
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
