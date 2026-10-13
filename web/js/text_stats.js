/**
 * text_stats.js — 文字輸入框的「字數統計」共用小工具
 * 功能說明：
 * 1. 計算 textarea 的四項統計：總字數／選取字數／目前字數（游標之前有幾個字）／目前行數（游標在第幾行）。
 * 2. bind()：讓某個顯示元素即時顯示某個 textarea 的統計（打字、移動游標、選取文字、點進輸入框時自動更新）。
 * 3. 共用者：小說產生器的「作者備註」「全畫面編輯」，以及 writer_settings_app.js 的「知名作家寫作風格／範本」彈窗。
 *
 * 計算規則：
 * - 字數不計空白字元（半形／全形空白、換行、Tab），標點符號照算——與一般中文寫作計算「字數」的習慣相同。
 * - emoji 等擴充區字元在 JS 字串裡佔 2 個單位，這裡算回 1 個字。
 * - 「行」以換行字元分隔（一個段落＝一行），不是畫面上因為欄寬不夠而自動折行的行數。
 */
'use strict';

// 使用 IIFE 包裝，只對外公開 window.TextStats，避免污染全域變數空間
(function () {
    // 計算字數：去掉所有空白字元後剩下的字元數
    function countChars(s) {
        if (!s) return 0;
        const t = s.replace(/\s+/g, '');
        // emoji 等擴充區字元由兩個 UTF-16 單位（代理對）組成，扣掉多算的那一個
        const pairs = t.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g);
        return t.length - (pairs ? pairs.length : 0);
    }

    // 數字加千分位，例如 12345 → 12,345
    function formatNumber(n) {
        return n.toLocaleString('zh-TW');
    }

    // 取得 textarea 的四項統計
    function getStats(ta) {
        const v = ta.value;
        const start = ta.selectionStart, end = ta.selectionEnd;
        // 游標位置：由後往前反白時，游標停在選取範圍的起點；其餘情況停在終點
        const caret = (ta.selectionDirection === 'backward') ? start : end;
        const before = v.slice(0, caret);
        return {
            total: countChars(v),                      // 總字數
            selected: countChars(v.slice(start, end)), // 選取字數（沒有反白時為 0）
            current: countChars(before),               // 目前字數：游標之前的字數
            line: before.split('\n').length            // 目前行數：游標之前有幾個換行 + 1
        };
    }

    // 組成顯示文字，例如：總字數 1,234｜選取字數 0｜目前字數 56｜目前行數 3
    // 標籤與數字之間用不換行空格（ ），每個「｜」後面接零寬空格（​）當換行點、
    // 前面接字詞連接符（⁠，禁止在數字與「｜」之間斷行，否則「｜」會跑到下一行開頭）：
    // 搭配 CSS 的 word-break: keep-all（.text-stats），空間不夠時只會在「｜」之後換行，不會把「總字數」或數字從中拆開
    function format(st) {
        const item = (label, n) => `${label} ${formatNumber(n)}`;
        return [
            item('總字數', st.total),
            item('選取字數', st.selected),
            item('目前字數', st.current),
            item('目前行數', st.line)
        ].join('⁠｜​');
    }

    /**
     * 監聽「游標位置／選取範圍／焦點」的變動（不含內容變動的 input 事件，需要的話由呼叫端自己加）。
     * target 可以是 textarea 本身，也可以是包住多個 textarea 的容器（下列事件都會冒泡到容器）。
     * selectionchange 只會發在 document 上，所以另外判斷焦點是否落在 target 之內；
     * keyup／mouseup／select 則是給不支援「輸入框內 selectionchange」的瀏覽器當備援。
     */
    function watchCaret(target, cb) {
        ['keyup', 'mouseup', 'select', 'focusin'].forEach(type => target.addEventListener(type, cb));
        document.addEventListener('selectionchange', () => {
            if (target.contains(document.activeElement)) cb();
        });
    }

    /**
     * 讓 outEl 即時顯示 ta 的四項統計。
     * @returns {Function} refresh：程式直接改寫 ta.value 不會觸發任何事件，呼叫端改完內容後要自己呼叫一次
     */
    function bind(ta, outEl) {
        const refresh = () => { outEl.textContent = format(getStats(ta)); };
        ta.addEventListener('input', refresh);
        watchCaret(ta, refresh);
        refresh();
        return refresh;
    }

    window.TextStats = { countChars, formatNumber, getStats, format, watchCaret, bind };
})();
