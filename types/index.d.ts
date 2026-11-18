/** Estado de los checks del último commit del PR. */
export type PrCi = 'ok' | 'fail' | 'pending' | 'none'

/** Decisión de review del PR. */
export type PrReview = 'approved' | 'changes' | 'required' | 'none'

/** En qué está el PR; `unknown` hasta la primera consulta que lo encuentra. */
export type PrState = 'open' | 'merged' | 'closed' | 'unknown'

/** Un PR tal como sale de la URL que imprimió la tool que lo creó. */
export type PrRef = {
  owner: string
  repo: string
  number: number
  url: string
}

/** Un PR de la sesión con lo último que devolvió GitHub. */
export type Pr = PrRef & {
  title: string
  state: PrState
  isDraft: boolean
  ci: PrCi
  review: PrReview
}

/** Los PRs que abrió la sesión, en el orden en que se crearon. */
export type SessionPrs = {
  prs: Pr[]
  fetchedAt: number | null
  error: string | null
  isRefreshing: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'session-prs': { list: Shaped<SessionPrs>; isExpanded: boolean }
  }
}
