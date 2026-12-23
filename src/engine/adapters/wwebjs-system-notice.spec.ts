import { EventEmitter } from 'events';
import type { Client } from 'whatsapp-web.js';
import { registerWwebjsMessageEvents } from './wwebjs-message-events';
import { type WwebjsEngineHost } from './wwebjs-host';
import { WwebjsMessaging } from './wwebjs-messaging';
import { WwebjsStatus } from './wwebjs-status';

/**
 * whatsapp-web.js raises `message` and `message_create` for every new model WhatsApp Web adds to a chat except group
 * notices and undecrypted placeholders, so when WhatsApp Web adds one of the bubbles it draws by itself (a changed
 * security code, the encryption notice, a business or broadcast notice) as a new message, it arrives like a message.
 * It carries nothing a person sent, so the session must neither store it nor announce it, nor its acks.
 */

const CHAT = '628111@c.us';
const SELF = '628123@c.us';

const NOTICES = [
  'e2e_notification',
  'notification_template',
  'notification',
  'broadcast_notification',
  'group_notification',
  'protocol',
  'debug',
  'gp2',
  'album',
];

const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
};

/** A model as whatsapp-web.js wraps it: nothing attached, nothing quoted. */
const model = (type: string, opts: { fromMe?: boolean; body?: string; data?: Record<string, unknown> } = {}) => ({
  id: { _serialized: `${Boolean(opts.fromMe)}_${CHAT}_${type.toUpperCase()}1` },
  from: opts.fromMe ? SELF : CHAT,
  to: opts.fromMe ? CHAT : SELF,
  body: opts.body ?? '',
  type,
  timestamp: 1_700_000_000,
  fromMe: Boolean(opts.fromMe),
  hasMedia: false,
  hasQuotedMsg: false,
  _data: opts.data ?? {},
  getContact: jest.fn(() => Promise.resolve(null)),
});

/** The adapter's event wiring. */
function wired() {
  const client = new EventEmitter();
  const callbacks = {
    onMessage: jest.fn(),
    onMessageCreate: jest.fn(),
    onMessageAck: jest.fn(),
  };
  const logger = { debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const host = {
    logger,
    getCallbacks: () => callbacks,
    capInboundMediaFor: jest.fn(),
  } as unknown as WwebjsEngineHost;
  registerWwebjsMessageEvents(client as unknown as Client, host);
  return { client, logger, ...callbacks };
}

describe('a whatsapp-web.js system notice', () => {
  it.each(NOTICES)('of type %s is not handed to the session as a received message', async type => {
    const { client, logger, onMessage, onMessageCreate } = wired();
    const notice = model(type);

    // The library raises both events for a message that is not the account's own.
    client.emit('message_create', notice);
    client.emit('message', notice);
    await settle();

    expect(onMessage).not.toHaveBeenCalled();
    expect(onMessageCreate).not.toHaveBeenCalled();
    // No page lookup is made for it.
    expect(notice.getContact).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledTimes(1);
    expect(logger.debug).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ action: 'wwebjs_drop_notice', type }),
    );
  });

  it.each(NOTICES)('of the account itself, type %s, is not handed to the session as a sent message', async type => {
    const { client, onMessage, onMessageCreate } = wired();

    client.emit('message_create', model(type, { fromMe: true }));
    await settle();

    expect(onMessageCreate).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
  });

  // The account's own notice was never announced as a sent message, so an ack of it would point at nothing.
  it.each(NOTICES)('of the account itself, type %s, has no ack announced', type => {
    const { client, onMessageAck } = wired();

    client.emit('message_ack', model(type, { fromMe: true }), 2);

    expect(onMessageAck).not.toHaveBeenCalled();
  });

  describe('on the wiring that drops system notices', () => {
    it('still delivers an ordinary received message with its contact lookup', async () => {
      const { client, onMessage } = wired();
      const message = model('chat', { body: 'hello' });

      client.emit('message_create', message);
      client.emit('message', message);
      await settle();

      expect(message.getContact).toHaveBeenCalledTimes(1);
      expect(onMessage).toHaveBeenCalledTimes(1);
      expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'text', body: 'hello' }));
    });

    it('still delivers an ordinary sent message', async () => {
      const { client, onMessageCreate } = wired();

      client.emit('message_create', model('chat', { fromMe: true, body: 'hello' }));
      await settle();

      expect(onMessageCreate).toHaveBeenCalledWith(expect.objectContaining({ type: 'text', body: 'hello' }));
    });

    it('still announces the ack of an ordinary message the account sent', () => {
      const { client, onMessageAck } = wired();
      const sent = model('chat', { fromMe: true, body: 'hello' });

      client.emit('message_ack', sent, 2);

      expect(onMessageAck).toHaveBeenCalledTimes(1);
      expect(onMessageAck).toHaveBeenCalledWith(sent.id._serialized, 'delivered');
    });

    // A call log is listed by the chat history, and a prompt can arrive with no text: neither is a notice.
    it.each([
      [
        'a call log as a call',
        'call_log',
        { data: { isVideoCall: true } },
        { type: 'call', call: { video: true, missed: true } },
      ],
      ['a template prompt with no text as unknown', 'hsm', {}, { type: 'unknown', body: '' }],
      ['an interactive prompt with no text as unknown', 'interactive', {}, { type: 'unknown', body: '' }],
      ['a native flow prompt with no text as unknown', 'native_flow', {}, { type: 'unknown', body: '' }],
      ['a message deleted before it arrived as revoked', 'revoked', {}, { type: 'revoked', body: '' }],
    ])('still delivers %s', async (_what, type, opts, delivered) => {
      const { client, onMessage } = wired();

      client.emit('message', model(type, opts));
      await settle();

      expect(onMessage).toHaveBeenCalledTimes(1);
      expect(onMessage).toHaveBeenCalledWith(expect.objectContaining(delivered));
    });
  });
});

/** An entry WhatsApp Web added to a chat, of a kind the library has no name for. */
describe('a contentless entry of a type whatsapp-web.js does not list', () => {
  it.each([
    ['received', false],
    ['own', true],
  ])('is dropped when %s, with its raw type logged', async (_who, fromMe) => {
    const { client, logger, onMessage, onMessageCreate } = wired();
    const entry = model('future_kind', { fromMe });

    client.emit('message_create', entry);
    if (!fromMe) client.emit('message', entry);
    await settle();

    expect(onMessage).not.toHaveBeenCalled();
    expect(onMessageCreate).not.toHaveBeenCalled();
    expect(entry.getContact).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledTimes(1);
    expect(logger.debug).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ action: 'wwebjs_drop_contentless', type: 'future_kind' }),
    );
  });

  it('is delivered when it carries a body', async () => {
    const { client, onMessage } = wired();
    client.emit('message', model('future_kind', { body: 'text' }));
    await settle();
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'unknown', body: 'text' }));
  });

  it('is delivered when it carries media', async () => {
    const { client, onMessage } = wired();
    client.emit('message', { ...model('future_kind'), hasMedia: true });
    await settle();
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it('logs the raw type of a listed kind that is kept although the gateway does not map it', async () => {
    const { client, logger, onMessage } = wired();
    client.emit('message', model('interactive'));
    await settle();
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(logger.debug).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ action: 'wwebjs_keep_unmapped', type: 'interactive' }),
    );
  });
});

describe('reads that list what WhatsApp Web keeps in a chat', () => {
  const host = (client: unknown) =>
    ({
      ensureReady: () => undefined,
      getClient: () => client,
      logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() },
      isPageTransportError: () => false,
      reportIfPageTransportError: jest.fn(),
      capInboundMediaFor: jest.fn(),
    }) as unknown as WwebjsEngineHost;

  it('leaves them out of the chat history and names a deleted message by its original id', async () => {
    const revoked = { ...model('revoked'), protocolMessageKey: { _serialized: `false_${CHAT}_ORIGINAL` } };
    const fetchMessages = jest
      .fn()
      .mockResolvedValue([model('gp2'), model('album'), model('future_kind'), model('chat', { body: 'hi' }), revoked]);
    const messaging = new WwebjsMessaging(host({ getChatById: () => Promise.resolve({ fetchMessages }) }));

    const page = await messaging.getChatHistory(CHAT);

    expect(page.map(m => [m.type, m.id])).toEqual([
      ['text', `false_${CHAT}_CHAT1`],
      ['revoked', `false_${CHAT}_ORIGINAL`],
    ]);
  });

  it('keeps the own id of a deleted message whose original key is absent', async () => {
    const fetchMessages = jest.fn().mockResolvedValue([model('revoked')]);
    const messaging = new WwebjsMessaging(host({ getChatById: () => Promise.resolve({ fetchMessages }) }));
    expect((await messaging.getChatHistory(CHAT))[0].id).toBe(`false_${CHAT}_REVOKED1`);
  });

  it('leaves deleted and contentless statuses out, and asks for no contact when nothing is left', async () => {
    const getContact = jest.fn().mockResolvedValue({ id: { _serialized: CHAT } });
    const client = {
      getBroadcasts: () =>
        Promise.resolve([
          { msgs: [model('revoked'), model('e2e_notification')], getContact },
          { msgs: [model('revoked'), model('chat', { body: 'story' })], getContact },
        ]),
    };
    const statuses = await new WwebjsStatus(host(client)).getContactStatuses();
    expect(statuses).toHaveLength(1);
    expect(getContact).toHaveBeenCalledTimes(1);
  });
});
