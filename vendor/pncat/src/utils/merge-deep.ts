export interface MergeDeepOptions {
  arrayMerge?: (target: any[], source: any[]) => any[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null)
    return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isMergeable(value: unknown): boolean {
  return Array.isArray(value) || isPlainObject(value)
}

function cloneValue<T>(value: T, options?: MergeDeepOptions): T {
  if (Array.isArray(value))
    return value.map(item => cloneValue(item, options)) as T
  if (isPlainObject(value))
    return mergeObject({}, value, options) as T
  return value
}

function mergeObject(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  options?: MergeDeepOptions,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}

  for (const key of Object.keys(target)) {
    if (key === '__proto__')
      continue
    result[key] = cloneValue(target[key], options)
  }

  for (const key of Object.keys(source)) {
    if (key === '__proto__')
      continue
    const sourceValue = source[key]
    if (Object.hasOwn(target, key) && isMergeable(target[key]) && isMergeable(sourceValue))
      result[key] = mergeValues(target[key], sourceValue, options)
    else
      result[key] = cloneValue(sourceValue, options)
  }

  return result
}

function mergeValues(target: unknown, source: unknown, options?: MergeDeepOptions): unknown {
  const targetIsArray = Array.isArray(target)
  const sourceIsArray = Array.isArray(source)

  if (targetIsArray && sourceIsArray) {
    if (options?.arrayMerge)
      return options.arrayMerge(target, source)
    return [
      ...target.map(item => cloneValue(item, options)),
      ...source.map(item => cloneValue(item, options)),
    ]
  }

  if (targetIsArray !== sourceIsArray)
    return cloneValue(source, options)

  if (isPlainObject(target) && isPlainObject(source))
    return mergeObject(target, source, options)

  return cloneValue(source, options)
}

export function mergeDeep<T>(
  target: Partial<T>,
  source: Partial<T>,
  options?: MergeDeepOptions,
): T {
  return mergeValues(target, source, options) as T
}

export function mergeDeepAll<T>(
  objects: readonly Partial<T>[],
  options?: MergeDeepOptions,
): T {
  if (objects.length === 0)
    return {} as T
  return objects.reduce<unknown>(
    (prev, next) => mergeValues(prev, next, options),
    {},
  ) as T
}
