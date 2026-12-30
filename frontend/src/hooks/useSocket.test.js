import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { io } from 'socket.io-client';
import { useSocket } from './useSocket';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const apiUrl = 'http://localhost:8080';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('useSocket', () => {
  it('opens a socket only in a room and disconnects when leaving', async () => {
    const handlers = new Map();
    const socket = {
      on: vi.fn((event, handler) => handlers.set(event, handler)),
      disconnect: vi.fn(() => handlers.get('disconnect')?.('io client disconnect')),
    };
    io.mockReturnValue(socket);
    const getToken = vi.fn().mockResolvedValue('token');
    const { result, rerender } = renderHook(
      ({ roomId }) => useSocket(apiUrl, getToken, roomId),
      { initialProps: { roomId: null } }
    );

    expect(getToken).not.toHaveBeenCalled();
    expect(io).not.toHaveBeenCalled();

    await act(async () => rerender({ roomId: 'watch-party' }));
    expect(io).toHaveBeenCalledOnce();
    act(() => handlers.get('connect')());
    expect(result.current.connected).toBe(true);

    rerender({ roomId: null });
    expect(socket.disconnect).toHaveBeenCalledOnce();
    expect(result.current.socketRef.current).toBeNull();
    expect(result.current.connected).toBe(false);
    expect(getToken).toHaveBeenCalledOnce();
  });

  it('ignores a token that arrives after leaving the room', async () => {
    let resolveToken;
    const getToken = () => new Promise(resolve => { resolveToken = resolve; });
    const { rerender } = renderHook(
      ({ roomId }) => useSocket(apiUrl, getToken, roomId),
      { initialProps: { roomId: 'watch-party' } }
    );

    rerender({ roomId: null });
    await act(async () => resolveToken('late-token'));

    expect(io).not.toHaveBeenCalled();
  });
});
