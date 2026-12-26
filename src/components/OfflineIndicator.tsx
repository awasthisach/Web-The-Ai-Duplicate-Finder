import React, { useState, useEffect } from 'react';
import { WifiOff, Wifi } from 'lucide-react';

interface OfflineIndicatorProps {
  cachedCount?: number;
}

export const OfflineIndicator: React.FC<OfflineIndicatorProps> = ({ cachedCount = 0 }) => {
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [showReconnected, setShowReconnected] = useState(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const handleOnline = () => {
      setIsOnline(true);
      setShowReconnected(true);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setShowReconnected(false), 3000);
    };
    const handleOffline = () => {
      setIsOnline(false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  if (isOnline && !showReconnected) return null;

  return (
    <div className="fixed bottom-4 left-4 z-50 animate-in slide-in-from-bottom-3 duration-200">
      {!isOnline ? (
        <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-amber-500 text-amber-950 font-bold text-xs shadow-lg">
          <WifiOff className="w-3.5 h-3.5" />
          <span>
            {cachedCount > 0
              ? `Offline mode active (${cachedCount} cached file(s) available)`
              : 'Offline mode active (no cached files saved yet)'}
          </span>
        </div>
      ) : (
        <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-emerald-600 text-white font-bold text-xs shadow-lg">
          <Wifi className="w-3.5 h-3.5" />
          <span>Connection restored</span>
        </div>
      )}
    </div>
  );
};
