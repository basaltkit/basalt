// proxy-addr ships no types; only what the adapter uses.
declare module 'proxy-addr' {
  type Trust = (address: string, hop: number) => boolean
  interface ProxyAddr {
    (request: { headers: Record<string, unknown>; socket?: { remoteAddress?: string }; connection?: { remoteAddress?: string } }, trust: Trust): string
    compile(value: string | readonly string[]): Trust
  }
  const proxyaddr: ProxyAddr
  export default proxyaddr
}
