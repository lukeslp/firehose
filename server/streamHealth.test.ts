import { describe, expect, it, vi } from 'vitest';
import { STREAM_STALL_MS, streamRestartReason } from './streamHealth';
import { FirehoseService } from './firehose';

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: class extends EventEmitter { close() {} } };
});

describe('stream health', () => {
  it.each(['ECONNREFUSED', 'ECONNRESET'])('keeps serving stats and reconnects after %s', code => {
    vi.useFakeTimers();
    const service = new FirehoseService();
    try {
      service.start();
      const upstream = service['ws']!;
      if (code === 'ECONNRESET') upstream.emit('open');
      expect(() => upstream.emit('error', new Error(code))).not.toThrow();
      upstream.emit('close');
      expect(service.getStats()).toMatchObject({ running: true, connected: false });
      vi.advanceTimersByTime(5000);
      expect(service['ws']).toBeTruthy();
      expect(service['ws']).not.toBe(upstream);
    } finally {
      service.stop();
      vi.useRealTimers();
    }
  });

  it('expires timestamps during ingestion without stats requests', () => {
    vi.useFakeTimers();
    try {
      const service = new FirehoseService();
      const post = Buffer.from(JSON.stringify({ kind: 'commit', commit: { operation: 'create', record: { text: 'hello' } } }));
      service['handleMessage'](post);
      vi.setSystemTime(Date.now() + 60_001);
      service['handleMessage'](post);
      expect(service['postsLastMinute']).toEqual([Date.now()]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restarts an open socket that has been silent past the stall window', () => {
    expect(streamRestartReason(true, false, 0, STREAM_STALL_MS)).toBeNull();
    expect(streamRestartReason(true, false, 0, STREAM_STALL_MS + 1)).toBe('silent');
  });

  it('restarts a connection attempt that never opens', () => {
    expect(streamRestartReason(false, false, 0, STREAM_STALL_MS + 1)).toBe('stuck connecting');
  });

  it('leaves a pending reconnect alone', () => {
    expect(streamRestartReason(false, true, 0, STREAM_STALL_MS * 10)).toBeNull();
  });
});
