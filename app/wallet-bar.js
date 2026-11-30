// The app's "Waiting for your browser wallet" bar (main.js shows it while a wallet request waits): what is waiting,
// and the two ways out, Open the page again and Cancel.
window.walletBar.onState((state) => {
  document.getElementById('text').textContent = state.text;
});
document.getElementById('reopen').addEventListener('click', () => window.walletBar.reopen());
document.getElementById('cancel').addEventListener('click', () => window.walletBar.cancel());
