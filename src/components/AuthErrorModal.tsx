import React, { useEffect, useRef } from 'react';
import { AlertCircle, Cloud, Sparkles, ExternalLink, X, RefreshCw, ShieldAlert } from 'lucide-react';
import { isAuthExpiredError } from '../lib/firebaseAuth';
import { canDismissModal, classifyAuthError } from '../lib/uiGuards';

interface AuthErrorModalProps {
  isOpen: boolean;
  onClose: () => void;
  errorMessage: string;
  onConnectDemoDrive: () => void;
  onRetrySignIn: () => void;
  onRetryWithGsi?: () => void;
  isLoading?: boolean;
}

export const AuthErrorModal: React.FC<AuthErrorModalProps> = ({
  isOpen,
  onClose,
  errorMessage,
  onConnectDemoDrive,
  onRetrySignIn,
  onRetryWithGsi,
  isLoading = false,
}) => {
  const onCloseRef = useRef(onClose);
  const isLoadingRef = useRef(isLoading);
  onCloseRef.current = onClose;
  isLoadingRef.current = isLoading;

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!canDismissModal(isLoadingRef.current)) return;
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const isTokenExpired = isAuthExpiredError(errorMessage);
  const { isUnauthorizedDomain, isPopupBlocked, isPopupClosed } = classifyAuthError(errorMessage);

  const handleRequestClose = () => {
    if (!canDismissModal(isLoading)) return;
    onClose();
  };

  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  const currentUrl = typeof window !== 'undefined' ? window.location.href : '';

  return (
    <div
      id="auth-error-modal-backdrop"
      className="fixed inset-0 z-[99999] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 sm:p-6 animate-in fade-in duration-200"
      onClick={handleRequestClose}
    >
      <div
        id="auth-error-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="auth-error-modal-title"
        className="w-full max-w-lg rounded-3xl bg-zinc-900 border border-zinc-700/80 shadow-2xl p-5 sm:p-7 text-zinc-100 space-y-4 sm:space-y-5 max-h-[90vh] overflow-y-auto animate-in zoom-in-95 duration-200"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-3 rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-400 shrink-0">
              <ShieldAlert className="w-6 h-6" />
            </div>
            <div>
              <h3 id="auth-error-modal-title" className="text-base sm:text-lg font-bold text-white tracking-tight">
                Google Sign-In स्थिति (Status)
              </h3>
              <p className="text-xs text-zinc-400 mt-0.5">
                Google Drive सुरक्षा प्रमाणीकरण संदेश
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isLoading}
            onClick={handleRequestClose}
            aria-label="Close"
            className="p-2 rounded-xl text-zinc-400 hover:text-white hover:bg-zinc-800 transition cursor-pointer disabled:opacity-50"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Error Details Box */}
        <div className="rounded-2xl p-4 bg-zinc-950/80 border border-zinc-800 text-xs space-y-2">
          <div className="flex items-center gap-2 text-amber-400 font-semibold">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>ब्राउज़र/क्लाउड रिस्पॉन्स:</span>
          </div>
          <p className="text-zinc-300 font-mono text-[11px] break-words leading-relaxed">
            {errorMessage || 'Unable to complete Google OAuth authentication'}
          </p>
        </div>

        {/* Hindi & English Guidance based on error */}
        <div className="text-xs text-zinc-300 space-y-2.5 leading-relaxed bg-blue-950/30 border border-blue-900/40 p-4 rounded-2xl">
          {isTokenExpired ? (
            <>
              <p className="font-semibold text-blue-300">
                Google Drive सत्र समाप्त हो गया (Session Expired / 401):
              </p>
              <p className="text-zinc-300">
                आपका OAuth access token पुराना या अमान्य हो गया है, इसलिए पुराना token साफ़ कर दिया गया है। अपनी असली Drive फ़ाइलें Sync और Move करने के लिए नीचे{' '}
                <span className="text-white font-semibold">Direct Google Identity (GIS) से साइन इन करें</span> बटन दबाएँ।
              </p>
            </>
          ) : isUnauthorizedDomain ? (
            <>
              <p className="font-semibold text-blue-300">
                डोमेन ऑथराइजेशन की आवश्यकता (Domain Authorization):
              </p>
              <p className="text-zinc-300">
                Google सुरक्षा कारणों से इस डेवलपमेंट लिंक को नहीं पहचान पा रहा है। Google Cloud Console में OAuth 2.0 Client IDs सेटिंग के <span className="text-white font-semibold">Authorized JavaScript origins</span> में यह लिंक जोड़ें:{' '}
                <code className="text-blue-300 bg-blue-950 px-1 py-0.5 rounded font-mono break-all">
                  {currentOrigin || 'https://your-app-origin'}
                </code>
              </p>
            </>
          ) : isPopupBlocked ? (
            <>
              <p className="font-semibold text-blue-300">
                पॉपअप विंडो ब्लॉक हो गई (Popup Blocked):
              </p>
              <p className="text-zinc-300">
                आपके ब्राउज़र या एम्बेडेड प्रीव्यू ने Google Sign-In पॉपअप विंडो को रोक दिया है। इस साइट के लिए पॉपअप की अनुमति (Allow popups) दें, या ऐप को नीचे दिए बटन से नए टैब में खोलकर साइन इन करें।
              </p>
            </>
          ) : isPopupClosed ? (
            <>
              <p className="font-semibold text-blue-300">
                साइन-इन विंडो बंद हो गई (Sign-In Cancelled):
              </p>
              <p className="text-zinc-300">
                साइन-इन पूरा होने से पहले पॉपअप बंद हो गया। जारी रखने के लिए नीचे दोबारा साइन इन करें।
              </p>
            </>
          ) : (
            <p className="text-zinc-300">
              Google Drive OAuth सेवा से जुड़ने में समस्या आई है। आप सीधे डेमो मोड से सारे फ़ीचर्स तुरंत टेस्ट कर सकते हैं या दोबारा साइन इन का प्रयास कर सकते हैं।
            </p>
          )}
        </div>

        {/* Primary Action Buttons */}
        <div className="space-y-2.5 pt-1">
          {/* When token expired, promote GIS sign-in as the primary action */}
          {isTokenExpired && onRetryWithGsi && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onRetryWithGsi();
              }}
              disabled={isLoading}
              className="w-full flex items-center justify-center gap-2.5 px-5 py-3.5 rounded-2xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-bold text-xs sm:text-sm shadow-lg shadow-blue-600/25 transition cursor-pointer disabled:opacity-60"
            >
              <Cloud className="w-4 h-4 shrink-0" />
              <span>Direct Google Identity (GIS) से साइन इन करें</span>
            </button>
          )}

          {/* Open in New Tab when popup is blocked (safe anchor, no window.open) */}
          {isPopupBlocked && currentUrl && (
            <a
              href={currentUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full flex items-center justify-center gap-2 px-4 py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow-lg shadow-emerald-600/20 transition"
            >
              <ExternalLink className="w-4 h-4 shrink-0" />
              <span>नए टैब में खोलें (Open in New Tab to Sign In)</span>
            </a>
          )}

          {/* 1-Click Demo Drive Connect */}
          <button
            type="button"
            onClick={() => {
              onConnectDemoDrive();
              onClose();
            }}
            className={`w-full flex items-center justify-center gap-2.5 px-5 py-3 rounded-2xl font-bold text-xs sm:text-sm transition cursor-pointer ${
              isTokenExpired
                ? 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700'
                : 'py-3.5 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white shadow-lg shadow-blue-600/25'
            }`}
          >
            <Sparkles className="w-4 h-4 text-amber-300 shrink-0" />
            <span>डेमो गूगल ड्राइव से कनेक्ट करें (Instant Demo Drive)</span>
          </button>

          {/* Direct GIS Sign-In button preserving user click gesture (secondary when not expired) */}
          {!isTokenExpired && onRetryWithGsi && (
            <button
              type="button"
              onClick={onRetryWithGsi}
              disabled={isLoading}
              className="w-full flex items-center justify-center gap-2 px-4 py-3 rounded-2xl bg-zinc-800 hover:bg-zinc-700 text-blue-300 font-semibold text-xs border border-blue-900/50 transition cursor-pointer disabled:opacity-60"
            >
              <Cloud className="w-4 h-4 shrink-0" />
              <span>Direct Google Identity (GIS) से साइन इन करें</span>
            </button>
          )}

          {/* Retry Button */}
          <button
            type="button"
            onClick={onRetrySignIn}
            disabled={isLoading}
            className="w-full flex items-center justify-center gap-2 px-4 py-3 rounded-2xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 font-semibold text-xs border border-zinc-700 transition cursor-pointer disabled:opacity-60"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin text-blue-400' : ''}`} />
            <span>पुनः Google Sign-In का प्रयास करें (Retry)</span>
          </button>
        </div>
      </div>
    </div>
  );
};
