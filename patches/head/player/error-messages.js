// Enhanced error messages for TV users
(function() {
    window.__STREMIO_ERROR_ENHANCER__ = function(err) {
        if (!err) return null;
        var msg = err.message || '';
        var code = err.code || 0;

        // Offers another version of the same title (player/next-source.js).
        if (window.__vidaaNextSource) window.__vidaaNextSource.onError(err);

        if (window.__DV_PROFILE7_DETECTED__ && window.__STREAM_INFO__ && window.__STREAM_INFO__.stallCheck) {
            return 'Dolby Vision stream (' + window.__DV_PROFILE7_DETECTED__ + ') failed to render. Try an MKV source or use a streaming server for transcoding.';
        }
        if (msg.indexOf('not supported') !== -1 || msg === 'MEDIA_ERR_SRC_NOT_SUPPORTED') {
            // The same error covers dead links, torrents without a server and
            // unsupported formats, so do not blame the codec.
            return 'The TV could not open this version. The link may be dead, it may be a torrent (they need a streaming server), or the TV does not support the file.';
        }
        if (msg === 'MEDIA_ERR_DECODE') {
            return 'Video decode error \u2014 the codec may not be compatible. Try a different source or enable transcoding.';
        }
        if (msg === 'MEDIA_ERR_NETWORK') {
            return 'Network error \u2014 check your connection and streaming server status.';
        }
        if (msg.indexOf('CONVERT_FAILED') !== -1 || msg.indexOf('transcode') !== -1 || msg.indexOf('Transcode') !== -1) {
            return 'Transcoding failed \u2014 verify your streaming server is running and accessible.';
        }
        return msg;
    };
})();
