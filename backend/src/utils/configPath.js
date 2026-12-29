const fs = require('fs');
const path = require('path');

/** Maps /config/... (path inside the container) to the local config directory when running outside of it. */
module.exports = function configPath(file) {
    if (file.startsWith('/config/') && !fs.existsSync('/config')) {
        return path.join(__dirname, '../../../config', file.substring('/config/'.length));
    }
    return file;
};
