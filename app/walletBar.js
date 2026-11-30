// What the app's wallet bar says for the relay's status (wallet.js WalletRelay.status), and when it shows: a
// request the trader is waiting on, not a quick read of the network that a page already open answers at once.

/** The bar's words for `status`, or null when nothing is waiting. */
function barText(status) {
  if (!status) return null;
  if (status.opening) return 'Opening the BackQuant page in your browser for your wallet...';
  if (!status.pageOpen) return 'The wallet page in your browser is not open. Open it again, or cancel.';
  return 'Waiting for your browser wallet. Approve it on the BackQuant page in your browser.';
}

/** How long after a request starts the bar shows (a read answered at once never flashes it). */
function barDelayMs(status) {
  return status && status.method === 'eth_chainId' && status.pageOpen ? 1500 : 300;
}

module.exports = { barDelayMs, barText };
