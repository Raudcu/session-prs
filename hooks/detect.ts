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

// En el transcript el comando va escapado como JSON: para decidir si vale la
// pena parsear una fila alcanza con que nombre alguna de estas palabras.
const MAY_OPEN = /create|pulls|bind_pr/i
// Las filas que no son mensajes de la conversación empiezan por su tipo; entre
// ellas, api-request-blob, que repite lo que se le mandó al modelo.
const NOT_A_MESSAGE = /^\{"type":"(?!assistant"|user")/

type Call = { tool: string; input: Readonly<Record<string, unknown>> }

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

/** El PR que creó un `gh api` POST a /pulls: la primera URL de ese repo en la salida (html_url). */
function createdByApi(command: string, text: string): PrRef[] {
  if (!GH_API.test(command) || GH_API_GET.test(command) || !GH_API_POST.test(command)) {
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
 * puede cortar una fila; el resto se completa con el siguiente.
 */
export function transcriptScan(): TranscriptScan {
  const calls = new Map<string, Call>()
  const found = new Map<string, PrRef>()
  let rest = ''

  const take = (line: string) => {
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
          calls.set(block.id, { tool: block.name, input: isRecord(block.input) ? block.input : {} })
        }
      }
      if (row.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const call = calls.get(block.tool_use_id)
        if (call === undefined) {
          continue
        }
        calls.delete(block.tool_use_id)
        for (const ref of prsOfCall(call.tool, call.input, textOf(block.content))) {
          if (!found.has(keyOf(ref.url))) {
            found.set(keyOf(ref.url), ref)
          }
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
