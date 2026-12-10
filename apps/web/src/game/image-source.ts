/** Resolve only known fixtures and same-origin static artwork paths. */
export function imageSource(value: string, origin: string): string | null {
  if (value === 'fixture://original-landscape') return '/original-landscape.svg'
  if (value === 'fixture://hoi-an-generated') return '/sao-beach.jpg'
  try {
    if (/%|\\/.test(value) || /(^|\/)\.{1,2}(\/|$)/.test(value)) return null
    const url = new URL(value, origin)
    if (
      url.origin !== origin ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/(?!api(?:\/|$))(?:[a-z0-9_-]+\/)*[a-z0-9_.-]+\.(?:png|jpe?g|webp|gif|avif|svg)$/i.test(
        url.pathname,
      )
    )
      return null
    return url.pathname
  } catch {
    return null
  }
}
