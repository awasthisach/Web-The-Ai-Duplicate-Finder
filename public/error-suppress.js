/* Suppress noisy non-app websocket errors and transient fetch failures */
window.addEventListener('unhandledrejection', function (event) {
  if (event && event.reason) {
    var msg = String(event.reason.message || event.reason);
    if (
      msg.includes('send was called before connect') ||
      msg.includes('failed to connect to websocket') ||
      msg.includes('Failed to fetch') ||
      msg.includes('NetworkError') ||
      msg.includes('Load failed')
    ) {
      console.warn('[Handled Background Network Warning]:', msg);
      event.preventDefault();
    }
  }
});
window.addEventListener('error', function (event) {
  if (event && event.message) {
    var msg = String(event.message);
    if (
      msg.includes('send was called before connect') ||
      msg.includes('failed to connect to websocket') ||
      msg.includes('Failed to fetch') ||
      msg.includes('NetworkError') ||
      msg.includes('Load failed')
    ) {
      console.warn('[Handled Background Network Warning]:', msg);
      event.preventDefault();
    }
  }
});
