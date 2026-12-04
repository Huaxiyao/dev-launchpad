/**
 * log-bus.js — 日志环形缓冲 + 事件广播
 *
 * 所有子进程的 stdout/stderr 逐行推入 LogBus；
 * SSE 订阅者与新连接的历史补发都从这里取数。
 */

import { EventEmitter } from 'node:events';

const DEFAULT_CAPACITY = 2000;

export class LogBus extends EventEmitter {
  /**
   * @param {{capacity?: number}} [options]
   */
  constructor(options = {}) {
    super();
    this.setMaxListeners(0);
    this.capacity = Number.isInteger(options.capacity) && options.capacity > 0
      ? options.capacity
      : DEFAULT_CAPACITY;
    /** @type {Array<object>} */
    this.buffer = [];
    this.sequence = 0;
  }

  /**
   * 推入一条日志。
   * @param {{serviceId?: string, stream?: string, level?: string, text?: string}} event
   * @returns {object} 归一化后的事件
   */
  push(event) {
    const normalized = {
      seq: ++this.sequence,
      ts: Date.now(),
      serviceId: event.serviceId || 'system',
      stream: event.stream || 'system',
      level: event.level || (event.stream === 'stderr' ? 'error' : 'info'),
      text: typeof event.text === 'string' ? event.text : String(event.text ?? ''),
    };
    this.buffer.push(normalized);
    if (this.buffer.length > this.capacity) {
      this.buffer.splice(0, this.buffer.length - this.capacity);
    }
    this.emit('log', normalized);
    return normalized;
  }

  /**
   * 取历史日志。
   * @param {{serviceId?: string, limit?: number}} [filter]
   */
  history(filter = {}) {
    const limit = Number.isInteger(filter.limit) && filter.limit > 0 ? filter.limit : this.capacity;
    let items = this.buffer;
    if (filter.serviceId && filter.serviceId !== 'all') {
      items = items.filter((item) => item.serviceId === filter.serviceId);
    }
    return items.slice(-limit);
  }

  /**
   * 清空缓冲。
   * @param {string} [serviceId] 仅清空指定服务
   */
  clear(serviceId) {
    if (!serviceId) {
      this.buffer.length = 0;
      return 0;
    }
    const before = this.buffer.length;
    this.buffer = this.buffer.filter((item) => item.serviceId !== serviceId);
    return before - this.buffer.length;
  }

  /**
   * 订阅日志流。
   * @param {(event: object) => void} listener
   * @returns {() => void} 退订函数
   */
  subscribe(listener) {
    this.on('log', listener);
    return () => this.off('log', listener);
  }

  get size() {
    return this.buffer.length;
  }
}
