# session-prs

Mod para [Claude Code](https://claude.com/claude-code): muestra arriba del prompt los pull requests que abrió la sesión, con su estado, su CI y su review.

```
[abierto]   web-app#12         FIX: el botón de guardar no respondía    ✗ CI fallando   ↻
[borrador]  deploy-scripts#36  MOD: script de deploy por etapas
[mergeado]  local-agent#7      ADD: reintentos al subir resultados
```

## Qué hace

- **Solo los PRs de la sesión.** Toma los que la sesión abre con `gh pr create` (también desde un script que llama a `gh` con una lista de argumentos) o con `gh api` por POST a `repos/<owner>/<repo>/pulls`, con una herramienta MCP que crea un PR o con `bind_pr` de la app desktop. Si la salida no trae la URL del PR (por ejemplo, recortada con `tail`), toma el PR que la app desktop asocia a la sesión en el minuto siguiente, del repo que nombra el comando si nombra alguno.
- **Sobrevive a las compactaciones.** La lista se guarda con la conversación: vuelve al reanudar la sesión, en un fork y después de una compactación. Una sesión que no la tiene guardada la arma una vez, leyendo su transcript entero, y lo mismo cuando cambia la forma de leerlo.
- **Estado a la vista.** Cada PR lleva el ícono de GitHub de su estado (abierto, borrador, mergeado o cerrado), el link `repo#N`, el título y, mientras está abierto, el CI y la review.
- **Nada desaparece.** Los mergeados y los cerrados quedan en la banda, debajo de los abiertos, y un aviso cuenta cada cambio de estado. Con más de cinco PRs, el resto queda detrás de "ver todos".
- **Una consulta para todos.** Lee GitHub con una sola llamada (`gh api graphql`) cada 2 minutos, después de cada turno y cuando tocás `↻`. Si todos los PRs están mergeados, no consulta.
- **Por superficie.** En la app desktop el link es como los del chat: abre el PR donde la app abre sus links y muestra su ficha al pasar el mouse. En la terminal es un link común y el estado va como palabra en color.

No agrega nada al contexto del modelo: solo dibuja en pantalla.

## Requisitos

- Claude Code con soporte de mods. Probado con la versión 2.1.335.
- [`gh`](https://cli.github.com/) instalado y con sesión iniciada (`gh auth login`). El mod consulta el estado de los PRs con tu usuario de GitHub.

## Instalación

En el prompt de una sesión de terminal:

```
/plugin install session-prs --marketplace Raudcu/session-prs
```

Desde una shell:

```
claude plugin install session-prs --marketplace Raudcu/session-prs
```

En la app desktop, donde `/plugin` no corre: clic en **+** al lado del prompt, después **Plugins**, **Add marketplace** con `Raudcu/session-prs` y **Add plugin**.

Al instalar pregunta si agregar el marketplace (`y`) y en qué alcance instalarlo; el de usuario lo deja activo en todas las sesiones.

## Desarrollo

```
claude plugin validate .
claude plugin test .
```

El código está en [`hooks/`](hooks/): [`register.tsx`](hooks/register.tsx) dibuja la banda y consulta GitHub, y [`detect.ts`](hooks/detect.ts) reconoce las llamadas que abren un PR, en vivo y en el transcript. Los tests están en [`tests/`](tests/).

## Licencia

[MIT](LICENSE).
