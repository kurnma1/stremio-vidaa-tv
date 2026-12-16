// ═══════════════════════════════════════════════════════════
// "Play another version" when a stream does not open
// ═══════════════════════════════════════════════════════════
// The player reports the same "not supported" error for very different
// things: a dead link, a torrent with no streaming server to fetch it, or a
// format the TV cannot decode. This names the likely one and offers, in a
// small dialog, to play the next version of the same title that this TV
// should be able to open, so nobody has to go back and guess.
//
// Nothing is switched without the viewer pressing the button. Versions that
// already failed are skipped until the app is restarted.
//
// The list of versions is the one the details screen loaded
// (meta_details), kept here because the player does not hold it. Called by
// player/error-messages.js, which the player runs to draw its error.
(function() {
    'use strict';

    var RT = window.__vidaaRuntime;
    var S = window.__vidaaStreams;
    var log = RT.logger('next-source');
    var MODAL_ID = 'vidaa-next-source';

    var cache = { id: null, streams: [] };
    var failed = {};

    function textOf(s) {
        var bh = (s && s.behaviorHints) || {};
        return (S.text(s || {}) + ' ' + (bh.filename || '')).toLowerCase();
    }

    function linkOf(s) {
        return (s && s.deepLinks && s.deepLinks.player) || null;
    }

    // '#/player/<stream>/…' → <stream>, decoded, so links compare equal
    // whatever their encoding.
    function streamKey(link) {
        var m = /#\/player\/([^\/?]+)/.exec(link || '');
        if (!m) return null;
        try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
    }

    // { type, metaId, videoId } of a player address, or null.
    function playing(hash) {
        var p = String(hash || '').split('?')[0].split('/');
        // #/player/:stream/:streamTransportUrl/:metaTransportUrl/:type/:id/:videoId?
        if (p[1] !== 'player' || p.length < 7) return null;
        try {
            return { type: decodeURIComponent(p[5]), metaId: decodeURIComponent(p[6]), videoId: p[7] ? decodeURIComponent(p[7]) : decodeURIComponent(p[6]) };
        } catch (e) { return null; }
    }

    function isTorrent(s) { return !!(s && s.infoHash && !s.url); }
    function isAv1(t) { return /\bav1\b/.test(t); }
    function isMp4Dv(t) { return S.isMp4(t) && /\bdv\b|dolby\s*vision|dovi/.test(t); }

    // Can this TV be expected to open it? Torrents need a streaming server.
    function playable(s, hasServer) {
        if (!linkOf(s) || s.externalUrl || s.ytId) return false;
        var t = textOf(s);
        if (isTorrent(s) && !hasServer) return false;
        if (!hasServer && (isAv1(t) || isMp4Dv(t))) return false;
        return !/4320p|\b8k\b/.test(t);
    }

    function score(s) {
        var t = textOf(s), n = 0, gb = S.parseSizeGB(t);
        if (/1080p/.test(t)) n += 3; else if (/720p/.test(t)) n += 2; else if (S.is4k(t)) n += 1;
        if (S.isH264(t)) n += 1;
        if (gb !== null && gb > 25) n -= 2;
        if (/\b(hd)?cam(rip)?\b|telesync|\bhdts\b/.test(t)) n -= 6;
        return n;
    }

    // The versions worth trying, best first; addon order breaks ties.
    // `tried` maps stream keys that already failed. Pure, for tests.
    function candidates(streams, tried, hasServer) {
        var out = [], seen = {};
        for (var i = 0; i < streams.length; i++) {
            var k = streamKey(linkOf(streams[i]));
            if (!k || tried[k] || seen[k] || !playable(streams[i], hasServer)) continue;
            seen[k] = true;
            out.push({ s: streams[i], n: score(streams[i]), i: i });
        }
        out.sort(function(a, b) { return b.n - a.n || a.i - b.i; });
        return out.map(function(c) { return c.s; });
    }

    // Why it most likely failed, in plain words. Pure, for tests.
    function reason(err, stream, hasServer) {
        var t = stream ? textOf(stream) : '';
        if (isTorrent(stream) && !hasServer) return 'This version is a torrent. The TV cannot play torrents without a streaming server.';
        if (isAv1(t)) return 'This version uses AV1 video, which most VIDAA TVs cannot play.';
        if (isMp4Dv(t)) return 'This version is Dolby Vision in MP4, which this TV cannot play.';
        if (err && err.code === 2) return 'The TV has no way to open this version. It is probably a torrent, which needs a streaming server.';
        return 'The TV could not open this version. The link may be dead, or the TV does not support the file.';
    }

    function currentStream() {
        var k = streamKey(window.location.hash);
        for (var i = 0; i < cache.streams.length; i++) {
            if (k && streamKey(linkOf(cache.streams[i])) === k) return cache.streams[i];
        }
        return null;
    }

    function describe(s) {
        var bh = s.behaviorHints || {};
        var line = bh.filename || String(s.description || s.title || s.name || '').split('\n')[0];
        line = line.replace(/\s+/g, ' ').trim();
        var gb = S.parseSizeGB(textOf(s));
        return (line.length > 70 ? line.slice(0, 69) + '…' : line) + (gb ? ' (' + gb.toFixed(1) + ' GB)' : '');
    }

    // Replace, not push: Back from the new version must not land on the
    // one that failed.
    function go(link) {
        var at = link.indexOf('#');
        window.location.replace(at === -1 ? link : link.slice(at));
    }

    function toDetail(at) {
        go('#/detail/' + encodeURIComponent(at.type) + '/' + encodeURIComponent(at.metaId) + '/' + encodeURIComponent(at.videoId));
    }

    // Looks for a Stremio server at home (only on the button press), connects
    // to it, and goes back to the versions, where torrents can now play.
    function findServer(at) {
        function say(text, sticky) { window.__vidaaUI.toastTop(text, { id: 'dv-server-toast', sticky: sticky }); }
        say('Looking for a Stremio server at home…', true);
        window.__autoDetectStremioServer({}, function(p) {
            say('Looking for a Stremio server at home… ' + p.checked + '/' + p.total, true);
        }, function(res) {
            if (!res || !res.url) {
                say('No Stremio server accepted this app. The computer must be on with Stremio open, “Enable remote HTTPS connections” on, and NO_CORS set to 1.');
                return;
            }
            window.__setStremioServerUrl(res.url);
            failed = {};
            say('✓ Connected to the Stremio server at ' + res.url.replace(/^https?:\/\//, '') + ' (' + res.note + '). Torrents can play now.');
            if (at) toDetail(at);
        });
    }

    function show(err, hash) {
        // Only for the version on screen, once.
        if (window.location.hash !== hash || document.getElementById(MODAL_ID)) return;
        var hasServer = RT.serverConfigured();
        var at = playing(hash);
        var sameTitle = at && cache.id === at.videoId;
        var list = sameTitle ? candidates(cache.streams, failed, hasServer) : [];
        var torrents = sameTitle ? cache.streams.filter(isTorrent).length : 0;
        var help = reason(err, currentStream(), hasServer);
        var buttons = [], m;

        if (list.length) {
            help += ' Next: ' + describe(list[0]);
            var next = window.__vidaaUI.button('Play another version (' + list.length + ' left)', { primary: true });
            next.onclick = function() {
                m.close();
                log('switching to', describe(list[0]));
                go(linkOf(list[0]));
            };
            buttons.push(next);
        } else if (sameTitle && torrents && !hasServer) {
            help += ' All other versions are torrents too (' + torrents + '). They need a streaming server or a debrid service.';
        } else if (sameTitle) {
            help += ' There is no other version left to try.';
        }
        if (torrents && !hasServer) {
            var find = window.__vidaaUI.button('Find my Stremio server');
            find.onclick = function() { m.close(); findServer(at); };
            buttons.push(find);
        }
        if (at) {
            var back = window.__vidaaUI.button('Show all versions');
            back.onclick = function() {
                m.close();
                toDetail(at);
            };
            buttons.push(back);
        }
        m = window.__vidaaUI.modal({ id: MODAL_ID, title: 'This version did not open', helpText: help, width: '760px', footerButtons: buttons });
        setTimeout(function() { try { (buttons[0] || m.closeBtn).focus(); } catch (e) {} }, 60);
    }

    // Called with the player's error each time it is drawn.
    var shownFor = null;
    window.addEventListener('hashchange', function() {
        shownFor = null;
        window.__vidaaUI.closeModal(MODAL_ID);
    });
    function onError(err) {
        var hash = window.location.hash;
        if (!RT.inPlayer() || shownFor === hash) return;
        shownFor = hash;
        var k = streamKey(hash);
        if (k) failed[k] = true;
        setTimeout(function() {
            try { show(err, hash); } catch (e) { log('dialog failed:', e && e.message); }
        }, 300);
    }

    if (RT.core && RT.core.onState) {
        RT.core.onState('meta_details', function(state) {
            var sel = state && state.selected, path = sel && sel.streamPath;
            var streams = S.fromMetaDetails(state);
            if (path && path.id && streams.length) cache = { id: path.id, streams: streams };
        });
    }

    window.__vidaaNextSource = {
        onError: onError, candidates: candidates, reason: reason, playing: playing, streamKey: streamKey,
        cached: function() { return cache; }
    };
})();
