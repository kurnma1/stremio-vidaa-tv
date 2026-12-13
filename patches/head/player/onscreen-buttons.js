// ═══════════════════════════════════════════════════════════
// On-screen player buttons: Video Fit and Stream Stats
// ═══════════════════════════════════════════════════════════
// The colour-button shortcuts (Green then Blue for Video Fit, Red for Stream
// Stats, Green for Server Health) have no on-screen equivalent, so they are
// invisible to anyone who does not know them, and unusable on remotes
// without colour keys. A chunk edit in patches/chunk-edits/player.chunk.js.json
// adds two buttons to the player's control bar that call this:
//
//   __vidaaBarButton('fit')    cycle Fit / Crop to fill / Stretch
//   __vidaaBarButton('stats')  toggle the stream stats overlay together with
//                              the server health card (status, latency)
(function() {
    'use strict';

    var log = window.__vidaaRuntime.logger('bar-buttons');

    function toast(msg) {
        try { window.__vidaaUI.toastCenter(msg, { ms: 1800 }); } catch (e) {}
    }

    window.__vidaaBarButton = function(kind) {
        try {
            if (kind === 'fit') {
                if (window.__vidaaVideoFit) window.__vidaaVideoFit.cycle();
            } else if (kind === 'stats') {
                var shown = window.__vidaaToggleStreamStats ? window.__vidaaToggleStreamStats() : null;
                if (shown === null) {
                    toast('Stream stats are off.\nTurn them on in Settings > Vidaa TV.');
                    return;
                }
                if (window.__vidaaShowServerHealth) window.__vidaaShowServerHealth(shown);
            }
        } catch (e) {
            log.error('bar button failed:', kind, e && e.message);
        }
    };
})();
