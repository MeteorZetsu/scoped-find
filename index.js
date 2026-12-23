(function () {
    'use strict';

    const EXTENSION_ID = 'scoped-find';
    const WHOLE_WORD_STORAGE_KEY = 'scoped_find_whole_word';
    const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

    const ADVANCED_FIELD_SELECTORS = [
        '#system_prompt_textarea',             // Main Prompt
        '#post_history_instructions_textarea', // Post-History Instructions
        '#personality_textarea',               // Personality summary
        '#scenario_pole',                      // Scenario
        '#depth_prompt_prompt',                // Character's Note
        '#mes_example_textarea',               // Examples of dialogue
    ];

    function loadWholeWordSetting() {
        try {
            return localStorage.getItem(WHOLE_WORD_STORAGE_KEY) === '1';
        } catch {
            return false;
        }
    }

    function saveWholeWordSetting(enabled) {
        try {
            localStorage.setItem(WHOLE_WORD_STORAGE_KEY, enabled ? '1' : '0');
        } catch {
            // ignore storage errors
        }
    }

    const state = {
        isOpen: false,
        scope: null,        // 'chat' | 'character' | 'advanced' | 'greetings'
        scopeRoot: null,    // <dialog> element for greetings, otherwise null
        query: '',
        wholeWord: loadWholeWordSetting(),
        matches: [],        // Array of match descriptors
        currentIndex: -1,
        hostEl: null,       // document.body or open <dialog>
        mirrorEntries: [],  // [{ textarea, clipEl, viewportEl, contentEl, markEls }]
        debounceTimer: null,
        rafId: null,
        syncTimeout: null,
        listenersAttached: false,
    };

    let barEl = null;
    let inputEl = null;
    let counterEl = null;
    let wholeWordBtnEl = null;
    let mirrorLayerEl = null;
    let observer = null;

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------
    function bindTapButton(btn, handler) {
        let touchStartX = 0;
        let touchStartY = 0;
        let handledByTouch = false;

        // PC mouse: keep focus inside #sf-input
        btn.addEventListener('mousedown', (e) => {
            e.preventDefault();
        });

        // Android touch: DO NOT call preventDefault on touchstart
        btn.addEventListener('touchstart', (e) => {
            if (e.touches.length === 1) {
                touchStartX = e.touches[0].clientX;
                touchStartY = e.touches[0].clientY;
            }
        }, { passive: true });

        btn.addEventListener('touchend', (e) => {
            if (e.changedTouches.length !== 1) return;
            const dx = Math.abs(e.changedTouches[0].clientX - touchStartX);
            const dy = Math.abs(e.changedTouches[0].clientY - touchStartY);
            if (dx < 15 && dy < 15) {
                // Cancel delayed synthetic click & prevent keyboard blur
                e.preventDefault();
                handledByTouch = true;
                handler();
                setTimeout(() => { handledByTouch = false; }, 450);
            }
        }, { passive: false });

        // PC mouse / keyboard fallback
        btn.addEventListener('click', () => {
            if (handledByTouch) return;
            handler();
        });
    }

    function updateWholeWordUI() {
        if (!wholeWordBtnEl) return;
        const icon = wholeWordBtnEl.querySelector('i');
        wholeWordBtnEl.classList.toggle('sf-active-opt', state.wholeWord);
        wholeWordBtnEl.setAttribute('aria-pressed', state.wholeWord ? 'true' : 'false');
        if (icon) {
            icon.className = state.wholeWord
                ? 'fa-solid fa-square-check'
                : 'fa-regular fa-square';
        }
    }

    function toggleWholeWord() {
        state.wholeWord = !state.wholeWord;
        saveWholeWordSetting(state.wholeWord);
        updateWholeWordUI();

        clearTimeout(state.debounceTimer);
        if (inputEl && inputEl.value) {
            runSearch(inputEl.value, true);
        }
    }

    // -------------------------------------------------------------------------
    // UI Creation
    // -------------------------------------------------------------------------
    function ensureUI() {
        if (!barEl) {
            barEl = document.createElement('div');
            barEl.id = 'sf-bar';
            barEl.className = 'sf-hidden';
            barEl.setAttribute('role', 'search');
            barEl.innerHTML = `
                <div id="sf-input-wrap">
                    <input
                        id="sf-input"
                        type="search"
                        autocomplete="off"
                        autocapitalize="off"
                        autocorrect="off"
                        spellcheck="false"
                        enterkeyhint="search"
                        placeholder="Find..."
                    />
                    <span id="sf-counter"></span>
                </div>
                <button
                    type="button"
                    id="sf-whole-word"
                    class="sf-btn sf-btn-ww"
                    aria-label="Match whole word"
                    aria-pressed="false"
                    title="Whole word"
                >
                    <i class="fa-regular fa-square"></i><span>W</span>
                </button>
                <button type="button" id="sf-prev" class="sf-btn" aria-label="Previous match" title="Previous">
                    <i class="fa-solid fa-arrow-up"></i>
                </button>
                <button type="button" id="sf-next" class="sf-btn" aria-label="Next match" title="Next">
                    <i class="fa-solid fa-arrow-down"></i>
                </button>
                <button type="button" id="sf-ok" class="sf-btn sf-btn-ok" aria-label="Close search">OK</button>
            `;

            // Prevent taps inside the search bar from bubbling up to SillyTavern's
            // "click outside to close Character Management / panels" listeners
            for (const evt of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend']) {
                barEl.addEventListener(evt, (e) => {
                    e.stopPropagation();
                }, { passive: true });
            }

            inputEl = barEl.querySelector('#sf-input');
            counterEl = barEl.querySelector('#sf-counter');
            wholeWordBtnEl = barEl.querySelector('#sf-whole-word');

            const prevBtn = barEl.querySelector('#sf-prev');
            const nextBtn = barEl.querySelector('#sf-next');
            const okBtn = barEl.querySelector('#sf-ok');

            updateWholeWordUI();

            bindTapButton(wholeWordBtnEl, () => toggleWholeWord());
            bindTapButton(prevBtn, () => stepMatch(-1));
            bindTapButton(nextBtn, () => stepMatch(1));

            okBtn.addEventListener('click', () => closeSearch());

            inputEl.addEventListener('input', () => {
                clearTimeout(state.debounceTimer);
                state.debounceTimer = setTimeout(() => {
                    runSearch(inputEl.value, false);
                }, 120);
            });

            inputEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(state.debounceTimer);
                    if (inputEl.value !== state.query) {
                        runSearch(inputEl.value, true);
                    } else {
                        stepMatch(e.shiftKey ? -1 : 1);
                    }
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    closeSearch();
                }
            });
        }

        if (!mirrorLayerEl) {
            mirrorLayerEl = document.createElement('div');
            mirrorLayerEl.id = 'sf-mirror-layer';
            mirrorLayerEl.className = 'sf-hidden';
        }
    }

    function mountUI(host) {
        ensureUI();
        const targetHost = host || document.body;
        if (state.hostEl !== targetHost || barEl.parentElement !== targetHost) {
            targetHost.appendChild(mirrorLayerEl);
            targetHost.appendChild(barEl);
            state.hostEl = targetHost;
        }
    }

    // -------------------------------------------------------------------------
    // Trigger Buttons Injection
    // -------------------------------------------------------------------------
    function injectChatMenuButton() {
        const menu = document.getElementById('extensionsMenu');
        if (!menu || document.getElementById('sf_menu_item')) return;

        const item = document.createElement('div');
        item.id = 'sf_menu_item';
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.setAttribute('tabindex', '0');
        item.setAttribute('title', 'Search chat messages');
        item.innerHTML = `
            <div class="fa-solid fa-magnifying-glass extensionsMenuExtensionButton"></div>
            <span>Search</span>
        `;

        item.addEventListener('click', (e) => {
            e.stopPropagation();
            menu.style.display = 'none';
            openSearch('chat');
        });

        menu.appendChild(item);
    }

    function injectCharacterButton() {
        if (document.getElementById('sf_char_btn')) return;

        const favBtn = document.getElementById('favorite_button');
        const row = favBtn?.parentElement;
        if (!row) return;

        const btn = document.createElement('div');
        btn.id = 'sf_char_btn';
        btn.className = 'menu_button fa-solid fa-magnifying-glass interactable';
        btn.setAttribute('tabindex', '0');
        btn.setAttribute('title', 'Search Description & First Message');

        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            openSearch('character');
        });

        row.appendChild(btn);
    }

    function injectAdvancedButton() {
        if (document.getElementById('sf_adv_btn')) return;

        const popup = document.getElementById('character_popup');
        const closeBtn = document.getElementById('character_cross');
        if (!popup || !closeBtn) return;

        const btn = document.createElement('div');
        btn.id = 'sf_adv_btn';
        btn.className = 'fa-solid fa-magnifying-glass interactable';
        btn.setAttribute('tabindex', '0');
        btn.setAttribute('title', 'Search Advanced Definitions');

        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            openSearch('advanced');
        });

        popup.insertBefore(btn, closeBtn);

        closeBtn.addEventListener('click', () => {
            if (state.isOpen && state.scope === 'advanced') {
                closeSearch();
            }
        });
    }

    function alignAdvancedButton() {
        const btn = document.getElementById('sf_adv_btn');
        const closeBtn = document.getElementById('character_cross');
        if (!btn || !closeBtn) return;

        const closeStyle = window.getComputedStyle(closeBtn);
        const closeRight = parseFloat(closeStyle.right) || 5;
        const closeTop = parseFloat(closeStyle.top) || 5;
        const closeWidth = closeBtn.offsetWidth || 24;
        const closeHeight = closeBtn.offsetHeight || 24;

        btn.style.right = `${closeRight + closeWidth + 10}px`;
        btn.style.top = `${closeTop + Math.round((closeHeight - 28) / 2)}px`;
    }

    function injectAlternateGreetingsButtons() {
        const containers = document.querySelectorAll('.alternate_grettings');
        for (const container of containers) {
            if (container.closest('template, .template_element, #alternate_greetings_template')) {
                continue;
            }

            const header = container.querySelector('.title_restorable');
            const addBtn = container.querySelector('.add_alternate_greeting');
            if (!header || !addBtn) continue;

            if (!header.querySelector('.sf-greetings-btn')) {
                const searchBtn = document.createElement('div');
                searchBtn.className = 'menu_button menu_button_icon sf-greetings-btn interactable';
                searchBtn.setAttribute('tabindex', '0');
                searchBtn.setAttribute('title', 'Search Alternate Greetings');
                searchBtn.innerHTML = `<i class="fa-solid fa-magnifying-glass"></i><span>Search</span>`;

                const actionsWrap = document.createElement('div');
                actionsWrap.className = 'sf-greetings-actions';
                addBtn.parentElement.insertBefore(actionsWrap, addBtn);
                actionsWrap.appendChild(searchBtn);
                actionsWrap.appendChild(addBtn);
            }

            const dialog = container.closest('dialog');
            if (dialog && !dialog.dataset.sfCloseBound) {
                dialog.dataset.sfCloseBound = '1';
                dialog.addEventListener('close', () => {
                    if (state.isOpen && state.scope === 'greetings' && state.scopeRoot === dialog) {
                        closeSearch();
                    }
                });
            }
        }
    }

    function bindDelegatedGreetingsClick() {
        document.addEventListener('click', (e) => {
            const target = e.target instanceof Element ? e.target : null;
            const btn = target?.closest('.sf-greetings-btn');
            if (!btn) return;
            e.stopPropagation();

            const container = btn.closest('.alternate_grettings');
            if (!container) return;

            const dialog = container.closest('dialog');
            openSearch('greetings', dialog || container);
        });
    }

    function ensureAllButtons() {
        injectChatMenuButton();
        injectCharacterButton();
        injectAdvancedButton();
        injectAlternateGreetingsButtons();
    }

    // -------------------------------------------------------------------------
    // Open / Close Search Bar
    // -------------------------------------------------------------------------
    function getScopePlaceholder(scope) {
        switch (scope) {
            case 'chat': return 'Find in chat...';
            case 'character': return 'Find in Description / First Message...';
            case 'advanced': return 'Find in Advanced Definitions...';
            case 'greetings': return 'Find in Alternate Greetings...';
            default: return 'Find...';
        }
    }

    function openSearch(scope, scopeRoot = null) {
        if (state.isOpen) {
            clearHighlights();
        }

        state.isOpen = true;
        state.scope = scope;
        state.scopeRoot = scopeRoot;
        state.query = '';
        state.matches = [];
        state.currentIndex = -1;

        const host = (scope === 'greetings' && scopeRoot instanceof HTMLDialogElement && scopeRoot.open)
            ? scopeRoot
            : document.body;

        mountUI(host);
        updateWholeWordUI();
        barEl.classList.remove('sf-hidden');
        mirrorLayerEl.classList.remove('sf-hidden');

        inputEl.value = '';
        inputEl.placeholder = getScopePlaceholder(scope);
        updateCounter();
        updateViewportPosition();
        attachGlobalListeners();

        requestAnimationFrame(() => {
            if (state.isOpen) {
                inputEl.focus({ preventScroll: true });
                updateViewportPosition();
            }
        });
    }

    function closeSearch() {
        clearTimeout(state.debounceTimer);
        clearTimeout(state.syncTimeout);
        if (state.rafId) {
            cancelAnimationFrame(state.rafId);
            state.rafId = null;
        }

        clearHighlights();
        detachGlobalListeners();

        state.isOpen = false;
        state.scope = null;
        state.scopeRoot = null;
        state.query = '';
        state.matches = [];
        state.currentIndex = -1;

        if (inputEl) {
            inputEl.blur();
            inputEl.value = '';
        }
        if (barEl) {
            barEl.classList.add('sf-hidden');
        }
        if (mirrorLayerEl) {
            mirrorLayerEl.classList.add('sf-hidden');
        }
        updateCounter();
    }

    // -------------------------------------------------------------------------
    // Viewport / Scroll Listeners (only active while search bar is open)
    // -------------------------------------------------------------------------
    function updateViewportPosition() {
        if (!state.isOpen || !barEl) return;
        const vv = window.visualViewport;
        const topOffset = vv ? Math.max(0, vv.offsetTop) : 0;
        barEl.style.top = `${topOffset}px`;
    }

    function scheduleSyncMirrors() {
        if (!state.isOpen || state.mirrorEntries.length === 0) return;
        if (state.rafId) return;
        state.rafId = requestAnimationFrame(() => {
            state.rafId = null;
            syncAllMirrors();
        });
    }

    function onGlobalScroll() {
        scheduleSyncMirrors();
    }

    function onGlobalResize() {
        updateViewportPosition();
        scheduleSyncMirrors();
    }

    function onScopedTextareaInput(e) {
        if (!state.isOpen || !state.query) return;
        const ta = e.target;
        if (!(ta instanceof HTMLTextAreaElement)) return;
        const tracked = getTargetTextareas();
        if (tracked.includes(ta)) {
            clearTimeout(state.debounceTimer);
            state.debounceTimer = setTimeout(() => {
                runSearch(state.query, false, true);
            }, 200);
        }
    }

    function attachGlobalListeners() {
        if (state.listenersAttached) return;
        state.listenersAttached = true;
        window.addEventListener('scroll', onGlobalScroll, { capture: true, passive: true });
        window.addEventListener('resize', onGlobalResize, { passive: true });
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', onGlobalResize, { passive: true });
            window.visualViewport.addEventListener('scroll', onGlobalResize, { passive: true });
        }
        document.addEventListener('input', onScopedTextareaInput, true);
    }

    function detachGlobalListeners() {
        if (!state.listenersAttached) return;
        state.listenersAttached = false;
        window.removeEventListener('scroll', onGlobalScroll, { capture: true });
        window.removeEventListener('resize', onGlobalResize);
        if (window.visualViewport) {
            window.visualViewport.removeEventListener('resize', onGlobalResize);
            window.visualViewport.removeEventListener('scroll', onGlobalResize);
        }
        document.removeEventListener('input', onScopedTextareaInput, true);
    }

    // -------------------------------------------------------------------------
    // Target Resolution & Matching
    // -------------------------------------------------------------------------
    function getTargetTextareas() {
        if (state.scope === 'character') {
            return ['#description_textarea', '#firstmessage_textarea']
                .map((sel) => document.querySelector(sel))
                .filter((el) => el instanceof HTMLTextAreaElement);
        }

        if (state.scope === 'advanced') {
            const popup = document.getElementById('character_popup');
            if (!popup) return [];
            return ADVANCED_FIELD_SELECTORS
                .map((sel) => popup.querySelector(sel))
                .filter((el) => el instanceof HTMLTextAreaElement);
        }

        if (state.scope === 'greetings') {
            const root = state.scopeRoot || document.querySelector('dialog.popup[open] .alternate_grettings');
            if (!root) return [];
            return Array.from(root.querySelectorAll('.alternate_greetings_list textarea, textarea'))
                .filter((el, idx, arr) =>
                    el instanceof HTMLTextAreaElement &&
                    arr.indexOf(el) === idx &&
                    !el.closest('#sf-bar') &&
                    !el.closest('.template_element, #alternate_greetings_template')
                );
        }

        return [];
    }

    function isWordChar(ch) {
        return ch ? WORD_CHAR_RE.test(ch) : false;
    }

    function findAllIndices(haystackLower, needleLower, wholeWord) {
        const indices = [];
        if (!needleLower) return indices;

        const needleLen = needleLower.length;
        const checkStart = wholeWord && isWordChar(needleLower[0]);
        const checkEnd = wholeWord && isWordChar(needleLower[needleLen - 1]);

        let pos = 0;
        while ((pos = haystackLower.indexOf(needleLower, pos)) !== -1) {
            const startOk = !checkStart || !isWordChar(haystackLower[pos - 1]);
            const endOk = !checkEnd || !isWordChar(haystackLower[pos + needleLen]);

            if (startOk && endOk) {
                indices.push(pos);
                pos += needleLen;
            } else {
                pos += 1;
            }
        }
        return indices;
    }

    function isElementVisible(el) {
        if (!el || !el.isConnected) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 || rect.height > 0;
    }

    // -------------------------------------------------------------------------
    // Clear Highlights
    // -------------------------------------------------------------------------
    function clearChatHighlights() {
        const marks = document.querySelectorAll('mark.sf-mark');
        const parentsToNormalize = new Set();
        for (const mark of marks) {
            const parent = mark.parentNode;
            if (!parent) continue;
            parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
            parentsToNormalize.add(parent);
        }
        for (const parent of parentsToNormalize) {
            parent.normalize();
        }
    }

    function clearTextareaMirrors() {
        state.mirrorEntries = [];
        if (mirrorLayerEl) {
            mirrorLayerEl.innerHTML = '';
        }
    }

    function clearHighlights() {
        clearChatHighlights();
        clearTextareaMirrors();
    }

    // -------------------------------------------------------------------------
    // Search Execution
    // -------------------------------------------------------------------------
    function runSearch(rawQuery, shouldJump = false, preserveIndex = false) {
        const prevIndex = state.currentIndex;
        clearHighlights();

        state.query = rawQuery;
        state.matches = [];
        state.currentIndex = -1;

        const needleLower = rawQuery.toLowerCase();
        if (!needleLower) {
            updateCounter();
            return;
        }

        if (state.scope === 'chat') {
            searchChat(needleLower);
        } else {
            searchTextareas(needleLower);
        }

        if (state.matches.length > 0) {
            if (preserveIndex && prevIndex >= 0) {
                state.currentIndex = Math.min(prevIndex, state.matches.length - 1);
            } else {
                state.currentIndex = 0;
            }
            applyActiveMatch(!preserveIndex || shouldJump);
        }

        updateCounter();
    }

    function searchChat(needleLower) {
        const chatRoot = document.getElementById('chat');
        if (!chatRoot) return;

        const messageBlocks = chatRoot.querySelectorAll('.mes_text');
        const needleLen = needleLower.length;

        for (const block of messageBlocks) {
            if (!isElementVisible(block)) continue;

            const textNodes = [];
            const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
                acceptNode(node) {
                    if (!node.nodeValue || node.nodeValue.length === 0) {
                        return NodeFilter.FILTER_REJECT;
                    }
                    const parent = node.parentElement;
                    if (!parent) return NodeFilter.FILTER_REJECT;
                    const tag = parent.tagName;
                    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA' || tag === 'NOSCRIPT') {
                        return NodeFilter.FILTER_REJECT;
                    }
                    if (parent.closest('mark.sf-mark')) {
                        return NodeFilter.FILTER_REJECT;
                    }
                    const style = window.getComputedStyle(parent);
                    if (style.display === 'none' || style.visibility === 'hidden') {
                        return NodeFilter.FILTER_REJECT;
                    }
                    return NodeFilter.FILTER_ACCEPT;
                },
            });

            let currentNode;
            while ((currentNode = walker.nextNode())) {
                textNodes.push(currentNode);
            }

            for (const textNode of textNodes) {
                const text = textNode.nodeValue;
                const indices = findAllIndices(text.toLowerCase(), needleLower, state.wholeWord);
                if (indices.length === 0) continue;

                const frag = document.createDocumentFragment();
                let lastPos = 0;

                for (const idx of indices) {
                    if (idx > lastPos) {
                        frag.appendChild(document.createTextNode(text.slice(lastPos, idx)));
                    }
                    const mark = document.createElement('mark');
                    mark.className = 'sf-mark';
                    mark.textContent = text.slice(idx, idx + needleLen);
                    frag.appendChild(mark);
                    state.matches.push({ type: 'chat', el: mark });
                    lastPos = idx + needleLen;
                }

                if (lastPos < text.length) {
                    frag.appendChild(document.createTextNode(text.slice(lastPos)));
                }

                textNode.parentNode.replaceChild(frag, textNode);
            }
        }
    }

    function searchTextareas(needleLower) {
        const textareas = getTargetTextareas();
        const needleLen = needleLower.length;

        for (const ta of textareas) {
            const value = ta.value || '';
            const indices = findAllIndices(value.toLowerCase(), needleLower, state.wholeWord);
            if (indices.length === 0) continue;

            const clipEl = document.createElement('div');
            clipEl.className = 'sf-ta-clip';

            const viewportEl = document.createElement('div');
            viewportEl.className = 'sf-ta-viewport';

            const contentEl = document.createElement('div');
            contentEl.className = 'sf-ta-content';

            const markEls = [];
            let lastPos = 0;

            for (const idx of indices) {
                if (idx > lastPos) {
                    contentEl.appendChild(document.createTextNode(value.slice(lastPos, idx)));
                }
                const mark = document.createElement('mark');
                mark.className = 'sf-ta-mark';
                mark.textContent = value.slice(idx, idx + needleLen);
                contentEl.appendChild(mark);
                markEls.push(mark);

                state.matches.push({
                    type: 'textarea',
                    textarea: ta,
                    markEl: mark,
                    start: idx,
                    end: idx + needleLen,
                });

                lastPos = idx + needleLen;
            }

            if (lastPos < value.length) {
                contentEl.appendChild(document.createTextNode(value.slice(lastPos)));
            }
            contentEl.appendChild(document.createTextNode('\u200b'));

            viewportEl.appendChild(contentEl);
            clipEl.appendChild(viewportEl);
            mirrorLayerEl.appendChild(clipEl);

            state.mirrorEntries.push({
                textarea: ta,
                clipEl,
                viewportEl,
                contentEl,
                markEls,
            });
        }

        syncAllMirrors();
    }

    // -------------------------------------------------------------------------
    // Mirror Synchronization
    // -------------------------------------------------------------------------
    function copyTextareaTypography(ta, contentEl) {
        const cs = window.getComputedStyle(ta);
        contentEl.style.fontFamily = cs.fontFamily;
        contentEl.style.fontSize = cs.fontSize;
        contentEl.style.fontWeight = cs.fontWeight;
        contentEl.style.fontStyle = cs.fontStyle;
        contentEl.style.fontVariant = cs.fontVariant;
        contentEl.style.letterSpacing = cs.letterSpacing;
        contentEl.style.wordSpacing = cs.wordSpacing;
        contentEl.style.lineHeight = cs.lineHeight;
        contentEl.style.textAlign = cs.textAlign;
        contentEl.style.textIndent = cs.textIndent;
        contentEl.style.textTransform = cs.textTransform;
        contentEl.style.tabSize = cs.tabSize;
        contentEl.style.paddingTop = cs.paddingTop;
        contentEl.style.paddingRight = cs.paddingRight;
        contentEl.style.paddingBottom = cs.paddingBottom;
        contentEl.style.paddingLeft = cs.paddingLeft;
        contentEl.style.wordBreak = cs.wordBreak;
    }

    function getClipBounds(ta) {
        const barRect = barEl ? barEl.getBoundingClientRect() : null;
        const vv = window.visualViewport;

        let left = vv ? vv.offsetLeft : 0;
        let top = barRect ? barRect.bottom : 0;
        let right = vv ? vv.offsetLeft + vv.width : window.innerWidth;
        let bottom = vv ? vv.offsetTop + vv.height : window.innerHeight;

        let ancestor = ta.parentElement;
        while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
            const cs = window.getComputedStyle(ancestor);
            const clips =
                /(auto|scroll|hidden|clip)/.test(cs.overflowY) ||
                /(auto|scroll|hidden|clip)/.test(cs.overflowX);

            if (clips) {
                const ar = ancestor.getBoundingClientRect();
                if (/(auto|scroll|hidden|clip)/.test(cs.overflowX)) {
                    left = Math.max(left, ar.left);
                    right = Math.min(right, ar.right);
                }
                if (/(auto|scroll|hidden|clip)/.test(cs.overflowY)) {
                    top = Math.max(top, ar.top);
                    bottom = Math.min(bottom, ar.bottom);
                }
            }
            ancestor = ancestor.parentElement;
        }

        return { left, top, right, bottom };
    }

    function syncAllMirrors() {
        if (!state.isOpen || state.mirrorEntries.length === 0) return;

        for (const entry of state.mirrorEntries) {
            const { textarea: ta, clipEl, viewportEl, contentEl } = entry;

            if (!isElementVisible(ta)) {
                clipEl.style.display = 'none';
                continue;
            }

            const rect = ta.getBoundingClientRect();
            const vpLeft = rect.left + ta.clientLeft;
            const vpTop = rect.top + ta.clientTop;
            const vpWidth = ta.clientWidth;
            const vpHeight = ta.clientHeight;

            if (vpWidth <= 0 || vpHeight <= 0) {
                clipEl.style.display = 'none';
                continue;
            }

            const bounds = getClipBounds(ta);
            const clipLeft = Math.max(bounds.left, vpLeft);
            const clipTop = Math.max(bounds.top, vpTop);
            const clipRight = Math.min(bounds.right, vpLeft + vpWidth);
            const clipBottom = Math.min(bounds.bottom, vpTop + vpHeight);

            if (clipRight <= clipLeft || clipBottom <= clipTop) {
                clipEl.style.display = 'none';
                continue;
            }

            clipEl.style.display = 'block';
            clipEl.style.left = `${clipLeft}px`;
            clipEl.style.top = `${clipTop}px`;
            clipEl.style.width = `${clipRight - clipLeft}px`;
            clipEl.style.height = `${clipBottom - clipTop}px`;

            viewportEl.style.left = `${vpLeft}px`;
            viewportEl.style.top = `${vpTop}px`;
            viewportEl.style.width = `${vpWidth}px`;
            viewportEl.style.height = `${vpHeight}px`;

            copyTextareaTypography(ta, contentEl);
            contentEl.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
        }
    }

    // -------------------------------------------------------------------------
    // Navigation & Scrolling
    // -------------------------------------------------------------------------
    function expandParentDrawersIfCollapsed(el) {
        let node = el.parentElement;
        while (node && node !== document.body) {
            if (node.classList.contains('inline-drawer')) {
                const content = node.querySelector(':scope > .inline-drawer-content');
                const toggle = node.querySelector(':scope > .inline-drawer-toggle');
                if (content && toggle && window.getComputedStyle(content).display === 'none') {
                    toggle.click();
                }
            }
            node = node.parentElement;
        }
    }

    function scrollElementIntoVisibleArea(el) {
        const barHeight = barEl ? barEl.getBoundingClientRect().height : 50;
        const vv = window.visualViewport;
        const visibleHeight = vv ? vv.height : window.innerHeight;
        const visibleTop = (vv ? vv.offsetTop : 0) + barHeight;
        const visibleBottom = (vv ? vv.offsetTop : 0) + visibleHeight;
        const rect = el.getBoundingClientRect();

        if (rect.top >= visibleTop + 12 && rect.bottom <= visibleBottom - 12) {
            return;
        }

        let parent = el.parentElement;
        while (parent && parent !== document.documentElement) {
            const cs = window.getComputedStyle(parent);
            if (/(auto|scroll)/.test(cs.overflowY) && parent.scrollHeight > parent.clientHeight) {
                const pr = parent.getBoundingClientRect();
                const targetTop = Math.max(pr.top, visibleTop);
                const targetBottom = Math.min(pr.bottom, visibleBottom);
                const desiredCenter = (targetTop + targetBottom) / 2;
                const elCenter = (rect.top + rect.bottom) / 2;
                parent.scrollTop += (elCenter - desiredCenter);
                return;
            }
            parent = parent.parentElement;
        }

        el.scrollIntoView({ block: 'center', behavior: 'instant' });
    }

    function applyActiveMatch(scrollToIt = true) {
        document.querySelectorAll('mark.sf-mark.sf-active, mark.sf-ta-mark.sf-active').forEach((m) => {
            m.classList.remove('sf-active');
        });

        const match = state.matches[state.currentIndex];
        if (!match) return;

        if (match.type === 'chat') {
            match.el.classList.add('sf-active');
            if (scrollToIt) {
                scrollElementIntoVisibleArea(match.el);
            }
        } else if (match.type === 'textarea') {
            const { textarea: ta, markEl } = match;
            markEl.classList.add('sf-active');

            if (scrollToIt) {
                if (state.scope === 'advanced') {
                    expandParentDrawersIfCollapsed(ta);
                }

                syncAllMirrors();

                const markTop = markEl.offsetTop;
                const markHeight = markEl.offsetHeight || 20;
                const targetScrollTop = Math.max(0, markTop - ta.clientHeight / 2 + markHeight / 2);
                ta.scrollTop = targetScrollTop;

                syncAllMirrors();
                const markRect = markEl.getBoundingClientRect();
                const taRect = ta.getBoundingClientRect();
                const dummyTarget = (markRect.height > 0 && markRect.top >= taRect.top && markRect.bottom <= taRect.bottom)
                    ? markEl
                    : ta;
                scrollElementIntoVisibleArea(dummyTarget);

                syncAllMirrors();
                clearTimeout(state.syncTimeout);
                state.syncTimeout = setTimeout(() => {
                    syncAllMirrors();
                }, 120);
            } else {
                syncAllMirrors();
            }
        }
    }

    function stepMatch(delta) {
        if (!state.isOpen) return;
        const total = state.matches.length;
        if (total === 0) return;

        state.currentIndex = (state.currentIndex + delta + total) % total;
        applyActiveMatch(true);
        updateCounter();
    }

    function updateCounter() {
        if (!counterEl) return;
        const total = state.matches.length;
        if (!state.query) {
            counterEl.textContent = '';
            counterEl.classList.remove('sf-no-match');
        } else if (total === 0) {
            counterEl.textContent = '0/0';
            counterEl.classList.add('sf-no-match');
        } else {
            counterEl.textContent = `${state.currentIndex + 1}/${total}`;
            counterEl.classList.remove('sf-no-match');
        }
    }

    // -------------------------------------------------------------------------
    // Initialization
    // -------------------------------------------------------------------------
    function init() {
        ensureUI();
        bindDelegatedGreetingsClick();
        ensureAllButtons();

        const advBtn = document.getElementById('advanced_div');
        if (advBtn) {
            advBtn.addEventListener('click', () => {
                setTimeout(() => {
                    injectAdvancedButton();
                    alignAdvancedButton();
                }, 50);
            });
        }

        observer = new MutationObserver(() => {
            ensureAllButtons();
            if (state.isOpen && state.scope === 'advanced') {
                const popup = document.getElementById('character_popup');
                if (popup && window.getComputedStyle(popup).display === 'none') {
                    closeSearch();
                }
            }
        });

        observer.observe(document.body, {
            childList: true,
            subtree: true,
        });

        console.log(`[${EXTENSION_ID}] Loaded.`);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(init, 300));
    } else {
        setTimeout(init, 300);
    }
})();
