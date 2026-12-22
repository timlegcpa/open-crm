import type { ReactNode } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import IconAction from './IconAction';

export interface RowAction {
  verb: string;
  icon: ReactNode;
  run: () => void;
  destructive?: boolean;
}

/** How much a row shows: everything, or the name alone with its actions behind one button. */
export type RowDensity = 'full' | 'compact';

/** What can be done to one row, as buttons where there is room and one menu where there is not. */
export default function RowActions({ subject, actions, density }: { subject: string; actions: readonly RowAction[]; density: RowDensity }) {
  if (density === 'full') {
    return (
      <div className="flex w-32 shrink-0 items-center justify-end">
        {actions.map((a) => (
          <IconAction key={a.verb} label={`${a.verb} ${subject}`} onClick={a.run} destructive={a.destructive}>
            {a.icon}
          </IconAction>
        ))}
      </div>
    );
  }
  if (actions.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="icon" className="h-10 w-10 shrink-0 text-muted-foreground" aria-label={`Actions for ${subject}`}>
          <MoreHorizontal size={16} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {actions.map((a) => (
          <DropdownMenuItem key={a.verb} onSelect={a.run} className={cn('gap-2', a.destructive && 'text-destructive focus:text-destructive')}>
            {a.icon}
            {a.verb}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
