import { join } from "node:path";
import { log } from "../logger.js";
import { getMemoryEngine } from "../memory/engine.js";
import { writeAtom, touchAtom } from "../memory/atom.js";
import { findSensitiveWords } from "../memory/write-gate.js";
import type { CatClawEvents } from "../core/event-bus.js";
import type { KnowledgeItem } from "../memory/extract.js";
import type { AtomFragment } from "../memory/recall.js";
type EventBus = {
  on<K extends keyof CatClawEvents>(event: K, listener: (...args: CatClawEvents[K]) => void): unknown;
};

export interface ExtractorConfig {
  accumCharThreshold?: number;
  accumTurnThreshold?: number;
  cooldownMs?: number;
}

function layerDir(globalDir: string, layer: KnowledgeItem["targetLayer"], ctx: { projectId?: string; accountId: string }): string {
  switch (layer) {
    case "project":
      return ctx.projectId ? join(globalDir, "projects", ctx.projectId) : join(globalDir, "accounts", ctx.accountId);
    case "account":
      return join(globalDir, "accounts", ctx.accountId);
    case "global":
    default:
      return globalDir;
  }
}

/**
 * 背景萃取的落層：global／project 層所有使用者都會撈到，萃取內容（含觸發詞）有個人隱私或內網位址字眼時
 * 沒人能判斷該不該公開 → 降到說話者自己的 account 層（對拍 ~/.claude 背景萃取「命中就不寫進共用層」）。
 * 累積的對話裡有不只一人發言（群組頻道）→ 分不出是誰的資訊，降層會放進別人的私人層 → 不寫（layer=null）。
 */
export function decideExtractLayer(
  text: string,
  targetLayer: KnowledgeItem["targetLayer"],
  speakerCount = 1,
): { layer: KnowledgeItem["targetLayer"] | null; sensitiveWords: string[] } {
  const sensitiveWords = findSensitiveWords(text);
  if (sensitiveWords.length === 0) return { layer: targetLayer, sensitiveWords };
  if (speakerCount > 1) return { layer: null, sensitiveWords };
  return { layer: "account", sensitiveWords };
}

/** 把內容前 N 字轉為安全檔名：只過濾檔名禁止字元（保留中文/Unicode） */
function safeName(content: string): string {
  return content
    .slice(0, 20)
    .replace(/[\/\\:*?"<>|\s]+/g, "_")  // 檔名禁止字元 + 空白 → _
    .replace(/^_+|_+$/g, "")              // 去頭尾 _
    .slice(0, 20) || "untitled";
}

/** 生成可讀的 timestamp（YYYYMMDD-HHmm），取代 epoch ms */
function tsName(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

// ── 累積制 buffer（per session key）─────────────────────────────────────────

interface AccumBuffer {
  turns: { user: string; assistant: string; accountId: string }[];
  totalChars: number;
  lastCtx: CatClawEvents["turn:after"][0];
}

const _accumBuffers = new Map<string, AccumBuffer>();
let _cooldownMs = 120_000;

/**
 * 萃取前向量去重門檻：cosine score ≥ 此值的既有 atom 視為已存在 → 跳過 + bump confirmations
 *
 * 議題：~/WellsDB/封存/CatClaw議題追蹤/已處理/2026-05-06_議題_[已實作]_記憶萃取品質_臨時記憶重複片段.md
 * decision = 深究、ABC 都處理；本 const 對應 Sprint 1 = 方向 A
 */
const DEDUP_THRESHOLD = 0.85;

/**
 * 查詢 item.content 是否與既有 atom 高度相似（vector cosine）
 *
 * - 借 engine.recall 既有路徑（vectorSearch=true / topK=3）
 * - 命中 vector match 且 score ≥ DEDUP_THRESHOLD → 視為重複
 * - 任何錯誤（embedding 服務不在、ollama 掛掉等）→ fallback false（不擋寫入）
 */
async function checkVectorDedup(
  content: string,
  ctx: { accountId: string; projectId?: string },
): Promise<{ duplicate: boolean; fragment?: AtomFragment }> {
  try {
    const engine = getMemoryEngine();
    const result = await engine.recall(
      content,
      { accountId: ctx.accountId, projectId: ctx.projectId, skipCache: true },
      { vectorSearch: true, vectorTopK: 3 },
    );
    if (!result.fragments?.length) return { duplicate: false };
    const top = result.fragments[0]!;
    if (top.matchedBy === "vector" && top.score >= DEDUP_THRESHOLD) {
      return { duplicate: true, fragment: top };
    }
    return { duplicate: false };
  } catch (err) {
    log.debug(`[memory-extractor] dedup 查詢失敗（fallback 直接寫入）：${err instanceof Error ? err.message : String(err)}`);
    return { duplicate: false };
  }
}

async function writeItems(items: KnowledgeItem[], ctx: { accountId: string; projectId?: string }, speakerCount = 1): Promise<void> {
  if (!items.length) return;
  const engine = getMemoryEngine();
  const { globalDir } = engine.getStatus();

  for (const item of items) {
    try {
      const { layer, sensitiveWords } = decideExtractLayer([item.content, ...(item.triggers ?? [])].join("\n"), item.targetLayer, speakerCount);
      if (layer === null) {
        log.info(`[memory-extractor] 含敏感字眼（${sensitiveWords.join("、")}）且這段對話有 ${speakerCount} 人發言，分不出是誰的資訊 → 不寫：${item.content.slice(0, 40)}`);
        continue;
      }
      if (layer !== item.targetLayer) {
        log.info(`[memory-extractor] 含敏感字眼（${sensitiveWords.join("、")}）→ ${item.targetLayer} 層改寫 account 層：${item.content.slice(0, 40)}`);
        item.targetLayer = layer;
      }
      const ns = item.targetLayer === "global" ? "global"
        : item.targetLayer === "project" ? `project/${ctx.projectId ?? "default"}`
        : `account/${ctx.accountId}`;
      const gate = await engine.checkWrite(item.content, ns);
      if (!gate.allowed) {
        log.debug(`[memory-extractor] write-gate 阻擋 (${gate.reason})：${item.content.slice(0, 40)}`);
        continue;
      }

      // 萃取前向量去重：與既有 atom 高度相似 → 跳過寫入 + bump confirmations
      const dedup = await checkVectorDedup(item.content, ctx);
      if (dedup.duplicate && dedup.fragment) {
        try { touchAtom(dedup.fragment.atom.path); } catch { /* 觸碰失敗不致命 */ }
        log.info(`[memory-extractor] dedup skip: "${item.content.slice(0, 40)}" ≈ ${dedup.fragment.atom.name} (cos=${dedup.fragment.score.toFixed(3)})`);
        continue;
      }

      const name = `ext_${tsName()}_${safeName(item.content)}`;
      const dir = layerDir(globalDir, item.targetLayer, ctx);
      writeAtom(dir, name, {
        description: item.content.slice(0, 60),
        confidence: "[臨]",
        scope: item.targetLayer,
        namespace: ns,
        triggers: item.triggers,
        content: item.content,
      });
      log.debug(`[memory-extractor] 寫入 ${name} → ${dir}`);
    } catch (err) {
      log.debug(`[memory-extractor] 寫入失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

async function flushAccumBuffer(sessionKey: string, reason: string): Promise<void> {
  const buf = _accumBuffers.get(sessionKey);
  if (!buf || buf.turns.length === 0) return;
  _accumBuffers.delete(sessionKey);

  const ctx = buf.lastCtx;
  const combinedUser = buf.turns.map(t => t.user).join("\n");
  const combinedAssistant = buf.turns.map(t => t.assistant).join("\n");

  log.info(`[memory-extractor] flush(${reason})：${buf.turns.length} turns, ${buf.totalChars} chars, session=${sessionKey.slice(0, 20)}`);

  try {
    const engine = getMemoryEngine();
    const items = await engine.extractPerTurn(combinedAssistant, {
      accountId: ctx.accountId,
      projectId: ctx.projectId,
      namespace: ctx.projectId ? `project/${ctx.projectId}` : `account/${ctx.accountId}`,
      userInput: combinedUser,
      cooldownMs: _cooldownMs,
    });
    await writeItems(items, ctx, new Set(buf.turns.map(t => t.accountId)).size);
  } catch (err) {
    log.debug(`[memory-extractor] flush 萃取失敗：${err instanceof Error ? err.message : String(err)}`);
  }
}

export function initMemoryExtractor(eventBus: EventBus, cfg?: ExtractorConfig): void {
  const accumCharThreshold = cfg?.accumCharThreshold ?? 500;
  const accumTurnThreshold = cfg?.accumTurnThreshold ?? 5;
  _cooldownMs = cfg?.cooldownMs ?? 120_000;

  // ── 累積制：每 turn 累積，達閾值觸發萃取 ──────────────────────────────────
  eventBus.on("turn:after", (ctx, response) => {
    const sessionKey = ctx.sessionKey;
    let buf = _accumBuffers.get(sessionKey);
    if (!buf) {
      buf = { turns: [], totalChars: 0, lastCtx: ctx };
      _accumBuffers.set(sessionKey, buf);
    }
    buf.lastCtx = ctx;
    buf.turns.push({ user: ctx.prompt, assistant: response, accountId: ctx.accountId });
    buf.totalChars += ctx.prompt.length + response.length;

    if (buf.totalChars >= accumCharThreshold || buf.turns.length >= accumTurnThreshold) {
      void flushAccumBuffer(sessionKey, `accum(${buf.turns.length}t/${buf.totalChars}c)`);
    }
  });

  // ── Context 壓縮 → flush 累積（壓縮前的知識即將被丟棄）─────────────────────
  eventBus.on("context:compressed", (sessionKey) => {
    void flushAccumBuffer(sessionKey, "context:compressed");
  });

  // ── Session 結束 → flush 剩餘累積 ─────────────────────────────────────────
  eventBus.on("session:end", (sessionId) => {
    void flushAccumBuffer(sessionId, "session:end");
  });

  // ── 定期清理過期 buffer（防 session 永不結束的 leak）──────────────────────
  setInterval(() => {
    for (const [key, buf] of _accumBuffers) {
      if (buf.turns.length >= accumTurnThreshold * 2) {
        void flushAccumBuffer(key, "safety-flush");
      }
    }
  }, 5 * 60_000).unref();

  log.info(`[memory-extractor] 初始化完成（累積制：${accumCharThreshold} chars / ${accumTurnThreshold} turns）`);
}
