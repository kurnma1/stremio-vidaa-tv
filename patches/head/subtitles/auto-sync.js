// ═══════════════════════════════════════════════════════════
// Subtitle auto-sync
// ═══════════════════════════════════════════════════════════
// Addon subtitles are often timed for another copy of the film and run
// early or late by a fixed amount. This lines the selected addon subtitle up
// against a REFERENCE subtitle that is already in sync with the file being
// played, then sets the player's own subtitle delay (the same setting the
// delay stepper and tap-to-sync use).
//
// The reference (any language, only timings are used) is looked for in the
// subtitle lists of OpenSubtitles and the installed subtitle addons:
//   1. a subtitle OpenSubtitles matched to this exact file by its video
//      hash ("m":"h") — trusted;
//   2. otherwise a subtitle whose release name matches the name of the
//      playing file (same release group and source) — likely, labelled as
//      such. It may be the selected subtitle itself, which then stays put.
//   3. on the button press only, a guess: when at least three subtitles
//      made for the same kind of source (BluRay, WEB, DVD) give the same
//      answer. Labelled as a guess.
// With none of these, nothing is changed and the toast says so.
//
// Matching: every pair of line starts (reference, selected) closer than
// two minutes votes for their time difference; a real offset shows up as a
// sharp peak. The peak must be clear or nothing is applied. A subtitle made
// for a different playback speed (25 fps vs 23.976 fps) drifts steadily, so
// one delay cannot fix it: the same vote is taken with the subtitle's times
// stretched by the usual frame-rate ratios, and when one of those wins the
// loaded lines are re-timed in place before the delay is set.
//
// Runs from the player bar button (chunk edit in
// patches/chunk-edits/player.chunk.js.json), and by
// itself once per selected subtitle while its delay is still 0
// (Settings > Vidaa TV > Auto-Sync Subtitles). Only timing data is fetched;
// nothing is uploaded. Embedded subtitles are not covered.
(function() {
    'use strict';

    var RT = window.__vidaaRuntime;
    var log = RT.logger('sub-auto-sync');
    var LS_AUTO = 'stremio_sub_auto_sync';
    var OS_ADDON = 'https://opensubtitles-v3.strem.io';
    var WINDOW_MS = 120000;   // largest offset looked for
    var BIN_MS = 100;
    var MAX_REFS = 3;
    var MAX_SOURCE_REFS = 6;
    var SCALES = [
        { f: 1, label: '' },
        { f: 25 / 23.976, label: '23.976 fps' },
        { f: 23.976 / 25, label: '25 fps' },
        { f: 25 / 24, label: '24 fps' },
        { f: 24 / 25, label: '25 fps' }
    ];

    function autoEnabled() {
        return RT.store.getBool(LS_AUTO, true);
    }

    function toast(text, ms) {
        try { window.__vidaaUI.toastCenter(text, { ms: ms || 3000 }); } catch (e) {}
    }

    // ── timings ─────────────────────────────────────────────────────
    // Line start times (ms, ascending) from SRT or WebVTT text.
    function parseStarts(text) {
        var out = [];
        var re = /(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->/g;
        var m;
        while ((m = re.exec(String(text || ''))) !== null) {
            var frac = m[4];
            while (frac.length < 3) frac += '0';
            out.push((parseInt(m[1] || '0', 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10)) * 1000 + parseInt(frac, 10));
        }
        out.sort(function(a, b) { return a - b; });
        return out;
    }

    // Line start times from the player's parsed cue index
    // ({ times: [ms…], <ms>: [{startTime, endTime, text}] }).
    function cueStarts(cues) {
        var out = [];
        if (!cues || !cues.times) return out;
        for (var i = 0; i < cues.times.length; i++) {
            var at = cues.times[i], list = cues[at] || [];
            for (var j = 0; j < list.length; j++) {
                if (list[j].startTime === at) { out.push(at); break; }
            }
        }
        out.sort(function(a, b) { return a - b; });
        return out;
    }

    // Votes for (ref - sub*scale) over every pair closer than WINDOW_MS.
    // Returns the peak: { offset, votes, rival } where rival is the best
    // peak more than 1.5 s away from it.
    function vote(sub, ref, scale) {
        var nBins = Math.floor(2 * WINDOW_MS / BIN_MS) + 1;
        var hist = new Array(nBins);
        var i, j, lo = 0;
        for (i = 0; i < nBins; i++) hist[i] = 0;
        for (i = 0; i < sub.length; i++) {
            var s = sub[i] * scale;
            while (lo < ref.length && ref[lo] < s - WINDOW_MS) lo++;
            for (j = lo; j < ref.length && ref[j] <= s + WINDOW_MS; j++) {
                hist[Math.round((ref[j] - s + WINDOW_MS) / BIN_MS)]++;
            }
        }
        // A line start lands within a few hundred ms across translations,
        // so score a 5-bin (±200 ms) neighbourhood.
        var best = -1, bestScore = -1, sm = new Array(nBins);
        for (i = 0; i < nBins; i++) {
            var sum = 0;
            for (j = i - 2; j <= i + 2; j++) if (j >= 0 && j < nBins) sum += hist[j];
            sm[i] = sum;
            if (sum > bestScore) { bestScore = sum; best = i; }
        }
        var rival = 0, guard = Math.round(1500 / BIN_MS);
        for (i = 0; i < nBins; i++) {
            if (Math.abs(i - best) > guard && sm[i] > rival) rival = sm[i];
        }
        return { bin: best, votes: bestScore, rival: rival };
    }

    // Median of (ref - sub*scale) over the pairs that voted for the peak.
    function refine(sub, ref, scale, centre) {
        var diffs = [], lo = 0;
        for (var i = 0; i < sub.length; i++) {
            var s = sub[i] * scale;
            while (lo < ref.length && ref[lo] < s + centre - 250) lo++;
            for (var j = lo; j < ref.length && ref[j] <= s + centre + 250; j++) diffs.push(ref[j] - s);
        }
        if (!diffs.length) return centre;
        diffs.sort(function(a, b) { return a - b; });
        return diffs[Math.floor(diffs.length / 2)];
    }

    // The delay (ms) that lines `sub` up with `ref`, or a reason it cannot.
    // Pure, for tests. → { ok, delay, votes, share, scale, reason }
    function solve(sub, ref) {
        if (!sub || !ref || sub.length < 30 || ref.length < 30) {
            return { ok: false, reason: 'too-few-lines' };
        }
        var best = null;
        for (var k = 0; k < SCALES.length; k++) {
            var v = vote(sub, ref, SCALES[k].f);
            v.scale = SCALES[k];
            if (!best || v.votes > best.votes) best = v;
        }
        var smaller = Math.min(sub.length, ref.length);
        var share = best.votes / smaller;
        var out = { votes: best.votes, rival: best.rival, share: share, scale: best.scale.f };
        if (share < 0.2 || best.votes < 25 || best.votes < best.rival * 1.6) {
            out.ok = false; out.reason = 'no-clear-match';
            return out;
        }
        var centre = best.bin * BIN_MS - WINDOW_MS;
        out.ok = true;
        out.speedLabel = best.scale.label;
        out.delay = Math.round(refine(sub, ref, best.scale.f, centre) / 25) * 25;
        return out;
    }

    // Multiplies every time in the player's cue index by `scale`, in place
    // (the renderer keeps a reference to this object). The index is rebuilt
    // the way the parser builds it: one entry per line start and end, each
    // listing the lines showing from that moment.
    function retime(cues, scale) {
        if (!cues || !cues.times || scale === 1) return 0;
        var seen = [], i, j;
        for (i = 0; i < cues.times.length; i++) {
            var list = cues[cues.times[i]] || [];
            for (j = 0; j < list.length; j++) if (seen.indexOf(list[j]) === -1) seen.push(list[j]);
            delete cues[cues.times[i]];
        }
        var marks = {};
        for (i = 0; i < seen.length; i++) {
            seen[i].startTime = Math.round(seen[i].startTime * scale);
            seen[i].endTime = Math.round(seen[i].endTime * scale);
            marks[seen[i].startTime] = true;
            marks[seen[i].endTime] = true;
        }
        var times = Object.keys(marks).map(function(k) { return parseInt(k, 10); })
            .sort(function(a, b) { return a - b; });
        for (i = 0; i < times.length; i++) cues[times[i]] = [];
        for (i = 0; i < seen.length; i++) {
            for (j = 0; j < times.length; j++) {
                if (times[j] === seen[i].startTime || (times[j] > seen[i].startTime && times[j] < seen[i].endTime)) cues[times[j]].push(seen[i]);
            }
        }
        for (i = 0; i < times.length; i++) {
            cues[times[i]].sort(function(a, b) { return a.startTime - b.startTime || a.endTime - b.endTime; });
        }
        cues.times.length = 0;
        for (i = 0; i < times.length; i++) cues.times.push(times[i]);
        return seen.length;
    }

    // ── reference lookup ────────────────────────────────────────────
    function tokens(name) {
        return String(name || '').toLowerCase().replace(/\.(mkv|mp4|avi|srt|ass|vtt|sub)$/i, '')
            .split(/[^a-z0-9]+/).filter(function(t) { return t.length > 1; });
    }

    var SOURCES = ['bluray', 'bdrip', 'brrip', 'bdremux', 'remux', 'webrip', 'web', 'webdl', 'hdtv', 'dvdrip', 'dvd', 'hdrip', 'hdcam', 'cam', 'ts', 'telesync'];
    var WEB_TAGS = ['amzn', 'nf', 'dsnp', 'hmax', 'atvp', 'hulu', 'itunes', 'max', 'pcok'];

    function sourceOf(toks) {
        for (var i = 0; i < toks.length; i++) {
            var t = toks[i];
            if (t === 'dl' && i > 0 && toks[i - 1] === 'web') return 'web';
            if (t === 'ray' && i > 0 && toks[i - 1] === 'blu') return 'bluray';
            if (WEB_TAGS.indexOf(t) !== -1) return 'web';
            if (t === 'dvd') return 'dvdrip';
            if (SOURCES.indexOf(t) !== -1) {
                if (t === 'webdl' || t === 'webrip') return 'web';
                if (t === 'bdrip' || t === 'brrip' || t === 'bdremux' || t === 'remux') return 'bluray';
                if (t === 'cam' || t === 'ts' || t === 'telesync') return 'hdcam';
                return t;
            }
        }
        return null;
    }

    var GENERIC = ['x264', 'x265', 'h264', 'h265', 'hevc', 'avc', 'xvid', 'divx', 'aac', 'ac3', 'dts', 'ddp5', 'dd5', 'atmos', 'hdr', 'hdr10', '10bit', 'proper', 'repack', 'extended', 'internal', 'multi', 'dual', 'subs', 'heb', 'eng', 'mkv', 'mp4', 'avi'];

    function isGroup(t) {
        return t.length >= 3 && !/^\d+p?$/.test(t) && GENERIC.indexOf(t) === -1 && SOURCES.indexOf(t) === -1;
    }

    function yearOf(toks) {
        for (var i = toks.length - 1; i >= 0; i--) if (/^(19|20)\d\d$/.test(toks[i])) return toks[i];
        return null;
    }

    // How well a subtitle's release name matches the playing file name:
    // 2 = same release group and same source, 1 = same group, 0 = no.
    // The group is the last word of a release name ("…x264-GROUP"); a site
    // tag may follow it, so the last two words of each side are compared.
    function releaseMatch(fileName, subName) {
        var a = tokens(String(fileName || '').replace(/^\s*\[[^\]]*\]\s*/, ''));
        var b = tokens(String(subName || '').replace(/^\s*\[[^\]]*\]\s*/, ''));
        if (a.length < 4 || b.length < 4) return 0;
        var ya = yearOf(a), yb = yearOf(b);
        if (ya && yb && ya !== yb) return 0;
        var tailA = a.slice(-2), tailB = b.slice(-2), same = false;
        var gA = a[a.length - 1], gB = b[b.length - 1];
        if (isGroup(gB) && tailA.indexOf(gB) !== -1) same = true;
        if (isGroup(gA) && tailB.indexOf(gA) !== -1) same = true;
        if (!same) return 0;
        var sa = sourceOf(a), sb = sourceOf(b);
        return (sa && sa === sb) ? 2 : 1;
    }

    // Picks reference candidates from addon subtitle lists.
    // `names` are the names the playing file is known by.
    // → [{ url, lang, kind: 'hash' | 'name' }], best first. Pure, for tests.
    function pickReferences(list, names) {
        if (typeof names === 'string') names = [names];
        names = names || [];
        var hash = [], name = [], seen = {};
        for (var i = 0; i < (list || []).length; i++) {
            var s = list[i];
            if (!s || typeof s.url !== 'string' || seen[s.url]) continue;
            seen[s.url] = true;
            if (s.m === 'h') { hash.push({ url: s.url, lang: s.lang, kind: 'hash', rank: s.lang === 'eng' ? 1 : 0 }); continue; }
            var labels = [s.movieReleaseName, s.subtitleFileName, s.filename, s.title, s.name, s.id], r = 0;
            for (var n = 0; n < names.length; n++) {
                for (var l = 0; l < labels.length; l++) {
                    if (typeof labels[l] === 'string') r = Math.max(r, releaseMatch(names[n], labels[l]));
                }
            }
            if (r === 2) name.push({ url: s.url, lang: s.lang, kind: 'name', rank: 0 });
        }
        hash.sort(function(a, b) { return b.rank - a.rank; });
        return (hash.length ? hash : name).slice(0, MAX_REFS);
    }

    function sourceOfNames(names) {
        for (var i = 0; i < (names || []).length; i++) {
            var src = sourceOf(tokens(names[i]));
            if (src) return src;
        }
        return null;
    }

    // Looser candidates: subtitles made for the same kind of source as the
    // playing file (BluRay, WEB, DVD…). One of them proves nothing, so they
    // are only used when several agree (see solveByAgreement).
    // → [{ url, lang, kind: 'source' }]. Pure, for tests.
    function pickBySource(list, names) {
        var want = sourceOfNames(names), out = [], seen = {};
        if (!want) return out;
        for (var i = 0; i < (list || []).length; i++) {
            var s = list[i];
            if (!s || typeof s.url !== 'string' || seen[s.url]) continue;
            seen[s.url] = true;
            var labels = [s.movieReleaseName, s.subtitleFileName, s.filename, s.title, s.name, s.id], hit = false;
            for (var l = 0; l < labels.length; l++) {
                if (typeof labels[l] === 'string' && sourceOf(tokens(labels[l])) === want) hit = true;
            }
            if (hit) out.push({ url: s.url, lang: s.lang, kind: 'source' });
        }
        return out.slice(0, MAX_SOURCE_REFS);
    }

    // What is playing: { type, id, hash, size, filename, names } from the core.
    function videoFacts() {
        if (!(RT.core && RT.core.getState)) return Promise.resolve(null);
        return RT.core.getState('player').then(function(state) {
            var f = { type: null, id: null, hash: null, size: null, filename: null, names: [] };
            try {
                var sel = (state && state.selected) || {};
                var path = sel.subtitlesPath || (sel.streamRequest && sel.streamRequest.path) || null;
                if (path) { f.type = path.type || null; f.id = path.id || null; }
                var vp = state && state.videoParams;
                if (vp) { f.hash = vp.hash || null; f.size = vp.size || null; f.filename = vp.filename || null; }
                var stream = (state && state.stream) || sel.stream;
                var bh = stream && stream.behaviorHints;
                if (bh) {
                    if (!f.hash && bh.videoHash) f.hash = bh.videoHash;
                    if (!f.size && isFinite(bh.videoSize)) f.size = bh.videoSize;
                    if (!f.filename && bh.filename) f.filename = bh.filename;
                }
                if (f.filename) f.names.push(f.filename);
                // Addons also put the release and file name in the stream text.
                var text = stream ? [stream.description, stream.title, stream.name].join('\n') : '';
                var lines = text.split('\n');
                for (var i = 0; i < lines.length && f.names.length < 8; i++) {
                    var line = lines[i].replace(/[^\x20-\x7e]/g, ' ').trim();
                    if (line.length >= 12 && /[.\-_ ]/.test(line)) f.names.push(line);
                }
            } catch (e) {}
            if (!f.type || !f.id) {
                // #/player/:stream/:streamTransportUrl/:metaTransportUrl/:type/:id/:videoId?
                var seg = (window.location.hash || '').split('?')[0].split('/');
                if (seg.length >= 7) {
                    try {
                        f.type = decodeURIComponent(seg[5]);
                        f.id = decodeURIComponent(seg[7] || seg[6]);
                    } catch (e2) {}
                }
            }
            return f;
        }).catch(function() { return null; });
    }

    // Subtitle addons the user has installed, plus OpenSubtitles.
    function subtitleAddons() {
        var fallback = [OS_ADDON];
        if (!(RT.core && RT.core.getState)) return Promise.resolve(fallback);
        return RT.core.getState('ctx').then(function(c) {
            var out = [OS_ADDON];
            var addons = (c && c.profile && c.profile.addons) || [];
            for (var i = 0; i < addons.length && out.length < 6; i++) {
                var a = addons[i], res = (a && a.manifest && a.manifest.resources) || [], has = false;
                for (var j = 0; j < res.length; j++) {
                    if (res[j] === 'subtitles' || (res[j] && res[j].name === 'subtitles')) has = true;
                }
                var base = String((a && a.transportUrl) || '').replace(/\/manifest\.json$/, '');
                if (has && /^https:\/\//.test(base) && out.indexOf(base) === -1) out.push(base);
            }
            return out;
        }).catch(function() { return fallback; });
    }

    function listUrl(base, f) {
        var extra = [];
        if (f.hash) extra.push('videoHash=' + encodeURIComponent(f.hash));
        if (f.size) extra.push('videoSize=' + encodeURIComponent(f.size));
        if (f.filename) extra.push('filename=' + encodeURIComponent(f.filename));
        return base + '/subtitles/' + encodeURIComponent(f.type) + '/' + encodeURIComponent(f.id) +
            (extra.length ? '/' + extra.join('&') : '') + '.json';
    }

    // Every subtitle the addons list for this video (failures are skipped).
    function listSubtitles(f) {
        return subtitleAddons().then(function(bases) {
            return Promise.all(bases.map(function(base) {
                return fetch(listUrl(base, f)).then(function(r) { return r.json(); })
                    .then(function(d) { return (d && Array.isArray(d.subtitles)) ? d.subtitles : []; })
                    .catch(function() { return []; });
            }));
        }).then(function(lists) {
            return [].concat.apply([], lists);
        });
    }

    function fetchText(url) {
        return fetch(url).then(function(r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.text();
        });
    }

    // Tries the candidates in order and keeps the strongest clear match.
    function solveAgainst(sub, refs) {
        var best = null, i = 0;
        function next() {
            if (i >= refs.length) return Promise.resolve(best);
            var ref = refs[i++];
            return fetchText(ref.url).then(function(text) {
                var r = solve(sub, parseStarts(text));
                r.kind = ref.kind; r.lang = ref.lang;
                log('reference', ref.kind, ref.lang, JSON.stringify({ ok: r.ok, delay: r.delay, votes: r.votes, rival: r.rival, reason: r.reason }));
                if (r.ok && (!best || r.share > best.share)) best = r;
            }).catch(function(e) {
                log('reference fetch failed:', e && e.message);
            }).then(function() {
                // A trusted (hash) reference that matched clearly is enough.
                if (best && best.kind === 'hash') return best;
                return next();
            });
        }
        return next();
    }

    // Largest group of results that agree on speed and (within 0.4 s) on
    // delay. Pure, for tests. → { members: [...], delay } or null
    function agreement(results) {
        var best = null;
        for (var i = 0; i < results.length; i++) {
            var group = [];
            for (var j = 0; j < results.length; j++) {
                if (results[j].scale === results[i].scale && Math.abs(results[j].delay - results[i].delay) <= 400) group.push(results[j]);
            }
            if (!best || group.length > best.length) best = group;
        }
        // Labels are often wrong, so a guess needs three that agree and
        // at least two thirds of the candidates behind it.
        if (!best || best.length < 3 || best.length * 3 < results.length * 2) return null;
        var d = best.map(function(r) { return r.delay; }).sort(function(a, b) { return a - b; });
        return { members: best, delay: d[Math.floor(d.length / 2)] };
    }

    // Same-source candidates: used only when most of them give the same answer.
    function solveByAgreement(sub, refs) {
        return Promise.all(refs.map(function(ref) {
            return fetchText(ref.url).then(function(text) {
                var r = solve(sub, parseStarts(text));
                log('source reference', ref.lang, JSON.stringify({ ok: r.ok, delay: r.delay, scale: r.scale, reason: r.reason }));
                return r.ok ? r : null;
            }).catch(function() { return null; });
        })).then(function(all) {
            var ok = all.filter(Boolean);
            var a = agreement(ok);
            if (!a) return null;
            var r = a.members[0];
            return { ok: true, delay: a.delay, scale: r.scale, votes: r.votes, share: r.share, kind: 'source', agreed: a.members.length };
        });
    }

    // ── run ─────────────────────────────────────────────────────────
    var busy = false;

    // `quiet` is the automatic run: it says nothing unless it changed the delay.
    function run(quiet) {
        var st = window.__vidaaSubState;
        var set = window.__vidaaSetExtraSubDelay;
        if (!st || !st.cues || typeof set !== 'function') {
            if (!quiet) toast('Auto-sync needs an addon subtitle selected');
            return Promise.resolve(null);
        }
        if (busy) return Promise.resolve(null);
        busy = true;
        var cues = st.cues;
        var sub = cueStarts(cues);
        if (!quiet) toast('Syncing subtitles…', 1500);
        return videoFacts().then(function(f) {
            if (!f || !f.type || !f.id) return { ok: false, reason: 'no-video' };
            return listSubtitles(f).then(function(all) {
                var refs = pickReferences(all, f.names);
                log('references:', refs.length, refs.length ? refs[0].kind : '-', 'hash known:', !!f.hash);
                var file = f.names.length ? f.names[0] : null;
                function bySource(failReason) {
                    var loose = pickBySource(all, f.names);
                    log('same-source candidates:', loose.length, sourceOfNames(f.names));
                    // A guess: only on the button press, never by itself.
                    if (quiet || loose.length < 3) return { ok: false, reason: failReason, file: file, listed: all.length };
                    return solveByAgreement(sub, loose).then(function(r) {
                        return r || { ok: false, reason: failReason, file: file, listed: all.length };
                    });
                }
                if (!refs.length) return bySource(file ? 'no-reference' : 'no-name');
                return solveAgainst(sub, refs).then(function(r) { return r || bySource('no-clear-match'); });
            });
        }).catch(function(e) {
            log('auto-sync failed:', e && e.message);
            return { ok: false, reason: 'network' };
        }).then(function(r) {
            busy = false;
            // The subtitle was changed while this was working: drop it.
            if (!window.__vidaaSubState || window.__vidaaSubState.cues !== cues) return null;
            if (r.ok) {
                var now = window.__vidaaSubState.delay || 0;
                if (r.scale !== 1) retime(cues, r.scale);
                set(r.delay);
                // The automatic run stays silent when nothing had to move.
                if (quiet && r.scale === 1 && r.delay === now) return r;
                var sec = (r.delay / 1000).toFixed(2);
                toast('Subtitles synced: ' + (r.delay >= 0 ? '+' : '') + sec + ' s' +
                    (r.scale !== 1 ? '\n(speed corrected)' : '') +
                    (r.kind === 'name' ? '\n(matched by file name)' : '') +
                    (r.kind === 'source' ? '\n(a guess: ' + r.agreed + ' subtitles of the same source agree)' : ''), 3500);
                log('delay ->', r.delay, 'scale', r.scale, 'votes', r.votes, 'kind', r.kind);
            } else if (!quiet) {
                var why = {
                    'no-video': 'Auto-sync: could not identify this video',
                    'no-reference': 'Auto-sync: no subtitle matches this file.\nUse Red then Blue when a line is spoken.',
                    'no-name': 'Auto-sync: this stream does not tell its file name.\nUse Red then Blue when a line is spoken.',
                    'no-clear-match': 'Auto-sync: this subtitle does not line up.\nTry another subtitle.',
                    'too-few-lines': 'Auto-sync: this subtitle is too short to match',
                    'network': 'Auto-sync: could not load the subtitle lists'
                }[r.reason] || 'Auto-sync failed';
                if (r.file && (r.reason === 'no-reference' || r.reason === 'no-clear-match')) {
                    why += '\nFile: ' + (r.file.length > 60 ? r.file.slice(0, 59) + '…' : r.file) + ' (' + r.listed + ' subtitles checked)';
                }
                toast(why, 6000);
            }
            return r;
        });
    }

    // Automatic run: once per selected subtitle, and only while its delay is
    // still 0, so a delay set by hand or by tap-to-sync is never overwritten.
    var triedCues = null;
    RT.poll(function() {
        var st = window.__vidaaSubState;
        if (!st || !st.cues || st.cues === triedCues) return;
        if (st.time === null || !isFinite(st.time)) return;
        triedCues = st.cues;
        if (!autoEnabled()) return;
        if (typeof st.delay === 'number' && st.delay !== 0) return;
        run(true);
    }, 2000, { route: 'player', quiet: false });

    RT.onRegistryReady(function() {
        window.__registerVidaaSettingsItem({
            id: 'sub-auto-sync-toggle',
            type: 'toggle',
            label: 'Auto-Sync Subtitles',
            description: 'When an addon subtitle is selected, line it up with a subtitle that OpenSubtitles matched to this video and set the subtitle delay. The player bar button runs it on demand.',
            lsKey: LS_AUTO,
            defaultValue: true,
            onToggle: function() {}
        });
    });

    window.__vidaaSubAutoSync = {
        run: run,
        solve: solve,
        retime: retime,
        parseStarts: parseStarts,
        cueStarts: cueStarts,
        pickReferences: pickReferences,
        pickBySource: pickBySource,
        agreement: agreement,
        releaseMatch: releaseMatch
    };
})();
