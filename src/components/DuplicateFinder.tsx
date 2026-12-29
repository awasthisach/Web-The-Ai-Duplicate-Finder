import React, { useState, useMemo, useEffect, useRef, useId } from 'react';
import {
  Copy,
  FolderInput,
  CheckCircle,
  Check,
  FileText,
  RefreshCw,
  Info,
  ShieldCheck,
  SlidersHorizontal,
  ArrowUp,
  ArrowDown,
  Undo2,
  Eye,
  AlertTriangle,
  Wand2,
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  Cpu,
  Eraser,
  X,
  Lock,
} from 'lucide-react';
import { DriveFile, FolderItem } from '../types';
import {
  findDuplicates,
  countWorkspaceNativeFiles,
  getMovableDuplicateFileIds,
} from '../lib/duplicateEngine';
import { formatBytes, formatDate } from '../lib/driveApi';
import {
  KeepRules,
  DEFAULT_KEEP_RULES,
  KEEP_RULE_LABELS,
  normalizeKeepRules,
  autoSelectCopies,
  computeSimilarityScore,
  isPhotoFile,
  isPhotoGroup,
} from '../lib/keepRules';
import {
  EMBEDDING_MODELS,
  EmbeddingModelKey,
  EmbeddingProgressEvent,
  buildFileEmbeddingText,
  embeddingCacheKey,
  cosineSimilarityPercent,
  createEmbeddingWorkerClient,
  clearBrowserModelCache,
  EmbeddingWorkerClient,
} from '../lib/embeddingService';
import { loadAppState, saveAppState } from '../lib/appDb';

interface DuplicateFinderProps {
  files: DriveFile[];
  onMoveFiles: (filesToMove: DriveFile[]) => void;
  onVerifyHashes?: (fileIds: string[]) => Promise<void>;
  verifyBusy?: boolean;
  folders?: FolderItem[];
  rootLabel?: string;
  onMoveToFolder?: (fileIds: string[], targetFolderId: string | undefined) => Promise<string[] | void>;
  onUndoLastMove?: () => Promise<void>;
  canUndoMove?: boolean;
  undoBusy?: boolean;
  stuckUndoEntries?: Array<{ id: number; fileName: string; reason: string }>;
  onDismissStuckUndo?: (ids: number[]) => Promise<void>;
}

function formatFileSizeOrType(file: DriveFile): string {
  if (file.mimeType === 'application/vnd.google-apps.shortcut') {
    return 'Drive shortcut';
  }
  if (file.size === 0 && file.mimeType.startsWith('application/vnd.google-apps.')) {
    return 'Google Doc / Workspace';
  }
  return formatBytes(file.size);
}

function formatPhotoDimensions(file: DriveFile): string | null {
  const w = file.imageMediaMetadata?.width;
  const h = file.imageMediaMetadata?.height;
  if (typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0) {
    return `${w}×${h}`;
  }
  return null;
}

export const DuplicateFinder: React.FC<DuplicateFinderProps> = ({
  files,
  onMoveFiles,
  onVerifyHashes,
  verifyBusy,
  folders = [],
  rootLabel = 'Root (My Drive)',
  onMoveToFolder,
  onUndoLastMove,
  canUndoMove = false,
  undoBusy = false,
  stuckUndoEntries = [],
  onDismissStuckUndo,
}) => {
  const [selectedDuplicates, setSelectedDuplicates] = useState<Set<string>>(() => new Set());
  const [keepRules, setKeepRules] = useState<KeepRules>(DEFAULT_KEEP_RULES);
  const [rulesLoaded, setRulesLoaded] = useState(false);
  const [showRulesPanel, setShowRulesPanel] = useState(false);
  const [includeCandidatesInPreview, setIncludeCandidatesInPreview] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [autoSelectSummary, setAutoSelectSummary] = useState<string | null>(null);

  const [pendingMoveFiles, setPendingMoveFiles] = useState<DriveFile[]>([]);
  const [pendingBlockedLabels, setPendingBlockedLabels] = useState<string[]>([]);
  const [confirmTargetFolderId, setConfirmTargetFolderId] = useState<string>('');
  const [guardWarning, setGuardWarning] = useState<string | null>(null);

  const [neuralModelKey, setNeuralModelKey] = useState<EmbeddingModelKey>('multilingual');
  const [neuralVectors, setNeuralVectors] = useState<Record<string, number[]>>({});
  const [neuralBusy, setNeuralBusy] = useState(false);
  const [neuralProgress, setNeuralProgress] = useState<EmbeddingProgressEvent | null>(null);
  const [neuralStatus, setNeuralStatus] = useState<string | null>(null);
  const [neuralError, setNeuralError] = useState<string | null>(null);

  const workerClientRef = useRef<EmbeddingWorkerClient | null>(null);
  const confirmDialogRef = useRef<HTMLDialogElement | null>(null);
  const idPrefix = useId();
  const rulesPanelId = `${idPrefix}-keep-rules`;
  const keepFolderSelectId = `${idPrefix}-keep-folder`;
  const includeCandidatesId = `${idPrefix}-include-candidates`;
  const bestPhotoId = `${idPrefix}-best-photo`;
  const neuralModelSelectId = `${idPrefix}-neural-model`;
  const previewRegionId = `${idPrefix}-preview-panel`;
  const previewCaptionId = `${idPrefix}-preview-caption`;
  const confirmTitleId = `${idPrefix}-confirm-title`;
  const confirmTargetSelectId = `${idPrefix}-confirm-target`;

  useEffect(() => {
    return () => {
      workerClientRef.current?.terminate();
      workerClientRef.current = null;
    };
  }, []);

  const duplicateGroups = useMemo(() => findDuplicates(files), [files]);
  const workspaceNativeCount = useMemo(() => countWorkspaceNativeFiles(files), [files]);
  // PR #9 safety invariant: only checksum-confirmed duplicate groups may be selected or moved
  const confirmedFileIds = useMemo(
    () => getMovableDuplicateFileIds(duplicateGroups),
    [duplicateGroups]
  );

  const filesById = useMemo(() => {
    const map = new Map<string, DriveFile>();
    for (const f of files) map.set(f.id, f);
    return map;
  }, [files]);

  const confirmedGroupCount = useMemo(
    () => duplicateGroups.filter(g => g.confirmed).length,
    [duplicateGroups]
  );
  const candidateGroupCount = duplicateGroups.length - confirmedGroupCount;
  const activeModel = EMBEDDING_MODELS[neuralModelKey];

  const totalReclaimable = useMemo(
    () => duplicateGroups.reduce((acc, group) => acc + group.reclaimableSize, 0),
    [duplicateGroups]
  );

  // Hydrate persisted Keep rules from IndexedDB
  useEffect(() => {
    let active = true;
    loadAppState<KeepRules>('keepRules')
      .then(saved => {
        if (active && saved) {
          setKeepRules(normalizeKeepRules(saved));
        }
      })
      .catch(err => {
        console.warn('Failed to load keep rules from IndexedDB:', err);
      })
      .finally(() => {
        if (active) setRulesLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);

  // Persist Keep rules to IndexedDB (never localStorage)
  useEffect(() => {
    if (!rulesLoaded) return;
    saveAppState('keepRules', keepRules).catch(err => {
      console.warn('Failed to save keep rules to IndexedDB:', err);
    });
  }, [keepRules, rulesLoaded]);

  // Only checksum-confirmed groups may remain selected for moving
  useEffect(() => {
    setSelectedDuplicates(prev => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (confirmedFileIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [confirmedFileIds]);

  const previewPlan = useMemo(
    () =>
      autoSelectCopies(duplicateGroups, keepRules, {
        includeCandidates: includeCandidatesInPreview,
      }),
    [duplicateGroups, keepRules, includeCandidatesInPreview]
  );

  const keeperByGroup = useMemo(() => {
    const allPlans = autoSelectCopies(duplicateGroups, keepRules, { includeCandidates: true });
    const map = new Map<string, { keeperId: string; reason: string; isPhotoGroup: boolean }>();
    for (const entry of allPlans.plan) {
      map.set(entry.groupHash, {
        keeperId: entry.keeperId,
        reason: entry.keeperReason,
        isPhotoGroup: entry.isPhotoGroup,
      });
    }
    return map;
  }, [duplicateGroups, keepRules]);

  const groupByHash = useMemo(() => {
    const map = new Map<string, (typeof duplicateGroups)[number]>();
    for (const group of duplicateGroups) map.set(group.hash, group);
    return map;
  }, [duplicateGroups]);

  // Detect confirmed groups where the current manual selection would leave zero files in place
  const blockedManualGroups = useMemo(() => {
    const blocked: Array<{ hash: string; sampleName: string }> = [];
    if (selectedDuplicates.size === 0) return blocked;
    for (const group of duplicateGroups) {
      if (
        group.confirmed &&
        group.files.length > 0 &&
        group.files.every(f => selectedDuplicates.has(f.id))
      ) {
        blocked.push({
          hash: group.hash,
          sampleName: group.files[0].name,
        });
      }
    }
    return blocked;
  }, [duplicateGroups, selectedDuplicates]);

  // Open/close native <dialog> via showModal() for built-in inert backdrop, focus containment, and Esc
  useEffect(() => {
    const dialog = confirmDialogRef.current;
    if (!dialog) return;
    if (pendingMoveFiles.length > 0) {
      if (!dialog.open && typeof dialog.showModal === 'function') {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [pendingMoveFiles.length]);

  const moveRule = (index: number, delta: -1 | 1) => {
    setKeepRules(prev => {
      const nextIndex = index + delta;
      if (nextIndex < 0 || nextIndex >= prev.order.length) return prev;
      const nextOrder = [...prev.order];
      const [moved] = nextOrder.splice(index, 1);
      nextOrder.splice(nextIndex, 0, moved);
      return { ...prev, order: nextOrder };
    });
  };

  const getDisplaySimilarity = (
    file: DriveFile,
    keeper: DriveFile,
    groupConfirmed: boolean,
    groupHash?: string
  ): { percent: number; kind: 'exact' | 'neural' | 'metadata'; label: string } => {
    if (groupConfirmed) {
      return computeSimilarityScore(file, keeper, true, groupHash);
    }
    const vecA = neuralVectors[embeddingCacheKey(file, activeModel.id, activeModel.revision)];
    const vecB = neuralVectors[embeddingCacheKey(keeper, activeModel.id, activeModel.revision)];
    if (vecA && vecB) {
      return {
        percent: cosineSimilarityPercent(vecA, vecB),
        kind: 'neural',
        label: `Local ONNX cosine similarity (${activeModel.id}@${activeModel.revision.slice(0, 7)}; unconfirmed candidate)`,
      };
    }
    return computeSimilarityScore(file, keeper, false, groupHash);
  };

  const handleComputeNeuralEmbeddings = async () => {
    if (neuralBusy) return;
    setNeuralError(null);
    const candidateFiles = duplicateGroups
      .filter(g => !g.confirmed)
      .flatMap(g => g.files);

    if (candidateFiles.length === 0) {
      setNeuralStatus('All duplicate groups are already verified exact matches — no neural model needed.');
      return;
    }

    const uniqueByKey = new Map<string, string>();
    for (const file of candidateFiles) {
      const key = embeddingCacheKey(file, activeModel.id, activeModel.revision);
      if (!neuralVectors[key] && !uniqueByKey.has(key)) {
        uniqueByKey.set(key, buildFileEmbeddingText(file));
      }
    }

    const items = Array.from(uniqueByKey.entries()).map(([key, text]) => ({ key, text }));
    if (items.length === 0) {
      setNeuralStatus(`Neural similarity ready (${activeModel.label} @ ${activeModel.revision.slice(0, 7)}).`);
      return;
    }

    setNeuralBusy(true);
    setNeuralStatus(null);
    setNeuralProgress({
      phase: 'loading',
      percent: 5,
      detail: `Preparing ${activeModel.label} @ ${activeModel.revision.slice(0, 7)} (${activeModel.approxSize})…`,
    });

    try {
      if (!workerClientRef.current) {
        workerClientRef.current = createEmbeddingWorkerClient();
      }
      const computed = await workerClientRef.current.embed(
        activeModel.id,
        items,
        evt => setNeuralProgress(evt)
      );
      setNeuralVectors(prev => ({ ...prev, ...computed.vectors }));
      const verifiedMsg = computed.integrityVerified
        ? `runtime, WASM & model SHA-256 verified (${computed.verifiedArtifacts} artifact(s))`
        : `incomplete verification (${computed.verifiedArtifacts} verified artifact(s))`;
      setNeuralStatus(
        `Neural similarity ready for ${candidateFiles.length} candidate file(s) (${activeModel.label} @ ${computed.modelRevision.slice(0, 7)}, ${verifiedMsg}).`
      );
    } catch (err: any) {
      const msg = err?.message || 'Failed to run local ONNX model.';
      if (msg === 'Embedding cancelled.') {
        setNeuralStatus('Neural download/embedding cancelled.');
      } else {
        setNeuralError(msg);
      }
    } finally {
      setNeuralBusy(false);
      setNeuralProgress(null);
    }
  };

  const handleCancelNeural = () => {
    workerClientRef.current?.terminate();
    workerClientRef.current = null;
    setNeuralBusy(false);
    setNeuralProgress(null);
  };

  const handleClearModelCache = async () => {
    handleCancelNeural();
    setNeuralVectors({});
    setNeuralError(null);
    try {
      const removed = await clearBrowserModelCache();
      setNeuralStatus(
        removed
          ? 'Cleared verified ONNX model cache from browser storage.'
          : 'No cached ONNX model found in browser storage.'
      );
    } catch {
      setNeuralError('Could not clear browser model cache.');
    }
  };

  // Auto-select ONLY selects checksum-confirmed duplicate copies (preserving PR #9 safety lock)
  const handleAutoSelect = () => {
    const result = autoSelectCopies(duplicateGroups, keepRules, { includeCandidates: false });
    setSelectedDuplicates(new Set(result.selectedIds));
    setGuardWarning(null);
    const groupsWithCopies = result.plan.filter(entry => entry.copyIds.length > 0).length;

    const unconfirmedGroups = duplicateGroups.filter(g => !g.confirmed);
    const nonVerifiableGroups = unconfirmedGroups.filter(g =>
      g.files.every(
        f =>
          f.mimeType === 'application/vnd.google-apps.shortcut' ||
          f.mimeType.startsWith('application/vnd.google-apps.')
      )
    ).length;
    const verifiableCandidateGroups = unconfirmedGroups.length - nonVerifiableGroups;

    const lockNotes: string[] = [];
    if (verifiableCandidateGroups > 0) {
      lockNotes.push(`${verifiableCandidateGroups} binary candidate group(s) remain locked until Verify SHA-256 matches.`);
    }
    if (nonVerifiableGroups > 0) {
      lockNotes.push(`${nonVerifiableGroups} Workspace/shortcut group(s) cannot be checksum-verified and remain locked.`);
    }
    const suffix = lockNotes.length > 0 ? ` ${lockNotes.join(' ')}` : '';

    setAutoSelectSummary(
      result.selectedIds.length > 0
        ? `Auto-selected ${result.selectedIds.length} verified copy(ies) across ${groupsWithCopies} group(s).${suffix}`
        : `No checksum-verified duplicate copies to select.${suffix || ' All duplicate groups are already resolved.'}`
    );
  };

  const toggleSelect = (id: string) => {
    if (!confirmedFileIds.has(id)) return;
    setGuardWarning(null);
    setSelectedDuplicates(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleGroupCopies = (groupFiles: DriveFile[], confirmed: boolean, keeperId?: string) => {
    if (!confirmed) return;
    setGuardWarning(null);
    const copies = groupFiles
      .filter(f => (keeperId ? f.id !== keeperId : f.id !== groupFiles[0]?.id))
      .map(f => f.id);
    if (copies.length === 0) return;
    setSelectedDuplicates(prev => {
      const next = new Set(prev);
      const allSelected = copies.every(id => next.has(id));
      for (const id of copies) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

  const handleSelectConfirmedCopies = () => {
    setGuardWarning(null);
    const next = new Set<string>();
    duplicateGroups.forEach(group => {
      if (!group.confirmed) return;
      const keeperId = keeperByGroup.get(group.hash)?.keeperId ?? group.files[0]?.id;
      group.files.forEach(f => {
        if (f.id !== keeperId) next.add(f.id);
      });
    });
    setSelectedDuplicates(next);
  };

  const handleDeselectAll = () => {
    setSelectedDuplicates(new Set());
    setGuardWarning(null);
    setAutoSelectSummary(null);
  };

  const selectedFilesToMove = useMemo(
    () => files.filter(f => confirmedFileIds.has(f.id) && selectedDuplicates.has(f.id)),
    [files, selectedDuplicates, confirmedFileIds]
  );

  const openConfirmForMove = (requestedFiles: DriveFile[]) => {
    const confirmedOnly = requestedFiles.filter(f => confirmedFileIds.has(f.id));
    if (confirmedOnly.length === 0) {
      setGuardWarning('Only checksum-verified duplicate copies can be moved. Run Verify SHA-256 first.');
      return;
    }

    const requestedIds = new Set(confirmedOnly.map(f => f.id));
    const blockedIds = new Set<string>();
    const blockedNames: string[] = [];

    for (const group of duplicateGroups) {
      if (group.confirmed && group.files.length > 0 && group.files.every(f => requestedIds.has(f.id))) {
        blockedNames.push(group.files[0].name);
        for (const f of group.files) blockedIds.add(f.id);
      }
    }

    const safeFiles = confirmedOnly.filter(f => !blockedIds.has(f.id));
    if (safeFiles.length === 0) {
      setGuardWarning(
        `Move blocked: selecting all files in ${blockedNames.join(', ')} would leave zero copies in place. Deselect at least one keeper copy first.`
      );
      return;
    }

    if (blockedNames.length > 0) {
      setGuardWarning(
        `Skipped ${blockedNames.length} group(s) (${blockedNames.join(', ')}) so their keeper stays in place.`
      );
    } else {
      setGuardWarning(null);
    }

    setPendingBlockedLabels(blockedNames);
    setPendingMoveFiles(safeFiles);
    setConfirmTargetFolderId('');
  };

  const handleConfirmDialogClose = async () => {
    const dialog = confirmDialogRef.current;
    const action = dialog?.returnValue ?? '';
    if (dialog) dialog.returnValue = '';

    const filesToMove = pendingMoveFiles;
    const chosenFolderId = confirmTargetFolderId || undefined;
    setPendingMoveFiles([]);
    setPendingBlockedLabels([]);

    if (action !== 'confirm' || filesToMove.length === 0) {
      return;
    }

    const ids = filesToMove.map(f => f.id);
    let movedIds: string[] = ids;
    if (onMoveToFolder) {
      const result = await onMoveToFolder(ids, chosenFolderId);
      if (Array.isArray(result)) {
        movedIds = result;
      }
    } else {
      onMoveFiles(filesToMove);
    }

    if (movedIds.length > 0) {
      setSelectedDuplicates(prev => {
        const next = new Set(prev);
        for (const id of movedIds) next.delete(id);
        return next;
      });
    }
  };

  const selectedTargetLabel = confirmTargetFolderId
    ? folders.find(f => f.id === confirmTargetFolderId)?.name || 'Selected folder'
    : rootLabel;

  const isTargetSameAsKeepFolder =
    Boolean(confirmTargetFolderId) &&
    Boolean(keepRules.keepFolderId) &&
    confirmTargetFolderId === keepRules.keepFolderId;

  return (
    <div className="space-y-5">
      <div className="rounded-2xl p-4 sm:p-6 bg-gradient-to-br from-indigo-950/80 via-zinc-900 to-zinc-950 text-white border border-indigo-900/30 shadow-md">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-3">
            <div className="p-2.5 sm:p-3 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 shrink-0">
              <Copy className="w-5 h-5 sm:w-6 sm:h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base sm:text-xl font-bold tracking-tight">Duplicate Organizer</h2>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                  <ShieldCheck className="w-3 h-3" /> Safe Move-Only
                </span>
              </div>
              <p className="text-xs text-zinc-400 mt-1 max-w-xl">
                Keep-one rules pick a deterministic keeper (with Best Photo resolution priority). Only checksum-verified duplicate copies can be moved — nothing is ever deleted.
              </p>
            </div>
          </div>
          <div className="text-left sm:text-right shrink-0">
            <p className="text-[10px] text-zinc-400 uppercase tracking-wider font-semibold">Duplicate size</p>
            <p className="text-base sm:text-xl font-bold text-emerald-400 font-mono">{formatBytes(totalReclaimable)}</p>
            <p className="text-[10px] text-zinc-500 mt-0.5">
              {confirmedGroupCount} verified · {candidateGroupCount} candidate
            </p>
          </div>
        </div>
      </div>

      {workspaceNativeCount > 0 && (
        <div className="flex items-start gap-2.5 p-3 rounded-xl bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900/40 text-xs text-blue-800 dark:text-blue-300">
          <Info className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            {workspaceNativeCount} Google Docs/Sheets/Slides or shortcut item(s) do not include a Drive checksum.
            Exported hashes (<code className="font-mono">export-sha256:</code>) remain unconfirmed candidates and stay locked from duplicate moves.
          </span>
        </div>
      )}

      {/* Keep Rules Panel & Auto-select Controls */}
      <section className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-expanded={showRulesPanel}
              aria-controls={rulesPanelId}
              onClick={() => setShowRulesPanel(v => !v)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-bold hover:bg-zinc-50 dark:hover:bg-zinc-800 cursor-pointer"
            >
              <SlidersHorizontal className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
              <span>Keep rules</span>
              {showRulesPanel ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>

            <button
              type="button"
              disabled={confirmedGroupCount === 0}
              onClick={handleAutoSelect}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
            >
              <Wand2 className="w-3.5 h-3.5" />
              <span>Auto-select copies</span>
            </button>

            <button
              type="button"
              aria-expanded={showPreview}
              aria-controls={previewRegionId}
              disabled={duplicateGroups.length === 0}
              onClick={() => setShowPreview(v => !v)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-bold hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
            >
              <Eye className="w-3.5 h-3.5" />
              <span>Preview</span>
            </button>
          </div>

          <button
            type="button"
            disabled={!canUndoMove || undoBusy || !onUndoLastMove}
            onClick={() => void onUndoLastMove?.()}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-amber-300 dark:border-amber-800 text-xs font-bold text-amber-800 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/40 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            <Undo2 className="w-3.5 h-3.5" />
            <span>{undoBusy ? 'Undoing…' : 'Undo last move'}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-zinc-100 dark:border-zinc-800">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
            <div className="flex items-center gap-2">
              <input
                id={includeCandidatesId}
                type="checkbox"
                checked={includeCandidatesInPreview}
                onChange={e => setIncludeCandidatesInPreview(e.target.checked)}
                className="w-4 h-4 rounded border-zinc-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
              />
              <label htmlFor={includeCandidatesId} className="font-semibold text-zinc-700 dark:text-zinc-200 cursor-pointer">
                Include unconfirmed candidates in Preview
              </label>
            </div>

            <div className="flex items-center gap-2">
              <input
                id={bestPhotoId}
                type="checkbox"
                checked={keepRules.preferBestPhoto !== false}
                onChange={e =>
                  setKeepRules(prev => ({
                    ...prev,
                    preferBestPhoto: e.target.checked,
                  }))
                }
                className="w-4 h-4 rounded border-zinc-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
              />
              <label htmlFor={bestPhotoId} className="font-semibold text-zinc-700 dark:text-zinc-200 cursor-pointer">
                Best photo mode (resolution → size first)
              </label>
            </div>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <label htmlFor={keepFolderSelectId} className="font-semibold text-zinc-600 dark:text-zinc-300">
              Keep folder:
            </label>
            <select
              id={keepFolderSelectId}
              value={keepRules.keepFolderId || ''}
              onChange={e =>
                setKeepRules(prev => ({
                  ...prev,
                  keepFolderId: e.target.value || null,
                }))
              }
              className="px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs text-zinc-900 dark:text-zinc-100"
            >
              <option value="">None (no preferred folder)</option>
              {folders.map(folder => (
                <option key={folder.id} value={folder.id}>
                  {folder.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="pt-2 border-t border-zinc-100 dark:border-zinc-800 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Cpu className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400 shrink-0" aria-hidden="true" />
              <label htmlFor={neuralModelSelectId} className="font-semibold text-zinc-700 dark:text-zinc-200">
                Neural Similarity (ONNX, opt-in):
              </label>
              <select
                id={neuralModelSelectId}
                value={neuralModelKey}
                disabled={neuralBusy}
                onChange={e => {
                  setNeuralModelKey(e.target.value as EmbeddingModelKey);
                  setNeuralStatus(null);
                  setNeuralError(null);
                }}
                className="px-2 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-[11px]"
              >
                <option value="multilingual">
                  {EMBEDDING_MODELS.multilingual.label} ({EMBEDDING_MODELS.multilingual.approxSize})
                </option>
                <option value="compact">
                  {EMBEDDING_MODELS.compact.label} ({EMBEDDING_MODELS.compact.approxSize})
                </option>
              </select>
            </div>

            <div className="flex items-center gap-2">
              {neuralBusy ? (
                <button
                  type="button"
                  onClick={handleCancelNeural}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-[11px] font-bold hover:bg-zinc-50 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  <X className="w-3 h-3" aria-hidden="true" />
                  Cancel
                </button>
              ) : (
                <button
                  type="button"
                  disabled={candidateGroupCount === 0}
                  onClick={handleComputeNeuralEmbeddings}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-700 text-white text-[11px] font-bold disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                >
                  <Cpu className="w-3 h-3" aria-hidden="true" />
                  Enable Neural %
                </button>
              )}
              <button
                type="button"
                disabled={neuralBusy}
                onClick={handleClearModelCache}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-[11px] font-semibold text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
                title="Delete cached verified ONNX model weights from browser storage"
              >
                <Eraser className="w-3 h-3" aria-hidden="true" />
                Clear model cache
              </button>
            </div>
          </div>

          <p className="text-[11px] text-zinc-500">
            100% private in-browser inference (zero backend). Pinned to revision{' '}
            <code className="font-mono">{activeModel.revision.slice(0, 7)}</code>; runtime &amp; model artifacts are SHA-256 verified before caching.
            Only metadata (name, category, tags, summary) is embedded — never file bytes. Neural % never unlocks candidate moves.
          </p>

          {neuralProgress && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px] text-purple-700 dark:text-purple-300 font-semibold">
                <span className="truncate">{neuralProgress.detail}</span>
                <span className="font-mono">{neuralProgress.percent}%</span>
              </div>
              <progress max={100} value={neuralProgress.percent} className="w-full h-2 accent-purple-600" />
            </div>
          )}

          {neuralStatus && !neuralBusy && (
            <p aria-live="polite" className="text-[11px] text-purple-700 dark:text-purple-300 font-medium">
              {neuralStatus}
            </p>
          )}

          {neuralError && (
            <p role="alert" className="text-[11px] text-rose-700 dark:text-rose-300 font-medium">
              Neural model error: {neuralError}
            </p>
          )}
        </div>

        {autoSelectSummary && (
          <p className="text-xs text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-900/50 rounded-xl px-3 py-2">
            {autoSelectSummary}
          </p>
        )}

        {/* Collapsible ordered rule list */}
        {showRulesPanel && (
          <div id={rulesPanelId} className="space-y-2 pt-2 border-t border-zinc-100 dark:border-zinc-800">
            <p className="text-[11px] text-zinc-500">
              Rules run from top to bottom. The first rule that narrows a group down to one file decides the keeper.
              When Best photo mode is enabled, photo groups prioritize resolution → larger size before the remaining rules.
              Saved locally in IndexedDB.
            </p>
            <ol className="space-y-1.5">
              {keepRules.order.map((ruleId, idx) => {
                const info = KEEP_RULE_LABELS[ruleId];
                return (
                  <li
                    key={ruleId}
                    className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950/40"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-zinc-900 dark:text-zinc-100">
                        <span className="font-mono text-indigo-600 dark:text-indigo-400 mr-1.5">{idx + 1}.</span>
                        {info.label}
                      </div>
                      <p className="text-[11px] text-zinc-500 truncate">{info.hint}</p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveRule(idx, -1)}
                        aria-label={`Move "${info.label}" rule up`}
                        className="min-w-7 min-h-7 p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                      >
                        <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === keepRules.order.length - 1}
                        onClick={() => moveRule(idx, 1)}
                        aria-label={`Move "${info.label}" rule down`}
                        className="min-w-7 min-h-7 p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                      >
                        <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>
        )}

        {/* Collapsible Preview table */}
        {showPreview && (
          <div
            id={previewRegionId}
            tabIndex={0}
            role="region"
            aria-labelledby={previewCaptionId}
            className="overflow-x-auto max-h-80 rounded-xl border border-zinc-200 dark:border-zinc-800"
          >
            <table className="w-full text-left text-xs border-collapse">
              <caption
                id={previewCaptionId}
                className="px-3 py-2 text-left text-[11px] font-semibold text-zinc-600 dark:text-zinc-300 bg-zinc-50 dark:bg-zinc-950/60 border-b border-zinc-200 dark:border-zinc-800"
              >
                Auto-select preview ({previewPlan.plan.length} group(s) shown)
              </caption>
              <thead className="sticky top-0 bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200">
                <tr>
                  <th scope="col" className="px-3 py-2 font-bold">Keeper file</th>
                  <th scope="col" className="px-3 py-2 font-bold">Reason</th>
                  <th scope="col" className="px-3 py-2 font-bold">Similarity</th>
                  <th scope="col" className="px-3 py-2 font-bold">Copies</th>
                  <th scope="col" className="px-3 py-2 font-bold">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {previewPlan.plan.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-3 py-4 text-center text-zinc-500">
                      No groups match the current preview options.
                    </td>
                  </tr>
                ) : (
                  previewPlan.plan.map(entry => {
                    const keeper = filesById.get(entry.keeperId);
                    const group = groupByHash.get(entry.groupHash);
                    const copySims =
                      keeper && group
                        ? entry.copyIds
                            .map(id => filesById.get(id))
                            .filter((f): f is DriveFile => Boolean(f))
                            .map(f => getDisplaySimilarity(f, keeper, entry.confirmed, entry.groupHash))
                        : [];
                    const copyPercents = copySims.map(s => s.percent);
                    const hasNeural = copySims.some(s => s.kind === 'neural');
                    const simKindLabel = hasNeural ? 'neural' : 'metadata';
                    const minPct = copyPercents.length > 0 ? Math.min(...copyPercents) : 0;
                    const maxPct = copyPercents.length > 0 ? Math.max(...copyPercents) : 0;
                    const simText = entry.confirmed
                      ? '100% exact'
                      : copyPercents.length === 0
                        ? '—'
                        : minPct === maxPct
                          ? `${minPct}% ${simKindLabel}`
                          : `${minPct}–${maxPct}% ${simKindLabel}`;
                    const keeperDims = keeper ? formatPhotoDimensions(keeper) : null;

                    return (
                      <tr key={entry.groupHash} className="hover:bg-zinc-50 dark:hover:bg-zinc-800/40">
                        <th scope="row" className="px-3 py-2 font-semibold text-zinc-900 dark:text-zinc-100 max-w-[220px] truncate">
                          {keeper?.name || entry.keeperId}
                          {entry.isPhotoGroup && keeperDims && (
                            <span className="ml-1.5 font-mono text-[10px] text-zinc-500">({keeperDims})</span>
                          )}
                        </th>
                        <td className="px-3 py-2 font-mono text-[11px] text-indigo-700 dark:text-indigo-300">
                          {entry.keeperReason}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px]">{simText}</td>
                        <td className="px-3 py-2 font-mono">{entry.copyIds.length}</td>
                        <td className="px-3 py-2">
                          <span
                            className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold ${
                              entry.confirmed
                                ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                                : 'bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300'
                            }`}
                          >
                            {entry.confirmed ? 'Confirmed' : 'Candidate (locked)'}
                          </span>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {stuckUndoEntries.length > 0 && (
        <div
          role="alert"
          className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-200"
        >
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-1.5 font-bold">
              <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>
                Undo paused for {stuckUndoEntries.length} drifted/failed log entry(ies)
              </span>
            </div>
            <ul className="list-disc pl-5 space-y-0.5 text-[11px]">
              {stuckUndoEntries.slice(0, 5).map(entry => (
                <li key={entry.id}>
                  <span className="font-semibold">{entry.fileName}:</span> {entry.reason}
                </li>
              ))}
              {stuckUndoEntries.length > 5 && (
                <li>…and {stuckUndoEntries.length - 5} more entry(ies).</li>
              )}
            </ul>
            <p className="text-[11px] opacity-80">
              Dismissing removes only the local Undo log record so older moves can be undone. Your Google Drive files are never modified or deleted.
            </p>
          </div>
          {onDismissStuckUndo && (
            <button
              type="button"
              disabled={undoBusy}
              onClick={() => void onDismissStuckUndo(stuckUndoEntries.map(e => e.id))}
              className="shrink-0 self-start px-3 py-1.5 rounded-lg border border-rose-400 dark:border-rose-700 bg-white dark:bg-zinc-900 text-rose-800 dark:text-rose-200 text-[11px] font-bold hover:bg-rose-100 dark:hover:bg-rose-950/60 disabled:opacity-40 cursor-pointer"
            >
              Dismiss &amp; unlock Undo
            </button>
          )}
        </div>
      )}

      {(blockedManualGroups.length > 0 || guardWarning) && (
        <div
          role="alert"
          className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            {guardWarning ||
              `Warning: all files are selected in ${blockedManualGroups.length} group(s) (${blockedManualGroups
                .map(g => g.sampleName)
                .join(', ')}). At least one keeper copy must remain in each group, so those group(s) will be blocked from moving.`}
          </span>
        </div>
      )}

      {duplicateGroups.length === 0 ? (
        <div className="text-center py-12 rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-800">
          <CheckCircle className="w-12 h-12 text-emerald-500 mx-auto mb-3" />
          <h3 className="text-base font-bold">No duplicate groups found</h3>
          <p className="text-xs text-zinc-500 mt-1">
            Sync Google Drive to detect exact and candidate duplicate files.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Action Toolbar */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white dark:bg-zinc-900 p-3.5 sm:p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800 sm:sticky sm:top-[64px] z-20 shadow-sm">
            <div className="flex items-center gap-x-3 gap-y-2 flex-wrap text-xs">
              <span className="font-bold text-zinc-900 dark:text-zinc-100">{duplicateGroups.length} group(s)</span>
              {confirmedGroupCount > 0 && (
                <button
                  type="button"
                  onClick={handleSelectConfirmedCopies}
                  className="text-emerald-600 dark:text-emerald-400 hover:underline font-semibold cursor-pointer"
                >
                  Select verified copies
                </button>
              )}
              {selectedFilesToMove.length > 0 && (
                <button
                  type="button"
                  onClick={handleDeselectAll}
                  className="text-zinc-500 hover:underline cursor-pointer"
                >
                  Clear ({selectedFilesToMove.length})
                </button>
              )}
            </div>
            <button
              type="button"
              disabled={selectedFilesToMove.length === 0}
              onClick={() => openConfirmForMove(selectedFilesToMove)}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed min-h-[40px]"
            >
              <FolderInput className="w-4 h-4" />
              Move selected ({selectedFilesToMove.length})
            </button>
          </div>

          {duplicateGroups.map(group => {
            const keeperMeta = keeperByGroup.get(group.hash);
            const keeperId = keeperMeta?.keeperId ?? group.files[0]?.id;
            const keeperFile = filesById.get(keeperId) ?? group.files[0];
            const photoGrp = isPhotoGroup(group);
            const copies = group.files.filter(f => f.id !== keeperId).map(f => f.id);
            const allGroupCopiesSelected = copies.length > 0 && copies.every(id => selectedDuplicates.has(id));
            const hasExportHash = group.files.some(f => f.contentHash?.startsWith('export-sha256:'));

            const hashLabel = group.hash.startsWith('md5:')
              ? `Verified copy (MD5 ${group.hash.slice(4, 10)}…)`
              : group.hash.startsWith('sha256:')
                ? `Verified copy (SHA-256 ${group.hash.slice(7, 13)}…)`
                : hasExportHash
                  ? 'Candidate (संभावित · exported SHA-256, locked)'
                  : 'Candidate (संभावित) — verify SHA-256 before moving';

            return (
              <div
                key={group.hash}
                className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden"
              >
                <div className="px-4 py-2.5 border-b border-zinc-100 dark:border-zinc-800 flex items-center justify-between gap-2 text-xs flex-wrap">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className={`inline-flex items-center gap-1 font-bold ${
                        group.confirmed
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-400'
                      }`}
                    >
                      {!group.confirmed && <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />}
                      {hashLabel}
                    </span>
                    {photoGrp && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-sky-100 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 text-[10px] font-bold">
                        <ImageIcon className="w-3 h-3" aria-hidden="true" />
                        Photos
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-3 flex-wrap">
                    {group.confirmed ? (
                      <button
                        type="button"
                        onClick={() => toggleGroupCopies(group.files, group.confirmed, keeperId)}
                        className="text-[11px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                      >
                        {allGroupCopiesSelected ? 'Unselect copies' : 'Select copies'}
                      </button>
                    ) : (
                      onVerifyHashes && (
                        <button
                          type="button"
                          disabled={verifyBusy}
                          className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600 dark:text-emerald-400 hover:underline disabled:opacity-50 cursor-pointer"
                          onClick={() => onVerifyHashes(group.files.map(f => f.id))}
                        >
                          <RefreshCw className={`w-3 h-3 ${verifyBusy ? 'animate-spin' : ''}`} />
                          {verifyBusy ? 'Verifying…' : 'Verify SHA-256'}
                        </button>
                      )
                    )}
                    <span className="text-zinc-500">
                      {group.fileCount} files{group.reclaimableSize > 0 ? ` · ${formatBytes(group.reclaimableSize)}` : ''}
                    </span>
                  </div>
                </div>
                <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
                  {group.files.map(file => {
                    const isSelected = group.confirmed && selectedDuplicates.has(file.id);
                    const isKeeper = file.id === keeperId;
                    const sim = keeperFile
                      ? getDisplaySimilarity(file, keeperFile, group.confirmed, group.hash)
                      : null;
                    const dims = isPhotoFile(file) ? formatPhotoDimensions(file) : null;

                    return (
                      <li
                        key={file.id}
                        onClick={() => group.confirmed && toggleSelect(file.id)}
                        className={`flex items-center gap-3 px-4 py-3 transition ${
                          group.confirmed ? 'cursor-pointer' : 'opacity-90'
                        } ${
                          isSelected
                            ? 'bg-indigo-50/70 dark:bg-indigo-950/30'
                            : group.confirmed
                              ? 'hover:bg-zinc-50 dark:hover:bg-zinc-800/40'
                              : ''
                        }`}
                      >
                        <button
                          type="button"
                          disabled={!group.confirmed}
                          onClick={e => {
                            e.stopPropagation();
                            toggleSelect(file.id);
                          }}
                          className="shrink-0 flex items-center justify-center w-6 h-6 rounded-md cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                          aria-label={
                            group.confirmed
                              ? `Select ${file.name}`
                              : `${file.name} requires SHA-256 verification before selection`
                          }
                          aria-pressed={isSelected}
                        >
                          {isSelected ? (
                            <span className="w-5 h-5 rounded-md bg-indigo-600 text-white flex items-center justify-center">
                              <Check className="w-3.5 h-3.5 stroke-[3]" />
                            </span>
                          ) : (
                            <span className="w-5 h-5 inline-block rounded-md border-2 border-zinc-400 dark:border-zinc-500 bg-white dark:bg-zinc-900" />
                          )}
                        </button>
                        {isPhotoFile(file) ? (
                          <ImageIcon className="w-4 h-4 text-sky-500 shrink-0" aria-hidden="true" />
                        ) : (
                          <FileText className="w-4 h-4 text-zinc-400 shrink-0" aria-hidden="true" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-semibold truncate text-zinc-900 dark:text-zinc-100">
                            {file.name}
                          </div>
                          <div className="text-[11px] text-zinc-500">
                            {formatFileSizeOrType(file)}
                            {dims ? ` · ${dims}` : ''} · {formatDate(file.modifiedTime)}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                          {isKeeper ? (
                            <span
                              title={keeperMeta ? `Kept by rule: ${keeperMeta.reason}` : 'Keeper'}
                              className="hidden sm:inline-block px-2 py-0.5 rounded text-[10px] font-bold bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200"
                            >
                              {photoGrp && keepRules.preferBestPhoto !== false ? 'Best photo' : 'Keeper'}
                              {keeperMeta ? ` · ${keeperMeta.reason}` : ''}
                            </span>
                          ) : (
                            sim && (
                              <span
                                title={sim.label}
                                className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold ${
                                  sim.kind === 'exact'
                                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                                    : sim.kind === 'neural'
                                      ? 'bg-purple-100 dark:bg-purple-950/60 text-purple-700 dark:text-purple-300'
                                      : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                                }`}
                              >
                                {sim.percent}% {sim.kind === 'exact' ? 'exact' : sim.kind === 'neural' ? 'neural' : 'meta'}
                              </span>
                            )
                          )}
                          <button
                            type="button"
                            disabled={!group.confirmed}
                            onClick={e => {
                              e.stopPropagation();
                              openConfirmForMove([file]);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-indigo-200 dark:border-indigo-800 text-[11px] font-bold text-indigo-600 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                            title={
                              group.confirmed
                                ? `Move ${file.name}`
                                : 'Verify SHA-256 first to unlock duplicate move'
                            }
                          >
                            <FolderInput className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Move</span>
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </div>
      )}

      {/* Native modal confirmation dialog (no window.confirm) */}
      <dialog
        ref={confirmDialogRef}
        aria-labelledby={confirmTitleId}
        onClose={handleConfirmDialogClose}
        className="m-auto w-full max-w-md rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 text-zinc-900 dark:text-zinc-100 shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-xs overscroll-contain"
      >
        <form method="dialog" className="space-y-4">
          <div className="flex items-center gap-2">
            <FolderInput className="w-5 h-5 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
            <h1 id={confirmTitleId} className="text-base font-bold">
              Confirm Move ({pendingMoveFiles.length} file{pendingMoveFiles.length === 1 ? '' : 's'})
            </h1>
          </div>

          <p className="text-xs text-zinc-600 dark:text-zinc-300">
            You are about to move <strong>{pendingMoveFiles.length}</strong> file
            {pendingMoveFiles.length === 1 ? '' : 's'} to <strong>{selectedTargetLabel}</strong>. Nothing will be
            deleted, and you can use <strong>Undo last move</strong> afterwards.
          </p>

          {pendingBlockedLabels.length > 0 && (
            <p className="text-xs text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-xl px-3 py-2">
              Blocked {pendingBlockedLabels.length} group(s) to keep at least one copy in place:{' '}
              {pendingBlockedLabels.join(', ')}.
            </p>
          )}

          <div className="space-y-1.5">
            <label htmlFor={confirmTargetSelectId} className="block text-xs font-semibold">
              Target folder
            </label>
            <select
              id={confirmTargetSelectId}
              value={confirmTargetFolderId}
              onChange={e => setConfirmTargetFolderId(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
            >
              <option value="">{rootLabel}</option>
              {folders.map(folder => (
                <option key={folder.id} value={folder.id}>
                  {folder.name}
                  {folder.id === keepRules.keepFolderId ? ' (Keep folder)' : ''}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-zinc-500">
              Choose a destination folder above (defaults to {rootLabel} if unchanged).
            </p>
          </div>

          {isTargetSameAsKeepFolder && (
            <p
              role="alert"
              className="text-xs text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-xl px-3 py-2"
            >
              Warning: you selected your Keep folder as the destination for duplicate copies.
            </p>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-zinc-100 dark:border-zinc-800">
            <button
              type="submit"
              value="cancel"
              autoFocus
              className="px-3.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-semibold hover:bg-zinc-50 dark:hover:bg-zinc-800 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              value="confirm"
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold cursor-pointer"
            >
              Confirm Move
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
};
