export function downloadDiagnostics(): void {
  const info = {
    appName: 'Drive Semantic Search Web',
    timestamp: new Date().toISOString(),
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'Unknown',
    online: typeof navigator !== 'undefined' ? navigator.onLine : true,
    storageQuota: typeof navigator !== 'undefined' && (navigator as any).storage ? 'Available' : 'Unsupported',
    screen: typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : 'N/A',
  };

  const blob = new Blob([JSON.stringify(info, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `drive-search-diagnostics-${Date.now()}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
