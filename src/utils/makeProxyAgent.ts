import { isIP } from 'node:net';
import { connect as connectTls } from 'node:tls';

import { configService, type Proxy as ProxyConfig } from '@config/env.config';
import { socksConnector, socksDispatcher } from 'fetch-socks';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { Agent, buildConnector, type Dispatcher, Pool, ProxyAgent } from 'undici';

type Proxy = {
  host: string;
  password?: string;
  port: string;
  protocol: string;
  username?: string;
};

class TimedHttpsProxyAgent extends HttpsProxyAgent<string> {
  constructor(
    url: URL,
    private readonly timeoutMs: number,
  ) {
    super(url);
  }

  override connect(...[request, options]: Parameters<HttpsProxyAgent<string>['connect']>) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Proxy CONNECT timed out')), this.timeoutMs).unref();
    const connectOpts = this.connectOpts;
    this.connectOpts = { ...connectOpts, signal: controller.signal };
    try {
      return super.connect(request, options).finally(() => clearTimeout(timer));
    } finally {
      // The agent reads connectOpts synchronously when it creates each socket.
      this.connectOpts = connectOpts;
    }
  }
}

class TimedSocksProxyAgent extends SocksProxyAgent {
  override async connect(...[request, options]: Parameters<SocksProxyAgent['connect']>) {
    const socket = await super.connect(request, { ...options, secureEndpoint: false });
    // The native handshake timeout also enables an idle timeout on the tunnel.
    socket.setTimeout(0);
    if (!options.secureEndpoint) return socket;

    const { host, ...tlsOptions } = options;
    const servername = options.servername === undefined && host && !isIP(host) ? host : options.servername;
    const tlsSocket = connectTls({ ...tlsOptions, port: undefined, path: undefined, servername, socket });
    tlsSocket.once('error', () => {
      request.destroy();
      socket.destroy();
    });
    return tlsSocket;
  }
}

class TimedProxyPool extends Pool {
  constructor(
    origin: URL,
    options: Pool.Options,
    private readonly timeoutMs: number,
  ) {
    super(origin, options);
  }

  override connect<T = null>(options: Dispatcher.ConnectOptions<T>): Promise<Dispatcher.ConnectData<T>>;
  override connect<T = null>(
    options: Dispatcher.ConnectOptions<T>,
    callback: (error: Error | null, data: Dispatcher.ConnectData<T>) => void,
  ): void;
  override connect<T = null>(
    options: Dispatcher.ConnectOptions<T>,
    callback?: (error: Error | null, data: Dispatcher.ConnectData<T>) => void,
  ) {
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal instanceof AbortSignal ? AbortSignal.any([options.signal, deadline]) : deadline;
    const timedOptions = { ...options, signal };
    // Pool inherits Dispatcher.connect at runtime, but its declaration fixes opaque to null.
    const connect = (super.connect as Dispatcher['connect']).bind(this);
    if (callback) return connect(timedOptions, callback);
    return connect(timedOptions);
  }
}

function selectProxyAgent(proxyUrl: string): HttpsProxyAgent<string> | SocksProxyAgent {
  const url = new URL(proxyUrl);
  const timeout = configService.get<ProxyConfig>('PROXY').CONNECT_TIMEOUT_MS;

  // NOTE: The following constants are not used in the function but are defined for clarity.
  // When a proxy URL is used to build the URL object, the protocol returned by procotol's property contains a `:` at
  // the end so, we add the protocol constants without the `:` to avoid confusion.
  const PROXY_HTTP_PROTOCOL = 'http:';
  const PROXY_SOCKS_PROTOCOL = 'socks:';
  const PROXY_SOCKS5_PROTOCOL = 'socks5:';

  switch (url.protocol) {
    case PROXY_HTTP_PROTOCOL:
      return timeout ? new TimedHttpsProxyAgent(url, timeout) : new HttpsProxyAgent(url);
    case PROXY_SOCKS_PROTOCOL:
    case PROXY_SOCKS5_PROTOCOL: {
      let urlSocks = '';

      if (url.username && url.password) {
        urlSocks = `socks://${url.username}:${url.password}@${url.hostname}:${url.port}`;
      } else {
        urlSocks = `socks://${url.hostname}:${url.port}`;
      }

      return timeout ? new TimedSocksProxyAgent(urlSocks, { timeout }) : new SocksProxyAgent(urlSocks);
    }
    default:
      throw new Error(`Unsupported proxy protocol: ${url.protocol}`);
  }
}

export function makeProxyAgent(proxy: Proxy | string): HttpsProxyAgent<string> | SocksProxyAgent {
  if (typeof proxy === 'string') {
    return selectProxyAgent(proxy);
  }

  const { host, password, port, protocol, username } = proxy;
  let proxyUrl = `${protocol}://${host}:${port}`;

  if (username && password) {
    proxyUrl = `${protocol}://${username}:${password}@${host}:${port}`;
  }

  return selectProxyAgent(proxyUrl);
}

export function makeProxyAgentUndici(proxy: Proxy | string): ProxyAgent {
  const timeout = configService.get<ProxyConfig>('PROXY').CONNECT_TIMEOUT_MS;
  let proxyUrl: string;
  let protocol: string;

  if (typeof proxy === 'string') {
    const url = new URL(proxy);
    protocol = url.protocol.replace(':', '');
    proxyUrl = proxy;
  } else {
    const { host, password, port, protocol: proto, username } = proxy;
    protocol = (proto || 'http').replace(':', '');

    if (protocol === 'socks') {
      protocol = 'socks5';
    }

    const auth = username && password ? `${username}:${password}@` : '';
    proxyUrl = `${protocol}://${auth}${host}:${port}`;
  }

  protocol = protocol.toLowerCase();

  const PROXY_HTTP_PROTOCOL = 'http';
  const PROXY_HTTPS_PROTOCOL = 'https';
  const PROXY_SOCKS4_PROTOCOL = 'socks4';
  const PROXY_SOCKS5_PROTOCOL = 'socks5';

  switch (protocol) {
    case PROXY_HTTP_PROTOCOL:
    case PROXY_HTTPS_PROTOCOL:
      return timeout
        ? new ProxyAgent({
            uri: proxyUrl,
            clientFactory: (origin, options) => new TimedProxyPool(origin, options, timeout),
          })
        : new ProxyAgent(proxyUrl);

    case PROXY_SOCKS4_PROTOCOL:
    case PROXY_SOCKS5_PROTOCOL: {
      let type: 4 | 5 = 5;

      if (PROXY_SOCKS4_PROTOCOL === protocol) type = 4;

      const url = new URL(proxyUrl);

      const socksProxy = {
        type: type,
        host: url.hostname,
        port: Number(url.port),
        userId: url.username || undefined,
        password: url.password || undefined,
      };
      if (!timeout) return socksDispatcher(socksProxy);

      const connectSocks = socksConnector(socksProxy, { timeout });
      const connectEndpoint = buildConnector({});
      return new Agent({
        connect: (options, callback) => {
          if (options.protocol !== 'https:') return connectSocks(options, callback);

          // Keep the destination TLS handshake on its original timeout.
          connectSocks({ ...options, protocol: 'http:', port: options.port || '443' }, (...[error, socket]) => {
            if (error !== null) return callback(error, null);
            connectEndpoint({ ...options, httpSocket: socket }, callback);
          });
        },
      });
    }

    default:
      throw new Error(`Unsupported proxy protocol: ${protocol}`);
  }
}
