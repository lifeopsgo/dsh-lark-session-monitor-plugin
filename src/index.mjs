/**
 * dsh-lark-session-monitor-plugin, Host half.
 *
 * Watches Feishu conversations with the signed-in user's own identity and
 * forwards new messages into a DeepSeek Harness session as a prompt.
 *
 * Why polling and why a user token: Feishu delivers `im.message.receive_v1`
 * to applications, and an application that is not a member of a p2p chat
 * never receives its events. A person's own token can read the conversation,
 * but Feishu offers no user-identity push channel — so the monitor polls.
 *
 * The Host half owns everything stateful: the OAuth grant, the settings
 * document, the poll timer, and prompt delivery. The browser half only
 * renders what this half reports.
 *
 * @module dsh-lark-session-monitor-plugin
 */

import { join } from 'node:path';

import Schema from '@deepseek-ai/schemastery';

import { Authorizer } from './auth.mjs';
import { fetchAppBotIdentity } from './bot-identity.mjs';
import { SessionDeliverer, HarnessGateway } from './deliver.mjs';
import {
  foldTitles, listInventory, listWorkspaceTargets, workspaceSessionIds,
} from './inventory.mjs';
import { LarkUserClient } from './lark-api.mjs';
import { applyAppBotName, applyMemberNames, distinctSenders } from './normalize.mjs';
import { acquirePollerLock, releasePollerLock } from './poller-lock.mjs';
import { MonitorRuntime } from './runtime.mjs';
import { registerSettingsRpc } from './rpc.mjs';
import { MonitorStore, pluginDataDir, publicSettings } from './store.mjs';
import { createTitleCache } from './title-cache.mjs';

export const name = 'dsh-lark-session-monitor-plugin';

/**
 * Services this plugin requires before `apply` runs.
 *
 * `connection` is a hard dependency: it carries the settings endpoint, and
 * Cordis refuses a bare `ctx.connection` read without it ("cannot get property
 * \"connection\" without inject"). Everything else is read optionally through
 * `ctx.get`, so a Host missing `storage` or `credentials` still mounts the
 * plugin and can report the degradation.
 */
export const inject = ['connection'];

/** Host configuration validated by the Loader before the plugin activates. */
export const Config = Schema.object({
  rpcAuthority: Schema.union([
    Schema.const('trusted-host'),
    Schema.const('loopback'),
  ]).default('trusted-host'),
  autoStart: Schema.boolean().default(true),
  maxChats: Schema.number().step(1).min(1).default(500),
});

/**
 * Resolve an optional service.
 *
 * Optional rather than injected so the plugin still mounts on a Host that
 * lacks one of them; each absence is logged where it matters instead of
 * failing the whole loader entry.
 */
function optional(ctx, key) {
  if (typeof ctx.get === 'function') return ctx.get(key);
  return ctx[key];
}

/**
 * Milliseconds until a monitor is polled again.
 *
 * Read through the store on every read so a settings change applies to the
 * next interval without restarting the Host.
 */
function intervalReader(store) {
  return () => store.snapshot().pollIntervalMs;
}

/**
 * Chats matching a picker query.
 *
 * Mirrors the browser-side filter exactly — a case-insensitive substring on
 * the name or the chat id — so the host-side search and the client-side
 * narrowing never disagree about what a query finds.
 */
export function chatsMatchingQuery(chats, query) {
  const list = Array.isArray(chats) ? chats : [];
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!needle) return list;
  return list.filter((chat) => {
    const name = typeof chat?.name === 'string' ? chat.name.toLowerCase() : '';
    const chatId = typeof chat?.chatId === 'string' ? chat.chatId.toLowerCase() : '';
    return name.includes(needle) || chatId.includes(needle);
  });
}

export function apply(ctx, config) {
  // The Loader applies Config before activation. Calling it here as well keeps
  // direct programmatic use and the smoke tests on the identical contract.
  const settings = Config(config ?? {});
  const logger = typeof ctx.logger === 'function' ? ctx.logger(name) : console;

  // DSH 0.3 activates the credentials service after this plugin's apply (it
  // reads as missing here and is live a tick later), so resolve it at each
  // use instead of capturing it once.
  let warnedMissingCredentials = false;
  const credentialsOf = () => {
    const credentials = optional(ctx, 'credentials');
    if (!credentials && !warnedMissingCredentials) {
      warnedMissingCredentials = true;
      logger.warn?.('[lark-session-monitor] credentials service unavailable; authorization cannot persist');
    }
    return credentials;
  };

  // Settings persist to a plain file under $DSH_HOME/plugin-data; no Host
  // service is required for them.
  const store = new MonitorStore();
  const authorizer = new Authorizer({ getCredentials: credentialsOf, store });
  const runtime = { current: null };
  const chats = { cache: new Map(), at: 0, inflight: null };
  // Session titles fold in chunks, because one log can take a minute: the
  // picker renders ids at once and improves as titles arrive. The cache is
  // on disk so a restart does not re-read every log.
  const titles = createTitleCache({
    fold: (ids, signal) => foldTitles(ctx, ids, signal),
    file: join(pluginDataDir(), 'session-titles.json'),
    logger,
  });

  // The Host gateway names the Peer each call speaks for and reads `peer.signal`
  // before it reaches the method. A call without a Peer throws "Cannot read
  // properties of undefined (reading 'signal')" — which is why every delivery
  // failed while the read path (sessions, inventory) stayed healthy.
  //
  // One long-lived in-process Peer speaks for the local user, matching what a
  // host-side caller is: the plugin delivers on this machine, not on behalf of
  // a browser tab. It is created lazily with the gateway and disposed with the
  // plugin effect below.
  let deliveryPeer = null;
  const peerForDelivery = () => {
    if (deliveryPeer) return deliveryPeer;
    const connection = optional(ctx, 'connection');
    if (typeof connection?.createPeer !== 'function') return undefined;
    deliveryPeer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'none' });
    return deliveryPeer;
  };

  const harnessGateway = () => {
    const gateway = optional(ctx, 'typertGateway');
    if (!gateway) throw new Error('Host Typert gateway is unavailable.');
    return new HarnessGateway({ gateway, peer: peerForDelivery() });
  };

  // Built lazily: the gateway is only needed once a delivery or target lookup
  // actually happens, so a Host without it can still load the plugin and show
  // its settings instead of failing the whole mount.
  let delivererInstance = null;
  const deliverer = {
    deliver: (monitor, bodies, signal) => {
      if (!delivererInstance) {
        delivererInstance = new SessionDeliverer({
          harness: harnessGateway(),
          store,
          logger,
          // Delivery resolves workspaces from the registry, the same source
          // the picker reads, plus the archived ids that distinguish a deleted
          // target from a misconfigured one.
          readInventory: async () => listInventory(ctx),
        });
      }
      return delivererInstance.deliver(monitor, bodies, signal);
    },
    forget: (monitorId) => delivererInstance?.forget(monitorId),
  };

  /** A client whose token provider is the authorizer, rebuilt per domain. */
  const clientFor = () => {
    const app = store.snapshot().app;
    return new LarkUserClient({
      domain: app.domain,
      getToken: async () => authorizer.accessToken(),
      onAuthFailure: () => {
        logger.warn?.('[lark-session-monitor] Feishu rejected the user token; re-authorize in settings');
      },
    });
  };

  /**
   * The configured app's own bot identity, cached per process.
   *
   * Two consumers share it: the @机器人 switch needs the open_id (mentions
   * carry open_id, the settings hold an appId), and the sender picker needs
   * the name — chat reads never name app senders, so the app's own bot
   * would otherwise appear as a bare `cli_…` App ID. Failures are not
   * cached, so a fixed App Secret recovers on the next read.
   */
  const botIdentity = { value: null };
  const appBotIdentity = async (signal) => {
    if (botIdentity.value) return botIdentity.value;
    const app = store.snapshot().app;
    const identity = await fetchAppBotIdentity({
      appId: app.appId,
      appSecret: app.appSecret,
      domain: app.domain,
      signal,
    });
    if (identity) botIdentity.value = identity;
    return identity;
  };

  // The poller lock spans processes. The plugin-data directory is shared by
  // every DSH instance of this user, and the store keeps its cursors in
  // memory: two instances polling at once each deliver the same messages. A
  // double-opened profile did exactly that — the second instance came up
  // half-booted and started polling beside the first.
  let pollerLockHeld = false;
  let pollerRetryTimer = null;
  let runtimeDisposed = false;

  const clearPollerRetry = () => {
    if (pollerRetryTimer !== null) {
      clearTimeout(pollerRetryTimer);
      pollerRetryTimer = null;
    }
  };

  const schedulePollerRetry = () => {
    if (runtimeDisposed || pollerRetryTimer !== null) return;
    const interval = Math.max(5_000, Number(store.snapshot().pollIntervalMs) || 30_000);
    pollerRetryTimer = setTimeout(() => {
      pollerRetryTimer = null;
      if (runtimeDisposed || runtime.current) return;
      if (!settings.autoStart || !store.snapshot().app.appId) return;
      // The holder may be a stale instance that crashed after refusing us;
      // retrying is how the poller recovers without a manual settings action.
      start();
    }, interval);
    pollerRetryTimer.unref?.();
  };

  const start = () => {
    if (runtime.current) return;
    clearPollerRetry();
    const lock = acquirePollerLock(pluginDataDir());
    if (!lock.ok) {
      logger.warn?.(
        `[lark-session-monitor] another poller (pid ${lock.holderPid ?? 'unknown'}) is active — ${lock.path}; this instance will not poll to avoid double delivery`,
      );
      schedulePollerRetry();
      return;
    }
    pollerLockHeld = true;
    const instance = new MonitorRuntime({
      store,
      deliverer,
      getClient: async () => clientFor(),
      getIntervalMs: intervalReader(store),
      logger,
      // The @机器人 acceptance path needs the app bot's own open_id. See
      // appBotIdentity above; fetched lazily, at most once per process.
      getBotOpenId: async ({ signal }) => (await appBotIdentity(signal))?.openId,
      // The bot's own messages are identified by the App ID the settings
      // already hold, so the "skip the bot" switch needs no network call.
      getAppId: () => store.snapshot().app.appId,
    });
    instance.start();
    runtime.current = instance;
  };

  const stop = () => {
    clearPollerRetry();
    runtime.current?.stop();
    runtime.current = null;
    if (pollerLockHeld) {
      releasePollerLock(pluginDataDir());
      pollerLockHeld = false;
    }
  };

  // ---- settings endpoint ------------------------------------------------

  const requireAuthorized = async () => {
    const state = await authorizer.authorizationState();
    if (!state.authorized) {
      const error = new Error('尚未完成飞书授权，请先授权。');
      error.code = 'not-authorized';
      throw error;
    }
  };

  const cachedChats = async (force = false) => {
    const now = Date.now();
    // The chat list changes rarely; a minute of caching keeps the settings
    // page responsive while typing without hammering the Feishu API.
    if (!force && chats.cache.size > 0 && now - chats.at < 60_000) return [...chats.cache.values()];
    // Single-flight: the picker now sends a query per debounced keystroke,
    // so a burst crossing the cache window must share one Feishu read rather
    // than fanning out into parallel paginated fetches.
    if (!chats.inflight) {
      chats.inflight = (async () => {
        await requireAuthorized();
        const list = await clientFor().listChats();
        chats.cache = new Map(list.map((chat) => [chat.chatId, chat]));
        chats.at = Date.now();
        return list;
      })().finally(() => { chats.inflight = null; });
    }
    return chats.inflight;
  };

  const endpoint = {
    async 'settings.get'() {
      const settings = publicSettings(store.snapshot());
      const auth = await authorizer.authorizationState();
      return { settings, authorization: auth, runtime: runtime.current ? runtime.current.status() : [] };
    },

    async 'settings.save'(payload) {
      const patch = payload ?? {};
      // `saveApp` treats an empty secret as "leave it alone", so the whole
      // patch can be forwarded as-is; no branch is needed to protect the
      // stored credential from a settings save that omits it.
      await store.saveApp({
        appId: patch.appId,
        appSecret: patch.appSecret,
        domain: patch.domain,
        pollIntervalMs: patch.pollIntervalMs,
      });
      // A changed interval applies from the next tick.
      runtime.current?.reschedule();
      if (store.snapshot().app.appId) {
        if (settings.autoStart) start();
      } else {
        stop();
      }
      return publicSettings(store.snapshot());
    },

    async 'auth.begin'() {
      const app = store.snapshot().app;
      if (!app.appId || !app.appSecret) {
        const error = new Error('请先填写并保存飞书 App ID 与 App Secret。');
        error.code = 'invalid-argument';
        throw error;
      }
      return authorizer.begin();
    },

    async 'auth.complete'(payload) {
      const deviceCode = typeof payload?.deviceCode === 'string' ? payload.deviceCode : '';
      if (!deviceCode) {
        const error = new Error('缺少 deviceCode。');
        error.code = 'invalid-argument';
        throw error;
      }
      const outcome = await authorizer.complete(deviceCode);
      if (outcome.status === 'authorized' && settings.autoStart) start();
      return outcome;
    },

    async 'auth.signOut'() {
      await authorizer.signOut();
      chats.cache = new Map();
      stop();
      return { signedOut: true };
    },

    async 'chat.list'(payload) {
      const force = payload?.force === true;
      const list = await cachedChats(force);
      const limit = settings.maxChats;
      // A query filters the whole list before the cap: the cap bounds the
      // response payload, never what a search can reach. Filtering after the
      // slice is how a chat at index 537 of 656 went unfindable while the
      // picker held only the first 500.
      const matched = chatsMatchingQuery(list, payload?.query);
      return {
        chats: matched.slice(0, limit),
        total: list.length,
        truncated: matched.length > limit,
      };
    },

    /**
     * Senders observed in a conversation, for the source picker.
     *
     * Candidates come from the last week of messages through the same
     * user-token read the poller uses — no extra scope, and a member who
     * has never spoken simply is not offered as a choice.
     */
    async 'chat.senders'(payload, signal) {
      const chatId = typeof payload?.chatId === 'string' ? payload.chatId : '';
      if (!chatId) {
        const error = new Error('缺少 chatId。');
        error.code = 'invalid-argument';
        throw error;
      }
      await requireAuthorized();
      const now = Date.now();
      const messages = await clientFor().listMessages({
        chatId,
        startTimeSeconds: Math.floor((now - 7 * 24 * 60 * 60 * 1000) / 1000),
        endTimeSeconds: Math.floor(now / 1000) + 1,
        maxMessages: 200,
        signal,
      });
      let senders = distinctSenders(messages);
      // Message reads carry an id and a type, never a name, so without this
      // the picker offers bare `ou_…` open ids the user cannot recognize.
      // The member list names the same people under the same ids. Best
      // effort: a group whose members are not listable keeps its ids.
      try {
        senders = applyMemberNames(senders, await clientFor().chatMemberNames(chatId, { signal }));
      } catch {
        // Keep the id-only label; the id is still what the filter matches.
      }
      // The list API does not name app senders; fill in the configured
      // app's own bot when it appears — usually exactly the bot being
      // tested. Best effort: a failed lookup must not break the picker.
      try {
        senders = applyAppBotName(senders, store.snapshot().app.appId, await appBotIdentity(signal));
      } catch {
        // Keep the id-only label; the settings page shows the bot's name.
      }
      return { senders };
    },

    async 'monitor.save'(payload) {
      const monitor = await store.upsertMonitor(payload ?? {});
      if (monitor.enabled !== false && settings.autoStart) start();
      runtime.current?.reschedule();
      return monitor;
    },

    async 'monitor.delete'(payload) {
      const monitorId = typeof payload?.monitorId === 'string' ? payload.monitorId : '';
      if (!monitorId) {
        const error = new Error('缺少 monitorId。');
        error.code = 'invalid-argument';
        throw error;
      }
      const result = await store.removeMonitor(monitorId);
      runtime.current?.forget(monitorId);
      return result;
    },

    /** Reset a monitor's cursor so the next poll re-reads recent history. */
    async 'monitor.reset'(payload) {
      const monitorId = typeof payload?.monitorId === 'string' ? payload.monitorId : '';
      const monitor = store.monitor(monitorId);
      if (!monitor) {
        const error = new Error('监听不存在。');
        error.code = 'unknown-monitor';
        throw error;
      }
      await store.advanceCursor(monitorId, {
        lastCreateTimeMs: payload?.sinceMs ?? (Date.now() - 10 * 60_000),
        lastMessageId: '',
      }, { force: true });
      runtime.current?.forget(monitorId);
      return store.monitor(monitorId);
    },

    /** Poll once, on demand, for a monitor or every enabled monitor. */
    async 'monitor.pollNow'(payload) {
      if (!runtime.current) start();
      if (!runtime.current) {
        const error = new Error('轮询未启动，请先完成授权。');
        error.code = 'not-authorized';
        throw error;
      }
      const monitorId = typeof payload?.monitorId === 'string' ? payload.monitorId : undefined;
      if (monitorId) {
        const monitor = store.monitor(monitorId);
        if (!monitor) {
          const error = new Error('监听不存在。');
          error.code = 'unknown-monitor';
          throw error;
        }
        await runtime.current.pollMonitor(monitor, new AbortController().signal);
      } else {
        await runtime.current.poll();
      }
      return runtime.current.status();
    },

    /**
     * Workspaces for the delivery-target picker, from the registry alone.
     *
     * The Remote `workspace.follow` stream is the documented path, but it
     * must be opened, read once and aborted, and on this Host that read
     * answered empty while the registry held twenty workspaces. Sessions
     * carry ids only: folding every session's title reads and parses every
     * registered log — minutes on a large Host — and the picker answered "0"
     * the whole time. Titles load per picked workspace through
     * `target.sessions`.
     */
    'target.list'(payload) {
      void payload;
      return { workspaces: listWorkspaceTargets(ctx) };
    },

    /**
     * Sessions of one workspace, titled as far as the cache has folded.
     *
     * One call folds one chunk under a short deadline and answers with what
     * is known, plus `pending` when more remains. The picker renders ids
     * immediately and polls while `pending` holds — a workspace whose logs
     * take a minute fills in progressively instead of timing out empty.
     */
    async 'target.sessions'(payload, signal) {
      const workspace = typeof payload?.workspace === 'string' ? payload.workspace : '';
      if (!workspace) return { workspace: '', sessions: [], pending: false };
      const ids = workspaceSessionIds(ctx, workspace);
      const { titles: folded, pending } = await titles.resolve(ids, signal);
      return {
        workspace,
        sessions: ids.map((sessionId) => ({ sessionId, title: folded.get(sessionId) ?? '' })),
        pending,
      };
    },
  };

  ctx.effect(() => {
    const dispose = registerSettingsRpc(ctx, async (method, payload, signal) => {
      void signal;
      if (!Object.hasOwn(endpoint, method)) {
        const error = new Error(`未知的接口：${method}`);
        error.code = 'bad-request';
        throw error;
      }
      return endpoint[method](payload, signal);
    }, { authority: settings.rpcAuthority });
    return () => dispose?.();
  }, 'dsh-lark-session-monitor-plugin: settings endpoint');

  /**
   * Log what the workspace read actually returns.
   *
   * The picker and delivery both read the registry now, so this reports that
   * same source. Without it, a reader that silently resolves nothing is
   * indistinguishable from a Host that genuinely has no workspaces — which is
   * exactly how the empty picker went unnoticed.
   */
  const reportWorkspaceRead = () => {
    try {
      const inventory = listInventory(ctx);
      logger.info?.(
        `[lark-session-monitor] workspace read: workspaces=${inventory.workspaces.length}`
        + ` archived=${inventory.archivedSessionIds.length}`
        + ` first=${inventory.workspaces[0] ? inventory.workspaces[0].path : 'none'}`,
      );
      if (inventory.workspaces.length === 0) {
        logger.warn('[lark-session-monitor] no workspaces resolved; the target picker will be empty');
      }
    } catch (error) {
      logger.error?.('[lark-session-monitor] workspace read unavailable', error);
    }
  };

  // ---- lifecycle --------------------------------------------------------

  ctx.effect(() => {
    let disposed = false;
    // `open()` reads the persisted document; polling starts only after the
    // document is loaded, or the first round would see an empty monitor list.
    store.open()
      .then(() => {
        if (disposed) return;
        const app = store.snapshot().app;
        logger.info?.(
          `[lark-session-monitor] settings loaded: monitors=${store.monitors().length}`
          + ` appId=${app.appId ? 'set' : 'unset'} secret=${app.appSecret ? 'set' : 'unset'}`,
        );
        if (settings.autoStart && app.appId && app.appSecret) start();
      })
      .catch((error) => {
        logger.error?.('[lark-session-monitor] failed to load settings', error);
      });
    // One startup probe: the workspace list is what the picker shows, and an
    // empty result is indistinguishable from "no workspaces exist" without it.
    void reportWorkspaceRead();
    return () => {
      disposed = true;
      runtimeDisposed = true;
      stop();
      // Tear down the delivery Peer with the plugin: its registrations live in
      // this Context's scope, so leaving it alive would outlast the plugin.
      const peer = deliveryPeer;
      deliveryPeer = null;
      try { void peer?.dispose?.(); } catch { /* disposal is best-effort */ }
    };
  }, 'dsh-lark-session-monitor-plugin: runtime lifecycle');
}

export { MonitorStore, publicSettings };
