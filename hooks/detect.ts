import type { PrRef } from '../types'

// Lo que abre un PR: `gh pr create` por Bash, o una tool MCP que lo crea o lo
// asocia a la sesión. De lo que devuelven se toman las URLs de PR. El comando
// cuenta también como lista de argumentos de un script: ['gh','pr','create']
// en Python, spawn('gh', ['pr', 'create']) en Node. También `gh api` con POST
// a repos/<o>/<r>/pulls, con la ruta cortada ahí: /pulls/N/reviews no cuenta.
const GH_PR_CREATE = /\bgh[\s'",([]+pr[\s'",([]+create\b/
const GH_API = /\bgh\s+api\b/
const PULLS_PATH = /(?:^|[\s'"/])repos\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pulls(?=[\s'"?]|$)/
const GH_API_GET = /(?:-X|--method)[\s=]*['"]?GET\b/i
const GH_API_POST = /(?:-X|--method)[\s=]*['"]?POST\b|\s(?:-[fF]|--field|--raw-field|--input)\b/
const OPENS_PR_TOOL = /create_?pull_?request|bind_pr/i
const PR_URL = /https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)/g
// El repo de --repo o -R, cuando va escrito; con una variable no se sabe.
const REPO_FLAG = /(?:--repo[=\s]+|\s-R\s+)['"]?([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)/g

// En el transcript el comando va escapado como JSON: para decidir si vale la
// pena parsear una fila alcanza con que nombre alguna de estas palabras.
const MAY_OPEN = /create|pulls|bind_pr/i
// Las filas que no son mensajes de la conversación empiezan por su tipo; entre
// ellas, api-request-blob, que repite lo que se le mandó al modelo.
const NOT_A_MESSAGE = /^\{"type":"(?!assistant"|user")/
// La fila con que la app asocia un PR a la sesión. La repite en cada turno, con
// la hora de ese turno: vale la primera de cada PR.
const PR_LINK_ROW = /^\{"type":"pr-link"/
// Cuánto después del resultado de una llamada que abre un PR sin traer su URL
// (una salida recortada con tail, por ejemplo) la app puede asociarle ese PR a
// la sesión: en los transcripts tarda de 0,3 a 30 s.
const LINK_WINDOW_MS = 60_000

type Call = { tool: string; input: Readonly<Record<string, unknown>>; at: number }

/** Una llamada que abre un PR y no trajo su URL: el lapso en que la app puede asociarlo y los repos que nombra. */
type Unresolved = { since: number; until: number; repos: ReadonlySet<string> }

/** La primera vez que la app asoció un PR a la sesión. */
type Link = { ref: PrRef; at: number }

/** Lo que lee el transcript: los trozos en orden y, al final, los PRs que abrió. */
export type TranscriptScan = {
  push: (text: string) => void
  end: () => PrRef[]
}

/** Las URLs de PR que devolvió una llamada que abre un PR; ninguna si no lo abre. */
export function prsOfCall(
  tool: string,
  input: Readonly<Record<string, unknown>>,
  text: string | undefined,
): PrRef[] {
  if (text === undefined) {
    return []
  }
  if (tool === 'Bash') {
    const command = input.command
    if (typeof command !== 'string') {
      return []
    }
    if (GH_PR_CREATE.test(command)) {
      return prsIn(text)
    }

    return createdByApi(command, text)
  }

  return OPENS_PR_TOOL.test(tool) ? prsIn(`${JSON.stringify(input)}\n${text}`) : []
}

/** Si la llamada es de las que abren un PR, haya traído o no su URL. */
export function opensPr(tool: string, input: Readonly<Record<string, unknown>>): boolean {
  if (tool !== 'Bash') {
    return OPENS_PR_TOOL.test(tool)
  }
  const command = input.command

  return typeof command === 'string' && (GH_PR_CREATE.test(command) || isApiCreate(command))
}

function isApiCreate(command: string): boolean {
  return GH_API.test(command) && !GH_API_GET.test(command) && GH_API_POST.test(command) && PULLS_PATH.test(command)
}

/** El PR que creó un `gh api` POST a /pulls: la primera URL de ese repo en la salida (html_url). */
function createdByApi(command: string, text: string): PrRef[] {
  if (!isApiCreate(command)) {
    return []
  }
  const path = PULLS_PATH.exec(command)
  if (path === null) {
    return []
  }
  const same = prsIn(text).find(
    (pr) => pr.owner.toLowerCase() === path[1]?.toLowerCase() && pr.repo.toLowerCase() === path[2]?.toLowerCase(),
  )

  return same === undefined ? [] : [same]
}

/** Los repos que nombra la llamada (--repo, -R, la ruta de gh api o los campos de la tool), en minúsculas. */
function reposOf(tool: string, input: Readonly<Record<string, unknown>>): Set<string> {
  const repos = new Set<string>()
  if (tool === 'Bash') {
    const command = typeof input.command === 'string' ? input.command : ''
    for (const [, owner = '', repo = ''] of command.matchAll(REPO_FLAG)) {
      repos.add(`${owner}/${repo}`.toLowerCase())
    }
    const path = PULLS_PATH.exec(command)
    if (path !== null) {
      repos.add(`${path[1]}/${path[2]}`.toLowerCase())
    }
  } else if (typeof input.owner === 'string' && typeof input.repo === 'string') {
    repos.add(`${input.owner}/${input.repo}`.toLowerCase())
  }

  return repos
}

export function prsIn(text: string): PrRef[] {
  const found = new Map<string, PrRef>()
  for (const match of text.matchAll(PR_URL)) {
    const [, owner = '', repo = '', digits = ''] = match
    const url = `https://github.com/${owner}/${repo}/pull/${digits}`
    found.set(keyOf(url), { owner, repo, number: Number(digits), url })
  }

  return [...found.values()]
}

export function keyOf(url: string): string {
  return url.toLowerCase()
}

/**
 * Los PRs que abrió una conversación, leída de su transcript (JSONL) por trozos:
 * cada llamada que puede abrir uno, juntada con su resultado por el id. Un trozo
 * puede cortar una fila; el resto se completa con el siguiente. Si el resultado
 * no trae la URL, vale el PR que la app asoció a la sesión enseguida.
 */
export function transcriptScan(): TranscriptScan {
  const calls = new Map<string, Call>()
  const found = new Map<string, PrRef>()
  const unresolved: Unresolved[] = []
  const links = new Map<string, Link>()
  let rest = ''

  const link = (line: string) => {
    const row = parseRow(line)
    const at = timeOf(row?.timestamp)
    const [ref] = typeof row?.prUrl === 'string' ? prsIn(row.prUrl) : []
    if (ref !== undefined && !Number.isNaN(at) && !links.has(keyOf(ref.url))) {
      links.set(keyOf(ref.url), { ref, at })
    }
  }

  const take = (line: string) => {
    if (PR_LINK_ROW.test(line)) {
      link(line)

      return
    }
    if (NOT_A_MESSAGE.test(line)) {
      return
    }
    const mayCall = line.includes('"tool_use"') && MAY_OPEN.test(line)
    const mayAnswer =
      calls.size > 0 && line.includes('"tool_result"') && [...calls.keys()].some(id => line.includes(id))
    if (!mayCall && !mayAnswer) {
      return
    }
    const row = parseRow(line)
    if (row === null) {
      return
    }

    for (const block of blocksOf(row)) {
      if (row.type === 'assistant' && block.type === 'tool_use') {
        if (typeof block.id === 'string' && typeof block.name === 'string') {
          const input = isRecord(block.input) ? block.input : {}
          calls.set(block.id, { tool: block.name, input, at: timeOf(row.timestamp) })
        }
      }
      if (row.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const call = calls.get(block.tool_use_id)
        if (call === undefined) {
          continue
        }
        calls.delete(block.tool_use_id)
        const refs = prsOfCall(call.tool, call.input, textOf(block.content))
        for (const ref of refs) {
          if (!found.has(keyOf(ref.url))) {
            found.set(keyOf(ref.url), ref)
          }
        }
        if (refs.length === 0 && opensPr(call.tool, call.input) && !Number.isNaN(call.at)) {
          const answered = timeOf(row.timestamp)
          unresolved.push({
            since: call.at,
            until: (Number.isNaN(answered) ? call.at : answered) + LINK_WINDOW_MS,
            repos: reposOf(call.tool, call.input),
          })
        }
      }
    }
  }

  return {
    push: text => {
      const lines = (rest + text).split('\n')
      rest = lines.pop() ?? ''
      lines.forEach(take)
    },
    end: () => {
      take(rest)
      rest = ''

      // Cada llamada sin URL se queda con el primer PR que la app asoció en su
      // lapso, del repo que nombra si nombra alguno. Uno que ya trajo otra
      // llamada no cuenta.
      const ordered = [...links.values()].sort((a, b) => a.at - b.at)
      for (const call of unresolved) {
        const match = ordered.find(({ ref, at }) =>
          at >= call.since &&
          at <= call.until &&
          !found.has(keyOf(ref.url)) &&
          (call.repos.size === 0 || call.repos.has(`${ref.owner}/${ref.repo}`.toLowerCase())),
        )
        if (match !== undefined) {
          found.set(keyOf(match.ref.url), match.ref)
        }
      }

      return [...found.values()]
    },
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseRow(line: string): Record<string, unknown> | null {
  try {
    const row: unknown = JSON.parse(line)

    return isRecord(row) ? row : null
  } catch {
    return null
  }
}

function timeOf(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN
}

function blocksOf(row: Record<string, unknown>): Record<string, unknown>[] {
  const content = isRecord(row.message) ? row.message.content : undefined

  return Array.isArray(content) ? content.filter(isRecord) : []
}

/** El texto de un resultado: tal cual, o sus bloques de texto juntos. */
function textOf(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return ''
  }

  return content
    .filter(isRecord)
    .map(block => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('\n')
}
