// Windows update test builds (repro branch only): the real config, a test version, and a local update feed.
const base = require('../../electron-builder.config.js');
module.exports = {
  ...base,
  extraMetadata: { ...base.extraMetadata, version: process.env.TEST_VERSION },
  publish: [{ provider: 'generic', url: 'http://127.0.0.1:8765/' }],
  directories: { ...base.directories, output: process.env.TEST_OUT },
};
