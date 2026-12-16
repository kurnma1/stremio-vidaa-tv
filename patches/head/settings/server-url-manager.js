// ═══════════════════════════════════════════════════════════════════════
// Server URL autodetect + native-dialog integration.
//
// The server URL is edited in the NATIVE Settings > Server > Edit URL dialog
// (a settings.chunk.js edit keeps it a plain field: local value, committed
// ONCE on Confirm; kernel/server-url.js then mirrors the commit to
// localStorage so future sessions auto-reconnect). This patch adds the
// extras around that native field — no custom input UI of our own:
//   • "Auto-Detect" button inside the native dialog (the chunk edit calls
//     window.__serverDialogAutoDetect): sweeps the LAN for a Stremio server
//     on port 11470 with short per-probe timeouts, fills the field with the
//     winner; the user still presses Confirm to apply.
//   • Reachability ping with timeout after Confirm (the chunk edit calls
//     window.__serverDialogTest), reported as a toast.
//
// HARD RULES (project): the scan is strictly manual — it NEVER runs on
// startup or in the background; toasts never trap the remote; ES5 only.
// ═══════════════════════════════════════════════════════════════════════
(function() {
    'use strict';

    var RT = window.__vidaaRuntime;

    var SCAN_TIMEOUT_MS = 1200;   // per-candidate probe timeout during the LAN sweep
    var HTTPS_SCAN_TIMEOUT_MS = 2500; // same, over https (name lookup + TLS)
    var SCAN_CONCURRENCY = 32;    // candidates probed in parallel
    var TEST_TIMEOUT_MS = 3000;   // Confirm-time ping timeout
    var CONFIRM_TIMEOUT_MS = 6000; // sweep: the last probes may still hold the browser's connections

    // ── URL parsing / candidate building for the LAN sweep. ────────────────
    function parseUrlParts(url) {
        var m = /^https?:\/\/([^\/?#]+)/i.exec(url || '');
        if (!m) return null;
        var hostport = m[1].split('@').pop();
        var colon = hostport.lastIndexOf(':');
        var host = colon > 0 ? hostport.slice(0, colon) : hostport;
        var port = colon > 0 ? parseInt(hostport.slice(colon + 1), 10) : NaN;
        if (isNaN(port) || port <= 0) port = 11470;
        var subnet = null;
        var ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
        if (ipv4) subnet = ipv4[1] + '.' + ipv4[2] + '.' + ipv4[3];
        return { host: host, port: port, subnet: subnet };
    }

    function candidateUrl(host, port) {
        var u = (host || '').trim();
        if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
        u = u.replace(/\/+$/, '');
        var m = /^(https?:\/\/)([^\/?#]+)([\/?#].*)?$/i.exec(u);
        if (!m) return u;
        if (/:\d+$/.test(m[2])) return u;
        return m[1] + m[2] + ':' + port + (m[3] || '');
    }

    // The browser keeps about 256 connections open at most, and one to an
    // address where nothing lives stays open long after the probe gave up. So
    // only the first ~250 candidates are really checked: ONE address per host,
    // and the likeliest subnet first.
    function onHttps() { return window.location.protocol === 'https:'; }

    // Calls back with the two common home subnets, the one whose router
    // answers (even with a refusal or a certificate error) first.
    function rankSubnets(cb) {
        var subnets = ['192.168.1', '192.168.0'], alive = {}, left = subnets.length;
        subnets.forEach(function(sn) {
            function settled(e) {
                if (!(e && e.message === 'timed out')) alive[sn] = true;
                if (--left === 0) cb(!alive[subnets[0]] && alive[subnets[1]] ? subnets.reverse() : subnets);
            }
            RT.fetchTimeout('https://' + sn + '.1/', SCAN_TIMEOUT_MS, { mode: 'no-cors' }).then(function() { settled(); }, settled);
        });
    }

    function buildCandidates(subnets) {
        var out = [];
        var seen = {};
        function add(url) { if (url && !seen[url]) { seen[url] = true; out.push(url); } }
        var cur = parseUrlParts(window.__STREMIO_SERVER_URL__ || '');
        // 12470 is the same server's https port; __toStremioHttpsUrl maps to it.
        var port = (cur && cur.port && cur.port !== 12470) ? cur.port : 11470;
        function sweep(subnet, toHttps) {
            if (!subnet || subnet === '127.0.0') return; // the TV itself runs no server
            for (var i = 1; i <= 254; i++) {
                var u = 'http://' + subnet + '.' + i + ':' + port;
                add(toHttps ? window.__toStremioHttpsUrl(u) : u);
            }
        }
        // The configured server's own subnet first — the most common case is
        // the helper device's DHCP lease moving to a different address. Then
        // the two most common home-router defaults.
        // From an https page the https addresses go first: the browser may block
        // the plain http ones, or the video behind them.
        function all(toHttps) {
            if (cur && cur.subnet) sweep(cur.subnet, toHttps);
            subnets.forEach(function(sn) { sweep(sn, toHttps); });
        }
        if (onHttps()) all(true);
        all(false);
        return out;
    }

    // One reachability probe during the sweep: does ANYTHING answer on this
    // port? The runtime's fetchTimeout settles exactly once (with or without
    // AbortController support) so the worker always moves on.
    function sweepOne(url, cb) {
        RT.fetchTimeout(url + '/heartbeat', /^https:/.test(url) ? HTTPS_SCAN_TIMEOUT_MS : SCAN_TIMEOUT_MS)
            .then(function() { cb(url); }, function() { cb(null); });
    }

    // ── window.__autoDetectStremioServer(opts, onProgress, onDone) ─────────
    // Sweeps candidate hosts for a live Stremio server. STRICTLY manual —
    // nothing here runs on a timer or at startup; only callers invoke it.
    //   opts.extraCandidates: [hosts] tried first (tests / advanced callers)
    //   onProgress({checked, total, subnet})
    //   onDone({url, note} | null)   — null = nothing found / cancelled
    // Returns { cancel() }.
    window.__autoDetectStremioServer = function(opts, onProgress, onDone) {
        opts = opts || {};
        onProgress = onProgress || function() {};
        onDone = onDone || function() {};

        var stop = { cancelled: false, finished: false };

        var candidates = [];
        var seen = {};
        function add(url) { if (url && !seen[url]) { seen[url] = true; candidates.push(url); } }

        var extras = opts.extraCandidates || [];
        for (var xi = 0; xi < extras.length; xi++) {
            var extra = candidateUrl(extras[xi], 11470);
            if (onHttps()) add(window.__toStremioHttpsUrl(extra));
            add(extra);
        }

        var total = 0;
        var checked = 0;
        var nextIdx = 0;
        var hits = [];            // answered, waiting to be confirmed
        var confirming = false;
        var parked = 0;           // workers waiting for the confirmation
        var currentSubnetLabel = '';

        function finish(result) {
            if (stop.finished) return;
            stop.finished = true;
            stop.cancelled = true;
            onDone(result);
        }
        function report() { onProgress({ checked: checked, total: total, subnet: currentSubnetLabel }); }

        function worker() {
            if (stop.cancelled || stop.finished) return;
            // No new probes while a server is being confirmed: they fill the
            // browser's connection pool and the confirmation times out.
            if (confirming) { parked++; return; }
            if (nextIdx >= candidates.length) {
                // All candidates dispatched; finish once the last in-flight
                // probes have settled.
                if (checked >= total) finish(null);
                return;
            }
            var url = candidates[nextIdx++];
            var parts = parseUrlParts(url);
            currentSubnetLabel = parts ? (parts.host.replace(/\.\d+$/, '.x') + ':' + parts.port) : '';
            sweepOne(url, function(hit) {
                if (stop.cancelled || stop.finished) return;
                checked++;
                report();
                if (!hit) { worker(); return; }
                hits.push(hit);
                confirmNext();
                worker();
            });
        }

        // Something answered on this port — confirm it is actually a Stremio
        // server (GET /settings) and grab its version. One at a time.
        function confirmNext() {
            if (confirming || stop.cancelled || stop.finished) return;
            if (!hits.length) {
                var n = parked;
                parked = 0;
                while (n-- > 0) worker();
                return;
            }
            confirming = true;
            RT.probeServer(hits.shift(), function(res) {
                if (stop.cancelled || stop.finished) return;
                if (res.reachable) { finish({ url: res.url, note: res.note }); return; }
                confirming = false;
                confirmNext();
            }, CONFIRM_TIMEOUT_MS);
        }

        rankSubnets(function(subnets) {
            buildCandidates(subnets).forEach(add);
            total = candidates.length;
            for (var w = 0; w < SCAN_CONCURRENCY; w++) worker();
        });

        return { cancel: function() { stop.cancelled = true; finish(null); } };
    };

    // ── Toast — non-interactive feedback, never traps the remote. ──────────
    function toast(text, sticky) {
        window.__vidaaUI.toastTop(text, { id: 'dv-server-toast', sticky: sticky });
    }

    // ── Confirm-time ping (called by the chunk-edited native dialog right
    // after it commits the URL). Pure feedback — the URL is already saved. ──
    // /settings can fail for reasons that don't affect usability (older
    // server builds, response shapes) — fall back to a /heartbeat liveness
    // check, the same one the health monitor uses, before reporting failure.
    function heartbeatOk(url, cb) {
        RT.fetchTimeout(url + '/heartbeat', TEST_TIMEOUT_MS)
            .then(function(r) { cb(r.ok); }, function() { cb(false); });
    }

    // Convert an http://a.b.c.d[:11470] LAN URL to Stremio Desktop's official
    // wildcard TLS endpoint (https://a-b-c-d.519b6502d940.stremio.rocks:12470;
    // the server answers there once "Enable remote HTTPS connections" is on)
    // so an https:// GitHub Pages origin can reach the LAN server without
    // Mixed Content blocking when the server's HTTPS endpoint is enabled.
    window.__toStremioHttpsUrl = function(httpUrl) {
        var m = /^http:\/\/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::(\d+))?(?:\/.*)?$/i.exec(String(httpUrl || '').replace(/^\s+|\s+$/g, ''));
        if (!m) return null;
        var port = m[5] ? parseInt(m[5], 10) : 11470;
        var httpsPort = (port === 11470) ? 12470 : port;
        return 'https://' + m[1] + '-' + m[2] + '-' + m[3] + '-' + m[4] + '.519b6502d940.stremio.rocks:' + httpsPort;
    };

    // TV browsers can block fetch checks from an https page to an http LAN
    // server (mixed content) while <video> playback still works. Exposed for
    // tests.
    window.__mixedContentHint = function(pageProtocol, serverUrl) {
        if (pageProtocol === 'https:' && /^http:\/\//i.test(serverUrl)) {
            var httpsAlt = window.__toStremioHttpsUrl(serverUrl);
            var altSuffix = httpsAlt ? ' (or try HTTPS endpoint ' + httpsAlt + ').' : '.';
            return ' Note: TV browsers can block checks from an https page to an http server while playback still works — for full server integration, install the app via the http installer' + altSuffix;
        }
        return '';
    };

    window.__serverDialogTest = function(url) {
        if (!url) return;
        var t0 = Date.now();
        toast('Checking ' + url + ' …', true);
        RT.probeServer(url, function(res) {
            if (res.reachable) {
                toast('✓ Streaming server reachable (' + res.note + ', ' + (Date.now() - t0) + ' ms)');
                return;
            }
            heartbeatOk(url, function(ok) {
                if (ok) {
                    toast('✓ Streaming server reachable (heartbeat, ' + (Date.now() - t0) + ' ms)');
                    return;
                }
                var alt = window.location.protocol === 'https:' ? window.__toStremioHttpsUrl(url) : null;
                if (alt) {
                    // Same server, https address: switch to it when it answers.
                    RT.probeServer(alt, function(res2) {
                        if (res2.reachable) {
                            window.__serverUrl.set(alt);
                            toast('✓ Connected to the streaming server over https (' + res2.note + ')');
                        } else notVerified(res);
                    }, TEST_TIMEOUT_MS * 2);
                    return;
                }
                notVerified(res);
            });
            function notVerified(res) {
                var hint = window.__mixedContentHint(window.location.protocol, url);
                toast('⚠ Could not verify ' + url + ' (' + res.note + '). The address is saved and will be retried.' + hint);
            }
        }, TEST_TIMEOUT_MS);
    };

    // ── Auto-Detect (called by the "Auto-Detect" button in the native
    // dialog). Fills the dialog's field with the winner via input.value —
    // the VIDAA keyboard fix (platform/keyboard-fix.js) fires the synthetic
    // input event, so the dialog's local value mirrors it; the user still
    // presses Confirm. ──
    var activeScan = null;
    window.__serverDialogAutoDetect = function(opts) {
        if (activeScan) { activeScan.cancel(); return; }
        toast('Scanning the local network for a Stremio server …', true);
        activeScan = window.__autoDetectStremioServer(opts || {}, function(p) {
            var label = p.subnet ? ' (' + p.subnet + ')' : '';
            toast('Scanning the local network for a Stremio server … ' + p.checked + '/' + p.total + label, true);
        }, function(res) {
            activeScan = null;
            if (res && res.url) {
                var filled = false;
                try {
                    var input = document.querySelector('input[type=text]');
                    if (input) { input.value = res.url; filled = true; }
                } catch (e) {}
                toast(filled
                    ? '✓ Found streaming server at ' + res.url + ' (' + res.note + ') — press Confirm to save'
                    : '✓ Found streaming server at ' + res.url + ' (' + res.note + ') — type this address and confirm');
            } else {
                toast('No Stremio server found on the network. Make sure Stremio is running on a device on the same Wi-Fi.');
            }
        });
    };
})();
