/* Suppress noisy non-app websocket errors from embedded previews without hiding real network failures */
window.addEventListener('unhandledrejection', function (event) {
  if (event && event.reason) {
    var msg = String(event.reason.message || event.reason);
    if (
      msg.includes('send was called before connect') ||
      msg.includes('failed to connect to websocket')
    ) {
      console.warn('[Handled Preview WebSocket Warning]:', msg);
      event.preventDefault();
    }
  }
});
window.addEventListener('error', function (event) {
  if (event && event.message) {
    var msg = String(event.message);
    if (
      msg.includes('send was called before connect') ||
      msg.includes('failed to connect to websocket')
    ) {
      console.warn('[Handled Preview WebSocket Warning]:', msg);
      event.preventDefault();
    }
  }
});
