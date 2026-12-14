# Reference: judy bridge 頻道專處理 CatClaw議題追蹤

- Scope: shared
- Author: wellstseng
- Source: commit:3d30cd4 2026-05-10（原對話已逾保留期）
- Confidence: [固]
- Trigger: 議題追蹤, CatClaw議題追蹤, judy bridge, 階段議題, 議題頻道, 1498730217278148659
- Last-used: 2026-04-30
- Confirmations: 1

## 知識

- [固] CatClaw 議題追蹤資料夾已封存在 `~/WellsDB/封存/CatClaw議題追蹤/`（含 `已處理/`），唯讀留存、不再新增議題；舊路徑 `~/WellsDB/CatClaw議題追蹤/` 已不存在。原始碼註解裡的「議題：…」已指到封存路徑。
- [固] CLI Bridge 頻道 `judy-1498730217278148659` 當初專門處理這些議題；議題檔命名 `YYYY-MM-DD_{type}_{title}.md`，type 含 `BUG / 優化 / 議題`，frontmatter 含 `type / priority / status / date / source / decision`。
- [固] 當時的流程：讀議題 → Plan Mode → 改 code → tsc → 上 GIT → status=closed＋補 closed-at 與 commit → 搬到 `已處理/`。

## 行動

- 要查舊議題的處理紀錄或 decision，到 `~/WellsDB/封存/CatClaw議題追蹤/已處理/` 找；不在 WellsDB 建新議題檔。
