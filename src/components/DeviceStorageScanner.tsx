import React, { useState, useMemo, useRef, useEffect } from 'react';
import { CheckCircle2, CheckSquare, Square, X } from 'lucide-react';
import { DeviceStorageFile, StorageSource, DriveFile, FileCategory } from '../types';
import { MOCK_DEVICE_FILES } from '../lib/deviceStorageMock';
import { formatBytes } from '../lib/driveApi';
import { mapMimeTypeToCategory } from '../lib/googleDriveService';
import { buildStableDeviceFileId } from '../lib/uiGuards';

interface DeviceStorageScannerProps {
  onImportToDrive: (file: DriveFile) => void;
}

export const DeviceStorageScanner: React.FC<DeviceStorageScannerProps> = ({
  onImportToDrive,
}) => {
  const [deviceFiles, setDeviceFiles] = useState<DeviceStorageFile[]>(MOCK_DEVICE_FILES);
  const [isScanning, setIsScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState(0);
  const [scanCurrentItem, setScanCurrentItem] = useState('');
  const [activeSourceFilter, setActiveSourceFilter] = useState<'all' | StorageSource>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedFileIds, setSelectedFileIds] = useState<Set<string>>(new Set());
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const phoneFolderInputRef = useRef<HTMLInputElement>(null);
  const sdFolderInputRef = useRef<HTMLInputElement>(null);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scanTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const deviceFilesCountRef = useRef<number>(deviceFiles.length);

  useEffect(() => {
    deviceFilesCountRef.current = deviceFiles.length;
  }, [deviceFiles.length]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (scanTimerRef.current) clearInterval(scanTimerRef.current);
    };
  }, []);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToastMessage(null), 3500);
  };

  const filteredFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return deviceFiles.filter(f => {
      if (activeSourceFilter !== 'all' && f.source !== activeSourceFilter) return false;
      if (q) {
        return f.name.toLowerCase().includes(q) || f.path.toLowerCase().includes(q);
      }
      return true;
    });
  }, [deviceFiles, activeSourceFilter, searchQuery]);

  const selectedFiles = useMemo(
    () => deviceFiles.filter(f => selectedFileIds.has(f.id)),
    [deviceFiles, selectedFileIds]
  );

  const handleToggleSelect = (id: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setSelectedFileIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const handleDirectoryPicked = (e: React.ChangeEvent<HTMLInputElement>, source: StorageSource) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    const newFiles: DeviceStorageFile[] = [];
    for (let i = 0; i < fileList.length; i++) {
      const f = fileList[i];
      const cat: FileCategory = mapMimeTypeToCategory(f.type || '', f.name);
      const filePath = f.webkitRelativePath || `${source}/${f.name}`;
      newFiles.push({
        id: buildStableDeviceFileId(source, filePath, f.size, f.lastModified),
        name: f.name,
        path: filePath,
        source,
        size: f.size,
        mimeType: f.type || 'application/octet-stream',
        category: cat,
        lastModified: new Date(f.lastModified).toISOString(),
        isLargeFile: f.size > 25 * 1024 * 1024,
        isDuplicate: false,
        isCacheOrJunk: f.name.endsWith('.tmp') || f.name.endsWith('.log'),
        rawFileRef: f,
      });
    }
    setDeviceFiles(prev => {
      const existingIds = new Set(prev.map(item => item.id));
      const uniqueNew = newFiles.filter(item => !existingIds.has(item.id));
      const next = [...uniqueNew, ...prev];
      deviceFilesCountRef.current = next.length;
      return next;
    });
    showToast(`Indexed ${newFiles.length} files from picker (local metadata only)`);
    e.target.value = '';
  };

  const handleIndexLocally = (filesToIndex: DeviceStorageFile[]) => {
    for (const f of filesToIndex) {
      onImportToDrive({
        id: `drive-imported-${f.id}`,
        name: f.name,
        mimeType: f.mimeType,
        size: f.size,
        modifiedTime: f.lastModified,
        createdTime: f.lastModified,
        category: f.category,
        isOffline: false,
        isEncrypted: false,
        contentHash: '',
        tags: [f.source, f.category, 'local-index'],
        semanticSummary: `Local index only (not uploaded to Drive): ${f.path}`,
        starred: false,
      });
    }
    showToast(`Indexed ${filesToIndex.length} items locally (not uploaded to Google Drive — bytes stay on device).`);
  };

  const handleTriggerScan = () => {
    if (scanTimerRef.current) clearInterval(scanTimerRef.current);
    setIsScanning(true);
    setScanProgress(0);
    let step = 0;
    const steps = ['Scanning media...', 'Checking candidates...', 'Finalizing...'];
    scanTimerRef.current = setInterval(() => {
      step++;
      setScanProgress(Math.min(100, Math.round((step / steps.length) * 100)));
      setScanCurrentItem(steps[step - 1] || 'Done');
      if (step >= steps.length) {
        if (scanTimerRef.current) {
          clearInterval(scanTimerRef.current);
          scanTimerRef.current = null;
        }
        setIsScanning(false);
        showToast(`Scan complete: ${deviceFilesCountRef.current} mock/indexed files`);
      }
    }, 300);
  };

  return (
    <div className="space-y-6">
      {toastMessage && (
        <div className="fixed top-20 right-6 z-50 flex items-center gap-2.5 px-4 py-2.5 rounded-2xl bg-zinc-900 text-zinc-100 shadow-2xl text-xs font-semibold">
          <CheckCircle2 className="w-4 h-4 text-emerald-400" />
          <span>{toastMessage}</span>
          <button type="button" onClick={() => setToastMessage(null)}><X className="w-3.5 h-3.5" /></button>
        </div>
      )}

      <input type="file" ref={phoneFolderInputRef} {...({ webkitdirectory: '', directory: '' } as any)} multiple className="hidden"
        onChange={e => handleDirectoryPicked(e, 'phone_internal')} />
      <input type="file" ref={sdFolderInputRef} {...({ webkitdirectory: '', directory: '' } as any)} multiple className="hidden"
        onChange={e => handleDirectoryPicked(e, 'sd_card')} />

      <div className="rounded-2xl bg-zinc-900 text-white p-5 space-y-3">
        <h2 className="text-lg font-bold">Device Storage Scanner (demo)</h2>
        <p className="text-xs text-zinc-400">Mock + browser folder picker metadata. Does not modify device storage or upload bytes to Drive.</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={isScanning} onClick={handleTriggerScan}
            className="px-3 py-2 rounded-xl bg-blue-600 text-xs font-bold disabled:opacity-50">
            {isScanning ? `Scanning ${scanProgress}%` : 'Deep Scan (demo)'}
          </button>
          <button type="button" onClick={() => phoneFolderInputRef.current?.click()}
            className="px-3 py-2 rounded-xl bg-zinc-800 border border-zinc-700 text-xs font-semibold">Pick Phone Folder</button>
          <button type="button" onClick={() => sdFolderInputRef.current?.click()}
            className="px-3 py-2 rounded-xl bg-zinc-800 border border-zinc-700 text-xs font-semibold">Pick SD Folder</button>
        </div>
        {isScanning && <p className="text-xs text-blue-400">{scanCurrentItem}</p>}
      </div>

      <div className="flex flex-wrap gap-2 items-center">
        <input value={searchQuery} onChange={e => setSearchQuery(e.target.value)} placeholder="Filter files..."
          className="flex-1 min-w-[140px] px-3 py-2 rounded-xl border text-sm" />
        <select value={activeSourceFilter} onChange={e => setActiveSourceFilter(e.target.value as 'all' | StorageSource)}
          className="px-3 py-2 rounded-xl border text-xs">
          <option value="all">All sources</option>
          <option value="phone_internal">Phone</option>
          <option value="sd_card">SD</option>
        </select>
      </div>

      {selectedFiles.length > 0 && (
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="font-semibold">{selectedFiles.length} selected</span>
          <button type="button" className="px-2 py-1 rounded-lg border" onClick={() => handleIndexLocally(selectedFiles)}>Index locally</button>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {filteredFiles.map(f => (
          <div key={f.id} className="rounded-xl border p-3 flex gap-2 items-start bg-white dark:bg-zinc-900">
            <button type="button" onClick={e => handleToggleSelect(f.id, e)}>
              {selectedFileIds.has(f.id) ? <CheckSquare className="w-4 h-4 text-blue-600" /> : <Square className="w-4 h-4 text-zinc-400" />}
            </button>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold truncate">{f.name}</div>
              <div className="text-[10px] text-zinc-500">{formatBytes(f.size)} • {f.source} • {f.category}</div>
            </div>
          </div>
        ))}
      </div>

      {filteredFiles.length === 0 && (
        <p className="text-center text-sm text-zinc-500 py-8">No device files in list. Run demo scan or pick a folder.</p>
      )}
    </div>
  );
};
