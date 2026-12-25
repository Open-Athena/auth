/** A browser for tests that follow a flow across requests: a cookie jar that takes `Set-Cookie`s and sends them back. */
export class Browser {
  jar = new Map<string, string>()
  constructor(cookies: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(cookies)) this.jar.set(k, v)
  }
  header(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ')
  }
  take(cookies: string[]) {
    for (const c of cookies) {
      const [pair, ...attrs] = c.split(';')
      const [name, ...v] = pair!.split('=')
      const value = v.join('=')
      if (attrs.some(a => a.trim() === 'Max-Age=0') || value === '') this.jar.delete(name!.trim())
      else this.jar.set(name!.trim(), value)
    }
  }
}

export const setCookies = (res: Response): string[] => (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie()
