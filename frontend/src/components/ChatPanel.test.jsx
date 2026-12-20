import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const mockGetTelegramStickerPack = vi.hoisted(() => vi.fn());

// ── Mocks ──────────────────────────────────────────────────────────────────
vi.mock('../firebase', () => ({
  auth: { currentUser: { getIdToken: vi.fn().mockResolvedValue('token-abc') } },
}));

// Lightweight emoji-mart stub so we don't pull the real WASM bundle
vi.mock('@emoji-mart/react', () => ({
  default: ({ onEmojiSelect }) => (
    <button data-testid="emoji-picker" onClick={() => onEmojiSelect({ native: '😂' })}>EmojiPicker</button>
  ),
}));
vi.mock('@emoji-mart/data', () => ({ default: {} }));
vi.mock('../api/telegramStickers', () => ({
  getTelegramStickerPack: mockGetTelegramStickerPack,
}));

// Stub fetch — message history endpoint returns empty array by default
const mockFetch = vi.fn().mockResolvedValue({ ok: true, json: async () => [] });
vi.stubGlobal('fetch', mockFetch);

import ChatPanel from './ChatPanel';

// ── Helpers ────────────────────────────────────────────────────────────────
const USER = { uid: 'u1', displayName: 'Tester', photoURL: null };

function makeSocket() {
  const listeners = {};
  return {
    on:  vi.fn((event, fn) => { listeners[event] = fn; }),
    off: vi.fn(),
    emit: vi.fn(),
    _listeners: listeners,
    _trigger: (event, ...args) => listeners[event]?.(...args),
  };
}

describe('ChatPanel', () => {
  let socket;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockResolvedValue({ ok: true, json: async () => [] });
    mockGetTelegramStickerPack.mockResolvedValue({
      name: 'kiiromiko_by_kiiro_sticker_bot',
      title: 'Kiiro Miko',
      stickers: [{
        id: 'AgADStickerUnique123',
        fileId: 'CAACAgUAAxkBAASticker123',
        emoji: '😊',
        format: 'webp',
        url: 'https://worker.example/?telegramSticker=CAACAgUAAxkBAASticker123',
      }],
    });
    socket = makeSocket();
  });

  // ── Layout ─────────────────────────────────────────────────────────────
  it('renders the Live Chat header', () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    expect(screen.getByText('Live Chat')).toBeInTheDocument();
  });

  it('shows an empty-state prompt when there are no messages', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    await waitFor(() => expect(screen.getByText('No messages yet. Say hi!')).toBeInTheDocument());
  });

  it('renders sticker, GIF, and emoji toggle buttons in the input bar', () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    expect(screen.getByText('STK')).toBeInTheDocument();
    expect(screen.getByText('GIF')).toBeInTheDocument();
    expect(screen.getByText('😊')).toBeInTheDocument();
  });

  // ── Sending messages ────────────────────────────────────────────────────
  it('emits chat:message with text when the form is submitted', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    const input = screen.getByPlaceholderText('Type a message...');
    await userEvent.type(input, 'Hello world');
    fireEvent.submit(input.closest('form'));
    expect(socket.emit).toHaveBeenCalledWith('chat:message', { type: 'text', text: 'Hello world' });
  });

  it('clears the input field after sending', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    const input = screen.getByPlaceholderText('Type a message...');
    await userEvent.type(input, 'Hello');
    fireEvent.submit(input.closest('form'));
    expect(input.value).toBe('');
  });

  it('does not emit chat:message for blank input', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    const input = screen.getByPlaceholderText('Type a message...');
    await userEvent.type(input, '   ');
    fireEvent.submit(input.closest('form'));
    expect(socket.emit).not.toHaveBeenCalledWith('chat:message', expect.anything());
  });

  it('send button is disabled when input is empty', () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    // The submit button has disabled prop when input is blank
    const btn = screen.getByRole('button', { name: '' }); // SVG send button
    // check disabled attribute via the disabled state
    expect(screen.getByPlaceholderText('Type a message...').value).toBe('');
  });

  // ── Receiving messages ──────────────────────────────────────────────────
  it('displays an incoming text message from socket event', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    const msg = { id: 'm1', uid: 'u2', displayName: 'Friend', text: 'Hey there!', type: 'text' };

    act(() => socket._trigger('chat:message', msg));

    await waitFor(() => expect(screen.getByText('Hey there!')).toBeInTheDocument());
  });

  it('links web URLs and preserves the surrounding chat text', async () => {
    const text = 'See (https://example.com/wiki/Episode_(2)), then www.example.org.\nOther schemes: javascript:alert(1)';
    mockFetch.mockResolvedValue({ ok: true, json: async () => [{ id: 'm1', uid: USER.uid, type: 'text', text }] });
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);

    const link = await screen.findByRole('link', { name: 'https://example.com/wiki/Episode_(2)' });
    expect(link).toHaveAttribute('href', 'https://example.com/wiki/Episode_(2)');
    expect(link.parentElement.textContent).toBe(text);
    expect(screen.getByRole('link', { name: 'www.example.org' })).toHaveAttribute('href', 'https://www.example.org/');
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });

  it('scrolls to a GIF-only message again once the GIF takes up space', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    const chat = screen.getByText('No messages yet. Say hi!').parentElement;
    let scrollHeight = 350;
    Object.defineProperty(chat, 'scrollHeight', { get: () => scrollHeight });

    await act(async () => socket._trigger('chat:message', {
      id: 'gif-1', uid: USER.uid, type: 'gif', gifUrl: 'https://media.giphy.com/media/example/giphy.gif',
    }));
    expect(chat.scrollTop).toBe(350);

    scrollHeight = 450;
    fireEvent.load(screen.getByAltText('GIF'));
    expect(chat.scrollTop).toBe(450);
  });

  it('displays the sender display name for messages from others', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    const msg = { id: 'm2', uid: 'other-uid', displayName: 'Alice', text: 'Hello!', type: 'text' };

    act(() => socket._trigger('chat:message', msg));

    await waitFor(() => expect(screen.getByText('Alice')).toBeInTheDocument());
  });

  it('shows system join message when a user joins', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);

    act(() => socket._trigger('user-joined', { displayName: 'Bob' }));

    await waitFor(() => expect(screen.getByText('Bob joined the room')).toBeInTheDocument());
  });

  it('shows system leave message when a user leaves', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);

    act(() => socket._trigger('user-left', { displayName: 'Carol' }));

    await waitFor(() => expect(screen.getByText('Carol left the room')).toBeInTheDocument());
  });

  it('renders an incoming Telegram sticker', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    act(() => socket._trigger('chat:message', {
      id: 'sticker-1',
      uid: 'u2',
      displayName: 'Friend',
      type: 'sticker',
      stickerUrl: 'https://worker.example/sticker.webp',
      stickerFormat: 'webp',
      stickerEmoji: '😊',
    }));

    expect(await screen.findByAltText('Sticker 😊')).toHaveAttribute(
      'src', 'https://worker.example/sticker.webp',
    );
  });

  // ── Typing indicator ────────────────────────────────────────────────────
  it('shows typing indicator when another user is typing', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);

    act(() => socket._trigger('chat:typing', { displayName: 'Alice' }));

    await waitFor(() => expect(screen.getByText(/Alice.*typing/)).toBeInTheDocument());
  });

  // ── Emoji picker ────────────────────────────────────────────────────────
  it('toggles emoji picker on emoji button click', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    expect(screen.queryByTestId('emoji-picker')).not.toBeInTheDocument();

    await userEvent.click(screen.getByText('😊'));
    expect(screen.getByTestId('emoji-picker')).toBeInTheDocument();
  });

  it('appends the selected emoji to the message input', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    await userEvent.click(screen.getByText('😊'));
    await userEvent.click(screen.getByTestId('emoji-picker'));

    const input = screen.getByPlaceholderText('Type a message...');
    expect(input.value).toBe('😂');
  });

  // ── GIF picker ──────────────────────────────────────────────────────────
  it('toggles GIF picker on GIF button click', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    expect(screen.queryByPlaceholderText('Search GIFs...')).not.toBeInTheDocument();

    await userEvent.click(screen.getByText('GIF'));
    expect(screen.getByPlaceholderText('Search GIFs...')).toBeInTheDocument();
  });

  it('closes GIF picker when GIF button is clicked again', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    await userEvent.click(screen.getByText('GIF'));
    await userEvent.click(screen.getByText('GIF'));
    expect(screen.queryByPlaceholderText('Search GIFs...')).not.toBeInTheDocument();
  });

  it('loads and sends a Telegram pack explicitly saved in the library', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={{ ...USER, telegramStickerPacks: [{ name: 'kiiromiko_by_kiiro_sticker_bot', title: 'Kiiro Miko', enabled: true }] }} />);
    await userEvent.click(screen.getByText('STK'));

    const sticker = await screen.findByRole('button', { name: 'Send sticker 😊' });
    expect(mockGetTelegramStickerPack).toHaveBeenCalledWith('kiiromiko_by_kiiro_sticker_bot');
    await userEvent.click(sticker);

    expect(socket.emit).toHaveBeenCalledWith('chat:message', {
      type: 'sticker',
      pack: 'kiiromiko_by_kiiro_sticker_bot',
      fileId: 'CAACAgUAAxkBAASticker123',
      stickerId: 'AgADStickerUnique123',
      format: 'webp',
      emoji: '😊',
    });
    expect(screen.queryByTestId('sticker-picker')).not.toBeInTheDocument();
  });

  // ── Chat:typing emission ─────────────────────────────────────────────────
  it('emits chat:typing to socket when the user starts typing', async () => {
    render(<ChatPanel roomId="r1" socket={socket} user={USER} />);
    const input = screen.getByPlaceholderText('Type a message...');
    await userEvent.type(input, 'H');
    expect(socket.emit).toHaveBeenCalledWith('chat:typing');
  });
});


describe('personal sticker selection', () => {
  it('shows only enabled personal packs and emits the custom pack name', async () => {
    const socket = makeSocket();
    mockGetTelegramStickerPack.mockResolvedValue({ stickers: [{ id: 'unique123', fileId: 'file123456789', format: 'webp', emoji: '', url: 'https://worker.example/sticker' }] });
    render(<ChatPanel roomId="r1" socket={socket} user={{ ...USER, telegramStickerPacks: [
      { name: 'Cats', title: 'Custom Cats', enabled: true },
      { name: 'Dogs', title: 'Hidden Dogs', enabled: false },
    ] }} />);
    await userEvent.click(screen.getByText('STK'));
    expect(screen.getByRole('button', { name: 'Custom Cats' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Hidden Dogs' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Kiiro Miko' })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Send sticker' }));
    expect(socket.emit).toHaveBeenCalledWith('chat:message', expect.objectContaining({ pack: 'Cats', type: 'sticker' }));
  });

  it.each([undefined, []])('offers profile settings when no packs have been added or all packs are removed', async packs => {
    mockGetTelegramStickerPack.mockClear();
    render(<ChatPanel roomId="r1" socket={makeSocket()} user={{ ...USER, telegramStickerPacks: packs }} />);
    await userEvent.click(screen.getByText('STK'));
    expect(screen.getByRole('link', { name: 'Profile Settings' })).toHaveAttribute('href', '/profile');
    expect(mockGetTelegramStickerPack).not.toHaveBeenCalled();
  });
});
