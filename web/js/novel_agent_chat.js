/**
 * novel_agent_chat.js — 小說產生器「🤖 AI 對話助理」浮動對話視窗
 * ============================================================================
 * 作者在浮動視窗裡用自然語言和 AI 討論，AI 透過「工具」直接讀取／修改網頁上的欄位，
 * 或呼叫網頁原本的 AI 生成功能（粗綱→章、章→節大綱、節內文、評論小說、心情軸線），也能建立寫作風格／範本。
 *
 * 【架構】對話迴圈在瀏覽器裡跑（小說資料 state 本來就在瀏覽器）：
 *   送出訊息 → 後端 /api/agent_chat_async 呼叫模型（地端 Ollama 或雲端 Claude，轉接邏輯在 agent_chat.py）
 *   → AI 直接回覆，或要求呼叫工具 → 在瀏覽器執行工具 → 把結果送回 AI → …直到 AI 給出答覆。
 *
 * 【工具三類】
 *   read   讀取類：直接執行（粗綱、章、節、角色、設定、寫作風格、LOG…）
 *   write  寫入類：先在對話裡顯示可預覽改動的「✅ 套用／❌ 拒絕」卡片（勾選「自動套用」則直接執行）
 *   run    執行類：呼叫原本的 AI 生成功能，同樣先顯示卡片；每次要好幾分鐘
 *   寫入與生成前都會存一份快照（只在記憶體、最多 30 份），卡片上的「↩️ 復原」可還原到那次修改之前。
 *   已上鎖（🔒）的章／節，AI 一律不能修改。
 *
 * 【上下文管理】
 *   - 壓縮：輸入 /compact（後面可接補充指示）或按「🗜️ 壓縮」；上一輪用量超過上下文 75% 時，送出下一則訊息前自動壓縮。
 *     壓縮＝請 AI 把目前的對話整理成一段摘要，之後只送「摘要＋新訊息」（舊訊息在畫面上變淡，仍可捲回去看）。
 *   - 地端模型上下文小：「這一輪以前」的工具結果送出時截短、圖片只在附上的那一輪送出（之後換成一行文字）。
 *     雲端 Claude 上下文大，而且歷史紀錄要保持不變（思考區塊與提示詞快取都綁定歷史），所以不截短。
 *   - 每則使用者訊息會自動附上「目前畫面狀態」（書名、章節數、選取的節、寫作風格），寫進訊息後就不再改動。
 *
 * 【存檔】對話紀錄存在 state.agentChat，按「💾 儲存雲端小說」時隨小說一起存到雲端與本機 JSON；
 *   圖片只存小縮圖（原圖只在記憶體）。供應商、模型等偏好存在瀏覽器 localStorage（agentChatSettings）。快照不存檔。
 *
 * 依賴 novel_generator_app.js 的全域：qs、state、appendLog、renderChapters、renderEditor、renderCharacters、setActive、
 *   initFloatPanel、setFloatPanelRect、expandFloatPanel、bringFloatPanelToFront、ensureGenParams、getCharId、getCharRoleName、
 *   cloudCharacters、charDropdownLabel、moveSection、restoreActiveSectionByRef、isFullscreenEditOpen、renderFullscreenEditor、
 *   aiGenChaptersFromPremise、aiGenChapterOutline、aiGenSectionContent、assembleCurrentNovelText、runSingleReview；
 *   novel_mood_axis.js 的 runMoodAxisAfterReview、moodData、moodRunning、MOOD_METRICS；writer_settings_app.js 的 WriterSettingsApp。
 */
(function () {
    'use strict';

    // ═══════════════════════════════════════════════════════════════════════
    // 一、常數與設定
    // ═══════════════════════════════════════════════════════════════════════

    // 後端位址：預設與網頁其他功能相同的 debug_server.py。
    // 除錯用：可在瀏覽器 localStorage 設定 agentApiBase（例如 http://localhost:8082）指向另一個測試中的後端
    const AGENT_API = localStorage.getItem('agentApiBase') || 'http://localhost:8081';
    const SETTINGS_KEY = 'agentChatSettings';      // localStorage：供應商、模型等偏好
    const MAX_STEPS = 24;                          // 一輪對話中 AI 連續呼叫工具的上限（避免無窮迴圈）
    const AUTO_COMPACT_RATIO = 0.75;               // 上一輪用量 ≥ 上下文 75% → 下一則訊息送出前自動壓縮
    const OLLAMA_OLD_RESULT_CHARS = 600;           // 地端：這一輪以前的工具結果送出時截短成幾個字
    const IMAGE_MAX_EDGE = 1568;                   // 送給 AI 的圖片長邊上限（px）
    const THUMB_MAX_EDGE = 160;                    // 存檔用縮圖長邊上限（px）
    const SNAPSHOT_LIMIT = 30;                     // 快照最多保留幾份（只在記憶體）
    const POLL_MS = 600;                           // 輪詢 /api/job 的間隔
    const MIN_NUM_CTX = 8192;                      // 地端上下文下限（系統提示詞＋工具說明本身就約 4.5k token）
    const INACTIVITY_MS = 600000;                  // 後端 10 分鐘沒有任何動靜 → 視為逾時
    const CLAUDE_DEFAULT_MODEL = 'claude-opus-5-5';
    const DEFAULT_SETTINGS = {
        provider: 'ollama',        // 'ollama'（地端）或 'claude'（雲端）
        ollamaModel: '',           // 空字串＝沿用主介面「🤖 AI 模型」（避免對話與寫作輪流換模型、反覆載入 VRAM）
        claudeModel: CLAUDE_DEFAULT_MODEL,
        numCtx: 16384,             // 地端上下文視窗（token）
        think: false,              // 地端：思考型模型是否先思考再回答（較慢）
        effort: 'medium',          // 雲端：思考深度 low／medium／high
        autoApply: false           // 寫入／生成是否不經卡片確認直接執行
    };

    let settings = loadSettings();
    // 後端回傳的模型清單：{ ollama:[{name,capabilities,context_length}], claude:[{id,label,context}], claude_key, anthropic_sdk }
    let models = null;

    // ── 執行期狀態（不存檔） ──
    let running = false;              // 是否正在跑一輪對話（含壓縮）
    let stopRequested = false;        // 使用者按了「⏹ 停止」
    let currentJobId = null;          // 目前呼叫模型的後端 job（停止時要取消它）
    let lastUsage = null;             // 上一次呼叫模型的用量 { context_tokens, input_tokens, output_tokens, window }
    let pendingAttachments = [];      // 尚未送出的圖片 [{ id, name, media_type, data, thumb }]
    let pendingNotes = [];            // 要附在下一則使用者訊息「畫面狀態」後面的備註（例如作者按了復原）
    const imageStore = new Map();     // 圖片原始資料（只在記憶體）：id → { media_type, data }
    const snapshots = new Map();      // 快照：id → { label, ts, data }
    const pendingApprovals = new Map(); // 等待作者按「套用／拒絕」的卡片：tool 訊息 id → resolve(decision)

    // 讀取偏好設定（localStorage），缺的欄位補預設值
    function loadSettings() {
        let s;
        try {
            s = { ...DEFAULT_SETTINGS, ...(JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')) };
        } catch (e) {
            s = { ...DEFAULT_SETTINGS };
        }
        s.numCtx = Math.max(MIN_NUM_CTX, Number(s.numCtx) || DEFAULT_SETTINGS.numCtx);
        return s;
    }
    function saveSettings() {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 二、小工具
    // ═══════════════════════════════════════════════════════════════════════

    // HTML 跳脫（文字與屬性值共用）
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    // 截短字串：超過 n 字時加「…」
    function clip(s, n) {
        s = String(s == null ? '' : s);
        return s.length > n ? s.slice(0, n) + '…' : s;
    }
    // 產生不重複的 id
    function newId(prefix) {
        return (prefix || 'm') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    }
    // 數字縮寫：12345 → 12.3k
    function fmtK(n) {
        n = Number(n) || 0;
        return n >= 1000 ? (n / 1000).toFixed(n >= 100000 ? 0 : 1) + 'k' : String(n);
    }
    // 時間：HH:MM
    function fmtTime(ts) {
        const d = new Date(ts || Date.now());
        return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }
    // 極簡 Markdown：程式碼區塊、行內程式碼、粗體、標題（換行交給 CSS white-space: pre-wrap）
    function md(text) {
        let s = esc(text || '');
        s = s.replace(/```[\w-]*\n?([\s\S]*?)```/g, (_, code) => `<pre>${code}</pre>`);
        s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
        s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
        s = s.replace(/^#{1,4}\s+(.+)$/gm, '<strong class="agent-md-h">$1</strong>');
        return s;
    }

    // 工具執行時「可預期的錯誤」（參數錯、章節不存在、已上鎖…）：訊息會原樣回報給 AI
    class ToolError extends Error { }

    // ═══════════════════════════════════════════════════════════════════════
    // 三、對話資料（state.agentChat，隨小說存檔）
    // ═══════════════════════════════════════════════════════════════════════
    // messages 每一則：
    //   { id, ts, role:'user', content, ctx（畫面狀態）, images:[{id,name,thumb}] }
    //   { id, ts, role:'assistant', content, thinking, tool_calls:[{id,name,arguments,error?}], claude_content, provider, model, usage }
    //   { id, ts, role:'tool', tool_call_id, name, args, content, is_error, card:{ status, preview, snapshotId, restored } }
    //   { id, ts, role:'summary', content }   壓縮產生的摘要；在它之前的訊息都不再送給 AI
    //   { id, ts, role:'notice', content, level }  畫面提示（錯誤、已停止…），不送給 AI

    function chatData() {
        if (!state.agentChat || !Array.isArray(state.agentChat.messages)) {
            state.agentChat = { version: 1, messages: [] };
        }
        return state.agentChat;
    }
    function msgs() {
        return chatData().messages;
    }
    // 新增一則訊息並畫到畫面上
    function pushMsg(m) {
        m.id = m.id || newId(m.role);
        m.ts = m.ts || Date.now();
        msgs().push(m);
        upsertMsgEl(m);
        return m;
    }
    function pushNotice(text, level) {
        return pushMsg({ role: 'notice', content: text, level: level || '' });
    }
    // 最後一則摘要的位置（-1＝沒有壓縮過）
    function lastSummaryIndex() {
        const list = msgs();
        for (let i = list.length - 1; i >= 0; i--) if (list[i].role === 'summary') return i;
        return -1;
    }

    // 讀入的存檔若是在對話進行中儲存的，把卡在「執行中／等待決定」的卡片標成失敗，避免畫面出現按了沒反應的按鈕
    function normalizeChat() {
        msgs().forEach(m => {
            if (m.role === 'tool' && m.card && (m.card.status === 'pending' || m.card.status === 'running')) {
                m.card.status = 'error';
                m.is_error = true;
                m.content = m.content || '（儲存小說時這個動作尚未完成，沒有執行）';
            }
        });
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 四、供應商與模型
    // ═══════════════════════════════════════════════════════════════════════

    function isClaude() {
        return settings.provider === 'claude';
    }
    // 主介面「🤖 AI 模型」目前選的模型（網頁剛開啟時清單可能還沒讀到，會是空字串）
    function mainModel() {
        return (qs('#model-select') && qs('#model-select').value) || '';
    }
    // 目前選用的模型名稱。地端選「沿用主介面」時，每次送出才去讀主介面的選擇（主介面換模型會自動跟著換）
    function currentModel() {
        if (isClaude()) return settings.claudeModel || CLAUDE_DEFAULT_MODEL;
        return settings.ollamaModel || mainModel() || ((models && models.ollama[0] && models.ollama[0].name) || '');
    }
    // 目前模型的上下文視窗（token）：地端＝使用者設定的 num_ctx；雲端＝模型上限
    function contextWindow() {
        if (isClaude()) {
            const m = models && models.claude.find(x => x.id === currentModel());
            return (m && m.context) || 1000000;
        }
        return Number(settings.numCtx) || 16384;
    }
    // 地端模型是否具備某能力（tools／vision）；清單還沒讀到時當作有
    function ollamaHas(cap) {
        if (isClaude()) return true;
        const m = models && models.ollama.find(x => x.name === currentModel());
        return !m || (m.capabilities || []).includes(cap);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 五、系統提示詞與「目前畫面狀態」
    // ═══════════════════════════════════════════════════════════════════════

    // 系統提示詞：固定不變（雲端 Claude 的提示詞快取與思考區塊都綁定它；會變動的資訊放在每則使用者訊息的 ctx）
    const SYSTEM_PROMPT = `你是「開心花園AI小說」小說產生器（novel_generator）裡的 AI 寫作助理，和作者一起寫小說。

## 回覆
- 一律使用繁體中文（台灣用語），禁止簡體字。
- 對話說明簡短直接；但作品內容（大綱、內文、寫作風格）必須完整，不要縮成梗概。
- 已經寫進欄位的長內容不必在回覆裡重貼全文，簡短說明改了什麼即可。

## 小說的欄位
- 書名、故事粗綱（整體走向）、登場角色（每個角色＝劇本中的角色名稱＋演出的角色卡）。
- 章：章標題、章描述。每章底下有多個節：節大綱（介面上叫小節標題，其實是這一節的大綱）、節內文。
- 作者備註：只有作者看得到的筆記，你只能讀，不能改。
- 章、節編號一律從 1 開始。

## 工具
- 小說資料在網頁裡，你看不到，必須用工具讀取。先用 get_novel_overview 了解結構，再用 get_chapter／get_section 讀需要的部分；不要一次讀完整本。
- 修改欄位（set_text、edit_text、add_*、delete_*、move_*、set_*、save_writer_style）與執行 AI 生成（generate_*、review_novel、generate_mood_axis）時，網頁會先顯示卡片讓作者按「套用／拒絕」；工具結果會告訴你作者的決定。被拒絕時不要重複同樣的動作，先問作者想怎麼調整。
- 工具回報錯誤（缺少參數、找不到原文…）時，能自己修正就直接修正參數重新呼叫，不必先問作者。
- 已上鎖（🔒）的章或節不能修改；需要修改時請作者先解鎖。
- 小幅修改用 edit_text（find 要一字不差地複製原文片段），整段重寫才用 set_text。
- generate_* 會呼叫網頁原本的 AI 生成功能（套用作者目前選的寫作風格、寫作範本、角色卡），每次要好幾分鐘。要大量產生內文時優先用它們，不要自己寫一整節。
- 寫作風格是一段描述文筆特色的指示文字；寫作範本是一段讓 AI 模仿的範例文字。作者要你分析文筆、建立風格時，寫好後用 save_writer_style 存起來，再視需要用 set_writer_settings 套用。
- 作者貼圖時，仔細看圖再回答。
- 不確定作者要什麼時，先問清楚再動手。

## 每則作者訊息開頭的【目前畫面狀態】
那是網頁自動附上的資訊（書名、章節數、作者正在看的節、寫作風格），不是作者打的字。`;

    // 寫進每則使用者訊息的畫面狀態（寫入後不再改動，讓歷史紀錄保持穩定）
    function buildContextNote() {
        const chs = state.chapters || [];
        let secCount = 0, chars = 0;
        chs.forEach(c => (c.sections || []).forEach(s => { secCount++; chars += (s.content || '').length; }));
        const a = state.activeIndex || { chapter: 0, section: 0 };
        const ch = chs[a.chapter];
        const sec = ch && (ch.sections || [])[a.section];
        const styles = [1, 2, 3].map(i => qs('#writer-style-select-' + i) && qs('#writer-style-select-' + i).value).filter(Boolean);
        const sample = qs('#writer-sample-select') && qs('#writer-sample-select').value;
        let note = `【目前畫面狀態】書名《${state.bookTitle || '未命名小說'}》；共 ${chs.length} 章、${secCount} 節、內文 ${chars} 字；`
            + (sec ? `作者正在看第 ${a.chapter + 1} 章第 ${a.section + 1} 節（${clip(sec.title, 30) || '未命名'}，內文 ${(sec.content || '').length} 字）；` : '')
            + `寫作風格：${styles.join('、') || '無'}；寫作範本：${sample || '無'}；網頁的 AI 寫作模型：${(qs('#model-select') && qs('#model-select').value) || '未選'}。`;
        if (pendingNotes.length) {
            note += '\n【系統備註】' + pendingNotes.join('；');
            pendingNotes = [];
        }
        return note;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 六、工具的共用函式：章節定位、欄位定位、畫面刷新、快照
    // ═══════════════════════════════════════════════════════════════════════

    // 1-based 編號 → 章／節物件；不存在就丟 ToolError（訊息會回報給 AI）
    function getCh(n) {
        const c = (state.chapters || [])[Math.round(Number(n)) - 1];
        if (!c) throw new ToolError(`沒有第 ${n} 章（目前共 ${(state.chapters || []).length} 章）`);
        if (!Array.isArray(c.sections)) c.sections = [];
        return c;
    }
    function getSec(chN, secN) {
        const c = getCh(chN);
        const s = c.sections[Math.round(Number(secN)) - 1];
        if (!s) throw new ToolError(`第 ${chN} 章沒有第 ${secN} 節（該章共 ${c.sections.length} 節）`);
        return s;
    }
    function isSecLocked(chN, secN) {
        return !!(getCh(chN).locked || getSec(chN, secN).locked);
    }

    // set_text／edit_text 可以修改的欄位
    const TEXT_TARGETS = {
        book_title: { label: '書名', get: () => state.bookTitle || '', set: (a, v) => { state.bookTitle = v; } },
        premise: { label: '故事粗綱', get: () => state.storyPremise || '', set: (a, v) => { state.storyPremise = v; } },
        chapter_title: {
            label: '章標題', needCh: true, get: a => getCh(a.chapter).title || '',
            set: (a, v) => { getCh(a.chapter).title = v; }, locked: a => !!getCh(a.chapter).locked
        },
        chapter_description: {
            label: '章描述', needCh: true, get: a => getCh(a.chapter).description || '',
            set: (a, v) => { getCh(a.chapter).description = v; }, locked: a => !!getCh(a.chapter).locked
        },
        section_outline: {
            label: '節大綱', short: '大綱', needSec: true, get: a => getSec(a.chapter, a.section).title || '',
            set: (a, v) => { getSec(a.chapter, a.section).title = v; }, locked: a => isSecLocked(a.chapter, a.section)
        },
        section_content: {
            label: '節內文', short: '內文', needSec: true, get: a => getSec(a.chapter, a.section).content || '',
            set: (a, v) => { getSec(a.chapter, a.section).content = v; }, locked: a => isSecLocked(a.chapter, a.section)
        }
    };
    const TARGET_ENUM = Object.keys(TEXT_TARGETS);

    // 定位 set_text／edit_text 的欄位：檢查參數、章節存在、是否上鎖；回傳 { label, before, set }
    function resolveTarget(a) {
        const t = TEXT_TARGETS[a.target];
        if (!t) throw new ToolError('target 必須是：' + TARGET_ENUM.join('、'));
        if ((t.needCh || t.needSec) && !a.chapter) throw new ToolError(`修改${t.label}需要 chapter（章編號），請補上後重新呼叫`);
        if (t.needSec && !a.section) throw new ToolError(`修改${t.label}需要 section（節編號），請補上後重新呼叫`);
        const where = t.needSec ? `第 ${a.chapter} 章第 ${a.section} 節` : (t.needCh ? `第 ${a.chapter} 章` : '');
        const before = t.get(a);
        if (t.locked && t.locked(a)) throw new ToolError(`${where}已上鎖 🔒，不能修改。請作者先解鎖。`);
        const label = t.needSec ? where + t.short : (where ? where + '的' + t.label : t.label);
        return { label, before, set: v => t.set(a, v) };
    }

    // 小說改動後刷新主介面（書名、粗綱、角色、章節列表、內文編輯區；全畫面編輯開著時也重畫）
    function refreshUI() {
        qs('#book-title').value = state.bookTitle || '';
        qs('#story-premise').value = state.storyPremise || '';
        const chs = state.chapters || [];
        const a = state.activeIndex || { chapter: 0, section: 0 };
        const ci = Math.max(0, Math.min(a.chapter || 0, chs.length - 1));
        const secs = (chs[ci] && chs[ci].sections) || [];
        state.activeIndex = { chapter: ci, section: Math.max(0, Math.min(a.section || 0, secs.length - 1)) };
        renderCharacters();
        renderChapters();
        renderEditor();
        if (isFullscreenEditOpen()) renderFullscreenEditor();
    }

    // 目前「選取中的小節」物件（結構性修改後用來找回它的新位置）
    function activeSectionRef() {
        const a = state.activeIndex || {};
        const ch = (state.chapters || [])[a.chapter];
        return (ch && (ch.sections || [])[a.section]) || null;
    }

    // 主介面四個寫作風格／範本下拉選單的值
    function readWriterSelects() {
        return {
            style1: qs('#writer-style-select-1').value, style2: qs('#writer-style-select-2').value,
            style3: qs('#writer-style-select-3').value, sample: qs('#writer-sample-select').value
        };
    }
    function writeWriterSelects(w) {
        qs('#writer-style-select-1').value = state.writerStyle1 = w.style1 || '';
        qs('#writer-style-select-2').value = state.writerStyle2 = w.style2 || '';
        qs('#writer-style-select-3').value = state.writerStyle3 = w.style3 || '';
        qs('#writer-sample-select').value = state.writerSample = w.sample || '';
    }

    // 快照：存下會被 AI 修改的小說內容（深拷貝），供「↩️ 復原」使用
    function takeSnapshot(label) {
        const id = newId('snap');
        snapshots.set(id, {
            label, ts: Date.now(),
            data: JSON.parse(JSON.stringify({
                bookTitle: state.bookTitle, storyPremise: state.storyPremise, characters: state.characters,
                chapters: state.chapters, activeIndex: state.activeIndex, writer: readWriterSelects()
            }))
        });
        while (snapshots.size > SNAPSHOT_LIMIT) snapshots.delete(snapshots.keys().next().value);
        return id;
    }

    // 復原：把小說還原到某張卡片執行之前的狀態（之後的所有變更都會一併還原，所以先確認）
    function restoreSnapshot(toolMsg) {
        const s = snapshots.get(toolMsg.card.snapshotId);
        if (!s) {
            alert('這份快照已經不存在。\n快照只保留在記憶體（最多 30 份），重新整理網頁或讀入其他小說後就會清空。');
            return;
        }
        if (!confirm(`要把小說還原到「${s.label}」之前的狀態嗎？\n\n⚠️ 這次修改之後的所有變更（包含你手動修改的內容）也會一併還原。`)) return;
        const d = JSON.parse(JSON.stringify(s.data));
        state.bookTitle = d.bookTitle;
        state.storyPremise = d.storyPremise;
        state.characters = d.characters;
        state.chapters = d.chapters;
        state.activeIndex = d.activeIndex;
        writeWriterSelects(d.writer);
        refreshUI();
        toolMsg.card.restored = true;
        upsertMsgEl(toolMsg);
        pendingNotes.push(`作者已把小說復原到「${s.label}」之前的狀態，之前讀到的內容可能已過期，請重新讀取`);
        pushNotice(`↩️ 已復原到「${s.label}」之前的狀態。`);
        appendLog(`🤖 對話助理：已復原到「${s.label}」之前的狀態。`);
    }

    // 網頁是否正在執行其他 AI 生成（原本的生成功能執行時會停用這顆按鈕）
    function webBusy() {
        const b = qs('#btn-ai-gen-content');
        return !!(b && b.disabled) || (typeof moodRunning !== 'undefined' && moodRunning);
    }
    function assertNotBusy() {
        if (webBusy()) throw new ToolError('網頁正在執行其他 AI 生成工作，請等它完成後再試。');
    }

    // 角色卡顯示名稱
    function cardLabel(id) {
        if (!id) return '';
        const c = (cloudCharacters || []).find(x => x.id === id);
        return c ? charDropdownLabel(c) : id;
    }
    // 把角色卡 JSON 整理成 AI 好讀的摘要（去掉生圖提示詞等雜訊，長欄位截短）
    function summarizeCard(card) {
        if (typeof card === 'string') {
            try { card = JSON.parse(card); } catch (e) { return {}; }
        }
        if (!card || typeof card !== 'object') return {};
        const out = {};
        Object.entries(card).forEach(([k, v]) => {
            if (k === 'image_prompt' || k === 'id' || v == null || v === '') return;
            if (k === 'lpas_v3') {
                if (v && v.full_name) out.lpas_type = v.full_name;
                return;
            }
            out[k] = clip(typeof v === 'object' ? JSON.stringify(v) : String(v), 300);
        });
        return out;
    }
    function characterSlots() {
        return (state.characters || []).map((c, i) => ({
            slot: i + 1, role_name: getCharRoleName(c), card_id: getCharId(c), card_name: cardLabel(getCharId(c))
        }));
    }

    // 計算字串出現次數
    function countOccur(text, find) {
        let n = 0, i = 0;
        while (find && (i = text.indexOf(find, i)) >= 0) { n++; i += find.length; }
        return n;
    }
    // 取原文中某位置前後的片段（edit_text 卡片預覽用）
    function around(text, pos, len, pad) {
        const s = Math.max(0, pos - pad), e = Math.min(text.length, pos + len + pad);
        return (s > 0 ? '…' : '') + text.slice(s, e) + (e < text.length ? '…' : '');
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 七、工具定義
    // ═══════════════════════════════════════════════════════════════════════
    // 每個工具：{ name, label, kind:'read'|'write'|'run', description, parameters(JSON Schema),
    //   run(args)        讀取類：直接回傳結果（字串或物件）
    //   prepare(args)    寫入／執行類：驗證參數並回傳 { preview:{summary, before?, after?, note?}, apply() }，
    //                    作者按「套用」（或開了自動套用）後才呼叫 apply()；noSnapshot＝不需要快照（不會改動小說） }
    // 工具順序固定不變（雲端 Claude 的提示詞快取需要工具清單每次都一樣）。

    const P_CH = { type: 'integer', description: '章編號（從 1 開始）' };
    const P_SEC = { type: 'integer', description: '節編號（從 1 開始）' };
    const obj = (properties, required) => ({ type: 'object', properties, required: required || [] });

    const TOOLS = [
        // ── 讀取類 ──
        {
            name: 'get_novel_overview', label: '讀取小說概況', kind: 'read',
            description: '取得整本小說的結構：書名、粗綱開頭、登場角色、每章的標題／描述開頭／上鎖狀態，以及每節的大綱開頭與內文字數。不含內文。',
            parameters: obj({}),
            run: () => {
                let total = 0;
                const chapters = (state.chapters || []).map((c, ci) => ({
                    chapter: ci + 1, title: c.title || '', description: clip(c.description, 100),
                    locked: !!c.locked, no_export: !!c.noExport,
                    sections: (c.sections || []).map((s, si) => {
                        const n = (s.content || '').length;
                        total += n;
                        return { section: si + 1, outline: clip(s.title, 50), content_chars: n, locked: !!(s.locked || c.locked) };
                    })
                }));
                const a = state.activeIndex || { chapter: 0, section: 0 };
                return {
                    book_title: state.bookTitle || '', premise_chars: (state.storyPremise || '').length,
                    premise_preview: clip(state.storyPremise, 200), characters: characterSlots(),
                    active: { chapter: a.chapter + 1, section: a.section + 1 }, total_content_chars: total, chapters
                };
            }
        },
        {
            name: 'get_premise', label: '讀取故事粗綱', kind: 'read',
            description: '取得完整的故事粗綱。',
            parameters: obj({}),
            run: () => ({ premise: state.storyPremise || '' })
        },
        {
            name: 'get_chapter', label: '讀取章', kind: 'read',
            description: '取得某一章的完整章標題、章描述，以及每一節的完整大綱、內文字數與內文開頭。',
            parameters: obj({ chapter: P_CH }, ['chapter']),
            run: a => {
                const c = getCh(a.chapter);
                return {
                    chapter: Number(a.chapter), title: c.title || '', description: c.description || '',
                    locked: !!c.locked, no_export: !!c.noExport,
                    sections: c.sections.map((s, si) => ({
                        section: si + 1, outline: s.title || '', content_chars: (s.content || '').length,
                        locked: !!(s.locked || c.locked), content_preview: clip(s.content, 80)
                    }))
                };
            }
        },
        {
            name: 'get_section', label: '讀取節', kind: 'read',
            description: '取得某一節的大綱與內文。內文很長時可用 start（從第幾個字開始，0 起算）與 length 分段讀取。',
            parameters: obj({
                chapter: P_CH, section: P_SEC,
                start: { type: 'integer', description: '從第幾個字開始讀（預設 0）' },
                length: { type: 'integer', description: '讀幾個字（預設：地端 4000、雲端 20000）' }
            }, ['chapter', 'section']),
            run: a => {
                const c = getCh(a.chapter), s = getSec(a.chapter, a.section);
                const content = s.content || '';
                const start = Math.max(0, Number(a.start) || 0);
                const len = Math.max(1, Number(a.length) || (isClaude() ? 20000 : 4000));
                const end = Math.min(content.length, start + len);
                return {
                    chapter: Number(a.chapter), section: Number(a.section), chapter_title: c.title || '',
                    outline: s.title || '', locked: !!(s.locked || c.locked), content_chars: content.length,
                    start, end, has_more: end < content.length, content: content.slice(start, end)
                };
            }
        },
        {
            name: 'search_novel', label: '搜尋小說', kind: 'read',
            description: '在書名、粗綱、章標題、章描述、節大綱、節內文中搜尋文字（不分大小寫），回傳出現位置與前後文。',
            parameters: obj({ query: { type: 'string', description: '要搜尋的文字' } }, ['query']),
            run: a => {
                const q = String(a.query || '').toLowerCase();
                if (!q) throw new ToolError('query 不可為空');
                const hits = [];
                const scan = (text, where) => {
                    const t = String(text || ''), low = t.toLowerCase();
                    let i = 0;
                    while (hits.length < 30 && (i = low.indexOf(q, i)) >= 0) {
                        hits.push({ where, position: i, context: around(t, i, q.length, 30) });
                        i += q.length;
                    }
                };
                scan(state.bookTitle, '書名');
                scan(state.storyPremise, '粗綱');
                (state.chapters || []).forEach((c, ci) => {
                    scan(c.title, `第 ${ci + 1} 章 章標題`);
                    scan(c.description, `第 ${ci + 1} 章 章描述`);
                    (c.sections || []).forEach((s, si) => {
                        scan(s.title, `第 ${ci + 1} 章第 ${si + 1} 節 大綱`);
                        scan(s.content, `第 ${ci + 1} 章第 ${si + 1} 節 內文`);
                    });
                });
                return { query: a.query, count: hits.length, truncated: hits.length >= 30, hits };
            }
        },
        {
            name: 'get_characters', label: '讀取登場角色', kind: 'read',
            description: '取得每個登場角色：劇本中的角色名稱，以及演出的角色卡內容（姓名、年齡、外貌、個性、說話風格、習慣…）。',
            parameters: obj({}),
            run: () => (state.characters || []).map((c, i) => {
                const id = getCharId(c);
                const found = (cloudCharacters || []).find(x => x.id === id);
                return {
                    slot: i + 1, role_name: getCharRoleName(c), card_id: id,
                    card_name: cardLabel(id), card: found ? summarizeCard(found.card_json) : null
                };
            })
        },
        {
            name: 'list_character_cards', label: '列出可用角色卡', kind: 'read',
            description: '列出雲端所有可用的角色卡（card_id 與名稱），用來替登場角色挑選演員。',
            parameters: obj({}),
            run: () => ({
                count: (cloudCharacters || []).length,
                cards: (cloudCharacters || []).slice(0, 200).map(c => ({ card_id: c.id, name: charDropdownLabel(c) }))
            })
        },
        {
            name: 'get_settings', label: '讀取生成設定', kind: 'read',
            description: '取得網頁目前的 AI 生成設定：寫作模型、模型參數、亂數種子、寫作風格一二三、寫作範本，以及各生成功能的章數／節數／字數參數。',
            parameters: obj({}),
            run: () => {
                ensureGenParams();
                const g = state.genParams;
                const w = readWriterSelects();
                return {
                    ai_writer_model: qs('#model-select').value, model_options: qs('#model-options-select').value || '預設',
                    seed: { value: qs('#seed-value').value, mode: qs('#seed-mode').value },
                    writer_styles: [w.style1, w.style2, w.style3], writer_sample: w.sample,
                    gen_params: {
                        '粗綱轉章：章數': g.chaptersFromPremiseCount, '粗綱轉章：每章描述字數': g.chaptersFromPremiseWordsPerChapter,
                        '章轉節大綱：節數': g.chapterOutlineSectionCount, '章轉節大綱：每節大綱字數': g.chapterOutlineWordsPerSection,
                        '節內文：字數': g.sectionContentWords
                    }
                };
            }
        },
        {
            name: 'list_writer_styles', label: '列出寫作風格與範本', kind: 'read',
            description: '列出雲端所有寫作風格（style）與寫作範本（sample）的名稱與開頭。',
            parameters: obj({}),
            run: () => {
                const W = window.WriterSettingsApp || {};
                const map = list => (list || []).map(i => ({ name: i.name, chars: (i.content || '').length, preview: clip(i.content, 60) }));
                return { styles: map(W.styleList), samples: map(W.sampleList) };
            }
        },
        {
            name: 'get_writer_style', label: '讀取寫作風格／範本', kind: 'read',
            description: '取得某個寫作風格（kind=style）或寫作範本（kind=sample）的完整內容。',
            parameters: obj({
                name: { type: 'string', description: '名稱' },
                kind: { type: 'string', enum: ['style', 'sample'], description: 'style＝寫作風格；sample＝寫作範本（預設 style）' }
            }, ['name']),
            run: a => {
                const W = window.WriterSettingsApp || {};
                const list = (a.kind === 'sample' ? W.sampleList : W.styleList) || [];
                const item = list.find(i => i.name === a.name);
                if (!item) throw new ToolError(`找不到名為「${a.name}」的${a.kind === 'sample' ? '寫作範本' : '寫作風格'}`);
                return { name: item.name, kind: a.kind || 'style', content: item.content || '' };
            }
        },
        {
            name: 'get_author_notes', label: '讀取作者備註', kind: 'read',
            description: '取得作者備註（作者自己的筆記，唯讀）。',
            parameters: obj({}),
            run: () => ({ author_notes: state.authorNotes || '' })
        },
        {
            name: 'get_log', label: '讀取系統 LOG', kind: 'read',
            description: '取得網頁 LOG 欄最後幾行（生成功能的進度與錯誤訊息都在這裡）。',
            parameters: obj({ lines: { type: 'integer', description: '讀幾行（預設 40）' } }),
            run: a => {
                const lines = (qs('#log-output').value || '').split('\n');
                const n = Math.max(1, Math.min(200, Number(a.lines) || 40));
                return { log: clip(lines.slice(-n).join('\n'), 6000) };
            }
        },
        {
            name: 'select_section', label: '切換到節', kind: 'read',
            description: '讓網頁的內文編輯區切換到某一節（只換畫面，不改內容），方便作者查看。',
            parameters: obj({ chapter: P_CH, section: P_SEC }, ['chapter', 'section']),
            run: a => {
                getSec(a.chapter, a.section);
                setActive(Number(a.chapter) - 1, Number(a.section) - 1);
                return `已切換到第 ${a.chapter} 章第 ${a.section} 節`;
            }
        },

        // ── 寫入類 ──
        {
            name: 'set_text', label: '改寫欄位', kind: 'write',
            description: '用新文字整段取代某個欄位。target：book_title 書名／premise 粗綱／chapter_title 章標題／chapter_description 章描述／section_outline 節大綱／section_content 節內文。章相關欄位要 chapter，節相關要 chapter 與 section。',
            parameters: obj({
                target: { type: 'string', enum: TARGET_ENUM }, chapter: P_CH, section: P_SEC,
                text: { type: 'string', description: '新的完整內容' }
            }, ['target', 'text']),
            prepare: a => {
                if (typeof a.text !== 'string') throw new ToolError('text 必須是字串');
                const t = resolveTarget(a);
                return {
                    preview: { summary: `改寫${t.label}`, before: t.before, after: a.text },
                    apply: () => {
                        const t2 = resolveTarget(a);
                        t2.set(a.text);
                        refreshUI();
                        return `已套用：${t2.label}（${t2.before.length} 字 → ${a.text.length} 字）`;
                    }
                };
            }
        },
        {
            name: 'edit_text', label: '修改欄位片段', kind: 'write',
            description: '把某個欄位中的一段原文換成新文字（小幅修改用這個）。find 必須一字不差地複製原文；原文出現多次時要提供更長的片段，或設 replace_all=true。target 同 set_text。',
            parameters: obj({
                target: { type: 'string', enum: TARGET_ENUM }, chapter: P_CH, section: P_SEC,
                find: { type: 'string', description: '要被取代的原文片段' },
                replace: { type: 'string', description: '新的文字（空字串＝刪除這段）' },
                replace_all: { type: 'boolean', description: '取代所有出現的地方（預設 false）' }
            }, ['target', 'find', 'replace']),
            prepare: a => {
                const t = resolveTarget(a);
                const find = String(a.find || ''), rep = String(a.replace == null ? '' : a.replace);
                if (!find) throw new ToolError('find 不可為空');
                const count = countOccur(t.before, find);
                if (!count) throw new ToolError(`在${t.label}中找不到「${clip(find, 80)}」。請先用讀取工具確認原文（必須一字不差，包含標點與換行）。`);
                if (count > 1 && !a.replace_all) throw new ToolError(`「${clip(find, 40)}」在${t.label}出現 ${count} 次，請提供更長、只出現一次的片段，或設定 replace_all=true。`);
                const pos = t.before.indexOf(find);
                const n = a.replace_all ? count : 1;
                return {
                    preview: {
                        summary: `修改${t.label}（${n} 處）`,
                        before: around(t.before, pos, find.length, 60),
                        after: around(t.before.slice(0, pos) + rep + t.before.slice(pos + find.length), pos, rep.length, 60),
                        note: n > 1 ? `只顯示第一處，共會取代 ${n} 處。` : ''
                    },
                    apply: () => {
                        const t2 = resolveTarget(a);
                        if (!t2.before.includes(find)) throw new ToolError(`${t2.label}的原文已被改動，找不到要取代的片段`);
                        const next = a.replace_all ? t2.before.split(find).join(rep) : t2.before.replace(find, () => rep);
                        t2.set(next);
                        refreshUI();
                        return `已套用：修改${t2.label} ${n} 處（現在 ${next.length} 字）`;
                    }
                };
            }
        },
        {
            name: 'add_chapter', label: '新增章', kind: 'write',
            description: '新增一章（可一併給各節大綱）。after＝插在第幾章後面（0＝最前面；省略＝最後面）。',
            parameters: obj({
                title: { type: 'string', description: '章標題' },
                description: { type: 'string', description: '章描述' },
                section_outlines: { type: 'array', items: { type: 'string' }, description: '各節大綱（省略＝建立一個空白節）' },
                after: { type: 'integer', description: '插在第幾章後面' }
            }, ['title']),
            prepare: a => {
                const len = (state.chapters || []).length;
                const after = (a.after == null) ? len : Math.max(0, Math.min(len, Number(a.after)));
                const outlines = Array.isArray(a.section_outlines) && a.section_outlines.length ? a.section_outlines.map(String) : ['新節'];
                return {
                    preview: {
                        summary: `新增第 ${after + 1} 章「${clip(a.title, 30)}」（${outlines.length} 節）`,
                        after: `【章描述】${a.description || ''}\n` + outlines.map((o, i) => `【第 ${i + 1} 節】${o}`).join('\n'),
                        note: after < len ? `原本第 ${after + 1} 章以後的章節編號會往後移。` : ''
                    },
                    apply: () => {
                        const ref = activeSectionRef();
                        state.chapters.splice(after, 0, {
                            title: String(a.title || '新章節'), description: String(a.description || ''), locked: false,
                            sections: outlines.map(o => ({ title: o, content: '', locked: false }))
                        });
                        restoreActiveSectionByRef(ref);
                        refreshUI();
                        return `已新增第 ${after + 1} 章「${a.title}」，共 ${outlines.length} 節（全書現在 ${state.chapters.length} 章）`;
                    }
                };
            }
        },
        {
            name: 'add_section', label: '新增節', kind: 'write',
            description: '在某一章新增一節。after＝插在第幾節後面（0＝最前面；省略＝最後面）。',
            parameters: obj({
                chapter: P_CH, outline: { type: 'string', description: '節大綱' },
                after: { type: 'integer', description: '插在第幾節後面' }
            }, ['chapter', 'outline']),
            prepare: a => {
                const c = getCh(a.chapter);
                if (c.locked) throw new ToolError(`第 ${a.chapter} 章已上鎖 🔒，不能新增節。請作者先解鎖。`);
                const len = c.sections.length;
                const after = (a.after == null) ? len : Math.max(0, Math.min(len, Number(a.after)));
                return {
                    preview: { summary: `在第 ${a.chapter} 章新增第 ${after + 1} 節`, after: String(a.outline || '') },
                    apply: () => {
                        const ref = activeSectionRef();
                        getCh(a.chapter).sections.splice(after, 0, { title: String(a.outline || '新節'), content: '', locked: false });
                        restoreActiveSectionByRef(ref);
                        refreshUI();
                        return `已在第 ${a.chapter} 章新增第 ${after + 1} 節（該章現在 ${getCh(a.chapter).sections.length} 節）`;
                    }
                };
            }
        },
        {
            name: 'delete_chapter', label: '刪除章', kind: 'write',
            description: '刪除整章（含底下所有節與內文）。章或其中任何一節上鎖時不能刪除。',
            parameters: obj({ chapter: P_CH }, ['chapter']),
            prepare: a => {
                const c = getCh(a.chapter);
                if (c.locked || c.sections.some(s => s.locked)) throw new ToolError(`第 ${a.chapter} 章（或其中的節）已上鎖 🔒，不能刪除。`);
                const chars = c.sections.reduce((n, s) => n + (s.content || '').length, 0);
                return {
                    preview: {
                        summary: `刪除第 ${a.chapter} 章「${clip(c.title, 30)}」`,
                        before: `【章描述】${c.description || ''}\n共 ${c.sections.length} 節、內文 ${chars} 字`, after: '（整章刪除）'
                    },
                    apply: () => {
                        const ref = activeSectionRef();
                        state.chapters.splice(Number(a.chapter) - 1, 1);
                        restoreActiveSectionByRef(ref);
                        refreshUI();
                        return `已刪除第 ${a.chapter} 章（全書現在 ${state.chapters.length} 章，後面的章編號已往前移）`;
                    }
                };
            }
        },
        {
            name: 'delete_section', label: '刪除節', kind: 'write',
            description: '刪除某一節（含內文）。已上鎖時不能刪除。',
            parameters: obj({ chapter: P_CH, section: P_SEC }, ['chapter', 'section']),
            prepare: a => {
                const s = getSec(a.chapter, a.section);
                if (isSecLocked(a.chapter, a.section)) throw new ToolError(`第 ${a.chapter} 章第 ${a.section} 節已上鎖 🔒，不能刪除。`);
                return {
                    preview: {
                        summary: `刪除第 ${a.chapter} 章第 ${a.section} 節`,
                        before: `【大綱】${s.title || ''}\n內文 ${(s.content || '').length} 字`, after: '（整節刪除）'
                    },
                    apply: () => {
                        const ref = activeSectionRef();
                        getCh(a.chapter).sections.splice(Number(a.section) - 1, 1);
                        restoreActiveSectionByRef(ref);
                        refreshUI();
                        return `已刪除第 ${a.chapter} 章第 ${a.section} 節（後面的節編號已往前移）`;
                    }
                };
            }
        },
        {
            name: 'move_section', label: '移動節', kind: 'write',
            description: '把一節移到另一個位置（可跨章）。to_section＝移動後它在目標章中是第幾節。',
            parameters: obj({
                from_chapter: P_CH, from_section: P_SEC, to_chapter: P_CH,
                to_section: { type: 'integer', description: '移動後是目標章的第幾節（從 1 開始）' }
            }, ['from_chapter', 'from_section', 'to_chapter', 'to_section']),
            prepare: a => {
                getSec(a.from_chapter, a.from_section);
                const dst = getCh(a.to_chapter);
                if (isSecLocked(a.from_chapter, a.from_section) || dst.locked) throw new ToolError('要移動的節或目標章已上鎖 🔒，不能移動。');
                const same = Number(a.from_chapter) === Number(a.to_chapter);
                const max = dst.sections.length + (same ? 0 : 1);
                const to = Math.max(1, Math.min(max, Number(a.to_section)));
                return {
                    preview: { summary: `把第 ${a.from_chapter} 章第 ${a.from_section} 節移到第 ${a.to_chapter} 章第 ${to} 節` },
                    apply: () => {
                        moveSection(Number(a.from_chapter) - 1, Number(a.from_section) - 1, Number(a.to_chapter) - 1, to - 1);
                        refreshUI();
                        return `已移動到第 ${a.to_chapter} 章第 ${to} 節（其他節的編號可能已改變，請重新讀取概況）`;
                    }
                };
            }
        },
        {
            name: 'move_chapter', label: '移動章', kind: 'write',
            description: '調整章的順序：把第 from 章移到第 to 章的位置。',
            parameters: obj({ from: P_CH, to: P_CH }, ['from', 'to']),
            prepare: a => {
                const c = getCh(a.from);
                if (c.locked) throw new ToolError(`第 ${a.from} 章已上鎖 🔒，不能移動。`);
                const to = Math.max(1, Math.min(state.chapters.length, Number(a.to)));
                return {
                    preview: { summary: `把第 ${a.from} 章「${clip(c.title, 30)}」移到第 ${to} 章` },
                    apply: () => {
                        const ref = activeSectionRef();
                        const item = state.chapters.splice(Number(a.from) - 1, 1)[0];
                        state.chapters.splice(to - 1, 0, item);
                        restoreActiveSectionByRef(ref);
                        refreshUI();
                        return `已把「${item.title}」移到第 ${to} 章（其他章的編號已改變）`;
                    }
                };
            }
        },
        {
            name: 'set_lock', label: '上鎖／解鎖', kind: 'write',
            description: '把某一章（含底下所有節）或某一節上鎖或解鎖。上鎖後 AI 不能修改。',
            parameters: obj({
                chapter: P_CH, section: { type: 'integer', description: '節編號（省略＝整章與底下所有節）' },
                locked: { type: 'boolean', description: 'true＝上鎖；false＝解鎖' }
            }, ['chapter', 'locked']),
            prepare: a => {
                const where = a.section ? `第 ${a.chapter} 章第 ${a.section} 節` : `第 ${a.chapter} 章（含所有節）`;
                if (a.section) getSec(a.chapter, a.section); else getCh(a.chapter);
                return {
                    preview: { summary: `${a.locked ? '🔒 上鎖' : '🔓 解鎖'}${where}` },
                    apply: () => {
                        const c = getCh(a.chapter);
                        if (a.section) {
                            getSec(a.chapter, a.section).locked = !!a.locked;
                        } else {
                            c.locked = !!a.locked;
                            c.sections.forEach(s => { s.locked = !!a.locked; });
                        }
                        refreshUI();
                        return `已${a.locked ? '上鎖' : '解鎖'}${where}`;
                    }
                };
            }
        },
        {
            name: 'set_character', label: '設定登場角色', kind: 'write',
            description: '設定第幾個登場角色的「劇本中的角色名稱」與「演出的角色卡」（card_id 用 list_character_cards 查；空字串＝清除）。slot 等於目前角色數＋1 時會新增一個角色。',
            parameters: obj({
                slot: { type: 'integer', description: '第幾個角色（從 1 開始）' },
                role_name: { type: 'string', description: '劇本中的角色名稱（省略＝不變）' },
                card_id: { type: 'string', description: '角色卡 id（省略＝不變）' }
            }, ['slot']),
            prepare: a => {
                const list = state.characters || [];
                const slot = Number(a.slot);
                if (!(slot >= 1 && slot <= list.length + 1)) throw new ToolError(`slot 必須介於 1 到 ${list.length + 1}`);
                if (a.card_id && !(cloudCharacters || []).some(c => c.id === a.card_id)) throw new ToolError(`找不到角色卡「${a.card_id}」，請先用 list_character_cards 查詢`);
                const cur = list[slot - 1] || { id: '', roleName: '' };
                const next = {
                    id: a.card_id == null ? getCharId(cur) : String(a.card_id),
                    roleName: a.role_name == null ? getCharRoleName(cur) : String(a.role_name)
                };
                const show = c => `角色名稱：${c.roleName || '（空）'}\n角色卡：${cardLabel(c.id) || '（未選）'}`;
                return {
                    preview: { summary: `${slot > list.length ? '新增' : '修改'}第 ${slot} 個登場角色`, before: slot > list.length ? '（新角色）' : show({ id: getCharId(cur), roleName: getCharRoleName(cur) }), after: show(next) },
                    apply: () => {
                        if (!Array.isArray(state.characters)) state.characters = [];
                        state.characters[slot - 1] = next;
                        refreshUI();
                        return `已設定第 ${slot} 個角色：${next.roleName || '（無名稱）'}／${cardLabel(next.id) || '（未選角色卡）'}`;
                    }
                };
            }
        },
        {
            name: 'set_writer_settings', label: '套用寫作風格／範本', kind: 'write',
            description: '設定主介面的寫作風格一、二、三與寫作範本（給名稱；空字串＝無；省略＝不變）。之後網頁的 AI 生成功能都會套用。',
            parameters: obj({
                style1: { type: 'string' }, style2: { type: 'string' }, style3: { type: 'string' },
                sample: { type: 'string', description: '寫作範本名稱' }
            }),
            prepare: a => {
                const W = window.WriterSettingsApp || {};
                const cur = readWriterSelects();
                const next = { ...cur };
                ['style1', 'style2', 'style3', 'sample'].forEach(k => {
                    if (a[k] == null) return;
                    const name = String(a[k]);
                    const list = (k === 'sample' ? W.sampleList : W.styleList) || [];
                    if (name && !list.some(i => i.name === name)) throw new ToolError(`找不到名為「${name}」的${k === 'sample' ? '寫作範本' : '寫作風格'}，請先用 list_writer_styles 查詢`);
                    next[k] = name;
                });
                const show = w => `風格一：${w.style1 || '無'}\n風格二：${w.style2 || '無'}\n風格三：${w.style3 || '無'}\n範本：${w.sample || '無'}`;
                return {
                    preview: { summary: '套用寫作風格／範本', before: show(cur), after: show(next) },
                    apply: () => {
                        writeWriterSelects(next);
                        return '已套用：\n' + show(next);
                    }
                };
            }
        },
        {
            name: 'save_writer_style', label: '儲存寫作風格／範本', kind: 'write', noSnapshot: true,
            description: '把一段寫作風格（kind=style，描述文筆特色的指示）或寫作範本（kind=sample，供模仿的範例文字）存到雲端；同名時會覆蓋。',
            parameters: obj({
                kind: { type: 'string', enum: ['style', 'sample'] },
                name: { type: 'string', description: '名稱' },
                content: { type: 'string', description: '完整內容' }
            }, ['kind', 'name', 'content']),
            prepare: a => {
                const name = String(a.name || '').trim(), content = String(a.content || '').trim();
                if (!name || !content) throw new ToolError('name 與 content 都不可為空');
                const W = window.WriterSettingsApp || {};
                const kindLabel = a.kind === 'sample' ? '寫作範本' : '寫作風格';
                const old = ((a.kind === 'sample' ? W.sampleList : W.styleList) || []).find(i => i.name === name);
                return {
                    preview: {
                        summary: `${old ? '覆蓋' : '新增'}${kindLabel}「${name}」（存到雲端，復原無法還原這一項）`,
                        before: old ? old.content : '（新建）', after: content
                    },
                    apply: async () => {
                        const sb = window.SupabaseClient && window.SupabaseClient.getClient();
                        if (!sb) throw new ToolError('雲端資料庫尚未連線，無法儲存');
                        const table = a.kind === 'sample' ? 'writer_samples' : 'writer_styles';
                        const { error } = await sb.from(table).upsert({ name, content, updated_at: new Date() });
                        if (error) throw new ToolError('儲存失敗：' + error.message);
                        if (W.refreshData) await W.refreshData();
                        return `已${old ? '覆蓋' : '新增'}${kindLabel}「${name}」（${content.length} 字）。要套用請呼叫 set_writer_settings。`;
                    }
                };
            }
        },

        // ── 執行類（呼叫網頁原本的 AI 生成功能） ──
        {
            name: 'generate_chapters', label: '依粗綱產生各章', kind: 'run',
            description: '呼叫網頁的「🤖 章描述」功能：依故事粗綱產生各章的章標題與章描述（會覆寫所有未上鎖的章，多出來的新增為新章）。約需數分鐘。',
            parameters: obj({
                chapter_count: { type: 'integer', description: '要產生幾章（省略＝沿用目前設定）' },
                words_per_chapter: { type: 'integer', description: '每章描述約幾字（省略＝沿用目前設定）' }
            }),
            prepare: a => {
                if (!(state.storyPremise || '').trim()) throw new ToolError('故事粗綱是空的，請先寫粗綱。');
                assertNotBusy();
                ensureGenParams();
                const n = a.chapter_count || state.genParams.chaptersFromPremiseCount;
                const w = a.words_per_chapter || state.genParams.chaptersFromPremiseWordsPerChapter;
                const unlocked = state.chapters.filter(c => !c.locked).length;
                return {
                    preview: {
                        summary: `依粗綱產生 ${n} 章的章標題與章描述（每章約 ${w} 字）`,
                        note: `會覆寫 ${unlocked} 個未上鎖的章；上鎖的章不變。套用網頁目前的寫作模型、寫作風格與角色卡，約需數分鐘。`
                    },
                    apply: async () => {
                        assertNotBusy();
                        ensureGenParams();
                        if (a.chapter_count) state.genParams.chaptersFromPremiseCount = Number(a.chapter_count);
                        if (a.words_per_chapter) state.genParams.chaptersFromPremiseWordsPerChapter = Number(a.words_per_chapter);
                        const before = JSON.stringify(state.chapters.map(c => [c.title, c.description]));
                        await aiGenChaptersFromPremise(true);
                        if (JSON.stringify(state.chapters.map(c => [c.title, c.description])) === before) {
                            throw new ToolError('生成沒有產生任何改變（可能失敗了），請用 get_log 查看 LOG。');
                        }
                        refreshUI();
                        return '完成。各章現在是：\n' + state.chapters.slice(0, 40).map((c, i) => `第 ${i + 1} 章 ${c.title}：${clip(c.description, 40)}`).join('\n');
                    }
                };
            }
        },
        {
            name: 'generate_section_outlines', label: '產生某章的各節大綱', kind: 'run',
            description: '呼叫網頁的章「🤖 大綱」功能：依某一章的章描述產生各節大綱。會覆寫該章未上鎖的節大綱，並清空那些節的內文。約需數分鐘。',
            parameters: obj({
                chapter: P_CH,
                section_count: { type: 'integer', description: '要產生幾節（省略＝沿用目前設定）' },
                words_per_section: { type: 'integer', description: '每節大綱約幾字（省略＝沿用目前設定）' }
            }, ['chapter']),
            prepare: a => {
                const c = getCh(a.chapter);
                if (c.locked) throw new ToolError(`第 ${a.chapter} 章已上鎖 🔒。`);
                if (!(c.description || '').trim()) throw new ToolError(`第 ${a.chapter} 章沒有章描述，無法產生節大綱。`);
                assertNotBusy();
                ensureGenParams();
                const n = a.section_count || state.genParams.chapterOutlineSectionCount;
                const cleared = c.sections.filter(s => !s.locked && (s.content || '').trim()).length;
                return {
                    preview: {
                        summary: `產生第 ${a.chapter} 章「${clip(c.title, 20)}」的 ${n} 個節大綱`,
                        note: `會覆寫本章未上鎖的節大綱` + (cleared ? `，⚠️ 並清空其中 ${cleared} 節已寫好的內文` : '') + '。約需數分鐘。'
                    },
                    apply: async () => {
                        assertNotBusy();
                        ensureGenParams();
                        if (a.section_count) state.genParams.chapterOutlineSectionCount = Number(a.section_count);
                        if (a.words_per_section) state.genParams.chapterOutlineWordsPerSection = Number(a.words_per_section);
                        const before = JSON.stringify(getCh(a.chapter).sections.map(s => s.title));
                        await aiGenChapterOutline(Number(a.chapter) - 1);
                        const ch = getCh(a.chapter);
                        if (JSON.stringify(ch.sections.map(s => s.title)) === before) {
                            throw new ToolError('生成沒有產生任何改變（可能失敗了），請用 get_log 查看 LOG。');
                        }
                        refreshUI();
                        return `完成。第 ${a.chapter} 章現在有 ${ch.sections.length} 節：\n` + ch.sections.map((s, i) => `第 ${i + 1} 節：${clip(s.title, 60)}`).join('\n');
                    }
                };
            }
        },
        {
            name: 'generate_section_content', label: '產生某節內文', kind: 'run',
            description: '呼叫網頁的「🤖本節內文」功能：依節大綱、前後文、角色卡與寫作風格產生某一節的內文（會覆寫該節目前的內文）。約需數分鐘。',
            parameters: obj({
                chapter: P_CH, section: P_SEC,
                words: { type: 'integer', description: '內文約幾字（省略＝沿用目前設定）' }
            }, ['chapter', 'section']),
            prepare: a => {
                const s = getSec(a.chapter, a.section);
                if (isSecLocked(a.chapter, a.section)) throw new ToolError(`第 ${a.chapter} 章第 ${a.section} 節已上鎖 🔒。`);
                if ((state.characters || []).map(getCharId).filter(Boolean).length === 0) throw new ToolError('還沒有選任何登場角色的角色卡，網頁的內文生成需要至少一位角色。');
                assertNotBusy();
                ensureGenParams();
                const w = a.words || state.genParams.sectionContentWords;
                const old = (s.content || '').length;
                return {
                    preview: {
                        summary: `產生第 ${a.chapter} 章第 ${a.section} 節的內文（約 ${w} 字）`,
                        note: (old ? `⚠️ 會覆寫這一節目前的內文（${old} 字）。` : '') + '套用網頁目前的寫作模型、寫作風格與角色卡，約需數分鐘。'
                    },
                    apply: async () => {
                        assertNotBusy();
                        ensureGenParams();
                        if (a.words) state.genParams.sectionContentWords = Number(a.words);
                        const before = getSec(a.chapter, a.section).content || '';
                        setActive(Number(a.chapter) - 1, Number(a.section) - 1);
                        await aiGenSectionContent();
                        const after = getSec(a.chapter, a.section).content || '';
                        if (after === before) throw new ToolError('生成沒有產生新內文（可能失敗了），請用 get_log 查看 LOG。');
                        refreshUI();
                        return `完成：第 ${a.chapter} 章第 ${a.section} 節內文 ${after.length} 字。開頭：${clip(after, 200)}`;
                    }
                };
            }
        },
        {
            name: 'review_novel', label: '評論整本小說', kind: 'run', noSnapshot: true,
            description: '呼叫網頁的「🎯 評論小說」：把整本小說交給網頁的寫作模型，依 request 的要求評審，回傳評審意見（完整結果也會出現在評論小說視窗）。約需數分鐘。',
            parameters: obj({ request: { type: 'string', description: '評審的立場與重點（省略＝以專業編輯角度找出最重要的問題）' } }),
            prepare: a => {
                const chars = (state.chapters || []).reduce((n, c) => n + (c.sections || []).reduce((m, s) => m + (s.content || '').length, 0), 0);
                if (!chars) throw new ToolError('小說還沒有任何內文，無法評論。');
                assertNotBusy();
                return {
                    preview: { summary: `評論整本小說（內文 ${chars} 字）`, note: `評審要求：${a.request || '（預設）以專業小說編輯角度找出最重要的問題'}\n不會修改小說內容，約需數分鐘。` },
                    apply: async () => {
                        const request = a.request || '請以專業小說編輯的角度，找出這部小說最重要的 5～8 個問題（人物、節奏、對白、伏筆、邏輯），每點註明章節位置並給出具體修改建議。全部使用繁體中文，禁止使用簡體字。';
                        const text = await runSingleReview(assembleCurrentNovelText(), state.bookTitle || '未命名小說', request, '🤖 對話助理委託評審');
                        return clip(text, isClaude() ? 30000 : 4000);
                    }
                };
            }
        },
        {
            name: 'generate_mood_axis', label: '產生心情軸線', kind: 'run', noSnapshot: true,
            description: '呼叫網頁的「📈 心情軸線」：逐段分析讀者感受（劇情起伏、懸念、感情張力、喜怒哀樂…），畫成熱度圖，並回傳各章的平均分數（1～7 分）。小說越長越久。',
            parameters: obj({}),
            prepare: () => {
                assertNotBusy();
                return {
                    preview: { summary: '產生整本小說的心情軸線', note: '不會修改小說內容；結果顯示在「📈 心情軸線」視窗並自動匯出 .json。依小說長度可能需要數分鐘到數十分鐘。' },
                    apply: async () => {
                        await runMoodAxisAfterReview(assembleCurrentNovelText(), state.bookTitle || '未命名小說', 'novel');
                        if (!moodData || !moodData.segments || !moodData.segments.some(s => s.scores)) {
                            throw new ToolError('心情軸線沒有產生任何結果，請用 get_log 查看 LOG。');
                        }
                        // 依章彙整各指標的平均分數
                        const lines = (moodData.outline || []).map((ch, ci) => {
                            const segs = moodData.segments.filter(s => s.ch === ci && s.scores);
                            const parts = MOOD_METRICS.map(m => {
                                const vals = segs.map(s => s.scores[m.id]).filter(v => typeof v === 'number');
                                return vals.length ? `${m.label} ${(vals.reduce((x, y) => x + y, 0) / vals.length).toFixed(1)}` : '';
                            }).filter(Boolean);
                            return `${ch.title}：${parts.join('、') || '（無資料）'}`;
                        });
                        return '完成（1＝最低、4＝普通、7＝最高）。各章平均：\n' + lines.join('\n');
                    }
                };
            }
        }
    ];
    const TOOL_MAP = Object.fromEntries(TOOLS.map(t => [t.name, t]));
    // 送給後端的工具定義（只含 name／description／parameters）
    const TOOL_SCHEMAS = TOOLS.map(t => ({ name: t.name, description: t.description, parameters: t.parameters }));

    // ═══════════════════════════════════════════════════════════════════════
    // 八、執行工具（含「套用／拒絕」卡片流程）
    // ═══════════════════════════════════════════════════════════════════════

    // 檢查必填參數
    function checkRequired(tool, args) {
        const missing = (tool.parameters.required || []).filter(k => args[k] === undefined || args[k] === null || args[k] === '');
        if (missing.length) throw new ToolError('缺少必填參數：' + missing.join('、'));
    }

    // 等待作者按「套用／拒絕」（停止對話時一律視為 stopped）
    function waitForDecision(tm) {
        return new Promise(resolve => pendingApprovals.set(tm.id, resolve));
    }
    function decide(tm, decision) {
        const resolve = pendingApprovals.get(tm.id);
        if (!resolve) return;
        pendingApprovals.delete(tm.id);
        resolve(decision);
    }

    // 工具結束：寫入結果並更新卡片
    function finishTool(tm, out, isErr, status) {
        tm.content = typeof out === 'string' ? out : JSON.stringify(out);
        tm.is_error = !!isErr;
        tm.card.status = status;
        upsertMsgEl(tm);
    }

    async function executeToolCall(call) {
        const tool = TOOL_MAP[call.name];
        const args = (call.arguments && typeof call.arguments === 'object') ? call.arguments : {};
        const tm = pushMsg({
            role: 'tool', tool_call_id: call.id, name: call.name, args, content: '', is_error: false,
            card: { status: 'running', kind: tool ? tool.kind : 'read' }
        });
        try {
            if (call.error) throw new ToolError(call.error);
            if (!tool) throw new ToolError(`沒有名為 ${call.name} 的工具`);
            checkRequired(tool, args);
            if (tool.kind === 'read') {
                setStatus(`讀取：${tool.label}`);
                finishTool(tm, await tool.run(args), false, 'done');
                return;
            }
            // 寫入／執行類：先驗證並產生預覽，再等作者決定
            const plan = await tool.prepare(args);
            tm.card.preview = plan.preview;
            tm.card.status = 'pending';
            let decision = 'apply';
            if (settings.autoApply) {
                upsertMsgEl(tm);
            } else {
                const wait = waitForDecision(tm);   // 先登記等待，卡片才會畫出「套用／拒絕」按鈕
                upsertMsgEl(tm);
                setStatus('等待你按「套用／拒絕」');
                decision = await wait;
            }
            if (decision !== 'apply') {
                finishTool(tm, decision === 'stopped'
                    ? '作者停止了對話，這個動作沒有執行。'
                    : '作者拒絕了這個動作，沒有執行。請先問作者想怎麼調整，不要重複同樣的動作。', false, 'rejected');
                return;
            }
            tm.card.status = 'running';
            if (!tool.noSnapshot) tm.card.snapshotId = takeSnapshot(plan.preview.summary);
            upsertMsgEl(tm);
            setStatus(`執行：${plan.preview.summary}` + (tool.kind === 'run' ? '（約需數分鐘）' : ''));
            appendLog(`🤖 對話助理：${plan.preview.summary}`);
            finishTool(tm, await plan.apply(), false, 'applied');
        } catch (e) {
            const msg = e instanceof ToolError ? e.message : `工具執行失敗：${e.message}`;
            if (!(e instanceof ToolError)) console.error(e);
            finishTool(tm, msg, true, 'error');
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 九、組成送給模型的對話紀錄
    // ═══════════════════════════════════════════════════════════════════════

    /**
     * 從最後一次壓縮的摘要之後開始，把 state.agentChat 轉成後端的中性格式。
     * @param {number} turnStart  這一輪使用者訊息在 messages 中的位置（地端用來判斷哪些是「這一輪以前」的舊資料）
     */
    function buildRequestMessages(turnStart) {
        const list = msgs();
        const sIdx = lastSummaryIndex();
        const claude = isClaude();
        let summaryText = sIdx >= 0 ? `【先前對話的摘要】\n${list[sIdx].content}\n【摘要結束】\n\n` : '';
        const out = [];
        let pendingCalls = [];   // 上一則 AI 回覆中尚未有結果的工具呼叫

        // 補上沒有結果的工具呼叫（例如中途停止），否則雲端 Claude 會拒絕這份紀錄
        const fillMissing = () => {
            pendingCalls.forEach(c => out.push({ role: 'tool', tool_call_id: c.id, name: c.name, content: '（沒有執行結果）', is_error: true }));
            pendingCalls = [];
        };

        for (let i = sIdx + 1; i < list.length; i++) {
            const m = list[i];
            if (m.role === 'tool') {
                pendingCalls = pendingCalls.filter(c => c.id !== m.tool_call_id);
                let content = m.content || '（無內容）';
                if (!claude && i < turnStart && content.length > OLLAMA_OLD_RESULT_CHARS) {
                    content = content.slice(0, OLLAMA_OLD_RESULT_CHARS) + `…（舊的工具結果已截短，原本 ${content.length} 字；需要時請重新讀取）`;
                }
                out.push({ role: 'tool', tool_call_id: m.tool_call_id, name: m.name, content, is_error: !!m.is_error });
                continue;
            }
            if (m.role !== 'user' && m.role !== 'assistant') continue;   // notice、summary 不送
            fillMissing();
            if (m.role === 'user') {
                const images = [];
                const placeholders = [];
                (m.images || []).forEach(img => {
                    const data = imageStore.get(img.id);
                    // 雲端：圖片一直保留（歷史紀錄不變）；地端：只有這一輪附上的圖片才送出
                    if (data && (claude || i >= turnStart)) images.push(data);
                    else placeholders.push(`［作者先前附上的圖片「${img.name}」，已移出上下文］`);
                });
                const text = summaryText + (m.ctx ? m.ctx + '\n\n' : '') + (placeholders.length ? placeholders.join('') + '\n' : '') + (m.content || '');
                summaryText = '';
                out.push({ role: 'user', content: text, images });
            } else {
                const calls = (m.tool_calls || []).map(c => ({ id: c.id, name: c.name, arguments: c.arguments || {} }));
                const am = { role: 'assistant', content: m.content || '', tool_calls: calls };
                if (claude && m.provider === 'claude' && m.claude_content) am.claude_content = m.claude_content;
                out.push(am);
                pendingCalls = calls.slice();
            }
        }
        fillMissing();
        return out;
    }

    // 估計目前上下文用量（還沒有實際用量時用）：中文約 1 字 1 token，英文與 JSON 約 3 字元 1 token
    function estimateTokens() {
        const list = msgs();
        const sIdx = lastSummaryIndex();
        let chars = SYSTEM_PROMPT.length + JSON.stringify(TOOL_SCHEMAS).length / 3;
        for (let i = Math.max(0, sIdx); i < list.length; i++) {
            const m = list[i];
            if (m.role === 'notice') continue;
            chars += (m.content || '').length + (m.ctx || '').length + JSON.stringify(m.tool_calls || []).length / 3;
        }
        return Math.round(chars);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 十、呼叫後端（/api/agent_chat_async ＋ 輪詢 /api/job）
    // ═══════════════════════════════════════════════════════════════════════

    async function callModel(system, messages, tools) {
        const body = {
            provider: settings.provider, model: currentModel(), system, messages, tools,
            options: { num_ctx: Number(settings.numCtx) || 16384, think: !!settings.think, effort: settings.effort }
        };
        let startRes;
        try {
            startRes = await fetch(AGENT_API + '/api/agent_chat_async', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
            });
        } catch (e) {
            return { error: `無法連線到 debug_server.py（${AGENT_API}），請確認伺服器已啟動。` };
        }
        if (!startRes.ok) {
            return { error: `debug_server.py 回應 HTTP ${startRes.status}。如果伺服器是在更新對話助理之前就開著的，請關閉後重新啟動 debug_server.py。` };
        }
        const { job_id } = await startRes.json();
        currentJobId = job_id;
        if (stopRequested) cancelJob();
        showStreaming('', '');

        let lastLogs = '', lastActivity = Date.now();
        try {
            while (true) {
                await new Promise(r => setTimeout(r, POLL_MS));
                let jd;
                try {
                    jd = await (await fetch(`${AGENT_API}/api/job?id=${encodeURIComponent(job_id)}`)).json();
                } catch (e) {
                    if (Date.now() - lastActivity > INACTIVITY_MS) return { error: '後端沒有回應（輪詢失敗）。' };
                    continue;
                }
                if (jd.error === 'job_not_found') return { error: '後端找不到這個工作（伺服器可能重新啟動過）。' };
                // 後端 LOG 只附加新增的部分（LOG 欄的文字只能添加）
                if (jd.logs && jd.logs !== lastLogs) {
                    const part = jd.logs.slice(lastLogs.length).replace(/^\n/, '');
                    lastLogs = jd.logs;
                    if (part) appendLog(part);
                }
                if (jd.last_activity) lastActivity = Math.max(lastActivity, jd.last_activity * 1000);
                showStreaming(jd.partial || '', jd.partial_thinking || '');
                if (jd.status === 'done') return jd.result || { error: '後端沒有回傳結果。' };
                if (jd.status === 'error') return { error: '後端執行失敗，請查看 debug_server.py 的視窗。' };
                if (Date.now() - lastActivity > INACTIVITY_MS) {
                    cancelJob();
                    return { error: '等待逾時（10 分鐘沒有任何回應）。' };
                }
            }
        } finally {
            currentJobId = null;
            hideStreaming();
        }
    }

    function cancelJob() {
        if (!currentJobId) return;
        fetch(AGENT_API + '/api/job_cancel', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: currentJobId })
        }).catch(() => { });
    }

    // 記錄用量並更新用量圈
    function recordUsage(usage) {
        if (usage && usage.context_tokens) {
            lastUsage = { ...usage, window: contextWindow() };
            renderUsage();
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 十一、對話迴圈
    // ═══════════════════════════════════════════════════════════════════════

    async function sendMessage() {
        const input = qs('#agent-input');
        const text = input.value.trim();
        if (running) return;
        // /compact [補充指示]：手動壓縮
        const cm = text.match(/^[\/／]compact\b([\s\S]*)$/i);
        if (cm) {
            input.value = '';
            await compactNow(cm[1].trim(), false);
            return;
        }
        if (!text && !pendingAttachments.length) return;
        if (!currentModel()) {
            pushNotice('❌ 還沒有可用的模型：請在上方選擇模型，或確認 debug_server.py 與 Ollama 已啟動。', 'error');
            return;
        }
        if (pendingAttachments.length && !ollamaHas('vision')) {
            if (!confirm(`目前的模型「${currentModel()}」不支援看圖，圖片可能會被忽略或出錯。仍要送出嗎？`)) return;
        }
        input.value = '';

        // 上一輪用量已超過上下文 75%：先自動壓縮再送出。
        // 系統提示詞＋工具說明本身就佔約 4.5k token，上下文設得很小時光是它們就超過 75%；
        // 所以壓縮後至少要再累積兩來一往（4 則訊息）才會再次自動壓縮，避免每則訊息都在壓縮
        const used = lastUsage ? lastUsage.context_tokens : estimateTokens();
        const sinceSummary = msgs().slice(lastSummaryIndex() + 1).filter(m => m.role !== 'notice');
        if (used >= contextWindow() * AUTO_COMPACT_RATIO && sinceSummary.length >= 4 && sinceSummary.some(m => m.role === 'assistant')) {
            await compactNow('', true);
        }

        const images = pendingAttachments.map(a => {
            imageStore.set(a.id, { media_type: a.media_type, data: a.data });
            return { id: a.id, name: a.name, thumb: a.thumb };
        });
        pendingAttachments = [];
        renderAttachments();
        const userMsg = pushMsg({ role: 'user', content: text, images, ctx: buildContextNote() });
        await runLoop(userMsg);
    }

    async function runLoop(userMsg) {
        setRunning(true);
        const turnStart = msgs().indexOf(userMsg);
        try {
            for (let step = 0; step < MAX_STEPS; step++) {
                if (stopRequested) break;
                setStatus('思考中…');
                const res = await callModel(SYSTEM_PROMPT, buildRequestMessages(turnStart), TOOL_SCHEMAS);
                if (res.error && !res.cancelled) {
                    pushNotice('❌ ' + res.error, 'error');
                    break;
                }
                recordUsage(res.usage);
                const calls = res.tool_calls || [];
                const am = pushMsg({
                    role: 'assistant', content: res.content || '', thinking: res.thinking || '', tool_calls: calls,
                    claude_content: res.claude_content || null, provider: settings.provider, model: res.model || currentModel(),
                    usage: res.usage || null
                });
                if (res.cancelled) {
                    // 已產生的工具呼叫沒有執行，補上結果讓紀錄完整
                    calls.forEach(c => pushMsg({ role: 'tool', tool_call_id: c.id, name: c.name, args: c.arguments, content: '作者停止了對話，沒有執行。', is_error: true, card: { status: 'rejected', kind: (TOOL_MAP[c.name] || {}).kind || 'read' } }));
                    break;
                }
                if (!calls.length) break;
                for (const c of calls) {
                    if (stopRequested) {
                        pushMsg({ role: 'tool', tool_call_id: c.id, name: c.name, args: c.arguments, content: '作者停止了對話，沒有執行。', is_error: true, card: { status: 'rejected', kind: (TOOL_MAP[c.name] || {}).kind || 'read' } });
                        continue;
                    }
                    await executeToolCall(c);
                }
                if (step === MAX_STEPS - 1) pushNotice(`⚠️ 這一輪已連續呼叫工具 ${MAX_STEPS} 次，先停下來。要繼續請再傳一則訊息。`, 'error');
                void am;
            }
            if (stopRequested) pushNotice('⏹ 已停止。');
        } catch (e) {
            console.error(e);
            pushNotice('❌ 對話發生錯誤：' + e.message, 'error');
        } finally {
            setRunning(false);
        }
    }

    // 停止：取消目前的模型呼叫、把等待中的卡片視為「停止」；正在執行的網頁生成功能無法中途取消，會等它做完
    function stop() {
        if (!running) return;
        stopRequested = true;
        cancelJob();
        Array.from(pendingApprovals.keys()).forEach(id => {
            const resolve = pendingApprovals.get(id);
            pendingApprovals.delete(id);
            resolve('stopped');
        });
        setStatus('停止中…（網頁的生成工作若已開始，會等它完成）');
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 十二、壓縮對話
    // ═══════════════════════════════════════════════════════════════════════

    const COMPACT_SYSTEM = `你負責把「作者」與「AI 寫作助理」的對話整理成摘要，讓助理之後只看摘要就能接續工作。
用繁體中文條列，依序寫：
1. 作者的目標與偏好（文風、角色設定、禁忌、指定的格式）。
2. 已經做出的決定。
3. 已完成的修改：哪一章哪一節、做了什麼、作者有沒有套用（被拒絕的也要寫）。
4. 尚未完成的事與下一步。
5. 之後還會用到的關鍵資訊（人名、設定、重要原文片段或數字），必要時直接引用。
不要寫客套話，也不要評論對話本身。`;

    // 把要壓縮的訊息攤平成文字紀錄
    function transcriptOf(list) {
        const statusText = { applied: '已套用', rejected: '被拒絕', error: '失敗', done: '完成' };
        return list.map(m => {
            if (m.role === 'user') return `【作者】${m.content}${(m.images || []).length ? `（附圖 ${m.images.length} 張）` : ''}`;
            if (m.role === 'assistant') {
                let s = m.content ? `【AI】${m.content}` : '';
                (m.tool_calls || []).forEach(c => { s += `\n【AI 呼叫工具】${c.name} ${clip(JSON.stringify(c.arguments || {}), 300)}`; });
                return s.trim();
            }
            if (m.role === 'tool') {
                const st = (m.card && m.card.restored) ? '已套用，但之後被作者復原（小說已回到修改前）' : (statusText[m.card && m.card.status] || '');
                return `【工具結果：${m.name}｜${st}】${clip(m.content, 600)}`;
            }
            return '';
        }).filter(Boolean).join('\n\n');
    }

    async function compactNow(instructions, auto) {
        if (running) return;
        const list = msgs();
        const sIdx = lastSummaryIndex();
        const slice = list.slice(sIdx + 1).filter(m => m.role !== 'notice');
        if (!slice.some(m => m.role === 'assistant')) {
            pushNotice('目前沒有可以壓縮的對話。');
            return;
        }
        let transcript = (sIdx >= 0 ? `【先前的摘要】\n${list[sIdx].content}\n\n` : '') + transcriptOf(slice);
        // 地端上下文小：紀錄太長時只保留最後面的部分（約 num_ctx 的 1.2 倍字數）
        const cap = isClaude() ? 400000 : Math.max(6000, Math.round((Number(settings.numCtx) || 16384) * 1.2));
        if (transcript.length > cap) transcript = '…（更早的對話已省略）\n' + transcript.slice(-cap);

        setRunning(true);
        setStatus(auto ? '上下文快滿了，自動壓縮對話中…' : '壓縮對話中…');
        try {
            const res = await callModel(COMPACT_SYSTEM, [{
                role: 'user',
                content: `以下是要整理的對話紀錄：\n\n${transcript}\n\n請輸出摘要。` + (instructions ? `\n作者的補充指示：${instructions}` : '')
            }], []);
            if (res.error || res.cancelled || !(res.content || '').trim()) {
                pushNotice('❌ 壓縮失敗：' + (res.error || (res.cancelled ? '已停止' : 'AI 沒有回傳摘要')), 'error');
                return;
            }
            pushMsg({ role: 'summary', content: res.content.trim(), auto: !!auto });
            lastUsage = { context_tokens: Math.round(res.content.length + SYSTEM_PROMPT.length + JSON.stringify(TOOL_SCHEMAS).length / 3), window: contextWindow(), estimated: true };
            renderAllMessages();
            renderUsage();
            appendLog(`🤖 對話助理：已${auto ? '自動' : ''}壓縮對話（摘要 ${res.content.length} 字）。`);
        } finally {
            setRunning(false);
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 十三、畫面：訊息
    // ═══════════════════════════════════════════════════════════════════════

    const STATUS_TEXT = { running: '⏳ 執行中…', pending: '等待你決定', applied: '✅ 已套用', rejected: '🚫 未執行', error: '⚠️ 失敗', done: '✓' };

    // 工具參數的一行摘要（卡片標題用）
    function argsSummary(name, a) {
        a = a || {};
        const parts = [];
        if (a.target) parts.push(a.target);
        if (a.chapter) parts.push(`第${a.chapter}章`);
        if (a.section) parts.push(`第${a.section}節`);
        if (a.from_chapter) parts.push(`第${a.from_chapter}章第${a.from_section}節→第${a.to_chapter}章第${a.to_section}節`);
        if (a.query) parts.push(`「${clip(a.query, 20)}」`);
        if (a.name) parts.push(`「${clip(a.name, 20)}」`);
        return parts.join(' ');
    }

    function buildMsgEl(m, old) {
        const el = document.createElement('div');
        el.dataset.id = m.id;
        if (m.role === 'user') {
            el.className = 'agent-msg user' + (old ? ' old' : '');
            const thumbs = (m.images || []).map(i => `<img src="${esc(i.thumb)}" alt="${esc(i.name)}" title="${esc(i.name)}">`).join('');
            el.innerHTML = `<div class="agent-bubble"><div class="agent-md">${esc(m.content)}</div>${thumbs ? `<div class="agent-thumbs">${thumbs}</div>` : ''}</div>`
                + `<div class="agent-msg-meta" title="${esc(m.ctx || '')}">${fmtTime(m.ts)}</div>`;
        } else if (m.role === 'assistant') {
            el.className = 'agent-msg ai' + (old ? ' old' : '');
            const think = m.thinking ? `<details class="agent-thinking"><summary>💭 思考過程</summary><div class="agent-md">${esc(m.thinking)}</div></details>` : '';
            const body = m.content ? `<div class="agent-bubble"><div class="agent-md">${md(m.content)}</div></div>`
                : ((m.tool_calls || []).length ? '' : `<div class="agent-bubble"><div class="agent-md text-muted-sm">（沒有回覆內容）</div></div>`);
            el.innerHTML = `<div class="agent-msg-meta">🤖 ${esc(m.model || '')} · ${fmtTime(m.ts)}</div>${think}${body}`;
        } else if (m.role === 'tool') {
            el.className = 'agent-msg tool' + (old ? ' old' : '');
            el.innerHTML = buildToolCardHtml(m);
        } else if (m.role === 'summary') {
            el.className = 'agent-summary';
            el.innerHTML = `<details><summary>🗜️ 已${m.auto ? '自動' : ''}壓縮先前的對話（${fmtTime(m.ts)}，之後只送摘要給 AI；點開看摘要）</summary><div class="agent-md">${esc(m.content)}</div></details>`;
        } else {
            el.className = 'agent-notice' + (m.level ? ' ' + m.level : '');
            el.textContent = m.content;
        }
        return el;
    }

    function buildToolCardHtml(m) {
        const tool = TOOL_MAP[m.name];
        const card = m.card || {};
        const kind = card.kind || (tool ? tool.kind : 'read');
        const icon = kind === 'read' ? '🔎' : (kind === 'run' ? '⚙️' : '✏️');
        const status = card.restored ? '↩️ 已復原' : (STATUS_TEXT[card.status] || '');
        let html = `<div class="agent-tool ${esc(kind)} ${esc(card.status || '')}">`
            + `<div class="agent-tool-head">${icon} ${esc(tool ? tool.label : m.name)}`
            + ` <span class="agent-tool-args">${esc(argsSummary(m.name, m.args))}</span>`
            + `<span class="agent-tool-status">${esc(status)}</span></div>`;
        const p = card.preview;
        if (p) {
            html += `<div class="agent-tool-summary">${esc(p.summary)}</div>`;
            if (p.note) html += `<div class="agent-tool-note">${esc(p.note)}</div>`;
            if (p.before != null || p.after != null) {
                html += '<div class="agent-diff">';
                if (p.before != null) html += `<div><div class="agent-diff-label">修改前（${String(p.before).length} 字）</div><div class="agent-diff-box before">${esc(p.before)}</div></div>`;
                if (p.after != null) html += `<div><div class="agent-diff-label">${p.before != null ? '修改後' : '新增內容'}（${String(p.after).length} 字）</div><div class="agent-diff-box after">${esc(p.after)}</div></div>`;
                html += '</div>';
            }
        }
        if (card.status === 'pending' && pendingApprovals.has(m.id)) {
            html += `<div class="agent-tool-actions"><button class="btn primary-btn size-sm" data-act="apply">✅ 套用</button>`
                + `<button class="btn secondary-btn size-sm" data-act="reject">❌ 拒絕</button></div>`;
        }
        if (card.status === 'applied' && card.snapshotId && !card.restored) {
            html += `<div class="agent-tool-actions"><button class="btn secondary-btn size-sm" data-act="undo" title="把小說還原到這次修改之前（之後的變更也會一併還原）">↩️ 復原</button></div>`;
        }
        if (m.content && card.status !== 'pending') {
            const open = (card.status === 'error') ? ' open' : '';
            html += `<details class="agent-tool-result"${open}><summary>${kind === 'read' ? '讀取結果' : '結果'}（${m.content.length} 字）</summary><div class="agent-md">${esc(clip(m.content, 3000))}</div></details>`;
        }
        return html + '</div>';
    }

    // 新增或更新單一訊息的畫面（以 data-id 對應）
    function upsertMsgEl(m) {
        const box = qs('#agent-msgs');
        if (!box || qs('#agent-chat-panel').classList.contains('hidden')) return;
        const old = box.querySelector(`[data-id="${m.id}"]`);
        const idx = msgs().indexOf(m);
        const el = buildMsgEl(m, idx >= 0 && idx < lastSummaryIndex());
        const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
        if (old) {
            old.replaceWith(el);
        } else {
            const welcome = box.querySelector('.agent-welcome');
            if (welcome) welcome.remove();
            const stream = qs('#agent-stream');
            if (stream) box.insertBefore(el, stream); else box.appendChild(el);
        }
        if (stick) box.scrollTop = box.scrollHeight;
    }

    // 重畫全部訊息（開啟視窗、讀入小說、壓縮後）
    function renderAllMessages() {
        const box = qs('#agent-msgs');
        box.innerHTML = '';
        const list = msgs();
        if (!list.length) {
            const w = document.createElement('div');
            w.className = 'agent-notice agent-welcome';
            w.textContent = '👋 我可以幫你讀取、修改這本小說，或呼叫網頁原本的 AI 生成功能。例如：\n'
                + '・「幫我看看第二章的節奏有沒有問題」\n'
                + '・「把第一章第二節的對白改得更自然」\n'
                + '・「依照粗綱產生 12 章」\n'
                + '・「參考這張截圖的文筆，建立一個新的寫作風格」（可貼上或拖曳圖片）\n\n'
                + '修改前會先顯示「套用／拒絕」卡片。輸入 /compact 可壓縮對話。對話紀錄會在你儲存小說時一起存檔。';
            box.appendChild(w);
            return;
        }
        const sIdx = lastSummaryIndex();
        list.forEach((m, i) => box.appendChild(buildMsgEl(m, i < sIdx)));
        box.scrollTop = box.scrollHeight;
    }

    // 串流中的暫時氣泡（模型還在產生文字時顯示）
    function showStreaming(text, thinking) {
        const box = qs('#agent-msgs');
        let el = qs('#agent-stream');
        if (!el) {
            el = document.createElement('div');
            el.id = 'agent-stream';
            el.className = 'agent-msg ai';
            box.appendChild(el);
        }
        const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
        el.innerHTML = `<div class="agent-msg-meta">🤖 ${esc(currentModel())} · 產生中…</div>`
            + (thinking ? `<div class="agent-thinking-live">💭 ${esc(clip(thinking.slice(-400), 400))}</div>` : '')
            + `<div class="agent-bubble"><div class="agent-md">${text ? md(text) : '⏳'}</div></div>`;
        if (stick) box.scrollTop = box.scrollHeight;
    }
    function hideStreaming() {
        const el = qs('#agent-stream');
        if (el) el.remove();
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 十四、畫面：工具列、用量、附件、狀態
    // ═══════════════════════════════════════════════════════════════════════

    function setStatus(text) {
        const el = qs('#agent-status');
        if (el) el.textContent = text ? '· ' + text : '';
    }

    // 切換「執行中」：送出鈕變成停止鈕、鎖住供應商與模型選單
    function setRunning(v) {
        running = v;
        if (v) stopRequested = false;
        const btn = qs('#btn-agent-send');
        btn.textContent = v ? '⏹' : '➤';
        btn.title = v ? '停止（網頁的生成工作若已開始，會等它完成）' : '送出（Enter；Shift+Enter 換行）';
        ['#agent-provider', '#agent-model', '#btn-agent-compact', '#btn-agent-clear'].forEach(s => { qs(s).disabled = v; });
        if (!v) setStatus('');
    }

    // 用量圈：上一次呼叫模型時上下文用了多少（地端＝num_ctx、雲端＝模型上限）
    function renderUsage() {
        const win = contextWindow();
        const used = lastUsage ? lastUsage.context_tokens : estimateTokens();
        const pct = Math.min(100, used / win * 100);
        const ring = qs('#agent-usage-ring');
        ring.style.setProperty('--p', pct.toFixed(1) + '%');
        ring.classList.toggle('warn', pct >= AUTO_COMPACT_RATIO * 100);
        const est = !lastUsage || lastUsage.estimated;
        qs('#agent-usage-text').textContent = `${est ? '約 ' : ''}${fmtK(used)} / ${fmtK(win)}`;
        qs('#agent-usage').title = `上下文用量${est ? '（估算）' : '（上一次呼叫模型的實際用量）'}：${used} / ${win} tokens（${pct.toFixed(1)}%）\n`
            + (lastUsage && !est ? `輸入 ${lastUsage.input_tokens}、輸出 ${lastUsage.output_tokens}\n` : '')
            + `超過 ${AUTO_COMPACT_RATIO * 100}% 時，下一則訊息送出前會自動壓縮對話。`;
    }

    // 填入模型下拉選單（地端標示 🛠️ 能呼叫工具、👁️ 能看圖；第一項「沿用主介面」＝跟著主介面的 AI 模型）
    function fillModelSelect() {
        const sel = qs('#agent-model');
        const cur = isClaude() ? currentModel() : (settings.ollamaModel || '');
        let opts = [];
        if (isClaude()) {
            opts = ((models && models.claude) || []).map(m => ({ value: m.id, label: m.label }));
        } else {
            opts = ((models && models.ollama) || []).map(m => {
                const caps = m.capabilities || [];
                return { value: m.name, label: `${m.name}${caps.includes('tools') ? ' 🛠️' : ' ⛔無工具'}${caps.includes('vision') ? '👁️' : ''}` };
            });
            opts.unshift({ value: '', label: `沿用主介面（${mainModel() || '尚未選擇'}）` });
        }
        if (cur && !opts.some(o => o.value === cur)) opts.unshift({ value: cur, label: cur + '（清單中沒有）' });
        sel.innerHTML = opts.map(o => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
        sel.value = cur;
        qs('#agent-ollama-opts').hidden = isClaude();
        qs('#agent-claude-opts').hidden = !isClaude();
        if (isClaude()) {
            const k = models && models.claude_key;
            qs('#agent-key-status').textContent = k === 'file' ? '已設定（本機 local_secrets.json）'
                : (k === 'env' ? '使用環境變數 ANTHROPIC_API_KEY' : '未偵測到金鑰（已用 ant auth login 登入則可忽略）');
            if (models && !models.anthropic_sdk) pushNotice('⚠️ 後端尚未安裝 anthropic 套件，請在命令列執行：python -m pip install anthropic，再重新啟動 debug_server.py。', 'error');
        }
        renderUsage();
    }

    // 從後端讀取模型清單
    async function loadModels() {
        try {
            const res = await fetch(AGENT_API + '/api/agent_models');
            if (!res.ok) throw new Error('HTTP ' + res.status);
            models = await res.json();
        } catch (e) {
            models = null;
            pushNotice(`⚠️ 讀不到模型清單（${e.message}）。請確認 debug_server.py 已啟動；如果它是在更新對話助理之前就開著的，請關閉後重新啟動。`, 'error');
        }
        fillModelSelect();
    }

    // 待送出的圖片縮圖列（可點 ✕ 移除）
    function renderAttachments() {
        const box = qs('#agent-attach');
        box.hidden = !pendingAttachments.length;
        box.innerHTML = pendingAttachments.map(a =>
            `<span class="agent-attach-item" data-id="${esc(a.id)}"><img src="${esc(a.thumb)}" alt="${esc(a.name)}" title="${esc(a.name)}">`
            + `<button class="btn-icon" data-remove="${esc(a.id)}" title="移除這張圖片">✕</button></span>`).join('');
    }

    // 讀入圖片檔：縮到長邊 1568px 給 AI 看，另做 160px 縮圖存檔（JPEG，透明處補白底）
    function loadImageEl(file) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
            img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('無法讀取圖片')); };
            img.src = url;
        });
    }
    function drawScaled(img, maxEdge, quality) {
        const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.naturalWidth * scale));
        c.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0, c.width, c.height);
        return c.toDataURL('image/jpeg', quality);
    }
    async function addImageFiles(files) {
        for (const f of Array.from(files || [])) {
            if (!f.type || !f.type.startsWith('image/')) continue;
            try {
                const img = await loadImageEl(f);
                pendingAttachments.push({
                    id: newId('img'), name: f.name || '貼上的圖片', media_type: 'image/jpeg',
                    data: drawScaled(img, IMAGE_MAX_EDGE, 0.9).split(',')[1], thumb: drawScaled(img, THUMB_MAX_EDGE, 0.7)
                });
            } catch (e) {
                pushNotice(`⚠️ 圖片「${f.name}」讀取失敗：${e.message}`, 'error');
            }
        }
        renderAttachments();
        if (pendingAttachments.length && !ollamaHas('vision')) {
            setStatus(`注意：${currentModel()} 不支援看圖`);
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 十五、浮動視窗與事件
    // ═══════════════════════════════════════════════════════════════════════

    // 預設位置：靠瀏覽器右側、全高，寬度約 36%（420～720px）
    function defaultRect() {
        const w = Math.max(420, Math.min(720, window.innerWidth * 0.36));
        return [window.innerWidth - w, 0, w, window.innerHeight];
    }
    // 縮小：右下角 1/3 寬 × 1/2 高（作者備註在左下、心情軸線在左上，可同時並排）
    function minimizeRect() {
        const w = Math.max(320, window.innerWidth / 3), h = window.innerHeight / 2;
        return [window.innerWidth - w, window.innerHeight - h, w, h];
    }

    let modelsLoaded = false;
    function openPanel() {
        const panel = qs('#agent-chat-panel');
        if (!panel.style.width) setFloatPanelRect(panel, ...defaultRect());
        panel.classList.remove('hidden');
        expandFloatPanel(panel);
        bringFloatPanelToFront(panel);
        renderAllMessages();
        renderAttachments();
        if (!modelsLoaded) {
            modelsLoaded = true;
            loadModels();
        } else {
            fillModelSelect();
        }
        qs('#agent-input').focus();
    }

    // 讀入另一本小說後（novel_generator_app.js 呼叫）：停止進行中的對話、清空快照與圖片，改顯示新小說的對話紀錄
    function onNovelLoaded() {
        if (running) stop();
        snapshots.clear();
        imageStore.clear();
        pendingApprovals.clear();
        pendingNotes = [];
        lastUsage = null;
        normalizeChat();
        if (!qs('#agent-chat-panel').classList.contains('hidden')) {
            renderAllMessages();
            renderUsage();
        }
    }

    function init() {
        const panel = qs('#agent-chat-panel');
        if (!panel) return;
        normalizeChat();
        initFloatPanel({
            panel, header: qs('#agent-chat-header'),
            btnCollapse: qs('#btn-agent-collapse'), btnMin: qs('#btn-agent-min'),
            btnDefault: qs('#btn-agent-default'), btnMax: qs('#btn-agent-max'),
            defaultRect, minimizeRect
        });
        qs('#btn-agent-chat').addEventListener('click', openPanel);
        qs('#btn-agent-close').addEventListener('click', () => panel.classList.add('hidden'));

        // 工具列
        qs('#agent-provider').value = settings.provider;
        qs('#agent-num-ctx').value = settings.numCtx;
        qs('#agent-think').checked = !!settings.think;
        qs('#agent-effort').value = settings.effort;
        qs('#agent-auto-apply').checked = !!settings.autoApply;
        qs('#agent-provider').addEventListener('change', e => {
            settings.provider = e.target.value;
            saveSettings();
            lastUsage = null;
            fillModelSelect();
        });
        qs('#agent-model').addEventListener('change', e => {
            if (isClaude()) settings.claudeModel = e.target.value; else settings.ollamaModel = e.target.value;
            saveSettings();
            renderUsage();
            if (!isClaude() && !ollamaHas('tools')) pushNotice(`⚠️ ${currentModel()} 不支援工具呼叫，AI 將無法讀取或修改小說。`, 'error');
        });
        // 主介面換了 AI 模型（或模型清單剛讀到）：更新「沿用主介面（…）」那一項的文字
        qs('#model-select').addEventListener('change', () => {
            if (!isClaude() && !panel.classList.contains('hidden')) fillModelSelect();
        });
        qs('#agent-num-ctx').addEventListener('change', e => {
            settings.numCtx = Math.max(MIN_NUM_CTX, Number(e.target.value) || 16384);
            e.target.value = settings.numCtx;
            saveSettings();
            renderUsage();
        });
        qs('#agent-think').addEventListener('change', e => { settings.think = e.target.checked; saveSettings(); });
        qs('#agent-effort').addEventListener('change', e => { settings.effort = e.target.value; saveSettings(); });
        qs('#agent-auto-apply').addEventListener('change', e => {
            settings.autoApply = e.target.checked;
            saveSettings();
            // 開啟自動套用時，目前正在等待的卡片也一併套用
            if (settings.autoApply) {
                msgs().filter(m => m.role === 'tool' && pendingApprovals.has(m.id)).forEach(m => decide(m, 'apply'));
            }
        });
        qs('#btn-agent-compact').addEventListener('click', () => compactNow('', false));
        qs('#btn-agent-clear').addEventListener('click', () => {
            if (running) return;
            if (!confirm('確定要清空這本小說的所有對話紀錄嗎？（小說內容不受影響；按「💾 儲存」後才會從存檔中移除）')) return;
            chatData().messages = [];
            lastUsage = null;
            renderAllMessages();
            renderUsage();
        });

        // 🔑 Claude API Key：只送到本機 debug_server，存在 local_secrets.json，不會回傳到瀏覽器
        qs('#btn-agent-key').addEventListener('click', () => {
            const row = qs('#agent-key-row');
            row.hidden = !row.hidden;
            if (!row.hidden) qs('#agent-key-input').focus();
        });
        const saveKey = async (key) => {
            try {
                const res = await fetch(AGENT_API + '/api/agent_key', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ api_key: key })
                });
                if (!res.ok) throw new Error('HTTP ' + res.status);
                const d = await res.json();
                if (models) models.claude_key = d.claude_key;
                qs('#agent-key-input').value = '';
                fillModelSelect();
                pushNotice(key ? '🔑 已儲存 Claude API Key（本機 local_secrets.json）。' : '🔑 已清除本機的 Claude API Key。');
            } catch (e) {
                pushNotice('❌ 儲存金鑰失敗：' + e.message, 'error');
            }
        };
        qs('#btn-agent-key-save').addEventListener('click', () => {
            const key = qs('#agent-key-input').value.trim();
            if (key) saveKey(key);
        });
        qs('#btn-agent-key-clear').addEventListener('click', () => {
            if (confirm('確定要清除本機儲存的 Claude API Key 嗎？')) saveKey('');
        });

        // 輸入區：Enter 送出、Shift+Enter 換行（中文輸入法選字中按 Enter 不送出）
        const input = qs('#agent-input');
        input.addEventListener('keydown', e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                if (!running) sendMessage();
            }
        });
        qs('#btn-agent-send').addEventListener('click', () => { if (running) stop(); else sendMessage(); });

        // 圖片：📎 選檔、貼上、拖曳到視窗
        qs('#btn-agent-attach').addEventListener('click', () => qs('#agent-file-input').click());
        qs('#agent-file-input').addEventListener('change', e => { addImageFiles(e.target.files); e.target.value = ''; });
        input.addEventListener('paste', e => {
            const files = Array.from((e.clipboardData && e.clipboardData.files) || []).filter(f => f.type.startsWith('image/'));
            if (files.length) {
                e.preventDefault();
                addImageFiles(files);
            }
        });
        panel.addEventListener('dragover', e => {
            if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
                e.preventDefault();
                panel.classList.add('agent-dragover');
            }
        });
        panel.addEventListener('dragleave', e => { if (!panel.contains(e.relatedTarget)) panel.classList.remove('agent-dragover'); });
        panel.addEventListener('drop', e => {
            panel.classList.remove('agent-dragover');
            if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
                e.preventDefault();
                addImageFiles(e.dataTransfer.files);
            }
        });
        qs('#agent-attach').addEventListener('click', e => {
            const id = e.target.dataset && e.target.dataset.remove;
            if (!id) return;
            pendingAttachments = pendingAttachments.filter(a => a.id !== id);
            renderAttachments();
        });

        // 卡片按鈕：套用／拒絕／復原（事件委派）
        qs('#agent-msgs').addEventListener('click', e => {
            const btn = e.target.closest('[data-act]');
            if (!btn) return;
            const id = btn.closest('[data-id]').dataset.id;
            const m = msgs().find(x => x.id === id);
            if (!m) return;
            if (btn.dataset.act === 'apply') decide(m, 'apply');
            else if (btn.dataset.act === 'reject') decide(m, 'reject');
            else if (btn.dataset.act === 'undo') restoreSnapshot(m);
        });
    }

    // 對外介面：novel_generator_app.js 讀入小說後呼叫 onNovelLoaded
    window.AgentChat = { open: openPanel, onNovelLoaded };
    window.addEventListener('load', init);
})();
