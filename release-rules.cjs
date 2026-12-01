const { version } = require('./package.json');

/** Before 1.0.0 a breaking change is a minor. From 1.0.0 the default rules apply. */
module.exports = version.startsWith('0.') ? [{ breaking: true, release: 'minor' }] : [];
