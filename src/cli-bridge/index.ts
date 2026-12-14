/**
 * @file cli-bridge/index.ts
 * @description CLI Bridge 模組匯出 + 全域單例管理
 *
 * 支援多 CLI Bridge 實例，每個有獨立的 CLI process、Bot/Sender、session。
 * 設定檔：~/.catclaw/cli-bridges.json（獨立於 catclaw.json）
 */

import { existsSync, readFileSync, writeFileSync, watchFile, unwatchFile } from "node:fs";
import { join } from "node:path";
import type { Client, Message } from "discord.js";
import { log } from "../logger.js";
import { resolveCatclawDir, config } from "../core/config.js";
import { checkBotMessage, resetOnHumanMessage } from "../discord/bot-circuit-breaker.js";
import { CliBridge } from "./bridge.js";
import { createBridgeSender, type BridgeSender } from "./discord-sender.js";
import { handleDmMessage, dmSourceFromBridge, ensureDmListener } from "./dm.js";
import type { CliBridgeConfig, CliBridgeChannelConfig, CliBridgesConfig } from "./types.js";

// ── 型別匯出 ────────────────────────────────────────────────────────────────

export { CliProcess } from "./process.js";
export { CliBridge } from "./bridge.js";
export { StdoutLogger } from "./stdout-log.js";
export type {
  CliBridgeConfig,
  CliBridgesConfig,
  CliBridgeChannelConfig,
  CliBridgeEvent,
  CliProcessConfig,
  StreamJsonMessage,
  TurnHandle,
  TurnRecord,
  StdoutLogEntry,
  BridgeStatus,
} from "./types.js";
export type { BridgeSender } from "./discord-sender.js";

// ── 設定檔路徑 ──────────────────────────────────────────────────────────────

const CONFIG_FILENAME = "cli-bridges.json";

function getConfigPath(): string {
  return join(resolveCatclawDir(), CONFIG_FILENAME);
}

/** 讀取 cli-bridges.json，回傳 enabled 的 config 陣列 */
export function loadCliBridgeConfigs(): CliBridgeConfig[] {
  const configPath = getConfigPath();
  if (!existsSync(configPath)) return [];
  try {
    const raw = readFileSync(configPath, "utf-8");
    const parsed = JSON.parse(raw) as CliBridgesConfig;
    if (!Array.isArray(parsed)) {
      log.warn(`[cli-bridge] ${configPath} 格式錯誤（非陣列）`);
      return [];
    }
    return parsed.filter(c => c.enabled);
  } catch (err) {
    log.error(`[cli-bridge] 讀取 ${configPath} 失敗：${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** 讀取 cli-bridges.json 全部內容（含 disabled，Dashboard 用） */
export function loadAllCliBridgeConfigs(): CliBridgesConfig {
  const configPath = getConfigPath();
  if (!existsSync(configPath)) return [];
  try {
    const raw = readFileSync(configPath, "utf-8");
    const parsed = JSON.parse(raw) as CliBridgesConfig;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 寫入 cli-bridges.json（Dashboard 用） */
export function saveCliBridgeConfigs(configs: CliBridgesConfig): void {
  const configPath = getConfigPath();
  writeFileSync(configPath, JSON.stringify(configs, null, 2), "utf-8");
  log.info(`[cli-bridge] 已寫入 ${configPath}`);
}

// ── 全域單例 ────────────────────────────────────────────────────────────────

/** channelId → CliBridge */
const bridges = new Map<string, CliBridge>();

/** label → CliBridge（Dashboard 查詢用） */
const bridgesByLabel = new Map<string, CliBridge>();

/** 保存 Discord Client 引用（hot-reload 用） */
let _discordClient: Client | null = null;

/** 已註冊 slash commands 的 Client（避免同 token 多 bridge 重複註冊） */
const _slashRegistered = new WeakSet<Client>();

/**
 * 從單一 config 初始化所有 bridge（一個 config 可含多個 channel）。
 */
function initBridgesFromConfig(config: CliBridgeConfig): CliBridge[] {
  const results: CliBridge[] = [];

  for (const [channelId, channelConfig] of Object.entries(config.channels)) {
    if (bridges.has(channelId)) {
      log.warn(`[cli-bridge] channel ${channelId} 已有 bridge，跳過`);
      continue;
    }

    const effectiveLabel = channelConfig.label || config.label;
    const bridge = new CliBridge(
      effectiveLabel,
      channelId,
      config,
      channelConfig,
    );

    bridges.set(channelId, bridge);
    bridgesByLabel.set(effectiveLabel, bridge);
    results.push(bridge);

    log.info(`[cli-bridge] 已建立 bridge: ${effectiveLabel} → channel ${channelId}`);
  }

  return results;
}

/**
 * 載入 cli-bridges.json 並啟動所有 CLI Bridge。
 *
 * @param discordClient 主 bot 的 Discord Client（MainBot fallback 用）
 */
export async function startAllBridges(discordClient: Client): Promise<void> {
  _discordClient = discordClient;

  const configs = loadCliBridgeConfigs();
  if (configs.length === 0) {
    log.info("[cli-bridge] 無啟用的 CLI Bridge");
    watchConfigFile();
    startIdleScanner();
    await ensureDmListener().catch(err => log.error(`[cli-bridge:dm] DM 監聽 bot 啟動失敗：${err instanceof Error ? err.message : String(err)}`));
    return;
  }

  const allBridges: CliBridge[] = [];
  for (const config of configs) {
    allBridges.push(...initBridgesFromConfig(config));
  }

  await Promise.allSettled(
    allBridges.map(async (bridge) => {
      try {
        const config = bridge.getBridgeConfig();
        // 建立並初始化 sender
        const sender = createBridgeSender(discordClient, {
          botToken: config.botToken,
        });
        await sender.init(bridge.channelId);
        bridge.setSender(sender);
        log.info(`[cli-bridge] ${bridge.label} sender=${sender.mode}`);

        // 獨立 bot 模式：掛 messageCreate 監聽 + 註冊 slash commands
        if (sender.mode === "independent-bot") {
          sender.onMessage((msg: Message) => {
            handleIndependentBotMessage(bridge, msg);
          });
          // 同 token 共用 Client — 只註冊一次 slash commands
          try {
            const indClient = (sender as import("./discord-sender.js").IndependentBotSender).getClient();
            if (!_slashRegistered.has(indClient)) {
              const { registerSlashCommands, setupSlashCommands } = await import("../slash.js");
              await registerSlashCommands(indClient);
              setupSlashCommands(indClient);
              _slashRegistered.add(indClient);
              log.info(`[cli-bridge] ${bridge.label} slash commands 已註冊到獨立 bot`);
            }
          } catch (err) {
            log.warn(`[cli-bridge] ${bridge.label} slash commands 註冊失敗：${err instanceof Error ? err.message : String(err)}`);
          }
        }

        // 記錄 config snapshot（hot-reload 比對用，排除 sessionId）
        _lastConfigJson.set(bridge.channelId, configSnapshotJson(config, bridge.channelId));

        const idleSuspendMs = config.idleSuspendMs ?? DEFAULT_IDLE_SUSPEND_MS;
        if (idleSuspendMs <= 0) {
          // keepalive 模式：啟動時立即 spawn process
          await bridge.start();
          log.info(`[cli-bridge] ${bridge.label} 啟動成功（keepalive）`);
        } else {
          log.info(`[cli-bridge] ${bridge.label} 就緒（suspended，等待訊息喚醒，idle=${idleSuspendMs}ms）`);
        }
      } catch (err) {
        log.error(`[cli-bridge] ${bridge.label} 啟動失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    }),
  );

  log.info(`[cli-bridge] 啟動完成（${allBridges.length} 個 bridge）`);
  await ensureDmListener().catch(err => log.error(`[cli-bridge:dm] DM 監聽 bot 啟動失敗：${err instanceof Error ? err.message : String(err)}`));

  // 啟動 hot-reload 監聽 + idle scanner
  watchConfigFile();
  startIdleScanner();
}

// 跨頻道 mention / DM 防重複：同 token 多 bridge 共用一個 Client，同一則訊息只讓一個 bridge 處理
const _crossChannelClaimed = new Set<string>();

/** 認領訊息：已被認領回 false；集合超過 100 筆時砍到 50 */
export function claimMessage(messageId: string): boolean {
  if (_crossChannelClaimed.has(messageId)) return false;
  _crossChannelClaimed.add(messageId);
  if (_crossChannelClaimed.size > 100) {
    const ids = Array.from(_crossChannelClaimed);
    for (let i = 0; i < ids.length - 50; i++) _crossChannelClaimed.delete(ids[i]!);
  }
  return true;
}

/**
 * 跨頻道 mention 路由：
 * 1. 該頻道已有 bridge → 由該 bridge 處理（isHomeChannel=true，不走這裡）
 * 2. 優先找 suspended 的 bridge
 * 3. 沒有 suspended → auto-spawn 新 bridge 綁定該頻道
 * 4. 完全沒有 bridge → 回傳 null（fallback agent loop）
 */
function findOrSpawnBridgeForChannel(channelId: string, msg: Message): CliBridge | null {
  // 已有綁定 bridge
  const existing = bridges.get(channelId);
  if (existing) return existing;

  // 優先找 suspended 的 bridge
  for (const b of bridges.values()) {
    if (b.status === "suspended") {
      log.info(`[cli-bridge] 跨頻道 mention 路由到 suspended bridge：${b.label} → channel=${channelId}`);
      return b;
    }
  }

  // 沒有 suspended → auto-spawn
  const templateBridge = Array.from(bridges.values())[0];
  if (!templateBridge) return null; // 完全沒有 bridge

  void autoSpawnBridge(channelId, templateBridge, msg);
  return null; // auto-spawn 是 async，本次訊息由 spawn 後的 bridge 處理
}

/**
 * Auto-spawn：以模板 bridge 建立新 bridge 綁定到指定頻道，並持久化到 cli-bridges.json。
 */
async function autoSpawnBridge(channelId: string, template: CliBridge, triggerMsg: Message): Promise<void> {
  if (bridges.has(channelId)) return; // 防止重複 spawn

  const templateConfig = template.getBridgeConfig();
  const ch = triggerMsg.channel;
  const channelName = ch.isTextBased() && !ch.isDMBased() && "name" in ch
    ? (ch as { name: string }).name : channelId;
  const label = `auto-${channelName}-${channelId.slice(-6)}`;

  const newChannelConfig: CliBridgeChannelConfig = {
    label,
    requireMention: true,
    dangerouslySkipPermissions: false,
  };

  const newConfig: CliBridgeConfig = {
    ...templateConfig,
    label,
    channels: { [channelId]: newChannelConfig },
  };

  // 建立 bridge
  const bridge = new CliBridge(label, channelId, newConfig, newChannelConfig);
  bridges.set(channelId, bridge);
  bridgesByLabel.set(label, bridge);
  log.info(`[cli-bridge] auto-spawn bridge: ${label} → channel ${channelId}`);

  // 初始化 sender
  try {
    const sender = createBridgeSender(_discordClient!, { botToken: templateConfig.botToken });
    await sender.init(channelId);
    bridge.setSender(sender);

    if (sender.mode === "independent-bot") {
      sender.onMessage((m: Message) => {
        handleIndependentBotMessage(bridge, m);
      });
    }

    // 啟動並處理觸發訊息
    await bridge.ensureAlive({ drainInboundHistory: false });
    const { handleCliBridgeReply, extractAttachments } = await import("./reply.js");
    const { text: attachmentText, imageBlocks } = await extractAttachments(triggerMsg);
    let fullText = triggerMsg.content.replace(/<@!?\d+>/g, "").trim() + attachmentText;

    log.info(`[cli-bridge] auto-spawn 路由：${label} channel=${channelId}`);
    void handleCliBridgeReply(bridge, fullText, triggerMsg, {
      showToolCalls: "none",
    } as Parameters<typeof handleCliBridgeReply>[3], newConfig, imageBlocks);

    // 持久化到 cli-bridges.json
    // 先 update snapshot 再 save，pre-empt watchFile 觸發的 hotReload，
    // 否則 hotReload 會把 snapshot=undefined 跟新檔 diff 判定為「config 變了」
    // 立刻 shutdown 剛 spawn 出來的 bridge
    const allConfigs = loadAllCliBridgeConfigs();
    const persisted = { ...newConfig, enabled: true };
    allConfigs.push(persisted);
    _lastConfigJson.set(channelId, configSnapshotJson(persisted, channelId));
    saveCliBridgeConfigs(allConfigs);
    log.info(`[cli-bridge] auto-spawn 已持久化：${label}`);
  } catch (err) {
    log.error(`[cli-bridge] auto-spawn 失敗：${err instanceof Error ? err.message : String(err)}`);
    bridges.delete(channelId);
    bridgesByLabel.delete(label);
  }
}

/**
 * 建立並註冊一條 bridge（dm.ts auto-spawn 用）：
 * new CliBridge → sender init → 掛 messageCreate → 預更新 snapshot → 持久化到 cli-bridges.json。
 * 不 spawn CLI process（lazy start），由呼叫端 ensureAlive 喚醒。
 * `cfg.channels` 必須只含這一個 channelId（持久化時整條 config 直接 push）。
 */
export async function registerBridge(
  channelId: string,
  cfg: CliBridgeConfig,
  channelConfig: CliBridgeChannelConfig,
): Promise<CliBridge> {
  if (!_discordClient) throw new Error("[cli-bridge] registerBridge: discordClient 未初始化");
  const existing = bridges.get(channelId);
  if (existing) return existing;

  const bridge = new CliBridge(channelConfig.label, channelId, cfg, channelConfig);
  bridges.set(channelId, bridge);
  bridgesByLabel.set(channelConfig.label, bridge);
  try {
    const sender = createBridgeSender(_discordClient, { botToken: cfg.botToken });
    await sender.init(channelId);
    bridge.setSender(sender);
    if (sender.mode === "independent-bot") {
      sender.onMessage((m: Message) => { handleIndependentBotMessage(bridge, m); });
    }

    // 先 update snapshot 再 save，pre-empt watchFile 觸發的 hotReload（同 autoSpawnBridge）
    const allConfigs = loadAllCliBridgeConfigs();
    allConfigs.push({ ...cfg, enabled: true });
    _lastConfigJson.set(channelId, configSnapshotJson(cfg, channelId));
    saveCliBridgeConfigs(allConfigs);
    log.info(`[cli-bridge] 已註冊並持久化 bridge：${channelConfig.label} → channel ${channelId}`);
    return bridge;
  } catch (err) {
    bridges.delete(channelId);
    bridgesByLabel.delete(channelConfig.label);
    throw err;
  }
}

// ── 主 bot 路徑：頻道 bridge 判定 + 討論串接父頻道 bridge ───────────────────

/**
 * 主 bot 收到的這則訊息會不會由這條 bridge 接手（discord.ts 據此略過 CatClaw 文字 skill 比對）。
 * 獨立 bot 頻道由它自己的 client 收 → 算接手（主 bot 不處理）；主 bot 模式看這條的 requireMention；
 * sender 還沒就緒 → 不算（discord.ts 的 bridge 路由同樣會掉回 agent-loop）。
 */
export function bridgeTakesMainBotMessage(bridge: CliBridge, mentionsBot: (botUserId: string) => boolean): boolean {
  let sender: BridgeSender;
  try { sender = bridge.getSender(); } catch { return false; }
  if (sender.mode === "independent-bot") return true;
  if (!bridge.getChannelConfig().requireMention) return true;
  const botUserId = sender.getBotUserId();
  return botUserId ? mentionsBot(botUserId) : true;
}

/**
 * 以父頻道的 bridge 設定組出討論串的 bridge 設定：CLI 參數與 channel 設定（含 requireMention）照抄，
 * label 換成 `<父label>-t-<討論串ID>`（top-level label 一起換：persistSessionId 靠它找條目，必須唯一），
 * 不帶 sessionId = 討論串是獨立一段對話。父條目有 botToken（獨立 bot 模式）→ null，主 bot 路徑不替它長 bridge。
 */
export function threadBridgeConfigFromParent(
  parentCfg: CliBridgeConfig,
  parentChannelCfg: CliBridgeChannelConfig,
  parentLabel: string,
  threadId: string,
): { cfg: CliBridgeConfig; channelConfig: CliBridgeChannelConfig } | null {
  if (parentCfg.botToken) return null;
  const label = `${parentLabel}-t-${threadId}`;
  const channelConfig: CliBridgeChannelConfig = { ...parentChannelCfg, label };
  delete channelConfig.sessionId;
  delete channelConfig.autoNameSuffix;
  return { cfg: { ...parentCfg, enabled: true, label, channels: { [threadId]: channelConfig } }, channelConfig };
}

/** 同一討論串的併發訊息共用同一個建立中的 Promise（registerBridge 先登記、後 init sender，第二則不能拿到半成品） */
const _threadSpawning = new Map<string, Promise<CliBridge | null>>();

/**
 * 主 bot 收到頻道訊息時取這個頻道的 bridge（discord.ts 用）。
 * 討論串自己沒有、父頻道有主 bot 模式 bridge 且會接這則（同 requireMention 規則）→ 以父條目為範本建一條，
 * 經 registerBridge 持久化到 cli-bridges.json，重啟後由 initBridgesFromConfig 照常重建。
 * 呼叫端負責先過主 bot 的頻道過濾（guild／channel allow、allowFrom 等），這裡不重判。
 * @param parentId 討論串的父頻道 ID；不是討論串（或不該長 bridge）傳 null
 */
export async function getOrCreateChannelBridge(
  channelId: string,
  parentId: string | null,
  mentionsBot: (botUserId: string) => boolean,
): Promise<CliBridge | undefined> {
  const pending = _threadSpawning.get(channelId);
  if (pending) return (await pending) ?? undefined;
  const existing = bridges.get(channelId);
  if (existing || !parentId) return existing;

  const parent = bridges.get(parentId);
  if (!parent || !bridgeTakesMainBotMessage(parent, mentionsBot)) return undefined;
  const plan = threadBridgeConfigFromParent(parent.getBridgeConfig(), parent.getChannelConfig(), parent.label, channelId);
  if (!plan) return undefined;

  const label = plan.channelConfig.label;
  const p = registerBridge(channelId, plan.cfg, plan.channelConfig)
    .then((b): CliBridge | null => {
      log.info(`[cli-bridge] 討論串接上父頻道 bridge：${label}（父 ${parent.label}）→ channel ${channelId}`);
      return b;
    })
    .catch((err): CliBridge | null => {
      log.error(`[cli-bridge] 討論串 bridge 建立失敗：${label} — ${err instanceof Error ? err.message : String(err)}`);
      return null;
    })
    .finally(() => _threadSpawning.delete(channelId));
  _threadSpawning.set(channelId, p);
  return (await p) ?? undefined;
}

/**
 * 跨頻道路由：將訊息交給指定 bridge 處理（suspended bridge 復活後處理）
 */
function handleCrossChannelRoute(bridge: CliBridge, msg: Message): void {
  void (async () => {
    try {
      await bridge.ensureAlive({ drainInboundHistory: false });
      const { handleCliBridgeReply, extractAttachments } = await import("./reply.js");
      const { text: attachmentText, imageBlocks } = await extractAttachments(msg);
      let fullText = msg.content.replace(/<@!?\d+>/g, "").trim() + attachmentText;
      const bridgeConfig = bridge.getBridgeConfig();

      const sender = bridge.getSender();
      let senderOverride: import("./discord-sender.js").BridgeSender | undefined;
      const ch = msg.channel;
      if (ch.isSendable()) senderOverride = sender.withChannel(ch);

      log.info(`[cli-bridge] 跨頻道路由執行：${bridge.label} → channel=${msg.channelId}`);
      void handleCliBridgeReply(bridge, fullText, msg, {
        showToolCalls: "none",
      } as Parameters<typeof handleCliBridgeReply>[3], bridgeConfig, imageBlocks, senderOverride, msg.channelId);
    } catch (err) {
      log.error(`[cli-bridge] 跨頻道路由失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  })();
}

/**
 * 獨立 bot messageCreate handler
 */
function handleIndependentBotMessage(bridge: CliBridge, msg: Message): void {
  // DM：不走 mention / home-channel 邏輯，交給 dm.ts（白名單 + 每人一條 bridge）
  if (msg.channel.isDMBased()) {
    if (!claimMessage(msg.id)) return;
    const source = dmSourceFromBridge(bridge);
    if (source) void handleDmMessage(msg, source);
    return;
  }

  const isHomeChannel = msg.channelId === bridge.channelId;

  const sender = bridge.getSender();
  const myBotId = sender.getBotUserId();

  // ── Mention 解析（channel check 前，跨頻道 mention 需要先判斷） ──
  const mentionPattern = /<@!?(\d+)>/g;
  const contentMentionIds = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = mentionPattern.exec(msg.content)) !== null) contentMentionIds.add(m[1]!);

  const allRegisteredBotIds = getCliBridgeBotUserIds();
  if (_discordClient?.user) allRegisteredBotIds.add(_discordClient.user.id);

  const mentionedBotIds = new Set<string>();
  for (const botId of allRegisteredBotIds) {
    if (contentMentionIds.has(botId)) mentionedBotIds.add(botId);
  }

  const mentionedExternalBot = msg.mentions.users.some(u => u.bot && !allRegisteredBotIds.has(u.id));
  const hasMentionedAnyBot = mentionedBotIds.size > 0 || mentionedExternalBot;
  const iAmMentioned = myBotId ? mentionedBotIds.has(myBotId) : false;

  // 非綁定頻道：跨頻道 mention 路由
  if (!isHomeChannel) {
    if (!iAmMentioned) return;
    // 防重複：同一則訊息只處理一次
    if (!claimMessage(msg.id)) return;

    // 路由到最適合的 bridge 或 auto-spawn
    const target = findOrSpawnBridgeForChannel(msg.channelId, msg);
    if (!target) {
      // auto-spawn 已觸發（async），或完全沒有 bridge → fallback agent loop
      log.info(`[cli-bridge] 跨頻道 mention：channel=${msg.channelId} → ${bridges.size > 0 ? "auto-spawn" : "fallback agent loop"}`);
      return;
    }
    if (target !== bridge) {
      // 路由到另一個 bridge（suspended 的那個）
      log.info(`[cli-bridge] 跨頻道 mention 轉交：${bridge.label} → ${target.label} channel=${msg.channelId}`);
      handleCrossChannelRoute(target, msg);
      return;
    }
    log.info(`[cli-bridge] ${bridge.label} 跨頻道 mention：channel=${msg.channelId}`);
  }

  // Bot-to-Bot circuit breaker
  if (msg.author.bot) {
    if (!checkBotMessage(msg.channelId, config.botCircuitBreaker)) {
      log.info(`[cli-bridge] bot-circuit-breaker 攔截：${bridge.label} channel=${msg.channelId}`);
      return;
    }
  } else {
    resetOnHumanMessage(msg.channelId);
  }

  if (hasMentionedAnyBot && !iAmMentioned) {
    _appendInboundHistory(bridge, msg);
    log.info(`[cli-bridge] ${bridge.label} 忽略：訊息 mention 了其他 bot (mentioned=${[...mentionedBotIds].join(",")})`);
    return;
  }

  const channelConfig = bridge.getChannelConfig();
  if (!hasMentionedAnyBot && channelConfig.requireMention) {
    _appendInboundHistory(bridge, msg);
    return;
  }

  // 文字口令「開新對話」等 → 等同 /session action:new，不轉給 CLI
  if (isHomeChannel && !msg.author.bot && isNewSessionCommand(msg.content)) {
    void (async () => {
      try {
        // rebuild 可能銷毀舊 bot client，先用舊 client 回覆，完成通知走新 bridge 的 sender
        await msg.reply("⏳ 開新對話中…");
        log.info(`[cli-bridge] ${bridge.label} 文字口令開新 session by=${msg.author.tag}`);
        const newBridge = await startNewSession(msg.channelId);
        await newBridge?.getSender().send("✅ 已開新對話（舊 session 已清除，下次對話建立新 session）");
      } catch (err) {
        log.error(`[cli-bridge] ${bridge.label} 文字口令開新 session 失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    })();
    return;
  }

  void (async () => {
    try {
      await bridge.ensureAlive({ drainInboundHistory: false });
      const { handleCliBridgeReply, extractAttachments } = await import("./reply.js");
      const { text: attachmentText, imageBlocks } = await extractAttachments(msg);
      let fullText = msg.content + attachmentText;
      const bridgeConfig = bridge.getBridgeConfig();

      // 消費 inbound history（home channel + 跨頻道統一走 inbound 機制）
      // 跨頻道：消費來源頻道的 inbound history
      if (!isHomeChannel) {
        const crossCtx = await consumeBridgeInboundHistory(bridge, msg.channelId);
        if (crossCtx) {
          fullText = crossCtx + "\n---\n" + fullText;
        }
      }
      // home channel inbound（未處理的訊息）
      const inboundCtx = await consumeBridgeInboundHistory(bridge);
      if (inboundCtx) {
        fullText = inboundCtx + "\n---\n" + fullText;
      }

      // 移除 mention prefix
      fullText = fullText.replace(/<@!?\d+>/g, "").trim();

      // 跨頻道：用 withChannel 建立指向來源頻道的 proxy sender
      let senderOverride: import("./discord-sender.js").BridgeSender | undefined;
      if (!isHomeChannel) {
        const ch = msg.channel;
        if (ch.isSendable()) senderOverride = sender.withChannel(ch);
      }

      log.info(`[cli-bridge] independent bot 路由：${bridge.label} channel=${msg.channelId}${isHomeChannel ? "" : " (跨頻道)"}`);
      void handleCliBridgeReply(bridge, fullText, msg, {
        showToolCalls: "none",
      } as Parameters<typeof handleCliBridgeReply>[3], bridgeConfig, imageBlocks, senderOverride,
        isHomeChannel ? undefined : msg.channelId);
    } catch (err) {
      log.error(`[cli-bridge] independent bot handler error: ${err instanceof Error ? err.message : String(err)}`);
    }
  })();
}

/** 記錄未處理訊息到 inbound history（bridge scope） */
function _appendInboundHistory(bridge: CliBridge, msg: Message): void {
  void (async () => {
    try {
      const { getInboundHistoryStore } = await import("../discord/inbound-history.js");
      const store = getInboundHistoryStore();
      if (!store || !msg.content.trim()) return;
      store.append(msg.channelId, {
        ts: new Date().toISOString(),
        platform: "discord",
        channelId: msg.channelId,
        authorId: msg.author.id,
        authorName: msg.author.displayName,
        content: msg.content.trim(),
        wasProcessed: false,
      }, `bridge:${bridge.label}`);
    } catch (e) { log.debug(`[cli-bridge] inbound history append 失敗：${e instanceof Error ? e.message : String(e)}`); }
  })();
}

/** 消費 inbound history（bridge scope），回傳 context string 或 null。可指定 channelId（跨頻道用） */
export async function consumeBridgeInboundHistory(bridge: CliBridge, channelId?: string): Promise<string | null> {
  try {
    const { getInboundHistoryStore } = await import("../discord/inbound-history.js");
    const store = getInboundHistoryStore();
    if (!store) return null;
    const targetChannel = channelId ?? bridge.channelId;
    const scope = `bridge:${bridge.label}`;
    const result = await store.consumeForInjection(
      targetChannel,
      { enabled: true, fullWindowHours: 24, decayWindowHours: 168, bucketBTokenCap: 600, decayIITokenCap: 300, inject: { enabled: true } },
      undefined,
      scope,
    );
    if (!result) return null;
    log.info(`[cli-bridge] inbound-history inject: ${bridge.label} channel=${targetChannel} entries=${result.entriesCount}`);
    return result.text;
  } catch { return null; }
}

/**
 * 以 channelId 查詢對應的 CliBridge。
 */
export function getCliBridge(channelId: string): CliBridge | undefined {
  return bridges.get(channelId);
}

/**
 * 以 label 查詢 CliBridge（Dashboard API 用）。
 */
export function getCliBridgeByLabel(label: string): CliBridge | undefined {
  return bridgesByLabel.get(label);
}

/**
 * 列出所有 bridge（Dashboard 用）。
 */
export function getAllBridges(): Array<{
  label: string;
  channelId: string;
  status: string;
  sessionId: string | null;
}> {
  return Array.from(bridges.entries()).map(([channelId, bridge]) => ({
    label: bridge.label,
    channelId,
    status: bridge.status,
    sessionId: bridge.currentSessionId,
  }));
}

/**
 * 取得所有 CLI bridge 的 bot user ID 集合（mention 路由判斷用）。
 */
export function getCliBridgeBotUserIds(): Set<string> {
  const ids = new Set<string>();
  for (const bridge of bridges.values()) {
    try {
      const sender = bridge.getSender();
      const botId = sender.getBotUserId();
      if (botId) ids.add(botId);
    } catch {
      // sender 未初始化（bridge 啟動失敗）→ 跳過
    }
  }
  return ids;
}

/**
 * 寫回單一 channel 的 autoNameSuffix 到 cli-bridges.json。
 * 先更新 `_lastConfigJson` snapshot 以 pre-empt hot-reload 比對，避免引發多餘 rebuild。
 */
export function persistChannelAutoNameSuffix(channelId: string, suffix: string | null): void {
  const all = loadAllCliBridgeConfigs();
  const cfg = all.find(c => c.channels[channelId]);
  if (!cfg) return;
  const chCfg = cfg.channels[channelId];
  if (!chCfg) return;
  if ((chCfg.autoNameSuffix ?? null) === (suffix ?? null)) return;
  chCfg.autoNameSuffix = suffix;
  _lastConfigJson.set(channelId, configSnapshotJson(cfg, channelId));
  saveCliBridgeConfigs(all);
  log.debug(`[cli-bridge] persistChannelAutoNameSuffix: channel=${channelId} suffix=${suffix}`);
}

// ── Hot-reload ──────────────────────────────────────────────────────────────

let _watching = false;

function watchConfigFile(): void {
  if (_watching) return;
  if (config.hotReload?.cliBridges === false) {
    log.info("[cli-bridge] hot-reload 已停用（hotReload.cliBridges=false）");
    return;
  }
  const configPath = getConfigPath();
  _watching = true;

  watchFile(configPath, { interval: 2000 }, () => {
    log.info(`[cli-bridge] cli-bridges.json 變更偵測，執行 hot-reload`);
    void hotReload();
  });

  log.info(`[cli-bridge] 已啟動 ${CONFIG_FILENAME} 監聽（hot-reload）`);
}

/** 快速比較：config 是否有變化（JSON 序列化比對，排除 sessionId） */
const _lastConfigJson = new Map<string, string>();

/** 產生比較用 JSON（排除 sessionId，避免 persist 觸發不必要的 hot-reload） */
function configSnapshotJson(config: CliBridgeConfig, channelId: string): string {
  const chCfg = { ...config.channels[channelId] };
  delete (chCfg as Record<string, unknown>)["sessionId"];
  const top = { ...config, channels: { [channelId]: chCfg } };
  return JSON.stringify(top);
}

/**
 * 立即觸發 hot-reload（給 dashboard save 等明確 user 操作用，不等 watchFile interval）
 *
 * 議題：~/WellsDB/封存/CatClaw議題追蹤/已處理/2026-05-14_優化_[已實作]_CLIBridge設定儲存後重啟套用.md
 * decision = 已啟動的cli應該要終止並重啟；保證 save 後立即 shutdown + rebuild
 */
export async function triggerHotReload(): Promise<void> {
  log.info(`[cli-bridge] 手動觸發 hot-reload`);
  await hotReload();
}

/**
 * hotReload mutex：
 * - triggerHotReload + watchFile 同時觸發時，避免兩條 hotReload 平行對同一 bridge
 *   call shutdown，把 bridge 拖進「draining 30 秒黑洞」期間每則訊息都噴
 *   ❌ bridge 正在關閉。
 * - 第二個 call 進來時若正在跑，僅標記 pending；第一個跑完會接著再跑一次，
 *   接住期間任何 disk 變更，不會漏 hot-reload。
 */
let _hotReloadRunning = false;
let _hotReloadPending = false;

async function hotReload(): Promise<void> {
  if (_hotReloadRunning) {
    _hotReloadPending = true;
    log.info(`[cli-bridge] hot-reload 已在執行，標記 pending 等當前完成後再跑`);
    return;
  }
  _hotReloadRunning = true;
  try {
    do {
      _hotReloadPending = false;
      await doHotReload();
    } while (_hotReloadPending);
  } finally {
    _hotReloadRunning = false;
  }
}

async function doHotReload(): Promise<void> {
  if (!_discordClient) return;

  const newConfigs = loadCliBridgeConfigs();

  // 收集新 config 中所有 channelId → config 對照
  const newChannelMap = new Map<string, { config: CliBridgeConfig; json: string }>();
  for (const config of newConfigs) {
    for (const channelId of Object.keys(config.channels)) {
      newChannelMap.set(channelId, {
        config,
        json: configSnapshotJson(config, channelId),
      });
    }
  }

  // 關閉被移除或設定變更的 bridge
  for (const [channelId, bridge] of bridges) {
    const entry = newChannelMap.get(channelId);
    if (!entry) {
      // 已移除
      log.info(`[cli-bridge] hot-reload: 關閉 ${bridge.label}（已從設定移除）`);
      await bridge.shutdown();
      bridges.delete(channelId);
      bridgesByLabel.delete(bridge.label);
      _lastConfigJson.delete(channelId);
    } else if (_lastConfigJson.get(channelId) !== entry.json) {
      // 設定變更 → 關閉重建
      log.info(`[cli-bridge] hot-reload: ${bridge.label} 設定變更，重建`);
      await bridge.shutdown();
      bridges.delete(channelId);
      bridgesByLabel.delete(bridge.label);
      _lastConfigJson.delete(channelId);
    }
  }

  // 啟動新增 / 需重建的 bridge
  for (const config of newConfigs) {
    const newBridges = initBridgesFromConfig(config);
    for (const bridge of newBridges) {
      try {
        const sender = createBridgeSender(_discordClient, {
          botToken: config.botToken,
        });
        await sender.init(bridge.channelId);
        bridge.setSender(sender);

        if (sender.mode === "independent-bot") {
          sender.onMessage((msg: Message) => {
            handleIndependentBotMessage(bridge, msg);
          });
          try {
            const indClient = (sender as import("./discord-sender.js").IndependentBotSender).getClient();
            if (!_slashRegistered.has(indClient)) {
              const { registerSlashCommands, setupSlashCommands } = await import("../slash.js");
              await registerSlashCommands(indClient);
              setupSlashCommands(indClient);
              _slashRegistered.add(indClient);
            }
          } catch { /* slash 註冊失敗不影響 bridge 運作 */ }
        }

        // 記錄 config snapshot（排除 sessionId）
        _lastConfigJson.set(bridge.channelId, configSnapshotJson(config, bridge.channelId));

        const idleSuspendMs = config.idleSuspendMs ?? DEFAULT_IDLE_SUSPEND_MS;
        if (idleSuspendMs <= 0) {
          await bridge.start();
          log.info(`[cli-bridge] hot-reload: ${bridge.label} 啟動成功（keepalive） sender=${sender.mode}`);
        } else {
          log.info(`[cli-bridge] hot-reload: ${bridge.label} 就緒（suspended） sender=${sender.mode}`);
        }
      } catch (err) {
        log.error(`[cli-bridge] hot-reload: ${bridge.label} 啟動失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  log.info(`[cli-bridge] hot-reload 完成（${bridges.size} 個 bridge）`);
}

/** 開新 CLI session：清 sessionId（runtime + json）→ 重建 bridge。呼叫者：slash /session new、文字口令「開新對話」 */
export async function startNewSession(channelId: string): Promise<CliBridge | null> {
  bridges.get(channelId)?.clearSessionId();
  return rebuildBridgeForChannel(channelId, (_c, chc) => {
    delete chc.sessionId;
  });
}

const NEW_SESSION_PHRASES = new Set([
  "開新對話", "新對話", "開新session", "新session", "開新的對話",
  "重置對話", "重置session", "重開對話", "重新對話", "清空對話", "清除對話",
  "newsession", "/new", "/clear", "/reset",
]);

/** 整則訊息（去 mention、空白、句尾標點）等於口令才算，避免句中提到「新對話」誤觸。dm.ts 也用 */
export function isNewSessionCommand(content: string): boolean {
  const normalized = content
    .replace(/<@!?\d+>/g, "")
    .replace(/[\s!！。.~～]+/g, "")
    .toLowerCase();
  return NEW_SESSION_PHRASES.has(normalized);
}

/**
 * 原子重建單一 channel 的 bridge：
 * 1. 載入當前 cli-bridges.json
 * 2. 呼叫 mutator 修改對應 config / channelConfig
 * 3. 預先更新 _lastConfigJson（pre-empt watchFile 觸發的 hotReload，防止 double-rebuild）
 * 4. 寫回 cli-bridges.json
 * 5. 關閉舊 bridge → 建立並啟動新 bridge
 *
 * 呼叫者：slash /cd、/session new、/session set
 * 取代原本的「setWorkingDir 直接重啟 + saveCliBridgeConfigs 觸發 hot-reload」雙重啟路徑
 */
export async function rebuildBridgeForChannel(
  channelId: string,
  mutator: (cfg: CliBridgeConfig, channelCfg: CliBridgeChannelConfig) => void,
): Promise<CliBridge | null> {
  if (!_discordClient) {
    throw new Error("[cli-bridge] rebuildBridgeForChannel: discordClient 未初始化");
  }

  const allConfigs = loadAllCliBridgeConfigs();
  const cfg = allConfigs.find(c => c.channels[channelId]);
  if (!cfg) {
    log.warn(`[cli-bridge] rebuildBridgeForChannel: 找不到 channel ${channelId} 的 config`);
    return null;
  }
  const channelCfg = cfg.channels[channelId]!;

  mutator(cfg, channelCfg);

  // Pre-empt hot-reload：先更新 snapshot，watchFile 後續觸發 hotReload 會判定無變更
  _lastConfigJson.set(channelId, configSnapshotJson(cfg, channelId));

  saveCliBridgeConfigs(allConfigs);

  // 關閉舊 bridge
  const oldBridge = bridges.get(channelId);
  if (oldBridge) {
    log.info(`[cli-bridge] rebuild: 關閉舊 bridge ${oldBridge.label}`);
    await oldBridge.shutdown();
    bridges.delete(channelId);
    bridgesByLabel.delete(oldBridge.label);
  }

  // 若 config 未 enabled 則不重建
  if (!cfg.enabled) {
    log.info(`[cli-bridge] rebuild: config ${cfg.label} 已停用，不重建`);
    _lastConfigJson.delete(channelId);
    return null;
  }

  // 建立新 bridge（單一 channel 範圍）
  const effectiveLabel = channelCfg.label || cfg.label;
  const bridge = new CliBridge(effectiveLabel, channelId, cfg, channelCfg);
  bridges.set(channelId, bridge);
  bridgesByLabel.set(effectiveLabel, bridge);

  try {
    const sender = createBridgeSender(_discordClient, { botToken: cfg.botToken });
    await sender.init(channelId);
    bridge.setSender(sender);
    log.info(`[cli-bridge] rebuild: ${bridge.label} sender=${sender.mode}`);

    if (sender.mode === "independent-bot") {
      sender.onMessage((msg: Message) => {
        handleIndependentBotMessage(bridge, msg);
      });
      try {
        const indClient = (sender as import("./discord-sender.js").IndependentBotSender).getClient();
        if (!_slashRegistered.has(indClient)) {
          const { registerSlashCommands, setupSlashCommands } = await import("../slash.js");
          await registerSlashCommands(indClient);
          setupSlashCommands(indClient);
          _slashRegistered.add(indClient);
        }
      } catch { /* slash 註冊��敗不影響 bridge 運作 */ }
    }

    await bridge.start();
    log.info(`[cli-bridge] rebuild: ${bridge.label} 啟動成功`);
    return bridge;
  } catch (err) {
    log.error(`[cli-bridge] rebuild: ${bridge.label} 啟動失敗：${err instanceof Error ? err.message : String(err)}`);
    bridges.delete(channelId);
    bridgesByLabel.delete(effectiveLabel);
    throw err;
  }
}

/**
 * 關閉所有 bridge（graceful close）。
 */
export async function shutdownAllBridges(): Promise<void> {
  stopIdleScanner();
  // 停止監聽
  const configPath = getConfigPath();
  unwatchFile(configPath);
  _watching = false;
  const all = Array.from(bridges.values());
  await Promise.allSettled(all.map(b => b.shutdown()));
  bridges.clear();
  bridgesByLabel.clear();
  log.info(`[cli-bridge] 所有 bridge 已關閉`);
}

// ── Idle Suspend Scanner ────────────────────────────────────────────────────

const DEFAULT_IDLE_SUSPEND_MS = 1_800_000; // 30 分鐘
const IDLE_SCAN_INTERVAL_MS = 30_000;
let _idleScannerTimer: ReturnType<typeof setInterval> | null = null;

function startIdleScanner(): void {
  if (_idleScannerTimer) return;
  _idleScannerTimer = setInterval(() => {
    void scanIdleBridges();
  }, IDLE_SCAN_INTERVAL_MS);
  log.info("[cli-bridge] idle scanner 已啟動");
}

function stopIdleScanner(): void {
  if (_idleScannerTimer) {
    clearInterval(_idleScannerTimer);
    _idleScannerTimer = null;
  }
}

async function scanIdleBridges(): Promise<void> {
  const now = Date.now();
  for (const bridge of bridges.values()) {
    if (bridge.status !== "idle") continue;
    const idleMs = bridge.getBridgeConfig().idleSuspendMs ?? DEFAULT_IDLE_SUSPEND_MS;
    if (idleMs <= 0) continue;
    if (now - bridge.lastUsedAt > idleMs) {
      log.info(`[cli-bridge] ${bridge.label} 閒置 ${Math.round((now - bridge.lastUsedAt) / 1000)}s，自動 suspend`);
      try {
        await bridge.suspend();
      } catch (err) {
        log.error(`[cli-bridge] ${bridge.label} suspend 失敗：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}
