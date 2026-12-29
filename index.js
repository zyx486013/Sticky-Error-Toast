/*
 * Sticky Error Toast for SillyTavern
 * Sticky errors and generation end sounds. Success/info/warning notifications are untouched.
 */

const EXTENSION_KEY = 'sticky_error_toast';
let cleaning = false;

// SillyTavern saves settings and reloads after either hook.
// Delete the whole namespace, including fields from earlier versions.
export function cleanSettings() {
    cleaning = true;
    const settings = window.SillyTavern.getContext().extensionSettings;
    delete settings[EXTENSION_KEY];
    window.__stickyErrorToastDispose?.();
}

export function uninstall() {
    cleanSettings();
    const settings = window.SillyTavern.getContext().extensionSettings;
    const folder = decodeURIComponent(new URL('.', import.meta.url).pathname.split('/').at(-2));
    if (Array.isArray(settings.disabledExtensions)) {
        settings.disabledExtensions = settings.disabledExtensions.filter(name => name !== 'third-party/' + folder);
    }
}

(() => {
    const DEFAULTS = {
        enabled: true,
        endSound: true,
        duration: 0,       // 0 = sticky / no auto-dismiss
        maxVisible: 5,     // oldest error toast is removed when this limit is exceeded
    };

    const clampInt = (value, min, max, fallback) => {
        const number = Number.parseInt(value, 10);
        return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
    };

    function initialize() {
        // A hook can import the module while disabled, before jQuery ready.
        if (cleaning) return;
        const st = window.SillyTavern || globalThis.SillyTavern;
        if (!st || typeof st.getContext !== 'function') {
            console.error('[Sticky Error Toast] SillyTavern context is unavailable.');
            return;
        }

        const context = st.getContext();
        const extensionSettings = context.extensionSettings;
        const saveSettings = context.saveSettingsDebounced;
        const toastrApi = window.toastr;
        const $ = window.jQuery;

        if (!extensionSettings || !toastrApi || typeof toastrApi.error !== 'function' || !$) {
            console.error('[Sticky Error Toast] Required SillyTavern/toastr APIs are unavailable.');
            return;
        }

        // Dispose a previous instance if the extension script is reloaded.
        if (typeof window.__stickyErrorToastDispose === 'function') {
            try { window.__stickyErrorToastDispose(); } catch (error) {
                console.warn('[Sticky Error Toast] Previous instance cleanup failed:', error);
            }
        }

        const settings = Object.assign({}, DEFAULTS, extensionSettings[EXTENSION_KEY] || {});
        settings.enabled = settings.enabled !== false;
        settings.duration = clampInt(settings.duration, 0, 60000, DEFAULTS.duration);
        settings.maxVisible = clampInt(settings.maxVisible, 1, 10, DEFAULTS.maxVisible);
        extensionSettings[EXTENSION_KEY] = settings;

        const bus = context.eventSource;
        const events = context.eventTypes || context.event_types;
        const sound = () => document.getElementById('audio_message_sound');
        let active = false;
        let notified = false;
        let nativePlayed = false;
        let pending, source, player;
        function bindAudio() {
            const audio = sound();
            if (source === audio) return;
            source?.removeEventListener('play', onPlay);
            source = audio;
            player?.pause();
            player = null;
            if (settings.endSound) source?.addEventListener('play', onPlay);
        }
        const subscriptions = [];

        async function playSound(test = false) {
            try {
                const audio = sound();
                if (!audio) throw new Error('Missing audio_message_sound');
                bindAudio();
                player ??= audio.cloneNode(true);
                player.currentTime = 0;
                player.volume = 0.8;
                await player.play();
            } catch (error) {
                console.warn('[Sticky Error Toast] Sound failed:', error);
                if (test) toastrApi.warning('请检查网站声音权限和酒馆提示音文件。');
            }
        }

        function onPlay(event) {
            if (event.target === source && (active || pending)) nativePlayed = true;
        }

        function flushSound() {
            if (!pending) return;
            window.clearTimeout(pending);
            pending = null;
            if (settings.endSound && !nativePlayed) void playSound();
        }

        function onStart(type, options, dryRun) {
            if (dryRun || (active && type === 'quiet')) return;
            flushSound();
            bindAudio();
            active = true;
            notified = nativePlayed = false;
        }

        function onEnd() {
            if (notified) return;
            active = false;
            notified = true;
            // Streaming may play the built-in sound shortly after UI unlock.
            if (!settings.endSound || nativePlayed) return;
            if (context.powerUserSettings?.play_message_sound === false) void playSound();
            else pending = window.setTimeout(flushSound, 300);
        }

        function subscribe(name, handler) {
            if (!bus || !events?.[name]) return;
            const event = events[name];
            bus.on(event, handler);
            subscriptions.push(() => bus.removeListener(event, handler));
        }

        function stopSound() {
            window.clearTimeout(pending);
            pending = null;
            active = notified = nativePlayed = false;
            source?.removeEventListener('play', onPlay);
            source = null;
            player?.pause();
            player = null;
            subscriptions.splice(0).forEach(unsubscribe => unsubscribe());
        }

        function syncSound() {
            stopSound();
            if (!settings.endSound) return;
            bindAudio();
            subscribe('GENERATION_STARTED', onStart);
            subscribe('GENERATION_ENDED', onEnd);
            subscribe('GENERATION_STOPPED', () => { if (active) onEnd(); });
        }

        syncSound();
        const originalError = toastrApi.error;

        function enforceVisibleLimit() {
            const container = document.getElementById('toast-container');
            if (!container) return;

            const children = container.children;
            const newestFirst = toastrApi.options?.newestOnTop !== false;
            let count = 0;
            for (let i = 0; i < children.length;) {
                const oldest = children[newestFirst ? i : children.length - 1 - i];
                if (!oldest.classList.contains('toast-error') || ++count <= settings.maxVisible) {
                    i++;
                    continue;
                }
                try {
                    if (typeof toastrApi.clear === 'function') {
                        // Let Toastr cancel its timer, then remove immediately so
                        // a burst cannot temporarily exceed the configured cap.
                        toastrApi.clear($(oldest));
                    }
                } catch (error) {
                    // Fall through to immediate DOM removal.
                }
                oldest.remove();
            }
        }

        function wrappedError(message, title, optionsOverride) {
            if (!settings.enabled) {
                return originalError.call(this, message, title, optionsOverride);
            }

            // Preserve caller-supplied options, while deliberately overriding
            // timeout-related values so every error follows this extension's setting.
            const options = Object.assign(
                {},
                optionsOverride && typeof optionsOverride === 'object' ? optionsOverride : {},
                {
                    timeOut: settings.duration,
                    extendedTimeOut: settings.duration,
                    closeButton: true,
                    tapToDismiss: true,
                },
            );

            const result = originalError.call(this, message, title, options);
            enforceVisibleLimit();
            return result;
        }

        function syncErrors() {
            if (settings.enabled && toastrApi.error === originalError) toastrApi.error = wrappedError;
            if (!settings.enabled && toastrApi.error === wrappedError) toastrApi.error = originalError;
        }
        syncErrors();

        const panelId = 'sticky_error_toast_settings';
        const panelHtml = `
            <div id="${panelId}" class="extension_settings">
                <div class="inline-drawer">
                    <div class="inline-drawer-toggle inline-drawer-header">
                        <b><i class="fa-solid fa-thumbtack"></i> Sticky Error Toast</b>
                        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                    </div>
                    <div class="inline-drawer-content">
                        <div class="flex-container flexFlowColumn">
                            <label class="checkbox_label">
                                <input id="set_end_sound" type="checkbox" />
                                <span>生成结束时播放提示音（包括手动停止和报错）</span>
                            </label>
                            <small>前后台均提醒。建议关闭酒馆原生消息提示音，避免重复播放。</small>
                            <button id="set_sound_test" type="button" class="menu_button">试听提示音</button>
                            <label class="checkbox_label">
                                <input id="set_enabled" type="checkbox" />
                                <span>启用错误通知常驻</span>
                            </label>
                            <small>只影响红色错误通知（toastr.error）；成功、信息和警告通知保持原样。</small>

                            <label for="set_duration">错误通知显示时间</label>
                            <select id="set_duration" class="text_pole">
                                <option value="0">一直显示（手动关闭）</option>
                                <option value="5000">5 秒</option>
                                <option value="10000">10 秒</option>
                                <option value="20000">20 秒</option>
                                <option value="30000">30 秒</option>
                                <option value="60000">60 秒</option>
                            </select>

                            <label for="set_max_visible">同时最多显示几条错误</label>
                            <select id="set_max_visible" class="text_pole">
                                <option value="1">1 条</option>
                                <option value="3">3 条</option>
                                <option value="5">5 条</option>
                                <option value="8">8 条</option>
                                <option value="10">10 条</option>
                            </select>
                            <small>达到上限后，新错误会顶替最早出现的错误，避免弹窗无限堆积。</small>

                            <div class="flex-container">
                                <button id="set_test" class="menu_button" type="button">
                                    <i class="fa-solid fa-vial"></i> 测试错误通知
                                </button>
                            </div>
                            <small>设置会自动保存。显示时间设为 0 时，通知不会自动消失；点击通知正文或右上角 × 即可关闭。</small>
                        </div>
                    </div>
                </div>
            </div>`;

        function mountSettings() {
            if (document.getElementById(panelId)) return true;
            const target = document.getElementById('extensions_settings2')
                || document.getElementById('extensions_settings');
            if (!target) return false;

            $(target).append(panelHtml);
            const $panel = $(`#${panelId}`);
            const $enabled = $panel.find('#set_enabled');
            const $duration = $panel.find('#set_duration');
            const $maxVisible = $panel.find('#set_max_visible');

            $panel.find('#set_end_sound').prop('checked', settings.endSound).on('change', function () {
                settings.endSound = this.checked;
                syncSound();
                if (typeof saveSettings === 'function') saveSettings();
            });
            $panel.find('#set_sound_test').on('click', () => playSound(true));

            $enabled.prop('checked', settings.enabled);
            $duration.val(String(settings.duration));
            $maxVisible.val(String(settings.maxVisible));

            $enabled.on('change', function () {
                settings.enabled = this.checked;
                syncErrors();
                if (typeof saveSettings === 'function') saveSettings();
            });

            $duration.on('change', function () {
                settings.duration = clampInt(this.value, 0, 60000, DEFAULTS.duration);
                if (typeof saveSettings === 'function') saveSettings();
            });

            $maxVisible.on('change', function () {
                settings.maxVisible = clampInt(this.value, 1, 10, DEFAULTS.maxVisible);
                if (typeof saveSettings === 'function') saveSettings();
                enforceVisibleLimit();
            });

            $panel.find('#set_test').on('click', function () {
                toastrApi.error(
                    '这是一条测试错误通知。你可以检查它是否常驻，以及最多显示数量是否生效。',
                    'Sticky Error Toast 测试',
                );
            });

            return true;
        }

        let attempts = 0, mountTimer;
        const ready = events?.APP_READY;
        function cancelMount() {
            window.clearTimeout(mountTimer);
            if (ready) bus?.removeListener(ready, tryMount);
        }
        function tryMount() {
            window.clearTimeout(mountTimer);
            if (mountSettings() || ++attempts >= 8) {
                cancelMount();
                return;
            }
            mountTimer = window.setTimeout(tryMount, Math.min(2000, 250 * 2 ** attempts));
        }
        if (!mountSettings()) {
            mountTimer = window.setTimeout(tryMount, 250);
            if (ready) bus?.on(ready, tryMount);
        }

        window.__stickyErrorToastDispose = () => {
            cancelMount();
            stopSound();
            if (toastrApi.error === wrappedError) {
                toastrApi.error = originalError;
            }
            const panel = document.getElementById(panelId);
            if (panel) panel.remove();
            delete window.__stickyErrorToastDispose;
        };

        console.info('[Sticky Error Toast] Loaded. Sticky errors and generation end sound.');
    }

    if (window.jQuery) {
        window.jQuery(initialize);
    } else {
        document.addEventListener('DOMContentLoaded', initialize, { once: true });
    }
})();
