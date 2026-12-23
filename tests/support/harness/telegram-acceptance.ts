import type { TestContext } from 'node:test';

import { Pipeline } from '../../../src/core/pipeline.ts';
import { ExtensionRegistry } from '../../../src/extension/registry.ts';
import type {
  AccountBlocklistEntryRecord,
  InteractionRecord,
  Repository,
  SiloAccountRecord,
} from '../../../src/repository/interface.ts';
import { InMemoryRepository } from '../doubles/in-memory-repository.ts';
import { CollectingLogger, FakeClock, ScriptedTransport } from '../doubles/test-doubles.ts';
import type { OutcomeScript } from '../doubles/test-doubles.ts';
import { countingIds, testCredentialCipher } from './harness.ts';
import { fakeExtension } from '../doubles/fake-extension.ts';
import type { FakeExtension } from '../doubles/fake-extension.ts';
import { runningService } from './running-service.ts';
import type {
  RunningExtensionContext,
  Started,
} from './running-service.ts';
import { renderSourcePageHtml } from '../../../src/http/source-page-renderer.ts';
import { REQUIRED_COMMAND_MESSAGES } from '../fixtures/command-message-fixtures.ts';
import type { TelegramCommandMessages } from '../../../src/extensions/command-messages.ts';
import { startFakeTelegramBotApi } from '../doubles/fake-telegram-bot-api.ts';
import type {
  FakeTelegramBotApi,
  FakeTelegramBotApiCall,
  FakeTelegramBotApiFailure,
  FakeTelegramDownloadCall,
  FakeTelegramDownloadError,
  FakeTelegramFile,
  FakeTelegramForcedError,
  FakeTelegramRequestRecord,
  FakeTelegramServer,
  FakeTelegramState,
  TelegramMenuCall,
  TelegramMenuCommand,
  TelegramMenuSnapshot,
  TelegramMenuState,
} from '../doubles/fake-telegram-bot-api.ts';
export { startFakeTelegramBotApi } from '../doubles/fake-telegram-bot-api.ts';
import { telegramExtension } from '../../../src/extensions/telegram.ts';
import type {
  TelegramChat,
  TelegramMessage,
  TelegramMessageEntity,
  TelegramUpdate,
  TelegramUser,
} from '../../../src/extensions/telegram.ts';

/**
 * The Telegram acceptance seam.
 *
 * Tests describe Telegram scenarios and choose how much of luigi they need to
 * run: `memory` keeps the real Telegram extension and pipeline over an
 * in-memory repository, while `service` adds the real HTTP service, SQLite and
 * restartable process. Both adapters own the same local fake Bot API and the
 * same Telegram-shaped builders.
 */

const DEFAULT_NOW = '2026-01-01T00:00:00.000Z';
const DEFAULT_TOKEN = '123456:TEST-bot-token';

export type TelegramAcceptanceMode = 'memory' | 'service';

export interface TelegramAcceptanceOptionsBase {
  readonly commandMessages?:
    | TelegramCommandMessages
    | (() => TelegramCommandMessages);
  readonly bot?: TelegramUser;
  readonly botsByToken?: Readonly<Record<string, TelegramUser>>;
}

export interface TelegramMemoryAcceptanceOptions extends TelegramAcceptanceOptionsBase {
  readonly mode: 'memory';
  readonly script?: OutcomeScript;
}

export interface TelegramServiceAcceptanceOptions extends TelegramAcceptanceOptionsBase {
  readonly mode: 'service';
  readonly prefix?: string;
  readonly script?: OutcomeScript;
  /** Add application extensions beside the default fake and Telegram ones. */
  readonly extensions?: (
    context: RunningExtensionContext,
  ) => Readonly<Record<string, object>>;
}

export type TelegramAcceptanceOptions =
  | TelegramMemoryAcceptanceOptions
  | TelegramServiceAcceptanceOptions;

export type {
  FakeTelegramBotApi,
  FakeTelegramBotApiCall,
  FakeTelegramBotApiFailure,
  FakeTelegramDownloadCall,
  FakeTelegramDownloadError,
  FakeTelegramFile,
  FakeTelegramForcedError,
  FakeTelegramRequestRecord,
  FakeTelegramServer,
  FakeTelegramState,
  TelegramMenuCall,
  TelegramMenuCommand,
  TelegramMenuSnapshot,
  TelegramMenuState,
};

export interface TelegramMemoryRun {
  readonly mode: 'memory';
  readonly pipeline: Pipeline;
  readonly repo: InMemoryRepository;
  readonly extension: ReturnType<typeof telegramExtension>;
  readonly registry: ExtensionRegistry;
  readonly transport: ScriptedTransport;
  readonly logger: CollectingLogger;
  readonly clock: FakeClock;
  readonly service?: undefined;
}

export type TelegramServiceRun = Started<{
  readonly fake: FakeExtension;
  readonly telegram: ReturnType<typeof telegramExtension>;
}> & { readonly mode: 'service' } & Readonly<Record<string, unknown>>;

export type TelegramAcceptanceRun = TelegramMemoryRun | TelegramServiceRun;

export interface TelegramAcceptance<TRun extends TelegramAcceptanceRun> {
  readonly mode: TelegramAcceptanceMode;
  /** The service run's scratch directory; empty for the in-memory adapter. */
  readonly directory: string;
  /** The fake Bot API the shipped Telegram extension talks to. */
  readonly api: FakeTelegramBotApi;
  /** Enqueue one update and return its assigned `update_id`. */
  push(update: Omit<TelegramUpdate, 'update_id'>, token?: string): number;
  /** Start the selected adapter. Service runs may call this again to restart. */
  start(): Promise<TRun>;
  /** Connect a Telegram bot credential to this harness's extension. */
  connect(credential?: string): Promise<SiloAccountRecord>;
  /** Poll once through the real pipeline, defaulting to the connected account. */
  poll(accountId?: string): Promise<Awaited<ReturnType<Pipeline['recordPoll']>>>;
  /** Read the Telegram blocklist and one account's recorded interactions. */
  observe(accountId?: string): Promise<TelegramObservation>;
}

export interface TelegramObservation {
  readonly accountId: string;
  readonly interactions: readonly InteractionRecord[];
  readonly blocklist: readonly AccountBlocklistEntryRecord[];
}

/**
 * Start collecting one Telegram acceptance scenario. The caller chooses the
 * adapter explicitly; the module owns the Bot API, service or memory pipeline,
 * clock, transport and cleanup.
 */
export async function startTelegramAcceptance(
  t: TestContext,
  options: TelegramMemoryAcceptanceOptions,
): Promise<TelegramAcceptance<TelegramMemoryRun>>;
export async function startTelegramAcceptance(
  t: TestContext,
  options: TelegramServiceAcceptanceOptions,
): Promise<TelegramAcceptance<TelegramServiceRun>>;
export async function startTelegramAcceptance(
  t: TestContext,
  options: TelegramAcceptanceOptions,
): Promise<TelegramAcceptance<TelegramAcceptanceRun>> {
  const api = await startFakeTelegramBotApi(t, {
    ...(options.bot === undefined ? {} : { bot: options.bot }),
    ...(options.botsByToken === undefined ? {} : { botsByToken: options.botsByToken }),
  });
  const now = new Date(DEFAULT_NOW);
  const messages = (): TelegramCommandMessages =>
    (typeof options.commandMessages === 'function'
      ? options.commandMessages()
      : options.commandMessages) ?? REQUIRED_COMMAND_MESSAGES;

  let current: TelegramAcceptanceRun | undefined;
  let currentAccount: SiloAccountRecord | undefined;
  let startedMemory = false;
  const running =
    options.mode === 'service'
      ? runningService(t, {
          prefix: options.prefix ?? 'luigi-telegram-acceptance-',
          dormant: true,
          now,
          service: {
            deliveryIntervalMs: 60_000,
            fetch: globalThis.fetch,
            ...(options.script === undefined
              ? {}
              : { transport: new ScriptedTransport(options.script) }),
          },
          extensions: ({ items }) => {
            const extra = options.extensions?.({ items, extension: undefined }) ?? {};
            return {
              ...extra,
              fake: fakeExtension({ id: 'fake', items }),
              telegram: extensionFor(() => new Date(now)),
            };
          },
        })
      : undefined;
  const extensionFor = (clock: () => Date) =>
    telegramExtension({
      apiBaseUrl: api.origin,
      longPollTimeoutSeconds: 0,
      now: clock,
      commandMessages: messages(),
    });

  const pipelineOf = (run: TelegramAcceptanceRun): Pipeline =>
    run.mode === 'memory' ? run.pipeline : run.service.pipeline;
  const repoOf = (run: TelegramAcceptanceRun): Repository =>
    run.mode === 'memory' ? run.repo : run.service.repository;

  const adapterInternal: Pick<TelegramAcceptance<TelegramAcceptanceRun>, 'mode'> = {
    mode: options.mode,
  };

  const acceptance: TelegramAcceptance<TelegramAcceptanceRun> = {
    ...adapterInternal,
    get directory() {
      return running?.directory ?? '';
    },
    api,
    push: (update, token) => api.push(update, token),
    async start() {
      if (options.mode === 'memory') {
        if (startedMemory) {
          throw new Error('The in-memory Telegram acceptance adapter cannot restart');
        }
        startedMemory = true;
        const clock = new FakeClock(now);
        const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
        const registry = new ExtensionRegistry();
        const extension = extensionFor(() => clock.now());
        registry.register(extension);
        const transport = new ScriptedTransport(options.script);
        const logger = new CollectingLogger();
        const pipeline = new Pipeline({
          repo,
          registry,
          transport,
          credentialCipher: testCredentialCipher(),
          sourcePageRenderer: renderSourcePageHtml,
          baseUrl: 'https://luigi.example',
          ownSites: ['own.example'],
          clock,
          logger,
          fetch: globalThis.fetch,
          mintOpaqueId: countingIds('opaque'),
        });
        current = {
          mode: 'memory',
          pipeline,
          repo,
          extension,
          registry,
          transport,
          logger,
          clock,
        };
        return current;
      }

      if (running === undefined) throw new Error('A service acceptance run needs its runner');
      current = { ...(await running.start()), mode: 'service' };
      return current;
    },
    async connect(credential = DEFAULT_TOKEN) {
      const run = current;
      if (run === undefined) throw new Error('Start the Telegram acceptance adapter before connecting');
      const account = await pipelineOf(run).connectAccount({
        extensionId: 'telegram',
        credential,
      });
      currentAccount = account;
      return account;
    },
    async poll(accountId) {
      const run = current;
      if (run === undefined) throw new Error('Start the Telegram acceptance adapter before polling');
      const id = accountId ?? currentAccount?.id;
      if (id === undefined) throw new Error('Connect a Telegram account before polling');
      return await pipelineOf(run).recordPoll(id);
    },
    async observe(accountId) {
      const run = current;
      if (run === undefined) throw new Error('Start the Telegram acceptance adapter before observing');
      const id = accountId ?? currentAccount?.id;
      if (id === undefined) throw new Error('Connect a Telegram account before observing');
      const repo = repoOf(run);
      return {
        accountId: id,
        interactions: await repo.listInteractions(id),
        blocklist: await repo.listBlocklistEntries({ extensionId: 'telegram' }),
      };
    },
  };
  return acceptance;
}

export interface TelegramChannelFixture {
  readonly channel: TelegramChat;
  readonly group: TelegramChat;
  readonly post: TelegramMessage;
  readonly forwardMessageId: number;
  readonly ownUrl: string;
}

export function telegramEntitiesFor(text: string, url: string): TelegramMessageEntity[] {
  const offset = text.indexOf(url);
  if (offset < 0) throw new Error(`The Telegram fixture text does not contain ${url}`);
  return [{ type: 'url', offset, length: url.length }];
}

export function channelPostWithLink(
  channel: TelegramChat,
  messageId: number,
  url: string,
): TelegramMessage {
  const text = `A new article: ${url}`;
  return {
    message_id: messageId,
    date: 1_000,
    chat: channel,
    sender_chat: channel,
    text,
    entities: telegramEntitiesFor(text, url),
  };
}

export function automaticForwardFrom(
  channel: TelegramChat,
  post: TelegramMessage,
  forwardMessageId: number,
  group: TelegramChat,
): TelegramMessage {
  return {
    message_id: forwardMessageId,
    date: post.date + 1,
    chat: group,
    sender_chat: channel,
    is_automatic_forward: true,
    forward_origin: {
      type: 'channel',
      date: post.date,
      chat: channel,
      message_id: post.message_id,
    },
    text: post.text,
    entities: post.entities,
  };
}

export function telegramChannelFixture(options: {
  readonly channel: TelegramChat;
  readonly group: TelegramChat;
  readonly postId?: number;
  readonly forwardMessageId?: number;
  readonly ownUrl: string;
}): TelegramChannelFixture {
  return {
    channel: options.channel,
    group: options.group,
    post: channelPostWithLink(
      options.channel,
      options.postId ?? 10,
      options.ownUrl,
    ),
    forwardMessageId: options.forwardMessageId ?? 500,
    ownUrl: options.ownUrl,
  };
}

export function directCommentOnPost(
  fixture: TelegramChannelFixture,
  messageId: number,
  from: TelegramUser,
  text: string,
  overrides: Partial<TelegramMessage> = {},
): TelegramMessage {
  return {
    message_id: messageId,
    date: fixture.post.date + 2,
    chat: fixture.group,
    from,
    text,
    reply_to_message: automaticForwardFrom(
      fixture.channel,
      fixture.post,
      fixture.forwardMessageId,
      fixture.group,
    ),
    message_thread_id: fixture.forwardMessageId,
    ...overrides,
  };
}

export function telegramPrivateMessage(
  from: TelegramUser,
  text: string,
  overrides: Partial<TelegramMessage> = {},
): TelegramMessage {
  return {
    message_id: 9_001,
    date: 1_003,
    chat: { id: from.id, type: 'private' },
    from,
    text,
    ...overrides,
  };
}
