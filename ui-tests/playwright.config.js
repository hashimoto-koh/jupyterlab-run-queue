/**
 * Configuration for Playwright using default from @jupyterlab/galata
 */
const baseConfig = require('@jupyterlab/galata/lib/playwright-config');

// Never the port of a JupyterLab in use; jupyter_server_test_config.py reads it too.
const port = process.env.JUPYTER_UI_TEST_PORT ?? '18888';
const baseURL = `http://localhost:${port}`;

module.exports = {
  ...baseConfig,
  // One kernel server for all of them.
  workers: 1,
  use: {
    ...baseConfig.use,
    baseURL,
    // For the requests of the tests; the pages log in.
    extraHTTPHeaders: process.env.JUPYTER_UI_TEST_AUTH
      ? { Authorization: 'token ui-test-token' }
      : {},
    // They would keep the code and the outputs of the notebooks.
    trace: 'off',
    video: 'off',
    screenshot: 'off'
  },
  webServer: {
    command: 'jlpm start',
    url: `${baseURL}/lab`,
    timeout: 120 * 1000,
    reuseExistingServer: false
  }
};
