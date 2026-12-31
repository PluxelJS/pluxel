import { stripVTControlCharacters, styleText } from 'node:util'

type StyleName =
  | 'bold'
  | 'dim'
  | 'inverse'
  | 'reset'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'white'
  | 'gray'

type ColorInput = string | number | boolean | null | undefined

export interface ColorFormatter {
  (value: ColorInput): string
  (strings: TemplateStringsArray, ...values: unknown[]): string
}

export interface ColorChain extends ColorFormatter {
  bold: ColorChain
  dim: ColorChain
  inverse: ColorChain
  reset: ColorChain
  red: ColorChain
  green: ColorChain
  yellow: ColorChain
  blue: ColorChain
  magenta: ColorChain
  cyan: ColorChain
  white: ColorChain
  gray: ColorChain
}

const STYLE_NAMES: readonly StyleName[] = [
  'bold',
  'dim',
  'inverse',
  'reset',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'gray',
]

function formatInput(first: ColorInput | TemplateStringsArray, values: unknown[]): string {
  if (Array.isArray(first) && 'raw' in first) {
    let result = ''
    for (let index = 0; index < first.length; index++) {
      result += first[index]
      if (index < values.length)
        result += String(values[index] ?? '')
    }
    return result
  }
  return first === null || first === undefined ? '' : String(first)
}

function createChain(styles: readonly StyleName[]): ColorChain {
  const fn = ((first: ColorInput | TemplateStringsArray, ...values: unknown[]) => {
    const text = formatInput(first, values)
    return styles.length === 0 ? text : styleText([...styles], text)
  }) as ColorChain

  return new Proxy(fn, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && STYLE_NAMES.includes(prop as StyleName))
        return createChain([...styles, prop as StyleName])
      return Reflect.get(target, prop, receiver)
    },
  })
}

const rootChain = createChain([])

export const color = Object.assign(
  Object.fromEntries(STYLE_NAMES.map(name => [name, rootChain[name]])) as Record<StyleName, ColorChain>,
  { strip: stripVTControlCharacters },
)

export default color
