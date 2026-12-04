/**
 * sse.js — Server-Sent Events 实时日志通道
 *
 * 握手头遵循 SSE 规范：
 *   Content-Type: text/event-stream
 *   Cache-Control: no-cache
 *   Connection: keep-alive
 *   X-Accel-Buffering: no   （关闭反向代理缓冲，本地虽无代理但保持兼容）
 */

const HEARTBEAT_MS = 15000;
const DEFAULT_HISTORY = 300;

export class SseHub {
  /**
   * @param {{logBus: import('./log-bus.js').LogBus}} options
   */
  constructor(options) {
    this.logBus = options.logBus;
    /** @type {Set<{res: import('node:http').ServerResponse, unsubscribe: Function, heartbeat: NodeJS.Timeout}>} */
    this.clients = new Set();
  }

  get clientCount() {
    return this.clients.size;
  }

  /**
   * 处理一个 SSE 连接请求。
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {{historyLimit?: number, serviceId?: string}} [options]
   */
  handle(req, res, options = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // 关闭 Nagle，减少小包延迟
    if (typeof res.socket?.setNoDelay === 'function') {
      res.socket.setNoDelay(true);
    }

    res.write(': dev-launchpad stream open\n\n');

    // 历史补发，避免新连接看不到此前日志
    const limit = Number.isInteger(options.historyLimit) ? options.historyLimit : DEFAULT_HISTORY;
    const history = this.logBus.history({
      serviceId: options.serviceId,
      limit,
    });
    for (const event of history) {
      this.writeEvent(res, 'log', event);
    }

    const client = { res, unsubscribe: null, heartbeat: null };

    client.unsubscribe = this.logBus.subscribe((event) => {
      if (options.serviceId && options.serviceId !== 'all' && event.serviceId !== options.serviceId) {
        return;
      }
      try {
        this.writeEvent(res, 'log', event);
      } catch {
        /* 写入失败时由 close 事件统一清理 */
      }
    });

    client.heartbeat = setInterval(() => {
      try {
        res.write(':heartbeat\n\n');
      } catch {
        /* noop */
      }
    }, HEARTBEAT_MS);
    if (typeof client.heartbeat.unref === 'function') {
      client.heartbeat.unref();
    }

    const cleanup = () => {
      if (!this.clients.has(client)) return;
      this.clients.delete(client);
      clearInterval(client.heartbeat);
      client.unsubscribe();
    };

    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('error', cleanup);

    this.clients.add(client);
    return client;
  }

  /**
   * 写一条 SSE 事件。
   */
  writeEvent(res, eventName, data) {
    const payload = JSON.stringify(data);
    res.write(`event: ${eventName}\ndata: ${payload}\n\n`);
  }

  /**
   * 广播一条自定义事件（例如服务状态变更）。
   */
  broadcast(eventName, data) {
    for (const client of this.clients) {
      try {
        this.writeEvent(client.res, eventName, data);
      } catch {
        /* noop */
      }
    }
  }

  /**
   * 关闭全部 SSE 连接（总控台退出时调用）。
   */
  closeAll() {
    for (const client of this.clients) {
      try {
        client.res.end();
      } catch {
        /* noop */
      }
      clearInterval(client.heartbeat);
      client.unsubscribe();
    }
    this.clients.clear();
  }
}
