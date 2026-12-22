import { memo } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { ClickRegion } from '@/components/ui/click-region';
import { Download, FolderInput, Pencil, Trash2 } from 'lucide-react';
import { formatDate, formatFileSize, splitFilename } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { ClientDocument } from '../types';
import FileTypeIcon from './FileTypeIcon';
import RowActions, { type RowAction, type RowDensity } from './RowActions';

interface PortalDocsFileRowProps {
  file: ClientDocument;
  /** The client's own uploads: selectable, renamable, movable, deletable and draggable onto a folder. */
  editable: boolean;
  density: RowDensity;
  /** Open in the preview beside the list. */
  open?: boolean;
  selected?: boolean;
  isDragged?: boolean;
  onToggleSelect?: (id: string) => void;
  onPreview: (file: ClientDocument) => void;
  onDownload: (file: ClientDocument) => void;
  onRename?: (file: ClientDocument) => void;
  onMove?: (file: ClientDocument) => void;
  onDelete?: (file: ClientDocument) => void;
  onDragStart?: (e: React.DragEvent<HTMLLIElement>, id: string) => void;
  onDragEnd?: () => void;
}

function PortalDocsFileRow({
  file,
  editable,
  density,
  open = false,
  selected = false,
  isDragged = false,
  onToggleSelect,
  onPreview,
  onDownload,
  onRename,
  onMove,
  onDelete,
  onDragStart,
  onDragEnd,
}: PortalDocsFileRowProps) {
  const filename = file.original_filename;
  const { name: baseName } = splitFilename(filename);
  const full = density === 'full';
  const actions: RowAction[] = [{ verb: 'Download', icon: <Download size={14} aria-hidden="true" />, run: () => onDownload(file) }];
  if (editable && onRename) actions.push({ verb: 'Rename', icon: <Pencil size={14} aria-hidden="true" />, run: () => onRename(file) });
  if (editable && onMove) actions.push({ verb: 'Move', icon: <FolderInput size={14} aria-hidden="true" />, run: () => onMove(file) });
  if (editable && onDelete) actions.push({ verb: 'Delete', icon: <Trash2 size={14} aria-hidden="true" />, run: () => onDelete(file), destructive: true });

  return (
    <li
      draggable={editable && onDragStart ? true : undefined}
      onDragStart={editable && onDragStart ? (e) => onDragStart(e, file.id) : undefined}
      onDragEnd={editable ? onDragEnd : undefined}
      className={cn(
        'flex min-w-0 items-center gap-2 border-b border-border px-3.5 py-1.5',
        isDragged && 'opacity-40',
        (selected || open) && 'bg-muted/60',
      )}
    >
      {editable && onToggleSelect && (
        <Checkbox
          checked={selected}
          onCheckedChange={() => onToggleSelect(file.id)}
          aria-label={`Select ${filename}`}
        />
      )}
      <ClickRegion
        onClick={() => onPreview(file)}
        aria-label={`Preview ${filename}`}
        aria-current={open ? 'true' : undefined}
        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-sm py-1"
      >
        <FileTypeIcon filename={filename} />
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium text-foreground">{baseName}</span>
          {!full && (
            <span className="block truncate text-[12px] text-muted-foreground">
              {formatFileSize(file.file_size)} · {formatDate(file.created_at)}
            </span>
          )}
        </span>
      </ClickRegion>
      {full && <span className="w-28 shrink-0 text-[13px] text-muted-foreground">{formatFileSize(file.file_size)}</span>}
      {full && <span className="w-24 shrink-0 text-right text-[13px] text-muted-foreground">{formatDate(file.created_at)}</span>}
      <RowActions subject={filename} actions={actions} density={density} />
    </li>
  );
}

export default memo(PortalDocsFileRow);
