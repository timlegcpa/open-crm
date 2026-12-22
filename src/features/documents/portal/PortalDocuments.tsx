import { lazy, Suspense, useCallback, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronLeft, ChevronRight, Folder, FolderInput, FolderPlus, Loader2, Trash2, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ClickRegion } from '@/components/ui/click-region';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { TooltipProvider } from '@/components/ui/tooltip';
import { toast } from '@/components/ui/sonner';
import { EmptyState, PageHeader } from '@/components/layout/page';
import { useAuth } from '@/lib/auth';
import { getErrorMessage } from '@/lib/errors';
import { splitFilename } from '@/lib/format';
import { safeStorage, storageKey } from '@/lib/storage';
import { cn } from '@/lib/utils';
import { usePublicBranding } from '@/hooks/usePublicBranding';
import {
  createFolder, deleteDocument, documentKeys, downloadDocument, folderChildCounts, folderKeys,
  listAllFolders, listDocumentsAtPath, listFoldersAtPath, listSharedWithMe, moveDocument,
  previewDocument, purgeFolder, renameDocument, renameFolder, uploadDocument,
} from '../api';
import { CloudPickButtons } from '../cloud/CloudPickButtons';
import { runBulk, type BulkResult } from '../lib/bulkRun';
import { childPath } from '../lib/folderPath';
import { ALLOWED_TYPES, validateName, validateUploadFiles } from '../lib/documentNames';
import { refOf, type ClientDocument, type ClientFolder, type Section } from '../types';
import type { UploadItem } from './types';
import { buildFolderTree, GROUP_LABELS, HOME, layoutFor, pathParts, placeName, trail, type DocsGroup, type DocsLocation } from './explorerModel';
import { branchKey, FolderTree, type TreeGroup } from './FolderTree';
import PortalDocsFolderRow from './PortalDocsFolderRow';
import PortalDocsFileRow from './PortalDocsFileRow';
import type { RowDensity } from './RowActions';
import { UploadPanel } from './UploadPanel';
import { useWidth } from './useWidth';
import {
  BulkDeleteDialog, BulkMoveDialog, DeleteFileDialog, DeleteFolderDialog, MoveDialog, NewFolderDialog,
  RenameDialog, type RenameTarget,
} from './PortalDocsDialogs';

// Lazy: the renderers (pdf, docx, csv) load only when a preview opens.
const DocumentViewer = lazy(() => import('../viewer/DocumentViewer'));

/** The in-page drag of a file row onto a folder (never a desktop file). */
const DRAG_TYPE = 'application/x-document-id';
const STALE_MS = 2 * 60 * 1000;

/** The pane widths a client dragged to, per browser and per set of open panes. */
const paneStorage = {
  getItem: (name: string) => safeStorage.get(storageKey('portal-docs', name)),
  setItem: (name: string, value: string) => void safeStorage.set(storageKey('portal-docs', name), value),
};

/** Notices are client-facing: an error's message is shown, never its internals. */
function failed(title: string, err: unknown) {
  toast.error(title, { description: getErrorMessage(err, 'Something went wrong. Try again.') });
}

function reportBulk(result: BulkResult, noun: string, verb: string) {
  const plural = (n: number) => `${n} ${noun}${n !== 1 ? 's' : ''}`;
  if (result.failed === 0) {
    toast.success(`${verb} ${plural(result.ok)}.`);
    return;
  }
  toast.error(`${plural(result.failed)} could not be ${verb.toLowerCase()}.`, {
    description: `${verb} ${plural(result.ok)}. ${getErrorMessage(result.firstError)}`,
  });
}

/** One section's current folder: its folders, its files and what each folder holds. */
function useSectionListing(contactId: string | null, path: string, heldBy: Section | null) {
  const enabled = !!contactId && heldBy !== null;
  const id = contactId ?? '';
  const held = heldBy ?? 'client';
  const folders = useQuery({
    queryKey: folderKeys.atPath(id, path, held),
    queryFn: () => listFoldersAtPath(id, path, held),
    enabled,
    staleTime: STALE_MS,
  });
  const files = useQuery({
    queryKey: documentKeys.atPath(id, path, held),
    queryFn: () => listDocumentsAtPath(id, path, held),
    enabled,
    staleTime: STALE_MS,
  });
  const folderPaths = useMemo(() => (folders.data ?? []).map((f) => childPath(path, f.name)), [folders.data, path]);
  const counts = useQuery({
    queryKey: folderKeys.childCounts(id, folderPaths, held),
    queryFn: () => folderChildCounts(id, folderPaths, held),
    enabled: enabled && folderPaths.length > 0,
    staleTime: STALE_MS,
  });
  return {
    folders: folders.data ?? [],
    files: files.data ?? [],
    counts: counts.data ?? {},
    loading: folders.isLoading || files.isLoading,
    error: folders.error ?? files.error,
  };
}

function ListMessage({ children, loading = false }: { children?: React.ReactNode; loading?: boolean }) {
  return (
    <li className="px-3.5 py-7 text-center text-[13px] text-muted-foreground">
      {loading ? <Loader2 className="mx-auto h-5 w-5 animate-spin" aria-label="Loading" /> : children}
    </li>
  );
}

export default function PortalDocuments() {
  const queryClient = useQueryClient();
  const { clientContactId: contactId } = useAuth();
  const { displayName: orgName } = usePublicBranding();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [loc, setLoc] = useState<DocsLocation>(HOME);
  const section: Section | null = loc.group === 'owner' || loc.group === 'client' ? loc.group : null;
  const path = loc.group === null ? '/' : loc.path;
  // The client writes in 'client' ("Your uploads") only; everything else is read-only here.
  const editable = section === 'client';
  const listing = useSectionListing(contactId, path, section);

  // Documents of a related contact that were shared with this one: read-only, wherever filed.
  const shared = useQuery({
    queryKey: documentKeys.sharedWithMe(contactId ?? ''),
    queryFn: () => listSharedWithMe(contactId ?? ''),
    enabled: !!contactId,
    staleTime: STALE_MS,
  });

  const [showNewFolder, setShowNewFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renameTarget, setRenameTarget] = useState<RenameTarget | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [moveTarget, setMoveTarget] = useState<ClientDocument | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ClientDocument | null>(null);
  const [deleteFolderTarget, setDeleteFolderTarget] = useState<ClientFolder | null>(null);
  const [previewDoc, setPreviewDoc] = useState<ClientDocument | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [showBulkDelete, setShowBulkDelete] = useState(false);
  const [showBulkMove, setShowBulkMove] = useState(false);
  const [uploadQueue, setUploadQueue] = useState<UploadItem[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [folderDropTarget, setFolderDropTarget] = useState<string | null>(null);
  const [draggedFileId, setDraggedFileId] = useState<string | null>(null);
  const dragCounter = useRef(0);

  const ownerFolders = useQuery({
    queryKey: folderKeys.listAll(contactId ?? '', 'owner'),
    queryFn: () => listAllFolders(contactId ?? '', 'owner'),
    enabled: !!contactId,
    staleTime: STALE_MS,
  });
  const clientFolders = useQuery({
    queryKey: folderKeys.listAll(contactId ?? '', 'client'),
    queryFn: () => listAllFolders(contactId ?? '', 'client'),
    enabled: !!contactId,
    staleTime: STALE_MS,
  });
  const allFolders = clientFolders.data ?? [];
  const sharedDocs = shared.data ?? [];
  const treeGroups = useMemo<TreeGroup[]>(
    () => [
      { group: 'owner', folders: buildFolderTree(ownerFolders.data ?? []) },
      { group: 'client', folders: buildFolderTree(clientFolders.data ?? []) },
      ...(shared.data?.length ? [{ group: 'shared' as const, folders: [] }] : []),
    ],
    [ownerFolders.data, clientFolders.data, shared.data],
  );

  // --- Getting around ---

  const { ref: explorerRef, width } = useWidth();
  const layout = layoutFor(width);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set([branchKey('owner', '/'), branchKey('client', '/')]));
  const [folderSheetOpen, setFolderSheetOpen] = useState(false);
  const placeRef = useRef<HTMLHeadingElement>(null);
  const previewFrom = useRef<HTMLElement | null>(null);

  const navigate = (to: DocsLocation) => {
    setLoc(to);
    setSelectedIds(new Set());
    // Everything above the open folder is unfolded, so the tree always shows where it is.
    setExpanded((prev) => new Set([...prev, ...trail(to).slice(0, -1).flatMap((l) => (l.group === null ? [] : [branchKey(l.group, l.path)]))]));
  };
  /** The row just pressed leaves the page, so the keyboard goes to the name of the new place, which is also read out. */
  const goTo = (to: DocsLocation) => {
    navigate(to);
    requestAnimationFrame(() => placeRef.current?.focus());
  };
  const toggleBranch = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const openFolder = (name: string) => {
    if (loc.group) goTo({ group: loc.group, path: childPath(loc.path, name) });
  };
  /** Where a new file or folder goes: the open folder of the client's own, else the top of it. */
  const writePath = editable ? path : '/';
  const goToUploads = () => {
    if (!editable) goTo({ group: 'client', path: '/' });
  };

  const invalidateAll = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: documentKeys.all });
    void queryClient.invalidateQueries({ queryKey: folderKeys.all });
  }, [queryClient]);

  // --- Writes (all on the client's own section; RLS refuses anything else) ---

  const createFolderM = useMutation({
    mutationFn: (name: string) => createFolder(contactId ?? '', name, writePath, 'client'),
    onSettled: invalidateAll,
  });
  const renameM = useMutation({
    mutationFn: ({ target, name }: { target: RenameTarget; name: string }) =>
      target.type === 'file' ? renameDocument(target.id, name) : renameFolder(target.id, name),
    onSettled: invalidateAll,
  });
  const moveM = useMutation({
    mutationFn: ({ id, dest }: { id: string; dest: string }) => moveDocument(id, dest),
    onSettled: invalidateAll,
  });
  // Removes the ROW only. The stored object is never deleted from the browser (api.ts).
  const deleteDocM = useMutation({
    mutationFn: (id: string) => deleteDocument(id, 'client'),
    onSettled: invalidateAll,
  });
  const purgeFolderM = useMutation({
    mutationFn: (id: string) => purgeFolder(id),
    onSettled: invalidateAll,
  });
  const uploadM = useMutation({
    mutationFn: (item: UploadItem) =>
      uploadDocument({ file: item.file, contactId: contactId ?? '', folderPath: item.targetPath, heldBy: 'client', signal: item.signal }),
  });
  const bulkDeleteM = useMutation({
    mutationFn: async ({ files, folders }: { files: ClientDocument[]; folders: ClientFolder[] }) => {
      const a = await runBulk(files, (f) => deleteDocument(f.id, 'client'));
      const b = await runBulk(folders, (f) => purgeFolder(f.id));
      return { ok: a.ok + b.ok, failed: a.failed + b.failed, firstError: a.firstError ?? b.firstError };
    },
    onSettled: invalidateAll,
  });
  const bulkMoveM = useMutation({
    mutationFn: ({ files, dest }: { files: ClientDocument[]; dest: string }) => runBulk(files, (f) => moveDocument(f.id, dest)),
    onSettled: invalidateAll,
  });

  // --- Selection (the client's own section only) ---

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const visibleIds = useMemo(() => !editable ? [] : [...listing.folders.map((f) => f.id), ...listing.files.map((f) => f.id)], [editable, listing.folders, listing.files]);
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));
  const selectedFiles = useMemo(() => listing.files.filter((f) => selectedIds.has(f.id)), [listing.files, selectedIds]);
  const selectedFolders = useMemo(() => listing.folders.filter((f) => selectedIds.has(f.id)), [listing.folders, selectedIds]);
  const selectedCount = selectedFiles.length + selectedFolders.length;

  const toggleSelectAll = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of visibleIds) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

  // --- Uploads ---

  // Results are matched to queue items by the File object, never by index: the queue
  // accumulates across drops. Batches are chained so two drops run one after the other.
  const uploadChainRef = useRef<Promise<void>>(Promise.resolve());

  const runUploadBatch = useCallback(async (items: UploadItem[]) => {
    for (const item of items) {
      // The account that picked it is gone: nothing of its is sent, or left on the list.
      const dropped = () => {
        if (item.signal?.aborted) setUploadQueue((prev) => prev.filter((it) => it.file !== item.file));
        return item.signal?.aborted === true;
      };
      if (dropped()) continue;
      setUploadQueue((prev) => prev.map((it) => (it.file === item.file ? { ...it, status: 'uploading', reason: undefined } : it)));
      try {
        await uploadM.mutateAsync(item);
        setUploadQueue((prev) => prev.map((it) => (it.file === item.file ? { ...it, status: 'done' } : it)));
      } catch (err) {
        if (dropped()) continue;
        const reason = getErrorMessage(err, 'Something went wrong. Try again.');
        setUploadQueue((prev) => prev.map((it) => (it.file === item.file ? { ...it, status: 'error', reason } : it)));
      }
    }
    invalidateAll();
  }, [uploadM, invalidateAll]);

  const enqueue = useCallback((items: UploadItem[]) => {
    const next = uploadChainRef.current.then(() => runUploadBatch(items));
    // One failed batch must never break the chain for the next drop.
    uploadChainRef.current = next.catch(() => {});
  }, [runUploadBatch]);

  const queueFiles = useCallback(async (fileList: File[], targetPath: string, signal?: AbortSignal) => {
    const { accepted, rejected } = await validateUploadFiles(fileList);
    if (signal?.aborted) return;
    const items: UploadItem[] = accepted.map((file) => ({ file, status: 'pending', targetPath, signal }));
    const refused: UploadItem[] = rejected.map((r) => ({ file: r.file, status: 'error', targetPath, reason: `Not uploaded: ${r.reason}.`, refused: true }));
    // A finished upload makes way for the next one; anything still going stays listed.
    setUploadQueue((prev) => [...(prev.some((it) => it.status === 'pending' || it.status === 'uploading') ? prev : []), ...items, ...refused]);
    if (items.length > 0) enqueue(items);
  }, [enqueue]);

  const retryUpload = (item: UploadItem) => {
    setUploadQueue((prev) => prev.map((it) => (it.file === item.file ? { ...it, status: 'pending', reason: undefined } : it)));
    enqueue([item]);
  };

  /** Every way a file comes in ends here: the button, a drop, a cloud pick. */
  const receiveFiles = (picked: File[], signal?: AbortSignal) => {
    if (picked.length === 0) return;
    // Go to where the file lands, so the client sees it arrive.
    goToUploads();
    void queueFiles(picked, writePath, signal);
  };

  const handleUploadClick = () => {
    if (!contactId) return;
    fileInputRef.current?.click();
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = Array.from(e.target.files ?? []);
    e.target.value = '';
    receiveFiles(fileList);
  };

  // --- Drag and drop (the client's own section) ---

  const draggedFileIdRef = useRef<string | null>(null);
  draggedFileIdRef.current = draggedFileId;

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounter.current++;
    if (e.dataTransfer.types.includes('Files')) setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    // Clamped at 0: a dragleave without its dragenter (a browser quirk at the window edge)
    // must not leave the counter negative and the overlay stuck.
    dragCounter.current = Math.max(0, dragCounter.current - 1);
    if (dragCounter.current === 0) {
      setIsDragging(false);
      setFolderDropTarget(null);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounter.current = 0;
    setIsDragging(false);
    setFolderDropTarget(null);
    // An in-page file drag that ended outside a folder does nothing.
    if (draggedFileIdRef.current) {
      setDraggedFileId(null);
      return;
    }
    receiveFiles(Array.from(e.dataTransfer.files));
  };

  const handleFolderDragOver = useCallback((e: React.DragEvent, folderName: string) => {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = draggedFileIdRef.current ? 'move' : 'copy';
    setFolderDropTarget(folderName);
  }, []);

  const handleFolderDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setFolderDropTarget(null);
  }, []);

  const handleFolderDrop = useCallback((e: React.DragEvent, folderName: string) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter.current = 0;
    setIsDragging(false);
    setFolderDropTarget(null);
    const dest = childPath(writePath, folderName);
    const draggedId = draggedFileIdRef.current;
    if (draggedId) {
      setDraggedFileId(null);
      moveM.mutateAsync({ id: draggedId, dest })
        .then(() => toast.success(`Moved to ${folderName}.`))
        .catch((err: unknown) => failed('The file was not moved', err));
      return;
    }
    const dropped = Array.from(e.dataTransfer.files);
    if (dropped.length > 0) void queueFiles(dropped, dest);
  }, [writePath, moveM, queueFiles]);

  const handleFileRowDragStart = useCallback((e: React.DragEvent<HTMLLIElement>, id: string) => {
    setDraggedFileId(id);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(DRAG_TYPE, id);
  }, []);

  const handleFileRowDragEnd = useCallback(() => {
    setDraggedFileId(null);
    setFolderDropTarget(null);
    dragCounter.current = 0;
  }, []);

  // --- Row actions ---

  const handleDownload = useCallback(async (doc: ClientDocument) => {
    try {
      await downloadDocument(refOf(doc));
    } catch (err) {
      failed('The download did not start', err);
    }
  }, []);

  const handlePreview = useCallback((doc: ClientDocument) => {
    previewFrom.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPreviewDoc(doc);
  }, []);

  const closePreview = () => {
    setPreviewDoc(null);
    // On a phone the sheet holds the focus until it has gone; it hands it back itself.
    if (layout !== 'phone') requestAnimationFrame(() => previewFrom.current?.focus());
  };

  const handleFolderRename = useCallback((f: ClientFolder) => {
    setRenameTarget({ id: f.id, name: f.name, type: 'folder' });
    setRenameValue(f.name);
  }, []);

  const handleFileRename = useCallback((doc: ClientDocument) => {
    setRenameTarget({ id: doc.id, name: doc.original_filename, type: 'file' });
    setRenameValue(splitFilename(doc.original_filename).name);
  }, []);

  const handleCreateFolder = async () => {
    const name = newFolderName.trim();
    if (!name || !contactId || createFolderM.isPending) return;
    const nameErr = validateName(name, 100);
    if (nameErr) {
      toast.error('That name cannot be used', { description: nameErr });
      return;
    }
    try {
      await createFolderM.mutateAsync(name);
      setNewFolderName('');
      setShowNewFolder(false);
    } catch (err) {
      const raw = getErrorMessage(err);
      failed('The folder was not created', raw.includes('duplicate') ? new Error('A folder with that name is already here.') : err);
    }
  };

  const handleRenameSubmit = async () => {
    if (renameM.isPending || !renameTarget || !renameValue.trim()) return;
    const base = renameValue.trim();
    const name = renameTarget.type === 'file' ? base + splitFilename(renameTarget.name).ext : base;
    const nameErr = validateName(name, renameTarget.type === 'file' ? 255 : 100);
    if (nameErr) {
      toast.error('That name cannot be used', { description: nameErr });
      return;
    }
    try {
      await renameM.mutateAsync({ target: renameTarget, name });
      toast.success(`Renamed to ${name}.`);
      setRenameTarget(null);
    } catch (err) {
      failed('The name was not changed', err);
    }
  };

  const handleMoveSubmit = async (dest: string) => {
    if (!moveTarget) return;
    try {
      await moveM.mutateAsync({ id: moveTarget.id, dest });
      toast.success(`Moved ${moveTarget.original_filename}.`);
      setMoveTarget(null);
    } catch (err) {
      failed('The file was not moved', err);
    }
  };

  const handleDeleteFile = async () => {
    if (!deleteTarget) return;
    try {
      await deleteDocM.mutateAsync(deleteTarget.id);
      toast.success(`Deleted ${deleteTarget.original_filename}.`);
      if (previewDoc?.id === deleteTarget.id) setPreviewDoc(null);
      setDeleteTarget(null);
    } catch (err) {
      failed('The file was not deleted', err);
    }
  };

  const handleDeleteFolder = async () => {
    if (!deleteFolderTarget) return;
    try {
      await purgeFolderM.mutateAsync(deleteFolderTarget.id);
      toast.success(`Deleted ${deleteFolderTarget.name}.`);
      setDeleteFolderTarget(null);
    } catch (err) {
      failed('The folder was not deleted', err);
    }
  };

  const handleBulkDelete = async () => {
    try {
      reportBulk(await bulkDeleteM.mutateAsync({ files: selectedFiles, folders: selectedFolders }), 'item', 'Deleted');
      if (previewDoc && selectedIds.has(previewDoc.id)) setPreviewDoc(null);
    } catch (err) {
      failed('Nothing was deleted', err);
    } finally {
      setSelectedIds(new Set());
      setShowBulkDelete(false);
    }
  };

  const handleBulkMove = async (dest: string) => {
    try {
      reportBulk(await bulkMoveM.mutateAsync({ files: selectedFiles, dest }), 'file', 'Moved');
    } catch (err) {
      failed('Nothing was moved', err);
    } finally {
      setSelectedIds(new Set());
      setShowBulkMove(false);
    }
  };

  if (!contactId) {
    return (
      <div className="min-w-0">
        <PageHeader title="Documents" />
        <EmptyState title="Your documents are not available" description="Sign out and sign in again. If this keeps happening, contact us." />
      </div>
    );
  }

  const previewing = previewDoc !== null && layout !== 'phone';
  // With a document open beside the list there is not room for the tree too, until it is wide.
  const showTree = layout === 'wide' || (layout === 'mid' && !previewing);
  const density: RowDensity = layout === 'phone' || previewing ? 'compact' : 'full';
  const places = trail(loc);
  const parent = places.length > 1 ? places[places.length - 2] : null;
  const uploadsName = pathParts(writePath).pop() ?? GROUP_LABELS.client;

  const tree = (
    <FolderTree
      groups={treeGroups}
      location={loc}
      expanded={expanded}
      onToggle={toggleBranch}
      onNavigate={(to) => {
        // From the pane the reader stays in the tree; from the sheet, focus goes to the new place's name.
        setFolderSheetOpen(false);
        navigate(to);
      }}
    />
  );

  const emptyText =
    section === 'owner'
      ? pathParts(path).length > 0
        ? 'This folder is empty.'
        : `Nothing has been shared with you yet. Anything ${orgName ?? 'we'} share${orgName ? 's' : ''} appears here.`
      : pathParts(path).length > 0
        ? 'This folder is empty. Drop files here or use Upload.'
        : `Nothing uploaded yet. Drop files here or use Upload, and they go straight to ${orgName ?? 'us'}.`;

  const groupHints: Record<DocsGroup, string> = {
    owner: `From ${orgName ?? 'us'}, to view and download`,
    client: `Files you send to ${orgName ?? 'us'}`,
    shared: 'From a related account, to view and download',
  };

  let rows: React.ReactNode;
  if (loc.group === null) {
    rows = treeGroups.map(({ group }) => (
      <li key={group} className="border-b border-border">
        <ClickRegion onClick={() => goTo({ group, path: '/' })} className="flex w-full min-w-0 items-center gap-2.5 px-3.5 py-3 hover:bg-muted/60">
          <Folder size={18} aria-hidden="true" className="shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-semibold text-foreground">{GROUP_LABELS[group]}</span>
            <span className="block truncate text-[12.5px] text-muted-foreground">{groupHints[group]}</span>
          </span>
          <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-muted-foreground" />
        </ClickRegion>
      </li>
    ));
  } else if (loc.group === 'shared') {
    rows = sharedDocs.map((file) => (
      <PortalDocsFileRow key={file.id} file={file} editable={false} density={density} open={previewDoc?.id === file.id} onPreview={handlePreview} onDownload={handleDownload} />
    ));
  } else if (listing.loading) {
    rows = <ListMessage loading />;
  } else if (listing.error) {
    rows = <ListMessage>{editable ? 'Your uploads' : 'These documents'} could not be loaded. Refresh the page to try again.</ListMessage>;
  } else if (listing.folders.length === 0 && listing.files.length === 0) {
    rows = <ListMessage>{emptyText}</ListMessage>;
  } else {
    rows = (
      <>
        {listing.folders.map((folder) => (
          <PortalDocsFolderRow
            key={folder.id}
            folder={folder}
            childCounts={listing.counts[childPath(path, folder.name)]}
            section={editable ? 'client' : 'owner'}
            density={density}
            onOpen={openFolder}
            {...(editable && {
              selected: selectedIds.has(folder.id),
              isDrop: folderDropTarget === folder.name,
              onToggleSelect: toggleSelect,
              onRename: handleFolderRename,
              onDelete: setDeleteFolderTarget,
              onFolderDragOver: handleFolderDragOver,
              onFolderDragLeave: handleFolderDragLeave,
              onFolderDrop: handleFolderDrop,
            })}
          />
        ))}
        {listing.files.map((file) => (
          <PortalDocsFileRow
            key={file.id}
            file={file}
            editable={editable}
            density={density}
            open={previewDoc?.id === file.id}
            onPreview={handlePreview}
            onDownload={handleDownload}
            {...(editable && {
              selected: selectedIds.has(file.id),
              isDragged: draggedFileId === file.id,
              onToggleSelect: toggleSelect,
              onRename: handleFileRename,
              onMove: setMoveTarget,
              onDelete: setDeleteTarget,
              onDragStart: handleFileRowDragStart,
              onDragEnd: handleFileRowDragEnd,
            })}
          />
        ))}
      </>
    );
  }

  const list = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-11 shrink-0 items-center gap-1 border-b border-border px-2 py-1">
        {parent && (
          <Button variant="ghost" size="icon" className="h-9 w-9 shrink-0" aria-label={`Back to ${placeName(parent)}`} onClick={() => goTo(parent)}>
            <ChevronLeft size={18} />
          </Button>
        )}
        <div className="min-w-0 flex-1 px-1.5">
          {!showTree && parent && <p className="truncate text-[12px] text-muted-foreground">{placeName(parent)}</p>}
          {showTree && places.length > 2 && (
            <nav aria-label="You are in" className="flex min-w-0 flex-wrap items-center gap-1 text-[12px] text-muted-foreground">
              {places.slice(1, -1).map((place) => (
                <span key={place.group === null ? '' : place.path} className="flex min-w-0 items-center gap-1">
                  <ClickRegion onClick={() => goTo(place)} className="truncate rounded-sm underline-offset-2 hover:underline">
                    {placeName(place)}
                  </ClickRegion>
                  <ChevronRight size={12} aria-hidden="true" className="shrink-0" />
                </span>
              ))}
            </nav>
          )}
          <h2 ref={placeRef} tabIndex={-1} className="truncate rounded-sm text-[14px] font-semibold text-foreground outline-none">
            {placeName(loc)}
          </h2>
        </div>
        {!showTree && (
          <Button variant="outline" size="sm" className="h-9 shrink-0 gap-1" onClick={() => setFolderSheetOpen(true)}>
            Folders <ChevronDown size={14} aria-hidden="true" />
          </Button>
        )}
      </div>

      {visibleIds.length > 0 && (
        <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 border-b border-border px-3.5 py-1.5">
          <Checkbox checked={allSelected} onCheckedChange={toggleSelectAll} aria-label="Select everything in this folder" />
          <span className="text-[13px] text-muted-foreground">{selectedCount > 0 ? `${selectedCount} selected` : 'Select all'}</span>
          {selectedCount > 0 && (
            <div className="ml-auto flex flex-wrap gap-2">
              {selectedFiles.length > 0 && (
                <Button variant="outline" size="sm" className="h-7 gap-1 text-xs" onClick={() => setShowBulkMove(true)}>
                  <FolderInput size={13} aria-hidden="true" /> Move
                </Button>
              )}
              <Button variant="outline" size="sm" className="h-7 gap-1 text-xs text-destructive" onClick={() => setShowBulkDelete(true)}>
                <Trash2 size={13} aria-hidden="true" /> Delete
              </Button>
              <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setSelectedIds(new Set())}>
                Clear
              </Button>
            </div>
          )}
        </div>
      )}

      <ul aria-label={placeName(loc)} className="min-h-0 flex-1 overflow-y-auto">
        {rows}
      </ul>
    </div>
  );

  const viewer = previewDoc && (
    <Suspense fallback={<div className="flex h-full items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-label="Loading" /></div>}>
      <DocumentViewer
        docId={previewDoc.id}
        name={previewDoc.original_filename}
        fallbackMimeType={previewDoc.mime_type}
        onClose={closePreview}
        onDownload={() => void handleDownload(previewDoc)}
        onLoadPreview={() => previewDocument(refOf(previewDoc))}
      />
    </Suspense>
  );

  return (
    <TooltipProvider>
      <div className="flex min-w-0 flex-col gap-3 md:min-h-0 md:flex-1">
        <PageHeader
          title="Documents"
          subtitle={layout === 'phone' ? undefined : 'Encrypted, and yours to download any time.'}
          actions={
            <>
              <Button
                variant="outline"
                size="sm"
                className="h-9 gap-1.5"
                aria-label="New folder"
                onClick={() => {
                  goToUploads();
                  setShowNewFolder(true);
                }}
              >
                <FolderPlus size={15} aria-hidden="true" />
                {layout !== 'phone' && 'New folder'}
              </Button>
              <Button size="sm" className="h-9 gap-1.5" onClick={handleUploadClick}>
                <Upload size={15} aria-hidden="true" /> Upload
              </Button>
            </>
          }
        />
        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          accept={ALLOWED_TYPES.join(',')}
          multiple
          aria-label="Choose files to upload"
          onChange={handleFileInputChange}
        />

        <CloudPickButtons onFiles={receiveFiles} />

        <UploadPanel queue={uploadQueue} onRetry={retryUpload} onDismiss={() => setUploadQueue([])} />

        <div
          ref={explorerRef}
          data-layout={layout}
          className="relative min-w-0 overflow-hidden rounded-lg border border-border bg-card md:min-h-0 md:flex-1"
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
          onDragOver={(e) => e.preventDefault()}
          onDrop={handleDrop}
        >
          {isDragging && !folderDropTarget && (
            <p className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 rounded-lg border-2 border-dashed border-ring bg-background/90 text-sm font-medium text-foreground">
              <Upload size={18} aria-hidden="true" /> Drop to upload to {uploadsName}
            </p>
          )}
          {layout === 'phone' ? (
            list
          ) : (
            // Drag a divider, or focus it and use the arrow keys. The widths are kept per browser.
            <ResizablePanelGroup direction="horizontal" autoSaveId="panes" storage={paneStorage}>
              {showTree && (
                <>
                  <ResizablePanel id="folders" order={1} defaultSize={24} minSize={14} maxSize={45}>
                    <div className="h-full overflow-y-auto p-2">{tree}</div>
                  </ResizablePanel>
                  <ResizableHandle withHandle aria-label="Resize the folders" />
                </>
              )}
              <ResizablePanel id="list" order={2} defaultSize={previewing ? 32 : 76} minSize={20}>
                {list}
              </ResizablePanel>
              {previewing && (
                <>
                  <ResizableHandle withHandle aria-label="Resize the preview" />
                  <ResizablePanel id="preview" order={3} defaultSize={44} minSize={25}>
                    {viewer}
                  </ResizablePanel>
                </>
              )}
            </ResizablePanelGroup>
          )}
        </div>

        <Sheet open={folderSheetOpen} onOpenChange={setFolderSheetOpen}>
          <SheetContent side={layout === 'phone' ? 'bottom' : 'left'} className={cn('flex flex-col gap-3 p-4', layout === 'phone' && 'max-h-[80svh]')} onCloseAutoFocus={(e) => { e.preventDefault(); placeRef.current?.focus(); }}>
            <SheetHeader className="text-left">
              <SheetTitle className="text-base">Folders</SheetTitle>
              <SheetDescription className="sr-only">Choose a folder to open.</SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1 overflow-y-auto">{tree}</div>
          </SheetContent>
        </Sheet>

        {/* On a phone the document takes the whole screen. The viewer has its own close button. */}
        <Sheet open={previewDoc !== null && layout === 'phone'} onOpenChange={(open) => !open && closePreview()}>
          <SheetContent side="bottom" className="h-[100dvh] gap-0 p-0 [&>button]:hidden" onCloseAutoFocus={(e) => { e.preventDefault(); previewFrom.current?.focus(); }}>
            <SheetTitle className="sr-only">{previewDoc?.original_filename ?? 'Preview'}</SheetTitle>
            <SheetDescription className="sr-only">Preview of the document.</SheetDescription>
            {viewer}
          </SheetContent>
        </Sheet>

        <NewFolderDialog
          open={showNewFolder}
          onOpenChange={setShowNewFolder}
          name={newFolderName}
          onNameChange={setNewFolderName}
          onSubmit={handleCreateFolder}
          isCreating={createFolderM.isPending}
        />
        <RenameDialog
          target={renameTarget}
          value={renameValue}
          onValueChange={setRenameValue}
          onSubmit={handleRenameSubmit}
          onClose={() => setRenameTarget(null)}
          isSubmitting={renameM.isPending}
        />
        <MoveDialog
          target={moveTarget ? { id: moveTarget.id, name: moveTarget.original_filename } : null}
          allFolders={allFolders}
          currentPath={moveTarget?.folder_path ?? writePath}
          moving={moveM.isPending}
          onSubmit={handleMoveSubmit}
          onClose={() => setMoveTarget(null)}
        />
        <DeleteFileDialog
          target={deleteTarget ? { name: deleteTarget.original_filename } : null}
          busy={deleteDocM.isPending}
          onConfirm={handleDeleteFile}
          onClose={() => setDeleteTarget(null)}
        />
        <DeleteFolderDialog
          target={deleteFolderTarget}
          busy={purgeFolderM.isPending}
          onConfirm={handleDeleteFolder}
          onClose={() => setDeleteFolderTarget(null)}
        />
        <BulkDeleteDialog
          open={showBulkDelete}
          count={selectedCount}
          busy={bulkDeleteM.isPending}
          onConfirm={handleBulkDelete}
          onClose={() => setShowBulkDelete(false)}
        />
        <BulkMoveDialog
          open={showBulkMove}
          fileCount={selectedFiles.length}
          allFolders={allFolders}
          currentPath={writePath}
          moving={bulkMoveM.isPending}
          onSubmit={handleBulkMove}
          onClose={() => setShowBulkMove(false)}
        />
      </div>
    </TooltipProvider>
  );
}
