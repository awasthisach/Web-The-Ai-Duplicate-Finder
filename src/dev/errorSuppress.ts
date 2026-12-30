/* Suppress noisy non-app websocket errors from embedded previews in development only */
window.addEventListener('unhandledrejection', event => {
  if (event && event.reason) {
    const msg = String(event.reason.message || event.reason);
    if (
      msg.includes('send was called before connect') ||
      msg.includes('failed to connect to websocket')
    ) {
      console.warn('[Handled Preview WebSocket Warning]:', msg);
      event.preventDefault();
    }
  }
});

window.addEventListener('error', event => {
  if (event && event.message) {
    const msg = String(event.message);
    if (
      msg.includes('send was called before connect') ||
      msg.includes('failed to connect to websocket')
    ) {
      console.warn('[Handled Preview WebSocket Warning]:', msg);
      event.preventDefault();
    }
  }
});
