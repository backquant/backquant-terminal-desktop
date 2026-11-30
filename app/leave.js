// The terminal asks before its page closes while something of its own is running there (it says so in a browser
// with the browser's "Leave site?" box). Electron shows no box: it silently keeps the page, so Quit, Reload and an
// update's restart did nothing. The app asks instead, in the words of what the trader was doing.

const BODY =
  'Something in the terminal is still running in this window, such as an algo, a stop it is watching, a hedger ' +
  'or an order on its way.';

/** The question for leaving the page for `reason`: 'quit', 'update', or anything else (a reload or a new page). */
function leaveQuestion(reason, appName = 'BackQuant Terminal') {
  if (reason === 'quit') {
    return {
      message: `Quit ${appName}?`,
      detail: `${BODY} Quitting stops it.`,
      buttons: ['Quit Anyway', 'Cancel'],
    };
  }
  if (reason === 'update') {
    return {
      message: 'Install the update now?',
      detail: `${BODY} Installing restarts the app, which stops it. Choose Later to install it the next time you quit.`,
      buttons: ['Install and Restart', 'Later'],
    };
  }
  return {
    message: 'Leave this page?',
    detail: `${BODY} Reloading or leaving the page stops it until the terminal is open again.`,
    buttons: ['Leave Anyway', 'Cancel'],
  };
}

module.exports = { leaveQuestion };
