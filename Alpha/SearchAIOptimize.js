// ==UserScript==
// @name         Google Search AI Page Optimize
// @version      0.0.1-Alpha
// @author       Canaan HS
// @description  收合 Google AI Mode 舊輪次以降低長對話的排版成本，點擊可還原完整內容

// @noframes
// @match        https://www.google.com/search*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=google.com

// @grant        none

// @run-at       document-start
// ==/UserScript==

(() => {
    'use strict';

    const CONFIG = Object.freeze({
        keepLatest: 2,      // 永遠保持完整的最新輪數
        maxExpanded: 3,     // 手動展開的舊輪上限
        questionLength: 80,
        previewLength: 45,
        retryMs: 500,       // 找容器的間隔與次數（共約 60 秒）
        retries: 120,
        settleMs: 1000,     // 輪次停止增加多久後才收合（歷史紀錄可能分批載入）
        attr: 'data-aio-collapsed', // 收合標記，值就是預覽文字
        rootSelector: '[data-xid="aim-mars-turn-root"]',
        turnSelector: 'div[jsuid][jsname]',
    });

    // 只在 AI Mode 啟用（新對話與歷史紀錄都處理）
    const Page = {
        isAiMode(search) {
            const params = new URLSearchParams(search);
            return params.get('amc') === '1' || params.get('udm') === '50';
        },
    };

    const Turn = {
        list: (root) => [...root.children].filter((el) => el.matches(CONFIG.turnSelector)),

        // 「提問 ｜ 回答開頭」。innerText 會略過 style / script / 隱藏內容
        preview(turn) {
            const clean = (text) => (text || '').replace(/\s+/g, ' ').trim();
            const heading = turn.querySelector('[role="heading"][aria-level="2"]')
                || turn.querySelector('[role="heading"]');
            const question = clean(heading?.textContent);

            let body = clean(turn.innerText);
            const at = question ? body.indexOf(question) : -1;
            if (at >= 0) body = body.slice(at + question.length);
            body = body.replace(/^\s*AI 模式針對「[^」]*」的回覆/, '').trim();

            const title = question.slice(0, CONFIG.questionLength) || '先前提問';
            return body ? `${title} ｜ ${body.slice(0, CONFIG.previewLength)}` : title;
        },
    };

    const Style = {
        id: '__aio_style',
        css: `
[${CONFIG.attr}]::after {
    content: "▸ " attr(${CONFIG.attr});
    display: block;
    padding: 12px 6px;
    cursor: pointer;
    font-size: 13px;
    line-height: 1.6;
    color: var(--gm3-sys-color-on-surface-variant, #5f6368);
    border-bottom: 1px solid var(--gm3-sys-color-outline-variant, #e8eaed);
}
[${CONFIG.attr}]:hover::after {
    background: var(--gm3-sys-color-surface-container-low, #f8f9fa);
}`,
        mount() {
            if (document.getElementById(this.id)) return;
            const style = document.createElement('style');
            style.id = this.id;
            style.textContent = this.css;
            (document.head || document.documentElement).append(style);
        },
    };

    // 收合 / 展開：子節點移進 fragment 保存（不銷毀），輪次外層留在原位
    const createCollapser = ({ keepLatest, maxExpanded, attr }) => {
        const stash = new WeakMap(); // turn → DocumentFragment
        const expanded = new Set();  // 手動展開的舊輪，依展開順序

        const collapse = (turn) => {
            if (stash.has(turn)) return;
            const preview = Turn.preview(turn); // 必須在搬走子節點前讀取
            const styles = turn.querySelectorAll('style');
            const content = document.createDocumentFragment();
            content.append(...turn.childNodes);
            turn.append(...styles); // 樣式可能被其他輪次共用，必須留在文件中
            stash.set(turn, content);
            turn.setAttribute(attr, preview);
        };

        const expand = (turn) => {
            if (!stash.has(turn)) return;
            turn.prepend(stash.get(turn));
            stash.delete(turn);
            turn.removeAttribute(attr);

            for (const item of expanded) {
                if (!item.isConnected) expanded.delete(item);
            }
            expanded.add(turn);
            if (expanded.size > maxExpanded) {
                const [oldest] = expanded;
                expanded.delete(oldest);
                collapse(oldest);
            }
        };

        const prune = (turns) => turns
            .slice(0, -keepLatest)
            .filter((turn) => !expanded.has(turn))
            .forEach(collapse);

        return { expand, prune };
    };

    // 尋找並監看對話容器（只看直接子元素）
    const createWatcher = ({ rootSelector, retryMs, retries, settleMs, onChange }) => {
        let root = null;
        let timer = 0;
        let pending = 0;

        const notify = () => {
            clearTimeout(pending);
            pending = setTimeout(() => {
                if (root?.isConnected) onChange(root);
            }, settleMs);
        };
        const observer = new MutationObserver(notify);

        const find = (left) => {
            root = document.querySelector(rootSelector);
            if (root) {
                observer.observe(root, { childList: true });
                notify();
            } else if (left > 0) {
                timer = setTimeout(find, retryMs, left - 1);
            }
        };

        // 容器還在就略過；否則重新開始一輪尋找（重置次數）
        const sync = () => {
            if (root?.isConnected) return;
            clearTimeout(timer);
            observer.disconnect();
            find(retries);
        };

        return { sync };
    };

    const createApp = (config) => {
        const collapser = createCollapser(config);
        const watcher = createWatcher({
            ...config,
            onChange(root) {
                Style.mount();
                collapser.prune(Turn.list(root));
            },
        });

        // 全頁只有一個委派點擊監聽
        const onClick = (event) => {
            if (!event.target.matches?.(`[${config.attr}]`)) return;
            event.stopPropagation();
            collapser.expand(event.target);
        };

        return {
            start() {
                document.addEventListener('click', onClick, true);
                document.addEventListener('focusin', watcher.sync, true);
                document.addEventListener('visibilitychange', watcher.sync);
                // 初始頁送出第一題、頁面內換對話都會改網址（含 pushState / replaceState）
                window.navigation?.addEventListener('currententrychange', watcher.sync);
                watcher.sync();
            },
        };
    };

    if (Page.isAiMode(location.search)) createApp(CONFIG).start();
})();