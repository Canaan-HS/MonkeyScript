// ==UserScript==
// @name        密碼管理器
// @name:zh-TW  密碼管理器
// @name:zh-CN  密碼管理器
// @name:en     Password Manager
// @version      0.0.1-Alpha
// @author       Canaan HS
// @description        Password Manager
// @description:zh-TW  密碼管理器
// @description:zh-CN  密碼管理器
// @description:en     Password Manager

// @match        *://*/*

// @noframes
// @license      MPL-2.0
// @namespace    https://greasyfork.org/users/989635
// @supportURL   https://github.com/Canaan-HS/MonkeyScript/issues
// @icon         https://cdn-icons-png.flaticon.com/512/7960/7960597.png

// @require      https://update.greasyfork.org/scripts/487608/1983254/SyntaxLite_min.js
// @resource     pako https://cdnjs.cloudflare.com/ajax/libs/pako/3.0.3/browser/pako.umd.min.js

// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_setClipboard
// @grant        GM_getResourceText
// @grant        GM_registerMenuCommand

// @run-at       document-end
// ==/UserScript==

(() => {
    const Namespace = 'chs';

    /* ======================================================================
     * 儲存（壓縮 + 記憶體快取 + 序列化寫入）
     * ==================================================================== */

    const Store = (() => {
        // min 版 createStrCompress 會把 onmessage 直接接在 pako 後面，3.0.3 pako 結尾的 sourceMappingURL 沒換行就會把 onmessage 註解掉
        const pako = GM_getResourceText('pako');
        const keys = {
            account: Lib.$domain,
            style: `${Namespace}-style`
        };

        const cache = new Map();
        let worker = null;
        let chain = Promise.resolve();
        let ready = null;

        const codec = () => (worker ??= Lib.createStrCompress(pako ? `${pako}\n` : undefined));
        const queue = task => {
            const result = chain.then(task);
            chain = result.catch(() => { });
            return result;
        };

        function init(accountKeys = []) {
            keys.account = accountKeys.find(key => Lib.getV(key, null) != null) ?? keys.account;

            return ready ??= Promise.all(Object.entries(keys).map(async ([name, key]) => {
                const stored = Lib.getV(key, null);
                if (stored == null) return;
                cache.set(name, await codec().decompress(stored));
            }));
        }

        const get = (name, fallback = null) => cache.get(name) ?? fallback;

        function set(name, value) {
            if (value == null) return del(name);

            const previous = cache.get(name);
            cache.set(name, value);
            return queue(async () => {
                try {
                    Lib.setV(keys[name], await codec().compress(value));
                } catch (error) {
                    if (cache.get(name) === value) previous ? cache.set(name, previous) : cache.delete(name);
                    throw error;
                }
            });
        }

        function del(name) {
            cache.delete(name);
            return queue(() => Lib.delV(keys[name]));
        }

        async function setAccount(key, value) {
            const old = keys.account;
            keys.account = key;
            try {
                await set('account', value);
            } catch (error) {
                keys.account = old;
                throw error;
            }
            if (old !== key) await queue(() => Lib.delV(old));
        }

        return { init, get, set, del, setAccount };
    })();

    // 一個網域只保存一組帳號，儲存鍵直接使用 hostname
    const Account = (() => {
        function template() {
            return {
                url: '', // 儲存時所在頁面的 origin + pathname，用來判斷此帳號的適用範圍
                account: '',
                password: '',
                encryptedMode: false,
                saveKey: false,
                key: null, // 保存金鑰時才寫入，否則為 null
                salt: null,
                mode: 'autofill', // 'autofill' | 'autoprompt'
                autoLoginAfterFill: false,
                customLoginScript: ''
            };
        }

        function scopeOptions() {
            const host = Lib.$domain.toLowerCase();
            const parts = host.split('.');
            const list = [Lib.$domain];
            // 排除 com.tw 這類公共後綴（簡易判斷，非完整清單）
            const ownable = rest => rest.length >= 2
                && !(rest.length === 2 && rest[1].length === 2 && /^(com|net|org|edu|gov|co|ac|idv|ne|or)$/.test(rest[0]));

            if (!/^[\d.]+$/.test(host) && ownable(parts.slice(1))) {
                if (/\d/.test(parts[0])) list.push([parts[0].replace(/\d+/g, '#'), ...parts.slice(1)].join('.'));
                for (let i = 1; ownable(parts.slice(i)); i++) list.push(`*.${parts.slice(i).join('.')}`);
            }

            return list;
        }

        function buildUrl(scope, path) {
            const host = scope === Lib.$domain ? Lib.$domain : scope;
            const port = location.port ? `:${location.port}` : '';
            return `${location.protocol}//${host}${port}${path}`.toLowerCase();
        }

        function currentUrl(scope = Lib.$domain) {
            return buildUrl(scope, new URL(Lib.$url).pathname);
        }

        function getStored() {
            const data = Store.get('account', null);
            return data?.url ? data : null;
        }

        function get() {
            const data = getStored();
            if (!data) return null;

            const current = currentUrl(data.scope);
            const base = data.url.endsWith('/') ? data.url : `${data.url}/`;
            // /log 不應匹配到 /logout
            return current === data.url || current.startsWith(base) || current.startsWith(`${data.url};`) ? data : null;
        }

        function updateConfig(patch) {
            const stored = getStored();
            if (!stored) return false;

            Store.set('account', { ...stored, ...patch })
                .catch(error => console.error('[Password Manager] 保存設定失敗:', error));
            return true;
        }

        async function unlock(entry, passphrase) {
            const master = !entry.encryptedMode
                ? await Crypto.master(null, entry.salt, entry.scope)
                : passphrase ? await Crypto.master(passphrase, entry.salt, entry.scope) : entry.key;

            if (!master) throw new Error('尚未提供解密金鑰');
            return Crypto.open(entry, master);
        }

        // 讀：Store 已解壓，這裡只負責解密
        async function read(passphrase) {
            const stored = getStored();
            if (!stored) return null;

            const locked = { ...stored, account: '', password: '', _locked: true };
            if (stored.encryptedMode && !passphrase && !stored.key) return locked;

            try {
                return { ...stored, ...await unlock(stored, passphrase), _locked: false };
            } catch (error) {
                console.warn('[Password Manager] 無法解密帳號資料:', error);
                return locked;
            }
        }

        // 寫：加密 → 壓縮 → 存
        async function write(config, account, password, passphrase) {
            let { salt, key } = config;
            const scope = config.scope ?? Lib.$domain;

            if (!config.encryptedMode) {
                salt = Crypto.randomSalt();
                key = await Crypto.master(null, salt, scope);
            } else if (passphrase) {
                salt = Crypto.randomSalt();
                key = await Crypto.master(passphrase, salt, scope);
            } else if (!key) {
                throw new Error('尚未提供加密金鑰');
            }

            const sealed = await Crypto.seal(account, password, key, scope);
            return Store.setAccount(scope, { ...config, ...sealed, salt, key: config.saveKey ? key : null });
        }

        function remove() {
            Store.del('account');
        }

        return { template, scopeOptions, buildUrl, currentUrl, getStored, get, updateConfig, unlock, read, write, remove };
    })();

    /* ======================================================================
     * 樣式 / 面板幾何
     * ==================================================================== */

    const Appearance = (() => {
        const Defaults = {
            theme: {
                mode: 'light', // 'light' | 'dark' | 'custom'
                vars: {}
            },
            panel: { x: null, y: null, w: 540, h: null }
        };
        const themeVariableKeys = ['bg', 'bg-2', 'fg', 'accent', 'border'];

        const css = `
            :host {
                all: initial;
                --${Namespace}-bg: #ffffff;
                --${Namespace}-bg-2: #f4f5f7;
                --${Namespace}-fg: #1f2328;
                --${Namespace}-fg-muted: #6b7280;
                --${Namespace}-border: #e2e4e8;
                --${Namespace}-accent: #3b82f6;
                --${Namespace}-accent-fg: #ffffff;
                --${Namespace}-danger: #ef4444;
                --${Namespace}-success: #22c55e;
                --${Namespace}-radius: 10px;
                --${Namespace}-shadow: 0 8px 30px rgba(0,0,0,.18);
                --${Namespace}-font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang TC", "Microsoft JhengHei", sans-serif;
            }
            :host([data-theme="dark"]) {
                --${Namespace}-bg: #1e2126;
                --${Namespace}-bg-2: #262a31;
                --${Namespace}-fg: #eef0f2;
                --${Namespace}-fg-muted: #9aa0a8;
                --${Namespace}-border: #33373e;
                --${Namespace}-accent: #5b9bff;
                --${Namespace}-accent-fg: #0b0d10;
            }
            * { box-sizing: border-box; font-family: var(--${Namespace}-font); }
            .${Namespace}-panel {
                position: fixed;
                top: 16vh;
                left: 50%;
                transform: translateX(-50%);
                width: clamp(360px, var(--${Namespace}-panel-w, 540px), 96vw);
                max-height: 88vh;
                background: var(--${Namespace}-bg);
                color: var(--${Namespace}-fg);
                border: 1px solid var(--${Namespace}-border);
                border-radius: var(--${Namespace}-radius);
                box-shadow: var(--${Namespace}-shadow);
                z-index: 2147483000;
                display: flex;
                flex-direction: column;
                overflow: hidden;
                font-size: 13px;
            }
            .${Namespace}-handle {
                cursor: grab;
                padding: 10px 12px;
                background: var(--${Namespace}-bg-2);
                border-bottom: 1px solid var(--${Namespace}-border);
                display: flex;
                align-items: center;
                justify-content: space-between;
                user-select: none;
                touch-action: none;
            }
            .${Namespace}-handle:active { cursor: grabbing; }
            .${Namespace}-title { font-weight: 600; font-size: 13px; }
            .${Namespace}-close-btn {
                border: none; background: transparent; color: var(--${Namespace}-fg-muted);
                cursor: pointer; font-size: 16px; line-height: 1; padding: 2px 6px; border-radius: 6px;
            }
            .${Namespace}-close-btn:hover { background: var(--${Namespace}-border); color: var(--${Namespace}-fg); }
            .${Namespace}-tabs {
                display: flex;
                border-bottom: 1px solid var(--${Namespace}-border);
                overflow-x: auto;
            }
            .${Namespace}-tab-btn {
                flex: 1 0 auto;
                padding: 9px 10px;
                text-align: center;
                border: none; background: transparent; color: var(--${Namespace}-fg-muted);
                cursor: pointer; font-size: 12.5px; white-space: nowrap;
                border-bottom: 2px solid transparent;
            }
            .${Namespace}-tab-btn.active { color: var(--${Namespace}-accent); border-bottom-color: var(--${Namespace}-accent); font-weight: 600; }
            .${Namespace}-tab-panel { display: none; padding: 14px; overflow-y: auto; }
            .${Namespace}-tab-panel.active { display: block; }
            .${Namespace}-field { margin-bottom: 12px; }
            .${Namespace}-label { display: block; margin-bottom: 5px; font-size: 12px; color: var(--${Namespace}-fg-muted); }
            .${Namespace}-input-wrap { position: relative; display: flex; align-items: center; }
            .${Namespace}-input {
                width: 100%; padding: 8px 10px; border: 1px solid var(--${Namespace}-border);
                border-radius: 8px; background: var(--${Namespace}-bg); color: var(--${Namespace}-fg); font-size: 13px;
            }
            .${Namespace}-input:focus { outline: 2px solid var(--${Namespace}-accent); outline-offset: 1px; }
            .${Namespace}-icon-btn {
                position: absolute; right: 6px; border: none; background: transparent;
                cursor: pointer; color: var(--${Namespace}-fg-muted); padding: 4px; border-radius: 6px; font-size: 13px;
            }
            .${Namespace}-icon-btn:hover { background: var(--${Namespace}-border); }
            .${Namespace}-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 12px; }
            .${Namespace}-row-label { font-size: 13px; }
            .${Namespace}-row-desc { font-size: 11.5px; color: var(--${Namespace}-fg-muted); margin-top: 2px; }
            .${Namespace}-switch { position: relative; width: 38px; height: 22px; flex: none; }
            .${Namespace}-switch input { opacity: 0; width: 0; height: 0; }
            .${Namespace}-slider {
                position: absolute; inset: 0; background: var(--${Namespace}-border); border-radius: 999px;
                cursor: pointer; transition: .15s;
            }
            .${Namespace}-slider::before {
                content: ''; position: absolute; width: 16px; height: 16px; left: 3px; top: 3px;
                background: #fff; border-radius: 50%; transition: .15s;
            }
            .${Namespace}-switch input:checked + .${Namespace}-slider { background: var(--${Namespace}-accent); }
            .${Namespace}-switch input:checked + .${Namespace}-slider::before { transform: translateX(16px); }
            .${Namespace}-btn {
                padding: 8px 14px; border-radius: 8px; border: 1px solid var(--${Namespace}-border);
                background: var(--${Namespace}-bg-2); color: var(--${Namespace}-fg); cursor: pointer; font-size: 12.5px; font-weight: 500;
            }
            .${Namespace}-btn:hover { filter: brightness(0.97); }
            .${Namespace}-btn.primary { background: var(--${Namespace}-accent); color: var(--${Namespace}-accent-fg); border-color: var(--${Namespace}-accent); }
            .${Namespace}-btn.danger { background: transparent; color: var(--${Namespace}-danger); border-color: var(--${Namespace}-danger); }
            .${Namespace}-btn-row { display: flex; gap: 8px; margin-top: 6px; }
            .${Namespace}-resize-handle {
                position: absolute; right: 2px; bottom: 2px; width: 14px; height: 14px; cursor: nwse-resize;
                opacity: .5;
            }
            .${Namespace}-resize-handle svg { width: 100%; height: 100%; }
            .${Namespace}-radio-group { display: flex; gap: 14px; }
            .${Namespace}-radio-item { display: flex; align-items: center; gap: 5px; font-size: 12.5px; }
            .${Namespace}-hint { font-size: 11.5px; color: var(--${Namespace}-fg-muted); line-height: 1.5; margin: 10px; }
            .${Namespace}-mask-value { font-family: monospace; font-size: 13px; }
            .${Namespace}-toast {
                position: fixed; top: 20px; left: 50%; transform: translateX(-50%);
                z-index: 2147483001; display: flex; align-items: center; gap: 10px;
                max-width: min(420px, 92vw); padding: 12px 18px; pointer-events: none;
                background: var(--${Namespace}-bg); color: var(--${Namespace}-fg);
                border: 1px solid var(--${Namespace}-border);
                border-left: 4px solid var(--${Namespace}-success);
                border-radius: var(--${Namespace}-radius);
                box-shadow: var(--${Namespace}-shadow);
                font-size: 14px; line-height: 1.4;
                animation: ${Namespace}-toast-in .2s ease-out;
            }
            .${Namespace}-toast.error { border-left-color: var(--${Namespace}-danger); }
            .${Namespace}-toast-icon { flex: none; font-size: 16px; font-weight: 700; color: var(--${Namespace}-success); }
            .${Namespace}-toast.error .${Namespace}-toast-icon { color: var(--${Namespace}-danger); }
            @keyframes ${Namespace}-toast-in {
                from { opacity: 0; transform: translate(-50%, -12px); }
                to { opacity: 1; transform: translate(-50%, 0); }
            }
            .${Namespace}-script-editor {
                position: relative; height: 300px; margin: 0 0 12px; overflow: hidden;
                background: var(--${Namespace}-bg-2); border: 1px solid var(--${Namespace}-border);
                border-radius: 8px;
            }
            .${Namespace}-script-textarea {
                position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; padding: 12px;
                border: none; outline: none; resize: none; font-family: Consolas, monospace;
                font-size: 13px; line-height: 1.5; background: var(--${Namespace}-bg); color: var(--${Namespace}-fg);
            }
            .${Namespace}-script-frame {
                position: absolute; inset: 0; width: 100%; height: 100%; border: 0;
                opacity: 0; pointer-events: none; background: var(--${Namespace}-bg);
            }
            .${Namespace}-script-editor.${Namespace}-script-editor-ready .${Namespace}-script-frame {
                opacity: 1; pointer-events: auto;
            }
            .${Namespace}-script-editor.${Namespace}-script-editor-ready .${Namespace}-script-textarea {
                display: none;
            }
            .${Namespace}-handle, .${Namespace}-tabs { flex: none; }
            .${Namespace}-tabs-wrap, .${Namespace}-tab-body { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
            .${Namespace}-tab-panel.active { flex: 1 1 auto; min-height: 0; }
            .${Namespace}-tab-panel.${Namespace}-script-tab.active { display: flex; flex-direction: column; }
            .${Namespace}-script-tab > * { flex: none; }
            .${Namespace}-script-tab > .${Namespace}-script-editor { flex: 1 1 300px; height: auto; min-height: 48px; }
            .${Namespace}-radio-group { flex-wrap: wrap; }
            @media (max-width: 480px) {
                .${Namespace}-panel { width: 94vw !important; left: 3vw !important; transform: none !important; top: 8px !important; }
                .${Namespace}-popup { width: 94vw !important; left: 50% !important; top: 50% !important; transform: translate(-50%, -50%) !important; }
                .${Namespace}-tab-btn { font-size: 11.5px; padding: 8px 6px; }
            }
        `;

        function save(patch) {
            Store.set('style', { ...Store.get('style', null), ...patch })
                .catch(error => console.warn('[Password Manager] 保存樣式失敗:', error));
        }

        function load() {
            const stored = Store.get('style', null) || {};
            return {
                theme: { ...Defaults.theme, ...stored.theme, vars: { ...stored.theme?.vars } },
                panel: { ...Defaults.panel, ...stored.panel }
            };
        }

        function apply(hostElement, themeConfig) {
            themeVariableKeys.forEach(key => hostElement.style.removeProperty(`--${Namespace}-${key}`));

            if (themeConfig.mode === 'dark') hostElement.setAttribute('data-theme', 'dark');
            else hostElement.removeAttribute('data-theme');

            if (themeConfig.mode === 'custom') {
                Object.entries(themeConfig.vars).forEach(([key, value]) => {
                    hostElement.style.setProperty(`--${Namespace}-${key}`, value);
                });
            }
        }

        return {
            css, load, apply,
            saveTheme: theme => save({ theme }),
            savePanel: panel => save({ panel })
        };
    })();

    /* ======================================================================
     * UI 基礎元件
     * ==================================================================== */

    const createUI = {
        switch({ checked = false, onChange } = {}) {
            const label = Lib.createElement('label', { class: `${Namespace}-switch` });
            label._input = Lib.createElement(label, 'input', {
                type: 'checkbox',
                checked,
                on: { change: event => onChange?.(event.target.checked) }
            });
            Lib.createElement(label, 'span', { class: `${Namespace}-slider` });
            return label;
        },
        row({ label, desc, control }) {
            const row = Lib.createElement('div', { class: `${Namespace}-row` });
            const left = Lib.createElement(row, 'div');
            Lib.createElement(left, 'div', { class: `${Namespace}-row-label`, text: label });
            if (desc) Lib.createElement(left, 'div', { class: `${Namespace}-row-desc`, text: desc });
            row.append(control);
            return row;
        },
        field({ label, control }) {
            const field = Lib.createElement('div', { class: `${Namespace}-field` });
            if (label) Lib.createElement(field, 'label', { class: `${Namespace}-label`, text: label });
            field.append(control);
            return field;
        },
        radioGroup({ name, options, value, onChange }) {
            const group = Lib.createElement('div', { class: `${Namespace}-radio-group` });

            options.forEach(([optionValue, label]) => {
                const item = Lib.createElement(group, 'label', { class: `${Namespace}-radio-item` });
                Lib.createElement(item, 'input', {
                    type: 'radio',
                    name,
                    value: optionValue,
                    checked: value === optionValue,
                    on: { change: event => event.target.checked && onChange?.(optionValue) }
                });
                Lib.createElement(item, 'span', { text: label });
            });

            return group;
        },
        textInput({ label, type = 'text', value = '', placeholder = '', iconBtn } = {}) {
            const wrap = Lib.createElement('div', { class: `${Namespace}-input-wrap` });
            const input = Lib.createElement(wrap, 'input', {
                class: `${Namespace}-input`,
                type,
                placeholder,
                value
            });

            if (iconBtn) {
                Lib.createElement(wrap, 'button', {
                    class: `${Namespace}-icon-btn`,
                    type: 'button',
                    title: iconBtn.title || '',
                    text: iconBtn.text || '👁',
                    on: { click: event => iconBtn.onClick(event.currentTarget, input) }
                });
                input.style.paddingRight = '32px';
            }

            const field = createUI.field({ label, control: wrap });
            field._input = input;
            return field;
        },
        button(label, { variant = '', onClick } = {}) {
            return Lib.createElement('button', {
                class: `${Namespace}-btn ${variant}`.trim(),
                type: 'button',
                text: label,
                on: { click: onClick }
            });
        },
        tabs(tabDefinitions) {
            const container = Lib.createElement('div', { class: `${Namespace}-tabs-wrap` });
            const tabBar = Lib.createElement(container, 'div', { class: `${Namespace}-tabs` });
            const tabBody = Lib.createElement(container, 'div', { class: `${Namespace}-tab-body` });
            const items = [];

            function activate(index) {
                items.forEach((item, i) => {
                    item.button.classList.toggle('active', i === index);
                    item.panel.classList.toggle('active', i === index);
                });
                tabDefinitions[index].onShow?.();
            }

            tabDefinitions.forEach((definition, index) => {
                const panel = Lib.createElement(tabBody, 'div', {
                    class: `${Namespace}-tab-panel ${definition.className || ''}`.trim()
                });
                definition.render(panel);

                const button = Lib.createElement(tabBar, 'button', {
                    class: `${Namespace}-tab-btn`,
                    type: 'button',
                    text: definition.label,
                    on: { click: () => activate(index) }
                });
                items.push({ button, panel });
            });

            activate(0);
            return container;
        },
        shadowHost() {
            const host = Lib.createElement(document.documentElement, 'div');
            host.style.all = 'initial';

            const shadow = host.attachShadow({ mode: 'closed' });
            shadow.appendChild(Lib.createElement('style', { text: Appearance.css }));
            Appearance.apply(host, Appearance.load().theme);

            return { host, shadow };
        },
        frame({ title, onClose } = {}) {
            const { host, shadow } = createUI.shadowHost();

            const handle = Lib.createElement('div', { class: `${Namespace}-handle` });
            handle.append(
                Lib.createElement('span', { class: `${Namespace}-title`, text: title }),
                Lib.createElement('button', {
                    class: `${Namespace}-close-btn`,
                    type: 'button',
                    title: '關閉',
                    text: '✕',
                    on: { click: () => (onClose ? onClose() : host.remove()) }
                })
            );

            return { host, shadow, handle };
        },
        _toast: null, // 目前顯示中的 toast host，同時只留一個
        toast(text, { error = false } = {}) {
            createUI._toast?.remove();
            const { host, shadow } = createUI.shadowHost();
            createUI._toast = host;

            const box = Lib.createElement('div', {
                class: `${Namespace}-toast${error ? ' error' : ''}`,
                attr: { role: error ? 'alert' : 'status' }
            });
            Lib.createElement(box, 'span', { class: `${Namespace}-toast-icon`, text: error ? '✕' : '✓' });
            Lib.createElement(box, 'span', { text });
            shadow.appendChild(box);

            setTimeout(() => {
                host.remove();
                if (createUI._toast === host) createUI._toast = null;
            }, error ? 4500 : 2500);
        },
        popup({ title, width = 280, anchor = null } = {}) {
            const { host, shadow, handle } = createUI.frame({ title });
            const body = Lib.createElement('div', { style: 'padding: 14px;' });
            const box = Lib.createElement('div', {
                class: `${Namespace}-panel ${Namespace}-popup`,
                style: `position: fixed; top: 50%; left: 50%; right: auto; bottom: auto; transform: translate(-50%, -50%); width: ${width}px;`
            });
            box.append(handle, body);
            shadow.appendChild(box);
            createUI.makeDraggable(box, handle);

            return {
                host,
                body,
                position: () => anchor && createUI.positionPopup(box, anchor)
            };
        },
        makeDraggable(box, handle, onEnd) {
            let offset = null;

            handle.on('pointerdown', event => {
                if (event.target.closest(`.${Namespace}-close-btn`)) return;

                const rect = box.getBoundingClientRect();
                offset = { x: event.clientX - rect.left, y: event.clientY - rect.top };
                box.style.left = `${rect.left}px`;
                box.style.top = `${rect.top}px`;
                box.style.transform = 'none';
                handle.setPointerCapture(event.pointerId);
            });

            handle.on('pointermove', event => {
                if (!offset) return;

                const left = Math.min(Math.max(event.clientX - offset.x, 0), Math.max(0, window.innerWidth - box.offsetWidth));
                const top = Math.min(Math.max(event.clientY - offset.y, 0), Math.max(0, window.innerHeight - box.offsetHeight));
                box.style.left = `${left}px`;
                box.style.top = `${top}px`;
            });

            ['pointerup', 'pointercancel'].forEach(type => {
                handle.on(type, () => {
                    if (!offset) return;
                    offset = null;
                    onEnd?.({ left: parseFloat(box.style.left), top: parseFloat(box.style.top) });
                });
            });
        },
        positionPopup(box, anchor) {
            const container = anchor.closest?.('form') || anchor.parentElement || anchor;
            const rect = container.getBoundingClientRect?.();
            if (!rect?.width || !rect?.height) return;

            const margin = 12;
            const gap = 12;
            const viewportWidth = window.innerWidth;
            const viewportHeight = window.innerHeight;

            if (rect.right < 0 || rect.left > viewportWidth || rect.bottom < 0 || rect.top > viewportHeight) return;

            const { width, height } = box.getBoundingClientRect();
            const clampedLeft = Math.min(Math.max(rect.left, margin), viewportWidth - width - margin);
            const candidates = [
                { left: rect.right + gap, top: rect.top },
                { left: rect.left - gap - width, top: rect.top },
                { left: rect.right + gap, top: rect.bottom - height },
                { left: rect.left - gap - width, top: rect.bottom - height },
                { left: clampedLeft, top: rect.bottom + gap },
                { left: clampedLeft, top: rect.top - gap - height }
            ];
            const fits = ({ left, top }) => left >= margin && top >= margin
                && left + width <= viewportWidth - margin
                && top + height <= viewportHeight - margin;

            const position = candidates.find(fits) || {
                left: Math.min(Math.max(rect.right + gap, margin), viewportWidth - width - margin),
                top: Math.min(Math.max(rect.top, margin), viewportHeight - height - margin)
            };

            box.style.left = `${position.left}px`;
            box.style.top = `${position.top}px`;
            box.style.transform = 'none';
        }
    };

    /* ======================================================================
     * 加密 Web Crypto API (PBKDF2 + AES-GCM)
     * ==================================================================== */

    const Crypto = (() => {
        const rounds = 600000;
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();

        const defaultSecret = Lib.getFingerprint({
            namespace: Namespace,
            version: "v1",
            description: "It-doesn't-offer-true-security. it-merely-ensures-that-the-data-isn't-stored-directly-in-plaintext."
        });

        const aadOf = scope => encoder.encode(
            Lib.getFingerprint({
                namespace: Namespace,
                version: "v1",
                description: `Storage of ${scope} domain`
            })
        );

        const bufToB64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
        const b64ToBuf = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        const random = size => crypto.getRandomValues(new Uint8Array(size));

        // 金鑰層：口令 + 網域 → PBKDF2-SHA512 → 64 bytes 主金鑰（口令本身不會被保存或直接使用）
        // passphrase 為 null 時使用預設口令，只做混淆，不做慢速雜湊
        async function master(passphrase, saltB64, scope = Lib.$domain) {
            if (!crypto.subtle) throw new Error('此頁面不支援 Web Crypto（需 HTTPS）');

            const custom = passphrase != null;
            const secret = custom ? passphrase.normalize('NFKC') : defaultSecret;
            const material = await crypto.subtle.importKey(
                'raw', encoder.encode(`${scope}\0${secret}`), 'PBKDF2', false, ['deriveBits']
            );
            const bits = await crypto.subtle.deriveBits(
                { name: 'PBKDF2', salt: b64ToBuf(saltB64), iterations: custom ? rounds : 1, hash: 'SHA-512' },
                material, 512
            );
            return bufToB64(bits);
        }

        // 子金鑰層：主金鑰 + 每次加密的隨機 nonce → HKDF，一次展開出 AES 金鑰與混淆用的位元流
        async function subkeys(masterB64, nonceB64, size, scope) {
            const base = await crypto.subtle.importKey('raw', b64ToBuf(masterB64), 'HKDF', false, ['deriveBits']);
            const bits = await crypto.subtle.deriveBits(
                { name: 'HKDF', hash: 'SHA-512', salt: b64ToBuf(nonceB64), info: aadOf(scope) },
                base, (32 + size * 3) * 8
            );
            const bytes = new Uint8Array(bits);
            return {
                key: await crypto.subtle.importKey('raw', bytes.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']),
                stream: bytes.slice(32)
            };
        }

        // 明文層：[帳號長度][密碼長度][帳號][密碼][隨機填充]，補到 64 bytes 的倍數以隱藏長度
        function pack(account, password) {
            const acc = encoder.encode(account);
            const pw = encoder.encode(password);
            const size = Math.ceil((4 + acc.length + pw.length) / 64) * 64;
            if (size > 4096) throw new Error('帳號或密碼過長');

            const out = random(size);
            const view = new DataView(out.buffer);
            view.setUint16(0, acc.length);
            view.setUint16(2, pw.length);
            out.set(acc, 4);
            out.set(pw, 4 + acc.length);
            return out;
        }

        function unpack(bytes) {
            const view = new DataView(bytes.buffer);
            const accLength = view.getUint16(0);
            const pwLength = view.getUint16(2);
            return {
                account: decoder.decode(bytes.subarray(4, 4 + accLength)),
                password: decoder.decode(bytes.subarray(4 + accLength, 4 + accLength + pwLength))
            };
        }

        // 混淆層（古典密碼）：金鑰置換（transposition）+ 位元流 XOR（Vernam 形式）
        // stream 前 size bytes 用於 XOR，後 2 * size bytes 用於洗牌
        function mix(data, stream, decode) {
            const size = data.length;
            const order = Array.from({ length: size }, (_, i) => i);
            for (let i = size - 1; i > 0; i--) {
                const j = ((stream[size + i * 2] << 8) | stream[size + i * 2 + 1]) % (i + 1);
                [order[i], order[j]] = [order[j], order[i]];
            }

            const out = new Uint8Array(size);
            for (let i = 0; i < size; i++) {
                if (decode) out[order[i]] = data[i] ^ stream[i];
                else out[i] = data[order[i]] ^ stream[i];
            }
            return out;
        }

        // 加密層：pack → mix → AES-256-GCM（AAD 綁定網域與版本）
        async function seal(account, password, masterB64, scope = Lib.$domain) {
            const nonce = bufToB64(random(16));
            const iv = random(12);
            const plain = pack(account, password);
            const { key, stream } = await subkeys(masterB64, nonce, plain.length, scope);
            const cipher = await crypto.subtle.encrypt(
                { name: 'AES-GCM', iv, additionalData: aadOf(scope) }, key, mix(plain, stream, false)
            );

            return { nonce, iv: bufToB64(iv), data: bufToB64(cipher) };
        }

        async function open(entry, masterB64) {
            const scope = entry.scope ?? Lib.$domain;
            const cipher = b64ToBuf(entry.data);
            const { key, stream } = await subkeys(masterB64, entry.nonce, cipher.length - 16, scope);
            const mixed = new Uint8Array(await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: b64ToBuf(entry.iv), additionalData: aadOf(scope) }, key, cipher
            ));

            return unpack(mix(mixed, stream, true));
        }

        return {
            randomSalt: () => bufToB64(random(16)),
            master,
            seal,
            open
        };
    })();

    /* ======================================================================
     * 登入欄位查找
     * ==================================================================== */

    const LoginFields = (() => {
        const passwordInputSelector = "input[type='password']:not([disabled]):not([readonly])";
        const accountInputSelector = "input[type='text'], input[type='email'], input[type='tel']";
        const accountMetaRegex = /user|acc|mail|login|(?:^|[^a-z])id(?:[^a-z]|$)|auth|ident|帳號|賬號|用戶|信箱/i;
        const submitTextRegex = /\b(?:log\s?in|sign\s?in|submit|continue)\b|登入|登錄|登录|送出|提交|確定|确定/i;
        const rejectTextRegex = /sign\s?up|register|create|forgot|reset|\bwith\b|google|facebook|apple|github|註冊|注册|忘記|忘记/i;
        const rememberRegex = /remember|keep[\s_-]*(me|logged|signed)|stay[\s_-]*(logged|signed)|persist|auto[\s_-]?login|記住|记住|保持登|自動登|自动登/i;

        const isVisible = element => Boolean(element) && element.getClientRects().length > 0;
        const queryAll = (scope, selector) => [...scope.querySelectorAll(selector)];

        function* openShadowRoots(root = document) {
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
            let node = walker.nextNode();
            while (node) {
                if (node.shadowRoot) {
                    yield node.shadowRoot;
                    yield* openShadowRoots(node.shadowRoot);
                }
                node = walker.nextNode();
            }
        }

        function findPasswordField() {
            const lightField = queryAll(document, passwordInputSelector).find(isVisible);
            if (lightField) return lightField;

            for (const root of openShadowRoots()) {
                const shadowField = queryAll(root, passwordInputSelector).find(isVisible);
                if (shadowField) return shadowField;
            }

            return null;
        }

        function findSubmitButton(searchScope) {
            const label = element => `${element.textContent || element.value || ''} ${element.getAttribute('aria-label') || ''}`;
            const candidates = queryAll(searchScope, "button, [role='button'], input[type='button'], input[type='submit']")
                .filter(element => isVisible(element) && !rejectTextRegex.test(label(element)));

            return candidates.find(element => element.matches("[type='submit']"))
                || candidates.find(element => submitTextRegex.test(label(element)))
                || null;
        }

        function findRememberBox(searchScope) {
            return queryAll(searchScope, "input[type='checkbox']:not([disabled])").find(box => rememberRegex.test([
                box.name, box.id, box.getAttribute('aria-label'),
                ...[...(box.labels || [])].map(label => label.textContent),
                box.nextSibling?.textContent, box.nextElementSibling?.textContent
            ].join(' '))) || null;
        }

        function scoreAccountField(input, passwordRect) {
            let score = 0;
            const meta = [input.id, input.name, input.placeholder, input.getAttribute('aria-label'), input.type].join(' ');
            if (input.type === 'email') score += 5;
            if (accountMetaRegex.test(meta)) score += 6;

            const rect = input.getBoundingClientRect();
            const verticalDistance = passwordRect.top - rect.bottom;
            const horizontalOffset = Math.abs((passwordRect.left + passwordRect.width / 2) - (rect.left + rect.width / 2));
            if (verticalDistance >= 0 && verticalDistance < 150 && horizontalOffset < 120) {
                score += 15 + (150 - verticalDistance) / 10 + (120 - horizontalOffset) / 10;
            }

            return score;
        }

        function find() {
            const passwordField = findPasswordField();
            if (!passwordField) return null;

            const searchScope = passwordField.closest('form') || passwordField.getRootNode();
            const submitButton = findSubmitButton(searchScope);
            const rememberBox = findRememberBox(searchScope);

            const highConfidenceField = queryAll(searchScope, "input[autocomplete='username'], input[autocomplete='email']")
                .find(input => input !== passwordField && isVisible(input));
            if (highConfidenceField) {
                return { accountField: highConfidenceField, passwordField, submitButton, rememberBox };
            }

            const passwordRect = passwordField.getBoundingClientRect();
            const candidates = queryAll(searchScope, accountInputSelector)
                .filter(input => input !== passwordField && isVisible(input) && !input.disabled && !input.readOnly)
                .map(input => ({ input, score: scoreAccountField(input, passwordRect) }))
                .filter(candidate => candidate.score > 0)
                .sort((a, b) => b.score - a.score);

            return {
                accountField: candidates[0]?.input || null,
                passwordField,
                submitButton,
                rememberBox
            };
        }

        return { find };
    })();

    /* ======================================================================
     * 模擬真人輸入 / 點擊
     * ==================================================================== */

    const HumanInput = (() => {
        // 設置模擬延遲 0=最小值, 1=最大值
        const typingDelay = {
            beforeType: [120, 320],
            perCharacter: [18, 55],
            afterType: [80, 180],
            beforeClick: [300, 700],
            beforeSubmit: [350, 900]
        };

        const randomInRange = ([min, max]) => min + Math.random() * (max - min);

        function setNativeValue(element, value) {
            const valueSetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set;
            if (valueSetter) valueSetter.call(element, value);
            else element.value = value;
        }

        async function typeText(element, text) {
            if (!element || element.value === text) return;

            element.focus({ preventScroll: true });
            element.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
            await Lib.sleep(randomInRange(typingDelay.beforeType));

            element.select?.();

            let typed = '';
            for (const character of text) {
                const keyEvent = type => element.dispatchEvent(
                    new KeyboardEvent(type, { key: character, bubbles: true, cancelable: true })
                );

                keyEvent('keydown');

                typed += character;
                if (!document.execCommand('insertText', false, character)) {
                    setNativeValue(element, typed);
                    try {
                        element.setSelectionRange(typed.length, typed.length);
                    } catch (error) {
                        // 部分 input type 不支援 selection range
                    }
                    element.dispatchEvent(new InputEvent('input', {
                        bubbles: true,
                        inputType: 'insertText',
                        data: character
                    }));
                }

                keyEvent('keyup');
                await Lib.sleep(randomInRange(typingDelay.perCharacter));
            }

            element.dispatchEvent(new Event('change', { bubbles: true }));
            await Lib.sleep(randomInRange(typingDelay.afterType));
            element.blur();
            element.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        }

        async function clickElement(element) {
            if (!element || element.disabled) return;

            element.scrollIntoView({ block: 'center' });
            await Lib.sleep(randomInRange(typingDelay.beforeClick));

            const rect = element.getBoundingClientRect();
            const x = rect.left + rect.width * (0.35 + Math.random() * 0.3);
            const y = rect.top + rect.height * (0.35 + Math.random() * 0.3);
            const mouseOptions = {
                bubbles: true,
                cancelable: true,
                clientX: x,
                clientY: y,
                screenX: window.screenX + x,
                screenY: window.screenY + y
            };
            const pointerOptions = { ...mouseOptions, pointerType: 'mouse', isPrimary: true };
            const fire = (type, init) => {
                const isPointer = type.startsWith('pointer');
                element.dispatchEvent(new (isPointer ? PointerEvent : MouseEvent)(
                    type, { ...(isPointer ? pointerOptions : mouseOptions), ...init }
                ));
            };

            fire('pointerover');
            fire('mouseover');
            fire('pointerenter', { bubbles: false });
            fire('mouseenter', { bubbles: false });
            fire('pointermove');
            fire('mousemove');
            await Lib.sleep(randomInRange([30, 90]));

            fire('pointerdown', { buttons: 1 });
            fire('mousedown', { buttons: 1 });
            element.focus?.({ preventScroll: true });
            await Lib.sleep(randomInRange([40, 100]));

            fire('pointerup', { buttons: 0 });
            fire('mouseup', { buttons: 0 });
            element.click();
        }

        async function check(box) {
            if (!box || box.checked) return;
            // 自訂樣式常把原生 checkbox 藏起來，改點 label
            await clickElement(box.getClientRects().length ? box : box.labels?.[0] || box);
            if (!box.checked) box.click();
        }

        async function submit({ submitButton, passwordField }) {
            await Lib.sleep(randomInRange(typingDelay.beforeSubmit));
            if (submitButton) return clickElement(submitButton);

            ['keydown', 'keypress', 'keyup'].forEach(type => {
                passwordField.dispatchEvent(new KeyboardEvent(type, {
                    key: 'Enter',
                    code: 'Enter',
                    bubbles: true,
                    cancelable: true
                }));
            });

            const form = passwordField.closest('form');
            if (typeof form?.requestSubmit === 'function') form.requestSubmit();
            else form?.submit();
        }

        return { typeText, clickElement, check, submit };
    })();

    /* ======================================================================
     * 提示 / 解密彈窗
     * ==================================================================== */

    const LoginPrompt = (() => {
        let pasteGuard = null;

        // 複製後只在「使用者真的貼上同一段內容」時才清除剪貼簿
        // isTrusted 無法被頁面腳本偽造，比對貼上的內容可避免誤清使用者後來複製的其他東西
        function copyToClipboard(text, onPasted) {
            pasteGuard?.abort();
            GM_setClipboard(text, 'text');

            const guard = pasteGuard = new AbortController();
            window.addEventListener('paste', event => {
                if (!event.isTrusted || event.clipboardData?.getData('text') !== text) return;

                guard.abort();
                setTimeout(() => GM_setClipboard('', 'text'), 200);
                onPasted?.();
            }, { capture: true, signal: guard.signal });

            setTimeout(() => guard.abort(), 5 * 60 * 1000);
        }

        function showCredentials({ account, password, onFillClick, anchor }) {
            const { host, body, position } = createUI.popup({ title: '🔔 登入資訊提示', width: 280, anchor });

            let pasted = new Set();
            const copy = (kind, text) => copyToClipboard(text, () => {
                pasted.add(kind);

                // 並不會準確判斷貼上的位置是否至確, 貼上兩次後自動關閉提示窗口
                if (pasted.size === 2) {
                    pasted = null;
                    host.remove();
                }
            });

            const accountRow = Lib.createElement('div', { class: `${Namespace}-row` });
            accountRow.append(
                Lib.createElement('span', { text: `帳號：${account}` }),
                createUI.button('複製', { onClick: () => copy('account', account) })
            );

            const passwordRow = Lib.createElement('div', { class: `${Namespace}-row` });
            passwordRow.append(
                Lib.createElement('span', { class: `${Namespace}-mask-value`, text: '密碼：●●●●●●●●' }),
                createUI.button('複製', { onClick: () => copy('password', password) })
            );

            const buttonRow = Lib.createElement('div', { class: `${Namespace}-btn-row` });
            buttonRow.appendChild(createUI.button('✍️ 自動填寫', {
                variant: 'primary',
                onClick: async () => {
                    try {
                        await onFillClick();
                        host.remove();
                    } catch (error) {
                        console.error('[Password Manager] 自動填寫失敗:', error);
                    }
                }
            }));

            body.append(accountRow, passwordRow, buttonRow);
            position();
        }

        function showDecrypt(entry, onDecrypted, errorText = '') {
            const { host, body } = createUI.popup({ title: '🔐 需要金鑰解密', width: 300 });

            const errorHint = Lib.createElement('div', {
                class: `${Namespace}-hint`,
                style: `color: var(--${Namespace}-danger);${errorText ? '' : ' display: none;'}`,
                text: errorText
            });
            const keyField = createUI.textInput({ label: '請輸入解密金鑰', type: 'password' });
            let busy = false;
            const submit = async () => {
                if (busy) return;
                busy = true;
                try {
                    const credentials = await Account.unlock(entry, keyField._input.value);
                    keyField._input.value = '';
                    host.remove();
                    await onDecrypted(credentials);
                } catch (error) {
                    errorHint.textContent = '金鑰錯誤或已失效，請重新輸入';
                    errorHint.style.display = '';
                } finally {
                    busy = false;
                }
            };

            keyField._input.on('keydown', event => {
                if (event.key !== 'Enter' || event.isComposing) return;
                event.preventDefault();
                submit();
            });

            const buttonRow = Lib.createElement('div', { class: `${Namespace}-btn-row` });
            buttonRow.appendChild(createUI.button('解密', { variant: 'primary', onClick: submit }));
            body.append(errorHint, keyField, buttonRow);
            keyField._input.focus();
        }

        return { showCredentials, showDecrypt };
    })();

    /* ======================================================================
     * Monaco 腳本編輯器（同源 iframe 隔離）
     * ==================================================================== */

    const ScriptEditor = (() => {
        const MonacoCdn = 'https://cdn.jsdelivr.net/npm/monaco-editor@0.58.0/min';
        const MonacoLoadTimeout = 15000;
        const MonacoFrameStyle = [
            'html,body{margin:0;height:100%;overflow:hidden;background:transparent}',
            'body>div{position:absolute;inset:0}'
        ].join('');

        function create(mount, { initialValue = '', dark = false, onChange, onSave } = {}) {
            const textarea = Lib.createElement('textarea', {
                class: `${Namespace}-script-textarea`,
                attr: { spellcheck: 'false' },
                placeholder: '（尚未撰寫腳本）'
            });
            textarea.value = initialValue || '';
            mount.appendChild(textarea);

            let frame = null;
            let frameWindow = null;
            let editor = null;
            let loadTimer = null;

            function destroyFrame() {
                clearTimeout(loadTimer);
                try { editor?.dispose(); } catch (error) { /* ignore */ }
                editor = null;
                frameWindow = null;
                frame?.remove();
                frame = null;
                mount.classList.remove(`${Namespace}-script-editor-ready`);
            }

            function failLoad(message, error) {
                if (editor) return;
                console.warn(message, error || '');
                destroyFrame();
            }

            function attachEditor(monaco, editorHost) {
                editor = monaco.editor.create(editorHost, {
                    value: textarea.value,
                    language: 'javascript',
                    theme: dark ? 'vs-dark' : 'vs',
                    minimap: { enabled: false },
                    automaticLayout: true,
                    fontSize: 16,
                    tabSize: 4,
                    wordWrap: 'on',
                    scrollBeyondLastLine: false,
                    fixedOverflowWidgets: true
                });
                editor.onDidChangeModelContent(() => onChange?.(editor.getValue()));
                editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => onSave?.(editor.getValue()));
                editor.focus();
                clearTimeout(loadTimer);
                mount.classList.add(`${Namespace}-script-editor-ready`);
            }

            function startRequire(editorHost) {
                if (!frameWindow || editor) return;

                try {
                    frameWindow.require.config({ paths: { vs: `${MonacoCdn}/vs` } });
                    frameWindow.require(['vs/editor/editor.main'], () => {
                        if (!frameWindow) return;
                        try {
                            attachEditor(frameWindow.monaco, editorHost);
                        } catch (error) {
                            failLoad('[Password Manager] Monaco 編輯器初始化失敗，沿用純文字編輯器:', error);
                        }
                    }, error => failLoad('[Password Manager] Monaco 載入失敗，沿用純文字編輯器:', error));
                } catch (error) {
                    failLoad('[Password Manager] Monaco 載入失敗，沿用純文字編輯器:', error);
                }
            }

            function initFrame() {
                if (!frame) return;

                const doc = frame.contentDocument;
                frameWindow = frame.contentWindow;
                if (!doc?.body || !frameWindow) {
                    failLoad('[Password Manager] Monaco iframe 初始化失敗，沿用純文字編輯器');
                    return;
                }

                doc.head.appendChild(Lib.createElement('style', { text: MonacoFrameStyle }));

                // Monaco 需要由 iframe 文件建立的節點，這裡把 Lib 建立的節點帶進 iframe realm
                const editorHost = doc.importNode(Lib.createElement('div'), true);
                doc.body.appendChild(editorHost);

                // script 直接 append，保留 Lib 綁定的 load / error 監聽器
                const loaderScript = Lib.createElement('script', {
                    attr: { src: `${MonacoCdn}/vs/loader.js` },
                    on: {
                        load: () => startRequire(editorHost),
                        error: () => failLoad('[Password Manager] Monaco loader 載入失敗，沿用純文字編輯器')
                    }
                });
                doc.head.appendChild(loaderScript);

                loadTimer = setTimeout(
                    () => failLoad('[Password Manager] Monaco 載入逾時，沿用純文字編輯器'),
                    MonacoLoadTimeout
                );
            }

            textarea.on('input', () => onChange?.(textarea.value));
            textarea.on('keydown', event => {
                if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return;
                event.preventDefault();
                onSave?.(textarea.value);
            });

            frame = Lib.createElement('iframe', {
                class: `${Namespace}-script-frame`,
                attr: { title: 'JavaScript 編輯器' }
            });
            mount.appendChild(frame);

            if (frame.contentDocument?.body) initFrame();
            else frame.on('load', initFrame, { once: true });

            textarea.focus();

            return {
                setTheme(isDark) {
                    try { frameWindow?.monaco?.editor.setTheme(isDark ? 'vs-dark' : 'vs'); } catch (error) { /* ignore */ }
                },
                dispose() {
                    textarea.remove();
                    destroyFrame();
                }
            };
        }

        return { create };
    })();

    /* ======================================================================
     * 登入流程
     * ==================================================================== */

    const LoginFlow = (() => {
        let inProgress = false;
        let observer = null;

        async function waitFor(selector, timeout = 10000) {
            const end = Date.now() + timeout;
            while (Date.now() < end) {
                const element = Lib.$q(selector);
                if (element?.getClientRects().length) return element;
                await Lib.sleep(200);
            }
            throw new Error(`等不到元素: ${selector}`);
        }

        // 回傳 false 代表不要自動登入
        async function runCustomScript(code, context) {
            if (!code?.trim()) return true;

            const AsyncFunction = Object.getPrototypeOf(async function () { }).constructor;
            const api = Object.freeze({
                type: HumanInput.typeText,
                click: HumanInput.clickElement,
                check: HumanInput.check,
                sleep: ms => Lib.sleep(ms),
                waitFor
            });

            try {
                const runner = new AsyncFunction(
                    'account', 'password', 'accountField', 'passwordField', 'submitButton', 'api', code
                );
                const result = await runner(
                    context.account,
                    context.password,
                    context.accountField,
                    context.passwordField,
                    context.submitButton,
                    api
                );
                return result !== false;
            } catch (error) {
                console.error('[Password Manager] 自訂腳本執行錯誤:', error);
                createUI.toast('自訂腳本出錯，已停止自動登入', { error: true });
                return false;
            }
        }

        async function fillCredentials(fields, credentials, account, options = {}) {
            const { autoSubmit = true, runScript = true } = options;

            await HumanInput.typeText(fields.accountField, credentials.account);
            await HumanInput.typeText(fields.passwordField, credentials.password);
            await HumanInput.check(fields.rememberBox);

            if (runScript) {
                const proceed = await runCustomScript(account.customLoginScript, {
                    account: credentials.account,
                    password: credentials.password,
                    accountField: fields.accountField,
                    passwordField: fields.passwordField,
                    submitButton: fields.submitButton
                });
                if (!proceed) return;
            }

            if (autoSubmit && account.mode === 'autofill' && account.autoLoginAfterFill) {
                // 腳本可能讓頁面重繪，按鈕失效時重新查找
                const stale = fields.submitButton && !fields.submitButton.isConnected;
                await HumanInput.submit(stale ? LoginFields.find() || fields : fields);
            }
        }

        function resolveFields(fields) {
            if (fields?.accountField?.isConnected && fields?.passwordField?.isConnected) return fields;
            return LoginFields.find() || fields;
        }

        function presentCredentials(account, fields, credentials, options = {}) {
            const liveFields = resolveFields(fields);

            if (account.mode === 'autofill') {
                return fillCredentials(liveFields, credentials, account, options);
            }

            LoginPrompt.showCredentials({
                account: credentials.account,
                password: credentials.password,
                anchor: liveFields?.passwordField || null,
                onFillClick: () => fillCredentials(resolveFields(liveFields), credentials, account)
            });
            return Promise.resolve();
        }

        async function attempt(options = {}) {
            if (inProgress) return;

            const account = Account.get();
            if (!account) return;

            const fields = LoginFields.find();
            if (!fields?.accountField || !fields?.passwordField) return;

            inProgress = true;
            stop();

            try {
                let credentials = null;
                let hint = '';

                if (!account.encryptedMode || account.key) {
                    try {
                        credentials = await Account.unlock(account);
                    } catch (error) {
                        if (!account.encryptedMode) throw error;
                        console.warn('[Password Manager] 保存金鑰失效，改為手動輸入金鑰');
                        hint = '保存金鑰已失效，請重新輸入金鑰';
                    }
                }

                if (credentials) {
                    await presentCredentials(account, fields, credentials, options);
                    return;
                }

                LoginPrompt.showDecrypt(
                    account,
                    decrypted => presentCredentials(account, fields, decrypted, options)
                        .catch(error => console.error('[Password Manager] 使用解密後的帳密登入失敗:', error)),
                    hint
                );
            } catch (error) {
                console.error('[Password Manager] 登入嘗試失敗:', error);
            } finally {
                inProgress = false;
            }
        }

        function start() {
            if (observer) return;

            Lib.observer(document.body, () => attempt(), {
                throttle: 1000,
                attributes: false
            }, ({ ob }) => {
                observer = ob;
            });
        }

        function stop() {
            observer?.disconnect();
            observer = null;
        }

        function restart() {
            if (!Account.get() || inProgress) return;
            start();
            attempt();
        }

        function afterSave() {
            const account = Account.get();
            if (!account || inProgress) return;

            // 保存後不主動提示、不自動送出，也不執行自訂腳本；下次載入頁面再依設定運作
            stop();
            if (account.mode !== 'autofill') return;
            if (account.encryptedMode && (!account.saveKey || !account.key)) return;

            attempt({ autoSubmit: false, runScript: false });
        }

        return { start, stop, restart, afterSave };
    })();

    /* ======================================================================
     * 帳號管理面板
     * ==================================================================== */

    const AccountPanel = (() => {
        let active = false;

        async function open() {
            if (active) return;
            active = true;

            let host = null;
            try {
                const styleConfig = Appearance.load();
                const current = (await Account.read())
                    || { ...Account.template(), url: Account.currentUrl(), _locked: false };

                let accountInput = null;
                let passwordInput = null;
                let keyInput = null;
                let keyWrap = null;
                let editor = null;
                let showEditor = null;
                const closing = new AbortController();

                const frame = createUI.frame({ title: '🔐 帳號管理面板', onClose: close });
                host = frame.host;

                // 關閉即銷毀：移除所有元素並清掉記憶體中的明文與金鑰
                function close() {
                    closing.abort();
                    editor?.dispose();
                    Object.assign(current, { account: '', password: '', key: null });
                    host.remove();
                    active = false;
                }

                const pathOf = url => url.replace(/^[^/]+\/\/[^/]+/, '') || '/';

                async function persistAccount() {
                    const account = accountInput.value.trim();
                    const password = passwordInput.value;
                    if (!account || !password) {
                        createUI.toast('請先輸入帳號與密碼再保存', { error: true });
                        return;
                    }

                    const passphrase = keyInput?.value || '';
                    const stored = Account.getStored();
                    // 範圍改變後，舊金鑰的衍生結果對不上，必須重新輸入
                    const scopeChanged = stored && (stored.scope ?? Lib.$domain) !== current.scope;
                    if (current.encryptedMode && !passphrase && (!current.key || scopeChanged)) {
                        createUI.toast('已啟用自訂加密，請輸入金鑰', { error: true });
                        return;
                    }

                    const savedPath = pathOf(current.url);
                    const path = current.anyPath ? '/' : savedPath !== '/' ? savedPath : location.pathname;

                    try {
                        await Account.write({
                            url: Account.buildUrl(current.scope, path),
                            scope: current.scope,
                            encryptedMode: current.encryptedMode,
                            saveKey: current.encryptedMode && current.saveKey,
                            salt: current.salt,
                            key: current.key,
                            mode: current.mode,
                            autoLoginAfterFill: current.autoLoginAfterFill,
                            customLoginScript: current.customLoginScript
                        }, account, password, passphrase);
                    } catch (error) {
                        console.error('[Password Manager] 保存帳號失敗:', error);
                        createUI.toast(`保存失敗：${error.message}`, { error: true });
                        return;
                    }

                    close();
                    createUI.toast('已保存此帳號設定');
                    LoginFlow.afterSave();
                }

                function saveCustomScript(script) {
                    current.customLoginScript = script;
                    createUI.toast(Account.updateConfig({ customLoginScript: script })
                        ? '已保存腳本'
                        : '尚未保存帳號，腳本會在主頁保存帳號時一併寫入');
                }

                function renderKeySection() {
                    keyWrap.innerHTML = '';
                    keyInput = null;
                    if (!current.encryptedMode) return;

                    const keyField = createUI.textInput({
                        label: '自訂加密金鑰',
                        type: 'password',
                        placeholder: current.key ? '🔑 已保存金鑰（留空沿用，輸入則更換）' : '輸入金鑰以加密 / 解密'
                    });
                    keyInput = keyField._input;
                    keyWrap.appendChild(keyField);

                    if (!current._locked) return;

                    const decryptButton = createUI.button('解密', {
                        onClick: async () => {
                            const decrypted = await Account.read(keyInput.value);
                            if (!decrypted || decrypted._locked) {
                                createUI.toast('金鑰錯誤或已失效，請重新輸入', { error: true });
                                return;
                            }

                            accountInput.value = decrypted.account;
                            passwordInput.value = decrypted.password;
                            current._locked = false;
                            decryptButton.remove();
                            createUI.toast('解密成功，已帶入表單');
                        }
                    });
                    keyWrap.appendChild(decryptButton);
                }

                /* ---------------- 主頁 ---------------- */
                function renderHome(container) {
                    container.appendChild(Lib.createElement('div', {
                        class: `${Namespace}-hint`,
                        text: `目前網域：${Lib.$domain}${location.pathname}`
                    }));

                    current.scope ??= Lib.$domain;
                    current.anyPath ??= pathOf(current.url) === '/';

                    const scopes = Account.scopeOptions();
                    if (scopes.length > 1) {
                        container.appendChild(createUI.field({
                            label: '網域格式',
                            control: createUI.radioGroup({
                                name: `${Namespace}-scope`,
                                options: scopes.map(scope => [scope, scope]),
                                value: current.scope,
                                onChange: value => current.scope = value
                            })
                        }));
                    }
                    container.appendChild(createUI.row({
                        label: '全站適用',
                        desc: '忽略子路徑',
                        control: createUI.switch({
                            checked: current.anyPath,
                            onChange: value => current.anyPath = value
                        })
                    }));

                    const accountField = createUI.textInput({
                        label: '帳號',
                        value: current.account,
                        placeholder: current._locked ? '🔒 已加密' : ''
                    });
                    accountInput = accountField._input;

                    const passwordField = createUI.textInput({
                        label: '密碼',
                        type: 'password',
                        value: current.password,
                        placeholder: current._locked ? '🔒 已加密' : '',
                        iconBtn: {
                            text: '👁',
                            title: '顯示 / 隱藏密碼',
                            onClick: (button, input) => {
                                input.type = input.type === 'password' ? 'text' : 'password';
                            }
                        }
                    });
                    passwordInput = passwordField._input;

                    keyWrap = Lib.createElement('div');

                    container.append(accountField, passwordField);
                    if (current._locked) {
                        container.appendChild(Lib.createElement('div', {
                            class: `${Namespace}-hint`,
                            text: current.encryptedMode
                                ? '此帳號已加密，請輸入金鑰後按「解密」；或直接輸入新的帳號密碼重新保存。'
                                : '無法解密此帳號資料，請直接輸入新的帳號密碼重新保存。'
                        }));
                    }
                    container.appendChild(keyWrap);
                    renderKeySection();

                    const buttonRow = Lib.createElement('div', { class: `${Namespace}-btn-row` });
                    buttonRow.appendChild(createUI.button('💾 保存', { variant: 'primary', onClick: persistAccount }));
                    if (Account.getStored()) {
                        let armed = false;
                        const deleteButton = createUI.button('刪除', {
                            variant: 'danger',
                            onClick: () => {
                                if (!armed) {
                                    armed = true;
                                    deleteButton.textContent = '再按一次確認刪除';
                                    setTimeout(() => {
                                        armed = false;
                                        deleteButton.textContent = '刪除';
                                    }, 3000);
                                    return;
                                }

                                Account.remove();
                                LoginFlow.stop();
                                close();
                                createUI.toast('已刪除');
                            }
                        });
                        buttonRow.appendChild(deleteButton);
                    }
                    container.appendChild(buttonRow);
                }

                /* ---------------- 功能設置 ---------------- */
                function renderSettings(container) {
                    container.appendChild(Lib.createElement('div', {
                        class: `${Namespace}-hint`,
                        text: Account.getStored()
                            ? '設定修改後會立即套用'
                            : '尚未保存帳號，以下設定會在保存帳號時一併寫入'
                    }));

                    const applyBehaviorSettings = () => Account.updateConfig({
                        mode: current.mode,
                        autoLoginAfterFill: current.autoLoginAfterFill
                    });

                    const modeGroup = createUI.radioGroup({
                        name: `${Namespace}-mode`,
                        options: [['autofill', '自動填入'], ['autoprompt', '自動提示']],
                        value: current.mode,
                        onChange: value => {
                            current.mode = value;
                            refreshAutoLoginState();
                            applyBehaviorSettings();
                        }
                    });
                    container.appendChild(createUI.field({
                        label: '偵測到登入欄位時的行為（二選一）',
                        control: modeGroup
                    }));

                    const autoLoginSwitch = createUI.switch({
                        checked: current.autoLoginAfterFill,
                        onChange: value => {
                            current.autoLoginAfterFill = value;
                            applyBehaviorSettings();
                        }
                    });
                    const autoLoginRow = createUI.row({
                        label: '填入後自動點擊登入',
                        desc: '僅在「自動填入」模式下生效',
                        control: autoLoginSwitch
                    });
                    container.appendChild(autoLoginRow);

                    const saveKeySwitch = createUI.switch({
                        checked: current.saveKey,
                        onChange: value => current.saveKey = value
                    });
                    const saveKeyRow = createUI.row({
                        label: '保存金鑰於此網站',
                        desc: '保存後可自動解密並自動填入 / 登入；不保存則每次需手動輸入金鑰',
                        control: saveKeySwitch
                    });

                    function refreshAutoLoginState() {
                        const disabled = current.mode !== 'autofill';
                        autoLoginSwitch._input.disabled = disabled;
                        autoLoginRow.style.opacity = disabled ? '.5' : '1';
                    }

                    function refreshSaveKeyRow() {
                        saveKeyRow.style.display = current.encryptedMode ? 'flex' : 'none';
                    }

                    const encryptionSwitch = createUI.switch({
                        checked: current.encryptedMode,
                        onChange: value => {
                            current.encryptedMode = value;
                            if (!value) {
                                current.saveKey = false;
                                saveKeySwitch._input.checked = false;
                            }
                            refreshSaveKeyRow();
                            renderKeySection();
                        }
                    });

                    container.appendChild(Lib.createElement('hr', {
                        style: `border-color: var(--${Namespace}-border); opacity: .4; margin: 14px 0;`
                    }));
                    container.appendChild(Lib.createElement('div', {
                        class: `${Namespace}-hint`,
                        text: '加密與金鑰設定需按主頁「保存」才會套用'
                    }));
                    container.appendChild(createUI.row({
                        label: '啟用自訂加密金鑰',
                        desc: '未保存金鑰時，每次載入都會先詢問金鑰',
                        control: encryptionSwitch
                    }));
                    container.appendChild(saveKeyRow);

                    refreshAutoLoginState();
                    refreshSaveKeyRow();
                }

                /* ---------------- 自訂腳本 ---------------- */
                function renderAdvanced(container) {
                    container.appendChild(Lib.createElement('pre', {
                        class: `${Namespace}-hint`,
                        text: '腳本會在自動填入之後，自動點擊登入之前執行，用來進行中途的其他操作，運行完成後才會執行登入\n內容以 async function 執行，可用 api.[type|click|check|sleep|waitFor] 主動 return false 可取消自動登入'
                    }));

                    const editorMount = Lib.createElement('div', { class: `${Namespace}-script-editor` });
                    container.appendChild(editorMount);

                    const buttonRow = Lib.createElement('div', { class: `${Namespace}-btn-row` });
                    buttonRow.appendChild(createUI.button('💾 保存腳本', {
                        variant: 'primary',
                        onClick: () => saveCustomScript(current.customLoginScript)
                    }));
                    container.appendChild(buttonRow);

                    showEditor = () => {
                        editor ??= ScriptEditor.create(editorMount, {
                            initialValue: current.customLoginScript,
                            dark: styleConfig.theme.mode === 'dark',
                            onChange: value => current.customLoginScript = value,
                            onSave: value => saveCustomScript(value)
                        });
                    };
                }

                /* ---------------- 菜單設置 ---------------- */
                function renderMenu(container) {
                    container.innerHTML = '';

                    const themeGroup = createUI.radioGroup({
                        name: `${Namespace}-theme-mode`,
                        options: [['default', '預設主題'], ['custom', '自訂主題']],
                        value: styleConfig.theme.mode === 'custom' ? 'custom' : 'default',
                        onChange: value => {
                            styleConfig.theme.mode = value === 'custom' ? 'custom' : 'light';
                            Appearance.saveTheme(styleConfig.theme);
                            Appearance.apply(host, styleConfig.theme);
                            editor?.setTheme(false);
                            renderMenu(container);
                        }
                    });
                    container.appendChild(createUI.field({ label: '主題模式', control: themeGroup }));

                    if (styleConfig.theme.mode !== 'custom') {
                        const darkSwitch = createUI.switch({
                            checked: styleConfig.theme.mode === 'dark',
                            onChange: value => {
                                styleConfig.theme.mode = value ? 'dark' : 'light';
                                Appearance.saveTheme(styleConfig.theme);
                                Appearance.apply(host, styleConfig.theme);
                                editor?.setTheme(value);
                            }
                        });
                        container.appendChild(createUI.row({ label: '暗黑模式', control: darkSwitch }));
                        return;
                    }

                    [
                        ['bg', '背景色', '#ffffff'],
                        ['bg-2', '次要背景', '#f4f5f7'],
                        ['fg', '文字色', '#1f2328'],
                        ['accent', '強調色', '#3b82f6'],
                        ['border', '邊框色', '#e2e4e8']
                    ].forEach(([key, label, fallback]) => {
                        const input = Lib.createElement('input', {
                            type: 'color',
                            value: styleConfig.theme.vars[key] || fallback,
                            style: 'width: 44px; height: 30px; border: none; background: none; cursor: pointer;',
                            on: {
                                input: event => {
                                    styleConfig.theme.vars[key] = event.currentTarget.value;
                                    Appearance.saveTheme(styleConfig.theme);
                                    Appearance.apply(host, styleConfig.theme);
                                }
                            }
                        });
                        container.appendChild(createUI.row({ label, control: input }));
                    });
                }

                const tabs = createUI.tabs([
                    { label: '主頁', render: renderHome },
                    { label: '功能設置', render: renderSettings },
                    { label: '自訂腳本', className: `${Namespace}-script-tab`, render: renderAdvanced, onShow: () => showEditor?.() },
                    { label: '菜單設置', render: renderMenu }
                ]);

                const resizeHandle = Lib.createElement('div', {
                    class: `${Namespace}-resize-handle`,
                    html: '<svg viewBox="0 0 16 16"><path d="M16 16H10L16 10Z" fill="currentColor"/><path d="M16 8L8 16" stroke="currentColor" stroke-width="1.2"/></svg>'
                });

                const panelElement = Lib.createElement('div', { class: `${Namespace}-panel` });
                panelElement.append(frame.handle, tabs, resizeHandle);

                const { x, y, w, h } = styleConfig.panel;
                panelElement.style.setProperty(`--${Namespace}-panel-w`, `${w}px`);
                if (h) panelElement.style.height = `${h}px`;
                if (x !== null) {
                    panelElement.style.left = `${Math.min(Math.max(x, 0), window.innerWidth - 60)}px`;
                    panelElement.style.transform = 'none';
                }
                if (y !== null) {
                    panelElement.style.top = `${Math.min(Math.max(y, 0), window.innerHeight - 40)}px`;
                }

                frame.shadow.appendChild(panelElement);

                // 讓面板底部維持在視窗內
                const fit = () => {
                    panelElement.style.maxHeight = `${window.innerHeight - 16}px`;
                    const rect = panelElement.getBoundingClientRect();
                    const top = Math.max(8, Math.min(rect.top, window.innerHeight - rect.height - 8));
                    if (top !== rect.top) panelElement.style.top = `${top}px`;
                    panelElement.style.maxHeight = `${window.innerHeight - top - 8}px`;
                };
                fit();
                window.addEventListener('resize', fit, { signal: closing.signal });

                createUI.makeDraggable(panelElement, frame.handle, ({ left, top }) => {
                    Object.assign(styleConfig.panel, { x: left, y: top });
                    Appearance.savePanel(styleConfig.panel);
                    fit();
                });

                let resizeStart = null;
                resizeHandle.on('pointerdown', event => {
                    event.stopPropagation();
                    const rect = panelElement.getBoundingClientRect();
                    resizeStart = { x: event.clientX - rect.width, y: event.clientY - rect.height };
                    resizeHandle.setPointerCapture(event.pointerId);
                });
                resizeHandle.on('pointermove', event => {
                    if (!resizeStart) return;
                    panelElement.style.setProperty(`--${Namespace}-panel-w`, `${Math.max(360, event.clientX - resizeStart.x)}px`);
                    panelElement.style.height = `${Math.max(300, event.clientY - resizeStart.y)}px`;
                });
                ['pointerup', 'pointercancel'].forEach(type => {
                    resizeHandle.on(type, () => {
                        if (!resizeStart) return;
                        resizeStart = null;
                        Object.assign(styleConfig.panel, { w: panelElement.offsetWidth, h: panelElement.offsetHeight });
                        Appearance.savePanel(styleConfig.panel);
                    });
                });
            } catch (error) {
                console.error('[Password Manager] 建立帳號管理面板失敗:', error);
                host?.remove();
                active = false;
            }
        }

        return { open };
    })();

    /* ======================================================================
     * 啟動
     * ==================================================================== */

    async function bootstrap() {
        await Store.init(Account.scopeOptions());

        Lib.regMenu({
            '🔐 開啟帳號管理面板': () => AccountPanel.open()
        }, { name: 'AutoLogin' });

        LoginFlow.restart();
    }

    bootstrap().catch(error => console.error('[Password Manager] 啟動失敗:', error));

})();