import { ChevronRight, Files, Folder, FolderOpen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ClickRegion } from '@/components/ui/click-region';
import { cn } from '@/lib/utils';
import { GROUP_LABELS, HOME, sameLocation, type DocsGroup, type DocsLocation, type FolderNode } from './explorerModel';

export interface TreeGroup {
  group: DocsGroup;
  folders: FolderNode[];
}

/** Which branches are open, by group and path. */
export const branchKey = (group: DocsGroup, path: string) => `${group}:${path}`;

/**
 * Every folder, as nested lists of buttons: Tab reaches each, and a screen reader hears
 * the level, what is open and where the reader is.
 */
export function FolderTree({
  groups,
  location,
  expanded,
  onToggle,
  onNavigate,
}: {
  groups: readonly TreeGroup[];
  location: DocsLocation;
  expanded: ReadonlySet<string>;
  onToggle: (key: string) => void;
  onNavigate: (to: DocsLocation) => void;
}) {
  return (
    <nav aria-label="Folders">
      <ul className="flex flex-col gap-0.5">
        <li>
          <Place icon={<Files />} label="All documents" depth={0} current={location.group === null} onOpen={() => onNavigate(HOME)} />
        </li>
        {groups.map((g) => (
          <Branch key={g.group} group={g.group} node={{ id: g.group, name: GROUP_LABELS[g.group], path: '/', children: g.folders }} depth={0} {...{ location, expanded, onToggle, onNavigate }} />
        ))}
      </ul>
    </nav>
  );
}

function Branch({
  group,
  node,
  depth,
  location,
  expanded,
  onToggle,
  onNavigate,
}: {
  group: DocsGroup;
  node: FolderNode;
  depth: number;
  location: DocsLocation;
  expanded: ReadonlySet<string>;
  onToggle: (key: string) => void;
  onNavigate: (to: DocsLocation) => void;
}) {
  const key = branchKey(group, node.path);
  const open = expanded.has(key);
  const here: DocsLocation = { group, path: node.path };
  const current = sameLocation(location, here);
  return (
    <li>
      <Place
        icon={current ? <FolderOpen /> : <Folder />}
        label={node.name}
        depth={depth}
        current={current}
        onOpen={() => onNavigate(here)}
        toggle={
          node.children.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="h-7 w-6 shrink-0 text-muted-foreground"
              aria-expanded={open}
              aria-label={`Folders in ${node.name}`}
              onClick={() => onToggle(key)}
            >
              <ChevronRight className={cn('transition-transform motion-reduce:transition-none', open && 'rotate-90')} />
            </Button>
          ) : undefined
        }
      />
      {open && node.children.length > 0 && (
        <ul className="flex flex-col gap-0.5 pt-0.5">
          {node.children.map((child) => (
            <Branch key={child.id} group={group} node={child} depth={depth + 1} {...{ location, expanded, onToggle, onNavigate }} />
          ))}
        </ul>
      )}
    </li>
  );
}

function Place({
  icon,
  label,
  depth,
  current,
  toggle,
  onOpen,
}: {
  icon: React.ReactNode;
  label: string;
  depth: number;
  current: boolean;
  toggle?: React.ReactNode;
  onOpen: () => void;
}) {
  return (
    // Indented a step per level, and no further than eight: a deep folder still shows its name.
    <div className={cn('flex min-w-0 items-center rounded-md hover:bg-secondary', current && 'bg-secondary')} style={{ paddingLeft: Math.min(depth, 8) * 14 }}>
      {toggle ?? <span className="w-6 shrink-0" />}
      <ClickRegion
        onClick={onOpen}
        aria-current={current ? 'true' : undefined}
        title={label}
        className={cn('flex h-9 min-w-0 flex-1 items-center gap-2 rounded-md pr-2 text-[13px] text-muted-foreground [&_svg]:size-4 [&_svg]:shrink-0', current && 'font-medium text-foreground')}
      >
        <span aria-hidden="true">{icon}</span>
        <span className="truncate">{label}</span>
      </ClickRegion>
    </div>
  );
}
