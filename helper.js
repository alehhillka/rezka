/* Lampa helper plugins v1.9.0
 * Install alongside https://nb557.github.io/plugins/online_mod.js
 *
 * 1. Play opens Online Mod directly, skipping the "Source" menu.
 * 2. The native Trailers button is moved right after Play.
 * 3. HDrezka through your own Cloudflare Worker (proxy/worker.js). The Worker
 *    holds the HDrezka username and password and logs in itself, so on devices
 *    Online Mod's username, password, login and logout entries are removed and
 *    their stored values are wiped. A single "access key" field replaces them;
 *    the key is entered once per device and never committed to this repository.
 *    On Android Online Mod's original login stays. No third-party proxy is
 *    ever used.
 * 4. HDrezka mirror is fixed to kvk.zone: rezka.ag and hdrezka.ag are behind
 *    an Anubis bot check, kvk.zone is not. The "HDrezka mirror" field is
 *    removed from Online Mod's settings and the value is set on every start.
 * 5. Online Mod switches its HDrezka proxy off on every start (initStorage,
 *    outside debug mode). Outside Android it is switched back on right after
 *    that, otherwise every HDrezka request goes direct and fails.
 * 6. Outside Android the alternative proxy itself is set on every start:
 *    "Use alternative proxy" = on and the Worker address with the access key.
 *    Online Mod also routes Filmix site requests through it, so the Worker
 *    must allow filmix.gg.
 * 7. Region fallback. Lampa asks geo.<cub_domain> for the country and, when
 *    that request fails or returns garbage, assumes "ru". Its LGBT block
 *    (Lampa.VPN.is(['ru', 'by'])) then hides films regardless of the user's
 *    "allow" setting. The helper asks the same service itself (https, then
 *    http) and answers RU/BY checks with that result; if the region cannot
 *    be determined, RU/BY checks answer "no" and the user's setting decides.
 *    A genuine RU/BY answer from the service keeps Lampa's behaviour.
 *    Both of Lampa's LGBT checks (keywords and the cub list) also need
 *    window.lampa_settings.lgbt, so outside RU/BY the helper hides that list
 *    unless the user turned "Block LGBT content" on. The toggle itself, which
 *    Lampa hides when it believes the region is RU/BY, is added back.
 * 8. Age confirmation that sticks. "I am 18 or older" stores
 *    adult_content_view = true, but Lampa only applies it to its own keyword
 *    check; films that TMDB itself marks adult keep the warning forever.
 *    After confirmation the helper clears that mark when the card starts.
 * 9. Cards in viewing history open their full movie or series page directly.
 *
 * Uses Lampa's existing buttons; no provider or player overrides.
 */
(function () {
    'use strict';

    var TAG = '[Online Mod Direct Play]';


    function patchHistoryCard(item, data, Lampa) {
        if (!item || !Array.isArray(item.components) || typeof item.use !== 'function' ||
            !data || item.historyDirectOpen) return;

        item.historyDirectOpen = true;
        item.components.forEach(function (component) {
            if (component && typeof component.onEnter === 'function') {
                component.onEnter = function () {};
            }
        });

        item.use({
            onEnter: function () {
                Lampa.Router.call('full', data);
            }
        });
    }

    function patchHistoryActivity(params, Lampa) {
        // activity is an ActivitySlide; the component emitter owns use() and items.
        var activity = params && params.activity && params.activity.component;
        var isHistory = params && (params.component === 'watch_history' ||
            (params.component === 'favorite' && params.type === 'history'));

        if (!isHistory) return;
        if (!activity || typeof activity.use !== 'function') return;

        if (!activity.historyDirectOpen) {
            activity.historyDirectOpen = true;
            activity.use({
                // Attach before the history list loads whenever possible.
                onInstance: function (item, data) {
                    patchHistoryCard(item, data, Lampa);
                }
            });
        }

        // The plugin may load after the initial activity has already built its cards.
        if (Array.isArray(activity.items)) {
            activity.items.forEach(function (item) {
                patchHistoryCard(item, item && item.data, Lampa);
            });
        }
    }

    function installHistoryDirectOpen() {
        var Lampa = window.Lampa;
        if (!Lampa || !Lampa.Listener || typeof Lampa.Listener.follow !== 'function' ||
            !Lampa.Router || typeof Lampa.Router.call !== 'function') return false;

        if (window.__LAMPA_HISTORY_DIRECT_OPEN_185__) return true;

        Lampa.Listener.follow('activity', function (event) {
            if (event && (event.type === 'init' || event.type === 'create' || event.type === 'start')) {
                patchHistoryActivity(event.object, Lampa);
            }
        });

        // Also cover a history activity that was opened before this plugin finished loading.
        if (Lampa.Activity && typeof Lampa.Activity.active === 'function') {
            patchHistoryActivity(Lampa.Activity.active(), Lampa);
        }

        window.__LAMPA_HISTORY_DIRECT_OPEN_185__ = true;
        return true;
    }


    function installDirectPlay() {
        var Lampa = window.Lampa;
        if (!Lampa || !Lampa.Select || !Lampa.Lang ||
            !Lampa.Listener || typeof Lampa.Listener.follow !== 'function') return false;

        var original = Lampa.Select.show;
        if (typeof original !== 'function') return false;
        if (original.onlineModDirectPlay) return true;

        function show(options) {
            if (options &&
                options.title === Lampa.Lang.translate('settings_rest_source') &&
                Array.isArray(options.items) &&
                typeof options.onSelect === 'function') {
                for (var i = 0; i < options.items.length; i++) {
                    var item = options.items[i];
                    if (item && !item.hide && item.btn &&
                        typeof item.btn.is === 'function' &&
                        item.btn.is('.full-start__button.view--online_mod') &&
                        !item.btn.is('.hide')) {
                        // The normal menu uses this same callback to open Online Mod.
                        return options.onSelect(item);
                    }
                }
            }
            return original.apply(this, arguments);
        }

        show.onlineModDirectPlay = true;
        Lampa.Select.show = show;

        // Move the original button, preserving Lampa's trailer handler.
        // The full event runs before controller navigation is collected.
        Lampa.Listener.follow('full', function (event) {
            if (!event || event.type !== 'complite' || !event.object ||
                !event.object.activity || typeof event.object.activity.render !== 'function') return;
            var root = event.object.activity.render();
            if (!root || typeof root.find !== 'function') return;
            var play = root.find('.full-start-new__buttons .button--play');
            var trailers = root.find('.buttons--container .view--trailer').not('.hide');
            if (!play.length || !trailers.length) return;
            trailers.insertAfter(play);
            trailers.on('hover:focus', function () {
                if (event.link && event.link.items && event.link.items[0]) {
                    event.link.items[0].last = this;
                }
            });
        });
        return true;
    }

    /* ---------- HDrezka through the user's own Worker ---------- */

    var REZKA_COMPONENT = 'online_mod_rezka2';
    var REZKA_MIRROR_PARAM = 'online_mod_rezka2_mirror';
    // rezka.ag and hdrezka.ag answer every URL with an Anubis bot check;
    // kvk.zone does not (checked 27.10.2026). The Worker logs in to this host.
    var REZKA_MIRROR = 'kvk.zone';
    // The user's own Cloudflare Worker (proxy/worker.js). It refuses every
    // request without the access key, so this address may be public.
    var OWN_PROXY_URL = 'https://rezka-proxy.eedeebench.workers.dev/';
    var ACCESS_KEY = 'lampa_helper_access_key';
    // Online Mod's entries that the Worker replaces: hidden and wiped.
    var REZKA_BUTTONS = ['online_mod_rezka2_login', 'online_mod_rezka2_logout', 'online_mod_rezka2_fill_cookie'];
    var REZKA_SECRETS = ['online_mod_rezka2_name', 'online_mod_rezka2_password', 'online_mod_rezka2_cookie'];

    function storage() {
        return window.Lampa.Storage;
    }

    function notify(text) {
        window.Lampa.Noty.show(text);
    }

    function rezkaMirror() {
        return 'https://' + REZKA_MIRROR;
    }

    // Online Mod reads the mirror from storage for every HDrezka request, so
    // the fixed mirror is written there. With its HDrezka proxy on, Online Mod
    // uses the mirror only when online_mod_proxy_rezka2_mirror is on;
    // otherwise it falls back to rezka.ag.
    function forceMirror() {
        if (storage().get(REZKA_MIRROR_PARAM, '') !== REZKA_MIRROR) storage().set(REZKA_MIRROR_PARAM, REZKA_MIRROR);
        if (storage().field('online_mod_proxy_rezka2_mirror') !== true) storage().set('online_mod_proxy_rezka2_mirror', 'true');
    }

    function isAndroid() {
        var Lampa = window.Lampa;
        return !!(Lampa.Platform && typeof Lampa.Platform.is === 'function' &&
            Lampa.Platform.is('android'));
    }

    function accessKey() {
        return String(storage().get(ACCESS_KEY, '') || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    }

    // Online Mod appends its request to this address, so the key travels as
    // the first part of the path. Without a key the Worker answers with a
    // message that Online Mod shows to the user.
    function ownProxyUrl() {
        return OWN_PROXY_URL + 'k/' + (accessKey() || 'none') + '/';
    }

    // Online Mod reads these values on every request, so writing them at start
    // and after a key change is enough.
    function forceOwnProxy() {
        var url = ownProxyUrl();
        if (storage().field('online_mod_proxy_other') !== true) storage().set('online_mod_proxy_other', 'true');
        if (storage().field('online_mod_proxy_other_url') !== url) storage().set('online_mod_proxy_other_url', url);
        // Online Mod's initStorage() switches this flag off on every start.
        storage().set('online_mod_proxy_rezka2', 'true');
    }

    function wipeRezkaSecrets() {
        REZKA_SECRETS.forEach(function (name) {
            if (storage().get(name, '')) storage().set(name, '');
        });
    }

    // Asks the Worker whether the key fits and the HDrezka login works.
    function checkAccess() {
        if (!accessKey()) {
            notify('HDrezka: введи ключ доступа');
            return;
        }
        var xhr = new XMLHttpRequest();
        xhr.open('GET', ownProxyUrl() + 'status', true);
        xhr.timeout = 30000;
        xhr.onerror = xhr.ontimeout = function () { notify('HDrezka: Cloudflare не отвечает'); };
        xhr.onload = function () {
            var reply = null;
            try {
                reply = JSON.parse(xhr.responseText);
            } catch (e) { /* an HTML answer, see below */ }
            if (xhr.status === 403) notify('HDrezka: неверный ключ доступа');
            else if (reply && reply.message) notify('HDrezka: ' + reply.message);
            else notify('HDrezka: Cloudflare вернул HTTP ' + xhr.status);
        };
        xhr.send();
    }

    function installRezka() {
        var Lampa = window.Lampa;
        if (!window.appready || !Lampa || !Lampa.Storage || !Lampa.Noty ||
            !Lampa.SettingsApi || typeof Lampa.SettingsApi.getParam !== 'function' ||
            typeof Lampa.SettingsApi.addParam !== 'function') return false;

        var params = Lampa.SettingsApi.getParam(REZKA_COMPONENT);
        if (!Array.isArray(params) || !params.length) return false;

        forceMirror();
        var hidden = [REZKA_MIRROR_PARAM];
        if (!isAndroid()) {
            forceOwnProxy();
            wipeRezkaSecrets();
            hidden = hidden.concat(REZKA_BUTTONS, REZKA_SECRETS);
        }

        // getParam returns Lampa's own list, so removing the entry hides the
        // field everywhere the settings are built.
        for (var i = params.length - 1; i >= 0; i--) {
            if (params[i] && params[i].param && hidden.indexOf(params[i].param.name) !== -1) params.splice(i, 1);
        }

        if (!isAndroid()) {
            Lampa.SettingsApi.addParam({
                component: REZKA_COMPONENT,
                param: {name: ACCESS_KEY, type: 'input', values: '', 'default': '', placeholder: 'Не указан'},
                field: {name: 'Ключ доступа', description: 'Один раз на устройстве. Логин и пароль HDrezka хранятся в Cloudflare'},
                onChange: function () {
                    forceOwnProxy();
                    checkAccess();
                }
            });
            // Show the key field first.
            params.unshift(params.pop());
        }
        console.log(TAG, 'HDrezka settings patched');
        return true;
    }

    /* ---------- region fallback ---------- */

    var geoRegion = null;      // two-letter code from our own probe, or null
    var geoFinished = false;   // our probe has ended (with or without a code)

    function probeRegion() {
        var Lampa = window.Lampa;
        var domain = Lampa.Manifest && Lampa.Manifest.cub_domain;
        if (!domain) {
            geoFinished = true;
            return;
        }
        var urls = ['https://geo.' + domain, 'http://geo.' + domain];

        function attempt(index) {
            if (index >= urls.length) {
                geoFinished = true;
                console.log(TAG, 'region unknown, RU/BY checks follow the user setting');
                addLgbtToggle();
                return;
            }
            var xhr = new XMLHttpRequest();
            var done = false;
            function next() {
                if (done) return;
                done = true;
                attempt(index + 1);
            }
            try {
                xhr.open('GET', urls[index], true);
            } catch (e) {
                next();
                return;
            }
            xhr.timeout = 8000;
            xhr.onerror = next;
            xhr.ontimeout = next;
            xhr.onload = function () {
                var code = String(xhr.responseText || '').trim().toLowerCase();
                if (xhr.status === 200 && /^[a-z]{2}$/.test(code)) {
                    if (done) return;
                    done = true;
                    geoRegion = code;
                    geoFinished = true;
                    console.log(TAG, 'region', code);
                    addLgbtToggle();
                } else {
                    next();
                }
            };
            xhr.send();
        }

        attempt(0);
    }

    function regionAllowsLgbt() {
        if (!geoFinished) return null;           // not known yet
        return geoRegion !== 'ru' && geoRegion !== 'by';
    }

    // Lampa reads window.lampa_settings.lgbt (a map of blocked ids) in both
    // checks and only blocks when it is set. Hide it while the user's region
    // and setting allow LGBT content; keep whatever Lampa stores in it.
    function guardLgbtList() {
        var settings = window.lampa_settings;
        if (!settings || settings.__onlineModLgbtGuard) return;
        var stored = settings.lgbt;
        try {
            Object.defineProperty(settings, 'lgbt', {
                configurable: true,
                enumerable: true,
                get: function () {
                    var allowed = regionAllowsLgbt();
                    if (allowed === true && window.Lampa.Storage.field('lgbt_content_block') !== true) return null;
                    return stored;
                },
                set: function (value) { stored = value; }
            });
            settings.__onlineModLgbtGuard = true;
        } catch (e) {
            console.log(TAG, 'cannot guard lampa_settings.lgbt', e);
        }
    }

    // Lampa adds this toggle at start-up only when it thinks the region is not
    // RU/BY. Check after the app is ready so its own toggle is not doubled.
    function addLgbtToggle() {
        if (!window.appready) {
            setTimeout(addLgbtToggle, 1000);
            return;
        }
        setTimeout(addLgbtToggleNow, 3000);
    }

    function addLgbtToggleNow() {
        var Lampa = window.Lampa;
        if (regionAllowsLgbt() !== true || !Lampa.SettingsApi || typeof Lampa.SettingsApi.getParam !== 'function' ||
            typeof Lampa.SettingsApi.addParam !== 'function') return;
        var params = Lampa.SettingsApi.getParam('more') || [];
        for (var i = 0; i < params.length; i++) {
            if (params[i] && params[i].param && params[i].param.name === 'lgbt_content_block') return;
        }
        Lampa.SettingsApi.addParam({
            component: 'more',
            param: {name: 'lgbt_content_block', type: 'trigger', 'default': false},
            field: {name: Lampa.Lang.translate('settings_lgbt_content_block')}
        });
    }

    function installRegionFix() {
        var Lampa = window.Lampa;
        if (!Lampa || !Lampa.VPN || typeof Lampa.VPN.is !== 'function' || !Lampa.Manifest) return false;
        if (Lampa.VPN.is.onlineModDirectPlay) return true;

        var originalIs = Lampa.VPN.is;
        var patchedIs = function (list) {
            var asksRuBy = Array.isArray(list) && (list.indexOf('ru') !== -1 || list.indexOf('by') !== -1);
            if (asksRuBy && geoFinished) {
                if (geoRegion) return list.indexOf(geoRegion) !== -1;
                return false;
            }
            return originalIs.apply(this, arguments);
        };
        patchedIs.onlineModDirectPlay = true;
        // Lampa's own modules call this same object (exported as Lampa.VPN).
        Lampa.VPN.is = patchedIs;
        guardLgbtList();
        probeRegion();
        return true;
    }

    /* ---------- age confirmation ---------- */

    function installAdultFix() {
        var Lampa = window.Lampa;
        if (!Lampa || !Lampa.Storage || !Lampa.Listener || typeof Lampa.Listener.follow !== 'function') return false;

        // Lampa sends "start" after setting data.movie.adult and before it
        // builds the description block that shows the warning.
        Lampa.Listener.follow('full', function (event) {
            if (!event || event.type !== 'start' || !event.data || !event.data.movie) return;
            if (Lampa.Storage.field('adult_content_view') === true && event.data.movie.adult) {
                event.data.movie.adult = false;
            }
        });
        return true;
    }

    /* ---------- start ---------- */

    // Lampa and Online Mod finish loading on their own schedule, so each part
    // retries until its API is ready (up to 2 minutes).
    function retry(install) {
        if (install()) return;
        var attempts = 0;
        var timer = setInterval(function () {
            if (install() || ++attempts >= 240) clearInterval(timer);
        }, 500);
    }

    retry(installDirectPlay);
    retry(installHistoryDirectOpen);
    retry(installRezka);
    retry(installRegionFix);
    retry(installAdultFix);
}());
