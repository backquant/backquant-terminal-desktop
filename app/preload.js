// Runs (sandboxed, no Node) before each page and frame of the app's windows. On the trading site only, it offers the
// page one wallet, "Your browser wallet", announced the standard way (EIP-6963). Its requests go to the app, which
// carries them to the trader's own browser wallet (wallet.js) and brings the answer back. Every other page gets
// nothing from here.

const { contextBridge, ipcRenderer } = require('electron');

const WALLET_ORIGIN = 'https://trade.backquant.com';

if (location.origin === WALLET_ORIGIN) {
  // The one call the page's world gets: a request, answered with { ok, result } or { ok: false, error }.
  contextBridge.exposeInMainWorld('__bqDesktopWallet', {
    request: (method, params) => ipcRenderer.invoke('bq-wallet:request', { method, params }),
  });

  contextBridge.executeInMainWorld({
    func: () => {
      const bridge = window.__bqDesktopWallet;
      if (!bridge || window.__bqDesktopWalletAnnounced) return;
      Object.defineProperty(window, '__bqDesktopWalletAnnounced', { value: true });
      const provider = Object.freeze({
        isBackQuantDesktop: true,
        async request(args) {
          const method = args && args.method;
          const params = args && args.params;
          const out = await bridge.request(method, params);
          if (out && out.ok) return out.result;
          const error = new Error((out && out.error && out.error.message) || 'Your browser wallet did not answer.');
          error.code = out && out.error && typeof out.error.code === 'number' ? out.error.code : -32603;
          throw error;
        },
        // The page is told nothing changed: each connect reads the accounts and the network afresh.
        on() { return provider; },
        removeListener() { return provider; },
      });
      const icon =
        'data:image/svg+xml;base64,' +
        btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#1b1b1e"/>' +
          '<rect x="7" y="10" width="18" height="13" rx="2" fill="none" stroke="#e8e8ea" stroke-width="2"/>' +
          '<path d="M19 16.5h6" stroke="#e8e8ea" stroke-width="2"/><path d="M10 10l9-3" stroke="#e8e8ea" stroke-width="2"/></svg>');
      const info = Object.freeze({ uuid: crypto.randomUUID(), name: 'Your browser wallet', icon, rdns: 'com.backquant.desktop' });
      const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
      window.addEventListener('eip6963:requestProvider', announce);
      announce();
    },
  });
}
